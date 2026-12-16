// A small test-side encoder of the two sell events venues/events.ts decodes (step 3f-1, PHASE3_DESIGN s.19.1),
// written by the test-engineer from VERIFIED_FACTS s.18 "U38 addendum" alone (the IDL order of pump.fun's TradeEvent
// and PumpSwap's SellEvent at pump-public-docs e244b35, with the recorded offsets), before the decoder existed (D14).
// A payload is one `Program data:` part: bytes 0..7 the event discriminator, the Borsh fields from byte 8 (no
// event-CPI prefix). Offsets below count from byte 8, as U38 records them; integers little-endian, the i128 in two's
// complement. Every key is synthetic (layouts.ts keyBytes, made at run time from bytes): no person's address (D13); no
// live payload is pasted. Each table is proved by a test to tile its layout with no gap and no overlap.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import type { Address } from '../../../src/core/solana.ts';
import { hexBytes, keyBytes, putUint } from './layouts.ts';

// ---------------------------------------------------------------- discriminators

/** VERIFIED_FACTS s.18 "U38: event framing": sha256("event:<Name>")[0..8]. */
export const TRADE_EVENT_DISC = 'bddb7fd34ee661ee';
export const SELL_EVENT_DISC = '3e2f370aa503dc2a';
/** Anchor's event-CPI tag (U38: only in emit_cpi!'s instruction data, never in a log line). */
export const EVENT_CPI_TAG = 'e445a52e51cb9a1d';

/** Anchor's event discriminator, computed here: the first 8 bytes of sha256("event:" + name), as hex. */
export function anchorEventDisc(name: string): string {
  return createHash('sha256').update(`event:${name}`).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------- field tables

export type EvKind = 'u8' | 'u64' | 'i128' | 'key';
export interface EvSpec<N extends string> {
  readonly name: N;
  /** Offset from byte 8; for the TradeEvent fields after ix_name, the offset at n = 0 (the real one is off + n). */
  readonly off: number;
  readonly kind: EvKind;
}
const SIZE: Readonly<Record<EvKind, number>> = { u8: 1, u64: 8, i128: 16, key: 32 };
export const evEnd = (s: EvSpec<string>): number => s.off + SIZE[s.kind];

export interface TradeFields {
  mint: Uint8Array;
  solAmount: bigint;
  tokenAmount: bigint;
  isBuy: number;
  user: Uint8Array;
  timestamp: bigint;
  virtualSolReserves: bigint;
  virtualTokenReserves: bigint;
  realSolReserves: bigint;
  realTokenReserves: bigint;
  feeRecipient: Uint8Array;
  feeBasisPoints: bigint;
  fee: bigint;
  creator: Uint8Array;
  creatorFeeBasisPoints: bigint;
  creatorFee: bigint;
  trackVolume: number;
  totalUnclaimedTokens: bigint;
  totalClaimedTokens: bigint;
  currentSolVolume: bigint;
  lastUpdateTimestamp: bigint;
  /** ix_name's bytes (its u32 length is written from this array's length unless `ixNameLength` says otherwise). */
  ixName: Uint8Array;
  mayhemMode: number;
  cashbackFeeBasisPoints: bigint;
  cashback: bigint;
  buybackFeeBasisPoints: bigint;
  buybackFee: bigint;
  /** shareholders: vec<Shareholder {pubkey, u16}>, written as a u32 count then 34 B each. */
  shareholders: readonly (readonly [Uint8Array, number])[];
  /** The fields after shareholders (quote_mint ... block0_fee): not read by the decoder; 96 B live at n = 4. */
  tail: Uint8Array;
}
type FixedTradeName = Exclude<keyof TradeFields, 'ixName' | 'shareholders' | 'tail' | ShiftedTradeName>;
type ShiftedTradeName = 'mayhemMode' | 'cashbackFeeBasisPoints' | 'cashback' | 'buybackFeeBasisPoints' | 'buybackFee';

/** U38: "Everything up to creator_fee is at a fixed offset" (and on to ix_name at 250). */
export const TRADE_FIXED: readonly EvSpec<FixedTradeName>[] = Object.freeze([
  { name: 'mint', off: 0, kind: 'key' },
  { name: 'solAmount', off: 32, kind: 'u64' },
  { name: 'tokenAmount', off: 40, kind: 'u64' },
  { name: 'isBuy', off: 48, kind: 'u8' },
  { name: 'user', off: 49, kind: 'key' },
  { name: 'timestamp', off: 81, kind: 'u64' },
  { name: 'virtualSolReserves', off: 89, kind: 'u64' },
  { name: 'virtualTokenReserves', off: 97, kind: 'u64' },
  { name: 'realSolReserves', off: 105, kind: 'u64' },
  { name: 'realTokenReserves', off: 113, kind: 'u64' },
  { name: 'feeRecipient', off: 121, kind: 'key' },
  { name: 'feeBasisPoints', off: 153, kind: 'u64' },
  { name: 'fee', off: 161, kind: 'u64' },
  { name: 'creator', off: 169, kind: 'key' },
  { name: 'creatorFeeBasisPoints', off: 201, kind: 'u64' },
  { name: 'creatorFee', off: 209, kind: 'u64' },
  { name: 'trackVolume', off: 217, kind: 'u8' },
  { name: 'totalUnclaimedTokens', off: 218, kind: 'u64' },
  { name: 'totalClaimedTokens', off: 226, kind: 'u64' },
  { name: 'currentSolVolume', off: 234, kind: 'u64' },
  { name: 'lastUpdateTimestamp', off: 242, kind: 'u64' },
] as const);
/** ix_name: a u32 length n at 250, then n bytes from 254. */
export const IX_NAME_AT = 250;
/** The fields after ix_name, each at off + n (U38: mayhem_mode 254+n ... buyback_fee 279+n, shareholders 287+n). */
export const TRADE_SHIFTED: readonly EvSpec<ShiftedTradeName>[] = Object.freeze([
  { name: 'mayhemMode', off: 254, kind: 'u8' },
  { name: 'cashbackFeeBasisPoints', off: 255, kind: 'u64' },
  { name: 'cashback', off: 263, kind: 'u64' },
  { name: 'buybackFeeBasisPoints', off: 271, kind: 'u64' },
  { name: 'buybackFee', off: 279, kind: 'u64' },
] as const);
export const SHAREHOLDERS_AT = 287;
/** The decoder's last field read is cashback (263 + n .. 271 + n): a payload of at least 8 + 271 + n bytes. */
export const tradeMinBytes = (n: number): number => 8 + 271 + n;
/** Where cashback sits in the payload (discriminator included) for an ix_name of n bytes. */
export const cashbackAt = (n: number): number => 8 + 263 + n;

/** Every field a different value with several non-zero bytes, so a shifted, swapped or big-endian read gets another. */
export const TRADE_DEFAULTS: Readonly<TradeFields> = Object.freeze({
  mint: keyBytes(120),
  solAmount: 1_234_567_890_123n,
  tokenAmount: 987_654_321_098_765n,
  isBuy: 0,
  user: keyBytes(121),
  timestamp: 1_765_000_000n,
  virtualSolReserves: 45_678_901_234n,
  virtualTokenReserves: 765_432_109_876_543n,
  realSolReserves: 15_678_901_237n,
  realTokenReserves: 485_432_109_876_549n,
  feeRecipient: keyBytes(122),
  feeBasisPoints: 95n,
  fee: 11_728_394_957n,
  creator: keyBytes(123),
  creatorFeeBasisPoints: 30n,
  creatorFee: 3_703_703_671n,
  trackVolume: 1,
  totalUnclaimedTokens: 111_111_113n,
  totalClaimedTokens: 222_222_227n,
  currentSolVolume: 333_333_331n,
  lastUpdateTimestamp: 1_765_000_001n,
  ixName: new TextEncoder().encode('sell'),
  mayhemMode: 0,
  cashbackFeeBasisPoints: 20n,
  cashback: 2_469_135_780n,
  buybackFeeBasisPoints: 50n,
  buybackFee: 5_864_197_478n,
  shareholders: [],
  tail: new Uint8Array(96),
});

export interface TradeOptions {
  /** A u32 written at 250 in place of ixName.length (a length the bytes do not match). */
  readonly ixNameLength?: number;
  /** A u32 written as the shareholders count in place of shareholders.length. */
  readonly shareholderCount?: number;
  /** The discriminator, as hex (TRADE_EVENT_DISC unless given). */
  readonly disc?: string;
}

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

/** A TradeEvent payload in IDL order: discriminator, the fixed fields, ix_name, the shifted fields, shareholders, tail. */
export function buildTradeEvent(fields: Partial<TradeFields> = {}, opts: TradeOptions = {}): Uint8Array {
  const f = { ...TRADE_DEFAULTS, ...fields };
  const n = f.ixName.length;
  const len = 8 + SHAREHOLDERS_AT + n + 4 + 34 * f.shareholders.length + f.tail.length;
  const b = new Uint8Array(len);
  b.set(hexBytes(opts.disc ?? TRADE_EVENT_DISC), 0);
  for (const s of TRADE_FIXED) {
    putField(b, 8 + s.off, s.kind, f[s.name]);
  }
  putUint(b, 8 + IX_NAME_AT, 4, BigInt(opts.ixNameLength ?? n));
  b.set(f.ixName, 8 + IX_NAME_AT + 4);
  for (const s of TRADE_SHIFTED) {
    putField(b, 8 + s.off + n, s.kind, f[s.name]);
  }
  let at = 8 + SHAREHOLDERS_AT + n;
  putUint(b, at, 4, BigInt(opts.shareholderCount ?? f.shareholders.length));
  at += 4;
  for (const [k, bps] of f.shareholders) {
    putField(b, at, 'key', k);
    putUint(b, at + 32, 2, BigInt(bps));
    at += 34;
  }
  b.set(f.tail, at);
  return b;
}

/** What decodeCurveTradeEvent gives for buildTradeEvent(fields) by the contract (s.19.1, U38), payload length `len`. */
export function expectCurveEvent(fields: Partial<TradeFields> = {}, len?: number): object {
  const f = { ...TRADE_DEFAULTS, ...fields };
  return {
    mint: base58Of(f.mint) as Address,
    user: base58Of(f.user) as Address,
    isBuy: f.isBuy === 1,
    tokenAmount: f.tokenAmount,
    solAmount: f.solAmount,
    virtualSolAfter: f.virtualSolReserves,
    virtualTokenAfter: f.virtualTokenReserves,
    netOut: f.solAmount - f.fee - f.creatorFee - f.cashback,
    bytes: len ?? buildTradeEvent(fields).length,
  };
}

// ---------------------------------------------------------------- PumpSwap SellEvent (no string or vec)

export interface SellFields {
  timestamp: bigint;
  baseAmountIn: bigint;
  minQuoteAmountOut: bigint;
  userBaseTokenReserves: bigint;
  userQuoteTokenReserves: bigint;
  poolBaseTokenReserves: bigint;
  poolQuoteTokenReserves: bigint;
  quoteAmountOut: bigint;
  lpFeeBasisPoints: bigint;
  lpFee: bigint;
  protocolFeeBasisPoints: bigint;
  protocolFee: bigint;
  quoteAmountOutWithoutLpFee: bigint;
  userQuoteAmountOut: bigint;
  pool: Uint8Array;
  user: Uint8Array;
  userBaseTokenAccount: Uint8Array;
  userQuoteTokenAccount: Uint8Array;
  protocolFeeRecipient: Uint8Array;
  protocolFeeRecipientTokenAccount: Uint8Array;
  coinCreator: Uint8Array;
  coinCreatorFeeBasisPoints: bigint;
  coinCreatorFee: bigint;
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
}
/** U38: the 33 IDL fields, 0..433 from byte 8 (441 B with the discriminator). */
export const SELL_SPECS: readonly EvSpec<keyof SellFields>[] = Object.freeze([
  { name: 'timestamp', off: 0, kind: 'u64' },
  { name: 'baseAmountIn', off: 8, kind: 'u64' },
  { name: 'minQuoteAmountOut', off: 16, kind: 'u64' },
  { name: 'userBaseTokenReserves', off: 24, kind: 'u64' },
  { name: 'userQuoteTokenReserves', off: 32, kind: 'u64' },
  { name: 'poolBaseTokenReserves', off: 40, kind: 'u64' },
  { name: 'poolQuoteTokenReserves', off: 48, kind: 'u64' },
  { name: 'quoteAmountOut', off: 56, kind: 'u64' },
  { name: 'lpFeeBasisPoints', off: 64, kind: 'u64' },
  { name: 'lpFee', off: 72, kind: 'u64' },
  { name: 'protocolFeeBasisPoints', off: 80, kind: 'u64' },
  { name: 'protocolFee', off: 88, kind: 'u64' },
  { name: 'quoteAmountOutWithoutLpFee', off: 96, kind: 'u64' },
  { name: 'userQuoteAmountOut', off: 104, kind: 'u64' },
  { name: 'pool', off: 112, kind: 'key' },
  { name: 'user', off: 144, kind: 'key' },
  { name: 'userBaseTokenAccount', off: 176, kind: 'key' },
  { name: 'userQuoteTokenAccount', off: 208, kind: 'key' },
  { name: 'protocolFeeRecipient', off: 240, kind: 'key' },
  { name: 'protocolFeeRecipientTokenAccount', off: 272, kind: 'key' },
  { name: 'coinCreator', off: 304, kind: 'key' },
  { name: 'coinCreatorFeeBasisPoints', off: 336, kind: 'u64' },
  { name: 'coinCreatorFee', off: 344, kind: 'u64' },
  { name: 'cashbackFeeBasisPoints', off: 352, kind: 'u64' },
  { name: 'cashback', off: 360, kind: 'u64' },
  { name: 'buybackFeeBasisPoints', off: 368, kind: 'u64' },
  { name: 'buybackFee', off: 376, kind: 'u64' },
  { name: 'virtualQuoteReserves', off: 384, kind: 'i128' },
  { name: 'canBoost', off: 400, kind: 'u8' },
  { name: 'baseSupply', off: 401, kind: 'u64' },
  { name: 'holderRewardsBps', off: 409, kind: 'u64' },
  { name: 'holderRewards', off: 417, kind: 'u64' },
  { name: 'creatorFeeUnclaimed', off: 425, kind: 'u64' },
] as const);
export const SELL_IDL_BYTES = 441;
/** Live payloads are 449 B: one more u64 (zero on both live events) than the IDL's 441. */
export const SELL_LIVE_BYTES = 449;
/** The decoder's last field read is virtual_quote_reserves (384..400): a payload of at least 8 + 400 bytes. */
export const SELL_MIN_BYTES = 408;

export const SELL_DEFAULTS: Readonly<SellFields> = Object.freeze({
  timestamp: 1_765_000_002n,
  baseAmountIn: 555_444_333_222_111n,
  minQuoteAmountOut: 1n,
  userBaseTokenReserves: 600_000_000_000_001n,
  userQuoteTokenReserves: 7_777_777n,
  poolBaseTokenReserves: 206_900_123_456_789n,
  poolQuoteTokenReserves: 84_321_987_654n,
  quoteAmountOut: 10_236_078_111n,
  lpFeeBasisPoints: 20n,
  lpFee: 20_472_156n,
  protocolFeeBasisPoints: 5n,
  protocolFee: 5_118_039n,
  quoteAmountOutWithoutLpFee: 10_215_605_955n,
  userQuoteAmountOut: 10_138_833_222n,
  pool: keyBytes(130),
  user: keyBytes(131),
  userBaseTokenAccount: keyBytes(132),
  userQuoteTokenAccount: keyBytes(133),
  protocolFeeRecipient: keyBytes(134),
  protocolFeeRecipientTokenAccount: keyBytes(135),
  coinCreator: keyBytes(136),
  coinCreatorFeeBasisPoints: 70n,
  coinCreatorFee: 71_652_547n,
  cashbackFeeBasisPoints: 3n,
  cashback: 3_333_331n,
  buybackFeeBasisPoints: 5_000n,
  buybackFee: 2_559_019n,
  virtualQuoteReserves: 27_000_000_123n,
  canBoost: 1,
  baseSupply: 1_000_000_000_000_000n,
  holderRewardsBps: 12n,
  holderRewards: 13_131n,
  creatorFeeUnclaimed: 14_141n,
});

/** A SellEvent payload: discriminator, the 33 fields, then `trailing` (8 zero bytes by default: the live 449 B). */
export function buildSellEvent(fields: Partial<SellFields> = {}, trailing: Uint8Array = new Uint8Array(8), disc = SELL_EVENT_DISC): Uint8Array {
  const f = { ...SELL_DEFAULTS, ...fields };
  const b = new Uint8Array(SELL_IDL_BYTES + trailing.length);
  b.set(hexBytes(disc), 0);
  for (const s of SELL_SPECS) {
    putField(b, 8 + s.off, s.kind, f[s.name]);
  }
  b.set(trailing, SELL_IDL_BYTES);
  return b;
}

/** What decodeSwapSellEvent gives for buildSellEvent(fields, trailing) by the contract (s.19.1, U38). */
export function expectSwapEvent(fields: Partial<SellFields> = {}, len: number = SELL_LIVE_BYTES): object {
  const f = { ...SELL_DEFAULTS, ...fields };
  return {
    pool: base58Of(f.pool) as Address,
    user: base58Of(f.user) as Address,
    baseAmountIn: f.baseAmountIn,
    userQuoteOut: f.userQuoteAmountOut,
    poolBaseBefore: f.poolBaseTokenReserves,
    poolQuoteBefore: f.poolQuoteTokenReserves,
    virtualQuote: f.virtualQuoteReserves,
    bytes: len,
  };
}

/** Asserts a table tiles [from, to) exactly. */
export function assertEvTiles(specs: readonly EvSpec<string>[], from: number, to: number, what: string): void {
  let at = from;
  for (const s of specs) {
    assert.equal(s.off, at, `${what}: ${s.name} starts at ${s.off}, the field before ends at ${at}`);
    at = evEnd(s);
  }
  assert.equal(at, to, `${what}: the last field ends at ${at}`);
}
