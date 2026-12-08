// Venue quote math that stays after step 3c-1 (PHASE3_DESIGN s.16.1): curve states, the complete curve, the
// real-token cap, slippage floors and market-cap fee tiers (TEST_PLAN.md s.3 step 2). The chain's exact swap rules
// (partFees, curveSellExact, curveBuyExactQuoteIn, swapSellExact, swapBuyExactQuoteIn) have their hand vectors and
// exhaustive sweeps in math-exact.test.ts. cpAmountOut, cpAmountIn, impactBpsCeil, curveBuy and curveSell were removed
// with their tests (s.16.1: no caller after 3c-1; an exact-out buy gets its own exact function first, C69).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AmountError, bps, lamports, tokenUnits } from '../../../src/core/units.ts';
import {
  CurveCompleteError,
  curveBuyExactQuoteIn,
  curveSellExact,
  curveState,
  marketCapLamports,
  minOut,
  selectFeeTier,
  swapSellExact,
  totalFeeBps,
  type FeeParts,
  type FeeTier,
} from '../../../src/venues/math.ts';

const SOL = 1_000_000_000n;
const LAUNCH = curveState({
  virtualQuote: lamports(30_000_000_000n),
  virtualToken: tokenUnits(1_073_000_000_000_000n),
  realToken: tokenUnits(793_100_000_000_000n),
  complete: false,
});
/** The curve's live fee set (VERIFIED_FACTS s.13): no lp, protocol 95, creator 30. */
const CURVE_FEE: FeeParts = { lpBps: bps(0), protocolBps: bps(95), creatorBps: bps(30) };

describe('pump.fun bonding curve on virtual reserves', () => {
  it('a buy never takes more than the real tokens left on the curve', () => {
    const nearlyDone = curveState({
      virtualQuote: lamports(80n * SOL),
      virtualToken: tokenUnits(300_000_000_000_000n),
      realToken: tokenUnits(1_000n),
      complete: false,
    });
    assert.equal(curveBuyExactQuoteIn(nearlyDone, lamports(SOL), CURVE_FEE).out, 1_000n);
  });

  it('a complete curve refuses to quote (the token now trades on another pool)', () => {
    const graduated = curveState({ ...LAUNCH, realToken: tokenUnits(0n), complete: true });
    assert.throws(() => curveBuyExactQuoteIn(graduated, lamports(SOL), CURVE_FEE), CurveCompleteError);
    assert.throws(() => curveSellExact(graduated, tokenUnits(10_000n), CURVE_FEE), CurveCompleteError);
  });

  it('refuses nonsense curve states', () => {
    assert.throws(() => curveState({ ...LAUNCH, virtualQuote: lamports(0n) }), AmountError);
    assert.throws(() => curveState({ ...LAUNCH, virtualToken: tokenUnits(0n) }), AmountError);
    assert.throws(() => curveState({ ...LAUNCH, realToken: tokenUnits(LAUNCH.virtualToken + 1n) }), /cannot exceed/);
    assert.throws(() => curveState({ ...LAUNCH, complete: 'no' as unknown as boolean }), AmountError);
  });
});

describe('slippage floor', () => {
  it('minOut is floor(expected x (1 - bps / 10_000))', () => {
    assert.equal(minOut(1_000n, bps(300)), 970n);
    assert.equal(minOut(999n, bps(1)), 998n); // 998.9001 -> 998
    assert.equal(minOut(5n, bps(10_000)), 0n);
  });
});

describe('market-cap fee tiers (PumpSwap-style)', () => {
  const tier = (thresholdSol: bigint, lp: number, protocol: number, creator: number): FeeTier => ({
    thresholdLamports: lamports(thresholdSol * SOL),
    lpBps: bps(lp),
    protocolBps: bps(protocol),
    creatorBps: bps(creator),
  });
  // A subset shaped like the live PumpSwap table (VERIFIED_FACTS s.3); the real table is read
  // from the on-chain fee config every run.
  const tiers = [tier(0n, 2, 93, 30), tier(420n, 2, 88, 30), tier(4_420n, 2, 68, 30), tier(98_240n, 20, 5, 5)];

  it('selects the last tier whose threshold is at or below the market cap', () => {
    assert.equal(totalFeeBps(selectFeeTier(tiers, 0n)), 125);
    assert.equal(totalFeeBps(selectFeeTier(tiers, 420n * SOL - 1n)), 125);
    assert.equal(totalFeeBps(selectFeeTier(tiers, 420n * SOL)), 120);
    assert.equal(totalFeeBps(selectFeeTier(tiers, 5_000n * SOL)), 100);
    assert.equal(totalFeeBps(selectFeeTier(tiers, 10n ** 18n)), 30);
  });

  it('refuses an empty, unsorted or invalid table (fail closed)', () => {
    assert.throws(() => selectFeeTier([], 1n), /fee tier/);
    assert.throws(() => selectFeeTier([tier(10n, 1, 1, 1)], 1n), /start at 0/);
    assert.throws(() => selectFeeTier([tier(0n, 1, 1, 1), tier(0n, 1, 1, 1)], 1n), /increasing/);
    assert.throws(() => selectFeeTier([tier(0n, 5_000, 5_000, 0)], 1n), /total/);
    assert.throws(() => selectFeeTier(tiers, -1n), AmountError);
  });

  it('checks every fee part and threshold on its own: a bad part cannot hide in a valid total', () => {
    const raw = (lp: number, protocol: number, threshold: unknown = 0n): FeeTier =>
      ({ thresholdLamports: threshold, lpBps: lp, protocolBps: protocol, creatorBps: 0 }) as unknown as FeeTier;
    assert.throws(() => selectFeeTier([raw(-100, 200)], 1n), AmountError); // sums to a valid 100
    assert.throws(() => selectFeeTier([raw(0.5, 99.5)], 1n), AmountError); // sums to a whole 100
    assert.throws(() => selectFeeTier([raw(Number.NaN, 1)], 1n), AmountError);
    assert.throws(() => selectFeeTier([tier(0n, 1, 1, 1), raw(1, 1, 5)], 1n), AmountError); // number threshold
    assert.throws(() => totalFeeBps(raw(-1, 2)), /got -1/);
  });

  it('reports only the type of a wrongly typed amount, and the value of a bigint one', () => {
    const fee: FeeParts = { lpBps: bps(0), protocolBps: bps(0), creatorBps: bps(0) };
    assert.throws(() => swapSellExact(1n, 1n, '1\nx' as unknown as bigint, fee), /got string$/);
    assert.throws(() => swapSellExact(-5n, 1n, 1n, fee), /got -5$/);
  });

  it('market cap = quote reserve x supply / token reserve, rounded down', () => {
    // 85 SOL against 206_900_000 tokens (6 decimals) of a 1B supply -> floor(410.826 SOL)
    const mcap = marketCapLamports(85n * SOL, 206_900_000_000_000n, 1_000_000_000_000_000n);
    assert.equal(mcap, 410_826_486_225n);
    assert.throws(() => marketCapLamports(1n, 0n, 1n), AmountError);
  });
});
