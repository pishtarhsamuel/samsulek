// Step 8c (docs/ENGINE_DESIGN.md s.2 and s.4; s.10 row 8c; TEST_PLAN s.9): the paper model, pure. It prices a
// paper attempt with the exact venue math on a pool read after the latency, plus our own landed trades (the
// overlay), minus the competition allowance; charges base and priority fees on the requested CU limit for every
// sent attempt and a tip only when one lands; rolls the landing with a seeded HMAC; and never runs below the
// HARD_CAPS floors. The 2x shadow (costMultiplier 2) is never better. Written before
// src/execution/paper-model.ts. Every address below is fake; the expected numbers were worked out by hand
// (ENGINE_DESIGN s.19 lists them), not by the code under test.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps, type Lamports } from '../../../src/core/units.ts';
import { slot } from '../../../src/core/solana.ts';
import * as modelFile from '../../../src/execution/paper-model.ts';
import {
  NO_OVERLAY,
  PAPER_RULES,
  PaperModelError,
  attemptDelayMs,
  attemptFees,
  attemptWindow,
  bidClamped,
  checkedRead,
  exactOut,
  fillQuote,
  landedTip,
  latencyMs,
  overlayOf,
  pFailFor,
  paperModel,
  rollBps,
  rollLands,
  type Overlay,
  type PaperModel,
  type PoolRead,
} from '../../../src/execution/paper-model.ts';
import { BASE_FEE_PER_SIGNATURE } from '../../../src/risk/reserve.ts';
import { VENUES, type OrderPlan } from '../../../src/risk/plan.ts';
import { cpAmountOut, curveBuy, curveSell, curveState } from '../../../src/venues/math.ts';

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const SEED = `sd_${'0123456789abcdef'.repeat(2)}`;
const SOL = 1_000_000_000n;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

const PLAN: OrderPlan = Object.freeze({
  orderId: `or_${'2'.repeat(32)}`,
  intentId: `en_${'a'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: MINT,
  pool: POOL,
  tokenAccount: base58Of(new Uint8Array(32).fill(3)),
  wallet: base58Of(new Uint8Array(32).fill(4)),
  inAmount: 50_000_000n,
  expectedOut: 1n,
  minOut: 1n,
  slippageBps: 300 as Bps,
  feeBps: 25 as Bps,
  feeConfigSlot: 1_000n,
  cuLimit: 300_000,
  cuPrice: microLamportsPerCu(200_000n),
  tip: Object.freeze({ path: 'none' as const, lamports: lamports(0n) }),
  rentLamports: lamports(2_039_280n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 1_000n,
  lastValidBlockHeight: null,
});

const plan = (o: Partial<OrderPlan> = {}): OrderPlan => Object.freeze({ ...PLAN, ...o });

const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: POOL,
  mint: MINT,
  contextSlot: slot(1_010n),
  quoteReserve: lamports(100n * SOL),
  tokenReserve: tokenUnits(10n ** 15n),
  feeBps: Object.freeze({ buy: 30 as Bps, sell: 30 as Bps }),
  feeConfigSlot: slot(1_000n),
  curve: null,
});

const read = (o: Partial<PoolRead> = {}): PoolRead => Object.freeze({ ...READ, ...o });

const CURVE = Object.freeze({
  virtualQuote: lamports(30n * SOL),
  virtualToken: tokenUnits(1_073_000_000_000_000n),
  realToken: tokenUnits(793_100_000_000_000n),
  complete: false,
});

const CURVE_READ: PoolRead = read({ venue: 'pump-curve', feeBps: Object.freeze({ buy: 95 as Bps, sell: 95 as Bps }), curve: CURVE });

/** The model at its HARD_CAPS floors: 2,000 bps to fail, 2,000 ms extra latency, 50 bps competition. */
const AT_FLOORS: PaperModel = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;
const SHADOW: PaperModel = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 2).model;

function modelError(fn: () => unknown, code: PaperModelError['code']): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof PaperModelError, `expected a PaperModelError ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
}

const quoted = (q: ReturnType<typeof fillQuote>): { out: bigint; venueFee: Lamports } => {
  assert.equal(typeof q, 'object', `a quote, got ${String(q)}`);
  return q as { out: bigint; venueFee: Lamports };
};

describe('the paper model file: exactly what it exports', () => {
  it('exports the rules, the model, the pure functions and the error, and nothing else', () => {
    assert.deepEqual(Object.keys(modelFile).sort(), [
      'NO_OVERLAY',
      'PAPER_MODEL_ERROR_CODES',
      'PAPER_RULES',
      'PaperModelError',
      'attemptDelayMs',
      'attemptFees',
      'attemptWindow',
      'bidClamped',
      'checkedRead',
      'exactOut',
      'fillQuote',
      'landedTip',
      'latencyMs',
      'overlayOf',
      'pFailFor',
      'paperModel',
      'rollBps',
      'rollLands',
    ]);
  });

  it('PAPER_RULES: the fixed numbers of s.4, frozen; the attempt cap is the reserve\'s, the base fee the protocol\'s', () => {
    assert.deepEqual({ ...PAPER_RULES }, {
      clampExtraBps: 2_000,
      pFailCapBps: 9_500,
      windowSlots: 150,
      slotMs: 400,
      signatures: 1,
      maxAttempts: 3,
      baseFeePerSignature: 5_000n,
      maxExtraLatencyMs: 3_600_000,
    });
    assert.ok(Object.isFrozen(PAPER_RULES));
    assert.equal(PAPER_RULES.maxAttempts, HARD_CAPS.exitAttemptsPerWindow);
    assert.equal(PAPER_RULES.baseFeePerSignature, BASE_FEE_PER_SIGNATURE);
    assert.deepEqual({ ...NO_OVERLAY }, { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });
    assert.ok(Object.isFrozen(NO_OVERLAY));
  });
});

describe('paperModel: the config values clamped UP to their HARD_CAPS floors (s.4, first row)', () => {
  it('values at or above the floors are kept, frozen, nothing reported', () => {
    const { model, belowFloor } = paperModel({ pFailBps: 3_000, extraLatencyMs: 2_500, competitionBpsPerLeg: 80 }, 1);
    assert.deepEqual({ ...model }, { pFailBps: 3_000, extraLatencyMs: 2_500, competitionBps: 80, costMultiplier: 1 });
    assert.deepEqual(belowFloor, []);
    assert.ok(Object.isFrozen(model) && Object.isFrozen(belowFloor));
    assert.deepEqual({ ...AT_FLOORS }, { pFailBps: 2_000, extraLatencyMs: 2_000, competitionBps: 50, costMultiplier: 1 });
    assert.equal(SHADOW.costMultiplier, 2);
  });

  it('a value below its floor: the floor is used and the field is named, for the bug alert', () => {
    const { model, belowFloor } = paperModel({ pFailBps: 1_999, extraLatencyMs: 0, competitionBpsPerLeg: 49 }, 1);
    assert.deepEqual({ ...model }, { pFailBps: HARD_CAPS.paperPFailMinBps, extraLatencyMs: HARD_CAPS.paperExtraLatencyMinMs, competitionBps: HARD_CAPS.paperCompetitionMinBpsPerLeg, costMultiplier: 1 });
    assert.deepEqual([...belowFloor], ['pFailBps', 'extraLatencyMs', 'competitionBps']);
    assert.deepEqual([...paperModel({ pFailBps: 2_000, extraLatencyMs: 1_999, competitionBpsPerLeg: 50 }, 2).belowFloor], ['extraLatencyMs']);
  });

  it('anything that is not a whole number in range throws bad-model (fail closed: no fill)', () => {
    const good = { pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 };
    for (const bad of [
      { ...good, pFailBps: Number.NaN },
      { ...good, pFailBps: 2_000.5 },
      { ...good, pFailBps: -1 },
      { ...good, pFailBps: 10_001 },
      { ...good, pFailBps: '2000' },
      { ...good, competitionBpsPerLeg: 10_001 },
      { ...good, competitionBpsPerLeg: Number.POSITIVE_INFINITY },
      { ...good, extraLatencyMs: -1 },
      { ...good, extraLatencyMs: 1.5 },
      { ...good, extraLatencyMs: PAPER_RULES.maxExtraLatencyMs + 1 },
      { pFailBps: 2_000, extraLatencyMs: 2_000 },
      null,
      'model',
    ]) {
      modelError(() => paperModel(bad as unknown as Parameters<typeof paperModel>[0], 1), 'bad-model');
    }
    for (const m of [0, 3, 1.5, '1', null]) {
      modelError(() => paperModel(good, m as unknown as 1), 'bad-model');
    }
    assert.equal(paperModel({ ...good, extraLatencyMs: PAPER_RULES.maxExtraLatencyMs }, 1).model.extraLatencyMs, PAPER_RULES.maxExtraLatencyMs);
  });

  it('every function clamps a model it is handed too: a hand-made model below the floors acts as the floors', () => {
    const low = Object.freeze({ pFailBps: 0 as Bps, extraLatencyMs: 0, competitionBps: 0 as Bps, costMultiplier: 1 as const });
    assert.equal(pFailFor(low, false), 2_000);
    assert.equal(latencyMs(1, T0, null, low), latencyMs(1, T0, null, AT_FLOORS));
    assert.deepEqual(fillQuote(plan(), READ, NO_OVERLAY, low), fillQuote(plan(), READ, NO_OVERLAY, AT_FLOORS));
    for (const bad of [
      { ...low, costMultiplier: 3 },
      { ...low, pFailBps: Number.NaN },
      { ...low, extraLatencyMs: -5 },
      { ...low, competitionBps: 20_000 },
      null,
    ]) {
      modelError(() => pFailFor(bad as unknown as PaperModel, false), 'bad-model');
      modelError(() => attemptFees(PLAN, bad as unknown as PaperModel), 'bad-model');
      modelError(() => fillQuote(PLAN, READ, NO_OVERLAY, bad as unknown as PaperModel), 'bad-model');
    }
  });
});

describe('attemptDelayMs: the executor waits k x n x extra from the run\'s start before attempt n (step 8e)', () => {
  it('2,000, 4,000 and 6,000 ms at the floors; twice that in the shadow; a model below its floor waits the floor', () => {
    assert.deepEqual([1, 2, 3].map((n) => attemptDelayMs(n, AT_FLOORS)), [2_000, 4_000, 6_000]);
    assert.deepEqual([1, 2, 3].map((n) => attemptDelayMs(n, SHADOW)), [4_000, 8_000, 12_000]);
    assert.equal(attemptDelayMs(2, { ...AT_FLOORS, extraLatencyMs: 0 }), 4_000);
    assert.equal(attemptDelayMs(1, { ...AT_FLOORS, extraLatencyMs: 2_500 }), 2_500);
    // the delay and the latency differ by the inputs' age only: L(n) = k D + delay(n)
    assert.equal(latencyMs(3, T0, T0 - 1_000, SHADOW) - attemptDelayMs(3, SHADOW), 2_000);
    for (const n of [0, 4, 1.5, Number.NaN]) {
      modelError(() => attemptDelayMs(n, AT_FLOORS), 'bad-attempt');
    }
    modelError(() => attemptDelayMs(1, { ...AT_FLOORS, costMultiplier: 3 as 1 }), 'bad-model');
  });
});

describe('latencyMs: L(n) = D + n x extra, D = decidedAt - inputsAsOf (s.4)', () => {
  it('D from the inputs\' time; no time given: D = extra; the shadow waits twice as long', () => {
    assert.equal(latencyMs(1, T0, T0 - 700, AT_FLOORS), 700 + 2_000);
    assert.equal(latencyMs(3, T0, T0 - 700, AT_FLOORS), 700 + 6_000);
    assert.equal(latencyMs(1, T0, T0, AT_FLOORS), 2_000);
    assert.equal(latencyMs(2, T0, null, AT_FLOORS), 2_000 + 4_000);
    assert.equal(latencyMs(2, T0, T0 - 700, SHADOW), 2 * (700 + 4_000));
    const slow = paperModel({ pFailBps: 2_000, extraLatencyMs: 3_000, competitionBpsPerLeg: 50 }, 1).model;
    assert.equal(latencyMs(1, T0, null, slow), 6_000);
  });

  it('inputs stamped after the decision are look-ahead: refused, never a zero wait', () => {
    modelError(() => latencyMs(1, T0, T0 + 1, AT_FLOORS), 'look-ahead');
  });

  it('an attempt number from 1 to 3 and real timestamps only', () => {
    for (const n of [0, 4, 1.5, -1, Number.NaN]) {
      modelError(() => latencyMs(n, T0, null, AT_FLOORS), 'bad-attempt');
    }
    for (const [at, asOf] of [[Number.NaN, null], [-1, null], [T0, -1], [T0, 1.5], [8_000_000_000_000, null]] as const) {
      modelError(() => latencyMs(1, at, asOf, AT_FLOORS), 'bad-time');
    }
  });
});

describe('attemptWindow: the read floor and the window by slots of 400 ms (s.4, Fill state and Window)', () => {
  it('ceil(L / 400) slots after the quote; the window ends 150 slots after it', () => {
    const at = (ms: number): readonly bigint[] => {
      const w = attemptWindow(slot(1_000n), ms);
      return [w.minReadSlot, w.lastFeedSlot, w.endSlot];
    };
    assert.deepEqual(at(0), [1_000n, 1_150n, 1_150n]);
    assert.deepEqual(at(1), [1_001n, 1_149n, 1_150n]);
    assert.deepEqual(at(400), [1_001n, 1_149n, 1_150n]);
    assert.deepEqual(at(401), [1_002n, 1_148n, 1_150n]);
    assert.deepEqual(at(2_700), [1_007n, 1_143n, 1_150n]);
    assert.deepEqual(at(60_000), [1_150n, 1_000n, 1_150n]);
    assert.deepEqual(at(80_000), [1_200n, 950n, 1_150n]); // a wait past the window: nothing can be sent
    assert.ok(Object.isFrozen(attemptWindow(slot(0n), 0)));
    assert.deepEqual([attemptWindow(slot(0n), 120_000).lastFeedSlot], [-150n]);
  });

  it('a slot and a whole number of milliseconds only', () => {
    for (const s of [-1n, 1, 2n ** 63n, null]) {
      modelError(() => attemptWindow(s as unknown as ReturnType<typeof slot>, 0), 'bad-slot');
    }
    for (const ms of [-1, 0.5, Number.NaN, '1']) {
      modelError(() => attemptWindow(slot(1n), ms as number), 'bad-time');
    }
  });
});

describe('attemptFees and landedTip: every sent attempt pays base and priority; a tip only when it lands (s.4)', () => {
  it('base 5,000 x 1 signature; priority ceil(cuPrice x cuLimit / 10^6) on the requested limit; x2 in the shadow', () => {
    assert.deepEqual({ ...attemptFees(PLAN, AT_FLOORS) }, { base: 5_000n, priority: 60_000n });
    assert.deepEqual({ ...attemptFees(PLAN, SHADOW) }, { base: 10_000n, priority: 120_000n });
    assert.deepEqual({ ...attemptFees(plan({ cuPrice: microLamportsPerCu(1n), cuLimit: 1 }), AT_FLOORS) }, { base: 5_000n, priority: 1n }); // rounded up
    assert.deepEqual({ ...attemptFees(plan({ cuPrice: microLamportsPerCu(0n) }), AT_FLOORS) }, { base: 5_000n, priority: 0n });
    assert.deepEqual({ ...attemptFees(plan({ cuPrice: microLamportsPerCu(1_000_001n), cuLimit: 1 }), AT_FLOORS) }, { base: 5_000n, priority: 2n });
  });

  it('a tip is charged once, on the landed attempt, x2 in the shadow; paper\'s path none is 0', () => {
    assert.equal(landedTip(PLAN, AT_FLOORS), 0n);
    assert.equal(landedTip(plan({ tip: { path: 'jito', lamports: lamports(1_000n) } }), AT_FLOORS), 1_000n);
    assert.equal(landedTip(plan({ tip: { path: 'helius-swqos', lamports: lamports(5_000n) } }), SHADOW), 10_000n);
  });

  it('a malformed CU price, CU limit or tip throws bad-plan', () => {
    for (const bad of [{ cuPrice: -1n }, { cuPrice: 1 }, { cuLimit: 0 }, { cuLimit: 1.5 }, { cuLimit: 4_294_967_296 }]) {
      modelError(() => attemptFees(plan(bad as unknown as Partial<OrderPlan>), AT_FLOORS), 'bad-plan');
    }
    for (const bad of [null, { path: 'none' }, { path: 'none', lamports: -1n }, { path: 'none', lamports: 5 }]) {
      modelError(() => landedTip(plan({ tip: bad as unknown as OrderPlan['tip'] }), AT_FLOORS), 'bad-plan');
    }
  });
});

describe('the landing roll: seeded, p raised when the bid is clamped, capped at 9,500 (s.4, Landing roll)', () => {
  it('clamped when the plan bids below the executor\'s own p75, or p75 is unknown', () => {
    assert.equal(bidClamped(microLamportsPerCu(100n), null), true);
    assert.equal(bidClamped(microLamportsPerCu(99n), microLamportsPerCu(100n)), true);
    assert.equal(bidClamped(microLamportsPerCu(100n), microLamportsPerCu(100n)), false);
    assert.equal(bidClamped(microLamportsPerCu(101n), microLamportsPerCu(100n)), false);
    modelError(() => bidClamped(-1n as ReturnType<typeof microLamportsPerCu>, null), 'bad-plan');
    modelError(() => bidClamped(microLamportsPerCu(1n), 5 as unknown as ReturnType<typeof microLamportsPerCu>), 'bad-plan');
  });

  it('p = min(9,500, pFail + 2,000 when clamped); the shadow min(9,500, 2p)', () => {
    const m = (p: number, k: 1 | 2): PaperModel => paperModel({ pFailBps: p, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, k).model;
    assert.equal(pFailFor(m(2_000, 1), false), 2_000);
    assert.equal(pFailFor(m(2_000, 1), true), 4_000);
    assert.equal(pFailFor(m(9_000, 1), true), 9_500);
    assert.equal(pFailFor(m(10_000, 1), false), 9_500);
    assert.equal(pFailFor(m(2_000, 2), false), 4_000);
    assert.equal(pFailFor(m(2_000, 2), true), 8_000);
    assert.equal(pFailFor(m(3_000, 2), true), 9_500);
    modelError(() => pFailFor(AT_FLOORS, 'yes' as unknown as boolean), 'bad-plan');
  });

  it('rollBps = the first 8 bytes of HMAC-SHA256(seed, "land:" + n) x 10,000 >> 64: fixed by seed and n', () => {
    const expected = (n: number): number => {
      const d = createHmac('sha256', SEED).update(`land:${n}`).digest();
      return Number((d.readBigUInt64BE(0) * 10_000n) >> 64n);
    };
    assert.deepEqual([rollBps(SEED, 1), rollBps(SEED, 2), rollBps(SEED, 3)], [1_755, 8_105, 5_579]); // worked out apart
    assert.deepEqual([1, 2, 3].map((n) => rollBps(SEED, n)), [1, 2, 3].map(expected));
    assert.notEqual(rollBps(`sd_${'f'.repeat(32)}`, 1), rollBps(SEED, 1));
  });

  it('lands when the roll is at or above p; a seed of another grammar or an attempt beyond 3 throws', () => {
    assert.equal(rollLands(SEED, 1, 1_755), true);
    assert.equal(rollLands(SEED, 1, 1_756), false);
    assert.equal(rollLands(SEED, 1, 0), true);
    assert.equal(rollLands(SEED, 2, 9_500), false);
    assert.equal(rollLands(SEED, 2, 8_105), true);
    for (const bad of [`or_${'0'.repeat(32)}`, `sd_${'0'.repeat(31)}`, `cf_${'0'.repeat(32)}`, '', 7]) {
      modelError(() => rollBps(bad as string, 1), 'bad-seed');
    }
    for (const n of [0, 4, 1.5]) {
      modelError(() => rollBps(SEED, n), 'bad-attempt');
    }
    for (const p of [-1, 10_001, 0.5, Number.NaN]) {
      modelError(() => rollLands(SEED, 1, p), 'bad-model');
    }
  });
});

describe('fillQuote: the exact venue math on the read pool plus our overlay, minus competition (s.4, Price, Own impact, Competition)', () => {
  it('a constant-product buy: fee max(plan, read), out rounded for the venue, then 50 bps competition rounded down', () => {
    // Q = 100 SOL, T = 10^15, in 0.05 SOL, fee 30 (the read's, above the plan's 25): fee 150,000; out 498,251,621,566
    assert.deepEqual({ ...quoted(fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS)) }, { out: 495_760_363_458n, venueFee: 150_000n });
    const exact = cpAmountOut(50_000_000n, 100n * SOL, 10n ** 15n, 30 as Bps);
    assert.equal(exact, 498_251_621_566n);
    assert.equal(quoted(fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS)).out, (exact * 9_950n) / 10_000n);
  });

  it('the plan\'s fee when it is the higher one; the read\'s side for the kind', () => {
    const high = plan({ feeBps: 40 as Bps });
    assert.equal(quoted(fillQuote(high, READ, NO_OVERLAY, AT_FLOORS)).venueFee, 200_000n);
    const sides = read({ feeBps: { buy: 10 as Bps, sell: 70 as Bps } });
    assert.equal(quoted(fillQuote(PLAN, sides, NO_OVERLAY, AT_FLOORS)).venueFee, 125_000n); // the plan's 25
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n, feeBps: 0 as Bps });
    const withSell = quoted(fillQuote(sell, sides, NO_OVERLAY, AT_FLOORS));
    assert.equal(withSell.venueFee, cpAmountOut(10n ** 12n, 10n ** 15n, 100n * SOL, 0 as Bps) - cpAmountOut(10n ** 12n, 10n ** 15n, 100n * SOL, 70 as Bps));
  });

  it('a constant-product sell: tokens in, SOL out; its venue fee is the SOL it cost', () => {
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.deepEqual({ ...quoted(fillQuote(sell, READ, NO_OVERLAY, AT_FLOORS)) }, { out: 99_102_694n, venueFee: 299_401n });
  });

  it('the pump.fun curve: buy capped by its real tokens, sell with the fee from the output', () => {
    const buy = plan({ venue: 'pump-curve', feeBps: 95 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(buy, CURVE_READ, NO_OVERLAY, AT_FLOORS)) }, { out: 1_759_582_668_111n, venueFee: 475_000n });
    assert.equal(curveBuy(curveState(CURVE), lamports(50_000_000n), 95 as Bps), 1_768_424_792_072n);
    const sell = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 95 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(sell, CURVE_READ, NO_OVERLAY, AT_FLOORS)) }, { out: 27_529_258n, venueFee: 265_364n });
    assert.equal(curveSell(curveState(CURVE), tokenUnits(10n ** 12n), 95 as Bps), 27_667_596n);
    const tiny = read({ venue: 'pump-curve', feeBps: { buy: 95 as Bps, sell: 95 as Bps }, curve: { ...CURVE, realToken: tokenUnits(1_000n) } });
    assert.equal(quoted(fillQuote(buy, tiny, NO_OVERLAY, AT_FLOORS)).out, 995n); // the real 1,000, then competition
  });

  it('a complete curve gives no fill; a missing or inconsistent curve, or a curve on a pool, is bad-reserves', () => {
    const buy = plan({ venue: 'pump-curve', feeBps: 95 as Bps });
    // found by the shadow property in step 8e: our overlay one token past the curve's real tokens is no curve, and
    // halving must not round that -1 up to 0 (BigInt division truncates toward zero): the shadow refuses it too
    const past = read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(0n) } });
    const ov: Overlay = { ...NO_OVERLAY, tokensRemoved: 1n };
    for (const amount of [0n, 1_000n]) {
      assert.equal(fillQuote({ ...buy, inAmount: amount }, past, ov, AT_FLOORS), 'bad-reserves');
      assert.equal(fillQuote({ ...buy, inAmount: amount }, past, ov, SHADOW), 'bad-reserves');
    }
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), NO_OVERLAY, AT_FLOORS), 'curve-complete');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: null }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(CURVE.virtualToken + 1n) } }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, complete: 'no' as unknown as boolean } }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(PLAN, read({ curve: CURVE }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
  });

  it('reserves that do not decode give no fill: bad-reserves', () => {
    for (const bad of [
      { quoteReserve: 0n },
      { tokenReserve: 0n },
      { quoteReserve: -5n },
      { tokenReserve: 1 },
      { quoteReserve: 2n ** 64n },
      { feeBps: { buy: 10_000, sell: 30 } },
      { feeBps: { buy: 1.5, sell: 30 } },
      { feeBps: null },
    ]) {
      assert.equal(fillQuote(PLAN, read(bad as unknown as Partial<PoolRead>), NO_OVERLAY, AT_FLOORS), 'bad-reserves', JSON.stringify(bad, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)));
    }
  });

  it('the overlay moves the pool by our own landed trades; a reserve at or below 0 after it is bad-reserves', () => {
    const ov: Overlay = { quoteAdded: 49_850_000n, quoteRemoved: 0n, tokensRemoved: 495_760_363_458n, tokensAdded: 0n };
    const sell = plan({ kind: 'sell', inAmount: 495_760_363_458n });
    const after = quoted(fillQuote(sell, READ, ov, AT_FLOORS));
    const exact = cpAmountOut(495_760_363_458n, 10n ** 15n - 495_760_363_458n, 100n * SOL + 49_850_000n, 30 as Bps);
    assert.equal(after.out, (exact * 9_950n) / 10_000n);
    assert.ok(after.out < 50_000_000n - 150_000n - after.venueFee, 'the round trip loses more than both fees');
    assert.equal(fillQuote(sell, READ, { ...NO_OVERLAY, quoteRemoved: 100n * SOL }, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(sell, READ, { ...NO_OVERLAY, tokensRemoved: 10n ** 15n }, AT_FLOORS), 'bad-reserves');
    modelError(() => fillQuote(sell, READ, { ...NO_OVERLAY, quoteAdded: -1n }, AT_FLOORS), 'bad-overlay');
    modelError(() => fillQuote(sell, READ, { ...NO_OVERLAY, tokensAdded: 1 } as unknown as Overlay, AT_FLOORS), 'bad-overlay');
    const curveSellPlan = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 95 as Bps });
    assert.equal(fillQuote(curveSellPlan, CURVE_READ, { ...NO_OVERLAY, tokensRemoved: CURVE.realToken + 1n }, AT_FLOORS), 'bad-reserves');
  });

  it('on the curve the overlay moves the virtual quote, the virtual tokens and the real tokens alike', () => {
    const ov: Overlay = { quoteAdded: 7n * SOL, quoteRemoved: 2n * SOL, tokensRemoved: 9n * 10n ** 13n, tokensAdded: 10n ** 13n };
    const moved = curveState({
      virtualQuote: lamports(35n * SOL),
      virtualToken: tokenUnits(1_073_000_000_000_000n - 8n * 10n ** 13n),
      realToken: tokenUnits(793_100_000_000_000n - 8n * 10n ** 13n),
      complete: false,
    });
    const sell = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 95 as Bps });
    const q = quoted(fillQuote(sell, CURVE_READ, ov, AT_FLOORS));
    const exact = curveSell(moved, tokenUnits(10n ** 12n), 95 as Bps);
    assert.deepEqual({ ...q }, { out: (exact * 9_950n) / 10_000n, venueFee: curveSell(moved, tokenUnits(10n ** 12n), 0 as Bps) - exact });
    const buy = plan({ venue: 'pump-curve', inAmount: 50_000_000n, feeBps: 95 as Bps });
    assert.equal(quoted(fillQuote(buy, CURVE_READ, ov, AT_FLOORS)).out, (curveBuy(moved, lamports(50_000_000n), 95 as Bps) * 9_950n) / 10_000n);
    const few = read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(10n ** 14n) } }); // 10^14 real - 8 x 10^13 = 2 x 10^13 left
    assert.equal(quoted(fillQuote(plan({ venue: 'pump-curve', inAmount: 10n * SOL, feeBps: 95 as Bps }), few, ov, AT_FLOORS)).out, (2n * 10n ** 13n * 9_950n) / 10_000n);
  });

  it('a buy\'s venue fee is rounded up, in the venue\'s favour', () => {
    assert.equal(quoted(fillQuote(plan({ inAmount: 50_000_001n }), READ, NO_OVERLAY, AT_FLOORS)).venueFee, 150_001n);
  });

  it('the shadow: the reserves halved after the overlay, the venue fee and the competition doubled', () => {
    assert.deepEqual({ ...quoted(fillQuote(PLAN, READ, NO_OVERLAY, SHADOW)) }, { out: 491_541_407_840n, venueFee: 300_000n });
    assert.equal(fillQuote(PLAN, read({ quoteReserve: lamports(1n) }), NO_OVERLAY, SHADOW), 'bad-reserves'); // halved to 0
    const big = plan({ feeBps: 6_000 as Bps });
    assert.equal(quoted(fillQuote(big, READ, NO_OVERLAY, SHADOW)).venueFee, 49_995_000n); // fee capped at 9,999 bps
  });

  it('a read of another pool, mint or venue, a plan that is not paper, or not a swap: thrown, never priced', () => {
    modelError(() => fillQuote(PLAN, read({ pool: MINT }), NO_OVERLAY, AT_FLOORS), 'wrong-read');
    modelError(() => fillQuote(PLAN, read({ mint: POOL }), NO_OVERLAY, AT_FLOORS), 'wrong-read');
    modelError(() => fillQuote(PLAN, read({ venue: 'raydium-cpmm' }), NO_OVERLAY, AT_FLOORS), 'wrong-read');
    modelError(() => fillQuote(plan({ mode: 'live' }), READ, NO_OVERLAY, AT_FLOORS), 'not-paper');
    modelError(() => fillQuote(plan({ kind: 'close-account' }), READ, NO_OVERLAY, AT_FLOORS), 'not-a-swap');
    modelError(() => fillQuote(plan({ kind: 'withdraw' }), READ, NO_OVERLAY, AT_FLOORS), 'not-a-swap');
    modelError(() => fillQuote(plan({ inAmount: -1n }), READ, NO_OVERLAY, AT_FLOORS), 'bad-plan');
    modelError(() => fillQuote(plan({ feeBps: 10_000 as Bps }), READ, NO_OVERLAY, AT_FLOORS), 'bad-plan');
    modelError(() => fillQuote(plan({ venue: 'raydium-cpmm' }), read({ venue: 'raydium-cpmm' }), null as unknown as Overlay, AT_FLOORS), 'bad-overlay');
  });

  it('Raydium CPMM is priced as the same constant product', () => {
    const p = plan({ venue: 'raydium-cpmm' });
    assert.deepEqual(fillQuote(p, read({ venue: 'raydium-cpmm' }), NO_OVERLAY, AT_FLOORS), fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS));
  });
});

describe('exactOut: the engine\'s own quote on the same math as the fill (step 8d)', () => {
  it('the exact venue math on the read moved by the overlay, at the given fee: no competition, never halved', () => {
    assert.equal(exactOut('buy', 50_000_000n, READ, NO_OVERLAY, 30 as Bps), 498_251_621_566n);
    assert.equal(exactOut('sell', 10n ** 12n, READ, NO_OVERLAY, 30 as Bps), 99_600_698n);
    const ov: Overlay = { quoteAdded: 49_850_000n, quoteRemoved: 0n, tokensRemoved: 495_760_363_458n, tokensAdded: 0n };
    assert.equal(exactOut('sell', 495_760_363_458n, READ, ov, 30 as Bps), cpAmountOut(495_760_363_458n, 10n ** 15n - 495_760_363_458n, 100n * SOL + 49_850_000n, 30 as Bps));
    assert.equal(exactOut('buy', 50_000_000n, CURVE_READ, NO_OVERLAY, 95 as Bps), 1_768_424_792_072n);
    assert.equal(exactOut('sell', 10n ** 12n, CURVE_READ, NO_OVERLAY, 95 as Bps), 27_667_596n);
  });

  it('the fill is that quote at the higher fee less the competition, so the plan and the fill share one version of our impact', () => {
    const ov: Overlay = { quoteAdded: 7n * SOL, quoteRemoved: 0n, tokensRemoved: 9n * 10n ** 13n, tokensAdded: 0n };
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    const fill = quoted(fillQuote(sell, READ, ov, AT_FLOORS));
    const q = exactOut('sell', 10n ** 12n, READ, ov, 30 as Bps);
    assert.equal(fill.out, ((q as bigint) * 9_950n) / 10_000n);
  });

  it('no quote on an empty side, a complete curve or a curve on a pool; malformed inputs throw', () => {
    assert.equal(exactOut('buy', 1n, READ, { ...NO_OVERLAY, quoteRemoved: 100n * SOL }, 30 as Bps), 'bad-reserves');
    assert.equal(exactOut('buy', 1n, read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), NO_OVERLAY, 95 as Bps), 'curve-complete');
    assert.equal(exactOut('buy', 1n, read({ curve: CURVE }), NO_OVERLAY, 30 as Bps), 'bad-reserves');
    modelError(() => exactOut('close' as 'buy', 1n, READ, NO_OVERLAY, 30 as Bps), 'not-a-swap');
    modelError(() => exactOut('buy', -1n, READ, NO_OVERLAY, 30 as Bps), 'bad-plan');
    modelError(() => exactOut('buy', 1n, READ, NO_OVERLAY, 10_000 as Bps), 'bad-plan');
    modelError(() => exactOut('buy', 1n, READ, null as unknown as Overlay, 30 as Bps), 'bad-overlay');
    modelError(() => exactOut('buy', 1n, null as unknown as PoolRead, NO_OVERLAY, 30 as Bps), 'wrong-read');
    modelError(() => exactOut('buy', 1n, read({ venue: 'orca' as PoolRead['venue'] }), NO_OVERLAY, 30 as Bps), 'wrong-read');
  });
});

describe('overlayOf: our own landed paper trades in this pool, which the chain never saw (s.4, Own impact)', () => {
  it('buys add their input less the venue fee and remove their tokens; sells the reverse; nothing else counts', () => {
    const ov = overlayOf([
      { pool: POOL, kind: 'buy', status: 'landed', inAmount: 50_000_000n, outAmount: 1_000n, venueFee: lamports(150_000n) },
      { pool: POOL, kind: 'sell', status: 'landed', inAmount: 400n, outAmount: 19_000_000n, venueFee: lamports(60_000n) },
      { pool: POOL, kind: 'sell', status: 'failed', inAmount: 600n, outAmount: 0n, venueFee: lamports(0n) },
      { pool: POOL, kind: 'buy', status: 'expired', inAmount: 50_000_000n, outAmount: 0n, venueFee: lamports(0n) },
      { pool: POOL, kind: 'close-account', status: 'landed', inAmount: 0n, outAmount: 0n, venueFee: lamports(0n) },
    ], POOL);
    assert.deepEqual({ ...ov }, { quoteAdded: 49_850_000n, quoteRemoved: 19_060_000n, tokensRemoved: 1_000n, tokensAdded: 400n });
    assert.ok(Object.isFrozen(ov));
    assert.deepEqual({ ...overlayOf([], POOL) }, { ...NO_OVERLAY });
  });

  it('only the fills of the pool asked for count: a buy on pool A never moves a quote on pool B (review AH, risk 1)', () => {
    const other = base58Of(new Uint8Array(32).fill(5));
    const onA = { pool: other, kind: 'buy', status: 'landed', inAmount: 50_000_000n, outAmount: 1_000n, venueFee: lamports(150_000n) } as const;
    const onB = { pool: POOL, kind: 'sell', status: 'landed', inAmount: 400n, outAmount: 19_000_000n, venueFee: lamports(60_000n) } as const;
    // a mixed set is filtered, not refused: after a migration the old pool's fills must not block an exit
    assert.deepEqual({ ...overlayOf([onA, onB], POOL) }, { quoteAdded: 0n, quoteRemoved: 19_060_000n, tokensRemoved: 0n, tokensAdded: 400n });
    assert.deepEqual({ ...overlayOf([onA], POOL) }, { ...NO_OVERLAY });
    assert.deepEqual({ ...overlayOf([onA, onB], other) }, { quoteAdded: 49_850_000n, quoteRemoved: 0n, tokensRemoved: 1_000n, tokensAdded: 0n });
    // the quote and the fill on pool B are those of pool B alone
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.equal(exactOut('sell', 10n ** 12n, READ, overlayOf([onA], POOL), 30 as Bps), exactOut('sell', 10n ** 12n, READ, NO_OVERLAY, 30 as Bps));
    assert.deepEqual(fillQuote(sell, READ, overlayOf([onA], POOL), AT_FLOORS), fillQuote(sell, READ, NO_OVERLAY, AT_FLOORS));
  });

  it('a malformed fill throws bad-overlay (fail closed: no fill priced on a guess)', () => {
    const ok = { pool: POOL, kind: 'buy', status: 'landed', inAmount: 1n, outAmount: 1n, venueFee: lamports(0n) } as const;
    for (const bad of [
      { ...ok, pool: 7 },
      { ...ok, pool: undefined },
      { ...ok, pool: '' },
      { ...ok, pool: 'PoolA' }, // never a match: refused, not silently dropped
      { ...ok, pool: `${POOL}1` },
      { ...ok, inAmount: -1n },
      { ...ok, outAmount: 1 },
      { ...ok, venueFee: 2n },
      { ...ok, kind: 'swap' },
      { ...ok, status: 'stuck' },
      null,
    ]) {
      modelError(() => overlayOf([bad as unknown as typeof ok], POOL), 'bad-overlay');
    }
    modelError(() => overlayOf('fills' as unknown as [], POOL), 'bad-overlay');
    for (const pool of ['', 7, null, undefined, 'PoolA', `${POOL}1`]) {
      modelError(() => overlayOf([ok], pool as string), 'bad-overlay');
    }
  });
});

describe('checkedRead: one checker right after every pool read (review AH, security F1 and risk 3)', () => {
  const want = Object.freeze({ venue: 'pumpswap' as const, pool: POOL, mint: MINT });
  const curveWant = Object.freeze({ ...want, venue: 'pump-curve' as const });

  it('a well-formed read of the wanted pool, mint and venue comes back as a frozen copy of the values read once', () => {
    const r = checkedRead(READ, want);
    assert.deepEqual(r, READ);
    assert.notEqual(r, READ);
    assert.ok(typeof r === 'object' && Object.isFrozen(r) && Object.isFrozen(r.feeBps));
    const c = checkedRead(CURVE_READ, curveWant);
    assert.ok(typeof c === 'object' && c.curve !== null && Object.isFrozen(c.curve));
    assert.deepEqual(c, CURVE_READ);
    // a complete curve is a true read (the fill says curve-complete); the bounds themselves pass
    assert.equal(typeof checkedRead(read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), curveWant), 'object');
    const edge = read({ contextSlot: slot((1n << 63n) - 1n), feeConfigSlot: slot(0n), quoteReserve: lamports(0n), tokenReserve: tokenUnits((1n << 64n) - 1n), feeBps: { buy: 0 as Bps, sell: 9_999 as Bps } });
    assert.deepEqual(checkedRead(edge, want), edge);
  });

  it('another venue, pool or mint, or a venue nobody knows: wrong-read', () => {
    // every venue risk/plan.ts knows is one the checker knows (its own copy of the list, pinned here)
    for (const venue of VENUES) {
      const r = venue === 'pump-curve' ? CURVE_READ : read({ venue });
      assert.equal(typeof checkedRead(r, { ...want, venue }), 'object', venue);
    }
    for (const r of [read({ pool: MINT }), read({ mint: POOL }), read({ venue: 'raydium-cpmm' }), read({ venue: 'orca' as PoolRead['venue'] })]) {
      assert.equal(checkedRead(r, want), 'wrong-read');
    }
    assert.equal(checkedRead(CURVE_READ, want), 'wrong-read');
    // a venue nobody knows is wrong even when the target names it (a malformed verdict cannot pass it on)
    assert.equal(checkedRead(read({ venue: 'orca' as PoolRead['venue'] }), { ...want, venue: 'orca' as PoolRead['venue'] }), 'wrong-read');
  });

  it('the hostile shapes: a fee of 10,000 or -1, no fee, a slot as a number, bad reserves, a curve where none belongs: bad-read', () => {
    const bad: readonly unknown[] = [
      read({ feeBps: { buy: 10_000 as Bps, sell: 30 as Bps } }),
      read({ feeBps: { buy: 30 as Bps, sell: 10_000 as Bps } }),
      read({ feeBps: { buy: -1 as Bps, sell: 30 as Bps } }),
      read({ feeBps: { buy: 30.5 as Bps, sell: 30 as Bps } }),
      read({ feeBps: { buy: 30 as Bps } as PoolRead['feeBps'] }),
      read({ feeBps: undefined as unknown as PoolRead['feeBps'] }),
      read({ feeBps: null as unknown as PoolRead['feeBps'] }),
      read({ contextSlot: 1_010 as unknown as PoolRead['contextSlot'] }),
      read({ feeConfigSlot: 1_000 as unknown as PoolRead['feeConfigSlot'] }),
      read({ contextSlot: -1n as PoolRead['contextSlot'] }),
      read({ feeConfigSlot: (1n << 63n) as PoolRead['feeConfigSlot'] }),
      read({ quoteReserve: -1n as Lamports }),
      read({ tokenReserve: (1n << 64n) as PoolRead['tokenReserve'] }),
      read({ quoteReserve: 5 as unknown as Lamports }),
      read({ curve: CURVE }),
      read({ ...CURVE_READ, curve: null }),
      read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(CURVE.virtualToken + 1n) } }),
      read({ ...CURVE_READ, curve: { ...CURVE, complete: 'no' as unknown as boolean } }),
      read({ ...CURVE_READ, curve: { ...CURVE, virtualQuote: lamports(0n) } }),
    ];
    for (const [i, r] of bad.entries()) {
      const w = typeof r === 'object' && r !== null && (r as PoolRead).venue === 'pump-curve' ? curveWant : want;
      assert.equal(checkedRead(r, w), 'bad-read', `case ${i}`);
    }
  });

  it('never throws: not an object, a throwing getter or a proxy is bad-read; each field is read once', () => {
    for (const r of [null, undefined, 7, 'read', [], () => READ]) {
      assert.equal(checkedRead(r, want), 'bad-read');
    }
    const throwing = { ...READ };
    Object.defineProperty(throwing, 'feeBps', { get: () => { throw new Error('boom'); } });
    assert.equal(checkedRead(throwing, want), 'bad-read');
    assert.equal(checkedRead(new Proxy({}, { get: () => { throw new Error('boom'); } }), want), 'bad-read');
    // a getter that changes its answer: the copy holds what was checked
    let n = 0;
    const changing = { ...READ };
    Object.defineProperty(changing, 'tokenReserve', { get: () => ((n += 1) === 1 ? 10n ** 15n : -1n), enumerable: true });
    const r = checkedRead(changing, want);
    assert.ok(typeof r === 'object');
    assert.equal(r.tokenReserve, 10n ** 15n);
    assert.equal(n, 1);
    // and the fees: the copy's are those checked, whatever the getter says later
    let m = 0;
    const fees = Object.defineProperty({ buy: 30 }, 'sell', { get: () => ((m += 1) === 1 ? 30 : 10_000), enumerable: true });
    const f = checkedRead(read({ feeBps: fees as PoolRead['feeBps'] }), want);
    assert.ok(typeof f === 'object');
    assert.deepEqual([f.feeBps.sell, f.feeBps.sell, m], [30, 30, 1]);
    // and the curve's fields (review AH re-check, security N1)
    let c = 0;
    const curve = Object.defineProperty({ ...CURVE }, 'complete', { get: () => ((c += 1) === 1 ? false : 1), enumerable: true });
    const cr = checkedRead(read({ ...CURVE_READ, curve }), curveWant);
    assert.ok(typeof cr === 'object' && cr.curve !== null);
    assert.deepEqual([cr.curve.complete, c], [false, 1]);
  });
});
