// The 2x-cost shadow's record (ENGINE_DESIGN s.2 `shadow_fills`, s.22.2, s.36; step 8i): one row per order, added once,
// never better than the order's real fill in any field, apart from the books (no position, no plan, no token). The real
// fills are written with raw SQL (tests/unit/storage/explain-world.ts), as the reader tests do. Written before
// src/storage/repo-shadow.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Lamports } from '../../../src/core/units.ts';
import { addShadowFill, readShadowFill, type ShadowRecord } from '../../../src/storage/repo-shadow.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { HEX, OR, PS, T, buy, sell, write } from './explain-world.ts';
import { migratedDb, removeDir, storageError, tamper, tempDir } from './helpers.ts';

function withDb(fn: (db: Db) => void): void {
  const db = migratedDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const L = (v: bigint): Lamports => v as Lamports;
const SEED = (n: number): string => `sd_${HEX(n).slice(-32)}`;
/** The real landed buy of explain-world.ts: in 50,000,000, out 1,000,000, venue fee 625,000, rent 2,039,280, network 130,000, slot 1,004, 2,400 ms. */
const shadowOfBuy = (n: number, f: Partial<ShadowRecord> = {}): ShadowRecord =>
  Object.freeze({
    orderId: OR(n),
    kind: 'buy',
    status: 'landed',
    inAmount: 50_000_000n,
    outAmount: 990_000n,
    venueFee: L(1_250_000n),
    networkFee: L(260_000n),
    tip: L(0n),
    rentPaid: L(2_039_280n),
    rentRefunded: L(0n),
    fillSlot: 1_010n,
    latencyMs: 4_800,
    seed: SEED(n),
    at: Number(T) + 9_000,
    ...f,
  });

/**
 * A landed sell of position 1, all 1,000,000 tokens for 60,000,000 with the account closed (rent 2,039,280 back), a tip of
 * 1,000, network fee 10,000, slot 1,100, 2,400 ms, seed SEED(9): raw SQL, as explain-world.ts writes its fills.
 */
function landedSell(db: Db, n: number): string {
  const exit = sell(db, n);
  write(db, 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', 'submitted', T + 500n, exit);
  write(db, 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', 'landed', T + 501n, exit);
  write(
    db,
    "INSERT INTO fills (order_id, position_id, kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at) VALUES (?, ?, 'sell', 'landed', '1000000', '60000000', '0', '1000', '0', '2039280', '10000', 1100, 2400, ?, 1, ?)",
    exit,
    PS(n),
    SEED(9),
    T + 501n,
  );
  return exit;
}

const count = (db: Db, table: string): bigint => db.get(`SELECT count(*) AS n FROM ${table}`)?.['n'] as bigint;
/** Everything the books hold, to show a shadow write changes none of it. */
const books = (db: Db): string =>
  JSON.stringify(
    ['positions', 'orders', 'fills', 'attempts', 'cost_lines', 'ledger_accounts'].map((t) => db.all(`SELECT * FROM ${t} ORDER BY 1`)),
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
  );

describe('addShadowFill: one 2x shadow an order, never better than its real fill (s.22.2, s.36)', () => {
  it('stores a shadow worse than the real fill, at cost multiplier 2, and leaves the books as they were', () => {
    withDb((db) => {
      buy(db, 1);
      const before = books(db);
      db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1)));
      assert.deepEqual(readShadowFill(db, OR(1)), { ...shadowOfBuy(1), costMultiplier: 2 });
      assert.ok(Object.isFrozen(readShadowFill(db, OR(1))));
      assert.equal(books(db), before, 'no position, order, fill, cost line or SOL moved');
      assert.equal(readShadowFill(db, OR(2)), null);
      // nothing to build a plan or a token from (invariant 23): no position, plan, token, account or route, in the table
      // or in what is read back
      const columns = Object.keys(db.get('SELECT * FROM shadow_fills') ?? {});
      assert.deepEqual(columns, ['order_id', 'kind', 'status', 'in_amount', 'out_amount', 'venue_fee', 'tip', 'rent_paid', 'rent_refunded', 'network_fee', 'fill_slot', 'latency_ms', 'seed', 'cost_multiplier', 'at']);
      assert.deepEqual(Object.keys(readShadowFill(db, OR(1)) ?? {}).sort(), [...Object.keys(shadowOfBuy(1)), 'costMultiplier'].sort());
    });
  });

  it('a shadow equal to the real fill is no better: stored', () => {
    withDb((db) => {
      buy(db, 1);
      db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, { outAmount: 1_000_000n, venueFee: L(625_000n), networkFee: L(130_000n), fillSlot: 1_004n, latencyMs: 2_400 })));
      assert.equal(count(db, 'shadow_fills'), 1n);
    });
  });

  it('refuses a shadow better than the real fill in any field, writing nothing', () => {
    const better: [string, Partial<ShadowRecord>][] = [
      ['more out', { outAmount: 1_000_001n }],
      ['a lower venue fee', { venueFee: L(624_999n) }],
      ['a lower network fee', { networkFee: L(129_999n) }],
      ['less rent paid', { rentPaid: L(2_039_279n) }],
      ['a rent refund the real one did not get', { rentRefunded: L(1n) }],
      ['a shorter latency', { latencyMs: 2_399 }],
      ['another input', { inAmount: 49_999_999n }],
    ];
    for (const [what, f] of better) {
      withDb((db) => {
        buy(db, 1);
        storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, f))), 'bad-param');
        assert.equal(count(db, 'shadow_fills'), 0n, what);
      });
    }
  });

  it('a sell: its tip no lower, its output and its refund no higher than the real one', () => {
    withDb((db) => {
      buy(db, 1);
      const exit = landedSell(db, 1);
      const shadow: ShadowRecord = Object.freeze({
        orderId: exit,
        kind: 'sell',
        status: 'landed',
        inAmount: 1_000_000n,
        outAmount: 59_000_000n,
        venueFee: L(0n),
        networkFee: L(20_000n),
        tip: L(1_000n),
        rentPaid: L(0n),
        rentRefunded: L(2_039_280n),
        fillSlot: 1_200n,
        latencyMs: 4_800,
        seed: SEED(9),
        at: Number(T) + 9_000,
      });
      for (const f of [{ tip: L(999n) }, { outAmount: 60_000_001n }, { rentRefunded: L(2_039_281n) }]) {
        storageError(() => db.transaction((tx) => addShadowFill(tx, { ...shadow, ...f })), 'bad-param');
      }
      db.transaction((tx) => addShadowFill(tx, shadow));
      assert.equal(readShadowFill(db, exit)?.tip, 1_000n);
    });
  });

  it('a shadow lands only where the real fill did; one that did not land is stored with its fee no lower', () => {
    withDb((db) => {
      buy(db, 1, false); // failed, network fee 65,000
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1))), 'bad-param');
      // even one that moved nothing: every amount equal to the failed fill's zeros, yet landed
      const landedOfNothing = shadowOfBuy(1, { inAmount: 0n, outAmount: 0n, venueFee: L(0n), rentPaid: L(0n), networkFee: L(65_000n) });
      storageError(() => db.transaction((tx) => addShadowFill(tx, landedOfNothing)), 'bad-param');
      const notLanded = shadowOfBuy(1, { status: 'failed', inAmount: 0n, outAmount: 0n, venueFee: L(0n), rentPaid: L(0n), networkFee: L(64_999n), fillSlot: null });
      storageError(() => db.transaction((tx) => addShadowFill(tx, notLanded)), 'bad-param');
      db.transaction((tx) => addShadowFill(tx, { ...notLanded, status: 'expired', networkFee: L(130_000n) }));
      assert.equal(readShadowFill(db, OR(1))?.status, 'expired');
      buy(db, 2);
      db.transaction((tx) => addShadowFill(tx, { ...notLanded, orderId: OR(2), seed: SEED(2), networkFee: L(130_000n) }));
      assert.equal(readShadowFill(db, OR(2))?.status, 'failed', 'a shadow may fail where the real one landed');
    });
  });

  it('refuses an order that is unknown, not settled, of another kind, or a seed that is not its own', () => {
    withDb((db) => {
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1))), 'row-missing');
      buy(db, 1);
      const exit = sell(db, 1);
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, { orderId: exit, kind: 'sell' }))), 'row-count');
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, { kind: 'sell' }))), 'bad-param');
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, { seed: SEED(2) }))), 'bad-param');
      assert.equal(count(db, 'shadow_fills'), 0n);
    });
  });

  it('one shadow an order: a second is refused and the first stays', () => {
    withDb((db) => {
      buy(db, 1);
      db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1)));
      storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, { outAmount: 900_000n }))), 'row-count');
      assert.equal(readShadowFill(db, OR(1))?.outAmount, 990_000n);
    });
  });

  it("refuses what migration 2 would, before the write: the fill slot, a not-landed shadow's amounts, the latency, malformed values", () => {
    // refused by this file's own checks (bad-param), never left to the schema's (another code)
    const bad: [string, Partial<ShadowRecord>, 'bad-param' | 'row-missing'][] = [
      ['landed without a fill slot', { fillSlot: null }, 'bad-param'],
      ['not landed with a fill slot', { status: 'failed', inAmount: 0n, outAmount: 0n, venueFee: L(0n), rentPaid: L(0n) }, 'bad-param'],
      ['not landed, moving something', { status: 'failed', fillSlot: null }, 'bad-param'],
      ['not landed, a rent refund', { status: 'failed', fillSlot: null, inAmount: 0n, outAmount: 0n, venueFee: L(0n), rentPaid: L(0n), rentRefunded: L(1n) }, 'bad-param'],
      ['a latency over a day', { latencyMs: 86_400_001 }, 'bad-param'],
      ['a negative latency', { latencyMs: -1 }, 'bad-param'],
      ['a latency that is no whole number', { latencyMs: 4_800.5 }, 'bad-param'],
      ['a negative amount', { outAmount: -1n }, 'bad-param'],
      ['an amount over u64', { networkFee: L(1n << 64n) }, 'bad-param'],
      ['a number for an amount', { outAmount: 990_000 as unknown as bigint }, 'bad-param'],
      ['a kind not listed', { kind: 'withdraw' as ShadowRecord['kind'] }, 'bad-param'],
      ['a status not listed', { status: 'stuck' as ShadowRecord['status'] }, 'bad-param'],
      ['a seed that is not the order seed', { seed: 'sd_x' }, 'bad-param'],
      ['an order that is not there', { orderId: 'or_x' }, 'row-missing'],
      ['a time that is no timestamp', { at: -1 }, 'bad-param'],
    ];
    for (const [what, f, code] of bad) {
      withDb((db) => {
        buy(db, 1);
        storageError(() => db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1, f))), code);
        assert.equal(count(db, 'shadow_fills'), 0n, what);
      });
    }
    withDb((db) => {
      buy(db, 1);
      for (const notOne of [null, 'x', 7]) {
        storageError(() => db.transaction((tx) => addShadowFill(tx, notOne as unknown as ShadowRecord)), 'bad-param');
      }
    });
  });

  it('a record is read once: a getter cannot pass the checks with one value and write another', () => {
    withDb((db) => {
      buy(db, 1);
      let n = 0;
      const tricky = {
        ...shadowOfBuy(1),
        get outAmount(): bigint {
          n += 1;
          return n === 1 ? 990_000n : 5_000_000n;
        },
      };
      db.transaction((tx) => addShadowFill(tx, tricky as ShadowRecord));
      assert.equal(readShadowFill(db, OR(1))?.outAmount, 990_000n);
      assert.equal(n, 1);
    });
  });

  it('readShadowFill reads every cell through its codec: a tampered cell is a bad cell, never a guess', () => {
    const dir = tempDir();
    const file = path.join(dir, 'bot.sqlite');
    try {
      const db = migratedDb(file);
      buy(db, 1);
      db.transaction((tx) => addShadowFill(tx, shadowOfBuy(1)));
      db.close();
      tamper(file, ['DROP TRIGGER shadow_fills_no_update;', 'PRAGMA ignore_check_constraints = ON;', "UPDATE shadow_fills SET out_amount = '-5';"].join('\n'));
      const again = migratedDb(file);
      storageError(() => readShadowFill(again, OR(1)), 'bad-cell');
      again.close();
    } finally {
      removeDir(dir);
    }
  });
});
