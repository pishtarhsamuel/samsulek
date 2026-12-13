// venues/fees.ts, step 3c-3 (PHASE3_DESIGN s.16.3; the 3c-3 contract's "venues/fees.ts"): feeBand, curveFeeCandidates
// and swapFeeCandidates. Written from the contract before reading the code. Sets are compared order-free (the order
// is not part of the contract). Every answer that is not 'fee-unexpected' is also held to the shape every answer
// must have: frozen lists and sets, no duplicates, near inside all, totals at most 4,999, 1 to 128 sets a list.
// Tables are synthetic; the live curve FeeConfig's shape (every table 0/95/30) is VERIFIED_FACTS s.13's.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Bps } from '../../../src/core/units.ts';
import { FEE_RULES, curveFeeCandidates, feeBand, swapFeeCandidates, type FeeCandidates } from '../../../src/venues/fees.ts';
import type { FeeTier } from '../../../src/venues/math.ts';
import { LIVE_CURVE, RULES, assertCandidateShape, config, parts, refBand, refCurve, refSwap, setOf, tier, type RefConfig } from './fee-ref.ts';
import { keyOf } from './layouts.ts';

type Answer = FeeCandidates | 'fee-unexpected';

/** An answer that must be candidates: checked for shape, returned as {near, all} sorted keys. */
function sets(a: Answer, what = 'the answer'): { near: string[]; all: string[] } {
  assert.notEqual(a, 'fee-unexpected', `${what}: expected candidates, got 'fee-unexpected'`);
  const c = a as FeeCandidates;
  assertCandidateShape(c, what);
  return { near: setOf(c.near), all: setOf(c.all) };
}

const COIN_CREATOR: Address = keyOf(66);
const curve = (cfg: RefConfig, creatorFeeBps: number, createdAtSlot: bigint | null, tax: number, contextSlot: bigint, creator: Address | null = COIN_CREATOR): Answer =>
  curveFeeCandidates(cfg, { creatorFeeBps: creatorFeeBps as Bps, createdAtSlot: createdAtSlot as Slot | null, creator }, { block0TaxBps: tax as Bps }, contextSlot as Slot);
const swap = (cfg: RefConfig, mc: bigint, o: { creatorFeeBps?: number; coinCreator?: Address | null; mayhem?: boolean } = {}): Answer =>
  swapFeeCandidates(cfg, { creatorFeeBps: (o.creatorFeeBps ?? 0) as Bps, coinCreator: o.coinCreator === undefined ? COIN_CREATOR : o.coinCreator, mayhem: o.mayhem ?? false }, mc);

const swapTable = (thresholds: readonly bigint[]): RefConfig =>
  config({ tiers: thresholds.map((t, i) => tier(t, 1 + (i % 3), 90 - i, 20 + i)) });
/** The set of tier i of swapTable (no variants). */
const tierKey = (i: number): string => `${1 + (i % 3)}/${90 - i}/${20 + i}`;
const keysOfTiers = (idx: readonly number[]): string[] => idx.map(tierKey).sort();

describe('FEE_RULES and feeBand (lo = floor(mc x 9,700 / 10,000), hi = ceil(mc x 10,300 / 10,000))', () => {
  it('FEE_RULES keeps its four numbers and is frozen', () => {
    assert.deepEqual({ ...FEE_RULES }, RULES);
    assert.ok(Object.isFrozen(FEE_RULES));
  });

  it('a market cap of 0 gives the band 0..0, and 1 gives 0..2 (floor below, ceiling above)', () => {
    assert.deepEqual({ ...feeBand(0n) }, { lo: 0n, hi: 0n });
    assert.deepEqual({ ...feeBand(1n) }, { lo: 0n, hi: 2n });
    assert.deepEqual({ ...feeBand(3n) }, { lo: 2n, hi: 4n });
  });

  it('a market cap that divides evenly gives exactly 97% and 103%', () => {
    assert.deepEqual({ ...feeBand(100n) }, { lo: 97n, hi: 103n });
    assert.deepEqual({ ...feeBand(9_700_000_000n) }, { lo: 9_409_000_000n, hi: 9_991_000_000n });
    assert.deepEqual({ ...feeBand(10_300_000_000n) }, { lo: 9_991_000_000n, hi: 10_609_000_000n });
  });

  it('a market cap with a remainder rounds lo down and hi up, by one unit each', () => {
    assert.deepEqual({ ...feeBand(34n) }, { lo: 32n, hi: 36n });
    assert.deepEqual({ ...feeBand(10_001n) }, { lo: 9_700n, hi: 10_302n });
    assert.deepEqual({ ...feeBand(9_708_737_862n) }, { lo: 9_417_475_726n, hi: 9_999_999_998n });
    assert.deepEqual({ ...feeBand(10_309_278_351n) }, { lo: 10_000_000_000n, hi: 10_618_556_702n });
  });

  it('a market cap far above a u64 stays exact (bigint, no float)', () => {
    const mc = (1n << 100n) + 12_345n;
    assert.deepEqual({ ...feeBand(mc) }, refBand(mc));
    assert.deepEqual({ ...feeBand((1n << 64n) - 1n) }, refBand((1n << 64n) - 1n));
  });

  it('a negative market cap is a TypeError', () => {
    assert.throws(() => feeBand(-1n), TypeError);
    assert.throws(() => feeBand(-(10n ** 30n)), TypeError);
  });
});

describe('curveFeeCandidates: the four tables, the creator variant and the block 0 tax twin', () => {
  it('the live curve FeeConfig (0/95/30 in every table), no creator fee, no creation slot: one set, near = all', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, null, 100, 1_000n)), { near: ['0/95/30'], all: ['0/95/30'] });
  });

  it('every distinct set of flat, fee_tiers, stable_fee_tiers and exotic is a candidate, each once', () => {
    const cfg = config({
      flat: parts(0, 95, 30),
      tiers: [tier(0n, 0, 90, 25), tier(500n, 0, 80, 20)],
      stable: [tier(0n, 0, 70, 10)],
      exotic: parts(0, 95, 30), // the same as flat: one candidate
    });
    const want = ['0/70/10', '0/80/20', '0/90/25', '0/95/30'];
    assert.deepEqual(sets(curve(cfg, 0, null, 100, 1_000n)), { near: want, all: want });
    const ref = refCurve(cfg, { creatorFeeBps: 0, createdAtSlot: null, creator: 'set' }, { block0TaxBps: 100 }, 1_000n);
    assert.ok(ref !== 'fee-unexpected');
    assert.deepEqual(setOf(ref.all), want, 'the test statement agrees');
  });

  it('the thresholds are ignored on a curve: tables out of order, not from 0, with equal thresholds, are still read', () => {
    const cfg = config({ tiers: [tier(900n, 0, 60, 30), tier(5n, 0, 61, 30), tier(5n, 0, 62, 30)], stable: [tier(7n, 0, 63, 30), tier(1n, 0, 64, 30)] });
    const want = ['0/60/30', '0/61/30', '0/62/30', '0/63/30', '0/64/30', '0/95/30'];
    assert.deepEqual(sets(curve(cfg, 0, null, 0, 1n)), { near: want, all: want });
  });

  it('empty fee_tiers and stable_fee_tiers leave flat and exotic as the candidates', () => {
    const cfg = config({ flat: parts(0, 95, 30), tiers: [], stable: [], exotic: parts(0, 90, 5) });
    assert.deepEqual(sets(curve(cfg, 0, null, 0, 1n)).all, ['0/90/5', '0/95/30']);
  });

  it('an lp part other than 0 in any of the four tables is fee-unexpected', () => {
    assert.equal(curve(config({ flat: parts(1, 95, 30) }), 0, null, 0, 1n), 'fee-unexpected');
    assert.equal(curve(config({ tiers: [tier(0n, 0, 95, 30), tier(10n, 2, 95, 30)] }), 0, null, 0, 1n), 'fee-unexpected');
    assert.equal(curve(config({ stable: [tier(0n, 25, 5, 0)] }), 0, null, 0, 1n), 'fee-unexpected');
    assert.equal(curve(config({ exotic: parts(20, 5, 5) }), 0, null, 0, 1n), 'fee-unexpected');
  });

  it('a non-zero curve creator fee adds a variant with it as the creator part, and the base set stays', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 77, null, 100, 1_000n)).all, ['0/95/30', '0/95/77']);
    const cfg = config({ flat: parts(0, 95, 30), tiers: [tier(0n, 0, 90, 10)], stable: [], exotic: parts(0, 95, 30) });
    const want = ['0/90/10', '0/90/50', '0/95/30', '0/95/50'];
    assert.deepEqual(sets(curve(cfg, 50, null, 0, 1n)), { near: want, all: want });
  });

  it('a creator fee equal to the table creator part adds no duplicate', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 30, null, 100, 1_000n)), { near: ['0/95/30'], all: ['0/95/30'] });
  });

  it('a null curve creator adds each table set with creator 0 too (R2 part 3, risk 3); a set creator does not', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, null, 100, 1_000n, null)), { near: ['0/95/0', '0/95/30'], all: ['0/95/0', '0/95/30'] });
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, null, 100, 1_000n, COIN_CREATOR)).all, ['0/95/30']);
    const want = ['0/95/0', '0/95/30', '0/95/77'];
    assert.deepEqual(sets(curve(LIVE_CURVE, 77, null, 100, 1_000n, null)), { near: want, all: want }, 'the creator fee and creator 0, both');
    const cfg = config({ flat: parts(0, 95, 30), tiers: [tier(0n, 0, 90, 0)], stable: [], exotic: parts(0, 95, 30) });
    assert.deepEqual(sets(curve(cfg, 0, null, 0, 1n, null)).all, ['0/90/0', '0/95/0', '0/95/30'], 'a table set already at creator 0: no duplicate');
  });

  it('a null curve creator inside the block 0 window: the creator-0 sets get their tax twins too', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 1_000n, 100, 1_000n, null)).all, ['0/195/0', '0/195/30', '0/95/0', '0/95/30']);
  });

  it('the block 0 tax twin: at the creation slot and below it, every set also gets protocol + tax; the set without it stays', () => {
    const at = sets(curve(LIVE_CURVE, 0, 1_000n, 100, 1_000n));
    assert.deepEqual(at, { near: ['0/195/30', '0/95/30'], all: ['0/195/30', '0/95/30'] });
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 1_000n, 100, 999n)).all, ['0/195/30', '0/95/30']);
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 1_000n, 100, 0n)).all, ['0/195/30', '0/95/30']);
  });

  it('no tax twin one slot after the creation slot, nor for a null creation slot, nor when the tax is 0', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 1_000n, 100, 1_001n)).all, ['0/95/30']);
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, null, 100, 0n)).all, ['0/95/30']);
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 1_000n, 0, 1_000n)).all, ['0/95/30']);
  });

  it('the tax twin uses the tax read (500 bps here), not a constant', () => {
    assert.deepEqual(sets(curve(LIVE_CURVE, 0, 7n, 500, 7n)).all, ['0/595/30', '0/95/30']);
  });

  it('the creator variant also gets its tax twin: four sets from one', () => {
    const want = ['0/195/30', '0/195/77', '0/95/30', '0/95/77'];
    assert.deepEqual(sets(curve(LIVE_CURVE, 77, 478_988_515n, 100, 478_988_515n)), { near: want, all: want });
  });

  it('a twin equal to another base set is not duplicated', () => {
    const cfg = config({ flat: parts(0, 95, 30), tiers: [tier(0n, 0, 195, 30)], stable: [], exotic: parts(0, 95, 30) });
    assert.deepEqual(sets(curve(cfg, 0, 10n, 100, 10n)).all, ['0/195/30', '0/295/30', '0/95/30']);
  });

  it('the 4,999 rule: a set totalling 4,999 is kept; 5,000 is fee-unexpected, whether in a table, a creator variant or a tax twin', () => {
    assert.deepEqual(sets(curve(config({ flat: parts(0, 4_969, 30) }), 0, null, 0, 1n)).all, ['0/4969/30', '0/95/30']);
    assert.equal(curve(config({ flat: parts(0, 4_970, 30) }), 0, null, 0, 1n), 'fee-unexpected');
    assert.deepEqual(sets(curve(config({ flat: parts(0, 4_900, 30) }), 99, null, 0, 1n)).all, ['0/4900/30', '0/4900/99', '0/95/30', '0/95/99']);
    assert.equal(curve(config({ flat: parts(0, 4_900, 30) }), 100, null, 0, 1n), 'fee-unexpected');
    assert.deepEqual(sets(curve(config({ flat: parts(0, 4_869, 30) }), 0, 5n, 100, 5n)).all, ['0/195/30', '0/4869/30', '0/4969/30', '0/95/30']);
    assert.equal(curve(config({ flat: parts(0, 4_870, 30) }), 0, 5n, 100, 5n), 'fee-unexpected');
    assert.deepEqual(sets(curve(config({ flat: parts(0, 4_870, 30) }), 0, 5n, 100, 6n)).all, ['0/4870/30', '0/95/30'], 'one slot later: no twin, 4,900 kept');
    assert.equal(curve(LIVE_CURVE, 0, 5n, 5_000, 5n), 'fee-unexpected');
  });

  it('the 128 rule: 32 base sets x creator x tax = 128 sets are kept; 33 base sets (132) are fee-unexpected', () => {
    const base = (n: number): RefConfig =>
      config({ flat: parts(0, 10, 5), tiers: Array.from({ length: n - 1 }, (_v, i) => tier(BigInt(i), 0, 11 + i, 5)), stable: [], exotic: parts(0, 10, 5) });
    const ok = sets(curve(base(32), 77, 9n, 100, 9n));
    assert.equal(ok.all.length, 128);
    assert.equal(ok.near.length, 128);
    assert.equal(curve(base(33), 77, 9n, 100, 9n), 'fee-unexpected');
    assert.equal(sets(curve(base(33), 77, 9n, 100, 10n)).all.length, 66, 'after the creation slot, no twin: 66 sets');
  });

  it('128 distinct table sets are kept and 129 are fee-unexpected', () => {
    const many = (n: number): RefConfig =>
      config({ flat: parts(0, 1, 1), tiers: Array.from({ length: n - 1 }, (_v, i) => tier(0n, 0, 2 + i, 1)), stable: [], exotic: parts(0, 1, 1) });
    assert.equal(sets(curve(many(128), 0, null, 0, 1n)).all.length, 128);
    assert.equal(curve(many(129), 0, null, 0, 1n), 'fee-unexpected');
  });

  it('the answer lists are frozen and each set in them is frozen', () => {
    const a = curve(config({ tiers: [tier(5n, 0, 90, 30)] }), 77, 3n, 100, 3n);
    sets(a);
    const c = a as FeeCandidates;
    assert.ok(Object.isFrozen(c.near) && Object.isFrozen(c.all));
    for (const f of [...c.near, ...c.all]) {
      assert.ok(Object.isFrozen(f));
    }
  });
});

describe('swapFeeCandidates: the market-cap band over fee_tiers', () => {
  // T = 103 x 97 x 10^6: the band's edges at T / 1.03 = 9.7e9 and T / 0.97 = 10.3e9 are whole numbers
  const T = 9_991_000_000n;
  const TABLE = swapTable([0n, T, 2n * T]);

  it('a market cap of 0 is near the first tier only', () => {
    assert.deepEqual(sets(swap(TABLE, 0n)).near, keysOfTiers([0]));
  });

  it('the tier above is near from threshold / 1.03 (hi = threshold), and not one unit below it', () => {
    assert.deepEqual(sets(swap(TABLE, 9_699_999_999n)).near, keysOfTiers([0]), 'hi = T - 1: tier 1 outside');
    assert.deepEqual(sets(swap(TABLE, 9_700_000_000n)).near, keysOfTiers([0, 1]), 'hi = T: tier 1 inside');
    assert.deepEqual(sets(swap(TABLE, 9_700_000_001n)).near, keysOfTiers([0, 1]));
  });

  it('the tier below stays near until threshold / 0.97 (lo = threshold), and not one unit above it', () => {
    assert.deepEqual(sets(swap(TABLE, 10_299_999_999n)).near, keysOfTiers([0, 1]), 'lo = T - 1: tier 0 inside');
    assert.deepEqual(sets(swap(TABLE, 10_300_000_000n)).near, keysOfTiers([1]), 'lo = T: tier 0 outside');
    assert.deepEqual(sets(swap(TABLE, 10_300_000_001n)).near, keysOfTiers([1]));
  });

  it('a market cap at the threshold x 0.97 and x 1.03 is near both tiers around it', () => {
    assert.deepEqual(sets(swap(TABLE, (T * 97n) / 100n)).near, keysOfTiers([0]), 'T x 0.97: hi = T x 0.9991, below T');
    assert.deepEqual(sets(swap(TABLE, T)).near, keysOfTiers([0, 1]));
    assert.deepEqual(sets(swap(TABLE, (T * 103n) / 100n)).near, keysOfTiers([0, 1]), 'T x 1.03: lo = T x 0.9991, below T');
  });

  it('hi is a ceiling: a tier starting at ceil(mc x 1.03) is near, one unit lower market cap it is not', () => {
    const t = swapTable([0n, 9_999_999_998n]); // mc 9,708,737,862 x 1.03 = 9,999,999,997.86
    assert.deepEqual(sets(swap(t, 9_708_737_862n)).near, keysOfTiers([0, 1]));
    assert.deepEqual(sets(swap(t, 9_708_737_861n)).near, keysOfTiers([0]));
  });

  it('lo is a floor: the tier below a threshold of floor(mc x 0.97) + 1 is near, one unit higher market cap it is not', () => {
    const t = swapTable([0n, 10_000_000_001n]); // mc 10,309,278,351 x 0.97 = 10,000,000,000.47
    assert.deepEqual(sets(swap(t, 10_309_278_351n)).near, keysOfTiers([0, 1]));
    assert.deepEqual(sets(swap(t, 10_309_278_352n)).near, keysOfTiers([1]));
  });

  it('the last tier covers everything above its threshold', () => {
    assert.deepEqual(sets(swap(TABLE, 10n ** 30n)).near, keysOfTiers([2]));
    assert.deepEqual(sets(swap(TABLE, 2n * T)).near, keysOfTiers([1, 2]));
    const one = swapTable([0n]);
    assert.deepEqual(sets(swap(one, 0n)).near, keysOfTiers([0]));
    assert.deepEqual(sets(swap(one, 10n ** 25n)).near, keysOfTiers([0]));
  });

  it('a wide band meets several tiers: every tier whose range meets it is near', () => {
    const t = swapTable([0n, 100n, 101n, 102n, 103n, 104n, 200n]);
    assert.deepEqual(sets(swap(t, 101n)).near, keysOfTiers([0, 1, 2, 3, 4, 5]), 'band 97..105: the tiers from 0 to the one at 104; not 200');
  });

  it('all is the whole table at any market cap', () => {
    const t = swapTable(Array.from({ length: 25 }, (_v, i) => (i === 0 ? 0n : BigInt(i) * 4_000_000_000_000n + BigInt(i))));
    const every = keysOfTiers(Array.from({ length: 25 }, (_v, i) => i));
    for (const mc of [0n, 1n, 50_000_000_000_000n, 10n ** 20n]) {
      assert.deepEqual(sets(swap(t, mc)).all, every, `mc ${mc}`);
    }
    assert.equal(sets(swap(t, 1n)).near.length, 1);
  });

  it('a mayhem pool: near = all, at any market cap', () => {
    for (const mc of [0n, T, 10n ** 30n]) {
      const s = sets(swap(TABLE, mc, { mayhem: true }));
      assert.deepEqual(s.near, keysOfTiers([0, 1, 2]));
      assert.deepEqual(s.all, keysOfTiers([0, 1, 2]));
    }
  });

  it('a non-zero pool creator fee adds a variant of each tier in both lists', () => {
    const s = sets(swap(TABLE, 0n, { creatorFeeBps: 77 }));
    assert.deepEqual(s.near, ['1/90/20', '1/90/77']);
    assert.deepEqual(s.all, ['1/90/20', '1/90/77', '2/89/21', '2/89/77', '3/88/22', '3/88/77']);
  });

  it('a null coin creator adds a variant with creator 0 in both lists', () => {
    const s = sets(swap(TABLE, 0n, { coinCreator: null }));
    assert.deepEqual(s.near, ['1/90/0', '1/90/20']);
    assert.deepEqual(s.all, ['1/90/0', '1/90/20', '2/89/0', '2/89/21', '3/88/0', '3/88/22']);
  });

  it('both variants together: three sets a tier; none when the fee is 0 and the coin creator is set', () => {
    const s = sets(swap(TABLE, 10n ** 30n, { creatorFeeBps: 5, coinCreator: null }));
    assert.deepEqual(s.near, ['3/88/0', '3/88/22', '3/88/5']);
    assert.equal(s.all.length, 9);
    assert.deepEqual(sets(swap(TABLE, 10n ** 30n)).near, ['3/88/22']);
  });

  it('a variant equal to the tier set is not duplicated (override = the tier creator part; tier creator already 0)', () => {
    assert.deepEqual(sets(swap(TABLE, 0n, { creatorFeeBps: 20 })).near, ['1/90/20']);
    const zero = config({ tiers: [tier(0n, 25, 5, 0)] });
    assert.deepEqual(sets(swap(zero, 0n, { coinCreator: null })).all, ['25/5/0']);
  });

  it('two tiers with the same parts give one set', () => {
    const t = config({ tiers: [tier(0n, 2, 93, 30), tier(1_000n, 2, 93, 30), tier(2_000n, 2, 80, 30)] });
    const s = sets(swap(t, 1_000n));
    assert.deepEqual(s.near, ['2/93/30']);
    assert.deepEqual(s.all, ['2/80/30', '2/93/30']);
  });

  it('flat, stable_fee_tiers and exotic are not used, even when they are out of order or huge', () => {
    const t = config({ flat: parts(9_000, 900, 99), tiers: [tier(0n, 2, 93, 30)], stable: [tier(5n, 0, 9_999, 0), tier(1n, 1, 1, 1)], exotic: parts(20, 5, 5) });
    assert.deepEqual(sets(swap(t, 0n)), { near: ['2/93/30'], all: ['2/93/30'] });
  });

  it('a bad table is fee-unexpected: empty, not starting at 0, a repeated or falling threshold, a tier total of 10,000', () => {
    assert.equal(swap(config({ tiers: [] }), 0n), 'fee-unexpected');
    assert.equal(swap(config({ tiers: [tier(1n, 2, 93, 30)] }), 5n), 'fee-unexpected');
    assert.equal(swap(swapTable([0n, 5n, 5n]), 0n), 'fee-unexpected');
    assert.equal(swap(swapTable([0n, 5n, 3n]), 0n), 'fee-unexpected');
    assert.equal(swap(config({ tiers: [tier(0n, 2, 93, 30), tier(10n ** 15n, 0, 9_970, 30)] }), 0n), 'fee-unexpected');
    assert.equal(swap(config({ tiers: [tier(0n, 10_000, 0, 0)] }), 0n, { mayhem: true }), 'fee-unexpected');
  });

  it('the 4,999 rule: a tier totalling 4,999 is kept, 5,000 is fee-unexpected even far outside the band (all holds it)', () => {
    assert.deepEqual(sets(swap(config({ tiers: [tier(0n, 25, 4_944, 30)] }), 0n)).all, ['25/4944/30']);
    assert.equal(swap(config({ tiers: [tier(0n, 25, 4_945, 30)] }), 0n), 'fee-unexpected');
    assert.equal(swap(config({ tiers: [tier(0n, 2, 93, 30), tier(10n ** 18n, 25, 4_945, 30)] }), 0n), 'fee-unexpected');
  });

  it('the 4,999 rule applies to a creator variant too', () => {
    const t = config({ tiers: [tier(0n, 25, 4_900, 10)] });
    assert.deepEqual(sets(swap(t, 0n, { creatorFeeBps: 74 })).all, ['25/4900/10', '25/4900/74']);
    assert.equal(swap(t, 0n, { creatorFeeBps: 75 }), 'fee-unexpected');
  });

  it('the 128 rule: 128 tiers are kept, 129 are fee-unexpected; 43 tiers x 3 variants (129) are fee-unexpected, 42 x 3 kept', () => {
    const table = (n: number): RefConfig => config({ tiers: Array.from({ length: n }, (_v, i): FeeTier => tier(BigInt(i) * 1_000n, 0, 10 + i, 1)) });
    assert.equal(sets(swap(table(128), 0n)).all.length, 128);
    assert.equal(swap(table(129), 0n), 'fee-unexpected');
    assert.equal(sets(swap(table(42), 0n, { creatorFeeBps: 77, coinCreator: null })).all.length, 126);
    assert.equal(swap(table(43), 0n, { creatorFeeBps: 77, coinCreator: null }), 'fee-unexpected');
  });

  it('near is always inside all, and each answer equals the contract statement (fee-ref.ts) at many market caps', () => {
    const t = swapTable([0n, 1_000n, 1_030n, 1_031n, 5_000n, 5_001n, 90_000n]);
    for (let mc = 0n; mc <= 100_000n; mc += mc < 6_000n ? 1n : 997n) {
      for (const o of [{}, { creatorFeeBps: 9 }, { coinCreator: null }, { mayhem: true }]) {
        const a = swap(t, mc, o);
        const ref = refSwap(t, { creatorFeeBps: 0, coinCreator: COIN_CREATOR, mayhem: false, ...o }, mc);
        assert.ok(ref !== 'fee-unexpected');
        assert.deepEqual(sets(a, `mc ${mc}`), { near: setOf(ref.near), all: setOf(ref.all) }, `mc ${mc} ${JSON.stringify(o)}`);
      }
    }
  });

  it('the answer lists are frozen and each set in them is frozen, variants included', () => {
    const t = config({ tiers: [tier(0n, 2, 93, 30), tier(9n, 2, 90, 30)] });
    const c = swap(t, 0n, { creatorFeeBps: 40, coinCreator: null }) as FeeCandidates;
    sets(c);
    assert.ok(Object.isFrozen(c.near) && Object.isFrozen(c.all));
    for (const f of [...c.near, ...c.all]) {
      assert.ok(Object.isFrozen(f));
    }
  });
});
