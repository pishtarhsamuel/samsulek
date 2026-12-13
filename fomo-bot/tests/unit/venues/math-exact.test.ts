// The chain's exact swap rules (PHASE3_DESIGN s.16.1, step 3c-1; VERIFIED_FACTS s.13 "U26: pump.fun curve rounding
// (chain)", "U26: PumpSwap rounding (chain)", "Block 0 tax is on"): partFees, curveSellExact, curveBuyExactQuoteIn,
// swapSellExact and swapBuyExactQuoteIn on hand vectors (computed by hand and with a separate Python transcription of
// s.13), on every edge s.16.1 names, on every input error, and exhaustively on every amount from 0 to 50,000 for each
// live fee set against the reference tests/reference/venue-chain.ts (invariant 8, proof steps 1a and 1c).
// Written before the code, without reading it (an independent check). Each test name says which rule a failure breaks.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AmountError, bps, lamports, tokenUnits, type Lamports, type TokenUnits } from '../../../src/core/units.ts';
import {
  CurveCompleteError,
  curveBuyExactQuoteIn,
  curveSellExact,
  curveState,
  partFees,
  swapBuyExactQuoteIn,
  swapSellExact,
  type CurveState,
  type FeeParts,
} from '../../../src/venues/math.ts';
import {
  refCurveBuyExactQuoteIn,
  refCurveSell,
  refSwapBuyExactQuoteIn,
  refSwapSell,
  type RefBuy,
  type RefSell,
} from '../../reference/venue-chain.ts';

const U64_MAX = (1n << 64n) - 1n;
const SOL = 1_000_000_000n;

const fp = (lp: number, protocol: number, creator: number): FeeParts => ({
  lpBps: bps(lp),
  protocolBps: bps(protocol),
  creatorBps: bps(creator),
});
/** Parts that bps() would refuse, to reach the functions' own checks. */
const rawParts = (lp: unknown, protocol: unknown, creator: unknown): FeeParts =>
  ({ lpBps: lp, protocolBps: protocol, creatorBps: creator }) as unknown as FeeParts;

// The live sets (s.16.1 proof 1c): the curve today and in its creation slot (protocol 95 + block 0 tax 100, one
// part); PumpSwap's first tier, two of its high tiers, the exotic flat set and the non-canonical flat set.
const CURVE_SETS: readonly (readonly [string, FeeParts])[] = [
  ['0/95/30', fp(0, 95, 30)],
  ['0/195/30 (block 0 tax)', fp(0, 195, 30)],
];
const SWAP_SETS: readonly (readonly [string, FeeParts])[] = [
  ['2/93/30', fp(2, 93, 30)],
  ['20/5/95', fp(20, 5, 95)],
  ['20/5/30', fp(20, 5, 30)],
  ['20/5/5', fp(20, 5, 5)],
  ['25/5/0', fp(25, 5, 0)],
];

const curve = (vq: bigint, vt: bigint, real: bigint): CurveState =>
  curveState({ virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits(real), complete: false });
/** A fresh SOL curve (VERIFIED_FACTS s.13: virtual - real tokens = 279.9e12 on every non-mayhem active curve). */
const FRESH = curve(30_000_000_000n, 1_073_000_000_000_000n, 793_100_000_000_000n);
/** The same k at 50 SOL of virtual quote. */
const MID = curve(50_000_000_000n, 643_800_000_000_000n, 363_900_000_000_000n);
/** The same k with 50,000,000 real tokens left: the realToken cap starts at about 20,600 lamports. */
const LATE = curve(115_005_338_512n, 279_900_050_000_000n, 50_000_000n);
const CURVES: readonly (readonly [string, CurveState])[] = [
  ['fresh', FRESH],
  ['mid', MID],
  ['late (last tokens)', LATE],
];
/**
 * A small pool (100 lamports a unit, so sells of 0..50,000 units reach a gross of millions) and a large one. Both are
 * synthetic, made-up reserves (review R2 security 1: no pool snapshot); every LARGE_POOL vector below was recomputed
 * from tests/reference/venue-chain.ts.
 */
const SMALL_POOL = { q: 1_000_000_000n, base: 10_000_000n } as const;
const LARGE_POOL = { q: 85_123_456_789n, base: 206_987_654_321_012n } as const;
const POOLS: readonly (readonly [string, { readonly q: bigint; readonly base: bigint }])[] = [
  ['small pool', SMALL_POOL],
  ['large pool', LARGE_POOL],
];

const sellOf = (r: RefSell): RefSell => ({ gross: r.gross, fee: r.fee, net: r.net });
const buyOf = (r: RefBuy): RefBuy => ({ out: r.out, fee: r.fee, spent: r.spent });
const show = (r: object): string => JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

const P = (f: FeeParts): [bigint, bigint, bigint] => [BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)];
const refCurveSellOf = (s: CurveState, t: bigint, f: FeeParts): RefSell => {
  const [, pr, cr] = P(f);
  return refCurveSell(s.virtualQuote, s.virtualToken, t, pr, cr);
};
const refCurveBuyOf = (s: CurveState, b: bigint, f: FeeParts): RefBuy => {
  const [, pr, cr] = P(f);
  return refCurveBuyExactQuoteIn(s.virtualQuote, s.virtualToken, s.realToken, b, pr, cr);
};
const refSwapSellOf = (q: bigint, base: bigint, b: bigint, f: FeeParts): RefSell => refSwapSell(q, base, b, ...P(f));
const refSwapBuyOf = (q: bigint, base: bigint, b: bigint, f: FeeParts): RefBuy => refSwapBuyExactQuoteIn(q, base, b, ...P(f));

/** The smallest sell that reaches a gross of g: ceil(g x rOut / (rIn - g)) units, for a gross sweep. */
const sellForGross = (g: bigint, quote: bigint, tokens: bigint): bigint => (g === 0n ? 0n : (g * tokens + quote - g - 1n) / (quote - g));

describe('the reference stands alone (s.16.1 proof 1a: written from VERIFIED_FACTS s.13 text, importing nothing)', () => {
  const importsOf = (text: string): string[] => {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    return [...code.matchAll(/\bimport\b[^\n]*|\brequire\s*\([^\n]*|\bexport\b[^\n]*\bfrom\s*['"][^\n]*/g)].map((m) => m[0]);
  };

  it('tests/reference/venue-chain.ts has no import, require or re-export of any module (above all none from src/)', () => {
    const text = readFileSync(new URL('../../reference/venue-chain.ts', import.meta.url), 'utf8');
    assert.deepEqual(importsOf(text), []);
  });

  it('canary: the check sees a static import, a dynamic import, a require and a re-export, and ignores comments', () => {
    assert.equal(importsOf("import { ceilDiv } from '../../src/core/units.ts';").length, 1);
    assert.equal(importsOf("const m = await import('../../src/venues/math.ts');").length, 1);
    assert.equal(importsOf("const m = require('../../src/venues/math.ts');").length, 1);
    assert.equal(importsOf("export { partFees } from '../../src/venues/math.ts';").length, 1);
    assert.deepEqual(importsOf('// it imports nothing from src/; import nothing\n/* import { x } from "y" */\nconst a = 1;'), []);
  });
});

describe('partFees: each part rounded up on its own, ceil(a x lp / D) + ceil(a x protocol / D) + ceil(a x creator / D)', () => {
  it('5,001 at 0/95/30 is 48 + 16 = 64, one more than one ceiling over the summed 125 bps (63)', () => {
    assert.equal(partFees(5_001n, fp(0, 95, 30)), 64n);
  });

  it('three parts: 123,456,789 at 2/93/30 is 24,692 + 1,148,149 + 370,371 = 1,543,212 (one ceiling over the sum: 1,543,210)', () => {
    assert.equal(partFees(123_456_789n, fp(2, 93, 30)), 1_543_212n);
  });

  it('an amount of 0 pays nothing; an amount of 1 pays 1 per non-zero part (3 at 2/93/30, 2 at 25/5/0); exact parts do not round', () => {
    assert.equal(partFees(0n, fp(2, 93, 30)), 0n);
    assert.equal(partFees(1n, fp(2, 93, 30)), 3n);
    assert.equal(partFees(1n, fp(25, 5, 0)), 2n);
    assert.equal(partFees(1n, fp(0, 0, 0)), 0n);
    assert.equal(partFees(10_000n, fp(20, 5, 5)), 30n);
  });
});

describe('curveSellExact: gross = floor(t x vq / (vt + t)); fee = min(gross, protocol and creator ceilings separately)', () => {
  it('a sale whose gross is 5,001 at 0/95/30 pays the summed ceilings (64), net 4,937, not 4,938 from one ceiling over 125 bps', () => {
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(178_869_130n), fp(0, 95, 30))), { gross: 5_001n, fee: 64n, net: 4_937n });
  });

  it('the gross is rounded DOWN: one token unit less gives a gross of 5,000 (fee 63, net 4,937), not 5,001', () => {
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(178_869_129n), fp(0, 95, 30))), { gross: 5_000n, fee: 63n, net: 4_937n });
  });

  it('1% of the supply on a fresh curve at 0/95/30: gross 277,008,310, fee 2,631,579 + 831,025, net 273,545,706', () => {
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(10_000_000_000_000n), fp(0, 95, 30))), {
      gross: 277_008_310n,
      fee: 3_462_604n,
      net: 273_545_706n,
    });
  });

  it('in the creation slot the block 0 tax sits inside the protocol part (0/195/30): fee 5,401,663 + 831,025, net 270,775,622', () => {
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(10_000_000_000_000n), fp(0, 195, 30))), {
      gross: 277_008_310n,
      fee: 6_232_688n,
      net: 270_775_622n,
    });
  });

  it('the same sale on the mid curve: gross 764,759,865, fee 9,559,499, net 755,200,366', () => {
    assert.deepEqual(sellOf(curveSellExact(MID, tokenUnits(10_000_000_000_000n), fp(0, 95, 30))), {
      gross: 764_759_865n,
      fee: 9_559_499n,
      net: 755_200_366n,
    });
  });

  it('tiny sales: the fee is capped at the gross (gross 1 and 2 give net 0: the tokens go, nothing comes back); gross 3 nets 1', () => {
    const f = fp(0, 95, 30);
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(0n), f)), { gross: 0n, fee: 0n, net: 0n });
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(35_766n), f)), { gross: 0n, fee: 0n, net: 0n });
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(35_767n), f)), { gross: 1n, fee: 1n, net: 0n });
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(71_534n), f)), { gross: 2n, fee: 2n, net: 0n });
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(107_301n), f)), { gross: 3n, fee: 2n, net: 1n });
  });
});

describe('curveBuyExactQuoteIn: net = floor((B - 1) x D / (D + p + c)); c = B - partFees(net); out = floor((c - 1) x vt / (vq + c - 1)) capped', () => {
  it('the 5,065-lamport vector at 0/95/30: net 5,001, fee 48 + 16 = 64, the curve gets 5,001: out 178,833,303, spent 5,065', () => {
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(5_065n), fp(0, 95, 30))), { out: 178_833_303n, fee: 64n, spent: 5_065n });
  });

  it('the 5,065-lamport vector at 0/96/30: net 5,000, fee 48 + 15 = 63, the curve gets 5,002: MORE tokens (178,869,070) at a higher rate', () => {
    const higher = buyOf(curveBuyExactQuoteIn(FRESH, lamports(5_065n), fp(0, 96, 30)));
    assert.deepEqual(higher, { out: 178_869_070n, fee: 63n, spent: 5_065n });
    assert.ok(higher.out > curveBuyExactQuoteIn(FRESH, lamports(5_065n), fp(0, 95, 30)).out, 'not monotone in a part (s.16.1 reason 1)');
  });

  it('budget 0 gives all 0; budget 1 buys nothing for no fee and spends 1; budget 2 buys floor(1 x vt / (vq + 1)) = 35,766', () => {
    const f = fp(0, 95, 30);
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(0n), f)), { out: 0n, fee: 0n, spent: 0n });
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(1n), f)), { out: 0n, fee: 0n, spent: 1n });
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(2n), f)), { out: 35_766n, fee: 0n, spent: 2n });
  });

  it('budget 3 at 0/95/30: net 1 pays 1 + 1, the curve gets c = 1, so no tokens (out 0, fee 2, spent 3): "c <= 1 gives 0"', () => {
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(3n), fp(0, 95, 30))), { out: 0n, fee: 2n, spent: 3n });
  });

  it('the "- 1" holds with no fee too (0/0/0): budget 10 buys floor(9 x vt / (vq + 9)) = 321,899, all 10 spent', () => {
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(10n), fp(0, 0, 0))), { out: 321_899n, fee: 0n, spent: 10n });
  });

  it('1 SOL on a fresh curve: 34,199,203,120,618 tokens, fee 12,345,680 at 0/95/30; 33,875,295,906,835, fee 22,004,891 at 0/195/30', () => {
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(SOL), fp(0, 95, 30))), {
      out: 34_199_203_120_618n,
      fee: 12_345_680n,
      spent: SOL,
    });
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(SOL), fp(0, 195, 30))), {
      out: 33_875_295_906_835n,
      fee: 22_004_891n,
      spent: SOL,
    });
  });

  it('out is capped at the real tokens left (1 SOL on a curve with 1,000 real tokens gives 1,000; fee and spent as uncapped)', () => {
    const nearlyDone = curve(80n * SOL, 300_000_000_000_000n, 1_000n);
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(nearlyDone, lamports(SOL), fp(0, 95, 30))), { out: 1_000n, fee: 12_345_680n, spent: SOL });
  });

  it('the last-tokens curve: 20,000 lamports buy 48,069,985 (under the cap); 25,000 reach the cap of 50,000,000', () => {
    const f = fp(0, 95, 30);
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(LATE, lamports(20_000n), f)), { out: 48_069_985n, fee: 248n, spent: 20_000n });
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(LATE, lamports(25_000n), f)), { out: 50_000_000n, fee: 310n, spent: 25_000n });
  });

  it('a complete curve throws CurveCompleteError for a sell and a buy (the token trades on another pool)', () => {
    const graduated = curveState({ ...FRESH, realToken: tokenUnits(0n), complete: true });
    assert.throws(() => curveSellExact(graduated, tokenUnits(10_000n), fp(0, 95, 30)), CurveCompleteError);
    assert.throws(() => curveBuyExactQuoteIn(graduated, lamports(SOL), fp(0, 95, 30)), CurveCompleteError);
  });
});

describe('swapSellExact: gross = floor(Q x b / (B + b)); fee from the OUTPUT = min(gross, lp, protocol and creator ceilings)', () => {
  const { q, base } = LARGE_POOL;
  /** The removed rule (s.13 bug): the fee taken from the INPUT, as the old cpAmountOut did. */
  const feeFromInput = (b: bigint, totalBps: bigint): bigint => {
    const netIn = b - (b * totalBps + 9_999n) / 10_000n;
    return (netIn * q) / (base + netIn);
  };

  it('10% of the base reserve at 2/93/30: gross 7,738,496,071, fee 96,731,203, net 7,641,764,868, below the 7,650,458,573 of fee-from-input', () => {
    const b = 20_698_765_432_101n;
    assert.deepEqual(sellOf(swapSellExact(q, base, b, fp(2, 93, 30))), { gross: 7_738_496_071n, fee: 96_731_203n, net: 7_641_764_868n });
    assert.equal(feeFromInput(b, 125n), 7_650_458_573n, 'the fee taken from the input would pay the bot 8,693,705 lamports more');
  });

  it('1% of the base reserve at 2/93/30: net 832,271,419, below the 832,374,438 of fee-from-input', () => {
    const b = 2_069_876_543_210n;
    assert.deepEqual(sellOf(swapSellExact(q, base, b, fp(2, 93, 30))), { gross: 842_806_502n, fee: 10_535_083n, net: 832_271_419n });
    assert.equal(feeFromInput(b, 125n), 832_374_438n);
  });

  it('three ceilings: a sale with gross 4,975,025 on the small pool pays 996 + 46,268 + 14,926 = 62,190 (one ceiling over 125 bps: 62,188)', () => {
    assert.deepEqual(sellOf(swapSellExact(SMALL_POOL.q, SMALL_POOL.base, 49_999n, fp(2, 93, 30))), {
      gross: 4_975_025n,
      fee: 62_190n,
      net: 4_912_835n,
    });
  });

  it('tiny sales: fee = gross when the ceilings pass it (net 0); a zero part pays nothing (gross 3: net 0 at 2/93/30, 1 at 25/5/0)', () => {
    assert.deepEqual(sellOf(swapSellExact(q, base, 0n, fp(2, 93, 30))), { gross: 0n, fee: 0n, net: 0n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 2_431n, fp(2, 93, 30))), { gross: 0n, fee: 0n, net: 0n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 2_432n, fp(2, 93, 30))), { gross: 1n, fee: 1n, net: 0n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 4_864n, fp(2, 93, 30))), { gross: 2n, fee: 2n, net: 0n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 7_295n, fp(2, 93, 30))), { gross: 3n, fee: 3n, net: 0n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 7_295n, fp(25, 5, 0))), { gross: 3n, fee: 2n, net: 1n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 9_727n, fp(2, 93, 30))), { gross: 4n, fee: 3n, net: 1n });
  });
});

describe('swapBuyExactQuoteIn: net0 = floor(B x D / (D + lp + pr + cr)); fee = partFees(net0); net = net0 - excess; spent = net + fee', () => {
  const { q, base } = LARGE_POOL;

  it('budget 0 and budget 1 give all 0 (net0 is 0: nothing is debited)', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 0n, fp(2, 93, 30))), { out: 0n, fee: 0n, spent: 0n });
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 1n, fp(2, 93, 30))), { out: 0n, fee: 0n, spent: 0n });
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 1n, fp(25, 5, 0))), { out: 0n, fee: 0n, spent: 0n });
  });

  it('budget 2, literal s.16.1: at 2/93/30 net0 1 pays fees 3 > budget, net -1: out 0, fee 3, spent 2; at 25/5/0 net 0: out 0, fee 2, spent 2', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 2n, fp(2, 93, 30))), { out: 0n, fee: 3n, spent: 2n });
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 2n, fp(25, 5, 0))), { out: 0n, fee: 2n, spent: 2n });
  });

  it('"out 0 when net <= 1": budget 4 at 2/93/30 nets 1 (out 0); budget 5 nets 2 and buys floor(B x 1 / (Q + 1)) = 2,431', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 4n, fp(2, 93, 30))), { out: 0n, fee: 3n, spent: 4n });
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 5n, fp(2, 93, 30))), { out: 2_431n, fee: 3n, spent: 5n });
  });

  it('the excess adjustment: budget 1,000 at 2/93/30, net0 987 + fees 14 = 1,001 > 1,000, so net 986: out 2,395,142 (unadjusted: 2,397,574)', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 1_000n, fp(2, 93, 30))), { out: 2_395_142n, fee: 14n, spent: 1_000n });
  });

  it('the excess adjustment on 1 SOL at 20/5/5: net0 997,008,973 + fees 2,991,028 passes the budget by 1: out 2,396,277,660,868', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, SOL, fp(20, 5, 5))), { out: 2_396_277_660_868n, fee: 2_991_028n, spent: SOL });
  });

  it('no excess and an unspent remainder: budget 10,126 at 2/93/30, net0 10,000, fees exactly 125, spent 10,125 (1 lamport left)', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 10_126n, fp(2, 93, 30))), { out: 24_313_736n, fee: 125n, spent: 10_125n });
  });

  it('1 SOL at 2/93/30: net 987,654,320 + fee 12,345,680 = the budget, out 2,374,051,944,509', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, SOL, fp(2, 93, 30))), { out: 2_374_051_944_509n, fee: 12_345_680n, spent: SOL });
  });

  it('budget 10,000 at 2/93/30: net 9,876, fee 124, out floor(B x 9,875 / (Q + 9,875)) = 24,012,216', () => {
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 10_000n, fp(2, 93, 30))), { out: 24_012_216n, fee: 124n, spent: 10_000n });
  });
});

describe('the hand vectors above agree with the reference (the reference is checked too)', () => {
  it('every curve and PumpSwap hand vector equals tests/reference/venue-chain.ts', () => {
    assert.deepEqual(refCurveSellOf(FRESH, 178_869_130n, fp(0, 95, 30)), { gross: 5_001n, fee: 64n, net: 4_937n });
    assert.deepEqual(refCurveSellOf(FRESH, 10_000_000_000_000n, fp(0, 195, 30)), { gross: 277_008_310n, fee: 6_232_688n, net: 270_775_622n });
    assert.deepEqual(refCurveBuyOf(FRESH, 5_065n, fp(0, 95, 30)), { out: 178_833_303n, fee: 64n, spent: 5_065n });
    assert.deepEqual(refCurveBuyOf(FRESH, 5_065n, fp(0, 96, 30)), { out: 178_869_070n, fee: 63n, spent: 5_065n });
    assert.deepEqual(refCurveBuyOf(FRESH, 3n, fp(0, 95, 30)), { out: 0n, fee: 2n, spent: 3n });
    assert.deepEqual(refCurveBuyOf(LATE, 25_000n, fp(0, 95, 30)), { out: 50_000_000n, fee: 310n, spent: 25_000n });
    assert.deepEqual(refSwapSellOf(LARGE_POOL.q, LARGE_POOL.base, 20_698_765_432_101n, fp(2, 93, 30)), {
      gross: 7_738_496_071n,
      fee: 96_731_203n,
      net: 7_641_764_868n,
    });
    assert.deepEqual(refSwapSellOf(SMALL_POOL.q, SMALL_POOL.base, 49_999n, fp(2, 93, 30)), { gross: 4_975_025n, fee: 62_190n, net: 4_912_835n });
    assert.deepEqual(refSwapBuyOf(LARGE_POOL.q, LARGE_POOL.base, 2n, fp(2, 93, 30)), { out: 0n, fee: 3n, spent: 2n });
    assert.deepEqual(refSwapBuyOf(LARGE_POOL.q, LARGE_POOL.base, 1_000n, fp(2, 93, 30)), { out: 2_395_142n, fee: 14n, spent: 1_000n });
    assert.deepEqual(refSwapBuyOf(LARGE_POOL.q, LARGE_POOL.base, 10_126n, fp(2, 93, 30)), { out: 24_313_736n, fee: 125n, spent: 10_125n });
  });
});

describe('inputs fail closed with AmountError (s.16.1: reserves positive u64, amounts u64, whole parts, total at most 9,999)', () => {
  const f = fp(0, 95, 30);
  const g = fp(2, 93, 30);
  const { q, base } = LARGE_POOL;
  const badAmounts: readonly (readonly [string, unknown])[] = [
    ['-1', -1n],
    ['2^64 (above u64)', U64_MAX + 1n],
    ['the number 5', 5],
    ["the string '5'", '5'],
    ['undefined', undefined],
    ['null', null],
  ];

  for (const [what, a] of badAmounts) {
    it(`an amount of ${what} is refused by all five functions`, () => {
      assert.throws(() => partFees(a as bigint, g), AmountError, 'partFees');
      assert.throws(() => curveSellExact(FRESH, a as TokenUnits, f), AmountError, 'curveSellExact');
      assert.throws(() => curveBuyExactQuoteIn(FRESH, a as Lamports, f), AmountError, 'curveBuyExactQuoteIn');
      assert.throws(() => swapSellExact(q, base, a as bigint, g), AmountError, 'swapSellExact');
      assert.throws(() => swapBuyExactQuoteIn(q, base, a as bigint, g), AmountError, 'swapBuyExactQuoteIn');
    });
  }

  const badReserves: readonly (readonly [string, unknown])[] = [
    ['0', 0n],
    ['-1', -1n],
    ['2^64 (above u64)', U64_MAX + 1n],
    ['the number 1000', 1_000],
  ];
  for (const [what, r] of badReserves) {
    it(`a reserve of ${what} is refused: curve virtualQuote and virtualToken, PumpSwap Q and base`, () => {
      const rawCurve = (over: Partial<Record<keyof CurveState, unknown>>): CurveState => ({ ...FRESH, ...over }) as unknown as CurveState;
      for (const s of [rawCurve({ virtualQuote: r }), rawCurve({ virtualToken: r })]) {
        assert.throws(() => curveSellExact(s, tokenUnits(1_000_000n), f), AmountError, 'curveSellExact');
        assert.throws(() => curveBuyExactQuoteIn(s, lamports(1_000_000n), f), AmountError, 'curveBuyExactQuoteIn');
      }
      assert.throws(() => swapSellExact(r as bigint, base, 1_000_000n, g), AmountError, 'swapSellExact Q');
      assert.throws(() => swapSellExact(q, r as bigint, 1_000_000n, g), AmountError, 'swapSellExact base');
      assert.throws(() => swapBuyExactQuoteIn(r as bigint, base, 1_000_000n, g), AmountError, 'swapBuyExactQuoteIn Q');
      assert.throws(() => swapBuyExactQuoteIn(q, r as bigint, 1_000_000n, g), AmountError, 'swapBuyExactQuoteIn base');
    });
  }

  it('a curve state that curveState refuses is refused (realToken negative or above virtualToken)', () => {
    for (const realToken of [-1n, FRESH.virtualToken + 1n]) {
      const s = { ...FRESH, realToken } as unknown as CurveState;
      assert.throws(() => curveSellExact(s, tokenUnits(1_000_000n), f), AmountError);
      assert.throws(() => curveBuyExactQuoteIn(s, lamports(1_000_000n), f), AmountError);
    }
  });

  const badParts: readonly (readonly [string, FeeParts, FeeParts])[] = [
    ['a fractional protocol part (95.5)', rawParts(0, 95.5, 30), rawParts(2, 93.5, 30)],
    ['a fractional creator part (0.5)', rawParts(0, 95, 0.5), rawParts(2, 93, 0.5)],
    ['a negative creator part (-1)', rawParts(0, 95, -1), rawParts(2, 93, -1)],
    ['a negative protocol part (-95)', rawParts(0, -95, 30), rawParts(2, -93, 30)],
    ['a NaN part', rawParts(0, Number.NaN, 30), rawParts(Number.NaN, 93, 30)],
    ['an infinite part', rawParts(0, Number.POSITIVE_INFINITY, 30), rawParts(2, 93, Number.POSITIVE_INFINITY)],
    ["a string part ('30')", rawParts(0, 95, '30'), rawParts('2', 93, 30)],
    ['a bigint part (30n)', rawParts(0, 95, 30n), rawParts(2, 93n, 30)],
    ['a parts total of 10,000 (above 9,999)', fp(0, 9_970, 30), fp(9_000, 999, 1)],
    ['a single part of 10,000 (the whole amount)', fp(0, 10_000, 0), fp(0, 0, 10_000)],
    ['a single part of 10,001', rawParts(0, 10_001, 0), rawParts(10_001, 0, 0)],
  ];
  for (const [what, onCurve, onPool] of badParts) {
    it(`fee parts with ${what} are refused by all five functions`, () => {
      assert.throws(() => partFees(1_000_000n, onPool), AmountError, 'partFees');
      assert.throws(() => curveSellExact(FRESH, tokenUnits(10_000_000_000n), onCurve), AmountError, 'curveSellExact');
      assert.throws(() => curveBuyExactQuoteIn(FRESH, lamports(1_000_000n), onCurve), AmountError, 'curveBuyExactQuoteIn');
      assert.throws(() => swapSellExact(q, base, 1_000_000_000n, onPool), AmountError, 'swapSellExact');
      assert.throws(() => swapBuyExactQuoteIn(q, base, 1_000_000n, onPool), AmountError, 'swapBuyExactQuoteIn');
    });
  }

  it('lpBps other than 0 on a curve is refused (the chain lp rounding on a curve is unverified); PumpSwap takes the same parts', () => {
    for (const lp of [1, 2, 25]) {
      assert.throws(() => curveSellExact(FRESH, tokenUnits(10_000_000_000n), fp(lp, 93, 30)), AmountError, `sell lp ${lp}`);
      assert.throws(() => curveBuyExactQuoteIn(FRESH, lamports(1_000_000n), fp(lp, 93, 30)), AmountError, `buy lp ${lp}`);
    }
    assert.doesNotThrow(() => swapSellExact(q, base, 1_000_000_000n, fp(2, 93, 30)));
  });

  it('a parts total of exactly 9,999 is accepted and priced as the reference (curve 0/9,969/30, PumpSwap 3,333 x 3)', () => {
    const c = fp(0, 9_969, 30);
    const p = fp(3_333, 3_333, 3_333);
    assert.deepEqual(buyOf(curveBuyExactQuoteIn(FRESH, lamports(1_000_000n), c)), { out: 17_883_893_654n, fee: 499_975n, spent: 1_000_000n });
    assert.deepEqual(sellOf(curveSellExact(FRESH, tokenUnits(10_000_000_000_000n), c)), { gross: 277_008_310n, fee: 276_980_610n, net: 27_700n });
    assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, 1_000_000n, p)), { out: 1_215_854_910n, fee: 499_977n, spent: 1_000_000n });
    assert.deepEqual(sellOf(swapSellExact(q, base, 1_000_000_000_000n, p)), { gross: 409_271_680n, fee: 409_230_753n, net: 40_927n });
    assert.deepEqual(refCurveBuyOf(FRESH, 1_000_000n, c), { out: 17_883_893_654n, fee: 499_975n, spent: 1_000_000n });
    assert.deepEqual(refSwapSellOf(q, base, 1_000_000_000_000n, p), { gross: 409_271_680n, fee: 409_230_753n, net: 40_927n });
  });
});

// ---------------------------------------------------------------- exhaustive (s.16.1 proof 1c)
// Every amount from 0 to 50,000 (and, for sells, every GROSS from 0 to 50,000 through the smallest sale that reaches
// it, since 50,000 token units sell for 0 or 1 lamport on a curve) for each live set on three curves and two pools.
// No step anywhere, every range complete: the whole file ran in 2.7 s on the cloud dev machine (2026-12-08).
const LAST = 50_000n;

/** Runs one sweep and fails with the first difference, field by field, and the number of amounts that differ. */
function sweep<R extends object>(label: string, impl: (a: bigint) => R, ref: (a: bigint) => R, amountFor: (i: bigint) => bigint = (i) => i): void {
  let differ = 0;
  let first = '';
  for (let i = 0n; i <= LAST; i++) {
    const a = amountFor(i);
    const want = ref(a);
    let got: R | string;
    try {
      got = impl(a);
    } catch (e) {
      got = `threw ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`;
    }
    let same = typeof got !== 'string';
    if (same) {
      for (const k of Object.keys(want) as (keyof R)[]) {
        if ((got as R)[k] !== want[k]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      differ += 1;
      if (first === '') {
        first = `amount ${a}: got ${typeof got === 'string' ? got : show(got)}, the chain's rule gives ${show(want)}`;
      }
    }
  }
  assert.equal(differ, 0, `${label}: ${differ} of ${LAST + 1n} amounts differ from the reference; first ${first}`);
}

describe('exhaustive: every amount 0..50,000 equals the reference field by field, on every live curve set and curve', () => {
  for (const [setName, f] of CURVE_SETS) {
    for (const [stateName, s] of CURVES) {
      it(`curveSellExact at ${setName}, ${stateName} curve: every tokensIn 0..50,000`, () => {
        sweep(`sell ${setName} ${stateName}`, (t) => sellOf(curveSellExact(s, t as TokenUnits, f)), (t) => refCurveSellOf(s, t, f));
      });
      it(`curveSellExact at ${setName}, ${stateName} curve: every gross 0..50,000 (the smallest sale reaching it)`, () => {
        sweep(
          `sell-by-gross ${setName} ${stateName}`,
          (t) => sellOf(curveSellExact(s, t as TokenUnits, f)),
          (t) => refCurveSellOf(s, t, f),
          (g) => sellForGross(g, s.virtualQuote, s.virtualToken),
        );
      });
      it(`curveBuyExactQuoteIn at ${setName}, ${stateName} curve: every budget 0..50,000`, () => {
        sweep(`buy ${setName} ${stateName}`, (b) => buyOf(curveBuyExactQuoteIn(s, b as Lamports, f)), (b) => refCurveBuyOf(s, b, f));
      });
    }
  }
});

describe('exhaustive: every amount 0..50,000 equals the reference field by field, on every live PumpSwap set and pool', () => {
  for (const [setName, f] of SWAP_SETS) {
    for (const [poolName, { q, base }] of POOLS) {
      it(`swapSellExact at ${setName}, ${poolName}: every baseIn 0..50,000`, () => {
        sweep(`sell ${setName} ${poolName}`, (b) => sellOf(swapSellExact(q, base, b, f)), (b) => refSwapSellOf(q, base, b, f));
      });
      it(`swapSellExact at ${setName}, ${poolName}: every gross 0..50,000 (the smallest sale reaching it)`, () => {
        sweep(
          `sell-by-gross ${setName} ${poolName}`,
          (b) => sellOf(swapSellExact(q, base, b, f)),
          (b) => refSwapSellOf(q, base, b, f),
          (g) => sellForGross(g, q, base),
        );
      });
      it(`swapBuyExactQuoteIn at ${setName}, ${poolName}: every budget 0..50,000`, () => {
        sweep(`buy ${setName} ${poolName}`, (b) => buyOf(swapBuyExactQuoteIn(q, base, b, f)), (b) => refSwapBuyOf(q, base, b, f));
      });
    }
  }
});
