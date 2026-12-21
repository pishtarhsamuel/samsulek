// The two venue events the sell probe reads (PHASE3_DESIGN s.19.1 and s.19.7; offsets VERIFIED_FACTS s.18 "U38
// addendum", from pump-public-docs `e244b35`'s IDLs, each checked on live simulations): pump.fun's TradeEvent and
// PumpSwap's SellEvent; and, from step 3g-1, the three trade events crowd flow reads and the two IDL event lists
// (s.20.6; VERIFIED_FACTS s.19 and its C109 addendum). Pure, never throws (A1, A12: runtime imports venues/bytes.ts
// and core/solana.ts only).
//
// A payload is one `Program data:` part: bytes 0..7 the event discriminator, the Borsh fields from byte 8 (no
// event-CPI prefix). Each decoder reads in IDL order up to its last field and judges nothing past it (the prefix rule:
// appended fields are 'newer', counted by 3g only); the bytes skipped between the fields it reads are not judged.
// D13: the mint, user and pool keys stay inside the probe's call (s.19.12).
import type { Address } from '../core/solana.ts';
import type { Lamports, TokenUnits } from '../core/units.ts';
import { accountBytes, bool, discriminatorOf, i128, key, keyOrNull, startsWith, u32, u64 } from './bytes.ts';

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

// ---- The flow decoders (step 3g-1; PHASE3_DESIGN s.20.6). The two decoders above and EVENT_RULES stay as reviewed:
// the probe reads them; crowd flow reads these. Unlike the probe's decoders, each reads to its known end: a payload
// shorter than that is 'short', a longer one is decoded and `newer` (fields are only appended, s.5.2).

/** An IDL event list: each name as written, in IDL order, and its discriminator in hex. */
type KnownEvents = Readonly<Record<string, string>>;

const known = (rows: readonly (readonly [string, string])[]): KnownEvents => Object.freeze(Object.fromEntries(rows));

/**
 * pump.json's `events` at pump-public-docs e244b35, in IDL order (VERIFIED_FACTS s.19, C109 addendum): each name as
 * written and its discriminator, the first 8 bytes of sha256("event:" + name). 32 entries. Read through
 * FLOW_EVENT_RULES.knownPump.
 */
const KNOWN_PUMP_EVENTS: KnownEvents = known([
  ['AddQuoteControlMintEvent', 'a4af574a582d213e'],
  ['AdminCtoEvent', '6e7ce262aaff1178'],
  ['AdminSetIdlAuthorityEvent', 'f53b46224bb96d5c'],
  ['AdminUpdateTokenIncentivesEvent', '93fa6c78f71d43de'],
  ['ClaimCashbackEvent', 'e2d6f62107f293e5'],
  ['ClaimTokenIncentivesEvent', '4facf631cd5bcee8'],
  ['CloseUserVolumeAccumulatorEvent', '929fbdac925838f4'],
  ['CollectCreatorFeeEvent', '7a027f010ebf0caf'],
  ['CompleteEvent', '5f72619cd42e9808'],
  ['CompletePumpAmmMigrationEvent', 'bde95db95c94ea94'],
  ['CreateEvent', '1b72a94ddeeb6376'],
  ['DistributeCreatorFeesEvent', 'a537817004b3ca28'],
  ['DistributeFeeToHoldersEvent', 'e3bed7ceb0b4a584'],
  ['ExtendAccountEvent', '6161d7905d92167c'],
  ['InitUserVolumeAccumulatorEvent', '86240d48e86582d8'],
  ['MigrateBondingCurveCreatorEvent', '9ba768dcd56cf303'],
  ['MinimumDistributableFeeEvent', 'a8d884efebb63134'],
  ['PostCompleteBuyEvent', '6fb06d8b316cd5fb'],
  ['RemoveQuoteControlMintEvent', '2e21568600d5d130'],
  ['ReservedFeeRecipientsEvent', '2bbcfa12dd4bbb5f'],
  ['SetCreatorEvent', 'ed347b25f5fb48d2'],
  ['SetMetaplexCreatorEvent', '8ecb06207f69bfa2'],
  ['SetParamsEvent', 'dfc39ff63e308f83'],
  ['SetQuoteControlAdminEvent', '4af88d45ca511ef7'],
  ['SetQuoteControlMintReservesEvent', 'a943276d6686b6e8'],
  ['SetQuoteControlReservesAdminEvent', '43fbb3b6575ca921'],
  ['SweepBondingCurveFeeEvent', '742b4dbd117a482b'],
  ['SyncUserVolumeAccumulatorEvent', 'c57aa77c74515bff'],
  ['TradeEvent', 'bddb7fd34ee661ee'],
  ['UpdateCreatorFeeConfigEvent', '98c67c7c6af67fbf'],
  ['UpdateGlobalAuthorityEvent', 'b6c3892a23cecff7'],
  ['UpdateMayhemVirtualParamsEvent', '757be4b6a1a8dcd6'],
]);

/**
 * pump_amm.json's `events` at e244b35, in IDL order (C109 addendum). 27 entries; 9 names are in both lists. Read
 * through FLOW_EVENT_RULES.knownPumpSwap.
 */
const KNOWN_PUMPSWAP_EVENTS: KnownEvents = known([
  ['AdminCtoPoolEvent', '2f23a3f9969d937a'],
  ['AdminUpdateTokenIncentivesEvent', '93fa6c78f71d43de'],
  ['BoostBuyAndBurnEvent', '3f451c16305cc2b9'],
  ['BuyEvent', '67f4521f2cf57777'],
  ['ClaimCashbackEvent', 'e2d6f62107f293e5'],
  ['ClaimTokenIncentivesEvent', '4facf631cd5bcee8'],
  ['CloseUserVolumeAccumulatorEvent', '929fbdac925838f4'],
  ['CollectCoinCreatorFeeEvent', 'e8f5c2eeeada3a59'],
  ['CreateConfigEvent', '6b34598137e25116'],
  ['CreatePoolEvent', 'b1310cd2a076a774'],
  ['DepositEvent', '78f83d531f8e6b90'],
  ['DisableEvent', '6bfdc14ce4ca1b68'],
  ['ExtendAccountEvent', '6161d7905d92167c'],
  ['InitBoostEvent', 'ae7c4af90451f611'],
  ['InitUserVolumeAccumulatorEvent', '86240d48e86582d8'],
  ['MigratePoolCoinCreatorEvent', 'aadd52c793a5f72e'],
  ['ReservedFeeRecipientsEvent', '2bbcfa12dd4bbb5f'],
  ['SellEvent', '3e2f370aa503dc2a'],
  ['SetBondingCurveCoinCreatorEvent', 'f2e7eb664163bdd3'],
  ['SetBoostAuthorityEvent', '5980f08d5bca4769'],
  ['SetMetaplexCoinCreatorEvent', '966bc77b7ccf66e4'],
  ['SweepPoolFeeEvent', '82a42461e48287a5'],
  ['SyncUserVolumeAccumulatorEvent', 'c57aa77c74515bff'],
  ['UpdateAdminEvent', 'e198ab57f63f42ea'],
  ['UpdateCreatorFeeConfigEvent', '98c67c7c6af67fbf'],
  ['UpdateFeeConfigEvent', '5a1741233ef4bcd0'],
  ['WithdrawEvent', '1609851aa02c47c0'],
]);

export const FLOW_EVENT_RULES = Object.freeze({
  tradeEvent: 'bddb7fd34ee661ee',
  buyEvent: '67f4521f2cf57777',
  sellEvent: '3e2f370aa503dc2a',
  /** The longest `ix_name` read (live: at most 21, "buy_exact_quote_in_v2"): EVENT_RULES' own bound. */
  maxStringBytes: EVENT_RULES.maxStringBytes,
  /** The most TradeEvent shareholders walked past (live: always 0). */
  maxShareholders: 16,
  knownPump: KNOWN_PUMP_EVENTS,
  knownPumpSwap: KNOWN_PUMPSWAP_EVENTS,
  /** A pump.fun frame holding one of these besides its TradeEvent makes that frame's legs size-incomplete (s.20.5 L6). */
  sizeIncompleteWith: Object.freeze(['CompleteEvent', 'PostCompleteBuyEvent'] as const),
});
// Not in app/data-plane.ts's ruleVersionOf: no safety check reads it (EVENT_RULES, which the probe reads, is there).

const FLOW_TRADE = discriminatorOf(FLOW_EVENT_RULES.tradeEvent);
const FLOW_BUY = discriminatorOf(FLOW_EVENT_RULES.buyEvent);
const FLOW_SELL = discriminatorOf(FLOW_EVENT_RULES.sellEvent);
const MULTI_HOP = Uint8Array.from('multi_hop_swap', (c) => c.charCodeAt(0));

/** A pump.fun TradeEvent as a crowd-flow leg. */
export interface CurveTradeLeg {
  readonly mint: Address;
  readonly user: Address;
  readonly isBuy: boolean;
  readonly tokens: TokenUnits;
  /** The trade's own amount, fees outside it; 0 on a non-SOL leg. */
  readonly solAmount: Lamports;
  /** The quote mint; null for the zero key (SOL). */
  readonly quoteMint: Address | null;
  /** The amount in the quote token (a non-SOL leg's size). */
  readonly quoteAmount: bigint;
  readonly fee: Lamports;
  readonly creatorFee: Lamports;
  /** `ix_name` is exactly "multi_hop_swap". */
  readonly multiHop: boolean;
  /** Longer than the known layout (appended fields). */
  readonly newer: boolean;
  /** The payload's length, discriminator included. */
  readonly bytes: number;
}

/** A PumpSwap BuyEvent as a crowd-flow leg (one pool's part of a trade). */
export interface SwapBuyLeg {
  readonly pool: Address;
  readonly user: Address;
  readonly baseOut: TokenUnits;
  readonly quoteIn: bigint;
  readonly multiHop: boolean;
  readonly newer: boolean;
  readonly bytes: number;
}

/** A PumpSwap SellEvent as a crowd-flow leg. It has no `ix_name`: a sell's hop comes from the note (s.20.5 L2). */
export interface SwapSellLeg {
  readonly pool: Address;
  readonly user: Address;
  readonly baseIn: TokenUnits;
  readonly quoteOut: bigint;
  readonly newer: boolean;
  readonly bytes: number;
}

export type EventClass =
  | { readonly kind: 'trade'; readonly leg: EventParse<CurveTradeLeg | SwapBuyLeg | SwapSellLeg> }
  | { readonly kind: 'known'; readonly name: string }
  | { readonly kind: 'unknown' };

/** The u32-prefixed string at `at` is exactly "multi_hop_swap" (the length already read as `n`). */
function isMultiHop(d: Uint8Array, at: number, n: number): boolean {
  if (n !== MULTI_HOP.length) {
    return false;
  }
  for (let i = 0; i < n; i += 1) {
    if (d[at + 4 + i] !== MULTI_HOP[i]) {
      return false;
    }
  }
  return true;
}

// TradeEvent (37 fields; VERIFIED_FACTS s.19): ix_name at 250 (u32 n), shareholders at 287 + n (u32 k, 34 B each),
// quote_mint at 291 + n + 34k, quote_amount at 323 + n + 34k, the known end at 387 + n + 34k.
const SHAREHOLDERS = 287;
const QUOTE_MINT = 291;
const QUOTE_AMOUNT = 323;
const TRADE_END = 387;
const SHAREHOLDER_BYTES = 34;

/** pump.fun's TradeEvent for crowd flow: a buy or a sell, SOL- or token-quoted, single or multi-hop. */
export function decodeCurveTradeLeg(payload: Uint8Array): EventParse<CurveTradeLeg> {
  const d = open(payload, FLOW_TRADE);
  if (!(d instanceof Uint8Array)) {
    return d;
  }
  if (d.length < FIELDS + IX_NAME + 4) {
    return refuse('short');
  }
  const n = u32(d, FIELDS + IX_NAME);
  if (n > FLOW_EVENT_RULES.maxStringBytes) {
    return refuse('malformed');
  }
  if (d.length < FIELDS + SHAREHOLDERS + n + 4) {
    return refuse('short');
  }
  const k = u32(d, FIELDS + SHAREHOLDERS + n);
  if (k > FLOW_EVENT_RULES.maxShareholders) {
    return refuse('malformed');
  }
  const tail = n + SHAREHOLDER_BYTES * k;
  const end = FIELDS + TRADE_END + tail;
  if (d.length < end) {
    return refuse('short');
  }
  const isBuy = bool(d, FIELDS + 48);
  if (isBuy === null) {
    return refuse('malformed');
  }
  const leg: CurveTradeLeg = Object.freeze({
    mint: key(d, FIELDS),
    user: key(d, FIELDS + 49),
    isBuy,
    tokens: u64(d, FIELDS + 40) as TokenUnits,
    solAmount: u64(d, FIELDS + 32) as Lamports,
    quoteMint: keyOrNull(d, FIELDS + QUOTE_MINT + tail),
    quoteAmount: u64(d, FIELDS + QUOTE_AMOUNT + tail),
    fee: u64(d, FIELDS + 161) as Lamports,
    creatorFee: u64(d, FIELDS + 209) as Lamports,
    multiHop: isMultiHop(d, FIELDS + IX_NAME, n),
    newer: d.length > end,
    bytes: d.length,
  });
  return Object.freeze({ ok: true, event: leg });
}

// BuyEvent: base_amount_out 8, quote_amount_in 56, pool 112, user 144, ix_name 393 (u32 n); the known end is the SDK
// layout's 486 + n (the public IDL's 478 + n plus `quote_transfer_fee`), as every live BuyEvent (VERIFIED_FACTS s.19).
const BUY_IX_NAME = 393;
const BUY_END = 486;

/** PumpSwap's BuyEvent for crowd flow. */
export function decodeSwapBuyLeg(payload: Uint8Array): EventParse<SwapBuyLeg> {
  const d = open(payload, FLOW_BUY);
  if (!(d instanceof Uint8Array)) {
    return d;
  }
  if (d.length < FIELDS + BUY_IX_NAME + 4) {
    return refuse('short');
  }
  const n = u32(d, FIELDS + BUY_IX_NAME);
  if (n > FLOW_EVENT_RULES.maxStringBytes) {
    return refuse('malformed');
  }
  const end = FIELDS + BUY_END + n;
  if (d.length < end) {
    return refuse('short');
  }
  const leg: SwapBuyLeg = Object.freeze({
    pool: key(d, FIELDS + 112),
    user: key(d, FIELDS + 144),
    baseOut: u64(d, FIELDS + 8) as TokenUnits,
    quoteIn: u64(d, FIELDS + 56),
    multiHop: isMultiHop(d, FIELDS + BUY_IX_NAME, n),
    newer: d.length > end,
    bytes: d.length,
  });
  return Object.freeze({ ok: true, event: leg });
}

// SellEvent: base_amount_in 8, user_quote_amount_out 104, pool 112, user 144; the known length is 449 (the IDL's 441
// plus one u64, as every live SellEvent; s.18, s.19).
const SELL_END = 441;

/** PumpSwap's SellEvent for crowd flow. */
export function decodeSwapSellLeg(payload: Uint8Array): EventParse<SwapSellLeg> {
  const d = open(payload, FLOW_SELL);
  if (!(d instanceof Uint8Array)) {
    return d;
  }
  const end = FIELDS + SELL_END;
  if (d.length < end) {
    return refuse('short');
  }
  const leg: SwapSellLeg = Object.freeze({
    pool: key(d, FIELDS + 112),
    user: key(d, FIELDS + 144),
    baseIn: u64(d, FIELDS + 8) as TokenUnits,
    quoteOut: u64(d, FIELDS + 104),
    newer: d.length > end,
    bytes: d.length,
  });
  return Object.freeze({ ok: true, event: leg });
}

const hex8 = (d: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < 8; i += 1) {
    s += (d[i] ?? 0).toString(16).padStart(2, '0');
  }
  return s;
};

const byDiscriminator = (rows: KnownEvents): ReadonlyMap<string, string> =>
  new Map(Object.entries(rows).map(([name, discriminator]) => [discriminator, name]));

const PUMP_NAMES = byDiscriminator(KNOWN_PUMP_EVENTS);
const PUMPSWAP_NAMES = byDiscriminator(KNOWN_PUMPSWAP_EVENTS);
const UNKNOWN: EventClass = Object.freeze({ kind: 'unknown' });

/**
 * A venue frame's `Program data:` payload, keyed by (program, discriminator): the venue's trade events go to their
 * decoders (which may refuse); any other event in that venue's IDL list is 'known' (counted, never decoded or
 * length-judged); anything else, a payload that is not bytes or is under 8 bytes included, is 'unknown'. The same
 * discriminator means nothing across programs (9 names are in both lists; Raydium LaunchLab writes `bddb...` too).
 */
export function classifyEvent(program: 'pump' | 'pumpswap', payload: Uint8Array): EventClass {
  const d = accountBytes(payload);
  if (d === null || d.length < 8) {
    return UNKNOWN;
  }
  const disc = hex8(d);
  if (program === 'pump') {
    if (disc === FLOW_EVENT_RULES.tradeEvent) {
      return Object.freeze({ kind: 'trade', leg: decodeCurveTradeLeg(d) });
    }
    const name = PUMP_NAMES.get(disc);
    return name === undefined ? UNKNOWN : Object.freeze({ kind: 'known', name });
  }
  if (program === 'pumpswap') {
    if (disc === FLOW_EVENT_RULES.buyEvent) {
      return Object.freeze({ kind: 'trade', leg: decodeSwapBuyLeg(d) });
    }
    if (disc === FLOW_EVENT_RULES.sellEvent) {
      return Object.freeze({ kind: 'trade', leg: decodeSwapSellLeg(d) });
    }
    const name = PUMPSWAP_NAMES.get(disc);
    return name === undefined ? UNKNOWN : Object.freeze({ kind: 'known', name });
  }
  return UNKNOWN;
}
