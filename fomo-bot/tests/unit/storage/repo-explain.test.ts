// The readers that explain a trade (ENGINE_DESIGN s.1.1, s.7 /why and /trades; deferred from 8a to 8h, s.14 item 6):
// reads only. One order with everything that explains it: its intent (codes and numbers), the risk decision, the
// fill, the attempts, the cost lines and its position as stored now; a position's orders in the order they were made;
// the last n orders, newest first, one line each. Every cell is read by its codec reader (a bad one is a bad cell,
// never a guess); everything returned is frozen; an unknown id is null. Rows are written with raw SQL, as the migration
// tests do (the writers have their own tests). Written before src/storage/repo-explain.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readOrderExplanation, readPositionOrders, readTrades } from '../../../src/storage/repo-explain.ts';
import type { Db, SqlParam } from '../../../src/storage/sqlite.ts';
import { TEST_NOW, migratedDb, removeDir, storageError, tamper, tempDir } from './helpers.ts';
import { HEX, MINT, OR, PS, T, buy, sell, write } from './explain-world.ts';

function withDb(fn: (db: Db) => void): void {
  const db = migratedDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

describe('readOrderExplanation: one order with everything that explains it', () => {
  it('the intent, the decision, the fill, the attempts, the costs and the position, frozen', () => {
    withDb((db) => {
      buy(db, 1);
      const e = readOrderExplanation(db, OR(1));
      assert.ok(e !== null);
      assert.deepEqual(e.order, {
        id: OR(1),
        positionId: PS(1),
        intentId: `en_${HEX(1).slice(-40)}`,
        kind: 'buy',
        mode: 'paper',
        status: 'landed',
        inAmount: 50_000_000n,
        minOut: 1_000n,
        maxSpend: 50_000_000n,
        quoteSlot: 1_000n,
        createdAt: Number(T) + 1,
        updatedAt: Number(T) + 2,
      });
      assert.deepEqual(e.intent, {
        kind: 'entry',
        strategy: 'crowdflow',
        sizeHint: 'normal',
        confidenceBps: 7_000,
        exitSeq: null,
        fractionBps: null,
        urgency: null,
        reasons: ['flow-up', 'fresh'],
        inputs: { buyers: 12, label: 'wave', ratioBps: 15_000 },
      });
      assert.deepEqual(e.decision, { approved: true, stage: null, reasons: [], size: 50_000_000n, limitedBy: 'per-trade', binding: null, slot: 1_000n });
      assert.deepEqual(e.fill, {
        status: 'landed',
        inAmount: 50_000_000n,
        outAmount: 1_000_000n,
        venueFee: 625_000n,
        networkFee: 130_000n,
        tip: 0n,
        rentPaid: 2_039_280n,
        rentRefunded: 0n,
        fillSlot: 1_004n,
        latencyMs: 2_400,
        at: Number(T) + 2,
      });
      assert.deepEqual(e.attempts, [
        { n: 1, outcome: 'rolled-fail', baseFee: 5_000n, priorityFee: 60_000n },
        { n: 2, outcome: 'landed', baseFee: 5_000n, priorityFee: 60_000n },
      ]);
      assert.deepEqual(e.costs.map((c) => `${c.kind}:${c.lamports}`), ['base-fee:5000', 'priority-fee:60000', 'base-fee:5000', 'priority-fee:60000', 'venue-fee:625000', 'rent-paid:2039280']);
      assert.equal(e.position.status, 'open');
      assert.equal(e.position.tokenUnits, 1_000_000n);
      assert.equal(e.position.strategy, 'crowdflow');
      assert.equal(e.position.closedAt, null);
      assert.ok(Object.isFrozen(e) && Object.isFrozen(e.order) && Object.isFrozen(e.intent.reasons) && Object.isFrozen(e.intent.inputs) && Object.isFrozen(e.attempts[0]) && Object.isFrozen(e.costs));
      assert.ok(!('seed' in (e.fill ?? {})), 'the seed is never handed out (s.22.2: never in a Telegram text)');
    });
  });

  it('a failed order, and one still waiting (no fill yet); an unknown id is null', () => {
    withDb((db) => {
      buy(db, 1, false);
      const e = readOrderExplanation(db, OR(1));
      assert.equal(e?.fill?.status, 'failed');
      assert.equal(e?.fill?.fillSlot, null);
      assert.deepEqual(e?.attempts.map((a) => a.outcome), ['rolled-fail']);
      assert.equal(readOrderExplanation(db, OR(9)), null);
      storageError(() => readOrderExplanation(db, 'not an id'), 'bad-param');
      storageError(() => readOrderExplanation(db, PS(1)), 'bad-param'); // only an order's own id
    });
  });

  it('a tampered cell is a bad cell, never a guess', () => {
    const dir = tempDir();
    const file = path.join(dir, 'bot.sqlite');
    try {
      const db = migratedDb(file);
      buy(db, 1);
      db.close();
      tamper(file, ['DROP TRIGGER intents_no_update;', 'PRAGMA ignore_check_constraints = ON;', "UPDATE intents SET reasons_json = '[\"Not A Code\"]';"].join('\n'));
      const again = migratedDb(file);
      storageError(() => readOrderExplanation(again, OR(1)), 'bad-cell');
      again.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('readPositionOrders and readTrades', () => {
  it('a position\'s orders in the order they were made; null for an unknown position', () => {
    withDb((db) => {
      buy(db, 1);
      assert.deepEqual(readPositionOrders(db, PS(1)), [OR(1)]);
      const exit = sell(db, 1);
      assert.deepEqual(readPositionOrders(db, PS(1)), [OR(1), exit]);
      const e = readOrderExplanation(db, exit);
      assert.equal(e?.fill, null); // still waiting
      assert.deepEqual(e?.intent.reasons, ['stop-loss']);
      assert.equal(e?.intent.urgency, 'protective');
      assert.equal(e?.decision.size, null);
      assert.equal(readTrades(db, 1)[0]?.outAmount, null);
      assert.equal(readPositionOrders(db, PS(2)), null);
      storageError(() => readPositionOrders(db, OR(1)), 'bad-param');
    });
  });

  it('the last n orders, newest first, with their fill and fees (rent apart)', () => {
    withDb((db) => {
      buy(db, 1);
      buy(db, 2, false);
      buy(db, 3);
      const lines = readTrades(db, 2);
      assert.deepEqual(
        lines.map((l) => [l.orderId, l.status, l.outAmount, l.fees]),
        [
          [OR(3), 'landed', 1_000_000n, 755_000n],
          [OR(2), 'failed', null, 65_000n],
        ],
      );
      assert.deepEqual(readTrades(db, 10).map((l) => l.orderId), [OR(3), OR(2), OR(1)]);
      assert.equal(lines[0]?.kind, 'buy');
      assert.equal(lines[0]?.inAmount, 50_000_000n);
      assert.equal(lines[0]?.positionId, PS(3));
      assert.ok(Object.isFrozen(lines) && Object.isFrozen(lines[0]));
      for (const bad of [0, 11, 1.5, -1]) {
        storageError(() => readTrades(db, bad), 'bad-param');
      }
    });
  });

  it('the fees of a trade are its fill\'s: venue fee, network fee (venue rent inside it, never refunded) and tip (review AJ, risk 2)', () => {
    withDb((db) => {
      // venue rent kept by the venue is booked inside the fill's network fee, with its own cost line (repo-settle.ts)
      buy(db, 1, true, 4_000n);
      const [line] = readTrades(db, 1);
      const fill = readOrderExplanation(db, OR(1))?.fill;
      assert.ok(line !== undefined && fill !== null && fill !== undefined);
      assert.equal(line.fees, fill.venueFee + fill.networkFee + fill.tip);
      assert.equal(line.fees, 759_000n);
    });
  });
});
