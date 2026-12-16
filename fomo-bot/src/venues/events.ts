// The two venue events the sell probe reads (PHASE3_DESIGN s.19.1 and s.19.7; offsets VERIFIED_FACTS s.18 "U38
// addendum", from pump-public-docs `e244b35`'s IDLs, each checked on live simulations): pump.fun's TradeEvent and
// PumpSwap's SellEvent. Pure, never throws (A1, A12: runtime imports venues/bytes.ts and core/solana.ts only).
//
// A payload is one `Program data:` part: bytes 0..7 the event discriminator, the Borsh fields from byte 8 (no
// event-CPI prefix). Each decoder reads in IDL order up to its last field and judges nothing past it (the prefix rule:
// appended fields are 'newer', counted by 3g only); the bytes skipped between the fields it reads are not judged.
// D13: the mint, user and pool keys stay inside the probe's call (s.19.12).
import type { Address } from '../core/solana.ts';
import type { Lamports, TokenUnits } from '../core/units.ts';
import { accountBytes, bool, discriminatorOf, i128, key, startsWith, u32, u64 } from './bytes.ts';

export const EVENT_RULES = Object.freeze({
  tradeEvent: 'bddb7fd34ee661ee',
  sellEvent: '3e2f370aa503dc2a',
  /** The longest `ix_name` the TradeEvent decoder walks past (live: 4, "sell"). */
  maxStringBytes: 64,
});

const TRADE_EVENT = discriminatorOf(EVENT_RULES.tradeEvent);
const SELL_EVENT = discriminatorOf(EVENT_RULES.sellEvent);
/** The fields start after the 8-byte discriminator; every offset below counts from here (as U38 records them). */
const FIELDS = 8;

/** A pump.fun TradeEvent of a sell. Both reserves are the curve's state after the trade. */
export interface CurveSellEvent {
  readonly mint: Address;
  readonly user: Address;
  readonly isBuy: boolean;
  readonly tokenAmount: TokenUnits;
  readonly solAmount: Lamports;
  readonly virtualSolAfter: Lamports;
  readonly virtualTokenAfter: TokenUnits;
  /** sol_amount - fee - creator_fee - cashback: what reaches the seller's wallet (U38; the event has no such field). */
  readonly netOut: Lamports;
  /** The payload's length, discriminator included. */
  readonly bytes: number;
}

/** A PumpSwap SellEvent. Both pool reserves are the vaults' balances before the trade. */
export interface SwapSellEvent {
  readonly pool: Address;
  readonly user: Address;
  readonly baseAmountIn: TokenUnits;
  readonly userQuoteOut: Lamports;
  readonly poolBaseBefore: TokenUnits;
  readonly poolQuoteBefore: Lamports;
  /** The pool's own virtual_quote_reserves in the simulation: a signed i128. */
  readonly virtualQuote: bigint;
  /** The payload's length, discriminator included. */
  readonly bytes: number;
}

export type EventParse<T> =
  | { readonly ok: true; readonly event: T }
  | { readonly ok: false; readonly why: 'discriminator' | 'short' | 'malformed' };

type Refusal = Extract<EventParse<never>, { ok: false }>;

const refuse = (why: Refusal['why']): Refusal => Object.freeze({ ok: false, why });

/** A copy of the payload that starts with `disc`, or the refusal: not bytes, under 8 bytes, another event. */
function open(payload: unknown, disc: Uint8Array): Uint8Array | Refusal {
  const d = accountBytes(payload);
  if (d === null) {
    return refuse('malformed');
  }
  if (d.length < disc.length) {
    return refuse('short');
  }
  return startsWith(d, disc) ? d : refuse('discriminator');
}

// TradeEvent offsets (from FIELDS): mint 0, sol_amount 32, token_amount 40, is_buy 48, user 49,
// virtual_sol_reserves 89, virtual_token_reserves 97, fee 161, creator_fee 209, ix_name 250 (u32 length n, then n
// bytes), then mayhem_mode and cashback_fee_basis_points, then cashback at 263 + n, the last field read.
const IX_NAME = 250;
const CASHBACK = 263;

/** pump.fun's TradeEvent, as a sell (`isBuy` is returned, not judged here: the probe binds it, s.19.7 step 4). */
export function decodeCurveTradeEvent(payload: Uint8Array): EventParse<CurveSellEvent> {
  const d = open(payload, TRADE_EVENT);
  if (!(d instanceof Uint8Array)) {
    return d;
  }
  if (d.length < FIELDS + IX_NAME + 4) {
    return refuse('short');
  }
  const n = u32(d, FIELDS + IX_NAME);
  if (n > EVENT_RULES.maxStringBytes) {
    return refuse('malformed');
  }
  if (d.length < FIELDS + CASHBACK + n + 8) {
    return refuse('short');
  }
  const isBuy = bool(d, FIELDS + 48);
  if (isBuy === null) {
    return refuse('malformed');
  }
  const solAmount = u64(d, FIELDS + 32);
  const netOut = solAmount - u64(d, FIELDS + 161) - u64(d, FIELDS + 209) - u64(d, FIELDS + CASHBACK + n);
  if (netOut < 0n) {
    return refuse('malformed');
  }
  const event: CurveSellEvent = Object.freeze({
    mint: key(d, FIELDS),
    user: key(d, FIELDS + 49),
    isBuy,
    tokenAmount: u64(d, FIELDS + 40) as TokenUnits,
    solAmount: solAmount as Lamports,
    virtualSolAfter: u64(d, FIELDS + 89) as Lamports,
    virtualTokenAfter: u64(d, FIELDS + 97) as TokenUnits,
    netOut: netOut as Lamports,
    bytes: d.length,
  });
  return Object.freeze({ ok: true, event });
}

// SellEvent offsets (from FIELDS; no string or vec): base_amount_in 8, pool_base_token_reserves 40,
// pool_quote_token_reserves 48, user_quote_amount_out 104, pool 112, user 144, virtual_quote_reserves 384 (i128), the
// last field read. Live payloads carry one more zero u64 than the IDL (449 B): past the last field, not judged.
const VIRTUAL_QUOTE = 384;

/** PumpSwap's SellEvent. */
export function decodeSwapSellEvent(payload: Uint8Array): EventParse<SwapSellEvent> {
  const d = open(payload, SELL_EVENT);
  if (!(d instanceof Uint8Array)) {
    return d;
  }
  if (d.length < FIELDS + VIRTUAL_QUOTE + 16) {
    return refuse('short');
  }
  const event: SwapSellEvent = Object.freeze({
    pool: key(d, FIELDS + 112),
    user: key(d, FIELDS + 144),
    baseAmountIn: u64(d, FIELDS + 8) as TokenUnits,
    userQuoteOut: u64(d, FIELDS + 104) as Lamports,
    poolBaseBefore: u64(d, FIELDS + 40) as TokenUnits,
    poolQuoteBefore: u64(d, FIELDS + 48) as Lamports,
    virtualQuote: i128(d, FIELDS + VIRTUAL_QUOTE),
    bytes: d.length,
  });
  return Object.freeze({ ok: true, event });
}
