// app/exit-pool.ts (docs/PHASE3_DESIGN.md s.24.7 and s.24.20, step 3k-3): the pool a position may be sold in. The record is
// the pool of the position's last written landed order with the position's own mint; allowed is that pool exactly, and for a
// position of a pump.fun curve also the canonical PumpSwap pool of its mint, where a migration puts it. Written before
// src/app/exit-pool.ts. Every address here is made from made-up bytes; the canonical pool is worked out by the reference of
// tests/unit/venues/pda-ref.ts, not by the code under test. Readings:
// - R560: the record's own pool is compared as text. "A mint that is no address: false" is about the canonical pool, which
//   cannot be worked out then; it does not take the record's own pool away.
// - R561: the missing position is StorageError 'row-missing' (s.24.20 writes "missing-row").
// - R562: "never throws" holds for every value; a getter that throws is not one (T1 may catch nothing inside its
//   transaction, C32), so T1 and the exit step copy the pool's three fields before they ask.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import * as exitPoolFile from '../../../src/app/exit-pool.ts';
import { exitPoolAllowed, exitPoolRecord, type ExitPoolRecord } from '../../../src/app/exit-pool.ts';
import { base58Of } from '../../../src/core/encode.ts';
import type { ApprovedPool } from '../../../src/risk/recheck.ts';
import { exitOrder, landBuy } from '../storage/landed-buy.ts';
import { storageError } from '../storage/helpers.ts';
import { PROGRAM } from '../venues/layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from '../venues/pda-ref.ts';
import { openPosition } from './tx-world.ts';
import { T, setUpDb } from './world.ts';

const WSOL = 'So11111111111111111111111111111111111111112';
const madeUp = (n: number): string => base58Of(new Uint8Array(32).fill(n));
const [MINT, OTHER_MINT, POOL, OTHER_POOL] = [madeUp(7), madeUp(13), madeUp(9), madeUp(21)];
/** The canonical PumpSwap pool of a mint: index 0, made by the mint's pool authority, against `quote`. */
const canonical = (mint: string, quote = WSOL): string => {
  const maker = refFindPda([utf8('pool-authority'), keyBytesOf(mint)], PROGRAM.pump).address;
  return refFindPda([utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(maker), keyBytesOf(mint), keyBytesOf(quote)], PROGRAM.pumpswap).address;
};
const HOME = canonical(MINT);
const ID = `ps_${'a1'.repeat(16)}`;

const rec = (over: Partial<ExitPoolRecord> = {}): ExitPoolRecord => ({ venue: 'pumpswap', pool: POOL, mint: MINT, ...over });
const CURVE = rec({ venue: 'pump-curve' });
const pool = (over: Partial<ApprovedPool> = {}): ApprovedPool => ({ id: POOL, venue: 'pumpswap', quoteMint: WSOL, ...over });

describe('the exit pool file', () => {
  it('exports the record and the check only', () => {
    assert.deepEqual(Object.keys(exitPoolFile).sort(), ['exitPoolAllowed', 'exitPoolRecord']);
  });
});

describe('exitPoolRecord: the pool of the last landed order, with the position\'s own mint', () => {
  const withBook = (fn: (db: ReturnType<typeof setUpDb>) => void): void => {
    const db = setUpDb();
    try {
      fn(db);
    } finally {
      db.close();
    }
  };

  it('the buy\'s venue and pool and nothing more, frozen; null without a landed order; a position that is not there is a missing row (P: null for it)', () => {
    withBook((db) => {
      landBuy(db, { id: ID, mint: MINT, pool: POOL, venue: 'pump-curve', openedAt: T - 10_000 });
      const got = db.transaction((tx) => exitPoolRecord(tx, ID));
      assert.deepEqual({ ...got }, { venue: 'pump-curve', pool: POOL, mint: MINT }); // P204: no `migrated`
      assert.ok(Object.isFrozen(got));
      openPosition(db, 'ps_sql', OTHER_MINT);
      assert.equal(db.transaction((tx) => exitPoolRecord(tx, 'ps_sql')), null);
      storageError(() => db.transaction((tx) => exitPoolRecord(tx, `ps_${'d4'.repeat(16)}`)), 'row-missing');
    });
  });

  it('after a sell that landed in the canonical pool the record is that pool; a failed one leaves the curve; another position\'s orders are not asked (P: any status, any position)', () => {
    withBook((db) => {
      const other = `ps_${'b2'.repeat(16)}`;
      landBuy(db, { id: ID, mint: MINT, pool: POOL, venue: 'pump-curve', openedAt: T - 10_000 });
      landBuy(db, { id: other, mint: OTHER_MINT, pool: OTHER_POOL, openedAt: T - 5_000 });
      const read = (): unknown => ({ ...db.transaction((tx) => exitPoolRecord(tx, ID)) });
      assert.deepEqual(read(), CURVE);
      exitOrder(db, { positionId: ID, pool: HOME, venue: 'pumpswap', status: 'failed', at: T });
      assert.deepEqual(read(), CURVE);
      exitOrder(db, { positionId: ID, pool: HOME, venue: 'pumpswap', status: 'landed', at: T + 1 });
      assert.deepEqual(read(), rec({ pool: HOME }));
      exitOrder(db, { positionId: other, pool: OTHER_POOL, venue: 'pumpswap', status: 'landed', at: T + 2 });
      assert.deepEqual(read(), rec({ pool: HOME }));
    });
  });
});

describe('exitPoolAllowed: that pool, or the canonical one of a curve\'s mint', () => {
  const cases: readonly (readonly [string, ExitPoolRecord | null, ApprovedPool, boolean])[] = [
    ['the pool it was bought in', rec(), pool(), true],
    ['the curve it was bought on', CURVE, pool({ venue: 'pump-curve' }), true],
    ['a Raydium pool, exactly', rec({ venue: 'raydium-cpmm' }), pool({ venue: 'raydium-cpmm' }), true],
    ['another pool of the venue (P: the venue alone)', rec(), pool({ id: OTHER_POOL }), false],
    ['another curve', CURVE, pool({ venue: 'pump-curve', id: OTHER_POOL }), false],
    ['the right id under another venue (P: the id alone)', rec(), pool({ venue: 'raydium-cpmm' }), false],
    ['the curve\'s own id as a PumpSwap pool', CURVE, pool(), false],
    ['another quote mint (P: the quote not asked)', rec(), pool({ quoteMint: OTHER_MINT }), false],
    ['no quote mint', rec(), pool({ quoteMint: '' }), false],
    ['an id with a space', rec(), pool({ id: `${POOL} ` }), false],
    ['no record (P: nothing known, so anything)', null, pool(), false],
    ['no record, the canonical pool', null, pool({ id: HOME }), false],
    ['migrated: the canonical pool of its mint', CURVE, pool({ id: HOME }), true],
    ['its canonical pool against another quote mint', CURVE, pool({ id: canonical(MINT, OTHER_MINT), quoteMint: OTHER_MINT }), false],
    ['that pool said to be against wSOL (P: the quote mint of the pool not in its address)', CURVE, pool({ id: canonical(MINT, OTHER_MINT) }), false],
    ['a PumpSwap pool of the mint that is not canonical', CURVE, pool({ id: OTHER_POOL }), false],
    ['the canonical pool of another mint', CURVE, pool({ id: canonical(OTHER_MINT) }), false],
    ['the canonical id on the curve\'s venue', CURVE, pool({ id: HOME, venue: 'pump-curve' }), false],
    ['the canonical id on Raydium', CURVE, pool({ id: HOME, venue: 'raydium-cpmm' }), false],
    ['a PumpSwap position: never a curve (P: the move read both ways)', rec({ pool: HOME }), pool({ venue: 'pump-curve' }), false],
    ['a PumpSwap position in another pool: the canonical one neither', rec(), pool({ id: HOME }), false],
    ['a Raydium position: the canonical one neither', rec({ venue: 'raydium-cpmm' }), pool({ id: HOME }), false],
    ['a curve whose mint is no address: no canonical pool (P: a throw)', rec({ venue: 'pump-curve', mint: 'MintA' }), pool({ id: HOME }), false],
    ['but its own curve, as text (R560)', rec({ venue: 'pump-curve', mint: 'MintA', pool: 'PoolA' }), pool({ venue: 'pump-curve', id: 'PoolA' }), true],
  ];
  for (const [what, record, asked, want] of cases) {
    it(`${what}: ${want}`, () => {
      assert.equal(exitPoolAllowed(record, asked), want);
    });
  }

  it('a value that is no pool is false, never a throw', () => {
    const wrong: readonly unknown[] = [null, undefined, 0, 1n, true, '', POOL, [], [POOL], {}, () => POOL, { id: POOL }, { id: POOL, venue: 'pumpswap' }, { ...pool(), id: null }, { ...pool(), id: 7 }, { ...pool(), id: [POOL] }, { ...pool(), venue: null }, { ...pool(), quoteMint: [WSOL] }];
    for (const record of [null, rec(), CURVE, rec({ mint: '' }), rec({ venue: 'pump-curve', mint: '' })]) {
      for (const [i, v] of wrong.entries()) {
        assert.equal(exitPoolAllowed(record, v as ApprovedPool), false, `value ${i}`);
      }
    }
  });

  it('property: of every venue, id, mint and quote it says yes to the record\'s own pool and the canonical one of a curve, and to nothing else', () => {
    const ids = [POOL, OTHER_POOL, HOME, canonical(OTHER_MINT), canonical(MINT, OTHER_MINT), 'PoolA'];
    const venue = fc.constantFrom('pump-curve' as const, 'pumpswap' as const, 'raydium-cpmm' as const);
    const home: Readonly<Record<string, string>> = { [MINT]: HOME, [OTHER_MINT]: canonical(OTHER_MINT) };
    let [yes, moved] = [0, 0];
    fc.assert(
      fc.property(
        fc.record({ venue, pool: fc.constantFrom(...ids), mint: fc.constantFrom(MINT, OTHER_MINT, 'MintA') }),
        fc.record({ venue, id: fc.constantFrom(...ids), quoteMint: fc.oneof({ weight: 4, arbitrary: fc.constant(WSOL) }, { weight: 1, arbitrary: fc.constantFrom(OTHER_MINT, '', 'WSOL') }) }),
        (record, asked) => {
          const same = asked.venue === record.venue && asked.id === record.pool;
          const migrated = record.venue === 'pump-curve' && asked.venue === 'pumpswap' && asked.id === home[record.mint];
          const want = asked.quoteMint === WSOL && (same || migrated);
          assert.equal(exitPoolAllowed(record, asked), want);
          yes += want ? 1 : 0;
          moved += want && !same ? 1 : 0;
        },
      ),
      { numRuns: 1_500, seed: 324_207 },
    );
    assert.ok(yes >= 50 && moved >= 5, `${yes} allowed, ${moved} of them migrated`);
  });
});
