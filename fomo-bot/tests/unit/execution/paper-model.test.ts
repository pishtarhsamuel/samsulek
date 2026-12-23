// Step 8c (docs/ENGINE_DESIGN.md s.2 and s.4; s.10 row 8c; TEST_PLAN s.9): the paper model, pure. It prices a
// paper attempt with the exact venue math on a pool read after the latency, plus our own landed trades (the
// overlay), minus the competition allowance; charges base and priority fees on the requested CU limit for every
// sent attempt and a tip only when one lands; rolls the landing with a seeded HMAC; and never runs below the
// HARD_CAPS floors. The 2x shadow (costMultiplier 2) is never better. Written before
// src/execution/paper-model.ts. Every address below is fake; the expected numbers were worked out by hand
// (ENGINE_DESIGN s.19 lists them), not by the code under test.
// Step 3c-1 (PHASE3_DESIGN s.16.1): the fill now prices every candidate fee set of the read by the chain's exact rule
// and takes the worst, caps a sell at what the venue can pay out, takes a plan fee above the read's as a haircut, and
// holds the shadow to the 1x fill. The expected numbers of those tests come from the reference of the chain's rules
// (tests/reference/venue-chain.ts, which imports nothing from src/), by hand where a comment shows the formula, or from
// the test-only statement of the fill (paper-fill-oracle.ts, also free of src/); never from what the code prints.
// Each new test names the planted bug it catches (s.16.1, "Planted-bug targets for 3c-1").
// P156 (PHASE3_DESIGN s.21.21): the wait w(n) = (k - 1) x D + k x n x X takes the inputs' age D, and the read floor is
// readFloor(quoteSlot, w(n), and the feed read at the run's start, at the end of that wait and at the end of the settle, each
// with its monotonic moment), no longer a part of attemptWindow. Every number of those tests is worked out in its comment.
// readFloor is taken from the module by name, so that on code without it only its own tests fail.
// - R399 Two readings at the same moment do not go back: they are allowed. A slot that is unknown together with a moment that is
//   wrong is not asked about: null and bad-time both end without a fill.
// Step 3k-1 (PHASE3_DESIGN s.24.17; C85, C113): a landed sale takes out of the pool what the formula gave before the
// competition share, that share at its largest: ceil((out + 1) x 10,000 / 9,700) + the venue fee. The numbers are by hand.
// - R505 The rule caps nothing and refuses nothing new: an output of 2^64 - 1 is scaled past a u64 and returned, as a sum of
//   fills past a u64 is today (the pricing refuses such an overlay, not overlayOf).
// - R506 "The same checks and order": pool, inAmount, outAmount, venueFee, kind, status, a buy's fee over its input, on every
//   fill, those that then move nothing included. The order is held by the message of a fill with two faults.
// - R507 "C is read from config/caps.ts": the bound is pinned at 300 here, and the file must import and use TUNABLE_BOUNDS, for
//   a 300 typed again would give the same numbers today. A raise of the bound changes the numbers of these tests on purpose.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HARD_CAPS, TUNABLE_BOUNDS } from '../../../src/config/caps.ts';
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
  quoteFeeBps,
  rollBps,
  rollLands,
  type Overlay,
  type PaperModel,
  type PoolRead,
} from '../../../src/execution/paper-model.ts';
import { BASE_FEE_PER_SIGNATURE } from '../../../src/risk/reserve.ts';
import { VENUES, type OrderPlan } from '../../../src/risk/plan.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refCurveBuyExactQuoteIn, refCurveSell, refSwapBuyExactQuoteIn, refSwapSell, type RefBuy } from '../../reference/venue-chain.ts';
import { oracleFill, type OracleFill } from './paper-fill-oracle.ts';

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

const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });
/** PumpSwap's flat 20/5/5 (lp/protocol/creator, 30 bps): the pool read's one set below. */
const P30 = fp(20, 5, 5);
/** 20/5/95 (120 bps): a higher PumpSwap tier, the worst of the sets used below. */
const P120 = fp(20, 5, 95);
/** The curve's 0/95/30 (125 bps). */
const C125 = fp(0, 95, 30);
const only = (f: FeeParts): PoolRead['fees'] => Object.freeze({ near: Object.freeze([f]), all: Object.freeze([f]) });

const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: POOL,
  mint: MINT,
  contextSlot: slot(1_010n),
  quoteReserve: lamports(100n * SOL),
  effectiveQuote: lamports(100n * SOL),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: only(P30),
  feeConfigSlot: slot(1_000n),
  curve: null,
});

const read = (o: Partial<PoolRead> = {}): PoolRead => Object.freeze({ ...READ, ...o });

/** A curve part way up: 40 SOL virtual, 10 SOL of it real (its payout cap); virtual less real tokens 279.9 x 10^12. */
const CURVE = Object.freeze({
  virtualQuote: lamports(40n * SOL),
  virtualToken: tokenUnits(804_750_000_000_000n),
  realToken: tokenUnits(524_850_000_000_000n),
  complete: false,
});

const CURVE_READ: PoolRead = read({ venue: 'pump-curve', quoteReserve: lamports(10n * SOL), effectiveQuote: null, fees: only(C125), curve: CURVE });

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

/** The fill as the test-only statement of s.16.1 prices it (paper-fill-oracle.ts, on the reference of the chain). */
function oracle(p: OrderPlan, r: PoolRead, ov: Overlay, m: PaperModel): OracleFill {
  const q = oracleFill(r, ov, p.kind as 'buy' | 'sell', p.inAmount, p.feeBps, m.competitionBps, m.costMultiplier);
  return typeof q === 'string' ? q : Object.freeze({ out: q.out, venueFee: q.venueFee });
}

/** The largest amount whose value stays at or below the cap (value non-decreasing; value(hi) above the cap). */
function mostWithin(value: (x: bigint) => bigint, cap: bigint, hi: bigint): bigint {
  let lo = 0n;
  let top = hi;
  assert.ok(value(lo) <= cap && value(top) > cap);
  while (top - lo > 1n) {
    const mid = (lo + top) / 2n;
    if (value(mid) > cap) {
      top = mid;
    } else {
      lo = mid;
    }
  }
  return lo;
}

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
      'exactQuote', // step 3e-1 (PHASE3_DESIGN s.18.1, P50): exactOut's body returning {out, venueFee}
      'fillQuote',
      'landedTip',
      'latencyMs',
      'overlayOf',
      'pFailFor',
      'paperModel',
      'quoteFeeBps',
      'readFloor', // P156: the read's minimum slot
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
      settleMs: 1_000, // P156 item 3: from the feed's second reading to its third; it may be raised on evidence, never lowered
      slowSlotMs: 250, // P156 item 5: ms a slot at the slowest that the floor believes...
      fastSlotMs: 200, // ...and at the fastest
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

describe('attemptDelayMs: w(n) = (k - 1) x D + k x n x X, waited from the run\'s start before attempt n (P156 item 1)', () => {
  const waits = (asOf: number | null, m: PaperModel): readonly number[] => [1, 2, 3].map((n) => attemptDelayMs(n, T0, asOf, m));

  it('at 1x the inputs\' age is not waited: 2,000, 4,000 and 6,000 ms whatever it is, unknown too', () => {
    // changed by P156: the function takes the decision's time and its inputs' time, as latencyMs does; the 1x numbers stay
    for (const asOf of [T0, T0 - 200, T0 - 1_000, T0 - 90_000, null]) {
      assert.deepEqual(waits(asOf, AT_FLOORS), [2_000, 4_000, 6_000], String(asOf));
    }
    assert.equal(attemptDelayMs(1, T0, T0 - 1_000, { ...AT_FLOORS, extraLatencyMs: 2_500 }), 2_500);
  });

  it('the shadow waits the inputs\' age once more on top of twice the rest (P: D only counted, as before; D waited twice)', () => {
    // changed by P156: it was 4,000, 8,000 and 12,000 for every D, so the shadow's extra D was counted and never waited
    assert.deepEqual(waits(T0, SHADOW), [4_000, 8_000, 12_000]); // D = 0
    assert.deepEqual(waits(T0 - 200, SHADOW), [4_200, 8_200, 12_200]); // case B: 200 + 4,000 n
    assert.deepEqual(waits(T0 - 1_000, SHADOW), [5_000, 9_000, 13_000]); // case A: 1,000 + 4,000 n
    assert.deepEqual(waits(null, SHADOW), [6_000, 10_000, 14_000]); // D unknown: X = 2,000
    assert.deepEqual(waits(null, { ...SHADOW, extraLatencyMs: 2_500 }), [7_500, 12_500, 17_500]); // 2,500 + 5,000 n
  });

  it('a model below its floor waits the floor, and an unknown age is the floor too (P: the raw value for one of the two)', () => {
    assert.deepEqual(waits(T0 - 1_000, { ...AT_FLOORS, extraLatencyMs: 0 }), [2_000, 4_000, 6_000]);
    assert.deepEqual(waits(null, { ...SHADOW, extraLatencyMs: 0 }), [6_000, 10_000, 14_000]);
  });

  it('w(n) and the age make the latency: 1x 3,000 = 2,000 + 1,000; 2x 6,000 = 5,000 + 1,000; unknown at 2x 16,000 = 14,000 + 2,000', () => {
    // changed by P156: w(n) + D = L(n), where it was L(n) = k x D + the wait
    assert.deepEqual([latencyMs(1, T0, T0 - 1_000, AT_FLOORS), attemptDelayMs(1, T0, T0 - 1_000, AT_FLOORS)], [3_000, 2_000]);
    assert.deepEqual([latencyMs(1, T0, T0 - 1_000, SHADOW), attemptDelayMs(1, T0, T0 - 1_000, SHADOW)], [6_000, 5_000]);
    assert.deepEqual([latencyMs(3, T0, null, SHADOW), attemptDelayMs(3, T0, null, SHADOW)], [16_000, 14_000]);
  });

  it('it refuses what latencyMs refuses, by the same codes: the attempt, the times, look-ahead, the model', () => {
    for (const n of [0, 4, 1.5, -1, Number.NaN]) {
      modelError(() => attemptDelayMs(n, T0, null, AT_FLOORS), 'bad-attempt');
    }
    for (const [at, asOf] of [[Number.NaN, null], [-1, null], [T0, -1], [T0, 1.5], [8_000_000_000_000, null]] as const) {
      modelError(() => attemptDelayMs(1, at, asOf, AT_FLOORS), 'bad-time');
    }
    for (const m of [AT_FLOORS, SHADOW]) {
      modelError(() => attemptDelayMs(1, T0, T0 + 1, m), 'look-ahead'); // at 1x too, where the age is not part of the wait
    }
    modelError(() => attemptDelayMs(1, T0, null, { ...AT_FLOORS, costMultiplier: 3 as 1 }), 'bad-model');
    modelError(() => attemptDelayMs(1, T0, null, null as unknown as PaperModel), 'bad-model');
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

describe('attemptWindow: the window by slots of 400 ms (s.4, Window; P156)', () => {
  it('it ends 150 slots after the quote; the last feed slot is ceil(L / 400) before that; no read floor in it', () => {
    // changed by P156: minReadSlot is gone (readFloor gives the floor, from the feed too); the other two stay
    const at = (ms: number): unknown => ({ ...attemptWindow(slot(1_000n), ms) });
    assert.deepEqual(at(0), { lastFeedSlot: 1_150n, endSlot: 1_150n });
    assert.deepEqual(at(1), { lastFeedSlot: 1_149n, endSlot: 1_150n });
    assert.deepEqual(at(400), { lastFeedSlot: 1_149n, endSlot: 1_150n });
    assert.deepEqual(at(401), { lastFeedSlot: 1_148n, endSlot: 1_150n });
    assert.deepEqual(at(2_700), { lastFeedSlot: 1_143n, endSlot: 1_150n });
    assert.deepEqual(at(60_000), { lastFeedSlot: 1_000n, endSlot: 1_150n });
    assert.deepEqual(at(80_000), { lastFeedSlot: 950n, endSlot: 1_150n }); // a wait past the window: nothing can be sent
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

describe('readFloor: the latest of four: Q + ceil(w / 400), A + floor(w\' / 250), S0, S1 - ceil(e / 200) (P156 item 5)', () => {
  interface Said {
    readonly q?: bigint;
    readonly w?: number;
    readonly a?: unknown;
    readonly s0?: unknown;
    readonly s1?: unknown;
    /** The three moments. */
    readonly at?: readonly [number, number, number];
  }
  /** By default case A at 1x: the readings 2,000 and 1,000 ms apart, on a clock that did not start at 0. */
  const floor = ({ q = 1_000n, w = 2_000, a = 1_020n, s0 = 1_029n, s1 = 1_034n, at = [7_000, 9_000, 10_000] }: Said): bigint | null =>
    modelFile.readFloor(slot(q), w, { slot: a as bigint, atMs: at[0] }, { slot: s0 as bigint, atMs: at[1] }, { slot: s1 as bigint, atMs: at[2] });

  it('every row of the table of s.21.21 (P: any one of the four left out)', () => {
    const rows: readonly (readonly [string, Said, bigint])[] = [
      ['A, 1x', {}, 1_029n], // 1,005; 1,020 + 8; 1,029; 1,034 - 5
      ['A, 2x', { w: 5_000, s0: 1_043n, s1: 1_048n, at: [0, 5_000, 6_000] }, 1_043n], // 1,013; 1,040; 1,043; 1,043
      ['B at 400 ms a slot, 1x', { a: 1_000n, s0: 1_005n, s1: 1_007n }, 1_008n], // 1,005; 1,008; 1,005; 1,002
      ['B at 400 ms a slot, 2x', { w: 4_200, a: 1_000n, s0: 1_010n, s1: 1_013n, at: [0, 4_200, 5_200] }, 1_016n], // 1,011; 16.8 slots; 1,010; 1,008
      ['B at 214 ms a slot, 1x', { a: 1_000n, s0: 1_009n, s1: 1_014n }, 1_009n], // 1,005; 1,008; 1,009; 1,009
      ['B at 214 ms a slot, 2x', { w: 4_200, a: 1_000n, s0: 1_019n, s1: 1_024n, at: [0, 4_200, 5_200] }, 1_019n], // 1,011; 1,016; 1,019; 1,019
      ['C', { q: 841n, a: 850n, s0: 851n, s1: 852n }, 858n], // 846; 858; 851; 847
    ];
    for (const [what, said, want] of rows) {
      assert.equal(floor(said), want, what);
    }
  });

  it('each of the four alone is the latest once, by one slot (P: one of them left out, or taken for another)', () => {
    // Q + 5 = 1,005; A + 8; S0; S1 - 5
    assert.equal(floor({ a: 996n, s0: 1_004n, s1: 1_009n }), 1_005n); // 1,004; 1,004; 1,004
    assert.equal(floor({ a: 998n, s0: 1_005n, s1: 1_010n }), 1_006n);
    assert.equal(floor({ a: 997n, s0: 1_006n, s1: 1_010n }), 1_006n);
    assert.equal(floor({ a: 997n, s0: 1_005n, s1: 1_011n }), 1_006n);
  });

  it('the quote\'s term rounds up on the formula\'s wait, whatever time really passed (R394)', () => {
    const low = { a: 0n, s0: 1n, s1: 2n };
    for (const [w, want] of [[0, 1_000n], [1, 1_001n], [400, 1_001n], [401, 1_002n], [60_000, 1_150n], [60_001, 1_151n]] as const) {
      assert.equal(floor({ ...low, w }), want, String(w));
      assert.equal(floor({ ...low, w, at: [0, 90_000, 91_000] }), want, `${String(w)}, 90 s passed`); // 0 + 360 is below it
    }
  });

  it('the start\'s term counts whole slots of 250 ms of the time that really passed, or of the formula\'s wait when that is more: a timer may fire a little early (P: w in place of w\'; w\' alone; 214 or 400; rounded up)', () => {
    // Q far back, so that A + floor(w' / 250) stands alone; S0 one below it, S1 one above S0
    for (const [passed, slots] of [[0, 0n], [249, 0n], [249.999, 0n], [250, 1n], [1_999.5, 7n], [2_000, 8n], [2_249.9, 8n], [2_250, 9n], [3_900, 15n], [40_000, 160n]] as const) {
      assert.equal(floor({ q: 1n, w: 0, a: 1_020n, s0: 1_019n, s1: 1_020n, at: [500.25, 500.25 + passed, 1_500.25 + passed] }), 1_020n + slots, String(passed));
    }
    for (const [w, passed, slots] of [[2_000, 1_999.1, 8n], [2_000, 1_000, 8n], [2_000, 2_250, 9n], [2_249, 2_000, 8n]] as const) {
      assert.equal(floor({ q: 1n, w, a: 1_020n, s0: 1_019n, s1: 1_020n, at: [0, passed, passed + 1_000] }), 1_020n + slots, `${String(w)}, ${String(passed)}`);
    }
  });

  it('the third reading counts back whole slots of 200 ms, rounded up, from the end of the settle to the end of the wait (P: rounded down; 250; no counting back)', () => {
    // A and Q far back, S0 = 1,000, S1 = 1,100
    for (const [settle, back] of [[0, 0n], [0.5, 1n], [200, 1n], [200.5, 2n], [1_000, 5n], [1_000.25, 6n], [2_500, 13n]] as const) {
      assert.equal(floor({ q: 1n, a: 1n, s0: 1_000n, s1: 1_100n, at: [0, 2_000, 2_000 + settle] }), 1_100n - back, String(settle));
    }
  });

  it('no floor: a slot that is unknown, is no slot or is below 0, each of the three; a third that is not above the second (P: >= for >; a missing one read as 0)', () => {
    for (const bad of [null, true, -1n, 1_029, '1029', {}]) {
      assert.deepEqual([floor({ a: bad }), floor({ s0: bad }), floor({ s1: bad })], [null, null, null], String(bad));
    }
    assert.equal(floor({ s1: 1_029n }), null); // no new slot in the settle
    assert.equal(floor({ s1: 1_028n }), null); // the feed fell
    assert.equal(floor({ s1: 1_030n }), 1_029n); // one new slot is enough
    assert.equal(floor({ q: 0n, w: 0, a: 0n, s0: 0n, s1: 1n }), 8n); // slot 0 is a slot: 0 + 8
  });

  it('a bad quote slot, wait or moment is a bug, never a floor: a moment that is not finite, or that goes back (P: read as no time passed)', () => {
    const good = { slot: 1_000n, atMs: 0 };
    for (const s of [-1n, 1, 2n ** 63n, null]) {
      modelError(() => modelFile.readFloor(s as unknown as ReturnType<typeof slot>, 0, good, good, { slot: 1_001n, atMs: 0 }), 'bad-slot');
    }
    for (const w of [-1, 0.5, Number.NaN, '1']) {
      modelError(() => floor({ w: w as number }), 'bad-time');
    }
    for (const no of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, '9000']) {
      for (const i of [0, 1, 2]) {
        const at = [7_000, 9_000, 10_000].map((m, j) => (j === i ? no : m)) as unknown as readonly [number, number, number];
        modelError(() => floor({ at }), 'bad-time');
      }
    }
    modelError(() => floor({ at: [9_000.5, 9_000, 10_000] }), 'bad-time');
    modelError(() => floor({ at: [7_000, 9_000, 8_999.5] }), 'bad-time');
    assert.equal(floor({ at: [9_000, 9_000, 9_000] }), 1_034n); // the same moment is not back (R399): 1,020; 1,029; 1,034 - 0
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

describe('fillQuote: the chain\'s exact rule on the read pool plus our overlay, the worst candidate, minus competition (s.4; PHASE3_DESIGN s.16.1)', () => {
  it('a PumpSwap buy: the exact-in rule at the read\'s set, then 50 bps competition rounded down; the venue fee is what did not reach the pool', () => {
    // by hand (s.16.1): net0 = floor(50,000,000 x 10,000 / 10,030) = 49,850,448; the parts on net0, each rounded up:
    // ceil(net0 x 20 / D) + 2 x ceil(net0 x 5 / D) = 99,701 + 24,926 + 24,926 = 149,553; net0 + fee passes the budget by
    // 1, so net = 49,850,447 and the debit is 50,000,000; out = floor(10^15 x (net - 1) / (100 SOL + net - 1))
    const ref = refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 50_000_000n, 20n, 5n, 5n);
    assert.deepEqual({ ...ref }, { out: 498_256_077_123n, fee: 149_553n, spent: 50_000_000n });
    assert.deepEqual({ ...quoted(fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS)) }, { out: 495_764_796_737n, venueFee: 149_553n });
    assert.equal(quoted(fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS)).out, (ref.out * 9_950n) / 10_000n);
  });

  it('each fee part is rounded up on its own: one ceiling over the 30 bps total would charge 149,552, the chain charges 149,553', () => {
    const net0 = (50_000_000n * 10_000n) / 10_030n;
    assert.equal((net0 * 30n + 9_999n) / 10_000n, 149_552n, 'the removed rule: one ceiling on the summed rate');
    assert.equal(quoted(fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS)).venueFee, 149_553n);
    // a budget one lamport larger: net0 = 49,850,449, the same parts (149,553), the excess 2 makes net 49,850,448
    assert.equal(quoted(fillQuote(plan({ inAmount: 50_000_001n }), READ, NO_OVERLAY, AT_FLOORS)).venueFee, 149_553n);
  });

  it('a PumpSwap buy\'s venue fee: its part fees plus any unspent remainder (paper spends the whole input), never more than the budget', () => {
    // 10,031: net0 = floor(10,031 x D / 10,030) = 10,000, parts 20 + 5 + 5 = 30, the debit 10,030: 1 lamport unspent,
    // so the venue fee is 31; out = floor(10^15 x 9,999 / (100 SOL + 9,999)) = 99,989,990, less 50 bps: 99,490,040
    assert.deepEqual({ ...refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 10_031n, 20n, 5n, 5n) }, { out: 99_989_990n, fee: 30n, spent: 10_030n });
    assert.deepEqual({ ...quoted(fillQuote(plan({ inAmount: 10_031n, feeBps: 0 as Bps }), READ, NO_OVERLAY, AT_FLOORS)) }, { out: 99_490_040n, venueFee: 31n });
    // 2: net0 = 1, three parts of at least 1 each (3) pass the budget; the chain's net is -1, nothing bought, the debit
    // 2; budget - net would be 3, so the fee is the budget, 2
    assert.deepEqual({ ...refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 2n, 20n, 5n, 5n) }, { out: 0n, fee: 3n, spent: 2n });
    assert.deepEqual({ ...quoted(fillQuote(plan({ inAmount: 2n, feeBps: 0 as Bps }), READ, NO_OVERLAY, AT_FLOORS)) }, { out: 0n, venueFee: 2n });
    assert.deepEqual({ ...quoted(fillQuote(plan({ inAmount: 2n, feeBps: 0 as Bps }), READ, NO_OVERLAY, SHADOW)) }, { out: 0n, venueFee: 2n });
  });

  it('a PumpSwap sell: the fee comes off the OUTPUT, each part rounded up; its venue fee is that fee', () => {
    // gross = floor(100 SOL x 10^12 / (10^15 + 10^12)) = 99,900,099; parts on the gross: 199,801 + 49,951 + 49,951 =
    // 299,703; net 99,600,396; less 50 bps: 99,102,394. The removed rule (the fee from the input) paid 99,102,694.
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.deepEqual({ ...refSwapSell(100n * SOL, 10n ** 15n, 10n ** 12n, 20n, 5n, 5n) }, { gross: 99_900_099n, fee: 299_703n, net: 99_600_396n });
    assert.deepEqual({ ...quoted(fillQuote(sell, READ, NO_OVERLAY, AT_FLOORS)) }, { out: 99_102_394n, venueFee: 299_703n });
  });

  it('the pump.fun curve: an exact-in buy capped by its real tokens, a sell with each part from the output', () => {
    // buy, by hand: net = floor((50,000,000 - 1) x D / 10,125) = 49,382,715; fees ceil(net x 95 / D) + ceil(net x 30 / D)
    // = 469,136 + 148,149 = 617,285; the curve gets c = 49,382,715; out = floor((c - 1) x vt / (vq + c - 1))
    const buy = plan({ venue: 'pump-curve', feeBps: 125 as Bps });
    const refBuy = refCurveBuyExactQuoteIn(40n * SOL, CURVE.virtualToken, CURVE.realToken, 50_000_000n, 95n, 30n);
    assert.deepEqual({ ...refBuy }, { out: 992_293_423_728n, fee: 617_285n, spent: 50_000_000n });
    assert.deepEqual({ ...quoted(fillQuote(buy, CURVE_READ, NO_OVERLAY, AT_FLOORS)) }, { out: (refBuy.out * 9_950n) / 10_000n, venueFee: 617_285n });
    // sell, by hand: gross = floor(10^12 x 40 SOL / (804.75 x 10^12 + 10^12)) = 49,643,189; 471,611 + 148,930 = 620,541
    const sell = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 125 as Bps });
    assert.deepEqual({ ...refCurveSell(40n * SOL, CURVE.virtualToken, 10n ** 12n, 95n, 30n) }, { gross: 49_643_189n, fee: 620_541n, net: 49_022_648n });
    assert.deepEqual({ ...quoted(fillQuote(sell, CURVE_READ, NO_OVERLAY, AT_FLOORS)) }, { out: 48_777_534n, venueFee: 620_541n });
    const tiny = read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(1_000n) } });
    assert.equal(quoted(fillQuote(buy, tiny, NO_OVERLAY, AT_FLOORS)).out, 995n); // the real 1,000, then competition
  });

  it('a complete curve gives no fill; a missing or inconsistent curve, or a curve on a pool, is bad-reserves', () => {
    const buy = plan({ venue: 'pump-curve', feeBps: 125 as Bps });
    // found by the shadow property in step 8e: our overlay one token past the curve's real tokens is no curve, and
    // halving must not round that -1 up to 0 (BigInt division truncates toward zero): the shadow refuses it too
    const past = read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(0n) } });
    const ov: Overlay = { ...NO_OVERLAY, tokensRemoved: 1n };
    for (const amount of [0n, 1_000n]) {
      assert.equal(fillQuote({ ...buy, inAmount: amount }, past, ov, AT_FLOORS), 'bad-reserves');
      assert.equal(fillQuote({ ...buy, inAmount: amount }, past, ov, SHADOW), 'bad-reserves');
    }
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), NO_OVERLAY, AT_FLOORS), 'curve-complete');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), NO_OVERLAY, SHADOW), 'curve-complete');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: null }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(CURVE.virtualToken + 1n) } }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(buy, read({ ...CURVE_READ, curve: { ...CURVE, complete: 'no' as unknown as boolean } }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(PLAN, read({ curve: CURVE }), NO_OVERLAY, AT_FLOORS), 'bad-reserves');
  });

  it('a pool with nothing to price on gives no fill: an effective quote or token reserve of 0, none, or above a u64', () => {
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    for (const bad of [
      { effectiveQuote: lamports(0n) },
      { tokenReserve: tokenUnits(0n) },
      { effectiveQuote: null },
      { effectiveQuote: (1n << 64n) as Lamports },
    ] as const) {
      assert.equal(fillQuote(PLAN, read(bad), NO_OVERLAY, AT_FLOORS), 'bad-reserves', show(bad));
      assert.equal(fillQuote(sell, read(bad), NO_OVERLAY, AT_FLOORS), 'bad-reserves', show(bad));
    }
  });

  it('a read that fails checkedRead is no fill and no quote by itself, never a TypeError: the pricing does not lean on its caller', () => {
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    const curveBuy = plan({ venue: 'pump-curve', feeBps: 125 as Bps });
    const pools: readonly unknown[] = [
      { quoteReserve: 1 },
      { tokenReserve: 1 },
      { effectiveQuote: 1 },
      { effectiveQuote: lamports(READ.quoteReserve - 1n) }, // below what the vault can pay: no pool reads that way
      { fees: null },
      { fees: { near: [P30] } },
      { fees: { near: [], all: [P30] } },
      { fees: { near: [P120], all: [P30] } }, // near not inside all
      { fees: only(fp(20, 4_975, 5)) }, // a total of 5,000
      { fees: only({ lpBps: 20, protocolBps: '5', creatorBps: 5 } as unknown as FeeParts) },
      { contextSlot: -1n },
    ];
    for (const bad of pools) {
      const r = read(bad as Partial<PoolRead>);
      assert.equal(fillQuote(PLAN, r, NO_OVERLAY, AT_FLOORS), 'bad-reserves', show(bad));
      assert.equal(fillQuote(sell, r, NO_OVERLAY, SHADOW), 'bad-reserves', show(bad));
      assert.equal(exactOut('buy', 1_000n, r, NO_OVERLAY), 'bad-reserves', show(bad));
      assert.equal(exactOut('sell', 1_000n, r, NO_OVERLAY), 'bad-reserves', show(bad));
    }
    for (const bad of [{ fees: only(fp(1, 95, 30)) }, { effectiveQuote: lamports(10n * SOL) }] as const) {
      const r = read({ ...CURVE_READ, ...bad }); // an lp part on a curve; a curve with an effective quote
      assert.equal(fillQuote(curveBuy, r, NO_OVERLAY, AT_FLOORS), 'bad-reserves', show(bad));
      assert.equal(exactOut('buy', 1_000n, r, NO_OVERLAY), 'bad-reserves', show(bad));
    }
  });

  it('the quote reserve only caps what a sell takes out: 0 stops every sell, while a buy still prices on the effective quote', () => {
    const empty = read({ quoteReserve: lamports(0n) });
    assert.deepEqual(fillQuote(PLAN, empty, NO_OVERLAY, AT_FLOORS), fillQuote(PLAN, READ, NO_OVERLAY, AT_FLOORS));
    assert.equal(fillQuote(plan({ kind: 'sell', inAmount: 10n ** 12n }), empty, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(plan({ kind: 'sell', inAmount: 0n }), empty, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
  });

  it('the overlay moves the pool by our own landed trades; a reserve at or below 0 after it is bad-reserves', () => {
    // the buy above, landed: 50,000,000 in, 149,553 venue fee, 495,764,796,737 tokens out
    const ov: Overlay = { quoteAdded: 49_850_447n, quoteRemoved: 0n, tokensRemoved: 495_764_796_737n, tokensAdded: 0n };
    const sell = plan({ kind: 'sell', inAmount: 495_764_796_737n });
    const after = quoted(fillQuote(sell, READ, ov, AT_FLOORS));
    const exact = refSwapSell(100n * SOL + 49_850_447n, 10n ** 15n - 495_764_796_737n, 495_764_796_737n, 20n, 5n, 5n);
    assert.deepEqual({ ...after }, { out: (exact.net * 9_950n) / 10_000n, venueFee: exact.fee });
    assert.ok(after.out < 50_000_000n - 149_553n - after.venueFee, 'the round trip loses more than both fees');
    assert.equal(fillQuote(sell, READ, { ...NO_OVERLAY, quoteRemoved: 100n * SOL }, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(sell, READ, { ...NO_OVERLAY, tokensRemoved: 10n ** 15n }, AT_FLOORS), 'bad-reserves');
    modelError(() => fillQuote(sell, READ, { ...NO_OVERLAY, quoteAdded: -1n }, AT_FLOORS), 'bad-overlay');
    modelError(() => fillQuote(sell, READ, { ...NO_OVERLAY, tokensAdded: 1 } as unknown as Overlay, AT_FLOORS), 'bad-overlay');
    const curveSellPlan = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 125 as Bps });
    assert.equal(fillQuote(curveSellPlan, CURVE_READ, { ...NO_OVERLAY, tokensRemoved: CURVE.realToken + 1n }, AT_FLOORS), 'bad-reserves');
  });

  it('on the curve the overlay moves the virtual quote, the virtual tokens and the real tokens alike', () => {
    const ov: Overlay = { quoteAdded: 7n * SOL, quoteRemoved: 2n * SOL, tokensRemoved: 9n * 10n ** 13n, tokensAdded: 10n ** 13n };
    // moved: 45 SOL virtual, 804.75 x 10^12 - 8 x 10^13 virtual tokens, 524.85 x 10^12 - 8 x 10^13 real tokens
    const vq = 45n * SOL;
    const vt = 804_750_000_000_000n - 8n * 10n ** 13n;
    const real = 524_850_000_000_000n - 8n * 10n ** 13n;
    const sell = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 10n ** 12n, feeBps: 125 as Bps });
    const exact = refCurveSell(vq, vt, 10n ** 12n, 95n, 30n);
    assert.deepEqual({ ...quoted(fillQuote(sell, CURVE_READ, ov, AT_FLOORS)) }, { out: (exact.net * 9_950n) / 10_000n, venueFee: exact.fee });
    const buy = plan({ venue: 'pump-curve', inAmount: 50_000_000n, feeBps: 125 as Bps });
    assert.equal(quoted(fillQuote(buy, CURVE_READ, ov, AT_FLOORS)).out, (refCurveBuyExactQuoteIn(vq, vt, real, 50_000_000n, 95n, 30n).out * 9_950n) / 10_000n);
    const few = read({ ...CURVE_READ, curve: { ...CURVE, realToken: tokenUnits(10n ** 14n) } }); // 10^14 real - 8 x 10^13 = 2 x 10^13 left
    assert.equal(quoted(fillQuote(plan({ venue: 'pump-curve', inAmount: 10n * SOL, feeBps: 125 as Bps }), few, ov, AT_FLOORS)).out, (2n * 10n ** 13n * 9_950n) / 10_000n);
  });

  it('the shadow: the reserves halved after the overlay, every fee part doubled, the competition doubled, then held to the 1x fill', () => {
    // a buy at 2x: 50 SOL and 5 x 10^14, the set 40/10/10, 100 bps competition; below the 1x fill, so it stands
    const two = refSwapBuyExactQuoteIn(50n * SOL, 5n * 10n ** 14n, 50_000_000n, 40n, 10n, 10n);
    assert.deepEqual({ ...quoted(fillQuote(PLAN, READ, NO_OVERLAY, SHADOW)) }, { out: (two.out * 9_900n) / 10_000n, venueFee: 50_000_000n - two.spent + two.fee });
    assert.deepEqual({ ...quoted(fillQuote(PLAN, READ, NO_OVERLAY, SHADOW)) }, { out: 491_559_064_021n, venueFee: 298_212n });
    // each part doubled, never the total: on a gross of 99,800,399 the parts 40/10/10 take 399,202 + 99,801 + 99,801 =
    // 598,804; one part of 60 would take 598,803
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.equal(refSwapSell(50n * SOL, 5n * 10n ** 14n, 10n ** 12n, 60n, 0n, 0n).fee, 598_803n);
    assert.deepEqual({ ...quoted(fillQuote(sell, READ, NO_OVERLAY, SHADOW)) }, { out: 98_209_579n, venueFee: 598_804n });
    // a pool the shadow halves to nothing: no fill, though 1x fills
    const one = read({ quoteReserve: lamports(1n), effectiveQuote: lamports(1n) });
    assert.equal(typeof fillQuote(PLAN, one, NO_OVERLAY, AT_FLOORS), 'object');
    assert.equal(fillQuote(PLAN, one, NO_OVERLAY, SHADOW), 'bad-reserves');
  });

  it('the plan\'s excess fee as a haircut, doubled in the shadow and capped at 9,999 bps: a sell keeps floor(net x 1 / D)', () => {
    // plan 6,000 bps, the read's highest 30: excess 5,970. 1x: net 99,600,396 keeps floor(x 4,030 / D) = 40,138,959,
    // fee 299,703 + 59,461,437; 2x: gross 99,800,399, net 99,201,595 keeps floor(x 1 / D) = 9,920, then 100 bps: 9,820
    const big = plan({ kind: 'sell', inAmount: 10n ** 12n, feeBps: 6_000 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(big, READ, NO_OVERLAY, AT_FLOORS)) }, { out: 39_938_264n, venueFee: 59_761_140n });
    assert.deepEqual({ ...quoted(fillQuote(big, READ, NO_OVERLAY, SHADOW)) }, { out: 9_820n, venueFee: 99_790_479n });
    assert.deepEqual(fillQuote(big, READ, NO_OVERLAY, SHADOW), oracle(big, READ, NO_OVERLAY, SHADOW));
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

  it('Raydium CPMM is never priced until its own exact rules are verified (C70; review R2, risk 3c-1 finding 1): no quote, no fill', () => {
    const p = plan({ venue: 'raydium-cpmm' });
    const r = read({ venue: 'raydium-cpmm' });
    assert.equal(checkedRead(r, { venue: 'raydium-cpmm', pool: POOL, mint: MINT }), 'bad-read');
    assert.equal(fillQuote(p, r, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(p, r, NO_OVERLAY, SHADOW), 'bad-reserves');
    assert.equal(fillQuote(p, r, { quoteAdded: 1_000n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n }, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(plan({ venue: 'raydium-cpmm', kind: 'sell', inAmount: 10n ** 9n }), r, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
  });
});

describe('the candidates (s.16.1 steps 1 and 3): every set priced by the exact rule, the worst taken', () => {
  /** Three PumpSwap sets, the worst (20/5/95, 120 bps) in the middle: neither the first nor the last. */
  const MIDDLE = read({ fees: { near: [P30, P120, fp(25, 5, 0)], all: [P30, P120, fp(25, 5, 0)] } });

  it('the worst set, not the best and not the first: fewest tokens for a buy, least net for a sell, its fee charged', () => {
    const buys = [P30, P120, fp(25, 5, 0)].map((f) => refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 50_000_000n, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)));
    const [b30, b120, b25] = buys as [RefBuy, RefBuy, RefBuy];
    assert.ok(b120.out < b30.out && b120.out < b25.out, 'the case discriminates: the middle set is the worst');
    const p = plan({ feeBps: 120 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(p, MIDDLE, NO_OVERLAY, AT_FLOORS)) }, { out: (b120.out * 9_950n) / 10_000n, venueFee: 50_000_000n - b120.spent + b120.fee });
    assert.equal(exactOut('buy', 50_000_000n, MIDDLE, NO_OVERLAY), b120.out);
    const s120 = refSwapSell(100n * SOL, 10n ** 15n, 10n ** 12n, 20n, 5n, 95n);
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n, feeBps: 120 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(sell, MIDDLE, NO_OVERLAY, AT_FLOORS)) }, { out: (s120.net * 9_950n) / 10_000n, venueFee: s120.fee });
    assert.equal(exactOut('sell', 10n ** 12n, MIDDLE, NO_OVERLAY), s120.net);
    // the curve: the block 0 twin (protocol + 100) in the middle
    const curveMiddle = read({ ...CURVE_READ, fees: { near: [C125, fp(0, 195, 30), fp(0, 95, 0)], all: [C125, fp(0, 195, 30), fp(0, 95, 0)] } });
    const c225 = refCurveBuyExactQuoteIn(40n * SOL, CURVE.virtualToken, CURVE.realToken, 50_000_000n, 195n, 30n);
    assert.equal(quoted(fillQuote(plan({ venue: 'pump-curve', feeBps: 225 as Bps }), curveMiddle, NO_OVERLAY, AT_FLOORS)).out, (c225.out * 9_950n) / 10_000n);
    const cs225 = refCurveSell(40n * SOL, CURVE.virtualToken, 10n ** 12n, 195n, 30n);
    assert.equal(exactOut('sell', 10n ** 12n, curveMiddle, NO_OVERLAY), cs225.net);
  });

  it('on a tie in out, the larger fee: a 3-lamport buy that gets no token either way is charged 3, not 1', () => {
    // a pool of 100 SOL and 10^9 tokens: under one token a lamport. At 0/0/1: net0 = floor(3 x D / 10,001) = 2, fee 1,
    // net 2, out floor(10^9 x 1 / (100 SOL + 1)) = 0, venue fee 3 - 3 + 1 = 1. At 20/5/5: net0 = 2, fee 3 (each part
    // at least 1), net 2 - 2 = 0, out 0, venue fee 3 - 3 + 3 = 3. Listed cheap first, so the first set is not the answer.
    const r = read({ tokenReserve: tokenUnits(10n ** 9n), fees: { near: [fp(0, 0, 1), P30], all: [fp(0, 0, 1), P30] } });
    assert.deepEqual({ ...quoted(fillQuote(plan({ inAmount: 3n, feeBps: 0 as Bps }), r, NO_OVERLAY, AT_FLOORS)) }, { out: 0n, venueFee: 3n });
  });

  it('PumpSwap: a trade that moves exactly 1% of the read\'s effective quote, our overlay counted, prices on near; one lamport more on all', () => {
    // near [20/5/5], all [20/5/5, 20/5/95]; our overlay put in 0.3 SOL and took out 0.2 SOL: 0.5 SOL already counted
    const r = read({ fees: { near: [P30], all: [P30, P120] } });
    const ov: Overlay = { quoteAdded: 300_000_000n, quoteRemoved: 200_000_000n, tokensRemoved: 0n, tokensAdded: 0n };
    const q = 100n * SOL + 100_000_000n; // the pool after our overlay (it prices on this)
    const at = (budget: bigint, f: FeeParts): bigint => (refSwapBuyExactQuoteIn(q, 10n ** 15n, budget, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)).out * 9_950n) / 10_000n;
    const p = (budget: bigint): OrderPlan => plan({ inAmount: budget, feeBps: 30 as Bps });
    // 0.5 + 0.5 SOL = 1% of the read's 100 SOL: near
    assert.equal(quoted(fillQuote(p(500_000_000n), r, ov, AT_FLOORS)).out, at(500_000_000n, P30));
    // one lamport over: all (the worst of all is 20/5/95). Measured on the read's Q, not the moved 100.1 SOL
    assert.equal(quoted(fillQuote(p(500_000_001n), r, ov, AT_FLOORS)).out, at(500_000_001n, P120));
    assert.notEqual(at(500_000_001n, P120), at(500_000_001n, P30), 'the case discriminates');
    // without the overlay the same lamport is far below 1%: near
    assert.equal(quoted(fillQuote(p(500_000_001n), r, NO_OVERLAY, AT_FLOORS)).out, (refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 500_000_001n, 20n, 5n, 5n).out * 9_950n) / 10_000n);
    // no overlay: exactly 1 SOL is near, one lamport more is all; the engine's quote agrees
    assert.equal(exactOut('buy', SOL, r, NO_OVERLAY), refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, SOL, 20n, 5n, 5n).out);
    assert.equal(exactOut('buy', SOL + 1n, r, NO_OVERLAY), refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, SOL + 1n, 20n, 5n, 95n).out);
    // and the shadow uses the same candidates as the 1x fill
    for (const budget of [500_000_000n, 500_000_001n]) {
      assert.deepEqual(fillQuote(p(budget), r, ov, SHADOW), oracle(p(budget), r, ov, SHADOW));
    }
  });

  it('PumpSwap: a sell\'s trade quote is its gross on the 1x reserves after our overlay, not on the read alone', () => {
    // our overlay: 0.3 SOL in, 3 x 10^12 tokens out. The first sell that passes 1% (0.3 SOL + its gross > 1 SOL)
    const r = read({ fees: { near: [P30], all: [P30, P120] } });
    const ov: Overlay = { quoteAdded: 300_000_000n, quoteRemoved: 0n, tokensRemoved: 3n * 10n ** 12n, tokensAdded: 0n };
    const q = 100n * SOL + 300_000_000n;
    const base = 10n ** 15n - 3n * 10n ** 12n;
    const grossAfter = (b: bigint): bigint => refSwapSell(q, base, b, 0n, 0n, 0n).gross;
    const b = 1n + mostWithin((x) => 300_000_000n + grossAfter(x), SOL, 10n ** 15n);
    assert.equal(b, 7_007_028_122_531n); // its gross after the overlay is 700,000,001: 1% passed by one lamport
    assert.deepEqual([grossAfter(b - 1n), grossAfter(b)], [700_000_000n, 700_000_001n]);
    assert.ok(300_000_000n + refSwapSell(100n * SOL, 10n ** 15n, b, 0n, 0n, 0n).gross <= SOL, 'on the read alone it would be near: the case discriminates');
    const net = (x: bigint, f: FeeParts): bigint => refSwapSell(q, base, x, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)).net;
    const sell = (x: bigint): OrderPlan => plan({ kind: 'sell', inAmount: x, feeBps: 30 as Bps });
    assert.equal(quoted(fillQuote(sell(b - 1n), r, ov, AT_FLOORS)).out, (net(b - 1n, P30) * 9_950n) / 10_000n);
    assert.equal(quoted(fillQuote(sell(b), r, ov, AT_FLOORS)).out, (net(b, P120) * 9_950n) / 10_000n);
    assert.equal(exactOut('sell', b - 1n, r, ov), net(b - 1n, P30));
    assert.equal(exactOut('sell', b, r, ov), net(b, P120));
    for (const x of [b - 1n, b]) {
      assert.deepEqual(fillQuote(sell(x), r, ov, SHADOW), oracle(sell(x), r, ov, SHADOW)); // the 1x gross picks the list
    }
  });

  it('a curve prices on near whatever the size (its reader makes near the whole table)', () => {
    // 10 SOL into a 40 SOL curve: far past 1%, and below the real-token cap, so the two sets differ
    const r = read({ ...CURVE_READ, fees: { near: [C125], all: [C125, fp(0, 195, 30)] } });
    const buy = plan({ venue: 'pump-curve', inAmount: 10n * SOL, feeBps: 125 as Bps });
    const ref = refCurveBuyExactQuoteIn(40n * SOL, CURVE.virtualToken, CURVE.realToken, 10n * SOL, 95n, 30n);
    assert.ok(ref.out < CURVE.realToken && refCurveBuyExactQuoteIn(40n * SOL, CURVE.virtualToken, CURVE.realToken, 10n * SOL, 195n, 30n).out < ref.out);
    assert.equal(quoted(fillQuote(buy, r, NO_OVERLAY, AT_FLOORS)).out, (ref.out * 9_950n) / 10_000n);
  });
});

describe('the plan\'s fee (s.16.1 step 5): above the highest candidate total a haircut on the output, at or below it none', () => {
  const TWO = read({ fees: { near: [P30, P120], all: [P30, P120] } });
  const buy120 = refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 50_000_000n, 20n, 5n, 95n);
  const sell120 = refSwapSell(100n * SOL, 10n ** 15n, 10n ** 12n, 20n, 5n, 95n);
  const minus = (x: bigint, bpsOff: bigint): bigint => (x * (10_000n - bpsOff)) / 10_000n;

  it('at the highest total (120), between the totals (100) or below all (0): no haircut, the worst set as it is', () => {
    for (const fee of [120, 100, 31, 0]) {
      assert.deepEqual({ ...quoted(fillQuote(plan({ feeBps: fee as Bps }), TWO, NO_OVERLAY, AT_FLOORS)) }, { out: minus(buy120.out, 50n), venueFee: 50_000_000n - buy120.spent + buy120.fee }, `plan ${fee}`);
      assert.deepEqual({ ...quoted(fillQuote(plan({ kind: 'sell', inAmount: 10n ** 12n, feeBps: fee as Bps }), TWO, NO_OVERLAY, AT_FLOORS)) }, { out: minus(sell120.net, 50n), venueFee: sell120.fee }, `plan ${fee}`);
    }
  });

  it('one bps above (121): the output loses floor(x 9,999 / D) before competition; a sell\'s venue fee grows by it, a buy\'s does not', () => {
    assert.deepEqual({ ...quoted(fillQuote(plan({ feeBps: 121 as Bps }), TWO, NO_OVERLAY, AT_FLOORS)) }, { out: minus(minus(buy120.out, 1n), 50n), venueFee: 50_000_000n - buy120.spent + buy120.fee });
    const kept = minus(sell120.net, 1n);
    assert.deepEqual({ ...quoted(fillQuote(plan({ kind: 'sell', inAmount: 10n ** 12n, feeBps: 121 as Bps }), TWO, NO_OVERLAY, AT_FLOORS)) }, { out: minus(kept, 50n), venueFee: sell120.gross - kept });
    // 40 bps on a one-set read of 30: the haircut is 10 bps, not a price at 40
    assert.equal(quoted(fillQuote(plan({ feeBps: 40 as Bps }), READ, NO_OVERLAY, AT_FLOORS)).out, minus(minus(498_256_077_123n, 10n), 50n));
    assert.equal(quoted(fillQuote(plan({ feeBps: 40 as Bps }), READ, NO_OVERLAY, AT_FLOORS)).venueFee, 149_553n);
  });

  it('a large trade on all: the excess is over all\'s highest total, not near\'s', () => {
    // near [30], all [30, 120]; a 2 SOL buy is 2% of 100 SOL: all. A plan at 100 is below all's 120: no haircut
    const r = read({ fees: { near: [P30], all: [P30, P120] } });
    const ref = refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 2n * SOL, 20n, 5n, 95n);
    assert.equal(quoted(fillQuote(plan({ inAmount: 2n * SOL, feeBps: 100 as Bps }), r, NO_OVERLAY, AT_FLOORS)).out, minus(ref.out, 50n));
  });
});

describe('the payout cap (s.16.1 step 4): a sell whose gross passes the quote reserve after the overlay is no fill', () => {
  it('PumpSwap: a vault that can pay 1 SOL (Q 100 SOL): a gross of 1 SOL fills, one lamport more is bad-reserves; the shadow\'s cap is halved', () => {
    const capped = read({ quoteReserve: lamports(SOL) });
    const gross = (b: bigint): bigint => refSwapSell(100n * SOL, 10n ** 15n, b, 0n, 0n, 0n).gross;
    const most = mostWithin(gross, SOL, 10n ** 15n);
    assert.ok(gross(most) <= SOL && gross(most + 1n) > SOL);
    const sell = (b: bigint): OrderPlan => plan({ kind: 'sell', inAmount: b, feeBps: 30 as Bps });
    assert.equal(quoted(fillQuote(sell(most), capped, NO_OVERLAY, AT_FLOORS)).out, (refSwapSell(100n * SOL, 10n ** 15n, most, 20n, 5n, 5n).net * 9_950n) / 10_000n);
    // the cap is on the gross: one token more has a net below 1 SOL, and still no fill
    assert.ok(refSwapSell(100n * SOL, 10n ** 15n, most + 1n, 20n, 5n, 5n).net <= SOL, 'the case discriminates: its net is within the cap');
    assert.equal(fillQuote(sell(most + 1n), capped, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(exactOut('sell', most + 1n, capped, NO_OVERLAY), 'bad-reserves');
    assert.equal(typeof exactOut('sell', most, capped, NO_OVERLAY), 'bigint');
    // the shadow: half the pool can pay half (0.5 SOL), and its gross is near 1 SOL: no fill, though 1x fills
    assert.ok(refSwapSell(50n * SOL, 5n * 10n ** 14n, most, 0n, 0n, 0n).gross > SOL / 2n);
    assert.equal(fillQuote(sell(most), capped, NO_OVERLAY, SHADOW), 'bad-reserves');
    // our own sells took 0.1 SOL out already: the cap is 0.9 SOL on the moved pool
    const ov: Overlay = { ...NO_OVERLAY, quoteRemoved: 100_000_000n };
    const movedGross = (b: bigint): bigint => refSwapSell(100n * SOL - 100_000_000n, 10n ** 15n, b, 0n, 0n, 0n).gross;
    const movedMost = mostWithin(movedGross, 900_000_000n, 10n ** 15n);
    assert.equal(typeof fillQuote(sell(movedMost), capped, ov, AT_FLOORS), 'object');
    assert.equal(fillQuote(sell(movedMost + 1n), capped, ov, AT_FLOORS), 'bad-reserves');
  });

  it('the curve: its real SOL (10 SOL) caps a sell; a gross of exactly 10 SOL fills, one lamport more is bad-reserves; the shadow\'s cap is 5 SOL', () => {
    const gross = (b: bigint): bigint => refCurveSell(40n * SOL, CURVE.virtualToken, b, 0n, 0n).gross;
    const most = mostWithin(gross, 10n * SOL, 10n * CURVE.virtualToken);
    assert.deepEqual([most, gross(most), gross(most + 1n)], [268_250_000_035_766n, 10n * SOL, 10n * SOL + 1n]);
    const sell = (b: bigint): OrderPlan => plan({ venue: 'pump-curve', kind: 'sell', inAmount: b, feeBps: 125 as Bps });
    assert.equal(quoted(fillQuote(sell(most), CURVE_READ, NO_OVERLAY, AT_FLOORS)).out, (refCurveSell(40n * SOL, CURVE.virtualToken, most, 95n, 30n).net * 9_950n) / 10_000n);
    assert.ok(refCurveSell(40n * SOL, CURVE.virtualToken, most + 1n, 95n, 30n).net <= 10n * SOL);
    assert.equal(fillQuote(sell(most + 1n), CURVE_READ, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(refCurveSell(20n * SOL, CURVE.virtualToken / 2n, most, 0n, 0n).gross, 8n * SOL); // above the shadow's 5 SOL
    assert.equal(fillQuote(sell(most), CURVE_READ, NO_OVERLAY, SHADOW), 'bad-reserves');
    // a buy is never capped by it
    assert.equal(typeof fillQuote(plan({ venue: 'pump-curve', inAmount: 50n * SOL, feeBps: 125 as Bps }), read({ ...CURVE_READ, quoteReserve: lamports(0n) }), NO_OVERLAY, AT_FLOORS), 'object');
  });
});

describe('the 2x shadow held to the 1x fill on the same read (s.16.1 step 8)', () => {
  it('a dust sell whose halved pool pays a gross of 0 still carries the 1x fee (unheld, the shadow would charge 0)', () => {
    // 1x: a pool of 2 lamports and 2 tokens, 2 tokens sold: gross floor(2 x 2 / 4) = 1, fee min(1, 3 ceilings) = 1, net 0.
    // 2x: 1 and 1: gross floor(1 x 2 / 3) = 0, fee 0. Held: out 0, fee 1.
    const pool = read({ quoteReserve: lamports(2n), effectiveQuote: lamports(2n), tokenReserve: tokenUnits(2n) });
    const sell = plan({ kind: 'sell', inAmount: 2n, feeBps: 30 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(sell, pool, NO_OVERLAY, AT_FLOORS)) }, { out: 0n, venueFee: 1n });
    assert.deepEqual({ ...quoted(fillQuote(sell, pool, NO_OVERLAY, SHADOW)) }, { out: 0n, venueFee: 1n });
    const curve = read({ ...CURVE_READ, quoteReserve: lamports(2n), curve: { virtualQuote: lamports(2n), virtualToken: tokenUnits(2n), realToken: tokenUnits(2n), complete: false } });
    const dustOnCurve = plan({ venue: 'pump-curve', kind: 'sell', inAmount: 2n, feeBps: 125 as Bps });
    assert.deepEqual({ ...quoted(fillQuote(dustOnCurve, curve, NO_OVERLAY, AT_FLOORS)) }, { out: 0n, venueFee: 1n });
    assert.deepEqual({ ...quoted(fillQuote(dustOnCurve, curve, NO_OVERLAY, SHADOW)) }, { out: 0n, venueFee: 1n });
  });

  it('a 1x no-fill is a shadow no-fill, even where the halved pool alone would pay', () => {
    const capped = read({ quoteReserve: lamports(1n) });
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.equal(fillQuote(sell, capped, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(sell, capped, NO_OVERLAY, SHADOW), 'bad-reserves');
    // Q 4, 2 tokens, 2 lamports payable, 6 tokens sold: 1x gross floor(4 x 6 / 8) = 3 passes 2: no fill. Halved (2, 1,
    // payable 1) the gross is floor(2 x 6 / 7) = 1, within 1: the shadow alone would fill, and must not
    const tiny = read({ quoteReserve: lamports(2n), effectiveQuote: lamports(4n), tokenReserve: tokenUnits(2n) });
    const six = plan({ kind: 'sell', inAmount: 6n, feeBps: 30 as Bps });
    assert.equal(fillQuote(six, tiny, NO_OVERLAY, AT_FLOORS), 'bad-reserves');
    assert.equal(fillQuote(six, tiny, NO_OVERLAY, SHADOW), 'bad-reserves');
  });
});

describe('exactOut: the engine\'s own quote on the same rules as the fill (step 8d; s.16.1)', () => {
  it('the worst candidate by the exact rule on the read moved by the overlay: no haircut, no competition, never halved', () => {
    assert.equal(exactOut('buy', 50_000_000n, READ, NO_OVERLAY), 498_256_077_123n);
    assert.equal(exactOut('sell', 10n ** 12n, READ, NO_OVERLAY), 99_600_396n);
    const ov: Overlay = { quoteAdded: 49_850_447n, quoteRemoved: 0n, tokensRemoved: 495_764_796_737n, tokensAdded: 0n };
    assert.equal(exactOut('sell', 495_764_796_737n, READ, ov), refSwapSell(100n * SOL + 49_850_447n, 10n ** 15n - 495_764_796_737n, 495_764_796_737n, 20n, 5n, 5n).net);
    assert.equal(exactOut('buy', 50_000_000n, CURVE_READ, NO_OVERLAY), 992_293_423_728n);
    assert.equal(exactOut('sell', 10n ** 12n, CURVE_READ, NO_OVERLAY), 49_022_648n);
  });

  it('the 1x fill is that quote less the competition when the plan\'s fee is the quote fee: one version of our impact', () => {
    const ov: Overlay = { quoteAdded: 7n * SOL, quoteRemoved: 0n, tokensRemoved: 9n * 10n ** 13n, tokensAdded: 0n };
    for (const [r, f] of [[READ, 30], [read({ fees: { near: [P30, P120], all: [P30, P120] } }), 120], [CURVE_READ, 125]] as const) {
      const venue = r.venue;
      for (const [kind, amount] of [['sell', 10n ** 12n], ['buy', 50_000_000n]] as const) {
        const fill = quoted(fillQuote(plan({ venue, kind, inAmount: amount, feeBps: f as Bps }), r, ov, AT_FLOORS));
        const q = exactOut(kind, amount, r, ov);
        assert.equal(typeof q, 'bigint');
        assert.equal(fill.out, ((q as bigint) * 9_950n) / 10_000n, `${venue} ${kind}`);
        assert.equal(quoteFeeBps(r), f);
      }
    }
  });

  it('no quote on an empty side, a complete curve or a curve on a pool; malformed inputs throw', () => {
    assert.equal(exactOut('buy', 1n, READ, { ...NO_OVERLAY, quoteRemoved: 100n * SOL }), 'bad-reserves');
    assert.equal(exactOut('buy', 1n, read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), NO_OVERLAY), 'curve-complete');
    assert.equal(exactOut('buy', 1n, read({ curve: CURVE }), NO_OVERLAY), 'bad-reserves');
    modelError(() => exactOut('close' as 'buy', 1n, READ, NO_OVERLAY), 'not-a-swap');
    modelError(() => exactOut('buy', -1n, READ, NO_OVERLAY), 'bad-plan');
    modelError(() => exactOut('buy', 2n ** 64n, READ, NO_OVERLAY), 'bad-plan');
    modelError(() => exactOut('buy', 1n, READ, null as unknown as Overlay), 'bad-overlay');
    modelError(() => exactOut('buy', 1n, null as unknown as PoolRead, NO_OVERLAY), 'wrong-read');
    modelError(() => exactOut('buy', 1n, read({ venue: 'orca' as PoolRead['venue'] }), NO_OVERLAY), 'wrong-read');
  });
});

describe('quoteFeeBps: the fee a plan is quoted at, the highest total among the read\'s near sets (s.16.1 reason 4)', () => {
  it('the highest of near: not the lowest, not the first, not the last, not of all', () => {
    const r = read({ fees: { near: [fp(20, 5, 30), fp(2, 93, 30), P30], all: [fp(20, 5, 30), fp(2, 93, 30), P30, fp(25, 100, 100)] } });
    assert.equal(quoteFeeBps(r), 125);
    assert.equal(quoteFeeBps(READ), 30);
    assert.equal(quoteFeeBps(CURVE_READ), 125);
    // a curve read in its creation slot: the block 0 twin (protocol + 100) is a candidate
    assert.equal(quoteFeeBps(read({ ...CURVE_READ, fees: { near: [C125, fp(0, 195, 30)], all: [C125, fp(0, 195, 30)] } })), 225);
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
    assert.deepEqual({ ...ov }, { quoteAdded: 49_850_000n, quoteRemoved: 19_647_630n, tokensRemoved: 1_000n, tokensAdded: 400n }); // 3k-1: 19,587,630 + 60,000
    assert.ok(Object.isFrozen(ov));
    assert.deepEqual({ ...overlayOf([], POOL) }, { ...NO_OVERLAY });
  });

  it('only the fills of the pool asked for count: a buy on pool A never moves a quote on pool B (review AH, risk 1)', () => {
    const other = base58Of(new Uint8Array(32).fill(5));
    const onA = { pool: other, kind: 'buy', status: 'landed', inAmount: 50_000_000n, outAmount: 1_000n, venueFee: lamports(150_000n) } as const;
    const onB = { pool: POOL, kind: 'sell', status: 'landed', inAmount: 400n, outAmount: 19_000_000n, venueFee: lamports(60_000n) } as const;
    // a mixed set is filtered, not refused: after a migration the old pool's fills must not block an exit
    assert.deepEqual({ ...overlayOf([onA, onB], POOL) }, { quoteAdded: 0n, quoteRemoved: 19_647_630n, tokensRemoved: 0n, tokensAdded: 400n });
    assert.deepEqual({ ...overlayOf([onA], POOL) }, { ...NO_OVERLAY });
    assert.deepEqual({ ...overlayOf([onA, onB], other) }, { quoteAdded: 49_850_000n, quoteRemoved: 0n, tokensRemoved: 1_000n, tokensAdded: 0n });
    // the quote and the fill on pool B are those of pool B alone
    const sell = plan({ kind: 'sell', inAmount: 10n ** 12n });
    assert.equal(exactOut('sell', 10n ** 12n, READ, overlayOf([onA], POOL)), exactOut('sell', 10n ** 12n, READ, NO_OVERLAY));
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

describe('a landed sale leaves the pool without its competition share too, at its largest (C85, C113; s.24.17)', () => {
  type Fill = Parameters<typeof overlayOf>[0][number];
  const sale = (outAmount: bigint, fee: bigint, o: Partial<Fill> = {}): Fill => ({ pool: POOL, kind: 'sell', status: 'landed', inAmount: 400n, outAmount, venueFee: lamports(fee), ...o });
  const removed = (...fills: Fill[]): bigint => overlayOf(fills, POOL).quoteRemoved;
  const other = base58Of(new Uint8Array(32).fill(5));

  it('one sale by hand: 19,000,000 out and 60,000 of fee take 19,647,630 (P: the old rule; floor for ceil; out for out + 1; 50 for 300; the fee scaled too; the fee twice)', () => {
    // 19,000,001 x 10,000 / 9,700 = 19,587,629.89...: 19,587,630, and the fee as it is. The bugs give, in that order,
    // 19,060,000; 19,647,629; 19,647,629; 19,155,479; 19,649,486 and 19,707,630
    const ov = overlayOf([sale(19_000_000n, 60_000n)], POOL);
    assert.deepEqual({ ...ov }, { quoteAdded: 0n, quoteRemoved: 19_647_630n, tokensRemoved: 0n, tokensAdded: 400n });
    assert.ok(Object.isFrozen(ov));
  });

  it('the edges by hand: an output of 0 takes 2 and the fee; a division without a rest is not rounded up; the largest output is not capped (R505; P: out for out + 1; floor + 1 for ceil)', () => {
    const cases: readonly (readonly [bigint, bigint])[] = [
      [0n, 2n], // 1.03: a formula that gave 1 lamport pays 0 after any share
      [1n, 3n], // 2.06
      [32n, 35n], // 34.02: 34 before a share of 300 bps pays 32, and 32 x 10,000 / 9,700 rounds up to 33 only
      [96n, 100n], // 97 x 10,000 / 9,700 = 100 exactly
      [97n, 102n], // 101.03
      [9_698n, 9_999n], // 9,998.97
      [9_699n, 10_000n], // 10,000 exactly
      [2n ** 64n - 1n, 19_017_261_931_659_331_563n], // 2^64 x 10,000 / 9,700 = ...562.9
    ];
    for (const [out, full] of cases) {
      assert.equal(removed(sale(out, 0n)), full, `out ${out}`);
      assert.equal(removed(sale(out, 7n)), full + 7n, `out ${out} and a fee of 7`);
    }
    // a sale's fee may pass its tokens: another unit
    assert.equal(removed(sale(0n, 1_000n, { inAmount: 1n })), 1_002n);
  });

  it('several sales: each scaled alone, then summed, in the pool asked for only (P: the sum scaled; the other pool counted)', () => {
    // 1 out: 3 each (2.06 rounded up), 9 in all; the sum of 3 scaled would be 4.12, so 5
    assert.equal(removed(sale(1n, 10n), sale(1n, 20n), sale(1n, 30n)), 69n);
    const fills = [
      sale(19_000_000n, 60_000n),
      sale(1n, 10n, { pool: other, inAmount: 7n }),
      sale(9_699n, 5n, { inAmount: 30n }),
      sale(0n, 3n, { pool: other, inAmount: 8n }),
      sale(97n, 0n, { inAmount: 1n }),
    ];
    // 19,647,630 + 10,005 + 102; and 3 + 10 + 2 + 3
    assert.deepEqual({ ...overlayOf(fills, POOL) }, { quoteAdded: 0n, quoteRemoved: 19_657_737n, tokensRemoved: 0n, tokensAdded: 431n });
    assert.deepEqual({ ...overlayOf(fills, other) }, { quoteAdded: 0n, quoteRemoved: 18n, tokensRemoved: 0n, tokensAdded: 15n });
  });

  it('a buy, a failed or expired sale and a close are as before, whatever amounts they carry (P: a buy scaled; the status or the kind not asked)', () => {
    const buy: Fill = { pool: POOL, kind: 'buy', status: 'landed', inAmount: 50_000_000n, outAmount: 19_000_000n, venueFee: lamports(150_000n) };
    assert.deepEqual({ ...overlayOf([buy], POOL) }, { quoteAdded: 49_850_000n, quoteRemoved: 0n, tokensRemoved: 19_000_000n, tokensAdded: 0n });
    for (const o of [{ status: 'failed' }, { status: 'expired' }, { kind: 'close-account' }] as const) {
      assert.deepEqual({ ...overlayOf([sale(19_000_000n, 60_000n, o)], POOL) }, { ...NO_OVERLAY }, show(o));
      assert.deepEqual({ ...overlayOf([sale(0n, 0n, o)], POOL) }, { ...NO_OVERLAY }, show(o));
    }
    // beside a sale that counts, they add nothing to it
    const mixed = overlayOf([buy, sale(5n, 5n, { status: 'failed' }), sale(19_000_000n, 60_000n)], POOL);
    assert.deepEqual({ ...mixed }, { quoteAdded: 49_850_000n, quoteRemoved: 19_647_630n, tokensRemoved: 19_000_000n, tokensAdded: 400n });
  });

  it('refuses what it refused, in the same order, on every fill (R506; P: the output checked after the fee; the checks only on the fills that count)', () => {
    const says = (bad: unknown, what: RegExp): void => {
      assert.throws(() => overlayOf([bad as Fill], POOL), (e) => e instanceof PaperModelError && e.code === 'bad-overlay' && what.test(e.message), show(bad));
    };
    const s = sale(19_000_000n, 60_000n);
    for (const o of [{}, { status: 'failed' }, { kind: 'close-account' }, { pool: other }] as const) {
      says({ ...s, ...o, outAmount: -1n }, /outAmount/);
      says({ ...s, ...o, outAmount: 2n ** 64n }, /outAmount/);
      says({ ...s, ...o, outAmount: 19_000_000 }, /outAmount/);
      says({ ...s, ...o, venueFee: -1n }, /venueFee/);
    }
    says({ ...s, pool: 'PoolA', inAmount: -1n }, /names its pool/);
    says({ ...s, inAmount: -1n, outAmount: -1n }, /inAmount/);
    says({ ...s, outAmount: -1n, venueFee: -1n }, /outAmount/);
    says({ ...s, venueFee: -1n, kind: 'swap' }, /venueFee/);
    says({ ...s, kind: 'swap', status: 'stuck' }, /a buy, a sell or a close/);
    says({ ...s, kind: 'buy', status: 'stuck', inAmount: 1n, venueFee: 2n }, /landed, failed or expired/);
  });

  it('the share is the config\'s upper bound, read from config/caps.ts (R507; P: 300 typed again; the lower bound)', () => {
    assert.equal(TUNABLE_BOUNDS.paper.competitionBpsPerLeg[1], 300);
    const text = readFileSync(new URL('../../../src/execution/paper-model.ts', import.meta.url), 'utf8');
    assert.match(text, /import \{[^}]*\bTUNABLE_BOUNDS\b[^}]*\} from '\.\.\/config\/caps\.ts'/);
    assert.match(text, /TUNABLE_BOUNDS\.paper\b/);
  });

  it('the next sale is priced on the pool without the whole amount, at 1x and in the shadow, which halves after the same overlay (P: the old rule; the haircut twice)', () => {
    // 5 x 10^13 tokens into 100 SOL and 10^15 tokens: gross 4,761,904,761; fees 9,523,810 + 2,380,953 + 2,380,953; net
    // 4,747,619,045; after 50 bps 4,723,880,949 (the plan's fee is the read's: no haircut)
    const sell = plan({ kind: 'sell', inAmount: 5n * 10n ** 13n, feeBps: 30 as Bps });
    const first = quoted(fillQuote(sell, READ, NO_OVERLAY, AT_FLOORS));
    assert.deepEqual({ ...first }, { out: 4_723_880_949n, venueFee: 14_285_716n });
    const ov = overlayOf([sale(first.out, first.venueFee, { inAmount: 5n * 10n ** 13n })], POOL);
    // 4,723,880,950 x 10,000 / 9,700 = 4,869,980,360.8...
    const byHand: Overlay = { quoteAdded: 0n, quoteRemoved: 4_869_980_361n + 14_285_716n, tokensRemoved: 0n, tokensAdded: 5n * 10n ** 13n };
    assert.deepEqual({ ...ov }, byHand);
    const s = refSwapSell(100n * SOL - byHand.quoteRemoved, 105n * 10n ** 13n, 5n * 10n ** 13n, 20n, 5n, 5n);
    assert.deepEqual({ ...quoted(fillQuote(sell, READ, ov, AT_FLOORS)) }, { out: (s.net * 9_950n) / 10_000n, venueFee: s.fee });
    assert.deepEqual(fillQuote(sell, READ, ov, SHADOW), oracle(sell, READ, byHand, SHADOW));
    // a plan fee 1,000 bps above the read's: the haircut is in the stored fee once, so output and fee before the share add up to the gross
    const dear = quoted(fillQuote({ ...sell, feeBps: 1_030 as Bps }, READ, NO_OVERLAY, AT_FLOORS));
    // kept 4,747,619,045 x 0.9 = 4,272,857,140.5; the fee 14,285,716 + 474,761,905; out 4,272,857,140 x 0.995 = 4,251,492,854.3
    assert.deepEqual({ ...dear }, { out: 4_251_492_854n, venueFee: 489_047_621n });
    // 4,251,492,855 x 10,000 / 9,700 = 4,382,982,324.7...
    assert.equal(removed(sale(dear.out, dear.venueFee)), 4_382_982_325n + 489_047_621n);
  });

  it('in two parts never more than at once; the old rule gave 1,070,386 lamports more on this pool (P: the old rule)', () => {
    const half = 5n * 10n ** 13n;
    const whole = quoted(fillQuote(plan({ kind: 'sell', inAmount: 2n * half, feeBps: 30 as Bps }), READ, NO_OVERLAY, AT_FLOORS));
    assert.equal(whole.out, 9_018_318_179n);
    const sell = plan({ kind: 'sell', inAmount: half, feeBps: 30 as Bps });
    const one = quoted(fillQuote(sell, READ, NO_OVERLAY, AT_FLOORS));
    const two = quoted(fillQuote(sell, READ, overlayOf([sale(one.out, one.venueFee, { inAmount: half })], POOL), AT_FLOORS));
    // the old rule by the reference: only the output and the fee left the pool
    const old = (refSwapSell(100n * SOL - one.out - one.venueFee, 10n ** 15n + half, half, 20n, 5n, 5n).net * 9_950n) / 10_000n;
    assert.equal(one.out + old - whole.out, 1_070_386n, 'the case tells the two rules apart');
    assert.equal(one.out + two.out, 9_012_800_710n);
    assert.ok(one.out + two.out <= whole.out);
  });
});

describe('checkedRead: one checker right after every pool read (review AH, security F1 and risk 3; s.16.1 step 9)', () => {
  const want = Object.freeze({ venue: 'pumpswap' as const, pool: POOL, mint: MINT });
  const curveWant = Object.freeze({ ...want, venue: 'pump-curve' as const });
  const sets = (n: number): FeeParts[] => Array.from({ length: n }, (_v, i) => fp(20, 5, i % 4_975));

  it('a well-formed read of the wanted pool, mint and venue comes back as a frozen copy of the values read once', () => {
    const r = checkedRead(READ, want);
    assert.deepEqual(r, READ);
    assert.notEqual(r, READ);
    assert.ok(typeof r === 'object' && Object.isFrozen(r) && Object.isFrozen(r.fees) && Object.isFrozen(r.fees.near) && Object.isFrozen(r.fees.all));
    assert.ok(r.fees.near[0] !== undefined && Object.isFrozen(r.fees.near[0]) && r.fees.near !== READ.fees.near);
    const c = checkedRead(CURVE_READ, curveWant);
    assert.ok(typeof c === 'object' && c.curve !== null && Object.isFrozen(c.curve));
    assert.deepEqual(c, CURVE_READ);
    // a complete curve is a true read (the fill says curve-complete); the bounds themselves pass
    assert.equal(typeof checkedRead(read({ ...CURVE_READ, curve: { ...CURVE, complete: true } }), curveWant), 'object');
    const edge = read({
      contextSlot: slot((1n << 63n) - 1n),
      feeConfigSlot: slot(0n),
      quoteReserve: lamports(0n),
      effectiveQuote: lamports((1n << 64n) - 1n),
      tokenReserve: tokenUnits((1n << 64n) - 1n),
      fees: { near: [fp(4_999, 0, 0)], all: sets(127).concat([fp(4_999, 0, 0)]) }, // a total of 4,999; 128 sets
    });
    assert.deepEqual(checkedRead(edge, want), edge);
    // the payable quote reserve may equal the effective quote; a curve's sets may be the block 0 twins
    assert.equal(typeof checkedRead(read({ quoteReserve: lamports(100n * SOL) }), want), 'object');
    assert.equal(typeof checkedRead(read({ ...CURVE_READ, fees: { near: [C125, fp(0, 195, 30)], all: [C125, fp(0, 195, 30)] } }), curveWant), 'object');
  });

  it('another venue, pool or mint, or a venue nobody knows: wrong-read', () => {
    // every venue risk/plan.ts knows is one the checker knows (its own copy of the list, pinned here); Raydium CPMM is
    // known but never priced until C70 (review R2): bad-read, not wrong-read
    for (const venue of VENUES) {
      const r = venue === 'pump-curve' ? CURVE_READ : read({ venue });
      const got = checkedRead(r, { ...want, venue });
      assert.ok(venue === 'raydium-cpmm' ? got === 'bad-read' : typeof got === 'object', venue);
    }
    for (const r of [read({ pool: MINT }), read({ mint: POOL }), read({ venue: 'raydium-cpmm' }), read({ venue: 'orca' as PoolRead['venue'] })]) {
      assert.equal(checkedRead(r, want), 'wrong-read');
    }
    assert.equal(checkedRead(CURVE_READ, want), 'wrong-read');
    // a venue nobody knows is wrong even when the target names it (a malformed verdict cannot pass it on)
    assert.equal(checkedRead(read({ venue: 'orca' as PoolRead['venue'] }), { ...want, venue: 'orca' as PoolRead['venue'] }), 'wrong-read');
  });

  it('the candidate lists: empty, over 128 sets, a total of 5,000, a part that is not whole bps, near not inside all, not a list: bad-read', () => {
    type Fees = PoolRead['fees'];
    const f = (v: unknown): Fees => v as Fees;
    const bad: readonly [string, unknown][] = [
      ['near empty', read({ fees: { near: [], all: [P30] } })],
      ['all empty', read({ fees: { near: [P30], all: [] } })],
      ['129 sets in all', read({ fees: { near: [P30], all: [P30, ...sets(128)] } })],
      ['129 sets in near', read({ fees: { near: sets(129), all: sets(129) } })],
      ['a total of 5,000', read({ fees: { near: [fp(20, 4_975, 5)], all: [fp(20, 4_975, 5)] } })],
      ['a total of 5,000 in all only', read({ fees: { near: [P30], all: [P30, fp(0, 5_000, 0)] } })],
      ['a part of 10,001', read({ fees: f({ near: [P30], all: [P30, { lpBps: 10_001, protocolBps: 0, creatorBps: 0 }] }) })],
      ['a part of -1', read({ fees: f({ near: [{ lpBps: -1, protocolBps: 5, creatorBps: 5 }], all: [{ lpBps: -1, protocolBps: 5, creatorBps: 5 }] }) })],
      ['a part of 1.5', read({ fees: f({ near: [{ lpBps: 1.5, protocolBps: 5, creatorBps: 5 }], all: [P30] }) })],
      ['a part as text', read({ fees: f({ near: [{ lpBps: '20', protocolBps: 5, creatorBps: 5 }], all: [P30] }) })],
      ['a part missing', read({ fees: f({ near: [{ lpBps: 20, protocolBps: 5 }], all: [P30] }) })],
      ['a set that is null', read({ fees: f({ near: [P30], all: [P30, null] }) })],
      ['a set that is a list', read({ fees: f({ near: [P30], all: [P30, [20, 5, 5]] }) })],
      ['a near set missing from all', read({ fees: { near: [P30], all: [P120] } })],
      ['a near set with one part off', read({ fees: { near: [fp(20, 5, 6)], all: [P30] } })],
      ['near as a look-alike object', read({ fees: f({ near: { 0: P30, length: 1 }, all: [P30] }) })],
      ['all as text', read({ fees: f({ near: [P30], all: 'P30' }) })],
      ['near as a set', read({ fees: f({ near: new Set([P30]), all: [P30] }) })],
      ['fees null', read({ fees: f(null) })],
      ['fees missing', read({ fees: f(undefined) })],
      ['fees a list', read({ fees: f([P30]) })],
      ['the old one-total shape', { ...READ, fees: undefined, feeBps: { buy: 30, sell: 30 } }],
      ['lp on a curve', read({ ...CURVE_READ, fees: { near: [fp(1, 95, 30)], all: [fp(1, 95, 30)] } })],
      ['lp on a curve, in all only', read({ ...CURVE_READ, fees: { near: [C125], all: [C125, fp(1, 95, 30)] } })],
    ];
    for (const [name, r] of bad) {
      const w = typeof r === 'object' && r !== null && (r as PoolRead).venue === 'pump-curve' ? curveWant : want;
      assert.equal(checkedRead(r, w), 'bad-read', name);
    }
  });

  it('the reserves: a pool without a positive effective quote at or above its payable quote reserve, a curve with one: bad-read', () => {
    const noQ: Record<string, unknown> = { ...READ };
    delete noQ['effectiveQuote'];
    const bad: readonly [string, unknown][] = [
      ['a pool without effectiveQuote', noQ],
      ['a pool with effectiveQuote null', read({ effectiveQuote: null })],
      ['a pool with effectiveQuote 0', read({ effectiveQuote: lamports(0n) })],
      ['a pool with effectiveQuote 0 and nothing payable', read({ effectiveQuote: lamports(0n), quoteReserve: lamports(0n) })],
      ['effectiveQuote below the quote reserve', read({ quoteReserve: lamports(100n * SOL + 1n) })],
      ['effectiveQuote above a u64', read({ effectiveQuote: (1n << 64n) as Lamports })],
      ['effectiveQuote below 0', read({ effectiveQuote: -1n as Lamports })],
      ['effectiveQuote as a number', read({ effectiveQuote: 5 as unknown as Lamports })],
      ['a curve with an effectiveQuote', read({ ...CURVE_READ, effectiveQuote: lamports(40n * SOL) })],
      ['a curve with effectiveQuote 0', read({ ...CURVE_READ, effectiveQuote: lamports(0n) })],
      ['a curve without the field', { ...CURVE_READ, effectiveQuote: undefined }],
    ];
    for (const [name, r] of bad) {
      const w = typeof r === 'object' && r !== null && (r as PoolRead).venue === 'pump-curve' ? curveWant : want;
      assert.equal(checkedRead(r, w), 'bad-read', name);
    }
  });

  it('the hostile shapes: a slot as a number, bad reserves, a curve where none belongs: bad-read', () => {
    const bad: readonly unknown[] = [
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

  it('never throws: not an object, a throwing getter (on the fees, a list, a set, a part) or a proxy is bad-read; each field is read once', () => {
    for (const r of [null, undefined, 7, 'read', [], () => READ]) {
      assert.equal(checkedRead(r, want), 'bad-read');
    }
    const boom = (): never => {
      throw new Error('boom');
    };
    const throwing = { ...READ };
    Object.defineProperty(throwing, 'fees', { get: boom });
    assert.equal(checkedRead(throwing, want), 'bad-read');
    assert.equal(checkedRead(read({ fees: Object.defineProperty({ all: [P30] }, 'near', { get: boom, enumerable: true }) as unknown as PoolRead['fees'] }), want), 'bad-read');
    assert.equal(checkedRead(read({ fees: { near: [P30], all: [Object.defineProperty({ lpBps: 20, creatorBps: 5 }, 'protocolBps', { get: boom, enumerable: true }) as FeeParts] } }), want), 'bad-read');
    const trap = new Proxy([P30], { get: (t, k) => (k === '0' ? boom() : Reflect.get(t, k)) });
    assert.equal(checkedRead(read({ fees: { near: [P30], all: trap } }), want), 'bad-read');
    const longTrap = new Proxy([P30], { get: (t, k) => (k === 'length' ? boom() : Reflect.get(t, k)) });
    assert.equal(checkedRead(read({ fees: { near: longTrap, all: [P30] } }), want), 'bad-read');
    const qThrows = { ...READ };
    Object.defineProperty(qThrows, 'effectiveQuote', { get: boom });
    assert.equal(checkedRead(qThrows, want), 'bad-read');
    assert.equal(checkedRead(new Proxy({}, { get: boom }), want), 'bad-read');
    // a getter that changes its answer: the copy holds what was checked
    let n = 0;
    const changing = { ...READ };
    Object.defineProperty(changing, 'tokenReserve', { get: () => ((n += 1) === 1 ? 10n ** 15n : -1n), enumerable: true });
    const r = checkedRead(changing, want);
    assert.ok(typeof r === 'object');
    assert.equal(r.tokenReserve, 10n ** 15n);
    assert.equal(n, 1);
    // the effective quote too
    let e = 0;
    const changingQ = { ...READ };
    Object.defineProperty(changingQ, 'effectiveQuote', { get: () => ((e += 1) === 1 ? 100n * SOL : 0n), enumerable: true });
    const rq = checkedRead(changingQ, want);
    assert.ok(typeof rq === 'object');
    assert.deepEqual([rq.effectiveQuote, rq.effectiveQuote, e], [100n * SOL, 100n * SOL, 1]);
    // and a fee part: the copy's sets are those checked, whatever the getter says later
    let m = 0;
    const part = Object.defineProperty({ lpBps: 20, creatorBps: 5 }, 'protocolBps', { get: () => ((m += 1) === 1 ? 5 : 10_000), enumerable: true }) as FeeParts;
    const f = checkedRead(read({ fees: { near: [P30], all: [part] } }), want);
    assert.ok(typeof f === 'object' && f.fees.all[0] !== undefined);
    assert.deepEqual([f.fees.all[0].protocolBps, f.fees.all[0].protocolBps, m], [5, 5, 1]);
    // and the curve's fields (review AH re-check, security N1)
    let c = 0;
    const curve = Object.defineProperty({ ...CURVE }, 'complete', { get: () => ((c += 1) === 1 ? false : 1), enumerable: true });
    const cr = checkedRead(read({ ...CURVE_READ, curve }), curveWant);
    assert.ok(typeof cr === 'object' && cr.curve !== null);
    assert.deepEqual([cr.curve.complete, c], [false, 1]);
  });
});
