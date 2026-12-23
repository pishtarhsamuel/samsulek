// The paper model (docs/ENGINE_DESIGN.md s.2 and s.4; ARCHITECTURE.md s.5; TEST_PLAN s.9): how a paper attempt
// is priced, charged and rolled, made precise and pessimistic. Pure: no clock, no randomness, no I/O; node:crypto
// for createHmac only (the seeded landing roll). The executor (step 8e) waits, reads and calls these; it never
// prices anything itself.
// - A fill is the chain's exact venue rule (venues/math.ts; PHASE3_DESIGN s.16.1) on the pool read after the
//   latency, moved by our own landed paper trades (the overlay: the chain never saw them), priced at every candidate
//   fee set of the read (the chain's own among them) and the worst taken, less a haircut for any plan fee above the
//   read's, minus the competition allowance (others landing first), rounded down.
// - Every sent attempt pays the base fee and the priority fee on the requested CU limit; a tip only when it lands.
// - The landing roll is HMAC-SHA256(seed, 'land:' + n): the same seed and reads give the same fill (golden replay).
// - The model never runs below its HARD_CAPS floors: each value is clamped up when the model is made and again in
//   every function that takes one, so a model made elsewhere cannot make paper better.
// - The 2x shadow (costMultiplier 2) waits twice as long, pays every fee twice, fails twice as often (cap 9,500),
//   doubles the competition and every venue fee part, and trades on reserves halved after the overlay; its fill is
//   then held to the 1x fill on the same read: never better, on any amount.
// Anything malformed throws a PaperModelError (fail closed: no fill); an empty or inconsistent pool is
// 'bad-reserves' and a finished curve 'curve-complete', both no fill.
import { createHmac } from 'node:crypto';
import { HARD_CAPS, TUNABLE_BOUNDS } from '../config/caps.ts';
import { isOwnId } from '../core/ids.ts';
import { address, type Slot } from '../core/solana.ts';
import { isMillis, isTimestamp } from '../core/time.ts';
import { U64_MAX, ceilDiv, type Bps, type Lamports, type MicroLamportsPerCu, type TokenUnits } from '../core/units.ts';
import type { OrderPlan, Venue } from '../risk/plan.ts';
import { FEE_RULES, type FeeCandidates } from '../venues/fees.ts';
import {
  curveBuyExactQuoteIn,
  curveSellExact,
  curveState,
  swapBuyExactQuoteIn,
  swapSellExact,
  type BuyResult,
  type CurveState,
  type FeeParts,
  type SellResult,
} from '../venues/math.ts';

/** The fixed numbers of s.4. */
export const PAPER_RULES = Object.freeze({
  /** Added to p when the bid is clamped (our CU price below the executor's p75, or p75 unknown). */
  clampExtraBps: 2_000,
  pFailCapBps: 9_500,
  /** A blockhash's window in slots: no attempt is sent after it. */
  windowSlots: 150,
  slotMs: 400,
  /** From the end of an attempt's wait to its read, so that a node slightly behind can catch up (P156): never lowered. */
  settleMs: 1_000,
  /** Ms a slot at the slowest the read floor believes (217 to 240 measured)... */
  slowSlotMs: 250,
  /** ...and at the fastest (about 214 measured). */
  fastSlotMs: 200,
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

/** A read's candidate fee sets (PHASE3_DESIGN s.16.1), defined with the rules that make them (venues/fees.ts). */
export type { FeeCandidates };

/** The pool as the executor read it (Phase 3's decoders; fakes until then). Untrusted: checked before use. */
export interface PoolRead {
  readonly venue: Venue;
  readonly pool: string;
  readonly mint: string;
  readonly contextSlot: Slot;
  /** The SOL the venue can really pay out (a curve's real SOL; a pool's min(Q, vault - waiting fees)): the sell cap. */
  readonly quoteReserve: Lamports;
  /** A pool's effective quote reserve Q (vault + virtual_quote_reserves), what it prices on; null on a curve. */
  readonly effectiveQuote: Lamports | null;
  readonly tokenReserve: TokenUnits;
  readonly fees: FeeCandidates;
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
  read(want: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolRead | null>;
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
  /** Before attempt n >= 2: the feed's slot must be at or below this, else 'window-passed' (may lie below 0). */
  readonly lastFeedSlot: bigint;
  /** A read after this slot cannot land: a failed attempt with fees, the order 'expired'. */
  readonly endSlot: bigint;
}

/** The slot feed at a moment of the monotonic clock; null: unknown. */
export interface FeedReading {
  readonly slot: bigint | null;
  readonly atMs: number;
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
  return m.costMultiplier * (ageMs(decidedAt, inputsAsOf, m) + n * m.extraLatencyMs);
}

/** D: how old the inputs were at the decision; unknown: extraLatencyMs. */
const ageMs = (decidedAt: number, inputsAsOf: number | null, m: PaperModel): number => (inputsAsOf === null ? m.extraLatencyMs : decidedAt - inputsAsOf);

/**
 * How long the executor waits from the start of its run before attempt n (P156): L(n) without the inputs' age D, which has
 * passed before the run starts. The shadow's second D has not: it is waited.
 */
export function attemptDelayMs(n: number, decidedAt: number, inputsAsOf: number | null, model: PaperModel): number {
  return latencyMs(n, decidedAt, inputsAsOf, model) - ageMs(decidedAt, inputsAsOf, inEffect(model));
}

/** `ms` as slots after the quote's, at 400 ms each, rounded up. */
function slotsIn(quoteSlot: Slot, ms: number): bigint {
  if (typeof quoteSlot !== 'bigint' || quoteSlot < 0n || quoteSlot > I63_MAX) {
    throw new PaperModelError('bad-slot', 'the quote slot must be a bigint from 0 to 2^63 - 1');
  }
  if (!isMillis(ms)) {
    throw new PaperModelError('bad-time', 'a wait must be a whole number of ms');
  }
  return BigInt(Math.ceil(ms / PAPER_RULES.slotMs));
}

/** Slots from the quote: the window's end 150 after it, and the last feed slot at which another attempt may go (s.4). */
export function attemptWindow(quoteSlot: Slot, latency: number): AttemptWindow {
  const slots = slotsIn(quoteSlot, latency);
  const end = quoteSlot + BigInt(PAPER_RULES.windowSlots);
  return Object.freeze({ lastFeedSlot: end - slots, endSlot: end });
}

const isReading = (r: FeedReading): r is FeedReading & { readonly slot: bigint } => typeof r.slot === 'bigint' && r.slot >= 0n;

/**
 * The oldest pool state an attempt may fill at (P156): the highest slot the chain had surely reached when its wait ended.
 * The quote's slot may trail the chain and the feed keeps its last slot for 2 s, so neither alone would do. Four bounds:
 * the wait counted from the quote; the time that really passed (the wait at the least) counted from the feed at the run's start; the feed at the
 * wait's end; and the feed after the settle, counted back. null: a reading is unknown, or the feed stood still in the
 * settle, and nothing can be read for sure after the wait.
 */
export function readFloor(quoteSlot: Slot, waitedMs: number, start: FeedReading, waited: FeedReading, settled: FeedReading): Slot | null {
  const fromQuote = quoteSlot + slotsIn(quoteSlot, waitedMs);
  const [from, at, end] = [start.atMs, waited.atMs, settled.atMs];
  if (![from, at, end].every((m) => typeof m === 'number' && Number.isFinite(m)) || at < from || end < at) {
    throw new PaperModelError('bad-time', "the feed's moments must be finite and never go back");
  }
  if (!isReading(start) || !isReading(waited) || !isReading(settled) || settled.slot <= waited.slot) {
    return null;
  }
  const bounds = [
    fromQuote,
    start.slot + BigInt(Math.floor(Math.max(at - from, waitedMs) / PAPER_RULES.slowSlotMs)), // a timer may fire a little early
    waited.slot,
    settled.slot - BigInt(Math.ceil((end - at) / PAPER_RULES.fastSlotMs)),
  ];
  return bounds.reduce((a, b) => (b > a ? b : a)) as Slot;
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

/** The largest competition share the config allows; never lowered while a position with older sells is open. */
const MOST_COMPETITION = BigInt(TUNABLE_BOUNDS.paper.competitionBpsPerLeg[1]);

/**
 * A sell's output before the competition share came off it (C85). The fill stores only what we got, rounded down, so this
 * takes the largest share there can be: never less than the truth, at most about 2.6% and two lamports more.
 */
function beforeCompetition(out: bigint): bigint {
  return ceilDiv((out + 1n) * BPS_ONE, BPS_ONE - MOST_COMPETITION);
}

/**
 * Our landed buys and sells in `pool` (s.4, Own impact): a buy adds its input less the venue fee and removes the
 * tokens it got; a sell adds its tokens and removes its output before the competition share plus the venue fee (C85,
 * PHASE3_DESIGN s.24.17). Failed and expired fills,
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
      quoteRemoved += beforeCompetition(output) + fee; // the plan's haircut is in the fee already
    }
  }
  return Object.freeze({ quoteAdded, quoteRemoved, tokensRemoved, tokensAdded });
}

// ---------------------------------------------------------------- the fill

/** A reserve after the overlay, halved in the shadow; null when it is not positive (no fill). */
function reserveAfter(base: bigint, add: bigint, remove: bigint, k: CostMultiplier): bigint | null {
  const v = (base + add - remove) / BigInt(k);
  return v > 0n && v <= U64_MAX ? v : null; // above a u64 no venue holds it: no fill (the exact rules take u64 reserves)
}

const totalOf = (f: FeeParts): number => f.lpBps + f.protocolBps + f.creatorBps;

/** The highest total among the sets: the fee a plan is quoted at (T1 compares the plan's fee with it). */
function highestTotal(sets: readonly FeeParts[]): number {
  let top = 0;
  for (const f of sets) {
    top = Math.max(top, totalOf(f));
  }
  return top;
}

/**
 * The fee the engine quotes a plan at (s.16.1): the highest total among the read's `near` sets, so T1's plan fee
 * is never below a set the fill may use.
 */
export function quoteFeeBps(read: PoolRead): Bps {
  return highestTotal(read.fees.near) as Bps;
}

/** The parts of a set multiplied for the shadow (each part, never the total: s.16.1 step 8). */
function scaledParts(f: FeeParts, k: CostMultiplier): FeeParts {
  return k === 1 ? f : Object.freeze({ lpBps: (f.lpBps * k) as Bps, protocolBps: (f.protocolBps * k) as Bps, creatorBps: (f.creatorBps * k) as Bps });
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

/** One priced swap: out (a buy's tokens, a sell's net SOL) and the venue fee (a buy: budget - what reaches the venue). */
interface Priced {
  readonly out: bigint;
  readonly venueFee: bigint;
}

/** The reserves a swap prices on at k (moved by the overlay, halved in the shadow) and its sell cap; null: no fill. */
interface Market {
  /** The curve after the overlay, or null on a pool. */
  readonly curve: CurveState | null;
  /** A pool's pricing quote (Q) and base after the overlay; 0 on a curve. */
  readonly quote: bigint;
  readonly base: bigint;
  /** The SOL a sell may take out at most (the read's quoteReserve after the overlay), or null when none. */
  readonly payable: bigint | null;
}

function marketAt(read: PoolRead, ov: Overlay, k: CostMultiplier): Market | 'curve-complete' | 'bad-reserves' {
  const { quoteReserve, effectiveQuote, tokenReserve } = read; // each read once
  const payable = reserveAfter(quoteReserve, ov.quoteAdded, ov.quoteRemoved, k);
  if (read.venue === 'pump-curve') {
    const c = curveAfter(read.curve, ov, k);
    if (c === null || c === 'curve-complete') {
      return c ?? 'bad-reserves';
    }
    return { curve: c, quote: 0n, base: 0n, payable };
  }
  if (read.curve !== null || effectiveQuote === null) {
    return 'bad-reserves';
  }
  const quote = reserveAfter(effectiveQuote, ov.quoteAdded, ov.quoteRemoved, k);
  const base = reserveAfter(tokenReserve, ov.tokensAdded, ov.tokensRemoved, k);
  if (quote === null || base === null) {
    return 'bad-reserves';
  }
  return { curve: null, quote, base, payable };
}

/** A sell's gross on a market: independent of the fee (s.13: the fee comes off the output on both venues). */
function grossOf(m: Market, amount: bigint): bigint {
  if (m.curve !== null) {
    return (amount * m.curve.virtualQuote) / (m.curve.virtualToken + amount);
  }
  return (m.quote * amount) / (m.base + amount);
}

/**
 * Step 1 of s.16.1: the candidate sets. near; on a pool, all when the trade and our overlay move more than 1% of the
 * read's effective quote (the trade's quote: a buy's budget, a sell's gross on the 1x market after the overlay).
 */
function candidatesFor(read: PoolRead, ov: Overlay, one: Market, side: 'buy' | 'sell', amount: bigint): readonly FeeParts[] {
  const { fees, effectiveQuote } = read; // each read once
  if (read.venue === 'pump-curve' || effectiveQuote === null) {
    return fees.near;
  }
  const tradeQuote = side === 'buy' ? amount : grossOf(one, amount);
  const moved = ov.quoteAdded + ov.quoteRemoved + tradeQuote;
  return moved * BPS_ONE > effectiveQuote * BigInt(FEE_RULES.bigTradeBps) ? fees.all : fees.near;
}

function pricedBuy(r: BuyResult, budget: bigint): Priced {
  const venueFee = budget - r.spent + r.fee; // what did not reach the venue's reserve: its fee, and any unspent remainder
  return { out: r.out, venueFee: venueFee < budget ? venueFee : budget };
}

function pricedSell(r: SellResult): Priced {
  return { out: r.net, venueFee: r.fee };
}

/**
 * Steps 2 to 4 of s.16.1 at k: every candidate set (each part multiplied by k) priced by the chain's exact rule on
 * the market at k; the worst taken (the least out; on a tie the larger fee). A sell whose gross passes what the venue
 * can pay out is no fill. The exact rules cannot throw here: the market and the sets were checked before.
 */
function worstAt(m: Market, sets: readonly FeeParts[], k: CostMultiplier, side: 'buy' | 'sell', amount: bigint): Priced | 'bad-reserves' {
  if (side === 'sell' && (m.payable === null || grossOf(m, amount) > m.payable)) {
    return 'bad-reserves';
  }
  let worst: Priced | null = null;
  for (const set of sets) {
    const f = scaledParts(set, k);
    const p =
      m.curve !== null
        ? side === 'buy'
          ? pricedBuy(curveBuyExactQuoteIn(m.curve, amount as Lamports, f), amount)
          : pricedSell(curveSellExact(m.curve, amount as TokenUnits, f))
        : side === 'buy'
          ? pricedBuy(swapBuyExactQuoteIn(m.quote, m.base, amount, f), amount)
          : pricedSell(swapSellExact(m.quote, m.base, amount, f));
    if (worst === null || p.out < worst.out || (p.out === worst.out && p.venueFee > worst.venueFee)) {
      worst = p;
    }
  }
  return worst ?? 'bad-reserves'; // a checked read has at least one set
}

/** What a read must be of: the plan's, or the safety verdict's, venue, pool and mint. */
export interface ReadTarget {
  readonly venue: Venue;
  readonly pool: string;
  readonly mint: string;
}

const isSlot = (v: unknown): v is Slot => typeof v === 'bigint' && v >= 0n && v <= I63_MAX;

/** One candidate set, checked: each part a whole number of bps, the total at most FEE_RULES.maxReadFeeBps, no lp on a curve. */
function feeSetOf(v: unknown, onCurve: boolean): FeeParts | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return null;
  }
  const { lpBps, protocolBps, creatorBps } = v as Record<string, unknown>; // each read once
  if (!isBps(lpBps) || !isBps(protocolBps) || !isBps(creatorBps) || lpBps + protocolBps + creatorBps > FEE_RULES.maxReadFeeBps) {
    return null;
  }
  if (onCurve && lpBps !== 0) {
    return null; // a curve has no lp fee (venues/math.ts refuses one)
  }
  return Object.freeze({ lpBps, protocolBps, creatorBps } as FeeParts);
}

/** A candidate list, checked: a real array of 1 to FEE_RULES.maxCandidates sets, each read once, as a frozen copy. */
function feeListOf(v: unknown, onCurve: boolean): readonly FeeParts[] | null {
  if (!Array.isArray(v)) {
    return null;
  }
  const n: unknown = v.length; // read once
  if (typeof n !== 'number' || n < 1 || n > FEE_RULES.maxCandidates) {
    return null;
  }
  const sets: FeeParts[] = [];
  for (let i = 0; i < n; i += 1) {
    const f = feeSetOf(v[i], onCurve);
    if (f === null) {
      return null;
    }
    sets.push(f);
  }
  return Object.freeze(sets);
}

const sameSet = (a: FeeParts, b: FeeParts): boolean => a.lpBps === b.lpBps && a.protocolBps === b.protocolBps && a.creatorBps === b.creatorBps;

/**
 * The one check right after every pool read (review AH, security F1 and risk 3), for the steps, the executor, the
 * reconciler and the shadow alike. 'wrong-read': a venue nobody knows, or another venue, pool or mint than wanted.
 * 'bad-read': a raydium-cpmm read (never priced until its own exact rules are verified, C70), not an object, a slot
 * that is not a bigint from 0 to 2^63 - 1, a reserve that is not a u64, fee
 * candidates that are not two lists of 1 to 128 sets each with a total of at most 4,999 bps (no lp on a curve), a
 * near set missing from all (s.16.1 step 9), a pool without a positive effective quote at or above its payable quote
 * reserve, a curve with one, a curve on a pool or a pump-curve read without a valid curve (a complete one is valid:
 * the fill says curve-complete). Each field is read once and the result is a frozen copy of what was checked, so a
 * getter cannot answer one thing to the check and another to the math. Never throws: anything that throws while it
 * is read is 'bad-read'.
 */
export function checkedRead(read: unknown, want: ReadTarget): PoolRead | 'wrong-read' | 'bad-read' {
  try {
    if (typeof read !== 'object' || Array.isArray(read)) {
      return 'bad-read'; // null throws on the line below: the catch makes it bad-read too
    }
    const { venue, pool, mint, contextSlot, quoteReserve, effectiveQuote, tokenReserve, fees, feeConfigSlot, curve } = read as Record<string, unknown>; // each read once
    if (!(VENUES as readonly unknown[]).includes(venue) || venue !== want.venue || pool !== want.pool || mint !== want.mint) {
      return 'wrong-read';
    }
    if (venue === 'raydium-cpmm') {
      return 'bad-read'; // never priced until its own exact rules are verified (C70; review R2, risk 3c-1 finding 1)
    }
    if (!isSlot(contextSlot) || !isSlot(feeConfigSlot) || !isU64(quoteReserve) || !isU64(tokenReserve) || typeof fees !== 'object' || fees === null) {
      return 'bad-read';
    }
    const onCurve = venue === 'pump-curve';
    const { near, all } = fees as Record<string, unknown>; // each read once
    const nearSets = feeListOf(near, onCurve);
    const allSets = feeListOf(all, onCurve);
    if (nearSets === null || allSets === null || !nearSets.every((f) => allSets.some((g) => sameSet(f, g)))) {
      return 'bad-read';
    }
    let checkedCurve: CurveState | null = null;
    if (onCurve) {
      if (effectiveQuote !== null) {
        return 'bad-read';
      }
      checkedCurve = curveState(curve as CurveState); // a frozen copy; throws on anything inconsistent
    } else if (curve !== null || !isU64(effectiveQuote) || effectiveQuote === 0n || quoteReserve > effectiveQuote) {
      return 'bad-read';
    }
    return Object.freeze({
      venue: venue as Venue,
      pool: want.pool,
      mint: want.mint,
      contextSlot,
      quoteReserve: quoteReserve as Lamports,
      effectiveQuote: onCurve ? null : (effectiveQuote as Lamports),
      tokenReserve: tokenReserve as TokenUnits,
      fees: Object.freeze({ near: nearSets, all: allSets }),
      feeConfigSlot,
      curve: checkedCurve,
    });
  } catch {
    return 'bad-read';
  }
}

/**
 * The read the math prices on: checkedRead again, on the read's own venue, pool and mint, so the pricing never
 * depends on its caller having checked (the old fill refused a bad reserve or fee by itself, and so does this one).
 * A malformed read is 'bad-reserves' (no fill, no quote), never a TypeError; the result is a frozen copy.
 */
function pricedRead(read: PoolRead, want: ReadTarget): PoolRead | 'bad-reserves' {
  const r = checkedRead(read, want);
  return typeof r === 'string' ? 'bad-reserves' : r;
}

function readOf(read: PoolRead): PoolRead {
  if (typeof read !== 'object' || (read as unknown) === null || !VENUES.includes(read.venue)) {
    throw new PaperModelError('wrong-read', 'a read of a known venue');
  }
  return read;
}

/**
 * The engine's own quote (step 8d, the market T1 checks the plan against; s.16.1): the worst candidate set by the
 * chain's exact rule for a buy (SOL in: tokens out) or a sell (tokens in: net SOL out) of `amount` on this read moved
 * by our overlay, with the sell cap: no plan haircut, no competition, never halved. The fill prices the same way, so
 * the plan's expected output and its 1x fill can never use two versions of our own impact. 'curve-complete' or
 * 'bad-reserves' is no quote.
 */
export function exactOut(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay): bigint | 'curve-complete' | 'bad-reserves' {
  const q = exactQuote(side, amount, read, overlay);
  return typeof q === 'string' ? q : q.out;
}

/**
 * exactOut's quote with the worst candidate's venue fee too (PHASE3_DESIGN s.18.7, P50): the one pricing the fill, T1's
 * quote and safety/cost.ts's cost rule share (cost.ts takes it injected, as its Pricer). The fee is the fill's rule: a
 * buy's, what did not reach the venue's reserve (capped at the budget); a sell's, the SOL the fee cost it.
 */
export function exactQuote(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay): Quote | 'curve-complete' | 'bad-reserves' {
  if (side !== 'buy' && side !== 'sell') {
    throw new PaperModelError('not-a-swap', 'a quote is of a buy or a sell');
  }
  if (!isU64(amount)) {
    throw new PaperModelError('bad-plan', 'a quote needs a u64 amount');
  }
  const ov = checkedOverlay(overlay);
  const known = readOf(read);
  const r = pricedRead(known, { venue: known.venue, pool: known.pool, mint: known.mint });
  if (typeof r === 'string') {
    return r;
  }
  const one = marketAt(r, ov, 1);
  if (typeof one === 'string') {
    return one;
  }
  const p = worstAt(one, candidatesFor(r, ov, one, side, amount), 1, side, amount);
  return typeof p === 'string' ? p : Object.freeze({ out: p.out, venueFee: p.venueFee as Lamports });
}

/**
 * Steps 2 to 7 of s.16.1 at k: the worst candidate on the market at k, then the plan's excess fee as a haircut on the
 * output (doubled in the shadow, at most 9,999), then the competition allowance (doubled in the shadow), rounded down.
 * A sell's venue fee grows by the haircut; a buy's stays what did not reach the venue.
 */
function fillAt(m: Market, sets: readonly FeeParts[], k: CostMultiplier, side: 'buy' | 'sell', amount: bigint, excess: number, competitionBps: number): Priced | 'bad-reserves' {
  const p = worstAt(m, sets, k, side, amount);
  if (typeof p === 'string') {
    return p;
  }
  const haircut = BigInt(Math.min(MAX_FEE_BPS, k * excess));
  const kept = (p.out * (BPS_ONE - haircut)) / BPS_ONE;
  const venueFee = side === 'sell' ? p.venueFee + (p.out - kept) : p.venueFee;
  const competition = BigInt(Math.min(10_000, k * competitionBps));
  return { out: (kept * (BPS_ONE - competition)) / BPS_ONE, venueFee };
}

/**
 * The fill of one attempt on this read (ENGINE_DESIGN s.4; PHASE3_DESIGN s.16.1 steps 1 to 9): the candidate sets
 * (near, or all for a large PumpSwap trade), each priced by the chain's exact rule on the read moved by our overlay
 * (halved in the shadow, every fee part doubled), the worst taken; a sell past what the venue can pay out is no fill;
 * the plan's fee above the highest candidate total comes off the output as a haircut; then the competition allowance.
 * The shadow (k = 2) is then held to the 1x fill on the same read and overlay: out the lower, the venue fee the
 * higher, and a 1x no-fill is a shadow no-fill. 'curve-complete' or 'bad-reserves' is no fill; a read that fails
 * checkedRead is 'bad-reserves'. A read of another pool, mint or venue, a plan that is not paper or not a swap, or a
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
  const r = pricedRead(read, { venue, pool, mint });
  if (typeof r === 'string') {
    return r;
  }
  const one = marketAt(r, ov, 1);
  if (typeof one === 'string') {
    return one;
  }
  const sets = candidatesFor(r, ov, one, kind, inAmount);
  const excess = Math.max(0, feeBps - highestTotal(sets));
  const at1 = fillAt(one, sets, 1, kind, inAmount, excess, m.competitionBps);
  if (typeof at1 === 'string' || m.costMultiplier === 1) {
    return typeof at1 === 'string' ? at1 : Object.freeze({ out: at1.out, venueFee: at1.venueFee as Lamports });
  }
  const two = marketAt(r, ov, 2);
  if (typeof two === 'string') {
    return two;
  }
  const at2 = fillAt(two, sets, 2, kind, inAmount, excess, m.competitionBps);
  if (typeof at2 === 'string') {
    return at2;
  }
  // held to the 1x fill on the same read (s.16.1 step 8): never better, whatever the exact-in rules do with doubled parts
  return Object.freeze({
    out: at2.out < at1.out ? at2.out : at1.out,
    venueFee: (at2.venueFee > at1.venueFee ? at2.venueFee : at1.venueFee) as Lamports,
  });
}
