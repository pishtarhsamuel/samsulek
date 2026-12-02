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

const T = BigInt(TEST_NOW);
const HEX = (n: number): string => n.toString(16).padStart(64, '0');
const PS = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
const OR = (n: number): string => `or_${n.toString(16).padStart(32, '0')}`;
const MINT = 'JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG';

const write = (db: Db, sql: string, ...params: SqlParam[]): number => db.transaction((tx) => tx.run(sql, ...params));

const INSERT_VERSION = "INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', '{}', '[]', NULL)";
const INSERT_POSITION =
  "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'crowdflow', 'paper', 'opening', ?, '50000000', '400000', ?)";
const OPEN_POSITION = "UPDATE positions SET status = 'open', max_spend = NULL, token_units = '1000000', cost_basis = '50625000', bought = '50000000', venue_fees = '625000', network_fees = '65000', updated_at = ? WHERE id = ?";
const INSERT_INTENT =
  "INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, created_at, inputs_as_of, reasons_json, inputs_json) VALUES (?, ?, 'paper', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const INSERT_DECISION =
  'INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 1)';
const INSERT_TOKEN =
  "INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at, consumed_at, consumed_slot) VALUES (?, ?, ?, 'paper', ?, ?, ?, ?, '1000', 1000, 1025, ?, ?, 1010)";
const INSERT_ORDER =
  "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES (?, ?, ?, ?, 'paper', ?, 'approved', ?, '{}', ?, '1000', ?, 1000, ?, ?)";
const ORDER_STATUS = 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ?';
const INSERT_FILL =
  "INSERT INTO fills (order_id, position_id, kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at) VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?, '0', ?, ?, 2400, ?, 1, ?)";
const INSERT_ATTEMPT = "INSERT INTO attempts (order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps) VALUES (?, ?, ?, 1004, ?, '5000', '60000', '1000000', 1234, 2000)";
const INSERT_COST = 'INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES (?, ?, ?, ?)';

/** Position n with its buy order OR(n): landed (one failed attempt, then a landed one) or failed. */
function buy(db: Db, n: number, landed = true): void {
  if (n === 1) {
    write(db, INSERT_VERSION, T);
  }
  const at = T + BigInt(n);
  write(db, INSERT_POSITION, PS(n), `${MINT.slice(0, 40)}${n}`.slice(0, 44), at, at);
  write(db, INSERT_INTENT, `en_${HEX(n).slice(-40)}`, 'entry', 'crowdflow', `${MINT.slice(0, 40)}${n}`.slice(0, 44), PS(n), 'normal', 7_000n, null, null, null, at, at, '["flow-up","fresh"]', '{"buyers":12,"label":"wave","ratioBps":15000}');
  write(db, INSERT_DECISION, `en_${HEX(n).slice(-40)}`, at, 1n, null, '[]', '50000000', 'per-trade', null);
  write(db, INSERT_TOKEN, `tk_${HEX(n).slice(-32)}`, `en_${HEX(n).slice(-40)}`, PS(n), 'buy', 0n, HEX(1), '50000000', at, at);
  write(db, INSERT_ORDER, OR(n), `en_${HEX(n).slice(-40)}`, `tk_${HEX(n).slice(-32)}`, PS(n), 'buy', HEX(1), '50000000', '50000000', at, at);
  write(db, ORDER_STATUS, 'submitted', at, OR(n));
  write(db, ORDER_STATUS, landed ? 'landed' : 'failed', at + 1n, OR(n));
  if (landed) {
    write(db, INSERT_FILL, OR(n), PS(n), 'buy', 'landed', '50000000', '1000000', '625000', '2039280', '130000', 1_004n, `sd_${HEX(n).slice(-32)}`, at + 1n);
    write(db, INSERT_ATTEMPT, OR(n), 1n, at, 'rolled-fail');
    write(db, INSERT_ATTEMPT, OR(n), 2n, at, 'landed');
    ['base-fee', 'priority-fee', 'base-fee', 'priority-fee', 'venue-fee', 'rent-paid'].forEach((kind, i) =>
      write(db, INSERT_COST, OR(n), BigInt(i + 1), kind, kind === 'venue-fee' ? '625000' : kind === 'rent-paid' ? '2039280' : kind === 'base-fee' ? '5000' : '60000'),
    );
    write(db, OPEN_POSITION, at + 1n, PS(n));
  } else {
    write(db, INSERT_FILL, OR(n), PS(n), 'buy', 'failed', '0', '0', '0', '0', '65000', null, `sd_${HEX(n).slice(-32)}`, at + 1n);
    write(db, INSERT_ATTEMPT, OR(n), 1n, at, 'rolled-fail');
    write(db, INSERT_COST, OR(n), 1n, 'base-fee', '5000');
    write(db, INSERT_COST, OR(n), 2n, 'priority-fee', '60000');
  }
}

/** An exit (a sell) of position n, after its landed buy, still waiting: no fill. */
function sell(db: Db, n: number): string {
  const at = T + 100n + BigInt(n);
  const intent = `ex_${HEX(100 + n).slice(-40)}`;
  write(db, INSERT_INTENT, intent, 'exit', null, `${MINT.slice(0, 40)}${n}`.slice(0, 44), PS(n), null, null, 0n, 10_000n, 'protective', at, at, '["stop-loss"]', '{}');
  write(db, INSERT_DECISION, intent, at, 1n, null, '[]', null, null, null);
  write(db, INSERT_TOKEN, `tk_${HEX(100 + n).slice(-32)}`, intent, PS(n), 'sell', 1n, HEX(2), '200000', at, at);
  write(db, INSERT_ORDER, OR(100 + n), intent, `tk_${HEX(100 + n).slice(-32)}`, PS(n), 'sell', HEX(2), '1000000', '200000', at, at);
  return OR(100 + n);
}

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
});
