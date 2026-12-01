// The planner (docs/ENGINE_DESIGN.md s.2 and s.3; s.10 row 8d): the engine's own market facts and the size
// preview in, an order plan out. Pure: it reads nothing, prices nothing and decides nothing that T1 does not check
// again on its own snapshot (risk/recheck.ts); a plan is untrusted until then. It cannot import risk/ at runtime
// (the architecture rule), so it checks its own inputs and builds every field from them:
// - every quote fact (the slot, the fee, the fee config's slot) and the expected output come from the market the
//   engine made by separate code (review U, risk 2), never from here;
// - the minimum output is the expected output less the slippage, rounded UP, so it is never below what the
//   declared slippage allows (risk compares it exactly);
// - attempts are min(allowed, 3) (review AG second re-check), the CU limit the cap (paper has no simulation), the
//   CU price p75 within the price cap and what the landing-spend cap leaves (unknown p75: the most allowed);
// - an exit sells floor(sellable x fraction / 10,000) (C8), closing the account after it only for the whole
//   holding, the same in the ledger and on chain with nothing in flight; an exiting position (every token sold)
//   gets the account close; nothing to sell is no plan.
// Every cap is held to its hard value too, so a loose config cannot make a looser plan.
import { HARD_CAPS } from '../config/caps.ts';
import { isIdText } from '../core/ids.ts';
import { U64_MAX, type Bps, type Lamports, type MicroLamportsPerCu, type TokenUnits } from '../core/units.ts';
import type { OrderPlan, PlanUrgency, Venue } from '../risk/plan.ts';
import type { ApprovedPool, PlanCaps, QuoteContext } from '../risk/recheck.ts';

export interface BuyPlanInput {
  readonly orderId: string;
  readonly intentId: string;
  readonly positionId: string;
  readonly mint: string;
  /** The pool the safety filter approved. */
  readonly pool: ApprovedPool;
  readonly wallet: string;
  readonly tokenAccount: string;
  /** The size preview (risk's own sizing on a snapshot). */
  readonly inAmount: Lamports;
  /** The engine's own read: the plan carries exactly these. */
  readonly quote: QuoteContext;
  /** The engine's own venue math for inAmount on that read. */
  readonly quotedOut: bigint;
  /** The configured buy slippage; held to the caps. */
  readonly slippageBps: Bps;
  readonly caps: PlanCaps;
  /** The executor's fee source for the pool; null when unknown. */
  readonly p75: MicroLamportsPerCu | null;
  /** The token account's rent, from the cache; never guessed. */
  readonly rent: Lamports;
  /** What the engine allows; the plan asks min(this, 3). */
  readonly attempts: number;
}

export interface ExitPlanInput {
  readonly orderId: string;
  readonly intentId: string;
  readonly positionId: string;
  readonly mint: string;
  readonly pool: ApprovedPool;
  readonly wallet: string;
  readonly tokenAccount: string;
  readonly status: 'open' | 'exiting';
  /** min(ledger, chain) less the tokens in sells not yet settled. */
  readonly sellable: TokenUnits;
  readonly ledgerTokens: TokenUnits;
  readonly chainTokens: TokenUnits;
  readonly fractionBps: Bps;
  readonly urgency: PlanUrgency;
  readonly quote: QuoteContext;
  /** The engine's own venue math for exitSize(sellable, fractionBps) on its read, with our overlay (0 for a close). */
  readonly quotedOut: bigint;
  readonly caps: PlanCaps;
  readonly p75: MicroLamportsPerCu | null;
  readonly costBasis: Lamports;
  readonly attempts: number;
}

export class PlannerError extends Error {
  readonly code: 'bad-input';

  constructor(message: string) {
    super(message);
    this.name = 'PlannerError';
    this.code = 'bad-input';
  }
}

// ---------------------------------------------------------------- checks

const VENUES: readonly Venue[] = ['pump-curve', 'pumpswap', 'raydium-cpmm'];
const URGENCIES: readonly PlanUrgency[] = ['normal', 'protective', 'emergency'];
const MICRO_PER_LAMPORT = 1_000_000n;
const BPS_ONE = 10_000n;
const I63_MAX = (1n << 63n) - 1n;

function fail(what: string): never {
  throw new PlannerError(`planner input ${what}`);
}

function idOf(what: string, v: unknown): string {
  return isIdText(v) ? v : fail(`${what} is not an id`);
}

function u64(what: string, v: unknown): bigint {
  return typeof v === 'bigint' && v >= 0n && v <= U64_MAX ? v : fail(`${what} is not a bigint from 0 to 2^64 - 1`);
}

function slotOf(what: string, v: unknown): bigint {
  return typeof v === 'bigint' && v >= 0n && v <= I63_MAX ? v : fail(`${what} is not a slot`);
}

function bpsOf(what: string, v: unknown, min = 0): Bps {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 10_000 ? (v as Bps) : fail(`${what} is not a whole number of bps from ${min} to 10000`);
}

function whole(what: string, v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : fail(`${what} is not a whole number from 1`);
}

function objectOf<T>(what: string, v: unknown): { readonly [K in keyof T]?: unknown } {
  return typeof v === 'object' && v !== null ? (v as { readonly [K in keyof T]?: unknown }) : fail(`${what} is not an object`);
}

function priceOrNull(what: string, v: unknown): MicroLamportsPerCu | null {
  return v === null ? null : (u64(what, v) as MicroLamportsPerCu);
}

function poolOf(v: unknown): ApprovedPool {
  const { id, venue, quoteMint } = objectOf<ApprovedPool>('pool', v);
  if (!VENUES.includes(venue as Venue)) {
    fail('pool venue is not a known venue');
  }
  return { id: idOf('pool id', id), venue: venue as Venue, quoteMint: idOf('pool quoteMint', quoteMint) };
}

function quoteOf(v: unknown): QuoteContext {
  const { slot, feeBps, feeConfigSlot } = objectOf<QuoteContext>('quote', v);
  return { slot: slotOf('quote slot', slot), feeBps: bpsOf('quote fee', feeBps), feeConfigSlot: slotOf('fee config slot', feeConfigSlot) };
}

interface Caps {
  readonly buySlippage: Bps;
  readonly exitNormal: Bps;
  readonly exitEmergency: Bps;
  readonly cuLimit: number;
  readonly cuPriceBuy: bigint;
  readonly cuPriceExit: bigint;
  readonly landingBuy: Bps;
  readonly landingExit: Bps;
}

const lower = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** The caps, each read once and held to its hard value; the route 'direct' must be allowed (paper's only route). */
function capsOf(v: unknown): Caps {
  const c = objectOf<PlanCaps>('caps', v);
  const routes = c.allowedRoutes;
  if (!Array.isArray(routes) || !routes.includes('direct')) {
    fail('caps do not allow the direct route');
  }
  return {
    buySlippage: Math.min(bpsOf('buy slippage cap', c.buySlippageMaxBps), HARD_CAPS.buySlippageBps) as Bps,
    exitNormal: Math.min(bpsOf('normal exit slippage cap', c.exitSlippageNormalBps), HARD_CAPS.sellSlippageBps) as Bps,
    exitEmergency: Math.min(bpsOf('emergency exit slippage cap', c.exitSlippageEmergencyBps), HARD_CAPS.emergencySellSlippageBps) as Bps,
    cuLimit: Math.min(whole('CU limit cap', c.cuLimitMax), HARD_CAPS.cuLimit),
    cuPriceBuy: lower(u64('buy CU price cap', c.cuPriceMaxBuy), HARD_CAPS.cuPriceMicroLamports),
    cuPriceExit: lower(u64('exit CU price cap', c.cuPriceMaxExit), HARD_CAPS.exitCuPriceMicroLamports),
    landingBuy: Math.min(bpsOf('buy landing cap', c.landingSpendBuyBps), HARD_CAPS.landingSpendBps) as Bps,
    landingExit: Math.min(bpsOf('exit landing cap', c.landingSpendExitBps), HARD_CAPS.exitLandingSpendBps) as Bps,
  };
}

/** expected x (10,000 - slippage) / 10,000, rounded UP: the floor the declared slippage allows, never below it. */
function minOutFor(expected: bigint, slippage: Bps): bigint {
  return (expected * (BPS_ONE - BigInt(slippage)) + BPS_ONE - 1n) / BPS_ONE;
}

// ---------------------------------------------------------------- the CU price

/**
 * The CU price: p75 (unknown: the ceiling), at most the price cap and, when there is a landing cap, the most whose
 * priority fee ceil(price x cuLimit / 10^6) plus the tip stays within it.
 */
export function cuPriceFor(o: {
  readonly p75: MicroLamportsPerCu | null;
  readonly capPrice: MicroLamportsPerCu;
  readonly landingCap: Lamports | null;
  readonly tip: Lamports;
  readonly cuLimit: number;
}): MicroLamportsPerCu {
  const { p75, capPrice, landingCap, tip, cuLimit } = objectOf<typeof o>('price input', o);
  const cap = u64('price cap', capPrice);
  const limit = BigInt(whole('CU limit', cuLimit));
  const tipped = u64('tip', tip);
  let ceiling = cap;
  if (landingCap !== null) {
    const room = u64('landing cap', landingCap);
    ceiling = lower(ceiling, room > tipped ? ((room - tipped) * MICRO_PER_LAMPORT) / limit : 0n);
  }
  const bid = priceOrNull('p75', p75);
  return (bid === null ? ceiling : lower(bid, ceiling)) as MicroLamportsPerCu;
}

// ---------------------------------------------------------------- the plans

const NO_TIP = Object.freeze({ path: 'none' as const, lamports: 0n as Lamports });

function attemptsOf(v: unknown): number {
  return Math.min(whole('attempts', v), HARD_CAPS.exitAttemptsPerWindow);
}

/** A paper buy plan (s.3): the size preview, the engine's quote and output, the caps; frozen. */
export function planBuy(input: BuyPlanInput): OrderPlan {
  const i = objectOf<BuyPlanInput>('buy', input);
  const caps = capsOf(i.caps);
  const pool = poolOf(i.pool);
  const quote = quoteOf(i.quote);
  const inAmount = u64('inAmount', i.inAmount);
  const expectedOut = u64('quotedOut', i.quotedOut);
  const slippage = Math.min(bpsOf('slippage', i.slippageBps), caps.buySlippage) as Bps;
  const cuPrice = cuPriceFor({
    p75: priceOrNull('p75', i.p75),
    capPrice: caps.cuPriceBuy as MicroLamportsPerCu,
    landingCap: ((inAmount * BigInt(caps.landingBuy)) / BPS_ONE) as Lamports,
    tip: NO_TIP.lamports,
    cuLimit: caps.cuLimit,
  });
  return Object.freeze({
    orderId: idOf('orderId', i.orderId),
    intentId: idOf('intentId', i.intentId),
    positionId: idOf('positionId', i.positionId),
    mode: 'paper',
    kind: 'buy',
    urgency: 'normal',
    venue: pool.venue,
    route: 'direct',
    mint: idOf('mint', i.mint),
    pool: pool.id,
    tokenAccount: idOf('tokenAccount', i.tokenAccount),
    wallet: idOf('wallet', i.wallet),
    inAmount,
    expectedOut,
    minOut: minOutFor(expectedOut, slippage),
    slippageBps: slippage,
    feeBps: quote.feeBps,
    feeConfigSlot: quote.feeConfigSlot,
    cuLimit: caps.cuLimit,
    cuPrice,
    tip: NO_TIP,
    rentLamports: u64('rent', i.rent) as Lamports,
    attempts: attemptsOf(i.attempts),
    closeAccountAfter: false,
    quoteSlot: quote.slot,
    lastValidBlockHeight: null,
  } satisfies OrderPlan);
}

/** floor(sellable x fraction / 10,000): the whole holding when the fraction is 10,000 (C8). */
export function exitSize(sellable: TokenUnits, fractionBps: Bps): bigint {
  return (u64('sellable', sellable) * BigInt(bpsOf('fraction', fractionBps, 1))) / BPS_ONE;
}

/**
 * A reduce-only paper plan (s.3): an open position sells exitSize(sellable, fraction), closing the account after
 * it only for its whole agreeing holding; an exiting one closes the account. Null when there is nothing to sell.
 */
export function planExit(input: ExitPlanInput): OrderPlan | null {
  const i = objectOf<ExitPlanInput>('exit', input);
  const caps = capsOf(i.caps);
  const pool = poolOf(i.pool);
  const quote = quoteOf(i.quote);
  const status = i.status;
  if (status !== 'open' && status !== 'exiting') {
    fail('status is not open or exiting');
  }
  const urgency = i.urgency as PlanUrgency;
  if (!URGENCIES.includes(urgency)) {
    fail('urgency is not normal, protective or emergency');
  }
  const ledger = u64('ledgerTokens', i.ledgerTokens);
  const chain = u64('chainTokens', i.chainTokens);
  const sellable = u64('sellable', i.sellable);
  if (sellable > lower(ledger, chain)) {
    fail('sellable is above the holding');
  }
  const fraction = bpsOf('fraction', i.fractionBps, 1);
  const quotedOut = u64('quotedOut', i.quotedOut);
  const costBasis = u64('costBasis', i.costBasis);
  const close = status === 'exiting';
  if (close && (ledger !== 0n || chain !== 0n)) {
    fail('an exiting position holds tokens: every token is sold before the account closes');
  }
  const size = close ? 0n : exitSize(sellable as TokenUnits, fraction);
  if (!close && size === 0n) {
    return null;
  }
  const slippage = urgency === 'normal' ? caps.exitNormal : caps.exitEmergency;
  const expectedOut = close ? 0n : quotedOut;
  const base = quotedOut > costBasis ? quotedOut : costBasis;
  const cuPrice = cuPriceFor({
    p75: priceOrNull('p75', i.p75),
    capPrice: caps.cuPriceExit as MicroLamportsPerCu,
    landingCap: urgency === 'normal' ? ((base * BigInt(caps.landingExit)) / BPS_ONE) as Lamports : null,
    tip: NO_TIP.lamports,
    cuLimit: caps.cuLimit,
  });
  return Object.freeze({
    orderId: idOf('orderId', i.orderId),
    intentId: idOf('intentId', i.intentId),
    positionId: idOf('positionId', i.positionId),
    mode: 'paper',
    kind: close ? 'close-account' : 'sell',
    urgency,
    venue: pool.venue,
    route: 'direct',
    mint: idOf('mint', i.mint),
    pool: pool.id,
    tokenAccount: idOf('tokenAccount', i.tokenAccount),
    wallet: idOf('wallet', i.wallet),
    inAmount: size,
    expectedOut,
    minOut: close ? 0n : minOutFor(expectedOut, slippage),
    slippageBps: slippage,
    feeBps: quote.feeBps,
    feeConfigSlot: quote.feeConfigSlot,
    cuLimit: caps.cuLimit,
    cuPrice,
    tip: NO_TIP,
    rentLamports: 0n as Lamports,
    attempts: attemptsOf(i.attempts),
    // the whole holding: size = ledger is only reached at 10,000 bps (any fraction below sells less)
    closeAccountAfter: !close && size === ledger && ledger === chain,
    quoteSlot: quote.slot,
    lastValidBlockHeight: null,
  } satisfies OrderPlan);
}
