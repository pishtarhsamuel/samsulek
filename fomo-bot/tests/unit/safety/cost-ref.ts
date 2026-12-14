// An independent reference for safety/cost.ts, step 3e-1 (PHASE3_DESIGN s.18.1's cost block, s.18.7: costAt steps 1
// to 8, poolCost, smallestPassing; RISK_POLICY s.5), written by the test-engineer from the design text alone, before
// the code exists (D14). It imports nothing from src/: the HARD_CAPS numbers it uses are restated from the text
// (cost.test.ts pins them equal to config/caps.ts), and the only pricing it knows is the one a caller hands it, as
// cost.ts takes an injected Pricer (P50). Plain bigint and number.
//
// The readings of the text this reference encodes (each is also named where cost.test.ts tests it):
// - R1, the steps run in their order and the first that fails answers: step 1's bad-input, then step 2's
//   kept-rent-unknown or bad-input, then step 3's no-quote;
// - R2, a throwing read of an input (a getter, a proxy) is a bad input of that step: no export throws (s.18.1);
// - R3, costAt checks the read only through the pricer: step 1 does not list it, so a read the pricer refuses, or
//   throws on, is no-quote;
// - R4, "an answer that is not two u64 bigints" is checked on both answers: each must be an object whose `out` and
//   `venueFee` are bigints from 0 to 2^64 - 1 (the sell's venueFee too, though the cost does not use it);
// - R5, poolCost reads `read.quoteReserve`; one that cannot be read as a u64 bigint is bad-input (s.18.1: a hostile
//   input gives the export's 'internal' result, and poolCost's is bad-input).
// - R10, a total above 2^64 - 1 (reachable only with s or the kept rent near 2^64, never at poolCost's sizes with a
//   kept rent below 2^64 - 10^8): the parts are Lamports, and the text does not say what costAt answers when their sum
//   leaves the u64 range. The reference computes the exact sums; `refOverflows` marks such a result, and the tests
//   accept there either that exact result or bad-input (never a throw). poolCost's atMax and why at such an M are
//   'open' accordingly (none of those sizes can pass: their costBps is far above any rule).

export const U64_MAX = (1n << 64n) - 1n;
const D = 10_000n;

/** The HARD_CAPS numbers s.18.7 names, restated from its text. */
export const REF = Object.freeze({
  floor: 10_000_000n, // HARD minTradeFloorLamports
  position: 60_000_000n, // HARD positionLamports
  poolShareBps: 50n, // HARD poolShareBps
  pFailMinBps: 2_000, // HARD paperPFailMinBps
  ruleMaxBps: 500, // HARD costRuleBps
  baseFeePerSignature: 5_000n,
  signaturesPerLeg: 1n,
  cuLimit: 300_000n, // HARD cuLimit
  buyCuPrice: 200_000n, // HARD cuPriceMicroLamports
  sellCuPrice: 400_000n, // HARD exitCuPriceMicroLamports
  largestTip: 5_000n, // the largest of HARD tipLamports
  slippageBpsPerLeg: 100n,
  rentShareBps: 1_000n,
});

export const ceilDiv = (a: bigint, d: bigint): bigint => (a + d - 1n) / d;
export const isU64 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;

/** Step 5's attempt: 5,000 x 1 signature + ceil(cuLimit x the leg's CU price / 10^6) + the largest tip. */
export function refAttempt(side: 'buy' | 'sell'): bigint {
  const price = side === 'buy' ? REF.buyCuPrice : REF.sellCuPrice;
  return REF.baseFeePerSignature * REF.signaturesPerLeg + ceilDiv(REF.cuLimit * price, 1_000_000n) + REF.largestTip;
}

/** Step 5 for one leg at p (already raised): ceil(attempt x 10,000 / (10,000 - p)). */
export const refLegNetwork = (side: 'buy' | 'sell', p: number): bigint => ceilDiv(refAttempt(side) * D, D - BigInt(p));

/** Step 4: ceil(s x 100 / 10,000) per leg, both legs on s. */
export const refSlippage = (s: bigint): bigint => 2n * ceilDiv(s * REF.slippageBpsPerLeg, D);

/** Step 6: ceil(rent x 1,000 / 10,000). */
export const refRentShare = (rent: bigint): bigint => ceilDiv(rent * REF.rentShareBps, D);

export interface RefOverlay {
  readonly quoteAdded: bigint;
  readonly quoteRemoved: bigint;
  readonly tokensRemoved: bigint;
  readonly tokensAdded: bigint;
}
export const ZERO_OVERLAY: RefOverlay = Object.freeze({ quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });

/** The landed buy's overlay (overlayOf's rule for one buy): s - fb in, t out. */
export const buyOverlay = (s: bigint, t: bigint, fb: bigint): RefOverlay => Object.freeze({ quoteAdded: s - fb, quoteRemoved: 0n, tokensRemoved: t, tokensAdded: 0n });

/** What the reference calls: a Pricer's shape, any read. */
export interface RefPricer {
  exactQuote(side: 'buy' | 'sell', amount: bigint, read: never, overlay: RefOverlay): unknown;
}

export interface RefRoundTrip {
  readonly tokens: bigint;
  readonly buyVenueFee: bigint;
  readonly net: bigint;
}

/** One answer read as R4 asks: two u64 bigints, else null. */
function pairOf(answer: unknown): { readonly out: bigint; readonly venueFee: bigint } | null {
  if (typeof answer !== 'object' || answer === null) {
    return null;
  }
  const { out, venueFee } = answer as Record<string, unknown>;
  return isU64(out) && isU64(venueFee) ? { out, venueFee } : null;
}

/**
 * Step 3 through a pricer: the buy at the zero overlay; t = 0, fb above s or no pair is no-quote; the sell of t at
 * the landed buy's overlay; its out is n. Anything that throws is no-quote.
 */
export function refRoundTripVia(pricer: RefPricer, read: unknown, s: bigint): RefRoundTrip | 'no-quote' {
  try {
    const buy = pairOf(pricer.exactQuote('buy', s, read as never, ZERO_OVERLAY));
    if (buy === null || buy.out === 0n || buy.venueFee > s) {
      return 'no-quote';
    }
    const sell = pairOf(pricer.exactQuote('sell', buy.out, read as never, buyOverlay(s, buy.out, buy.venueFee)));
    if (sell === null) {
      return 'no-quote';
    }
    return { tokens: buy.out, buyVenueFee: buy.venueFee, net: sell.out };
  } catch {
    return 'no-quote';
  }
}

export interface RefParts {
  readonly venueLoss: bigint;
  readonly slippage: bigint;
  readonly network: bigint;
  readonly rentShare: bigint;
  readonly keptRent: bigint;
  readonly total: bigint;
}
export type RefCost =
  | { readonly ok: true; readonly costBps: number; readonly passes: boolean; readonly parts: RefParts }
  | { readonly ok: false; readonly why: 'no-quote' | 'kept-rent-unknown' | 'bad-input' };

/** Steps 4 to 8 for a size and its round trip, with p and the rule as step 1 makes them. */
export function refCostOf(s: bigint, rt: RefRoundTrip, pFailBps: number, costRuleBps: number, rent: bigint, keptRent: bigint): RefCost {
  const p = Math.max(pFailBps, REF.pFailMinBps);
  const rule = Math.min(costRuleBps, REF.ruleMaxBps);
  const venueLoss = s > rt.net ? s - rt.net : 0n;
  const slippage = refSlippage(s);
  const network = refLegNetwork('buy', p) + refLegNetwork('sell', p);
  const rentShare = refRentShare(rent);
  const total = venueLoss + slippage + network + rentShare + keptRent;
  const costBps = Number(ceilDiv(D * total, s));
  return { ok: true, costBps, passes: costBps <= rule, parts: { venueLoss, slippage, network, rentShare, keptRent, total } };
}

/** R10: an ok result whose total leaves the u64 range; there the code may answer it exactly or bad-input. */
export const refOverflows = (r: RefCost): boolean => r.ok && r.parts.total > U64_MAX;

/**
 * costAt by the text: step 1 (s a u64 above 0; pFailBps an integer 0..9,999; costRuleBps an integer; rent a u64;
 * pricer an object whose exactQuote is a function), step 2 (kept rent null: kept-rent-unknown; not a u64:
 * bad-input), step 3 through `pricer` (by default the input's own), then steps 4 to 8. R1 to R4.
 */
export function refCostAt(read: unknown, s: unknown, i: unknown, pricer?: RefPricer): RefCost {
  let fields: { pFailBps: unknown; costRuleBps: unknown; tokenAccountRent: unknown; pricer: unknown; keptRentLamports: unknown; exactQuote: unknown };
  try {
    if (typeof i !== 'object' || i === null) {
      return { ok: false, why: 'bad-input' };
    }
    const { pFailBps, costRuleBps, tokenAccountRent, pricer: given, keptRentLamports } = i as Record<string, unknown>;
    const exactQuote = typeof given === 'object' && given !== null ? (given as Record<string, unknown>)['exactQuote'] : undefined;
    fields = { pFailBps, costRuleBps, tokenAccountRent, pricer: given, keptRentLamports, exactQuote };
  } catch {
    return { ok: false, why: 'bad-input' };
  }
  const { pFailBps, costRuleBps, tokenAccountRent, keptRentLamports, exactQuote } = fields;
  const step1 =
    isU64(s) &&
    s > 0n &&
    typeof pFailBps === 'number' &&
    Number.isInteger(pFailBps) &&
    pFailBps >= 0 &&
    pFailBps <= 9_999 &&
    typeof costRuleBps === 'number' &&
    Number.isInteger(costRuleBps) &&
    isU64(tokenAccountRent) &&
    typeof exactQuote === 'function';
  if (!step1) {
    return { ok: false, why: 'bad-input' };
  }
  if (keptRentLamports === null) {
    return { ok: false, why: 'kept-rent-unknown' };
  }
  if (!isU64(keptRentLamports)) {
    return { ok: false, why: 'bad-input' };
  }
  const rt = refRoundTripVia(pricer ?? (fields.pricer as RefPricer), read, s);
  if (rt === 'no-quote') {
    return { ok: false, why: 'no-quote' };
  }
  return refCostOf(s, rt, pFailBps, costRuleBps, tokenAccountRent, keptRentLamports);
}

/** s.18.7's smallestPassing, exactly as written (doubling from floor, clamped to cap; then binary). */
export function refSmallestPassing(pass: (s: bigint) => boolean, floor: bigint, cap: bigint): bigint | null {
  if (floor > cap) {
    return null;
  }
  let hi = floor;
  let lo: bigint | null = null;
  while (!pass(hi)) {
    if (hi === cap) {
      return null;
    }
    lo = hi;
    hi = 2n * hi < cap ? 2n * hi : cap;
  }
  if (lo === null) {
    return hi;
  }
  let low: bigint = lo;
  while (hi - low > 1n) {
    const mid: bigint = low + (hi - low) / 2n;
    if (pass(mid)) {
      hi = mid;
    } else {
      low = mid;
    }
  }
  return hi;
}

/** The doubling points of [floor, cap]: floor, 2 floor, 4 floor, ... while below cap, then cap. floor >= 1. */
export function doublingPoints(floor: bigint, cap: bigint): bigint[] {
  const out: bigint[] = [];
  if (floor > cap) {
    return out;
  }
  let hi = floor;
  out.push(hi);
  while (hi !== cap) {
    hi = 2n * hi < cap ? 2n * hi : cap;
    out.push(hi);
  }
  return out;
}

export type RefWhy = 'none-passes' | 'no-quote' | 'kept-rent-unknown' | 'pool-too-small' | 'bad-input';
export interface RefPoolCost {
  readonly poolMinTrade: bigint | null;
  readonly atMin: number | null;
  /** 'open' where the text leaves it open (pool-too-small: whether costAt at M is still asked; R10 at M). */
  readonly atMax: number | null | 'open';
  /** 'open' where the text gives none (R5: an unreadable quoteReserve has no M). */
  readonly maxSize: bigint | 'open';
  /** 'open-r10': costAt at M overflows (R10), so 'none-passes' (its exact answer) or 'bad-input'. */
  readonly why: RefWhy | null | 'open-r10';
}

/** M = min(HARD positionLamports, floor(2 x quoteReserve x HARD poolShareBps / 10,000)): quoteReserve, never effectiveQuote. */
export const refMaxSize = (quoteReserve: bigint): bigint => {
  const share = (2n * quoteReserve * REF.poolShareBps) / D;
  return share < REF.position ? share : REF.position;
};

/**
 * poolCost by the text, with costAt given as `at` (memoised: one answer per size). R5 for the read. atMin is costAt's
 * costBps at poolMinTrade; atMax its costBps at M, null when not ok; why null exactly with a minimum.
 */
export function refPoolCost(read: unknown, at: (s: bigint) => RefCost): RefPoolCost {
  let q: unknown;
  try {
    q = (read as { readonly quoteReserve: unknown }).quoteReserve;
  } catch {
    q = undefined;
  }
  if (!isU64(q)) {
    return { poolMinTrade: null, atMin: null, atMax: null, maxSize: 'open', why: 'bad-input' };
  }
  const m = refMaxSize(q);
  if (m < REF.floor) {
    return { poolMinTrade: null, atMin: null, atMax: 'open', maxSize: m, why: 'pool-too-small' };
  }
  const seen = new Map<bigint, RefCost>();
  const c = (s: bigint): RefCost => {
    const known = seen.get(s);
    if (known !== undefined) {
      return known;
    }
    const r = at(s);
    seen.set(s, r);
    return r;
  };
  const min = refSmallestPassing((s) => {
    const r = c(s);
    return r.ok && r.passes;
  }, REF.floor, m);
  const top = c(m);
  const open = refOverflows(top);
  const atMax = open ? 'open' : top.ok ? top.costBps : null;
  if (min === null) {
    return { poolMinTrade: null, atMin: null, atMax, maxSize: m, why: open ? 'open-r10' : top.ok ? 'none-passes' : top.why };
  }
  const low = c(min);
  return { poolMinTrade: min, atMin: low.ok ? low.costBps : null, atMax, maxSize: m, why: null };
}
