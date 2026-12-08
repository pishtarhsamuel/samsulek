// A test-only statement of the paper fill (PHASE3_DESIGN s.16.1, steps 1 to 8), written from the design's text and
// priced with the reference of the chain's rules (tests/reference/venue-chain.ts). It imports nothing from src/, so
// the paper model is checked against an independent reading of the design, not against itself. Plain bigint; the
// read is one checkedRead has passed (each part a whole number of bps, totals at most 4,999, near inside all).
//
// The steps, as written here:
// 1. candidates: near; on a pool (not a curve), all when 100 x (quoteAdded + quoteRemoved + the trade's quote) is
//    above the READ's effective quote. The trade's quote: a buy's budget; a sell's gross on the 1x reserves after the
//    overlay (fee-independent).
// 2. reserves: the read moved by the overlay, then halved in the shadow (k = 2). A reserve at or below 0, or above
//    a u64, gives no fill. A curve prices on its virtual reserves, capped at its real tokens (moved alike; below 0:
//    no fill); a complete curve is 'curve-complete'. A pool prices on its effective quote Q and its token reserve.
// 3. each candidate priced by the chain's rule with every part times k; the worst taken: the fewest tokens (buy),
//    the least net (sell); on a tie the larger fee.
// 4. payout cap: a sell whose gross (at k) passes the read's quoteReserve after the overlay (halved at k = 2) is no
//    fill. A venue with nothing payable (0 or less after the overlay) pays nothing: no sell (the stricter reading).
// 5. haircut: excess = max(0, plan fee - the highest total among the candidates used); out' = floor(out x (D - h)
//    / D), h = min(9,999, k x excess). A sell's venue fee is gross - net'.
// 6. competition: floor(out' x (D - c) / D), c = min(10,000, k x competition).
// 7. venue fee: a buy's is budget - net (what did not reach the venue: its part fees and any unspent remainder),
//    never above the budget; a sell's is gross - net'.
// 8. the shadow (k = 2) held to the 1x fill on the same read and overlay: out the lower, the fee the higher; a 1x
//    no-fill is a shadow no-fill.
import { refCurveBuyExactQuoteIn, refCurveSell, refSwapBuyExactQuoteIn, refSwapSell } from '../../reference/venue-chain.ts';

const D = 10_000n;
const U64 = (1n << 64n) - 1n;

export interface OracleSet {
  readonly lpBps: number;
  readonly protocolBps: number;
  readonly creatorBps: number;
}

export interface OracleCurve {
  readonly virtualQuote: bigint;
  readonly virtualToken: bigint;
  readonly realToken: bigint;
  readonly complete: boolean;
}

export interface OracleRead {
  readonly venue: string;
  readonly quoteReserve: bigint;
  readonly effectiveQuote: bigint | null;
  readonly tokenReserve: bigint;
  readonly fees: { readonly near: readonly OracleSet[]; readonly all: readonly OracleSet[] };
  readonly curve: OracleCurve | null;
}

export interface OracleOverlay {
  readonly quoteAdded: bigint;
  readonly quoteRemoved: bigint;
  readonly tokensRemoved: bigint;
  readonly tokensAdded: bigint;
}

export type OracleFill = { readonly out: bigint; readonly venueFee: bigint } | 'curve-complete' | 'bad-reserves';

interface Market {
  readonly curve: { readonly vq: bigint; readonly vt: bigint; readonly real: bigint } | null;
  readonly q: bigint;
  readonly base: bigint;
  readonly payable: bigint | null;
}

const total = (f: OracleSet): number => f.lpBps + f.protocolBps + f.creatorBps;

/** The highest total among the sets. */
export function highestTotal(sets: readonly OracleSet[]): number {
  return sets.reduce((top, f) => Math.max(top, total(f)), 0);
}

/** A reserve after the overlay at k: positive and within a u64, else null. */
function after(base: bigint, add: bigint, remove: bigint, k: bigint): bigint | null {
  const moved = base + add - remove;
  if (moved <= 0n) {
    return null;
  }
  const v = moved / k;
  return v > 0n && v <= U64 ? v : null;
}

/** Step 2 at k. */
export function marketOf(read: OracleRead, ov: OracleOverlay, k: 1 | 2): Market | 'curve-complete' | 'bad-reserves' {
  const kk = BigInt(k);
  const payable = after(read.quoteReserve, ov.quoteAdded, ov.quoteRemoved, kk);
  if (read.venue === 'pump-curve') {
    const c = read.curve;
    if (c === null) {
      return 'bad-reserves';
    }
    if (c.complete) {
      return 'curve-complete';
    }
    const vq = after(c.virtualQuote, ov.quoteAdded, ov.quoteRemoved, kk);
    const vt = after(c.virtualToken, ov.tokensAdded, ov.tokensRemoved, kk);
    const realMoved = c.realToken + ov.tokensAdded - ov.tokensRemoved;
    if (vq === null || vt === null || realMoved < 0n) {
      return 'bad-reserves';
    }
    return { curve: { vq, vt, real: realMoved / kk }, q: 0n, base: 0n, payable };
  }
  if (read.curve !== null || read.effectiveQuote === null) {
    return 'bad-reserves';
  }
  const q = after(read.effectiveQuote, ov.quoteAdded, ov.quoteRemoved, kk);
  const base = after(read.tokenReserve, ov.tokensAdded, ov.tokensRemoved, kk);
  if (q === null || base === null) {
    return 'bad-reserves';
  }
  return { curve: null, q, base, payable };
}

/** A sell's gross on a market (the fee comes off the output on both venues, so the gross is the same at any fee). */
export function grossOn(m: Market, tokens: bigint): bigint {
  return m.curve !== null ? refCurveSell(m.curve.vq, m.curve.vt, tokens, 0n, 0n).gross : refSwapSell(m.q, m.base, tokens, 0n, 0n, 0n).gross;
}

/** Step 1: the candidates used for this trade. */
export function candidatesOf(read: OracleRead, ov: OracleOverlay, side: 'buy' | 'sell', amount: bigint): readonly OracleSet[] | 'curve-complete' | 'bad-reserves' {
  if (read.venue === 'pump-curve' || read.effectiveQuote === null) {
    return read.fees.near;
  }
  let tradeQuote = amount;
  if (side === 'sell') {
    const one = marketOf(read, ov, 1);
    if (typeof one === 'string') {
      return one;
    }
    tradeQuote = grossOn(one, amount);
  }
  const moved = ov.quoteAdded + ov.quoteRemoved + tradeQuote;
  return moved * 100n > read.effectiveQuote ? read.fees.all : read.fees.near;
}

/** One candidate priced by the chain's rule at k (each part times k): out, and the venue fee. */
export function priceOne(m: Market, f: OracleSet, k: 1 | 2, side: 'buy' | 'sell', amount: bigint): { readonly out: bigint; readonly venueFee: bigint } {
  const kk = BigInt(k);
  const lp = BigInt(f.lpBps) * kk;
  const pr = BigInt(f.protocolBps) * kk;
  const cr = BigInt(f.creatorBps) * kk;
  if (side === 'sell') {
    const s = m.curve !== null ? refCurveSell(m.curve.vq, m.curve.vt, amount, pr, cr) : refSwapSell(m.q, m.base, amount, lp, pr, cr);
    return { out: s.net, venueFee: s.fee };
  }
  const b = m.curve !== null ? refCurveBuyExactQuoteIn(m.curve.vq, m.curve.vt, m.curve.real, amount, pr, cr) : refSwapBuyExactQuoteIn(m.q, m.base, amount, lp, pr, cr);
  const fee = amount - b.spent + b.fee;
  return { out: b.out, venueFee: fee < amount ? fee : amount };
}

/** Steps 2 to 7 at k. */
export function fillAtK(
  read: OracleRead,
  ov: OracleOverlay,
  sets: readonly OracleSet[],
  k: 1 | 2,
  side: 'buy' | 'sell',
  amount: bigint,
  planFeeBps: number,
  competitionBps: number,
): OracleFill {
  const m = marketOf(read, ov, k);
  if (typeof m === 'string') {
    return m;
  }
  if (side === 'sell' && (m.payable === null || grossOn(m, amount) > m.payable)) {
    return 'bad-reserves';
  }
  let worst: { out: bigint; venueFee: bigint } | null = null;
  for (const f of sets) {
    const p = priceOne(m, f, k, side, amount);
    if (worst === null || p.out < worst.out || (p.out === worst.out && p.venueFee > worst.venueFee)) {
      worst = p;
    }
  }
  if (worst === null) {
    throw new Error('the oracle needs at least one set');
  }
  const excess = Math.max(0, planFeeBps - highestTotal(sets));
  const h = BigInt(Math.min(9_999, k * excess));
  const kept = (worst.out * (D - h)) / D;
  const venueFee = side === 'sell' ? worst.venueFee + (worst.out - kept) : worst.venueFee;
  const c = BigInt(Math.min(10_000, k * competitionBps));
  return { out: (kept * (D - c)) / D, venueFee };
}

/** The whole fill (steps 1 to 8): the 1x fill, or the shadow held to it. */
export function oracleFill(
  read: OracleRead,
  ov: OracleOverlay,
  side: 'buy' | 'sell',
  amount: bigint,
  planFeeBps: number,
  competitionBps: number,
  k: 1 | 2,
): OracleFill {
  const sets = candidatesOf(read, ov, side, amount);
  if (typeof sets === 'string') {
    return sets;
  }
  const one = fillAtK(read, ov, sets, 1, side, amount, planFeeBps, competitionBps);
  if (typeof one === 'string' || k === 1) {
    return one;
  }
  const two = fillAtK(read, ov, sets, 2, side, amount, planFeeBps, competitionBps);
  if (typeof two === 'string') {
    return two;
  }
  return { out: two.out < one.out ? two.out : one.out, venueFee: two.venueFee > one.venueFee ? two.venueFee : one.venueFee };
}
