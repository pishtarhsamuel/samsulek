// A test-only reference of the chain's swap rules, written from the TEXT of VERIFIED_FACTS s.13 alone
// ("U26: pump.fun curve rounding (chain)", "U26: PumpSwap rounding (chain)", "Block 0 tax is on"), with the edge
// conventions of PHASE3_DESIGN s.16.1. It imports nothing at all (above all nothing from src/), so the venue math in
// src/venues/math.ts is checked against an independent statement of the rules (invariant 8, s.16.1 proof step 1a).
// Plain bigint, no validation: callers pass reserves >= 1 and amounts and parts >= 0. D = 10,000; every fee part is
// rounded up on its own. The block 0 tax is inside the protocol part (one ceiling on protocol + tax: s.13).

const D = 10_000n;

/** ceil(x * bps / D) for x >= 0: one fee part, rounded up (in the venue's favour). */
function part(x: bigint, bps: bigint): bigint {
  return (x * bps + D - 1n) / D;
}

/** The summed fee parts on an amount: each part rounded up on its own (s.13), never one ceiling over the sum. */
export function refPartFees(amount: bigint, lp: bigint, pr: bigint, cr: bigint): bigint {
  return part(amount, lp) + part(amount, pr) + part(amount, cr);
}

export interface RefSell {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
}

export interface RefBuy {
  readonly out: bigint;
  readonly fee: bigint;
  readonly spent: bigint;
}

/**
 * pump.fun curve sell (s.13): s = floor(t x vq / (vt + t)); protocol (with any block 0 tax) and creator fee each
 * ceil(s x bps / D) separately; the seller gets s minus both. s.16.1: the fee is at most the gross (net >= 0).
 */
export function refCurveSell(vq: bigint, vt: bigint, tokensIn: bigint, protocolBps: bigint, creatorBps: bigint): RefSell {
  const gross = (tokensIn * vq) / (vt + tokensIn);
  const parts = part(gross, protocolBps) + part(gross, creatorBps);
  const fee = parts < gross ? parts : gross;
  return { gross, fee, net: gross - fee };
}

/**
 * pump.fun curve exact quote in (s.13): net = floor((B - 1) x D / (D + p + c)); fees ceil(net x bps / D) each;
 * s = B - fees (the whole budget is spent); tokens = floor((s - 1) x vt / (vq + s - 1)), capped at the real tokens.
 * s.16.1: budget 0 gives all 0; no tokens when s <= 1.
 */
export function refCurveBuyExactQuoteIn(
  vq: bigint,
  vt: bigint,
  realToken: bigint,
  budget: bigint,
  protocolBps: bigint,
  creatorBps: bigint,
): RefBuy {
  if (budget === 0n) {
    return { out: 0n, fee: 0n, spent: 0n };
  }
  const net = ((budget - 1n) * D) / (D + protocolBps + creatorBps);
  const fee = part(net, protocolBps) + part(net, creatorBps);
  const s = budget - fee;
  const tokens = s <= 1n ? 0n : ((s - 1n) * vt) / (vq + s - 1n);
  return { out: tokens < realToken ? tokens : realToken, fee, spent: budget };
}

/**
 * PumpSwap sell (s.13): q = floor(Q x b / (B + b)); lp, protocol and creator fee each ceil(q x rate / D); the seller
 * gets q minus the three (the fee is taken from the OUTPUT). s.16.1: the fee is at most the gross (net >= 0).
 */
export function refSwapSell(q: bigint, base: bigint, baseIn: bigint, lp: bigint, pr: bigint, cr: bigint): RefSell {
  const gross = (q * baseIn) / (base + baseIn);
  const parts = part(gross, lp) + part(gross, pr) + part(gross, cr);
  const fee = parts < gross ? parts : gross;
  return { gross, fee, net: gross - fee };
}

/**
 * PumpSwap exact quote in (s.13): net0 = floor(budget x D / (D + lp + pr + cr)); fees ceil(net0 x rate / D) each;
 * net = net0 minus any excess of net0 + fees over the budget; out = floor(B x (net - 1) / (Q + net - 1)).
 * s.16.1: out 0 when net <= 1; spent (the venue's debit) = net + fee. Budget 0 gives all 0 by the rule itself.
 * Written literally: on a budget smaller than the summed ceilings (e.g. 2 at 2/93/30: net0 1, fees 3) net is
 * negative and spent = net + fee = the budget.
 */
export function refSwapBuyExactQuoteIn(q: bigint, base: bigint, budget: bigint, lp: bigint, pr: bigint, cr: bigint): RefBuy {
  const net0 = (budget * D) / (D + lp + pr + cr);
  const fee = part(net0, lp) + part(net0, pr) + part(net0, cr);
  const excess = net0 + fee - budget;
  const net = excess > 0n ? net0 - excess : net0;
  const out = net <= 1n ? 0n : (base * (net - 1n)) / (q + net - 1n);
  return { out, fee, spent: net + fee };
}
