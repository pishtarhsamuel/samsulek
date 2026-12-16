// Builders of synthetic account bytes for the 3c-2 decoder tests (PHASE3_DESIGN s.16.2), written by the test-engineer
// from VERIFIED_FACTS s.13's text alone ("U20: BondingCurve layout", "U20: Global layout", "FeeConfig layout",
// "PumpSwap GlobalConfig layout", "U21: PumpSwap Pool layout") and the standard SPL Mint (82 B) and Account (165 B)
// base layouts, before the decoders existed and without reading them (an independent check). Offsets count from the
// start of the account and include the 8-byte Anchor discriminator. All integers little-endian, the i128 in two's
// complement. Every key is synthetic, made at run time from bytes (keyBytes), never a literal: no person's address can
// get in (D13, the fixture scan). The program ids are public (VERIFIED_FACTS s.3, on the fixture scan's allowlist).
// Each layout is a table of fields; a test proves each table tiles its layout with no gap and no overlap, and that the
// offsets the contract names are where the table puts them. Also the expected decode of each builder's fields (the
// contract's mapping: zero keys to null, bools to booleans, bps to numbers), shared by the unit and property tests.
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';

// ---------------------------------------------------------------- programs and discriminators

export const PROGRAM = Object.freeze({
  pump: address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'),
  pumpswap: address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'),
  pumpFees: address('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ'),
  splToken: address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  token2022: address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
  system: address('11111111111111111111111111111111'),
  loader: address('BPFLoaderUpgradeab1e11111111111111111111111'),
});
export const WSOL: Address = address('So11111111111111111111111111111111111111112');

/** VERIFIED_FACTS s.13 (and s.11's discriminator row): the first 8 bytes of each account. */
export const DISC = Object.freeze({
  curve: '17b7f83760d8ac60',
  global: 'a7e8e8b1c86c727f',
  feeConfig: '8f3492bbdb7b4c9b',
  pool: 'f19a6d0411b16dbc',
  globalConfig: '95089ccaa0fcb0d9',
});
export type DiscName = keyof typeof DISC;

export function hexBytes(hex: string): Uint8Array {
  assert.ok(/^(?:[0-9a-f]{2})*$/.test(hex), 'lower-case hex, whole bytes');
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
}
export const discBytes = (name: DiscName): Uint8Array => hexBytes(DISC[name]);

// ---------------------------------------------------------------- synthetic keys

/** A key field's value: 32 bytes, or null for the zero key (32 zero bytes). */
export type Key = Uint8Array | null;

/**
 * A synthetic key: 32 non-zero bytes, each different from its neighbours, and a different key for each tag (1 to
 * 254), so a read one byte off, or of the next field, gives another key.
 */
export function keyBytes(tag: number): Uint8Array {
  assert.ok(Number.isInteger(tag) && tag >= 1 && tag <= 254, 'a tag from 1 to 254');
  return Uint8Array.from({ length: 32 }, (_v, i) => ((tag * 41 + i * 7) % 255) + 1);
}
export const keyOf = (tag: number): Address => address(base58Of(keyBytes(tag)));
export const ZERO_KEY: Uint8Array = new Uint8Array(32);
export const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
/** The address a key field decodes to, or null for the zero key. */
export const addrOrNull = (k: Key): Address | null => (k === null || isZero(k) ? null : address(base58Of(k)));
export const keysFrom = (first: number, n: number): Uint8Array[] => Array.from({ length: n }, (_v, i) => keyBytes(first + i));

// ---------------------------------------------------------------- writing

export type Kind = 'u8' | 'bool' | 'u16' | 'u32' | 'u64' | 'u128' | 'i128' | 'key' | 'keys';
export interface Spec<N extends string> {
  readonly name: N;
  readonly off: number;
  readonly kind: Kind;
  readonly count?: number; // 'keys' only
}
const SIZE: Readonly<Record<Exclude<Kind, 'keys'>, number>> = { u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, u128: 16, i128: 16, key: 32 };
export const sizeOf = (s: Spec<string>): number => (s.kind === 'keys' ? 32 * (s.count ?? 0) : SIZE[s.kind]);
export const endOf = (s: Spec<string>): number => s.off + sizeOf(s);

/** Little-endian, `size` bytes; a negative value is written in two's complement (BigInt.asUintN). */
export function putUint(b: Uint8Array, off: number, size: number, v: bigint): void {
  let x = BigInt.asUintN(size * 8, v);
  for (let i = 0; i < size; i += 1) {
    b[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}
export function leBytes(v: bigint, size: number): Uint8Array {
  const b = new Uint8Array(size);
  putUint(b, 0, size, v);
  return b;
}
function putKey(b: Uint8Array, off: number, k: Key): void {
  const bytes = k ?? ZERO_KEY;
  assert.equal(bytes.length, 32, 'a key is 32 bytes');
  b.set(bytes, off);
}

function writeField(b: Uint8Array, s: Spec<string>, v: unknown): void {
  switch (s.kind) {
    case 'u8':
    case 'bool':
      putUint(b, s.off, 1, BigInt(v as number));
      return;
    case 'u16':
      putUint(b, s.off, 2, BigInt(v as number));
      return;
    case 'u32':
      putUint(b, s.off, 4, BigInt(v as number));
      return;
    case 'u64':
      putUint(b, s.off, 8, v as bigint);
      return;
    case 'u128':
    case 'i128':
      putUint(b, s.off, 16, v as bigint);
      return;
    case 'key':
      putKey(b, s.off, v as Key);
      return;
    case 'keys': {
      const keys = v as readonly Key[];
      assert.equal(keys.length, s.count, `${s.name}: ${String(s.count)} keys`);
      keys.forEach((k, i) => putKey(b, s.off + 32 * i, k));
      return;
    }
  }
}

/** The discriminator, then every field of `specs` that ends at or before `upTo`, from `values`. */
function writeLayout<F extends object>(b: Uint8Array, disc: DiscName | null, specs: readonly Spec<keyof F & string>[], values: F, upTo: number): void {
  if (disc !== null) {
    b.set(discBytes(disc), 0);
  }
  for (const s of specs) {
    if (endOf(s) <= upTo) {
      writeField(b, s, values[s.name]);
    }
  }
}

/** The offset of each field of a table, by name. */
export function offsets<N extends string>(specs: readonly Spec<N>[]): Readonly<Record<N, number>> {
  return Object.freeze(Object.fromEntries(specs.map((s) => [s.name, s.off]))) as Readonly<Record<N, number>>;
}

/** Asserts that a table tiles [from, to) exactly: sorted, each field starting where the one before ends. */
export function assertTiles(specs: readonly Spec<string>[], from: number, to: number, what: string): void {
  let at = from;
  for (const s of specs) {
    assert.equal(s.off, at, `${what}: ${s.name} starts at ${s.off}, the field before ends at ${at}`);
    at = endOf(s);
  }
  assert.equal(at, to, `${what}: the last field ends at ${at}`);
}

/** A copy of `data` with byte `off` set to `v`. */
export function withByte(data: Uint8Array, off: number, v: number): Uint8Array {
  assert.ok(off >= 0 && off < data.length, `byte ${off} is inside the ${data.length} B account`);
  const out = data.slice();
  out[off] = v;
  return out;
}
/** A copy of `data` with `bytes` written at `off`. */
export function withBytes(data: Uint8Array, off: number, bytes: Uint8Array): Uint8Array {
  assert.ok(off >= 0 && off + bytes.length <= data.length, 'inside the account');
  const out = data.slice();
  out.set(bytes, off);
  return out;
}
/** `data` cut or zero-padded to `len` bytes. */
export function resized(data: Uint8Array, len: number): Uint8Array {
  const out = new Uint8Array(len);
  out.set(data.subarray(0, Math.min(len, data.length)));
  return out;
}

// ---------------------------------------------------------------- what the tests read back

/** The account decoded (neither null nor 'newer'), or the test fails with what came back. */
export function decoded<T>(d: T | 'newer' | null, what = 'the account'): T {
  if (d === null || d === 'newer') {
    assert.fail(`${what}: expected a decoded account, got ${String(d)}`);
  }
  return d as T;
}

/** Every object and array reachable from `v` is frozen (the contract: every decoded object, arrays too). */
export function isDeepFrozen(v: unknown): boolean {
  if (v === null || typeof v !== 'object') {
    return true;
  }
  if (!Object.isFrozen(v)) {
    return false;
  }
  return Object.values(v).every(isDeepFrozen);
}

/** A decoder's answer is one of the three the contract allows: null, 'newer', or a deeply frozen object. */
export function isAllowedAnswer(d: unknown, mayBeNewer = true): boolean {
  if (d === null) {
    return true;
  }
  if (d === 'newer') {
    return mayBeNewer;
  }
  return typeof d === 'object' && isDeepFrozen(d);
}

export const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

export const U64_MAX = (1n << 64n) - 1n;
export const I63_MAX = (1n << 63n) - 1n;
export const I128_MIN = -(1n << 127n);
export const I128_MAX = (1n << 127n) - 1n;

// ---------------------------------------------------------------- BondingCurve (pump.fun), 150 / 166 / 206 B

export interface CurveFields {
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  supply: bigint;
  complete: number;
  creator: Key;
  mayhem: number;
  cashback: number;
  quoteMint: Key;
  creatorFeeBps: bigint;
  canEditCreatorFee: number;
  isHolderReward: number;
  creatorFee: bigint;
  protocolFees: bigint;
  depth: number;
  initialVirtualQuote: bigint;
  postCompleteBaseOut: bigint;
  postCompleteQuoteIn: bigint;
  createdAtSlot: bigint;
  taxExemptCreator: Key;
}
export const CURVE_SPECS: readonly Spec<keyof CurveFields>[] = Object.freeze([
  { name: 'virtualToken', off: 8, kind: 'u64' },
  { name: 'virtualQuote', off: 16, kind: 'u64' },
  { name: 'realToken', off: 24, kind: 'u64' },
  { name: 'realQuote', off: 32, kind: 'u64' },
  { name: 'supply', off: 40, kind: 'u64' },
  { name: 'complete', off: 48, kind: 'bool' },
  { name: 'creator', off: 49, kind: 'key' },
  { name: 'mayhem', off: 81, kind: 'bool' },
  { name: 'cashback', off: 82, kind: 'bool' },
  { name: 'quoteMint', off: 83, kind: 'key' },
  { name: 'creatorFeeBps', off: 115, kind: 'u64' },
  { name: 'canEditCreatorFee', off: 123, kind: 'bool' },
  { name: 'isHolderReward', off: 124, kind: 'bool' },
  { name: 'creatorFee', off: 125, kind: 'u64' },
  { name: 'protocolFees', off: 133, kind: 'u64' },
  { name: 'depth', off: 141, kind: 'u8' },
  { name: 'initialVirtualQuote', off: 142, kind: 'u64' },
  { name: 'postCompleteBaseOut', off: 150, kind: 'u64' }, // the 166 B layout from here
  { name: 'postCompleteQuoteIn', off: 158, kind: 'u64' },
  { name: 'createdAtSlot', off: 166, kind: 'u64' }, // the 206 B layout from here
  { name: 'taxExemptCreator', off: 174, kind: 'key' },
] as const);
export const CURVE_OFF = offsets(CURVE_SPECS);
export const CURVE_LAYOUTS = [150, 166, 206] as const;
/** The contract's strict bools of the curve: complete, mayhem, cashback, can_edit_creator_fee, is_holder_reward. */
export const CURVE_BOOLS = [48, 81, 82, 123, 124] as const;

/** Every field a different value (u64s with several non-zero bytes), so a swapped or shifted offset reads another. */
export const CURVE_DEFAULTS: Readonly<CurveFields> = Object.freeze({
  virtualToken: 1_002_345_678_901_234n,
  virtualQuote: 32_109_876_543n,
  realToken: 722_445_678_901_234n,
  realQuote: 2_109_876_543n,
  supply: 1_000_000_000_000_000n,
  complete: 0,
  creator: keyBytes(1),
  mayhem: 0,
  cashback: 0,
  quoteMint: keyBytes(2),
  creatorFeeBps: 77n,
  canEditCreatorFee: 0,
  isHolderReward: 0,
  creatorFee: 123_456_789n,
  protocolFees: 987_654_321n,
  depth: 2,
  initialVirtualQuote: 4_292_000_000n,
  postCompleteBaseOut: 5_555_555n,
  postCompleteQuoteIn: 6_666_666n,
  createdAtSlot: 478_988_515n,
  taxExemptCreator: keyBytes(3),
});

/** The layout a curve of `len` bytes uses (the longest of 150, 166, 206 that fits), or null below 150. */
export const curveLayoutOf = (len: number): 150 | 166 | 206 | null => (len >= 206 ? 206 : len >= 166 ? 166 : len >= 150 ? 150 : null);

/**
 * A curve of `len` bytes: the fields of the layout it uses (150, 166 or 206 B), then zero bytes to the end. Below 150 B,
 * the first `len` bytes of a 150 B curve. Tests put data in the tail themselves (withByte).
 */
export function buildCurve(len: number, fields: Partial<CurveFields> = {}): Uint8Array {
  const layout = curveLayoutOf(len);
  if (layout === null) {
    return buildCurve(150, fields).slice(0, len);
  }
  const b = new Uint8Array(len);
  writeLayout(b, 'curve', CURVE_SPECS, { ...CURVE_DEFAULTS, ...fields }, layout);
  return b;
}

/** What decodeCurve gives for buildCurve(len, fields), by the contract (len 150 to 206, valid fields). */
export function expectCurve(len: number, fields: Partial<CurveFields> = {}): object {
  const f = { ...CURVE_DEFAULTS, ...fields };
  return {
    virtualToken: f.virtualToken,
    virtualQuote: f.virtualQuote,
    realToken: f.realToken,
    realQuote: f.realQuote,
    supply: f.supply,
    complete: f.complete === 1,
    creator: addrOrNull(f.creator),
    mayhem: f.mayhem === 1,
    cashback: f.cashback === 1,
    quoteMint: addrOrNull(f.quoteMint),
    creatorFeeBps: Number(f.creatorFeeBps),
    createdAtSlot: curveLayoutOf(len) === 206 && f.createdAtSlot !== 0n ? f.createdAtSlot : null,
    bytes: len,
  };
}

// ---------------------------------------------------------------- Global (pump.fun), 1,104 B

export interface GlobalFields {
  initialized: number;
  authority: Key;
  feeRecipient: Key;
  initialVirtualTokenReserves: bigint;
  initialVirtualSolReserves: bigint;
  initialRealTokenReserves: bigint;
  tokenTotalSupply: bigint;
  feeBasisPoints: bigint;
  withdrawAuthority: Key;
  enableMigrate: number;
  poolMigrationFee: bigint;
  creatorFeeBasisPoints: bigint;
  feeRecipients: readonly Key[];
  setCreatorAuthority: Key;
  adminSetCreatorAuthority: Key;
  createV2Enabled: number;
  whitelistPda: Key;
  reservedFeeRecipient: Key;
  mayhemModeEnabled: number;
  reservedFeeRecipients: readonly Key[];
  isCashbackEnabled: number;
  buybackFeeRecipients: readonly Key[];
  buybackBasisPoints: bigint;
  initialVirtualQuoteReserves: bigint;
  whitelistedQuoteMints: readonly Key[];
  creatorFeeConfigurable: number;
  maxConfigurableCreatorFeeBps: bigint;
  holderRewardClaimAuthority: Key;
  isHolderRewardEnabled: number;
  maxCurveDepth: number;
  minConfigurableCreatorFeeBps: bigint;
  block0TaxBps: bigint;
}
export const GLOBAL_SPECS: readonly Spec<keyof GlobalFields>[] = Object.freeze([
  { name: 'initialized', off: 8, kind: 'bool' },
  { name: 'authority', off: 9, kind: 'key' },
  { name: 'feeRecipient', off: 41, kind: 'key' },
  { name: 'initialVirtualTokenReserves', off: 73, kind: 'u64' },
  { name: 'initialVirtualSolReserves', off: 81, kind: 'u64' },
  { name: 'initialRealTokenReserves', off: 89, kind: 'u64' },
  { name: 'tokenTotalSupply', off: 97, kind: 'u64' },
  { name: 'feeBasisPoints', off: 105, kind: 'u64' },
  { name: 'withdrawAuthority', off: 113, kind: 'key' },
  { name: 'enableMigrate', off: 145, kind: 'bool' },
  { name: 'poolMigrationFee', off: 146, kind: 'u64' },
  { name: 'creatorFeeBasisPoints', off: 154, kind: 'u64' },
  { name: 'feeRecipients', off: 162, kind: 'keys', count: 7 },
  { name: 'setCreatorAuthority', off: 386, kind: 'key' },
  { name: 'adminSetCreatorAuthority', off: 418, kind: 'key' },
  { name: 'createV2Enabled', off: 450, kind: 'bool' },
  { name: 'whitelistPda', off: 451, kind: 'key' },
  { name: 'reservedFeeRecipient', off: 483, kind: 'key' },
  { name: 'mayhemModeEnabled', off: 515, kind: 'bool' },
  { name: 'reservedFeeRecipients', off: 516, kind: 'keys', count: 7 },
  { name: 'isCashbackEnabled', off: 740, kind: 'bool' },
  { name: 'buybackFeeRecipients', off: 741, kind: 'keys', count: 8 },
  { name: 'buybackBasisPoints', off: 997, kind: 'u64' },
  { name: 'initialVirtualQuoteReserves', off: 1_005, kind: 'u64' },
  { name: 'whitelistedQuoteMints', off: 1_013, kind: 'keys', count: 1 },
  { name: 'creatorFeeConfigurable', off: 1_045, kind: 'bool' },
  { name: 'maxConfigurableCreatorFeeBps', off: 1_046, kind: 'u64' },
  { name: 'holderRewardClaimAuthority', off: 1_054, kind: 'key' },
  { name: 'isHolderRewardEnabled', off: 1_086, kind: 'bool' },
  { name: 'maxCurveDepth', off: 1_087, kind: 'u8' },
  { name: 'minConfigurableCreatorFeeBps', off: 1_088, kind: 'u64' },
  { name: 'block0TaxBps', off: 1_096, kind: 'u64' },
] as const);
export const GLOBAL_OFF = offsets(GLOBAL_SPECS);
export const GLOBAL_LEN = 1_104;
/** The contract's strict bools of Global: initialized and the six flags. */
export const GLOBAL_BOOLS = [8, 145, 450, 515, 740, 1_045, 1_086] as const;

/** Live-like values (VERIFIED_FACTS s.11, s.13), every key a different synthetic one, every flag 1. */
export const GLOBAL_DEFAULTS: Readonly<GlobalFields> = Object.freeze({
  initialized: 1,
  authority: keyBytes(10),
  feeRecipient: keyBytes(11),
  initialVirtualTokenReserves: 1_073_000_000_000_000n,
  initialVirtualSolReserves: 30_000_000_000n,
  initialRealTokenReserves: 793_100_000_000_000n,
  tokenTotalSupply: 1_000_000_000_000_000n,
  feeBasisPoints: 95n,
  withdrawAuthority: keyBytes(12),
  enableMigrate: 1,
  poolMigrationFee: 15_000_001n,
  creatorFeeBasisPoints: 30n,
  feeRecipients: keysFrom(13, 7), // 13..19
  setCreatorAuthority: keyBytes(20),
  adminSetCreatorAuthority: keyBytes(21),
  createV2Enabled: 1,
  whitelistPda: keyBytes(22),
  reservedFeeRecipient: keyBytes(23),
  mayhemModeEnabled: 1,
  reservedFeeRecipients: keysFrom(24, 7), // 24..30
  isCashbackEnabled: 1,
  buybackFeeRecipients: keysFrom(31, 8), // 31..38
  buybackBasisPoints: 5_000n,
  initialVirtualQuoteReserves: 4_292_000_000n,
  whitelistedQuoteMints: [keyBytes(39)],
  creatorFeeConfigurable: 1,
  maxConfigurableCreatorFeeBps: 100n,
  holderRewardClaimAuthority: keyBytes(40),
  isHolderRewardEnabled: 1,
  maxCurveDepth: 5,
  minConfigurableCreatorFeeBps: 30n,
  block0TaxBps: 100n,
});

/** A Global of `len` bytes: the 1,104 B layout cut to `len`, or zero-padded past 1,104. */
export function buildPumpGlobal(fields: Partial<GlobalFields> = {}, len = GLOBAL_LEN): Uint8Array {
  const b = new Uint8Array(GLOBAL_LEN);
  writeLayout(b, 'global', GLOBAL_SPECS, { ...GLOBAL_DEFAULTS, ...fields }, GLOBAL_LEN);
  return resized(b, len);
}

export function expectPumpGlobal(fields: Partial<GlobalFields> = {}): object {
  const f = { ...GLOBAL_DEFAULTS, ...fields };
  return {
    block0TaxBps: Number(f.block0TaxBps),
    feeRecipients: [f.feeRecipient, ...f.feeRecipients].map(addrOrNull).filter((a) => a !== null),
    // step 3f-1 (PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18): buyback_fee_recipients[8] at 741..997, zero keys dropped
    buybackRecipients: f.buybackFeeRecipients.map(addrOrNull).filter((a) => a !== null),
  };
}

// ---------------------------------------------------------------- FeeConfig (pump fees), 4,097 B

/** Fees: lp, protocol, creator (u64 each, in that order). */
export type Parts = readonly [lp: bigint, protocol: bigint, creator: bigint];
/** FeeTier: market_cap_lamports_threshold u128, then Fees. */
export type Tier = readonly [threshold: bigint, lp: bigint, protocol: bigint, creator: bigint];
export interface FeeConfigFields {
  bump: number;
  admin: Key;
  flat: Parts;
  tiers: readonly Tier[];
  stable: readonly Tier[];
  exotic: Parts;
  /** A count written in place of tiers.length (a count past 64, or one whose tiers pass the end). */
  tierCount?: number;
  stableCount?: number;
}
export const FEE_CONFIG_LEN = 4_097;
export const FEE_TIERS_AT = 65;
export const TIER_BYTES = 40;
/** Where the stable Vec's count starts after `tiers` fee tiers. */
export const stableAt = (tiers: number): number => FEE_TIERS_AT + 4 + TIER_BYTES * tiers;
/** Where exotic starts after `tiers` and `stable` tiers. */
export const exoticAt = (tiers: number, stable: number): number => stableAt(tiers) + 4 + TIER_BYTES * stable;
/** The first byte after the content. */
export const feeConfigEnd = (tiers: number, stable: number): number => exoticAt(tiers, stable) + 24;

/** The live curve FeeConfig's shape (VERIFIED_FACTS s.13): one tier each, everything 0/95/30, content end 177. */
const curveFeeConfig: FeeConfigFields = {
  bump: 253,
  admin: keyBytes(50),
  flat: [0n, 95n, 30n],
  tiers: [[0n, 0n, 95n, 30n]],
  stable: [[0n, 0n, 95n, 30n]],
  exotic: [0n, 95n, 30n],
};
export const CURVE_FEE_CONFIG: Readonly<FeeConfigFields> = Object.freeze(curveFeeConfig);

/** 25 synthetic tiers, rising thresholds from 0, every part different from the stable table's. */
export const SWAP_TIERS: readonly Tier[] = Object.freeze(
  Array.from({ length: 25 }, (_v, i): Tier => [i === 0 ? 0n : BigInt(i) * 4_000_000_000_000n + BigInt(i), BigInt(2 + (i % 3)), BigInt(93 - 3 * i), BigInt(30 - i)]),
);
export const SWAP_STABLE_TIERS: readonly Tier[] = Object.freeze(
  Array.from({ length: 25 }, (_v, i): Tier => [i === 0 ? 0n : BigInt(i) * 59_000_000_000n + 7n, BigInt(1 + (i % 4)), BigInt(90 - 2 * i), BigInt(25 - (i % 5))]),
);
/** The live PumpSwap FeeConfig's shape (VERIFIED_FACTS s.13): 25 tiers each, flat 25/5/0, exotic 20/5/5, end 2,097. */
const swapFeeConfig: FeeConfigFields = {
  bump: 255,
  admin: keyBytes(51),
  flat: [25n, 5n, 0n],
  tiers: SWAP_TIERS,
  stable: SWAP_STABLE_TIERS,
  exotic: [20n, 5n, 5n],
};
export const SWAP_FEE_CONFIG: Readonly<FeeConfigFields> = Object.freeze(swapFeeConfig);

/**
 * A FeeConfig of `len` bytes (4,097 by default): discriminator, bump 8, admin 9..41, flat 41..65, the fee_tiers Vec
 * from 65 (u32 count, 40 B a tier), the stable Vec, exotic (24 B); zero to the end. Content that passes `len` is cut.
 */
export function buildFeeConfig(fields: Partial<FeeConfigFields> = {}, len = FEE_CONFIG_LEN): Uint8Array {
  const f = { ...CURVE_FEE_CONFIG, ...fields };
  const end = feeConfigEnd(f.tiers.length, f.stable.length);
  const b = new Uint8Array(Math.max(len, end));
  b.set(discBytes('feeConfig'), 0);
  b[8] = f.bump;
  putKey(b, 9, f.admin);
  const putParts = (off: number, p: Parts): void => p.forEach((v, i) => putUint(b, off + 8 * i, 8, v));
  const putVec = (off: number, tiers: readonly Tier[], count: number): number => {
    putUint(b, off, 4, BigInt(count));
    let at = off + 4;
    for (const [threshold, lp, protocol, creator] of tiers) {
      putUint(b, at, 16, threshold);
      putParts(at + 16, [lp, protocol, creator]);
      at += TIER_BYTES;
    }
    return at;
  };
  putParts(41, f.flat);
  const afterTiers = putVec(FEE_TIERS_AT, f.tiers, fields.tierCount ?? f.tiers.length);
  const afterStable = putVec(afterTiers, f.stable, fields.stableCount ?? f.stable.length);
  putParts(afterStable, f.exotic);
  return resized(b, len);
}

const partsOf = ([lp, protocol, creator]: Parts): object => ({ lpBps: Number(lp), protocolBps: Number(protocol), creatorBps: Number(creator) });
const tierOf = ([threshold, lp, protocol, creator]: Tier): object => ({ thresholdLamports: threshold, ...partsOf([lp, protocol, creator]) });

export function expectFeeConfig(fields: Partial<FeeConfigFields> = {}): object {
  const f = { ...CURVE_FEE_CONFIG, ...fields };
  return { flat: partsOf(f.flat), tiers: f.tiers.map(tierOf), stableTiers: f.stable.map(tierOf), exotic: partsOf(f.exotic) };
}

// ---------------------------------------------------------------- PumpSwap Pool, 287 B (+ a zero tail to 301 live)

export interface PoolFields {
  poolBump: number;
  index: number;
  creator: Key;
  baseMint: Key;
  quoteMint: Key;
  lpMint: Key;
  baseVault: Key;
  quoteVault: Key;
  lpSupply: bigint;
  coinCreator: Key;
  mayhem: number;
  cashback: number;
  virtualQuoteReserves: bigint;
  creatorFeeBps: bigint;
  canEditCreatorFee: number;
  isHolderReward: number;
  protocolFees: bigint;
  creatorFees: bigint;
}
export const POOL_SPECS: readonly Spec<keyof PoolFields>[] = Object.freeze([
  { name: 'poolBump', off: 8, kind: 'u8' },
  { name: 'index', off: 9, kind: 'u16' },
  { name: 'creator', off: 11, kind: 'key' },
  { name: 'baseMint', off: 43, kind: 'key' },
  { name: 'quoteMint', off: 75, kind: 'key' },
  { name: 'lpMint', off: 107, kind: 'key' },
  { name: 'baseVault', off: 139, kind: 'key' },
  { name: 'quoteVault', off: 171, kind: 'key' },
  { name: 'lpSupply', off: 203, kind: 'u64' },
  { name: 'coinCreator', off: 211, kind: 'key' },
  { name: 'mayhem', off: 243, kind: 'bool' },
  { name: 'cashback', off: 244, kind: 'bool' },
  { name: 'virtualQuoteReserves', off: 245, kind: 'i128' },
  { name: 'creatorFeeBps', off: 261, kind: 'u64' },
  { name: 'canEditCreatorFee', off: 269, kind: 'bool' },
  { name: 'isHolderReward', off: 270, kind: 'bool' },
  { name: 'protocolFees', off: 271, kind: 'u64' },
  { name: 'creatorFees', off: 279, kind: 'u64' },
] as const);
export const POOL_OFF = offsets(POOL_SPECS);
export const POOL_LEN = 287;
export const POOL_MAX = 301;
/** The contract's strict bools of the pool: is_mayhem_mode, is_cashback_coin, can_edit_creator_fee, is_holder_reward. */
export const POOL_BOOLS = [243, 244, 269, 270] as const;

export const POOL_DEFAULTS: Readonly<PoolFields> = Object.freeze({
  poolBump: 254,
  index: 0,
  creator: keyBytes(60),
  baseMint: keyBytes(61),
  quoteMint: keyBytes(62),
  lpMint: keyBytes(63),
  baseVault: keyBytes(64),
  quoteVault: keyBytes(65),
  lpSupply: 4_193_388_202_208n,
  coinCreator: keyBytes(66),
  mayhem: 0,
  cashback: 0,
  virtualQuoteReserves: -1_234_567_890_123n,
  creatorFeeBps: 30n,
  canEditCreatorFee: 0,
  isHolderReward: 0,
  protocolFees: 111_222_333n,
  creatorFees: 444_555_666n,
});

/** A pool of `len` bytes: the 287 B layout, then zero bytes (below 287: its first `len` bytes). */
export function buildSwapPool(len = POOL_LEN, fields: Partial<PoolFields> = {}): Uint8Array {
  const b = new Uint8Array(POOL_LEN);
  writeLayout(b, 'pool', POOL_SPECS, { ...POOL_DEFAULTS, ...fields }, POOL_LEN);
  return resized(b, len);
}

export function expectSwapPool(len: number, fields: Partial<PoolFields> = {}): object {
  const f = { ...POOL_DEFAULTS, ...fields };
  const req = (k: Key): Address => {
    const a = addrOrNull(k);
    assert.ok(a !== null, 'a required key is not zero here');
    return a;
  };
  return {
    index: f.index,
    creator: addrOrNull(f.creator),
    baseMint: req(f.baseMint),
    quoteMint: req(f.quoteMint),
    baseVault: req(f.baseVault),
    quoteVault: req(f.quoteVault),
    coinCreator: addrOrNull(f.coinCreator),
    mayhem: f.mayhem === 1,
    cashback: f.cashback === 1, // step 3f-1 (PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18): is_cashback_coin, byte 244
    virtualQuoteReserves: f.virtualQuoteReserves,
    creatorFeeBps: Number(f.creatorFeeBps),
    protocolFees: f.protocolFees,
    creatorFees: f.creatorFees,
    bytes: len,
  };
}

// ---------------------------------------------------------------- PumpSwap GlobalConfig, 949 B

export interface GlobalConfigFields {
  admin: Key;
  lpFeeBasisPoints: bigint;
  protocolFeeBasisPoints: bigint;
  disableFlags: number;
  protocolFeeRecipients: readonly Key[];
  coinCreatorFeeBasisPoints: bigint;
  adminSetCoinCreatorAuthority: Key;
  whitelistPda: Key;
  reservedFeeRecipient: Key;
  mayhemModeEnabled: number;
  reservedFeeRecipients: readonly Key[];
  isCashbackEnabled: number;
  buybackFeeRecipients: readonly Key[];
  buybackBasisPoints: bigint;
  boostAuthority: Key;
  boostEnabled: number;
  creatorFeeConfigurable: number;
  maxConfigurableCreatorFeeBps: bigint;
}
export const GLOBAL_CONFIG_SPECS: readonly Spec<keyof GlobalConfigFields>[] = Object.freeze([
  { name: 'admin', off: 8, kind: 'key' },
  { name: 'lpFeeBasisPoints', off: 40, kind: 'u64' },
  { name: 'protocolFeeBasisPoints', off: 48, kind: 'u64' },
  { name: 'disableFlags', off: 56, kind: 'u8' },
  { name: 'protocolFeeRecipients', off: 57, kind: 'keys', count: 8 },
  { name: 'coinCreatorFeeBasisPoints', off: 313, kind: 'u64' },
  { name: 'adminSetCoinCreatorAuthority', off: 321, kind: 'key' },
  { name: 'whitelistPda', off: 353, kind: 'key' },
  { name: 'reservedFeeRecipient', off: 385, kind: 'key' },
  { name: 'mayhemModeEnabled', off: 417, kind: 'bool' },
  { name: 'reservedFeeRecipients', off: 418, kind: 'keys', count: 7 },
  { name: 'isCashbackEnabled', off: 642, kind: 'bool' },
  { name: 'buybackFeeRecipients', off: 643, kind: 'keys', count: 8 },
  { name: 'buybackBasisPoints', off: 899, kind: 'u64' },
  { name: 'boostAuthority', off: 907, kind: 'key' },
  { name: 'boostEnabled', off: 939, kind: 'bool' },
  { name: 'creatorFeeConfigurable', off: 940, kind: 'bool' },
  { name: 'maxConfigurableCreatorFeeBps', off: 941, kind: 'u64' },
] as const);
export const GLOBAL_CONFIG_OFF = offsets(GLOBAL_CONFIG_SPECS);
export const GLOBAL_CONFIG_LEN = 949;
/** The contract's strict bools of GlobalConfig. */
export const GLOBAL_CONFIG_BOOLS = [417, 642, 939, 940] as const;

/** Live-like values (VERIFIED_FACTS s.13: 20/5/5, disable_flags 0, creator_fee_configurable 1, max 300, boost 1). */
export const GLOBAL_CONFIG_DEFAULTS: Readonly<GlobalConfigFields> = Object.freeze({
  admin: keyBytes(70),
  lpFeeBasisPoints: 20n,
  protocolFeeBasisPoints: 5n,
  disableFlags: 0,
  protocolFeeRecipients: keysFrom(71, 8), // 71..78
  coinCreatorFeeBasisPoints: 5n,
  adminSetCoinCreatorAuthority: keyBytes(79),
  whitelistPda: keyBytes(80),
  reservedFeeRecipient: keyBytes(81),
  mayhemModeEnabled: 1,
  reservedFeeRecipients: keysFrom(82, 7), // 82..88
  isCashbackEnabled: 1,
  buybackFeeRecipients: keysFrom(89, 8), // 89..96
  buybackBasisPoints: 5_000n,
  boostAuthority: keyBytes(97),
  boostEnabled: 1,
  creatorFeeConfigurable: 1,
  maxConfigurableCreatorFeeBps: 300n,
});

export function buildSwapGlobalConfig(fields: Partial<GlobalConfigFields> = {}, len = GLOBAL_CONFIG_LEN): Uint8Array {
  const b = new Uint8Array(GLOBAL_CONFIG_LEN);
  writeLayout(b, 'globalConfig', GLOBAL_CONFIG_SPECS, { ...GLOBAL_CONFIG_DEFAULTS, ...fields }, GLOBAL_CONFIG_LEN);
  return resized(b, len);
}

export function expectSwapGlobalConfig(fields: Partial<GlobalConfigFields> = {}): object {
  const f = { ...GLOBAL_CONFIG_DEFAULTS, ...fields };
  return {
    disableFlags: f.disableFlags,
    protocolFeeRecipients: f.protocolFeeRecipients.map(addrOrNull).filter((a) => a !== null),
    // step 3f-1 (PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18): buyback_fee_recipients[8] at 643..899, zero keys dropped
    buybackRecipients: f.buybackFeeRecipients.map(addrOrNull).filter((a) => a !== null),
  };
}

// ---------------------------------------------------------------- SPL Mint (82 B base) and Account (165 B base)

export interface MintFields {
  mintAuthorityTag: number;
  mintAuthority: Key;
  supply: bigint;
  decimals: number;
  isInitialized: number;
  freezeAuthorityTag: number;
  freezeAuthority: Key;
}
export const MINT_SPECS: readonly Spec<keyof MintFields>[] = Object.freeze([
  { name: 'mintAuthorityTag', off: 0, kind: 'u32' },
  { name: 'mintAuthority', off: 4, kind: 'key' },
  { name: 'supply', off: 36, kind: 'u64' },
  { name: 'decimals', off: 44, kind: 'u8' },
  { name: 'isInitialized', off: 45, kind: 'u8' },
  { name: 'freezeAuthorityTag', off: 46, kind: 'u32' },
  { name: 'freezeAuthority', off: 50, kind: 'key' },
] as const);
export const MINT_OFF = offsets(MINT_SPECS);
export const MINT_LEN = 82;
/** Token-2022: the base is padded to 165 B, byte 165 is the AccountType (1 Mint, 2 Account), then the extensions. */
export const ACCOUNT_TYPE_AT = 165;

/** A pump.fun create_v2 mint's base (VERIFIED_FACTS s.3): 1e15 supply, 6 decimals, both authorities revoked. */
export const MINT_DEFAULTS: Readonly<MintFields> = Object.freeze({
  mintAuthorityTag: 0,
  mintAuthority: null,
  supply: 1_000_000_000_000_000n,
  decimals: 6,
  isInitialized: 1,
  freezeAuthorityTag: 0,
  freezeAuthority: null,
});

/**
 * A mint of `len` bytes: the 82 B base, zero padding; past 165 B the AccountType byte at 165 (1, a Mint, unless given)
 * and `extensions` from 166 (synthetic TLV bytes: their meaning is 3d's).
 */
export function buildMint(len = MINT_LEN, fields: Partial<MintFields> = {}, accountType = 1, extensions: Uint8Array = new Uint8Array(0)): Uint8Array {
  const b = new Uint8Array(Math.max(len, MINT_LEN));
  writeLayout(b, null, MINT_SPECS, { ...MINT_DEFAULTS, ...fields }, MINT_LEN);
  if (len > ACCOUNT_TYPE_AT) {
    b[ACCOUNT_TYPE_AT] = accountType;
    b.set(extensions.subarray(0, len - ACCOUNT_TYPE_AT - 1), ACCOUNT_TYPE_AT + 1);
  }
  return resized(b, len);
}

export interface TokenAccountFields {
  mint: Key;
  owner: Key;
  amount: bigint;
  delegateTag: number;
  delegate: Key;
  state: number;
  isNativeTag: number;
  isNative: bigint;
  delegatedAmount: bigint;
  closeAuthorityTag: number;
  closeAuthority: Key;
}
export const TOKEN_ACCOUNT_SPECS: readonly Spec<keyof TokenAccountFields>[] = Object.freeze([
  { name: 'mint', off: 0, kind: 'key' },
  { name: 'owner', off: 32, kind: 'key' },
  { name: 'amount', off: 64, kind: 'u64' },
  { name: 'delegateTag', off: 72, kind: 'u32' },
  { name: 'delegate', off: 76, kind: 'key' },
  { name: 'state', off: 108, kind: 'u8' },
  { name: 'isNativeTag', off: 109, kind: 'u32' },
  { name: 'isNative', off: 113, kind: 'u64' },
  { name: 'delegatedAmount', off: 121, kind: 'u64' },
  { name: 'closeAuthorityTag', off: 129, kind: 'u32' },
  { name: 'closeAuthority', off: 133, kind: 'key' },
] as const);
export const TOKEN_ACCOUNT_OFF = offsets(TOKEN_ACCOUNT_SPECS);
export const TOKEN_ACCOUNT_LEN = 165;

/** A pool vault's base: a synthetic mint and owner, an amount with several non-zero bytes, no delegate, initialized. */
export const TOKEN_ACCOUNT_DEFAULTS: Readonly<TokenAccountFields> = Object.freeze({
  mint: keyBytes(110),
  owner: keyBytes(111),
  amount: 193_746_582_910_437n, // synthetic, made up (review R2 security 1)
  delegateTag: 0,
  delegate: null,
  state: 1,
  isNativeTag: 0,
  isNative: 0n,
  delegatedAmount: 0n,
  closeAuthorityTag: 0,
  closeAuthority: null,
});

/** A token account of `len` bytes: the 165 B base; past 165 B the AccountType byte (2, an Account, unless given) and `extensions`. */
export function buildTokenAccount(len = TOKEN_ACCOUNT_LEN, fields: Partial<TokenAccountFields> = {}, accountType = 2, extensions: Uint8Array = new Uint8Array(0)): Uint8Array {
  const b = new Uint8Array(Math.max(len, TOKEN_ACCOUNT_LEN));
  writeLayout(b, null, TOKEN_ACCOUNT_SPECS, { ...TOKEN_ACCOUNT_DEFAULTS, ...fields }, TOKEN_ACCOUNT_LEN);
  if (len > ACCOUNT_TYPE_AT) {
    b[ACCOUNT_TYPE_AT] = accountType;
    b.set(extensions.subarray(0, len - ACCOUNT_TYPE_AT - 1), ACCOUNT_TYPE_AT + 1);
  }
  return resized(b, len);
}

export function expectTokenAccount(program: 'spl' | 'token-2022', fields: Partial<TokenAccountFields> = {}): object {
  const f = { ...TOKEN_ACCOUNT_DEFAULTS, ...fields };
  return { program, mint: addrOrNull(f.mint), owner: addrOrNull(f.owner), amount: f.amount };
}
