// The 3g fixture helpers (PHASE3_DESIGN s.20.15), part one (step 3g-1): the event encoders of s.20.6's three flow
// decoders and of the listed non-trade events, written by the test-engineer from the design text and VERIFIED_FACTS
// s.18 "U38 addendum", s.19 and its C109 addendum, before the decoders existed (D14). An extension of
// tests/unit/venues/event-layouts.ts (3f-1's encoder from the IDL order): its TradeEvent and SellEvent builders are
// reused, with the TradeEvent's fields after `shareholders` written out (quote_mint ... block0_fee, s.19) and a new
// BuyEvent encoder (the SDK's 41 fields: the IDL's 40 plus `quote_transfer_fee`). The note builder, `stats` and `page`
// join in 3g-3 and 3g-4.
//
// A payload is one `Program data:` part: bytes 0..7 the discriminator, the Borsh fields from byte 8. Offsets below count
// from byte 8 (as s.20.6 and events.ts's FIELDS); integers little-endian. Every mint, user and pool is synthetic: `synth`
// (s.7: sha256 of a fixed label, the fixture's name and an index; re-hashed onto the ed25519 curve for a user, off it
// for a program-owned account), or event-layouts.ts's keyBytes for the fields no decoder returns. No live payload, no
// person's or coin's address (D13). The C109 tables below hold names, discriminators and lengths only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeLogsResult } from '../../../src/chain/decode.ts';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { base58Exact, base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import { ROUTER_LABELS, type RouterLabel } from '../../../src/venues/labels.ts';
import { isOnCurve } from '../../../src/venues/pda.ts';
import { PROGRAMS, type KnownProgram } from '../../../src/venues/programs.ts';
import {
  SELL_DEFAULTS,
  TRADE_DEFAULTS,
  anchorEventDisc,
  buildSellEvent,
  buildTradeEvent,
  type EvKind,
  type EvSpec,
  type SellFields,
  type TradeFields,
  type TradeOptions,
} from '../venues/event-layouts.ts';
import { hexBytes, keyBytes, putUint } from '../venues/layouts.ts';

// ---------------------------------------------------------------- synthetic keys (s.7)

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array): Uint8Array => Uint8Array.from(createHash('sha256').update(b).digest());

/** s.7: synth(name, i) = sha256("fomo-bot fixture v1" | name | i), as 32 bytes. */
export function synth(name: string, i: number): Uint8Array {
  assert.ok(Number.isInteger(i) && i >= 0, 'an index from 0');
  return sha256(utf8(`fomo-bot fixture v1|${name}|${String(i)}`));
}
/** synth(name, i), re-hashed until it is on the ed25519 curve (a key that signs: a user). */
export function synthOnCurve(name: string, i: number): Uint8Array {
  let k = synth(name, i);
  while (!isOnCurve(k)) {
    k = sha256(k);
  }
  return k;
}
/** synth(name, i), re-hashed until it is off the curve (a program-owned account, such as a router's shared account). */
export function synthOffCurve(name: string, i: number): Uint8Array {
  let k = synth(name, i);
  while (isOnCurve(k)) {
    k = sha256(k);
  }
  return k;
}
export const addr = (k: Uint8Array): Address => address(base58Of(k));
export const ZERO32: Uint8Array = new Uint8Array(32);
const isZero = (k: Uint8Array): boolean => k.every((b) => b === 0);

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const le = (v: bigint, size: number): Uint8Array => {
  const b = new Uint8Array(size);
  putUint(b, 0, size, v);
  return b;
};
const bytesOfName = (n: string | Uint8Array): Uint8Array => (typeof n === 'string' ? utf8(n) : n);

function putField(b: Uint8Array, at: number, kind: EvKind, v: unknown): void {
  switch (kind) {
    case 'u8':
      putUint(b, at, 1, BigInt(v as number));
      return;
    case 'u64':
      putUint(b, at, 8, v as bigint);
      return;
    case 'i128':
      putUint(b, at, 16, v as bigint);
      return;
    case 'key': {
      const k = v as Uint8Array;
      assert.equal(k.length, 32, 'a key is 32 bytes');
      b.set(k, at);
      return;
    }
  }
}

/** The string every multi-hop TradeEvent and BuyEvent carries in `ix_name` (VERIFIED_FACTS s.19, "Multi-hop routes"). */
export const MULTI_HOP = 'multi_hop_swap';

// ---------------------------------------------------------------- the C109 lists (VERIFIED_FACTS s.19, C109 addendum)

/** [name as written in the IDL, its discriminator (IDL hex), the payload length (8 + the IDL's field bytes; a string or vec empty)]. */
export type KnownRow = readonly [name: string, disc: string, payload: number];

/** pump.json's `events` at e244b35, in IDL order (32). TradeEvent: 395 + n + 34k (n = k = 0 here); CreateEvent 272 + a + b + c; DistributeCreatorFeesEvent 188 + 34k. */
export const KNOWN_PUMP: readonly KnownRow[] = Object.freeze([
  ['AddQuoteControlMintEvent', 'a4af574a582d213e', 120],
  ['AdminCtoEvent', '6e7ce262aaff1178', 204],
  ['AdminSetIdlAuthorityEvent', 'f53b46224bb96d5c', 40],
  ['AdminUpdateTokenIncentivesEvent', '93fa6c78f71d43de', 88],
  ['ClaimCashbackEvent', 'e2d6f62107f293e5', 72],
  ['ClaimTokenIncentivesEvent', '4facf631cd5bcee8', 104],
  ['CloseUserVolumeAccumulatorEvent', '929fbdac925838f4', 80],
  ['CollectCreatorFeeEvent', '7a027f010ebf0caf', 88],
  ['CompleteEvent', '5f72619cd42e9808', 144],
  ['CompletePumpAmmMigrationEvent', 'bde95db95c94ea94', 200],
  ['CreateEvent', '1b72a94ddeeb6376', 272],
  ['DistributeCreatorFeesEvent', 'a537817004b3ca28', 188],
  ['DistributeFeeToHoldersEvent', 'e3bed7ceb0b4a584', 96],
  ['ExtendAccountEvent', '6161d7905d92167c', 96],
  ['InitUserVolumeAccumulatorEvent', '86240d48e86582d8', 80],
  ['MigrateBondingCurveCreatorEvent', '9ba768dcd56cf303', 176],
  ['MinimumDistributableFeeEvent', 'a8d884efebb63134', 25],
  ['PostCompleteBuyEvent', '6fb06d8b316cd5fb', 240],
  ['RemoveQuoteControlMintEvent', '2e21568600d5d130', 112],
  ['ReservedFeeRecipientsEvent', '2bbcfa12dd4bbb5f', 272],
  ['SetCreatorEvent', 'ed347b25f5fb48d2', 112],
  ['SetMetaplexCreatorEvent', '8ecb06207f69bfa2', 144],
  ['SetParamsEvent', 'dfc39ff63e308f83', 433],
  ['SetQuoteControlAdminEvent', '4af88d45ca511ef7', 144],
  ['SetQuoteControlMintReservesEvent', 'a943276d6686b6e8', 128],
  ['SetQuoteControlReservesAdminEvent', '43fbb3b6575ca921', 144],
  ['SweepBondingCurveFeeEvent', '742b4dbd117a482b', 153],
  ['SyncUserVolumeAccumulatorEvent', 'c57aa77c74515bff', 64],
  ['TradeEvent', 'bddb7fd34ee661ee', 395],
  ['UpdateCreatorFeeConfigEvent', '98c67c7c6af67fbf', 65],
  ['UpdateGlobalAuthorityEvent', 'b6c3892a23cecff7', 112],
  ['UpdateMayhemVirtualParamsEvent', '757be4b6a1a8dcd6', 96],
] as const);

/** pump_amm.json's `events` at e244b35, in IDL order (27). BuyEvent: the IDL's 486 + n (live 494 + n); SellEvent the IDL's 441 (live 449). */
export const KNOWN_PUMPSWAP: readonly KnownRow[] = Object.freeze([
  ['AdminCtoPoolEvent', '2f23a3f9969d937a', 162],
  ['AdminUpdateTokenIncentivesEvent', '93fa6c78f71d43de', 88],
  ['BoostBuyAndBurnEvent', '3f451c16305cc2b9', 208],
  ['BuyEvent', '67f4521f2cf57777', 486],
  ['ClaimCashbackEvent', 'e2d6f62107f293e5', 72],
  ['ClaimTokenIncentivesEvent', '4facf631cd5bcee8', 104],
  ['CloseUserVolumeAccumulatorEvent', '929fbdac925838f4', 80],
  ['CollectCoinCreatorFeeEvent', 'e8f5c2eeeada3a59', 120],
  ['CreateConfigEvent', '6b34598137e25116', 360],
  ['CreatePoolEvent', 'b1310cd2a076a774', 344],
  ['DepositEvent', '78f83d531f8e6b90', 256],
  ['DisableEvent', '6bfdc14ce4ca1b68', 53],
  ['ExtendAccountEvent', '6161d7905d92167c', 96],
  ['InitBoostEvent', 'ae7c4af90451f611', 136],
  ['InitUserVolumeAccumulatorEvent', '86240d48e86582d8', 80],
  ['MigratePoolCoinCreatorEvent', 'aadd52c793a5f72e', 176],
  ['ReservedFeeRecipientsEvent', '2bbcfa12dd4bbb5f', 272],
  ['SellEvent', '3e2f370aa503dc2a', 441],
  ['SetBondingCurveCoinCreatorEvent', 'f2e7eb664163bdd3', 144],
  ['SetBoostAuthorityEvent', '5980f08d5bca4769', 112],
  ['SetMetaplexCoinCreatorEvent', '966bc77b7ccf66e4', 144],
  ['SweepPoolFeeEvent', '82a42461e48287a5', 185],
  ['SyncUserVolumeAccumulatorEvent', 'c57aa77c74515bff', 64],
  ['UpdateAdminEvent', 'e198ab57f63f42ea', 80],
  ['UpdateCreatorFeeConfigEvent', '98c67c7c6af67fbf', 57],
  ['UpdateFeeConfigEvent', '5a1741233ef4bcd0', 360],
  ['WithdrawEvent', '1609851aa02c47c0', 256],
] as const);

export type Venue = 'pump' | 'pumpswap';
export const listOf = (v: Venue): readonly KnownRow[] => (v === 'pump' ? KNOWN_PUMP : KNOWN_PUMPSWAP);
/** The trade events of each list: routed to their decoders, never `known`. */
export const TRADE_NAMES: Readonly<Record<Venue, readonly string[]>> = Object.freeze({ pump: Object.freeze(['TradeEvent']), pumpswap: Object.freeze(['BuyEvent', 'SellEvent']) });
/** The 9 names in both lists (C109: same name, same discriminator; ExtendAccountEvent and UpdateCreatorFeeConfigEvent differ in layout). */
export const SHARED_NAMES: readonly string[] = Object.freeze(KNOWN_PUMP.map(([n]) => n).filter((n) => KNOWN_PUMPSWAP.some(([m]) => m === n)));
/** Names in one list only, trade events left out. */
export const ONLY_IN: Readonly<Record<Venue, readonly string[]>> = Object.freeze({
  pump: Object.freeze(KNOWN_PUMP.map(([n]) => n).filter((n) => !SHARED_NAMES.includes(n) && !TRADE_NAMES.pump.includes(n))),
  pumpswap: Object.freeze(KNOWN_PUMPSWAP.map(([n]) => n).filter((n) => !SHARED_NAMES.includes(n) && !TRADE_NAMES.pumpswap.includes(n))),
});
/** A list as the {name: discriminator} object this suite reads FLOW_EVENT_RULES.knownPump / knownPumpSwap as (R1). */
export const asRecord = (rows: readonly KnownRow[]): Record<string, string> => Object.fromEntries(rows.map(([n, d]) => [n, d]));

/**
 * A listed non-trade event of `program`: its C109 discriminator, then zeros up to that program's IDL payload length
 * (C109: UpdateCreatorFeeConfigEvent is 65 B on pump.fun and 57 B on PumpSwap). Zeros are a valid Borsh body (an empty
 * string or vec has a zero length). `length` (from 8) or `fill` change the body, for the "never length-judged" tests.
 */
export function knownEvent(program: Venue, name: string, o: { readonly length?: number; readonly fill?: number } = {}): Uint8Array {
  const row = listOf(program).find(([n]) => n === name);
  assert.ok(row !== undefined, `${name} is in ${program}'s list`);
  assert.ok(!TRADE_NAMES[program].includes(name), 'a trade event is built by tradeEvent, buyEvent or sellEvent');
  const len = o.length ?? row[2];
  assert.ok(Number.isInteger(len) && len >= 8, 'at least the discriminator');
  const b = new Uint8Array(len).fill(o.fill ?? 0);
  b.set(hexBytes(row[1]), 0);
  return b;
}

// ---------------------------------------------------------------- pump.fun TradeEvent (37 fields; s.20.6)

/** The fields after `shareholders` (s.19, "TradeEvent live"): offsets at n = k = 0 (the real one is off + n + 34k). */
export interface CurveTail {
  quoteMint: Uint8Array;
  quoteAmount: bigint;
  virtualQuoteReserves: bigint;
  realQuoteReserves: bigint;
  holderRewardsBps: bigint;
  holderRewards: bigint;
  creatorFeeUnclaimed: bigint;
  quoteTransferFee: bigint;
  block0Fee: bigint;
}
export const TRADE_TAIL: readonly EvSpec<keyof CurveTail>[] = Object.freeze([
  { name: 'quoteMint', off: 291, kind: 'key' },
  { name: 'quoteAmount', off: 323, kind: 'u64' },
  { name: 'virtualQuoteReserves', off: 331, kind: 'u64' },
  { name: 'realQuoteReserves', off: 339, kind: 'u64' },
  { name: 'holderRewardsBps', off: 347, kind: 'u64' },
  { name: 'holderRewards', off: 355, kind: 'u64' },
  { name: 'creatorFeeUnclaimed', off: 363, kind: 'u64' },
  { name: 'quoteTransferFee', off: 371, kind: 'u64' },
  { name: 'block0Fee', off: 379, kind: 'u64' },
] as const);
/** The quote mint's offset at n = k = 0, and the known end (387 + n + 34k from byte 8). */
export const QUOTE_MINT_AT = 291;
export const QUOTE_AMOUNT_AT = 323;
export const TRADE_END_AT = 387;
/** The payload length of the known 37-field layout: 8 + 387 + n + 34k = 395 + n + 34k. */
export const tradeKnownEnd = (n: number, k: number): number => 8 + TRADE_END_AT + n + 34 * k;
/** The 35-field form (IDL 639b87f) ends at creator_fee_unclaimed: 8 + 371 + n + 34k. */
export const trade35End = (n: number, k: number): number => 8 + 371 + n + 34 * k;

/** Every tail field different, several non-zero bytes each; the quote mint zero (SOL) by default. */
export const TAIL_DEFAULTS: Readonly<CurveTail> = Object.freeze({
  quoteMint: ZERO32,
  quoteAmount: 70_123_456_789n,
  virtualQuoteReserves: 31_000_000_017n,
  realQuoteReserves: 1_000_000_019n,
  holderRewardsBps: 23n,
  holderRewards: 4_321_029n,
  creatorFeeUnclaimed: 98_765_431n,
  quoteTransferFee: 37n,
  block0Fee: 41n,
});

export type TradeSpec = Partial<Omit<TradeFields, 'tail' | 'ixName'>> &
  Partial<CurveTail> & {
    readonly ixName?: string | Uint8Array;
    /** Bytes after block0_fee (fields a newer layout appends). */
    readonly extra?: Uint8Array;
    readonly ixNameLength?: number;
    readonly shareholderCount?: number;
    readonly disc?: string;
  };

/** The synthetic mint and user of the flow fixtures (a user signs, so on the curve). */
export const FLOW_MINT: Uint8Array = synth('flow-mint', 1);
export const FLOW_USER: Uint8Array = synthOnCurve('flow-user', 1);
export const FLOW_POOL: Uint8Array = synth('flow-pool', 1);

const tailOf = (s: TradeSpec): Uint8Array => {
  const t: CurveTail = { ...TAIL_DEFAULTS };
  for (const spec of TRADE_TAIL) {
    const v = s[spec.name];
    if (v !== undefined) {
      (t as unknown as Record<string, unknown>)[spec.name] = v;
    }
  }
  const b = new Uint8Array(TRADE_END_AT - QUOTE_MINT_AT);
  for (const spec of TRADE_TAIL) {
    putField(b, spec.off - QUOTE_MINT_AT, spec.kind, t[spec.name]);
  }
  return b;
};

/** A pump.fun TradeEvent: any ix_name (n), shareholders (k), quote mint, fees and extra bytes (s.20.15). */
export function tradeEvent(s: TradeSpec = {}): Uint8Array {
  const fields: Partial<TradeFields> = { mint: FLOW_MINT, user: FLOW_USER };
  for (const [k, v] of Object.entries(s)) {
    if (k in TRADE_DEFAULTS && k !== 'ixName' && k !== 'tail' && v !== undefined) {
      (fields as Record<string, unknown>)[k] = v;
    }
  }
  if (s.ixName !== undefined) {
    fields.ixName = bytesOfName(s.ixName);
  }
  fields.tail = concat(tailOf(s), s.extra ?? new Uint8Array(0));
  const opts: { ixNameLength?: number; shareholderCount?: number; disc?: string } = {};
  if (s.ixNameLength !== undefined) {
    opts.ixNameLength = s.ixNameLength;
  }
  if (s.shareholderCount !== undefined) {
    opts.shareholderCount = s.shareholderCount;
  }
  if (s.disc !== undefined) {
    opts.disc = s.disc;
  }
  return buildTradeEvent(fields, opts as TradeOptions);
}

/** n and k of a spec. */
export const tradeNK = (s: TradeSpec = {}): { readonly n: number; readonly k: number } => ({
  n: (s.ixName === undefined ? TRADE_DEFAULTS.ixName : bytesOfName(s.ixName)).length,
  k: (s.shareholders ?? TRADE_DEFAULTS.shareholders).length,
});

/** Where a field of the tail sits in the payload (discriminator included) for n and k. */
export const tailAt = (name: keyof CurveTail, n: number, k: number): number => 8 + (TRADE_TAIL.find((t) => t.name === name)?.off ?? NaN) + n + 34 * k;

/** What decodeCurveTradeLeg gives for tradeEvent(s), by s.20.1's CurveTradeLeg and s.20.6, for a payload of `len` bytes. */
export function expectCurveLeg(s: TradeSpec = {}, len?: number): object {
  const f = { ...TRADE_DEFAULTS, mint: FLOW_MINT, user: FLOW_USER, ...s };
  const name = s.ixName === undefined ? TRADE_DEFAULTS.ixName : bytesOfName(s.ixName);
  const { n, k } = tradeNK(s);
  const quoteMint = s.quoteMint ?? TAIL_DEFAULTS.quoteMint;
  const bytes = len ?? tradeEvent(s).length;
  return {
    mint: addr(f.mint),
    user: addr(f.user),
    isBuy: f.isBuy === 1,
    tokens: f.tokenAmount,
    solAmount: f.solAmount,
    quoteMint: isZero(quoteMint) ? null : addr(quoteMint),
    quoteAmount: s.quoteAmount ?? TAIL_DEFAULTS.quoteAmount,
    fee: f.fee,
    creatorFee: f.creatorFee,
    multiHop: name.length === MULTI_HOP.length && name.every((b, i) => b === MULTI_HOP.charCodeAt(i)),
    newer: bytes > tradeKnownEnd(n, k),
    bytes,
  };
}

// ---------------------------------------------------------------- PumpSwap BuyEvent (the SDK's 41 fields; s.20.6)

export interface BuyFields {
  timestamp: bigint;
  baseAmountOut: bigint;
  maxQuoteAmountIn: bigint;
  userBaseTokenReserves: bigint;
  userQuoteTokenReserves: bigint;
  poolBaseTokenReserves: bigint;
  poolQuoteTokenReserves: bigint;
  quoteAmountIn: bigint;
  lpFeeBasisPoints: bigint;
  lpFee: bigint;
  protocolFeeBasisPoints: bigint;
  protocolFee: bigint;
  quoteAmountInWithLpFee: bigint;
  userQuoteAmountIn: bigint;
  pool: Uint8Array;
  user: Uint8Array;
  userBaseTokenAccount: Uint8Array;
  userQuoteTokenAccount: Uint8Array;
  protocolFeeRecipient: Uint8Array;
  protocolFeeRecipientTokenAccount: Uint8Array;
  coinCreator: Uint8Array;
  coinCreatorFeeBasisPoints: bigint;
  coinCreatorFee: bigint;
  trackVolume: number;
  totalUnclaimedTokens: bigint;
  totalClaimedTokens: bigint;
  currentSolVolume: bigint;
  lastUpdateTimestamp: bigint;
  minBaseAmountOut: bigint;
  cashbackFeeBasisPoints: bigint;
  cashback: bigint;
  buybackFeeBasisPoints: bigint;
  buybackFee: bigint;
  virtualQuoteReserves: bigint;
  canBoost: number;
  baseSupply: bigint;
  holderRewardsBps: bigint;
  holderRewards: bigint;
  creatorFeeUnclaimed: bigint;
  quoteTransferFee: bigint;
}
type ShiftedBuyName =
  | 'cashbackFeeBasisPoints'
  | 'cashback'
  | 'buybackFeeBasisPoints'
  | 'buybackFee'
  | 'virtualQuoteReserves'
  | 'canBoost'
  | 'baseSupply'
  | 'holderRewardsBps'
  | 'holderRewards'
  | 'creatorFeeUnclaimed'
  | 'quoteTransferFee';
/** s.19 "BuyEvent has a string": the fixed fields 0..393. */
export const BUY_FIXED: readonly EvSpec<Exclude<keyof BuyFields, ShiftedBuyName>>[] = Object.freeze([
  { name: 'timestamp', off: 0, kind: 'u64' },
  { name: 'baseAmountOut', off: 8, kind: 'u64' },
  { name: 'maxQuoteAmountIn', off: 16, kind: 'u64' },
  { name: 'userBaseTokenReserves', off: 24, kind: 'u64' },
  { name: 'userQuoteTokenReserves', off: 32, kind: 'u64' },
  { name: 'poolBaseTokenReserves', off: 40, kind: 'u64' },
  { name: 'poolQuoteTokenReserves', off: 48, kind: 'u64' },
  { name: 'quoteAmountIn', off: 56, kind: 'u64' },
  { name: 'lpFeeBasisPoints', off: 64, kind: 'u64' },
  { name: 'lpFee', off: 72, kind: 'u64' },
  { name: 'protocolFeeBasisPoints', off: 80, kind: 'u64' },
  { name: 'protocolFee', off: 88, kind: 'u64' },
  { name: 'quoteAmountInWithLpFee', off: 96, kind: 'u64' },
  { name: 'userQuoteAmountIn', off: 104, kind: 'u64' },
  { name: 'pool', off: 112, kind: 'key' },
  { name: 'user', off: 144, kind: 'key' },
  { name: 'userBaseTokenAccount', off: 176, kind: 'key' },
  { name: 'userQuoteTokenAccount', off: 208, kind: 'key' },
  { name: 'protocolFeeRecipient', off: 240, kind: 'key' },
  { name: 'protocolFeeRecipientTokenAccount', off: 272, kind: 'key' },
  { name: 'coinCreator', off: 304, kind: 'key' },
  { name: 'coinCreatorFeeBasisPoints', off: 336, kind: 'u64' },
  { name: 'coinCreatorFee', off: 344, kind: 'u64' },
  { name: 'trackVolume', off: 352, kind: 'u8' },
  { name: 'totalUnclaimedTokens', off: 353, kind: 'u64' },
  { name: 'totalClaimedTokens', off: 361, kind: 'u64' },
  { name: 'currentSolVolume', off: 369, kind: 'u64' },
  { name: 'lastUpdateTimestamp', off: 377, kind: 'u64' },
  { name: 'minBaseAmountOut', off: 385, kind: 'u64' },
] as const);
/** `ix_name`: a u32 length n at 393, then n bytes from 397. */
export const BUY_IX_NAME_AT = 393;
/** The fields after ix_name, each at off + n; quote_transfer_fee (478 + n) is the SDK's 41st, the IDL's end is 478 + n. */
export const BUY_SHIFTED: readonly EvSpec<ShiftedBuyName>[] = Object.freeze([
  { name: 'cashbackFeeBasisPoints', off: 397, kind: 'u64' },
  { name: 'cashback', off: 405, kind: 'u64' },
  { name: 'buybackFeeBasisPoints', off: 413, kind: 'u64' },
  { name: 'buybackFee', off: 421, kind: 'u64' },
  { name: 'virtualQuoteReserves', off: 429, kind: 'i128' },
  { name: 'canBoost', off: 445, kind: 'u8' },
  { name: 'baseSupply', off: 446, kind: 'u64' },
  { name: 'holderRewardsBps', off: 454, kind: 'u64' },
  { name: 'holderRewards', off: 462, kind: 'u64' },
  { name: 'creatorFeeUnclaimed', off: 470, kind: 'u64' },
  { name: 'quoteTransferFee', off: 478, kind: 'u64' },
] as const);
/** The known payload length: 8 + 486 + n = 494 + n (the IDL's 486 + n plus quote_transfer_fee). */
export const buyKnownEnd = (n: number): number => 8 + 486 + n;
/** The IDL's own payload length, 486 + n (C109): 8 bytes short of the known end. */
export const buyIdlEnd = (n: number): number => 8 + 478 + n;

export const BUY_DEFAULTS: Readonly<BuyFields> = Object.freeze({
  timestamp: 1_765_000_003n,
  baseAmountOut: 444_333_222_111_001n,
  maxQuoteAmountIn: 12_345_678_901n,
  userBaseTokenReserves: 3_000_000_000_007n,
  userQuoteTokenReserves: 8_888_889n,
  poolBaseTokenReserves: 206_900_222_333_444n,
  poolQuoteTokenReserves: 85_432_109_876n,
  quoteAmountIn: 10_101_010_103n,
  lpFeeBasisPoints: 20n,
  lpFee: 20_202_021n,
  protocolFeeBasisPoints: 5n,
  protocolFee: 5_050_507n,
  quoteAmountInWithLpFee: 10_121_212_127n,
  userQuoteAmountIn: 10_222_333_441n,
  pool: FLOW_POOL,
  user: FLOW_USER,
  userBaseTokenAccount: keyBytes(150),
  userQuoteTokenAccount: keyBytes(151),
  protocolFeeRecipient: keyBytes(152),
  protocolFeeRecipientTokenAccount: keyBytes(153),
  coinCreator: keyBytes(154),
  coinCreatorFeeBasisPoints: 95n,
  coinCreatorFee: 95_959_597n,
  trackVolume: 1,
  totalUnclaimedTokens: 111_222_331n,
  totalClaimedTokens: 222_333_449n,
  currentSolVolume: 333_444_557n,
  lastUpdateTimestamp: 1_765_000_004n,
  minBaseAmountOut: 0x1122_3344_5566_7788n,
  cashbackFeeBasisPoints: 7n,
  cashback: 7_070_709n,
  buybackFeeBasisPoints: 4_000n,
  buybackFee: 2_020_203n,
  virtualQuoteReserves: 26_000_000_029n,
  canBoost: 1,
  baseSupply: 1_000_000_000_000_003n,
  holderRewardsBps: 13n,
  holderRewards: 14_143n,
  creatorFeeUnclaimed: 15_157n,
  quoteTransferFee: 0n,
});

export type BuySpec = Partial<BuyFields> & {
  readonly ixName?: string | Uint8Array;
  readonly ixNameLength?: number;
  /** Bytes after quote_transfer_fee (fields a newer layout appends). */
  readonly extra?: Uint8Array;
  readonly disc?: string;
};
export const BUY_DISC = anchorEventDisc('BuyEvent');

/** A PumpSwap BuyEvent in the SDK's order (41 fields); ix_name "buy_v2" by default (the live 500 B). */
export function buyEvent(s: BuySpec = {}): Uint8Array {
  const f: BuyFields = { ...BUY_DEFAULTS };
  for (const [k, v] of Object.entries(s)) {
    if (k in BUY_DEFAULTS && v !== undefined) {
      (f as unknown as Record<string, unknown>)[k] = v;
    }
  }
  const name = bytesOfName(s.ixName ?? 'buy_v2');
  const n = name.length;
  const extra = s.extra ?? new Uint8Array(0);
  const b = new Uint8Array(buyKnownEnd(n) + extra.length);
  b.set(hexBytes(s.disc ?? BUY_DISC), 0);
  for (const spec of BUY_FIXED) {
    putField(b, 8 + spec.off, spec.kind, f[spec.name]);
  }
  putUint(b, 8 + BUY_IX_NAME_AT, 4, BigInt(s.ixNameLength ?? n));
  b.set(name, 8 + BUY_IX_NAME_AT + 4);
  for (const spec of BUY_SHIFTED) {
    putField(b, 8 + spec.off + n, spec.kind, f[spec.name]);
  }
  b.set(extra, buyKnownEnd(n));
  return b;
}

/** What decodeSwapBuyLeg gives for buyEvent(s), by s.20.1's SwapBuyLeg and s.20.6, for a payload of `len` bytes. */
export function expectSwapBuyLeg(s: BuySpec = {}, len?: number): object {
  const f = { ...BUY_DEFAULTS, ...s };
  const name = bytesOfName(s.ixName ?? 'buy_v2');
  const bytes = len ?? buyEvent(s).length;
  return {
    pool: addr(f.pool),
    user: addr(f.user),
    baseOut: f.baseAmountOut,
    quoteIn: f.quoteAmountIn,
    multiHop: name.length === MULTI_HOP.length && name.every((b, i) => b === MULTI_HOP.charCodeAt(i)),
    newer: bytes > buyKnownEnd(name.length),
    bytes,
  };
}

// ---------------------------------------------------------------- PumpSwap SellEvent (33 IDL fields + quote_transfer_fee)

/** The known payload length (s.18 U38: the IDL's 441 plus one u64). */
export const SELL_KNOWN = 449;
export const SELL_IDL = 441;

export type SellSpec = Partial<SellFields> & {
  readonly quoteTransferFee?: bigint;
  /** Bytes after quote_transfer_fee. */
  readonly extra?: Uint8Array;
  readonly disc?: string;
};

/** A PumpSwap SellEvent: event-layouts.ts's 33 fields, then quote_transfer_fee (0 by default: the live 449 B), then `extra`. */
export function sellEvent(s: SellSpec = {}): Uint8Array {
  const fields: Partial<SellFields> = { pool: FLOW_POOL, user: FLOW_USER };
  for (const [k, v] of Object.entries(s)) {
    if (k in SELL_DEFAULTS && v !== undefined) {
      (fields as Record<string, unknown>)[k] = v;
    }
  }
  const trailing = concat(le(s.quoteTransferFee ?? 0n, 8), s.extra ?? new Uint8Array(0));
  return s.disc === undefined ? buildSellEvent(fields, trailing) : buildSellEvent(fields, trailing, s.disc);
}

/** What decodeSwapSellLeg gives for sellEvent(s), by s.20.1's SwapSellLeg and s.20.6, for a payload of `len` bytes. */
export function expectSwapSellLeg(s: SellSpec = {}, len?: number): object {
  const f = { ...SELL_DEFAULTS, pool: FLOW_POOL, user: FLOW_USER, ...s };
  const bytes = len ?? sellEvent(s).length;
  return { pool: addr(f.pool), user: addr(f.user), baseIn: f.baseAmountIn, quoteOut: f.userQuoteAmountOut, newer: bytes > SELL_KNOWN, bytes };
}

// ---------------------------------------------------------------- the live golden sizes (VERIFIED_FACTS s.19; s.20.15)

/** [ix_name, payload length, is a buy] of the live TradeEvents (395 + n, k = 0). */
export const TRADE_GOLDEN: readonly (readonly [string, number, 0 | 1])[] = Object.freeze([
  ['buy', 398, 1],
  ['sell', 399, 0],
  ['buy_exact_quote_in', 413, 1],
  ['buy_exact_sol_in', 411, 1],
  [MULTI_HOP, 409, 1],
] as const);
/** [ix_name, payload length] of the live BuyEvents (494 + n). */
export const BUY_GOLDEN: readonly (readonly [string, number])[] = Object.freeze([
  ['buy_v2', 500],
  ['buy_exact_quote_in_v2', 515],
  ['buy_exact_quote_in', 512],
  [MULTI_HOP, 508],
  ['buy', 497],
] as const);

// ---------------------------------------------------------------- notes (s.20.15, part two: step 3g-3)
//
// `note` writes a transaction's log lines from a tree of frames, as agave writes them (VERIFIED_FACTS s.11 and s.19), and
// reads them back through chain/decode.ts, so each line is a real UntrustedText and the answer is what chain/ws.ts queues.
// Program ids come from venues/programs.ts and venues/labels.ts (imported, never written: A8); every "other" program is
// a synthetic key. tests/unit/fomo/flow-fixtures.test.ts checks the builder against the real parser.

/** A program: its name in venues/programs.ts or venues/labels.ts, or any other id (otherProgram). */
export type Who = KnownProgram | RouterLabel | Address;
const PROGRAM_IDS: ReadonlyMap<string, Address> = new Map<string, Address>([...Object.entries(PROGRAMS), ...Object.entries(ROUTER_LABELS)]);
export const programId = (who: Who): Address => PROGRAM_IDS.get(who) ?? address(who);
/** The i-th synthetic program the parser does not know ('other'). */
export const otherProgram = (i: number): Address => addr(synth('program', i));
/** A synthetic 64-byte signature. */
export const synthSig = (name: string, i: number): Uint8Array => concat(synth(name, 2 * i), synth(name, 2 * i + 1));

/** One log line: a `Program data:` line of these parts, a `Program log:` line, or a line as written. */
export type LineSpec = { readonly data: readonly Uint8Array[] } | { readonly log: string } | { readonly raw: string };
/** How a frame ends: `success`, `failed: <error>`, the `success` of another program (a broken note), or no end line (broken). */
export type FrameEnd = 'success' | { readonly failed: string } | { readonly successOf: Who } | 'open';
export interface FrameSpec {
  readonly program: Who;
  /** What it writes and invokes, in order. A Uint8Array is a `Program data:` line of that one part (an event). */
  readonly body?: readonly NoteItem[];
  readonly end?: FrameEnd;
  /** The number written in `invoke [n]` in place of the real depth (a broken note). */
  readonly depth?: number;
}
export type NoteItem = Uint8Array | LineSpec | FrameSpec;

export const frame = (program: Who, body: readonly NoteItem[] = [], end: FrameEnd = 'success'): FrameSpec => ({ program, body, end });
/** A data line of several parts (or of none, or an empty one): the parser's `oddData`. */
export const dataLine = (...parts: readonly Uint8Array[]): LineSpec => ({ data: parts });
export const logLine = (text: string): LineSpec => ({ log: text });
export const rawLine = (text: string): LineSpec => ({ raw: text });

/** The lines of these items, the frames among them opened at `depth`. */
export function noteLines(items: readonly NoteItem[], depth = 1): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item instanceof Uint8Array) {
      out.push(`Program data: ${base64Of(item)}`);
    } else if ('data' in item) {
      out.push(`Program data: ${item.data.map((p) => base64Of(p)).join(' ')}`);
    } else if ('log' in item) {
      out.push(`Program log: ${item.log}`);
    } else if ('raw' in item) {
      out.push(item.raw);
    } else {
      const id = programId(item.program);
      const end = item.end ?? 'success';
      out.push(`Program ${id} invoke [${String(item.depth ?? depth)}]`, ...noteLines(item.body ?? [], depth + 1));
      if (end === 'success') {
        out.push(`Program ${id} success`);
      } else if (end !== 'open') {
        out.push('failed' in end ? `Program ${id} failed: ${end.failed}` : `Program ${programId(end.successOf)} success`);
      }
    }
  }
  return out;
}

/** A transaction's `err` as the node writes it (JSON): null, a unit variant's name, or a one-key object. */
export type NoteErr = null | string | { readonly [variant: string]: unknown };
/** The most common live failure (VERIFIED_FACTS s.19): the router's Custom 6001. */
export const ERR_6001: NoteErr = Object.freeze({ InstructionError: [2, { Custom: 6_001 }] });

export interface NoteSpec {
  /** The top-level instructions, in order. */
  readonly frames?: readonly NoteItem[];
  readonly err?: NoteErr;
  /** `Log truncated` in place of line `truncate` (from 0) and all after it: noteLines(frames) gives the lines. */
  readonly truncate?: number;
  /** After the frames, an end line with no frame open (an end off the stack): the note is broken. */
  readonly broken?: boolean;
  /** Lines written after everything else, `Log truncated` included, as they are. */
  readonly tail?: readonly string[];
  readonly slot?: bigint;
  /** 64 bytes; by default a synthetic one of its own for each `seq`. */
  readonly signature?: Uint8Array;
  readonly sub?: number;
  readonly round?: number;
  readonly seq?: number;
  readonly generation?: number;
}
export const NOTE_SLOT = 387_000_123n;

/**
 * One LogsNote as chain/ws.ts queues it: frozen, its slot, signature, err and lines read by chain/decode.ts. A note the
 * node cannot send (a bad signature, a cloned line) is a spread of one: `{ ...note(), signature: 'x' as Signature }`.
 */
export function note(s: NoteSpec = {}): LogsNote {
  const seq = s.seq ?? 1;
  const all = noteLines(s.frames ?? []);
  if (s.broken === true) {
    all.push(`Program ${programId('spl-token')} success`);
  }
  assert.ok(s.truncate === undefined || (Number.isInteger(s.truncate) && s.truncate >= 0 && s.truncate <= all.length), 'the cut is at a line');
  const texts = [...(s.truncate === undefined ? all : [...all.slice(0, s.truncate), 'Log truncated']), ...(s.tail ?? [])];
  const sig = base58Of(s.signature ?? synthSig('flow-note', seq));
  const json = `{"context":{"slot":${String(s.slot ?? NOTE_SLOT)}},"value":{"signature":${JSON.stringify(sig)},"err":${JSON.stringify(s.err ?? null)},"logs":${JSON.stringify(texts)}}}`;
  const d = decodeLogsResult(parseLossless(json));
  assert.ok(d.ok, 'the note is one chain/decode.ts reads');
  const v = d.value;
  return Object.freeze({ sub: s.sub ?? 0, round: s.round ?? 1, seq, generation: s.generation ?? 1, slot: v.slot, signature: v.signature, err: v.err, logs: v.logs });
}

/** What the reader hands to tradeOf beside the parsed lines (s.20.2 steps 4, 5 and 8), structurally fomo/trades.ts's NoteMeta. */
export interface NoteFacts {
  readonly slot: Slot;
  readonly monoMs: number;
  readonly late: boolean;
  readonly failed: boolean;
  readonly signatureBytes: Uint8Array;
}
export function metaOf(n: LogsNote, o: { readonly monoMs?: number; readonly late?: boolean } = {}): NoteFacts {
  const signatureBytes = base58Exact(n.signature, 64);
  assert.ok(signatureBytes !== null, 'a 64-byte signature');
  return Object.freeze({ slot: n.slot, monoMs: o.monoMs ?? 5_000, late: o.late ?? false, failed: n.err !== null, signatureBytes });
}

// ---------------------------------------------------------------- live shapes as frame trees (VERIFIED_FACTS s.19)

/** The 3-byte line DFlow writes in its own frame in place of an event. */
export const DFLOW_LINE: Uint8Array = Uint8Array.of(0x64, 0x72, 0x30);
/** DFlow's two-part line (0.36% of notes): 4 + 56 B, odd data to the parser. */
export const DFLOW_TWO_PART: LineSpec = dataLine(new Uint8Array(4).fill(0x11), new Uint8Array(56).fill(0x22));

/**
 * One instruction of a venue as live: the program's log line, what it invokes first (`inside`), its events, one line
 * each, then its self-invoke (`emit_cpi!`), a frame of the same program that writes no line.
 */
export const venueFrame = (venue: Venue, events: readonly NoteItem[], inside: readonly NoteItem[] = []): FrameSpec =>
  frame(venue, [logLine('Instruction: Swap'), ...inside, ...events, frame(venue)]);
/** The accumulator instructions the routers put around most trades; each writes its own event in its own frame. */
export const accInit = (venue: Venue): FrameSpec => venueFrame(venue, [knownEvent(venue, 'InitUserVolumeAccumulatorEvent')]);
export const accClose = (venue: Venue): FrameSpec => venueFrame(venue, [knownEvent(venue, 'CloseUserVolumeAccumulatorEvent')]);
/** A PumpSwap trade frame, and a pump.fun one: each calls the pump fees program (a program of its own) and SPL Token inside. */
export const poolTrade = (...events: readonly NoteItem[]): FrameSpec => venueFrame('pumpswap', events, [frame('pump-fees'), frame('spl-token')]);
export const curveTrade = (...events: readonly NoteItem[]): FrameSpec => venueFrame('pump', events, [frame('pump-fees'), frame('spl-token')]);

/** FOMO's top level around the router (s.19): [ATA create], the router, [`prepare_vault`], SPL Token (the fee), System. */
export const topLevel = (...router: readonly NoteItem[]): readonly NoteItem[] => [frame('ata', [frame('system'), frame('spl-token')]), ...router, frame(otherProgram(900)), frame('spl-token'), frame('system')];

/** The i-th hop's synthetic pool and curve mint. */
export const hopPool = (i: number): Uint8Array => synth('hop-pool', i);
export const hopMint = (i: number): Uint8Array => synth('hop-mint', i);

export interface MultiHopShape {
  readonly name: string;
  /** Notes in the 60 live minutes (VERIFIED_FACTS s.19: 89 in all). */
  readonly live: number;
  /** The one PumpSwap frame that holds the route. */
  readonly route: FrameSpec;
  /** Its events in frame order (the PumpSwap frame's own, then each curve hop's): venue, side and hop index. */
  readonly legs: readonly (readonly ['pumpswap' | 'pump-curve', 'buy' | 'sell', number])[];
}
const buyHop = (i: number): Uint8Array => buyEvent({ pool: hopPool(i), ixName: MULTI_HOP });
const sellHop = (i: number): Uint8Array => sellEvent({ pool: hopPool(i) });
const curveHop = (i: number): FrameSpec => curveTrade(tradeEvent({ mint: hopMint(i), isBuy: 1, ixName: MULTI_HOP }));
/** The seven multi-hop shapes seen live; with a curve hop, the pool's event is logged first and the curve frame is at depth 3. */
export const MULTI_HOP_SHAPES: readonly MultiHopShape[] = Object.freeze([
  { name: 'two pool buys', live: 26, route: poolTrade(buyHop(0), buyHop(1)), legs: [['pumpswap', 'buy', 0], ['pumpswap', 'buy', 1]] },
  { name: 'pool sell + curve', live: 20, route: poolTrade(sellHop(0), curveHop(1)), legs: [['pumpswap', 'sell', 0], ['pump-curve', 'buy', 1]] },
  { name: 'two pool sells', live: 19, route: poolTrade(sellHop(0), sellHop(1)), legs: [['pumpswap', 'sell', 0], ['pumpswap', 'sell', 1]] },
  { name: 'pool buy + curve', live: 16, route: poolTrade(buyHop(0), curveHop(1)), legs: [['pumpswap', 'buy', 0], ['pump-curve', 'buy', 1]] },
  { name: 'two pool buys + curve', live: 3, route: poolTrade(buyHop(0), buyHop(1), curveHop(2)), legs: [['pumpswap', 'buy', 0], ['pumpswap', 'buy', 1], ['pump-curve', 'buy', 2]] },
  { name: 'three pool buys', live: 3, route: poolTrade(buyHop(0), buyHop(1), buyHop(2)), legs: [['pumpswap', 'buy', 0], ['pumpswap', 'buy', 1], ['pumpswap', 'buy', 2]] },
  { name: 'three pool sells', live: 2, route: poolTrade(sellHop(0), sellHop(1), sellHop(2)), legs: [['pumpswap', 'sell', 0], ['pumpswap', 'sell', 1], ['pumpswap', 'sell', 2]] },
]);

/** Another program's event of `length` bytes with this discriminator (hex): never a leg outside a venue's own frame (s.20.5 L1). */
export function foreignEvent(disc: string, length: number): Uint8Array {
  const b = new Uint8Array(length).fill(0x5a);
  b.set(hexBytes(disc), 0);
  return b;
}
/** Raydium CPMM's SwapEvent (170 B) and Raydium LaunchLab's TradeEvent (147 B), which has pump.fun's discriminator. */
export const CPMM_SWAP: Uint8Array = foreignEvent('40c6cde8260871e2', 170);
export const LAUNCHLAB_TRADE: Uint8Array = foreignEvent('bddb7fd34ee661ee', 147);
