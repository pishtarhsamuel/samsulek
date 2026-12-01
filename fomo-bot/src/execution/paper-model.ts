// The paper model (docs/ENGINE_DESIGN.md s.2 and s.4; ARCHITECTURE.md s.5; TEST_PLAN s.9): how a paper attempt
// is priced, charged and rolled, made precise and pessimistic. Pure: no clock, no randomness, no I/O; node:crypto
// for createHmac only (the seeded landing roll). The executor (step 8e) waits, reads and calls these; it never
// prices anything itself.
// - A fill is the exact venue math (venues/math.ts, every rounding in the venue's favour) on the pool read after
//   the latency, moved by our own landed paper trades (the overlay: the chain never saw them), at the higher of the
//   plan's and the read's fee, minus the competition allowance (others landing first), rounded down.
// - Every sent attempt pays the base fee and the priority fee on the requested CU limit; a tip only when it lands.
// - The landing roll is HMAC-SHA256(seed, 'land:' + n): the same seed and reads give the same fill (golden replay).
// - The model never runs below its HARD_CAPS floors: each value is clamped up when the model is made and again in
//   every function that takes one, so a model made elsewhere cannot make paper better.
// - The 2x shadow (costMultiplier 2) waits twice as long, pays every fee twice, fails twice as often (cap 9,500),
//   doubles the competition and the venue fee, and trades on reserves halved after the overlay: never better.
// Anything malformed throws a PaperModelError (fail closed: no fill); an empty or inconsistent pool is
// 'bad-reserves' and a finished curve 'curve-complete', both no fill.
import { createHmac } from 'node:crypto';
import { HARD_CAPS } from '../config/caps.ts';
import { isOwnId } from '../core/ids.ts';
import { address, type Slot } from '../core/solana.ts';
import { isMillis, isTimestamp } from '../core/time.ts';
import { U64_MAX, ceilDiv, type Bps, type Lamports, type MicroLamportsPerCu, type TokenUnits } from '../core/units.ts';
import type { OrderPlan, Venue } from '../risk/plan.ts';
import { cpAmountOut, curveBuy, curveSell, curveState, type CurveState } from '../venues/math.ts';

/** The fixed numbers of s.4. */
export const PAPER_RULES = Object.freeze({
  /** Added to p when the bid is clamped (our CU price below the executor's p75, or p75 unknown). */
  clampExtraBps: 2_000,
  pFailCapBps: 9_500,
  /** A blockhash's window in slots: no attempt is sent after it. */
  windowSlots: 150,
  slotMs: 400,
  /** Paper plans carry one signature: ours. */
  signatures: 1,
  /** At most 3 attempts (C59); the same number as HARD_CAPS.exitAttemptsPerWindow (a test pins it). */
  maxAttempts: 3,
  /** The Solana base fee per signature (risk/reserve.ts's BASE_FEE_PER_SIGNATURE; a test pins it). */
  baseFeePerSignature: 5_000n,
  /** An hour: a longer configured extra latency is a broken config, not a pessimistic one. */
  maxExtraLatencyMs: 3_600_000,
});

export type CostMultiplier = 1 | 2;

/** The model in effect: each value at or above its floor. 2 = the 2x-cost shadow (step 8i). */
export interface PaperModel {
  readonly pFailBps: Bps;
  readonly extraLatencyMs: number;
  readonly competitionBps: Bps;
  readonly costMultiplier: CostMultiplier;
}

/** The config's tunables 'paper.*', as app/ reads them. */
export interface PaperModelValues {
  readonly pFailBps: number;
  readonly extraLatencyMs: number;
  readonly competitionBpsPerLeg: number;
}

export type ModelField = 'pFailBps' | 'extraLatencyMs' | 'competitionBps';

/** The pool as the executor read it (Phase 3's decoders; fakes until then). Untrusted: checked before use. */
export interface PoolRead {
  readonly venue: Venue;
  readonly pool: string;
  readonly mint: string;
  readonly contextSlot: Slot;
  readonly quoteReserve: Lamports;
  readonly tokenReserve: TokenUnits;
  readonly feeBps: { readonly buy: Bps; readonly sell: Bps };
  readonly feeConfigSlot: Slot;
  /** pump-curve only (null on a pool); a complete curve gives no fill. */
  readonly curve: CurveState | null;
}

/**
 * The engine's pool reads (Phase 3's decoders behind the chain client; fakes until then): a read at or after
 * minSlot, at the priority given (P0 exits, P1 entries, P3 the shadow, shed first), or null. It never throws on a
 * failed read: null is a failed read.
 */
export interface PoolReader {
  read(pool: string, venue: Venue, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolRead | null>;
}

/** The cached priority-fee p75 (30 s) for a writable account; null while unknown. */
export interface FeeSource {
  p75(writable: string): MicroLamportsPerCu | null;
}

/** Our own landed paper trades in this pool, from their fills (overlayOf): the chain never saw them. */
export interface Overlay {
  readonly quoteAdded: bigint;
  readonly quoteRemoved: bigint;
  readonly tokensRemoved: bigint;
  readonly tokensAdded: bigint;
}

export const NO_OVERLAY: Overlay = Object.freeze({ quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });

/** What overlayOf reads of a stored fill: its order's pool (the plan's), and the fill. */
export interface OverlayFill {
  readonly pool: string;
  readonly kind: 'buy' | 'sell' | 'close-account';
  readonly status: 'landed' | 'failed' | 'expired';
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
}

export type AttemptOutcome =
  | 'landed'
  | 'gate-closed'
  | 'window-passed'
  | 'read-failed'
  | 'read-early'
  | 'curve-complete'
  | 'below-min-out'
  | 'rolled-fail'
  | 'restart';

/** One attempt as the executor records it (step 8e); stored in `attempts` (step 8a). */
export interface PaperAttempt {
  readonly n: number;
  readonly at: number;
  readonly readSlot: Slot | null;
  readonly outcome: AttemptOutcome;
  readonly baseFee: Lamports;
  readonly priorityFee: Lamports;
  readonly quotedOut: bigint;
  readonly rollBps: number | null;
  readonly pFailBps: number;
}

/** A paper order's result (step 8e), settled by T3. */
export interface PaperFill {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: 'buy' | 'sell' | 'close-account';
  readonly status: 'landed' | 'failed' | 'expired';
  readonly attempts: readonly PaperAttempt[];
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  /** Every attempt's base and priority fees. */
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  readonly fillSlot: Slot | null;
  readonly latencyMs: number;
  readonly seed: string;
  readonly costMultiplier: CostMultiplier;
  readonly at: number;
}

export interface AttemptWindow {
  /** A read for this attempt must be at or after this slot, else 'read-early'. */
  readonly minReadSlot: bigint;
  /** Before attempt n >= 2: the feed's slot must be at or below this, else 'window-passed' (may lie below 0). */
  readonly lastFeedSlot: bigint;
  /** A read after this slot cannot land: a failed attempt with fees, the order 'expired'. */
  readonly endSlot: bigint;
}

export interface Quote {
  readonly out: bigint;
  /** In lamports: a buy's fee on its input; a sell's, the SOL the fee cost it (output at fee 0 less output). */
  readonly venueFee: Lamports;
}

/** Every code a PaperModelError carries (app/faults.ts names the fault by it). */
export const PAPER_MODEL_ERROR_CODES = Object.freeze([
  'bad-model',
  'bad-plan',
  'bad-time',
  'bad-slot',
  'bad-attempt',
  'bad-seed',
  'bad-overlay',
  'look-ahead',
  'wrong-read',
  'not-paper',
  'not-a-swap',
] as const);
export type PaperModelErrorCode = (typeof PAPER_MODEL_ERROR_CODES)[number];

export class PaperModelError extends Error {
  readonly code: PaperModelErrorCode;

  constructor(code: PaperModelErrorCode, message: string) {
    super(message);
    this.name = 'PaperModelError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- checks

const BPS_ONE = 10_000n;
const MICRO_PER_LAMPORT = 1_000_000n;
const I63_MAX = (1n << 63n) - 1n;
/** SetComputeUnitLimit takes a u32. */
const MAX_CU_LIMIT = 4_294_967_295;
/** A venue fee must stay below 100% (venues/math.ts); a doubled fee is capped here. */
const MAX_FEE_BPS = 9_999;
/** risk/plan.ts's VENUES (a type-only import here: execution/ takes no runtime value from risk/; a test pins them equal). */
const VENUES: readonly Venue[] = Object.freeze(['pump-curve', 'pumpswap', 'raydium-cpmm']);

/** A canonical 32-byte base58 address (core/solana.ts). */
function isAddress(v: unknown): v is string {
  try {
    address(v);
    return true;
  } catch {
    return false;
  }
}

const isU64 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;
const isBps = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000;

function wholeBps(what: string, v: unknown): number {
  if (!isBps(v)) {
    throw new PaperModelError('bad-model', `${what} must be a whole number of bps from 0 to 10000`);
  }
  return v;
}

function latencyValue(v: unknown): number {
  if (!isMillis(v) || v > PAPER_RULES.maxExtraLatencyMs) {
    throw new PaperModelError('bad-model', `extraLatencyMs must be a whole number of ms from 0 to ${PAPER_RULES.maxExtraLatencyMs}`);
  }
  return v;
}

function multiplier(v: unknown): CostMultiplier {
  if (v !== 1 && v !== 2) {
    throw new PaperModelError('bad-model', 'costMultiplier must be 1 or 2');
  }
  return v;
}

/** The model in effect: every value checked and clamped up to its floor (the floors hold however a model was made). */
function inEffect(m: PaperModel): PaperModel {
  if (typeof m !== 'object' || (m as unknown) === null) {
    throw new PaperModelError('bad-model', 'a paper model must be an object');
  }
  const { pFailBps, extraLatencyMs, competitionBps, costMultiplier } = m; // each read once
  return {
    pFailBps: Math.max(wholeBps('pFailBps', pFailBps), HARD_CAPS.paperPFailMinBps) as Bps,
    extraLatencyMs: Math.max(latencyValue(extraLatencyMs), HARD_CAPS.paperExtraLatencyMinMs),
    competitionBps: Math.max(wholeBps('competitionBps', competitionBps), HARD_CAPS.paperCompetitionMinBpsPerLeg) as Bps,
    costMultiplier: multiplier(costMultiplier),
  };
}

/**
 * The model from the config's values, each clamped UP to its HARD_CAPS floor (s.4): a value below its floor is
 * named in `belowFloor`, for app/'s bug alert, and the floor is used. Anything not a whole number in range throws
 * bad-model.
 */
export function paperModel(
  values: PaperModelValues,
  costMultiplier: CostMultiplier,
): { readonly model: PaperModel; readonly belowFloor: readonly ModelField[] } {
  if (typeof values !== 'object' || (values as unknown) === null) {
    throw new PaperModelError('bad-model', 'the paper values must be an object');
  }
  const { pFailBps, extraLatencyMs, competitionBpsPerLeg } = values; // each read once
  const raw = {
    pFailBps: wholeBps('pFailBps', pFailBps),
    extraLatencyMs: latencyValue(extraLatencyMs),
    competitionBps: wholeBps('competitionBpsPerLeg', competitionBpsPerLeg),
  };
  const model = inEffect({ ...raw, pFailBps: raw.pFailBps as Bps, competitionBps: raw.competitionBps as Bps, costMultiplier: multiplier(costMultiplier) });
  const belowFloor: ModelField[] = [];
  for (const field of ['pFailBps', 'extraLatencyMs', 'competitionBps'] as const) {
    if (raw[field] < model[field]) {
      belowFloor.push(field);
    }
  }
  return Object.freeze({ model: Object.freeze(model), belowFloor: Object.freeze(belowFloor) });
}

// ---------------------------------------------------------------- latency and the window

/**
 * L(n) = D + n x extraLatencyMs, D = decidedAt - inputsAsOf (no inputs' time: D = extraLatencyMs); the shadow
 * waits 2L. Inputs stamped after the decision are look-ahead: refused.
 */
export function latencyMs(n: number, decidedAt: number, inputsAsOf: number | null, model: PaperModel): number {
  const m = inEffect(model);
  if (!Number.isInteger(n) || n < 1 || n > PAPER_RULES.maxAttempts) {
    throw new PaperModelError('bad-attempt', `an attempt number from 1 to ${PAPER_RULES.maxAttempts}`);
  }
  if (!isTimestamp(decidedAt) || (inputsAsOf !== null && !isTimestamp(inputsAsOf))) {
    throw new PaperModelError('bad-time', 'the decision and its inputs need real timestamps');
  }
  if (inputsAsOf !== null && inputsAsOf > decidedAt) {
    throw new PaperModelError('look-ahead', 'the decision used inputs stamped after it');
  }
  const d = inputsAsOf === null ? m.extraLatencyMs : decidedAt - inputsAsOf;
  return m.costMultiplier * (d + n * m.extraLatencyMs);
}

/**
 * How long the executor waits from the start of its run before attempt n: k x n x extraLatencyMs (step 8e). The
 * inputs' age D has passed before the run starts, so L(n) = k D + this; the read floor still counts the whole L(n).
 */
export function attemptDelayMs(n: number, model: PaperModel): number {
  const m = inEffect(model);
  if (!Number.isInteger(n) || n < 1 || n > PAPER_RULES.maxAttempts) {
    throw new PaperModelError('bad-attempt', `an attempt number from 1 to ${PAPER_RULES.maxAttempts}`);
  }
  return m.costMultiplier * n * m.extraLatencyMs;
}

/** Slots from the quote: the read floor ceil(L / 400) after it, the window's end 150 after it (s.4). */
export function attemptWindow(quoteSlot: Slot, latency: number): AttemptWindow {
  if (typeof quoteSlot !== 'bigint' || quoteSlot < 0n || quoteSlot > I63_MAX) {
    throw new PaperModelError('bad-slot', 'the quote slot must be a bigint from 0 to 2^63 - 1');
  }
  if (!isMillis(latency)) {
    throw new PaperModelError('bad-time', 'the latency must be a whole number of ms');
  }
  const waited = BigInt(Math.ceil(latency / PAPER_RULES.slotMs));
  const end = quoteSlot + BigInt(PAPER_RULES.windowSlots);
  return Object.freeze({ minReadSlot: quoteSlot + waited, lastFeedSlot: end - waited, endSlot: end });
}

// ---------------------------------------------------------------- fees and the roll

function cuPriceOf(v: unknown): bigint {
  if (!isU64(v)) {
    throw new PaperModelError('bad-plan', 'a CU price must be a bigint from 0 to 2^64 - 1');
  }
  return v;
}

/** One sent attempt's fees: 5,000 a signature, and ceil(cuPrice x cuLimit / 10^6) on the requested limit; x2 in the shadow. */
export function attemptFees(plan: Pick<OrderPlan, 'cuPrice' | 'cuLimit'>, model: PaperModel): { readonly base: Lamports; readonly priority: Lamports } {
  const m = inEffect(model);
  const { cuPrice, cuLimit } = plan; // each read once
  const price = cuPriceOf(cuPrice);
  if (typeof cuLimit !== 'number' || !Number.isInteger(cuLimit) || cuLimit < 1 || cuLimit > MAX_CU_LIMIT) {
    throw new PaperModelError('bad-plan', `a CU limit must be a whole number from 1 to ${MAX_CU_LIMIT}`);
  }
  const k = BigInt(m.costMultiplier);
  return Object.freeze({
    base: (PAPER_RULES.baseFeePerSignature * BigInt(PAPER_RULES.signatures) * k) as Lamports,
    priority: (ceilDiv(price * BigInt(cuLimit), MICRO_PER_LAMPORT) * k) as Lamports,
  });
}

/** The tip, charged once, on the attempt that lands; x2 in the shadow (paper's path is none: 0). */
export function landedTip(plan: Pick<OrderPlan, 'tip'>, model: PaperModel): Lamports {
  const m = inEffect(model);
  const tip: unknown = plan.tip;
  const amount: unknown = typeof tip === 'object' && tip !== null ? (tip as { lamports?: unknown }).lamports : undefined;
  if (!isU64(amount)) {
    throw new PaperModelError('bad-plan', 'a tip must carry a bigint amount from 0 to 2^64 - 1');
  }
  return (amount * BigInt(m.costMultiplier)) as Lamports;
}

/** Clamped: our bid is below the executor's own p75, or p75 is unknown (never the planner's word). */
export function bidClamped(cuPrice: MicroLamportsPerCu, p75: MicroLamportsPerCu | null): boolean {
  const bid = cuPriceOf(cuPrice);
  return p75 === null || bid < cuPriceOf(p75);
}

/** p = min(9,500, pFail + 2,000 when clamped); the shadow min(9,500, 2p). */
export function pFailFor(model: PaperModel, clamped: boolean): number {
  const m = inEffect(model);
  if (typeof clamped !== 'boolean') {
    throw new PaperModelError('bad-plan', 'clamped must be a boolean');
  }
  const p = Math.min(PAPER_RULES.pFailCapBps, m.pFailBps + (clamped ? PAPER_RULES.clampExtraBps : 0));
  return Math.min(PAPER_RULES.pFailCapBps, m.costMultiplier * p);
}

/** The first 8 bytes of HMAC-SHA256(seed, 'land:' + n), big-endian, x 10,000 >> 64: a whole number from 0 to 9,999. */
export function rollBps(seed: string, n: number): number {
  if (!isOwnId('seed', seed)) {
    throw new PaperModelError('bad-seed', 'a paper seed is sd_ and 32 lower-case hex characters');
  }
  if (!Number.isInteger(n) || n < 1 || n > PAPER_RULES.maxAttempts) {
    throw new PaperModelError('bad-attempt', `an attempt number from 1 to ${PAPER_RULES.maxAttempts}`);
  }
  const u = createHmac('sha256', seed).update(`land:${n}`, 'utf8').digest().readBigUInt64BE(0);
  return Number((u * BPS_ONE) >> 64n);
}

/** Landed when the roll is at or above p. */
export function rollLands(seed: string, n: number, pFailBps: number): boolean {
  if (!isBps(pFailBps)) {
    throw new PaperModelError('bad-model', 'p must be a whole number of bps from 0 to 10000');
  }
  return rollBps(seed, n) >= pFailBps;
}

// ---------------------------------------------------------------- the overlay

function overlayAmount(what: string, v: unknown): bigint {
  if (!isU64(v)) {
    throw new PaperModelError('bad-overlay', `${what} must be a bigint from 0 to 2^64 - 1`);
  }
  return v;
}

function checkedOverlay(ov: Overlay): Overlay {
  if (typeof ov !== 'object' || (ov as unknown) === null) {
    throw new PaperModelError('bad-overlay', 'an overlay must be an object');
  }
  const { quoteAdded, quoteRemoved, tokensRemoved, tokensAdded } = ov; // each read once
  return {
    quoteAdded: overlayAmount('quoteAdded', quoteAdded),
    quoteRemoved: overlayAmount('quoteRemoved', quoteRemoved),
    tokensRemoved: overlayAmount('tokensRemoved', tokensRemoved),
    tokensAdded: overlayAmount('tokensAdded', tokensAdded),
  };
}

/**
 * Our landed buys and sells in `pool` (s.4, Own impact): a buy adds its input less the venue fee and removes the
 * tokens it got; a sell adds its tokens and removes its output plus the venue fee. Failed and expired fills,
 * closes and the fills of any other pool move nothing (review AH, risk 1: a buy on the curve never moves the
 * quote of the pool it migrated to; a mixed set is filtered, not refused, so an exit after a migration still
 * runs). A malformed fill, or a pool that is not a non-empty string, throws bad-overlay.
 */
export function overlayOf(fills: readonly OverlayFill[], pool: string): Overlay {
  if (!Array.isArray(fills)) {
    throw new PaperModelError('bad-overlay', 'the fills must be a list');
  }
  if (!isAddress(pool)) {
    throw new PaperModelError('bad-overlay', 'the overlay is of one pool, a canonical address');
  }
  let quoteAdded = 0n;
  let quoteRemoved = 0n;
  let tokensRemoved = 0n;
  let tokensAdded = 0n;
  for (const fill of fills as readonly unknown[]) {
    if (typeof fill !== 'object' || fill === null) {
      throw new PaperModelError('bad-overlay', 'a fill must be an object');
    }
    const { pool: fillPool, kind, status, inAmount, outAmount, venueFee } = fill as Record<string, unknown>;
    if (!isAddress(fillPool)) {
      // a pool that could never match would drop the fill silently and make the quote better (review AH re-check, risk)
      throw new PaperModelError('bad-overlay', 'a fill names its pool, a canonical address');
    }
    const input = overlayAmount('inAmount', inAmount);
    const output = overlayAmount('outAmount', outAmount);
    const fee = overlayAmount('venueFee', venueFee);
    if (kind !== 'buy' && kind !== 'sell' && kind !== 'close-account') {
      throw new PaperModelError('bad-overlay', 'a fill is a buy, a sell or a close');
    }
    if (status !== 'landed' && status !== 'failed' && status !== 'expired') {
      throw new PaperModelError('bad-overlay', 'a fill is landed, failed or expired');
    }
    if (kind === 'buy' && fee > input) {
      throw new PaperModelError('bad-overlay', 'a buy\'s venue fee cannot pass its input');
    }
    if (status !== 'landed' || fillPool !== pool) {
      continue;
    }
    if (kind === 'buy') {
      quoteAdded += input - fee;
      tokensRemoved += output;
    } else if (kind === 'sell') {
      tokensAdded += input;
      quoteRemoved += output + fee;
    }
  }
  return Object.freeze({ quoteAdded, quoteRemoved, tokensRemoved, tokensAdded });
}

// ---------------------------------------------------------------- the fill

/** A reserve after the overlay, halved in the shadow; null when it is not positive (no fill). */
function reserveAfter(base: bigint, add: bigint, remove: bigint, k: CostMultiplier): bigint | null {
  const v = (base + add - remove) / BigInt(k);
  return v > 0n ? v : null;
}

/** The read's fee for the side, or null when it does not decode. */
function readFee(read: PoolRead, side: 'buy' | 'sell'): number | null {
  const fees: unknown = read.feeBps;
  if (typeof fees !== 'object' || fees === null) {
    return null;
  }
  const f = (fees as Record<string, unknown>)[side];
  return isBps(f) && f <= MAX_FEE_BPS ? f : null;
}

function curveAfter(c: unknown, ov: Overlay, k: CostMultiplier): CurveState | 'curve-complete' | null {
  let s: CurveState;
  try {
    s = curveState(c as CurveState);
  } catch {
    return null;
  }
  if (s.complete) {
    return 'curve-complete';
  }
  const virtualQuote = reserveAfter(s.virtualQuote, ov.quoteAdded, ov.quoteRemoved, k);
  const virtualToken = reserveAfter(s.virtualToken, ov.tokensAdded, ov.tokensRemoved, k);
  // the same moves as the virtual tokens, from a real amount at or below them: it stays at or below them. The sign
  // is checked before halving: BigInt division truncates toward zero, so a -1 halved would read as 0 and the
  // shadow would price a curve the 1x refuses (found in step 8e by the shadow property)
  const moved = s.realToken + ov.tokensAdded - ov.tokensRemoved;
  if (virtualQuote === null || virtualToken === null || moved < 0n) {
    return null;
  }
  const real = moved / BigInt(k);
  return { virtualQuote: virtualQuote as Lamports, virtualToken: virtualToken as TokenUnits, realToken: real as TokenUnits, complete: false };
}

/** The venue math of one swap on the read moved by the overlay (halved for k = 2): its output and, for a sell, its output at fee 0. */
function swapOn(
  read: PoolRead,
  ov: Overlay,
  k: CostMultiplier,
  side: 'buy' | 'sell',
  amount: bigint,
  fee: Bps,
): { readonly exact: bigint; readonly noFee: bigint } | 'curve-complete' | 'bad-reserves' {
  if (read.venue === 'pump-curve') {
    const c = curveAfter(read.curve, ov, k);
    if (c === null || c === 'curve-complete') {
      return c ?? 'bad-reserves';
    }
    // curveAfter refused a complete or inconsistent curve, so neither call can throw
    return side === 'buy'
      ? { exact: curveBuy(c, amount as Lamports, fee), noFee: 0n }
      : { exact: curveSell(c, amount as TokenUnits, fee), noFee: curveSell(c, amount as TokenUnits, 0 as Bps) };
  }
  const { quoteReserve, tokenReserve } = read; // each read once
  if (read.curve !== null || !isU64(quoteReserve) || !isU64(tokenReserve)) {
    return 'bad-reserves';
  }
  const quote = reserveAfter(quoteReserve, ov.quoteAdded, ov.quoteRemoved, k);
  const token = reserveAfter(tokenReserve, ov.tokensAdded, ov.tokensRemoved, k);
  if (quote === null || token === null) {
    return 'bad-reserves';
  }
  return side === 'buy'
    ? { exact: cpAmountOut(amount, quote, token, fee), noFee: 0n }
    : { exact: cpAmountOut(amount, token, quote, fee), noFee: cpAmountOut(amount, token, quote, 0 as Bps) };
}

/** What a read must be of: the plan's, or the safety verdict's, venue, pool and mint. */
export interface ReadTarget {
  readonly venue: Venue;
  readonly pool: string;
  readonly mint: string;
}

const isSlot = (v: unknown): v is Slot => typeof v === 'bigint' && v >= 0n && v <= I63_MAX;
const isFee = (v: unknown): v is Bps => isBps(v) && v <= MAX_FEE_BPS;

/**
 * The one check right after every pool read (review AH, security F1 and risk 3), for the steps, the executor, the
 * reconciler and the shadow alike. 'wrong-read': a venue nobody knows, or another venue, pool or mint than wanted.
 * 'bad-read': not an object, a slot that is not a bigint from 0 to 2^63 - 1, a reserve that is not a u64, a fee
 * that is not a whole number of bps from 0 to 9,999 for each side, a curve on a pool or a pump-curve read without
 * a valid curve (a complete one is valid: the fill says curve-complete). Each field is read once and the result is
 * a frozen copy of what was checked, so a getter cannot answer one thing to the check and another to the math.
 * Never throws: anything that throws while it is read is 'bad-read'.
 */
export function checkedRead(read: unknown, want: ReadTarget): PoolRead | 'wrong-read' | 'bad-read' {
  try {
    if (typeof read !== 'object' || Array.isArray(read)) {
      return 'bad-read'; // null throws on the line below: the catch makes it bad-read too
    }
    const { venue, pool, mint, contextSlot, quoteReserve, tokenReserve, feeBps, feeConfigSlot, curve } = read as Record<string, unknown>; // each read once
    if (!(VENUES as readonly unknown[]).includes(venue) || venue !== want.venue || pool !== want.pool || mint !== want.mint) {
      return 'wrong-read';
    }
    if (!isSlot(contextSlot) || !isSlot(feeConfigSlot) || !isU64(quoteReserve) || !isU64(tokenReserve) || typeof feeBps !== 'object' || feeBps === null) {
      return 'bad-read';
    }
    const { buy, sell } = feeBps as Record<string, unknown>; // each read once
    if (!isFee(buy) || !isFee(sell)) {
      return 'bad-read';
    }
    let checkedCurve: CurveState | null = null;
    if (venue === 'pump-curve') {
      checkedCurve = curveState(curve as CurveState); // a frozen copy; throws on anything inconsistent
    } else if (curve !== null) {
      return 'bad-read';
    }
    return Object.freeze({
      venue: venue as Venue,
      pool: want.pool,
      mint: want.mint,
      contextSlot,
      quoteReserve: quoteReserve as Lamports,
      tokenReserve: tokenReserve as TokenUnits,
      feeBps: Object.freeze({ buy, sell }),
      feeConfigSlot,
      curve: checkedCurve,
    });
  } catch {
    return 'bad-read';
  }
}

function readOf(read: PoolRead): PoolRead {
  if (typeof read !== 'object' || (read as unknown) === null || !VENUES.includes(read.venue)) {
    throw new PaperModelError('wrong-read', 'a read of a known venue');
  }
  return read;
}

/**
 * The engine's own quote (step 8d, the market T1 checks the plan against): the exact venue math for a buy (SOL in)
 * or a sell (tokens in) of `amount` on this read moved by our overlay, at this fee: no competition, never halved.
 * The fill (fillQuote) prices on the same math, so the plan's expected output and its fill can never use two
 * versions of our own impact. 'curve-complete' or 'bad-reserves' is no quote.
 */
export function exactOut(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay, feeBps: Bps): bigint | 'curve-complete' | 'bad-reserves' {
  if (side !== 'buy' && side !== 'sell') {
    throw new PaperModelError('not-a-swap', 'a quote is of a buy or a sell');
  }
  if (!isU64(amount) || !isBps(feeBps) || feeBps > MAX_FEE_BPS) {
    throw new PaperModelError('bad-plan', 'a quote needs a u64 amount and a fee below 100%');
  }
  const ov = checkedOverlay(overlay);
  const q = swapOn(readOf(read), ov, 1, side, amount, feeBps as Bps);
  return typeof q === 'string' ? q : q.exact;
}

/**
 * The fill of one attempt on this read (s.4, Price, Own impact, Competition): the exact venue math on the read
 * reserves moved by our overlay (halved in the shadow), at max(plan fee, read fee for the side) (doubled in the
 * shadow, at most 9,999), then the competition allowance taken off, rounded down. 'curve-complete' or
 * 'bad-reserves' is no fill. A read of another pool, mint or venue, a plan that is not paper or not a swap, or a
 * malformed plan or overlay throws.
 */
export function fillQuote(
  plan: Pick<OrderPlan, 'mode' | 'kind' | 'venue' | 'pool' | 'mint' | 'inAmount' | 'feeBps'>,
  read: PoolRead,
  overlay: Overlay,
  model: PaperModel,
): Quote | 'curve-complete' | 'bad-reserves' {
  const m = inEffect(model);
  const { mode, kind, venue, pool, mint, inAmount, feeBps } = plan; // each read once
  if (mode !== 'paper') {
    throw new PaperModelError('not-paper', 'the paper model prices paper plans only');
  }
  if (kind !== 'buy' && kind !== 'sell') {
    throw new PaperModelError('not-a-swap', 'only a buy or a sell is priced');
  }
  if (!isU64(inAmount) || !isBps(feeBps) || feeBps > MAX_FEE_BPS) {
    throw new PaperModelError('bad-plan', 'a plan needs a u64 input and a fee below 100%');
  }
  const ov = checkedOverlay(overlay);
  if (typeof read !== 'object' || (read as unknown) === null || read.venue !== venue || read.pool !== pool || read.mint !== mint) {
    throw new PaperModelError('wrong-read', 'the read is not of the plan\'s venue, pool and mint');
  }
  const k = m.costMultiplier;
  const sideFee = readFee(read, kind);
  if (sideFee === null) {
    return 'bad-reserves';
  }
  const fee = Math.min(MAX_FEE_BPS, k * Math.max(feeBps, sideFee)) as Bps;
  const q = swapOn(read, ov, k, kind, inAmount, fee);
  if (typeof q === 'string') {
    return q;
  }
  const venueFee = kind === 'buy' ? ceilDiv(inAmount * BigInt(fee), BPS_ONE) : q.noFee - q.exact;
  const competition = BigInt(Math.min(10_000, k * m.competitionBps));
  return Object.freeze({ out: (q.exact * (BPS_ONE - competition)) / BPS_ONE, venueFee: venueFee as Lamports });
}
