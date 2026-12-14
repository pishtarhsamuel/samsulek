// The cost rule (RISK_POLICY.md s.5; PHASE3_DESIGN s.18.7, step 3e-1): what a round trip of `s` lamports would cost,
// item by item, in bigint lamports with every rounding against us, and the pool's minimum trade (the smallest size at
// or above the hard floor that meets the rule). Pure: no read, no clock. The pricing is injected (P50): production
// wires execution/paper-model.ts's exactQuote, the fill's own pricing, so the fill, T1's quote and this rule can never
// price two ways. Kept rent is the caller's input (COST_RULES.keptRentLamports[venue] in production: null today, so
// every size fails, C93). No export throws, on any input: a hostile input is 'bad-input' or 'no-quote'.
import { HARD_CAPS } from '../config/caps.ts';
import { U64_MAX, ceilDiv, mulDivCeil, type Lamports, type TokenUnits } from '../core/units.ts';
import type { Overlay, PoolRead } from '../execution/paper-model.ts';

/** The cost rule's fixed items (RISK_POLICY s.5; s.18.7). */
export const COST_RULES = Object.freeze({
  /** 1.0% per leg (P), until our own fills are measured. */
  slippageBpsPerLeg: 100,
  /** Token-account rent x 10% (P: the chance the account is never closed). */
  rentShareBps: 1_000,
  baseFeePerSignature: 5_000n,
  signaturesPerLeg: 1,
  /** Rent a venue creates for us and keeps (U36: unknown, so every size fails until C93). */
  keptRentLamports: Object.freeze({ 'pump-curve': null, pumpswap: null }) as Readonly<Record<'pump-curve' | 'pumpswap', Lamports | null>>,
  /** No exit policy in force plans a partial sell or keeps a moonbag (C94); no Jupiter /order route. */
  partialSells: 0,
  moonbagRentLamports: 0n,
  jupiterFeeBps: 0,
});

/** The fill's pricing (execution/paper-model.ts exactQuote): the worst candidate's output and venue fee. */
export interface Pricer {
  exactQuote(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay): { readonly out: bigint; readonly venueFee: bigint } | 'curve-complete' | 'bad-reserves';
}

export interface CostInputs {
  readonly pFailBps: number;
  readonly costRuleBps: number;
  readonly tokenAccountRent: Lamports;
  readonly pricer: Pricer;
  /** Production: COST_RULES.keptRentLamports[read.venue], exactly. */
  readonly keptRentLamports: Lamports | null;
}

export interface CostParts {
  readonly venueLoss: Lamports;
  readonly slippage: Lamports;
  readonly network: Lamports;
  readonly rentShare: Lamports;
  readonly keptRent: Lamports;
  readonly total: Lamports;
}

export type CostAt =
  | { readonly ok: true; readonly costBps: number; readonly passes: boolean; readonly parts: CostParts }
  | { readonly ok: false; readonly why: 'no-quote' | 'kept-rent-unknown' | 'bad-input' };

export interface PoolCost {
  readonly poolMinTrade: Lamports | null;
  readonly atMin: number | null;
  readonly atMax: number | null;
  readonly maxSize: Lamports;
  /** null exactly with a minimum. */
  readonly why: 'none-passes' | 'no-quote' | 'kept-rent-unknown' | 'pool-too-small' | 'bad-input' | null;
}

const BPS = 10_000n;
const MICRO = 1_000_000n;
const ZERO_OVERLAY: Overlay = Object.freeze({ quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });

const isU64 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;

/** The largest tip a plan may pay (HARD_CAPS.tipLamports). */
function maxTip(): bigint {
  let top = 0n;
  for (const t of HARD_CAPS.tipLamports) {
    top = t > top ? t : top;
  }
  return top;
}

/**
 * One attempt of a leg at the hard caps (s.18.7 step 5): the base fee per signature, the priority fee on the hard CU
 * limit at the leg's hard CU price (buy: cuPriceMicroLamports; sell: exitCuPriceMicroLamports) rounded up, and the
 * largest allowed tip. Anything but 'buy' is priced as a sell, the dearer leg (never throws).
 */
export function legAttemptLamports(side: 'buy' | 'sell'): Lamports {
  const price = side === 'buy' ? HARD_CAPS.cuPriceMicroLamports : HARD_CAPS.exitCuPriceMicroLamports;
  const priority = mulDivCeil(BigInt(HARD_CAPS.cuLimit), price, MICRO);
  return (COST_RULES.baseFeePerSignature * BigInt(COST_RULES.signaturesPerLeg) + priority + maxTip()) as Lamports;
}

/** One answer of the pricer, checked: two u64 bigints, each read once; anything else is null. */
function quoteOf(v: unknown): { readonly out: bigint; readonly venueFee: bigint } | null {
  if (typeof v !== 'object' || v === null) {
    return null; // 'curve-complete', 'bad-reserves' or anything else: no quote
  }
  const { out, venueFee } = v as Record<string, unknown>; // each read once
  return isU64(out) && isU64(venueFee) ? { out, venueFee } : null;
}

/**
 * A buy of `size` and an immediate sell of what it got, our own buy in the exit quote (s.18.7 step 3): the buy on the
 * read, then the sell on the read moved by the overlay of that one landed buy (overlayOf's rule: the buy adds its
 * input less its venue fee and removes its tokens). 'no-quote' when either leg has no quote, the buy gets no tokens,
 * its fee passes its input, an answer is not two u64 bigints, or the pricer throws.
 */
export function roundTrip(read: PoolRead, size: Lamports, pricer: Pricer): { readonly tokens: TokenUnits; readonly buyVenueFee: Lamports; readonly net: Lamports } | 'no-quote' {
  try {
    if (!isU64(size) || size === 0n || typeof pricer !== 'object' || pricer === null) {
      return 'no-quote';
    }
    const fn: unknown = pricer.exactQuote; // read once
    if (typeof fn !== 'function') {
      return 'no-quote';
    }
    const exactQuote = fn as Pricer['exactQuote'];
    const buy = quoteOf(exactQuote.call(pricer, 'buy', size, read, ZERO_OVERLAY));
    if (buy === null || buy.out === 0n || buy.venueFee > size) {
      return 'no-quote';
    }
    const overlay: Overlay = Object.freeze({ quoteAdded: size - buy.venueFee, quoteRemoved: 0n, tokensRemoved: buy.out, tokensAdded: 0n });
    const sell = quoteOf(exactQuote.call(pricer, 'sell', buy.out, read, overlay));
    if (sell === null) {
      return 'no-quote';
    }
    return Object.freeze({ tokens: buy.out as TokenUnits, buyVenueFee: buy.venueFee as Lamports, net: sell.out as Lamports });
  } catch {
    return 'no-quote';
  }
}

const fail = (why: 'no-quote' | 'kept-rent-unknown' | 'bad-input'): CostAt => Object.freeze({ ok: false, why });

/** The checked inputs, each read once; null: bad input. */
function inputsOf(i: unknown): { readonly p: bigint; readonly rule: bigint; readonly rent: bigint; readonly pricer: Pricer; readonly kept: bigint | null } | null {
  if (typeof i !== 'object' || i === null) {
    return null;
  }
  const { pFailBps, costRuleBps, tokenAccountRent, pricer, keptRentLamports } = i as Record<string, unknown>; // each read once
  if (typeof pFailBps !== 'number' || !Number.isInteger(pFailBps) || pFailBps < 0 || pFailBps > 9_999) {
    return null;
  }
  // any integer: the rule is min(it, HARD 500), so a huge one is 500 and a negative one passes nothing
  if (typeof costRuleBps !== 'number' || !Number.isInteger(costRuleBps) || !isU64(tokenAccountRent)) {
    return null;
  }
  if (typeof pricer !== 'object' || pricer === null) {
    return null;
  }
  const exactQuote: unknown = (pricer as Record<string, unknown>)['exactQuote']; // read once: the function checked is the one called
  if (typeof exactQuote !== 'function' || (keptRentLamports !== null && !isU64(keptRentLamports))) {
    return null;
  }
  const p = BigInt(Math.max(pFailBps, HARD_CAPS.paperPFailMinBps));
  const rule = BigInt(Math.min(costRuleBps, HARD_CAPS.costRuleBps));
  const quote = exactQuote as Pricer['exactQuote'];
  const fixed: Pricer = Object.freeze({ exactQuote: (...args: Parameters<Pricer['exactQuote']>) => quote.call(pricer, ...args) });
  return { p, rule, rent: tokenAccountRent, pricer: fixed, kept: keptRentLamports };
}

/**
 * The cost of a round trip of `size` (s.18.7 steps 1 to 8): venue loss (fees and impact, both legs, P46), the
 * slippage allowance on `size` for both legs, network fees at the hard caps over 1 - p per leg (p at least the paper
 * floor), 10% of the token account's rent, the kept rent; costBps = ceil(10,000 x total / size), passing at or under
 * min(the rule, HARD 500).
 */
export function costAt(read: PoolRead, size: Lamports, i: CostInputs): CostAt {
  try {
    const inputs = inputsOf(i);
    if (inputs === null || !isU64(size) || size === 0n) {
      return fail('bad-input');
    }
    if (inputs.kept === null) {
      return fail('kept-rent-unknown');
    }
    const trip = roundTrip(read, size as Lamports, inputs.pricer);
    if (trip === 'no-quote') {
      return fail('no-quote');
    }
    const venueLoss = size > trip.net ? size - trip.net : 0n;
    const slippage = 2n * mulDivCeil(size, BigInt(COST_RULES.slippageBpsPerLeg), BPS);
    const kept = BPS - inputs.p;
    const network = mulDivCeil(legAttemptLamports('buy'), BPS, kept) + mulDivCeil(legAttemptLamports('sell'), BPS, kept);
    const rentShare = mulDivCeil(inputs.rent, BigInt(COST_RULES.rentShareBps), BPS);
    const total = venueLoss + slippage + network + rentShare + inputs.kept;
    const costBig = ceilDiv(BPS * total, size);
    // the formula's number, exact up to 2^53 (far above any rule); `passes` is judged on the exact bigint
    const costBps = Number(costBig);
    const parts: CostParts = Object.freeze({
      venueLoss: venueLoss as Lamports,
      slippage: slippage as Lamports,
      network: network as Lamports,
      rentShare: rentShare as Lamports,
      keptRent: inputs.kept as Lamports,
      total: total as Lamports,
    });
    return Object.freeze({ ok: true, costBps, passes: costBig <= inputs.rule, parts });
  } catch {
    return fail('bad-input');
  }
}

/**
 * The smallest size from `floor` to `cap` that passes (s.18.7, P49): doubling from the floor (the last step clamped to
 * the cap), then a binary search between the last failing and the first passing doubling point. Sound: the result
 * always passes. Exact when the passing sizes form an up-set; otherwise it errs toward a larger size or null (a
 * reject). A predicate that throws, or answers anything but true, fails. null: floor above cap, a floor under 1, or no
 * doubling point passes.
 */
export function smallestPassing(pass: (s: bigint) => boolean, floor: bigint, cap: bigint): bigint | null {
  try {
    if (typeof pass !== 'function' || typeof floor !== 'bigint' || typeof cap !== 'bigint' || floor < 1n || floor > cap) {
      return null;
    }
    const ok = (s: bigint): boolean => {
      try {
        return pass(s) === true;
      } catch {
        return false;
      }
    };
    let hi = floor;
    let lo: bigint | null = null;
    while (!ok(hi)) {
      if (hi === cap) {
        return null;
      }
      lo = hi;
      hi = 2n * hi < cap ? 2n * hi : cap;
    }
    if (lo === null) {
      return hi;
    }
    let low: bigint = lo; // fails; hi passes
    while (hi - low > 1n) {
      const mid: bigint = low + (hi - low) / 2n;
      if (ok(mid)) {
        hi = mid;
      } else {
        low = mid;
      }
    }
    return hi;
  } catch {
    return null;
  }
}

const poolFail = (why: NonNullable<PoolCost['why']>, maxSize: bigint, atMax: number | null = null): PoolCost =>
  Object.freeze({ poolMinTrade: null, atMin: null, atMax, maxSize: maxSize as Lamports, why });

/**
 * The pool's minimum trade (s.18.7): the smallest passing size from the hard floor to M = min(the hard per-trade cap,
 * the hard pool share of 2 x quoteReserve, rounded down), the largest size sizing could ever allow (P48; quoteReserve,
 * never effectiveQuote, C71). atMin: the cost at the minimum; atMax: the cost at M. M below the floor: 'pool-too-small',
 * before any pricing. Each size is priced once (a size the search revisits, M or the minimum, is not priced again).
 */
export function poolCost(read: PoolRead, i: CostInputs): PoolCost {
  try {
    const quoteReserve: unknown = read.quoteReserve; // read once
    if (!isU64(quoteReserve)) {
      return poolFail('bad-input', 0n);
    }
    const floor = HARD_CAPS.minTradeFloorLamports;
    const share = (2n * quoteReserve * BigInt(HARD_CAPS.poolShareBps)) / BPS;
    const maxSize = HARD_CAPS.positionLamports < share ? HARD_CAPS.positionLamports : share;
    if (maxSize < floor) {
      return poolFail('pool-too-small', maxSize);
    }
    const seen = new Map<bigint, CostAt>(); // each size priced once: at most 29 costAt at today's caps (s.18.7)
    const at = (s: bigint): CostAt => {
      const known = seen.get(s);
      if (known !== undefined) {
        return known;
      }
      const r = costAt(read, s as Lamports, i);
      seen.set(s, r);
      return r;
    };
    const top = at(maxSize);
    const atMax = top.ok ? top.costBps : null;
    const min = smallestPassing((s) => {
      const r = at(s);
      return r.ok && r.passes;
    }, floor, maxSize);
    if (min === null) {
      return poolFail(top.ok ? 'none-passes' : top.why, maxSize, atMax);
    }
    const low = at(min);
    return Object.freeze({ poolMinTrade: min as Lamports, atMin: low.ok ? low.costBps : null, atMax, maxSize: maxSize as Lamports, why: null });
  } catch {
    return poolFail('bad-input', 0n);
  }
}
