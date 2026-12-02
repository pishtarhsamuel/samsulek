// The 2x-cost shadow, pure (docs/ENGINE_DESIGN.md s.4 "2x shadow", s.22.2, s.28.2, s.36; RISK_POLICY.md invariant 9
// and s.11 item 3; step 8i). Two rules, neither ever in the shadow's favour:
// 1. clampShadow: a shadow fill is held to its real (1x) fill, field by field. It lands only if the real one landed;
//    its output and rent refund are no higher, its venue fee, network fee, tip and rent paid no lower, its latency
//    no shorter; a landed pair moves the same input (one frozen plan). app/shadow-step.ts stores only clamped fills.
// 2. shadowTrade: one position's trade in the 2x ledger, from its orders' real and shadow fills, once the real trade
//    is closed. Per order the shadow's SOL flow is never above the real one, so the shadow PnL is never above the
//    real PnL (invariant 9, per trade):
//    - a landed buy: the same SOL in, its own (no more) tokens out, its own (no lower) fees and rent;
//    - a sell: the shadow sells the share of its tokens that the real sell took of the real holding, rounded down. A
//      landed one gets its output scaled to that share, rounded down (the venue math is concave: at most what
//      selling the share would give); one that did not land loses the share (written off, valued 0);
//    - a close: its refund (no higher);
//    - every exit order costs the shadow its network fee and tip, at least the real order's;
//    - a missed entry (the real buy landed, the shadow's did not): the shadow keeps none of the real trade's gain and
//      all of its loss, min(0, real PnL), less its own fees. A shadow that skipped a losing trade would otherwise
//      look better than the trade it shadows;
//    - a missing shadow fill (the shadow never finished: a restart, a refused write) counts as not landed, at twice
//      the real order's network fee and tip.
//    Tokens and rent the shadow still holds when the real trade closes are valued 0.
// The real PnL is the position's net SOL flow (portfolio/ledger.ts cashFlow): a closed position's realized PnL.
// Amounts are bigint lamports and token units; anything malformed throws a ShadowError (fail closed: no number).
import { U64_MAX, signedLamports, type Lamports, type SignedLamports } from '../core/units.ts';

export type ShadowKind = 'buy' | 'sell' | 'close-account';
export type ShadowStatus = 'landed' | 'failed' | 'expired';

/** What a fill and its shadow share (execution/paper-model.ts PaperFill and a stored fill alike). */
export interface FillAmounts {
  readonly kind: ShadowKind;
  readonly status: ShadowStatus;
  /** The swap's input and output (lamports or token units by kind); zero unless landed. */
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  /** Set exactly when landed. */
  readonly fillSlot: bigint | null;
  readonly latencyMs: number;
}

/** One order of a trade: its real fill and its stored (clamped) shadow, or null when none was stored. */
export interface TradeOrder {
  readonly real: FillAmounts;
  readonly shadow: FillAmounts | null;
}

export type ShadowTrade =
  /** The real trade still holds tokens or rent: no PnL yet. */
  | { readonly kind: 'open' }
  | {
      readonly kind: 'closed';
      readonly realPnl: SignedLamports;
      /** Never above realPnl (invariant 9). */
      readonly shadowPnl: SignedLamports;
      /** The real buy landed, the shadow's did not (or was not stored). */
      readonly missedEntry: boolean;
      /** Orders without a stored shadow fill. */
      readonly missing: number;
      /** Shadow tokens valued 0: shares of sells that did not land, and what was left at the close. */
      readonly writtenOff: bigint;
    };

export const SHADOW_ERROR_CODES = Object.freeze(['bad-fill', 'mismatch', 'bad-trade'] as const);
export type ShadowErrorCode = (typeof SHADOW_ERROR_CODES)[number];

export class ShadowError extends Error {
  readonly code: ShadowErrorCode;

  constructor(code: ShadowErrorCode, message: string) {
    super(message);
    this.name = 'ShadowError';
    this.code = code;
  }
}

const KINDS: readonly string[] = ['buy', 'sell', 'close-account'];
const STATUSES: readonly string[] = ['landed', 'failed', 'expired'];

const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

function u64(v: unknown): bigint {
  if (typeof v !== 'bigint' || v < 0n || v > U64_MAX) {
    throw new ShadowError('bad-fill', 'a fill amount is a bigint from 0 to 2^64 - 1');
  }
  return v;
}

/** The fill, each field read once and checked: the rules migration 2 holds a stored fill to. */
function checked(f: FillAmounts): FillAmounts {
  if (typeof f !== 'object' || (f as unknown) === null) {
    throw new ShadowError('bad-fill', 'a fill is an object');
  }
  const { kind, status, inAmount, outAmount, venueFee, networkFee, tip, rentPaid, rentRefunded, fillSlot, latencyMs } = f; // each read once
  if (!KINDS.includes(kind) || !STATUSES.includes(status)) {
    throw new ShadowError('bad-fill', 'a fill is a buy, a sell or an account close, landed, failed or expired');
  }
  if (typeof latencyMs !== 'number' || !Number.isSafeInteger(latencyMs) || latencyMs < 0) {
    throw new ShadowError('bad-fill', "a fill's latency is a whole number of milliseconds");
  }
  const landed = status === 'landed';
  const slot = fillSlot === null ? null : u64(fillSlot);
  if (landed !== (slot !== null)) {
    throw new ShadowError('bad-fill', 'a fill has a fill slot exactly when it landed');
  }
  const out = Object.freeze({
    kind,
    status,
    inAmount: u64(inAmount),
    outAmount: u64(outAmount),
    venueFee: u64(venueFee) as Lamports,
    networkFee: u64(networkFee) as Lamports,
    tip: u64(tip) as Lamports,
    rentPaid: u64(rentPaid) as Lamports,
    rentRefunded: u64(rentRefunded) as Lamports,
    fillSlot: slot,
    latencyMs,
  });
  if (!landed && [out.inAmount, out.outAmount, out.venueFee, out.tip, out.rentPaid, out.rentRefunded].some((v) => v !== 0n)) {
    throw new ShadowError('bad-fill', 'a fill that did not land moved nothing: only its network fee');
  }
  return out;
}

/**
 * The shadow fill held to its real fill, field by field (s.22.2): never better in any field. Throws a ShadowError
 * for a malformed fill, two kinds, or a landed pair whose inputs differ (one frozen plan moves one input).
 */
export function clampShadow(real: FillAmounts, shadow: FillAmounts): FillAmounts {
  const r = checked(real);
  const s = checked(shadow);
  if (r.kind !== s.kind) {
    throw new ShadowError('mismatch', 'a shadow fill is of its real fill kind');
  }
  const networkFee = max(r.networkFee, s.networkFee) as Lamports;
  const latencyMs = Math.max(r.latencyMs, s.latencyMs);
  if (r.status === 'landed' && s.status === 'landed') {
    if (r.inAmount !== s.inAmount) {
      throw new ShadowError('mismatch', 'a landed shadow moves the input of its real fill (one plan)');
    }
    return Object.freeze({
      kind: s.kind,
      status: 'landed',
      inAmount: s.inAmount,
      outAmount: min(r.outAmount, s.outAmount),
      venueFee: max(r.venueFee, s.venueFee) as Lamports,
      networkFee,
      tip: max(r.tip, s.tip) as Lamports,
      rentPaid: max(r.rentPaid, s.rentPaid) as Lamports,
      rentRefunded: min(r.rentRefunded, s.rentRefunded) as Lamports,
      fillSlot: max(r.fillSlot as bigint, s.fillSlot as bigint),
      latencyMs,
    });
  }
  const zero = 0n as Lamports;
  return Object.freeze({
    kind: s.kind,
    // a shadow never lands where the real order did not: it takes the real order's end
    status: s.status === 'landed' ? r.status : s.status,
    inAmount: 0n,
    outAmount: 0n,
    venueFee: zero,
    networkFee,
    tip: zero,
    rentPaid: zero,
    rentRefunded: zero,
    fillSlot: null,
    latencyMs,
  });
}

/** One order's SOL flow at the real costs (a not-landed order pays its network fee only). */
function realCash(r: FillAmounts): bigint {
  if (r.status !== 'landed') {
    return -r.networkFee;
  }
  switch (r.kind) {
    case 'buy':
      return -(r.inAmount + r.networkFee + r.tip + r.rentPaid);
    case 'sell':
      return r.outAmount + r.rentRefunded - r.networkFee - r.tip;
    case 'close-account':
      return r.rentRefunded - r.networkFee - r.tip;
  }
}

/** What an order costs the shadow beyond its swap: at least the real order's network fee and tip; twice it when missing. */
function shadowFees(r: FillAmounts, s: FillAmounts | null): bigint {
  return s === null ? 2n * (r.networkFee + r.tip) : max(s.networkFee + s.tip, r.networkFee + r.tip);
}

const badTrade = (rule: string): ShadowError => new ShadowError('bad-trade', `a trade: ${rule}`);

/**
 * One position's trade in the 2x ledger (s.36): its orders in the order they were made, the buy first. 'open' while the
 * real trade holds tokens or rent; else both PnLs, the shadow's never above the real one. Throws a ShadowError for a
 * malformed fill or a trade that cannot be (no buy first, a second buy, orders after a buy that never landed, a sell of
 * more than is held, a close while tokens are held, a refund of more rent than is locked).
 */
export function shadowTrade(orders: readonly TradeOrder[]): ShadowTrade {
  if (!Array.isArray(orders) || orders.length === 0) {
    throw badTrade('at least one order, the buy first');
  }
  const list = orders.map((o: TradeOrder) => {
    if (typeof o !== 'object' || (o as unknown) === null) {
      throw badTrade('each order is an object');
    }
    const { real, shadow } = o; // each read once
    const r = checked(real);
    return Object.freeze({ r, s: shadow === null ? null : clampShadow(r, shadow) });
  });
  const [first, ...exits] = list;
  if (first === undefined || first.r.kind !== 'buy' || exits.some((o) => o.r.kind === 'buy')) {
    throw badTrade('one buy, first');
  }
  // the real side: its holding, its locked rent, its PnL
  const buyLanded = first.r.status === 'landed';
  if (!buyLanded && exits.length > 0) {
    throw badTrade('a buy that never landed is the whole trade (its position is abandoned)');
  }
  let held = buyLanded ? first.r.outAmount : 0n;
  let rentLocked = buyLanded ? first.r.rentPaid : 0n;
  let realPnl = realCash(first.r);
  for (const { r } of exits) {
    realPnl += realCash(r);
    if (r.status !== 'landed') {
      continue;
    }
    if (r.kind === 'sell') {
      if (r.inAmount > held) {
        throw badTrade('a sell of at most the tokens held');
      }
      held -= r.inAmount;
    } else if (held !== 0n) {
      throw badTrade('an account close once every token is sold');
    }
    if (r.rentRefunded > rentLocked) {
      throw badTrade('a refund of at most the rent locked');
    }
    rentLocked -= r.rentRefunded;
  }
  const closed = !buyLanded || (exits.length > 0 && held === 0n && rentLocked === 0n);
  if (!closed) {
    return Object.freeze({ kind: 'open' });
  }
  const missing = list.filter((o) => o.s === null).length;
  const done = (shadowPnl: bigint, missedEntry: boolean, writtenOff: bigint): ShadowTrade =>
    Object.freeze({ kind: 'closed', realPnl: signedLamports(realPnl), shadowPnl: signedLamports(shadowPnl), missedEntry, missing, writtenOff });

  if (!buyLanded) {
    // the shadow cannot land where the real buy did not (clampShadow): its fees only
    return done(-shadowFees(first.r, first.s), false, 0n);
  }
  if (first.s === null || first.s.status !== 'landed') {
    // a missed entry: none of the real trade's gain, all of its loss, and its own fees
    return done(min(0n, realPnl) - shadowFees(first.r, first.s), true, 0n);
  }
  const s0 = first.s;
  let cash = -(s0.inAmount + s0.networkFee + s0.tip + s0.rentPaid);
  let tokens = s0.outAmount; // never above the real holding (shown in s.36)
  let realHeld = first.r.outAmount;
  let writtenOff = 0n;
  for (const { r, s } of exits) {
    cash -= shadowFees(r, s);
    if (r.status !== 'landed') {
      continue; // the shadow did not land either (clampShadow): nothing moved
    }
    const landed = s !== null && s.status === 'landed';
    if (r.kind === 'sell') {
      // the share the real sell took of the real holding, rounded down
      const share = realHeld === 0n ? 0n : (tokens * r.inAmount) / realHeld;
      realHeld -= r.inAmount;
      tokens -= share;
      if (landed) {
        cash += (r.inAmount === 0n ? 0n : (s.outAmount * share) / r.inAmount) + s.rentRefunded;
      } else {
        writtenOff += share;
      }
    } else if (landed) {
      cash += s.rentRefunded;
    }
  }
  return done(cash, false, writtenOff + tokens);
}
