// Quote math for the supported venues: the chain's exact rules (PHASE3_DESIGN s.16.1, from VERIFIED_FACTS s.13,
// where every rule matched every replayed mainnet trade), integer math only, every fee part rounded up on its own
// as the programs do, so a quote or paper fill is never better for the bot than the chain. Constant-product pools
// (PumpSwap) price on the effective quote reserve; the pump.fun bonding curve on virtual reserves. Plus the slippage
// floor and the market-cap fee tiers.
import {
  AmountError,
  BPS_DENOMINATOR,
  U64_MAX,
  bps,
  ceilDiv,
  floorDiv,
  lamports,
  mulDivFloor,
  tokenUnits,
  type Bps,
  type Lamports,
  type TokenUnits,
} from '../core/units.ts';

function positive(what: string, value: bigint): bigint {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new AmountError(`${what} must be a positive bigint, got ${typeof value === 'bigint' ? value : typeof value}`);
  }
  return value;
}

function nonNegative(what: string, value: bigint): bigint {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new AmountError(`${what} must be a non-negative bigint, got ${typeof value === 'bigint' ? value : typeof value}`);
  }
  return value;
}

/** The least output a swap may accept: floor(expected x (1 - slippage / 10_000)). */
export function minOut(expectedOut: bigint, slippage: Bps): bigint {
  const expected = nonNegative('expectedOut', expectedOut);
  return mulDivFloor(expected, BPS_DENOMINATOR - BigInt(bps(slippage)), BPS_DENOMINATOR);
}

// ---------------------------------------------------------------- pump.fun bonding curve

export class CurveCompleteError extends Error {
  constructor() {
    super('the bonding curve is complete: the token now trades on another pool');
    this.name = 'CurveCompleteError';
  }
}

export interface CurveState {
  readonly virtualQuote: Lamports;
  readonly virtualToken: TokenUnits;
  readonly realToken: TokenUnits;
  readonly complete: boolean;
}

/**
 * Validates a decoded curve account (fail closed on anything inconsistent). Each field is read once, so the frozen
 * copy holds exactly what was checked (review AH re-check, security N1).
 */
export function curveState(state: CurveState): CurveState {
  const { virtualQuote: vq, virtualToken: vt, realToken: rt, complete } = state; // each read once
  const virtualQuote = lamports(positive('virtualQuote', vq));
  const virtualToken = tokenUnits(positive('virtualToken', vt));
  const realToken = tokenUnits(nonNegative('realToken', rt));
  if (realToken > virtualToken) {
    throw new AmountError(`realToken (${realToken}) cannot exceed virtualToken (${virtualToken})`);
  }
  if (typeof complete !== 'boolean') {
    throw new AmountError(`complete must be a boolean, got ${typeof complete}`);
  }
  return Object.freeze({ virtualQuote, virtualToken, realToken, complete });
}

// ---------------------------------------------------------------- the chain's exact rules (3c-1)
// PHASE3_DESIGN s.16.1, from VERIFIED_FACTS s.13 (U26: every rule exact on every replayed trade). The fee comes as
// parts, each rounded up on its own, as the programs do; never as one total (one ceiling on the sum can be 1 below
// the chain's, which favours the bot). Exact-in buys are not monotone in a part (s.16.1 reason 1): callers price
// every candidate set and take the worst.

/** One fee set: lp, protocol (any block 0 tax included, one ceiling with it) and creator, in bps. */
export interface FeeParts {
  readonly lpBps: Bps;
  readonly protocolBps: Bps;
  readonly creatorBps: Bps;
}

/** A sell: gross out of the venue, the fee on it, and net = gross - fee to the seller. */
export interface SellResult {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
}

/** An exact-in buy: tokens out, the fee, and spent = the venue's debit (never above the budget). */
export interface BuyResult {
  readonly out: bigint;
  readonly fee: bigint;
  readonly spent: bigint;
}

function u64In(what: string, value: bigint): bigint {
  const v = nonNegative(what, value);
  if (v > U64_MAX) {
    throw new AmountError(`${what} must fit in a u64, got ${v}`);
  }
  return v;
}

function reserveIn(what: string, value: bigint): bigint {
  const v = positive(what, value);
  if (v > U64_MAX) {
    throw new AmountError(`${what} must fit in a u64, got ${v}`);
  }
  return v;
}

/** The parts as bigints, each a whole number of bps, their total below 100%. Each field is read once. */
function partsOf(f: FeeParts): readonly [bigint, bigint, bigint] {
  const { lpBps, protocolBps, creatorBps } = f; // each read once
  const lp = BigInt(bps(lpBps));
  const protocol = BigInt(bps(protocolBps));
  const creator = BigInt(bps(creatorBps));
  if (lp + protocol + creator >= BPS_DENOMINATOR) {
    throw new AmountError(`the fee parts must total below 100%, got ${lp + protocol + creator} bps`);
  }
  return [lp, protocol, creator];
}

/** A curve has no lp fee: its rounding of one is unverified, so a set with lp above 0 is refused. */
function curveParts(f: FeeParts): readonly [bigint, bigint] {
  const [lp, protocol, creator] = partsOf(f);
  if (lp !== 0n) {
    throw new AmountError(`a bonding curve has no lp fee, got ${lp} bps`);
  }
  return [protocol, creator];
}

function ceilParts(amount: bigint, parts: readonly bigint[]): bigint {
  let fee = 0n;
  for (const rate of parts) {
    fee += ceilDiv(amount * rate, BPS_DENOMINATOR);
  }
  return fee;
}

/** The fee the chain takes on an amount: each part rounded up on its own, then summed. */
export function partFees(amount: bigint, f: FeeParts): bigint {
  return ceilParts(u64In('amount', amount), partsOf(f));
}

/** A curve sell (s.13): gross = floor(t x vq / (vt + t)); protocol and creator fees each rounded up, from the output. */
export function curveSellExact(state: CurveState, tokensIn: TokenUnits, f: FeeParts): SellResult {
  const s = curveState(state);
  if (s.complete) {
    throw new CurveCompleteError();
  }
  const t = u64In('tokensIn', tokensIn);
  const parts = curveParts(f);
  const gross = (t * s.virtualQuote) / (s.virtualToken + t);
  const all = ceilParts(gross, parts);
  const fee = all < gross ? all : gross; // the chain cannot pay out less than 0: a dust sale nets 0 here
  return Object.freeze({ gross, fee, net: gross - fee });
}

/**
 * A curve buy with an exact quote budget (s.13): net = floor((budget - 1) x D / (D + protocol + creator)); the parts
 * rounded up on net; the curve gets c = budget - fee; tokens = floor((c - 1) x vt / (vq + c - 1)), at most the real
 * tokens. The whole budget is spent.
 */
export function curveBuyExactQuoteIn(state: CurveState, budget: Lamports, f: FeeParts): BuyResult {
  const s = curveState(state);
  if (s.complete) {
    throw new CurveCompleteError();
  }
  const b = u64In('budget', budget);
  const [protocol, creator] = curveParts(f);
  if (b === 0n) {
    return Object.freeze({ out: 0n, fee: 0n, spent: 0n });
  }
  const net = ((b - 1n) * BPS_DENOMINATOR) / (BPS_DENOMINATOR + protocol + creator);
  const fee = ceilParts(net, [protocol, creator]);
  const c = b - fee;
  const raw = c <= 1n ? 0n : ((c - 1n) * s.virtualToken) / (s.virtualQuote + c - 1n);
  return Object.freeze({ out: raw < s.realToken ? raw : s.realToken, fee, spent: b });
}

/** A PumpSwap sell (s.13): gross = floor(Q x b / (B + b)); lp, protocol and creator each rounded up, from the OUTPUT. */
export function swapSellExact(quoteReserve: bigint, baseReserve: bigint, baseIn: bigint, f: FeeParts): SellResult {
  const q = reserveIn('quoteReserve', quoteReserve);
  const base = reserveIn('baseReserve', baseReserve);
  const b = u64In('baseIn', baseIn);
  const parts = partsOf(f);
  const gross = (q * b) / (base + b);
  const all = ceilParts(gross, parts);
  const fee = all < gross ? all : gross; // the chain cannot pay out less than 0: a dust sale nets 0 here
  return Object.freeze({ gross, fee, net: gross - fee });
}

/**
 * A PumpSwap buy with an exact quote budget (s.13): net0 = floor(budget x D / (D + lp + protocol + creator)); the
 * parts rounded up on net0; net = net0 less any excess of net0 + fee over the budget; out = floor(B x (net - 1) /
 * (Q + net - 1)); the venue's debit is net + fee.
 */
export function swapBuyExactQuoteIn(quoteReserve: bigint, baseReserve: bigint, budget: bigint, f: FeeParts): BuyResult {
  const q = reserveIn('quoteReserve', quoteReserve);
  const base = reserveIn('baseReserve', baseReserve);
  const b = u64In('budget', budget);
  const parts = partsOf(f);
  const [lp, protocol, creator] = parts;
  const net0 = (b * BPS_DENOMINATOR) / (BPS_DENOMINATOR + lp + protocol + creator);
  const fee = ceilParts(net0, parts);
  const excess = net0 + fee - b;
  const net = excess > 0n ? net0 - excess : net0;
  const out = net <= 1n ? 0n : (base * (net - 1n)) / (q + net - 1n);
  return Object.freeze({ out, fee, spent: net + fee });
}

// ---------------------------------------------------------------- market-cap fee tiers

export interface FeeTier {
  readonly thresholdLamports: Lamports; // the tier applies from this market cap upwards
  readonly lpBps: Bps;
  readonly protocolBps: Bps;
  readonly creatorBps: Bps;
}

/** The tier's total fee. Each part is checked on its own, so a negative or fractional part cannot hide in a valid sum. */
export function totalFeeBps(tier: FeeTier): number {
  return bps(tier.lpBps) + bps(tier.protocolBps) + bps(tier.creatorBps);
}

/**
 * The tier for a market cap: the last one whose threshold is at or below it. The table must start
 * at 0, increase strictly, and every total must stay below 100%; anything else throws (fail closed).
 */
export function selectFeeTier(tiers: readonly FeeTier[], marketCap: bigint): FeeTier {
  const cap = nonNegative('marketCap', marketCap);
  const first = tiers[0];
  if (first === undefined) {
    throw new AmountError('fee tier table is empty');
  }
  if (first.thresholdLamports !== 0n) {
    throw new AmountError('fee tier table must start at 0');
  }
  let chosen = first;
  let previous = -1n;
  for (const tier of tiers) {
    const threshold = lamports(tier.thresholdLamports);
    if (threshold <= previous) {
      throw new AmountError('fee tier thresholds must be strictly increasing');
    }
    const total = totalFeeBps(tier);
    if (total >= 10_000) {
      throw new AmountError(`fee tier total must be below 100%, got ${total} bps`);
    }
    previous = threshold;
    if (threshold <= cap) {
      chosen = tier;
    }
  }
  return chosen;
}

/**
 * Market cap in lamports: quoteReserve x totalSupply / tokenReserve, rounded DOWN. Fees fall as
 * the market cap rises, so rounding down picks the higher (pessimistic) fee at a tier boundary.
 */
export function marketCapLamports(quoteReserve: bigint, tokenReserve: bigint, totalSupply: bigint): bigint {
  return floorDiv(nonNegative('quoteReserve', quoteReserve) * nonNegative('totalSupply', totalSupply), positive('tokenReserve', tokenReserve));
}
