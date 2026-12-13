// Synthetic mint accounts for the 3d-3 tests (safety/mint.ts's parseMint and policy.ts's mint checks; PHASE3_DESIGN
// s.17.2, s.17.3, s.17.6). A mint is built from its fields at run time: the 82-byte base (VERIFIED_FACTS s.11: the mint
// authority COption at 0..36, supply u64 little-endian at 36, decimals at 44, is_initialized at 45, the freeze
// authority COption at 46..82), and for a Token-2022 mint with extensions the zero padding to 165, the AccountType byte
// at 165 and the TLV area from 166 (type u16 LE, length u16 LE, value). The value layouts of MetadataPointer (18) and
// TokenMetadata (19) are VERIFIED_FACTS s.15's (the authority and the address each a 32-byte MaybeNull, all zero for
// none; TokenMetadata's Borsh fields with its length 80 + name + symbol + uri + sum(8 + key + value)). The shapes are
// those recorded in VERIFIED_FACTS s.11 and s.15, named in words only: the pump create_v2 shape (391 and 425 bytes),
// the legacy pump shape (an SPL mint revoked by an older program, its old key bytes left under tag 0: the Fartcoin
// shape as recorded in s.15), the USDC and TUCAT authority shapes, the TLV shape of PYUSD (866 bytes) and of BERN (278
// bytes) as recorded in s.11 on 2026-11-30. Every mint, authority, delegate and metadata key is synthetic, made from
// bytes at run time by pool-fixtures.ts's synthKey; every name, symbol, uri and pair text is synthetic ASCII (letters
// broken by '-' every fifth character, so no text is address-like); amounts and epochs are made up. The program ids
// come from venues/programs.ts.
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Exact } from '../../../src/core/encode.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { synthBytes, synthKey } from '../ingest/pool-fixtures.ts';

export const U64_MAX = (1n << 64n) - 1n;
export const U32_MAX = 0xffff_ffff;
/** VERIFIED_FACTS s.11: pump.fun's Global.token_total_supply, 1e15 base units (6 decimals). Written out here on purpose. */
export const S11_PUMP_SUPPLY = 1_000_000_000_000_000n;
/** A mayhem coin's supply (VERIFIED_FACTS s.3, s.15: minted twice). */
export const MAYHEM_SUPPLY = 2_000_000_000_000_000n;

/** The salts of synthKey used here (pool-fixtures.ts uses 1 to 4, holder-fixtures.ts 20 to 24). */
export const MSALT = Object.freeze({ mint: 40, authority: 41, other: 42 });

/** The mint the vet asked for, and a second one (a key that is not the mint). */
export const MINT: Address = synthKey(0, MSALT.mint);
export const OTHER_MINT: Address = synthKey(1, MSALT.mint);
export const authorityKey = (i: number): Address => synthKey(i, MSALT.authority);
export const AUTHORITY: Address = authorityKey(0);
/** 32 non-zero bytes that are no key of these tests (an old revoked authority's bytes left under tag 0, s.15). */
export const oldKeyBytes = (i: number): Uint8Array => synthBytes(i, MSALT.other);

export const SPL_ID: Address = PROGRAMS['spl-token'];
export const T22_ID: Address = PROGRAMS['token-2022'];
export const programIdOf = (p: TokenProgram): Address => (p === 'spl' ? SPL_ID : T22_ID);

/**
 * VERIFIED_FACTS s.11 and s.15: the value size of each extension type 0 to 28 (19 is variable). Written out here from
 * the facts, independently of mint.ts's EXTENSION_SIZES, which the tests compare with it.
 */
export const S11_SIZES: readonly (number | 'variable')[] = Object.freeze([
  0, // 0 Uninitialized
  108, // 1 TransferFeeConfig
  8, // 2 TransferFeeAmount
  32, // 3 MintCloseAuthority
  65, // 4 ConfidentialTransferMint
  295, // 5 ConfidentialTransferAccount
  1, // 6 DefaultAccountState
  0, // 7 ImmutableOwner
  1, // 8 MemoTransfer
  0, // 9 NonTransferable
  52, // 10 InterestBearingConfig
  1, // 11 CpiGuard
  32, // 12 PermanentDelegate
  0, // 13 NonTransferableAccount
  64, // 14 TransferHook
  1, // 15 TransferHookAccount
  129, // 16 ConfidentialTransferFeeConfig
  64, // 17 ConfidentialTransferFeeAmount
  64, // 18 MetadataPointer
  'variable', // 19 TokenMetadata
  64, // 20 GroupPointer
  80, // 21 TokenGroup
  64, // 22 GroupMemberPointer
  72, // 23 TokenGroupMember
  196, // 24 ConfidentialMintBurn
  56, // 25 ScaledUiAmount
  33, // 26 Pausable
  0, // 27 PausableAccount
  32, // 28 PermissionedBurn
]);

/** The known types with a fixed size: 1 to 28 but 19. */
export const FIXED_TYPES: readonly number[] = Object.freeze(Array.from({ length: 28 }, (_v, i) => i + 1).filter((t) => t !== 19));

/** The fixed size of a known type (asserted fixed). */
export function sizeOf(type: number): number {
  const s = S11_SIZES[type];
  assert.ok(typeof s === 'number', `type ${type} has a fixed size`);
  return s;
}

// ---------------------------------------------------------------- bytes

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) {
    n += p.length;
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function le16(v: number): Uint8Array {
  assert.ok(Number.isInteger(v) && v >= 0 && v <= 0xffff, 'a u16');
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff);
}

export function le32(v: number): Uint8Array {
  assert.ok(Number.isInteger(v) && v >= 0 && v <= U32_MAX, 'a u32');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}

export function le64(v: bigint): Uint8Array {
  assert.ok(v >= 0n && v <= U64_MAX, 'a u64');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, true);
  return out;
}

export const zeros = (n: number): Uint8Array => new Uint8Array(n);

/** A key: an address, its raw 32 bytes, or null (32 zero bytes: `none` in a MaybeNull). */
export type Key = Address | Uint8Array | null;

export function keyBytes(k: Key): Uint8Array {
  if (k === null) {
    return zeros(32);
  }
  if (k instanceof Uint8Array) {
    assert.equal(k.length, 32, 'a 32-byte key');
    return k.slice();
  }
  const b = base58Exact(k, 32);
  assert.ok(b !== null, 'an address');
  return b;
}

/** `n` bytes of synthetic ASCII text: lower-case letters with a '-' every fifth character (never address-like). */
export function synthText(n: number, seed = 0): Uint8Array {
  assert.ok(Number.isInteger(n) && n >= 0, 'a text length');
  return Uint8Array.from({ length: n }, (_v, i) => (i % 5 === 4 ? 0x2d : 0x61 + ((i * 7 + seed * 11) % 26)));
}

/** A string field: a byte length (synthetic text), or the exact bytes (UTF-8 or deliberately not). */
export type Text = number | Uint8Array;
const textBytes = (t: Text, seed: number): Uint8Array => (typeof t === 'number' ? synthText(t, seed) : t.slice());

// ---------------------------------------------------------------- the TLV area

/** A TLV header: type and length, each u16 little-endian. */
export const tlvHeader = (type: number, len: number): Uint8Array => concat(le16(type), le16(len));

/** One TLV entry: its header (the written length `len`, by default the value's) and the value. */
export const tlvEntry = (type: number, value: Uint8Array, len: number = value.length): Uint8Array => concat(tlvHeader(type, len), value);

/** A value of `n` synthetic non-zero bytes, distinct per type (for types whose value no verdict reads). */
export const filler = (n: number, type = 0): Uint8Array => Uint8Array.from({ length: n }, (_v, j) => ((j * 7 + type * 13) % 251) + 1);

/** A fixed type's entry at its s.11 size (or `len`), value bytes synthetic. */
export const fixedEntry = (type: number, len: number = sizeOf(type)): Uint8Array => tlvEntry(type, filler(len, type));

/** MetadataPointer (18), VERIFIED_FACTS s.15: authority at 0..32, metadata_address at 32..64. Default: none, the mint. */
export function buildMetadataPointer(o: { readonly authority?: Key; readonly address?: Key } = {}): Uint8Array {
  return concat(keyBytes(o.authority ?? null), keyBytes(o.address === undefined ? MINT : o.address));
}

export interface MetadataSpec {
  /** update_authority (MaybeNull): null by default. */
  readonly updateAuthority?: Key;
  /** The metadata's mint (a plain key): the mint by default. */
  readonly mint?: Key;
  /** Byte lengths of synthetic text, or exact bytes. Defaults: 3, 3 and 67 (the smallest live create_v2, s.15). */
  readonly name?: Text;
  readonly symbol?: Text;
  readonly uri?: Text;
  readonly pairs?: readonly (readonly [Text, Text])[];
  /** The u32 pair count written instead of pairs.length. */
  readonly count?: number;
  /** The u32 lengths written instead of the true ones. */
  readonly lengths?: { readonly name?: number; readonly symbol?: number; readonly uri?: number };
  /** Bytes after the Borsh fields (the program never writes them). */
  readonly trailing?: Uint8Array;
}

/** s.15's length formula: 80 + name + symbol + uri + the sum of (8 + key + value) over the pairs. */
export function metadataLength(name: number, symbol: number, uri: number, pairs: readonly (readonly [number, number])[] = []): number {
  let n = 80 + name + symbol + uri;
  for (const [k, v] of pairs) {
    n += 8 + k + v;
  }
  return n;
}

/** TokenMetadata (19), VERIFIED_FACTS s.15 (spl-token-metadata-interface 1.0.1's Borsh layout). */
export function buildTokenMetadata(spec: MetadataSpec = {}): Uint8Array {
  const name = textBytes(spec.name ?? 3, 1);
  const symbol = textBytes(spec.symbol ?? 3, 2);
  const uri = textBytes(spec.uri ?? 67, 3);
  const pairs = (spec.pairs ?? []).map(([k, v], i) => [textBytes(k, 10 + i), textBytes(v, 50 + i)] as const);
  const str = (b: Uint8Array, written: number | undefined): Uint8Array => concat(le32(written ?? b.length), b);
  const out = concat(
    keyBytes(spec.updateAuthority ?? null),
    keyBytes(spec.mint === undefined ? MINT : spec.mint),
    str(name, spec.lengths?.name),
    str(symbol, spec.lengths?.symbol),
    str(uri, spec.lengths?.uri),
    le32(spec.count ?? pairs.length),
    ...pairs.flatMap(([k, v]) => [str(k, undefined), str(v, undefined)]),
    spec.trailing ?? zeros(0),
  );
  if (spec.count === undefined && spec.lengths === undefined && spec.trailing === undefined) {
    const formula = metadataLength(name.length, symbol.length, uri.length, pairs.map(([k, v]) => [k.length, v.length] as const));
    assert.equal(out.length, formula, 'the TokenMetadata length formula (s.15)');
  }
  return out;
}

/** The pump create_v2 TLV (s.15): exactly `18:64 19:n`, both metadata authorities none, pointer and metadata the mint. */
export function createV2Tlv(o: { readonly pointer?: Parameters<typeof buildMetadataPointer>[0]; readonly metadata?: MetadataSpec } = {}): Uint8Array {
  return concat(tlvEntry(18, buildMetadataPointer(o.pointer)), tlvEntry(19, buildTokenMetadata(o.metadata)));
}

/** `n` entries (2 to 32 and more): 18 and 19 of the create_v2 shape, then unknown types 29, 30, ... each of length 0. */
export function manyEntries(n: number): Uint8Array {
  assert.ok(n >= 2);
  return concat(createV2Tlv(), ...Array.from({ length: n - 2 }, (_v, k) => tlvHeader(29 + k, 0)));
}

// ---------------------------------------------------------------- the mint

export interface MintSpec {
  /** 'token-2022' by default. */
  readonly program?: TokenProgram;
  /** The pump supply (1e15) by default. */
  readonly supply?: bigint;
  /** 6 by default. */
  readonly decimals?: number;
  /** null (default): tag 0, revoked; a key (its bytes, even 32 zero bytes): tag 1 with that key. */
  readonly mintAuthority?: Key;
  readonly freezeAuthority?: Key;
  /** The 32 bytes written after a tag 0 (zero by default; an older program left the revoked key's bytes, s.15). */
  readonly authorityBodies?: { readonly mint?: Uint8Array; readonly freeze?: Uint8Array };
  /** A u32 COption tag written instead of 0 or 1 (the body as above). */
  readonly tags?: { readonly mint?: number; readonly freeze?: number };
  /** Byte 45, 1 by default. */
  readonly isInitialized?: number;
  /** The TLV bytes from 166 (an extension area: padding, AccountType at 165); null or absent: an 82-byte base only. */
  readonly tlv?: Uint8Array | null;
  /** [offset, byte] pairs written last (the padding 82..164, or any byte). */
  readonly padding?: readonly (readonly [number, number])[];
  /** Byte 165 (only with an extension area), 1 by default. */
  readonly accountType?: number;
  /** Bytes after the TLV area (or after the 82-byte base when there is none). */
  readonly trailing?: Uint8Array;
}

function writeAuthority(d: Uint8Array, at: number, key: Key, tag: number | undefined, body: Uint8Array | undefined): void {
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  view.setUint32(at, tag ?? (key === null ? 0 : 1), true);
  if (key !== null) {
    d.set(keyBytes(key), at + 4);
  } else if (body !== undefined) {
    assert.equal(body.length, 32, 'a 32-byte body');
    d.set(body, at + 4);
  }
}

/** s.17.6's buildMint: the mint's bytes. */
export function buildMint(spec: MintSpec = {}): Uint8Array {
  const tlv = spec.tlv ?? null;
  const trailing = spec.trailing ?? zeros(0);
  const len = tlv === null ? 82 + trailing.length : 166 + tlv.length + trailing.length;
  const d = new Uint8Array(len);
  const view = new DataView(d.buffer);
  writeAuthority(d, 0, spec.mintAuthority ?? null, spec.tags?.mint, spec.authorityBodies?.mint);
  view.setBigUint64(36, spec.supply ?? S11_PUMP_SUPPLY, true);
  d[44] = spec.decimals ?? 6;
  d[45] = spec.isInitialized ?? 1;
  writeAuthority(d, 46, spec.freezeAuthority ?? null, spec.tags?.freeze, spec.authorityBodies?.freeze);
  if (tlv === null) {
    d.set(trailing, 82);
  } else {
    d[165] = spec.accountType ?? 1;
    d.set(tlv, 166);
    d.set(trailing, 166 + tlv.length);
  }
  for (const [at, b] of spec.padding ?? []) {
    d[at] = b;
  }
  return d;
}

/** An account as chain/decode.ts gives it: owned by the program (or any owner), `space` the data's length unless given. */
export function mintAccount(data: Uint8Array, owner: TokenProgram | Address = 'token-2022', space: number = data.length): Account {
  const id: Address = owner === 'spl' ? SPL_ID : owner === 'token-2022' ? T22_ID : (owner as Address);
  return Object.freeze({ lamports: 1_461_600n as Lamports, owner: id, executable: false, rentEpoch: U64_MAX, space, data });
}

/** The account of a spec, owned by its program. */
export const accountOf = (spec: MintSpec = {}): Account => mintAccount(buildMint(spec), spec.program ?? 'token-2022');

// ---------------------------------------------------------------- s.17.6's shapes (named in words; all values synthetic)

/** The pump create_v2 shape (s.15): Token-2022, `18:64 19:153`, 391 bytes, zero authority bodies, supply 1e15. */
export const createV2Spec = (o: Partial<MintSpec> & { readonly metadata?: MetadataSpec; readonly pointer?: Parameters<typeof buildMetadataPointer>[0] } = {}): MintSpec => {
  const { metadata, pointer, ...rest } = o;
  const tlvOpts = { ...(metadata === undefined ? {} : { metadata }), ...(pointer === undefined ? {} : { pointer }) };
  return { program: 'token-2022', tlv: createV2Tlv(tlvOpts), ...rest };
};

/** s.15's largest live create_v2: `19:187` (name 10, symbol 8, uri 89), 425 bytes. */
export const CREATE_V2_425_META: MetadataSpec = Object.freeze({ name: 10, symbol: 8, uri: 89 });

/** The legacy pump shape (SPL, 82 bytes, both tags 0, a revoked mint authority's old bytes left in the body: s.15). */
export const legacyPumpSpec = (): MintSpec => ({ program: 'spl', tlv: null, authorityBodies: { mint: oldKeyBytes(1) } });

/** The create_v2 shape revoked by an older program: non-zero bodies under both tags 0. */
export const oldRevokedT22Spec = (): MintSpec => createV2Spec({ authorityBodies: { mint: oldKeyBytes(2), freeze: oldKeyBytes(3) } });

/** Entries ending at 355 (`18:64 19:117`: name, symbol and uri 37 bytes together), then the program's 2 zero bytes. */
export const END_355_META: MetadataSpec = Object.freeze({ name: 10, symbol: 5, uri: 22 });
export const end357Spec = (): MintSpec => createV2Spec({ metadata: END_355_META, trailing: zeros(2) });
/** The same entries without the tail: exactly 355 bytes (Multisig::LEN). */
export const multisig355Spec = (): MintSpec => createV2Spec({ metadata: END_355_META });

/** The USDC authority shape: SPL, mint and freeze authority set. */
export const usdcShapeSpec = (): MintSpec => ({ program: 'spl', tlv: null, mintAuthority: authorityKey(1), freezeAuthority: authorityKey(2), decimals: 6 });
/** The TUCAT authority shape: SPL, the freeze authority set. */
export const tucatShapeSpec = (): MintSpec => ({ program: 'spl', tlv: null, freezeAuthority: authorityKey(3) });

/** TransferFeeConfig (1), 108 bytes (s.15): two authorities, withheld amount, older and newer fee. */
export function transferFeeConfig(o: { readonly configAuthority?: Key; readonly withdrawAuthority?: Key; readonly bps?: number; readonly maxFee?: bigint } = {}): Uint8Array {
  const fee = (epoch: bigint): Uint8Array => concat(le64(epoch), le64(o.maxFee ?? 0n), le16(o.bps ?? 0));
  const out = concat(keyBytes(o.configAuthority ?? null), keyBytes(o.withdrawAuthority ?? null), le64(0n), fee(500n), fee(600n));
  assert.equal(out.length, 108);
  return out;
}

/** The TLV shape of PYUSD as recorded in VERIFIED_FACTS s.11 (866 bytes): `3:32 12:32 1:108 4:65 16:129 14:64 18:64 19:174`. */
export const pyusdShapeSpec = (): MintSpec => ({
  program: 'token-2022',
  mintAuthority: authorityKey(4),
  freezeAuthority: authorityKey(5),
  decimals: 6,
  supply: 123_456_789_000n,
  tlv: concat(
    tlvEntry(3, keyBytes(authorityKey(6))),
    tlvEntry(12, keyBytes(authorityKey(7))),
    tlvEntry(1, transferFeeConfig({ configAuthority: authorityKey(8), withdrawAuthority: authorityKey(9) })),
    fixedEntry(4),
    fixedEntry(16),
    tlvEntry(14, concat(keyBytes(authorityKey(10)), zeros(32))),
    tlvEntry(18, buildMetadataPointer({ authority: authorityKey(11) })),
    tlvEntry(19, buildTokenMetadata({ updateAuthority: authorityKey(12), name: 10, symbol: 5, uri: 79 })),
  ),
});

/** The TLV shape of BERN as recorded in VERIFIED_FACTS s.11 (278 bytes): `1:108`, here with both fees 0 and both authorities none (C72). */
export const bernShapeSpec = (): MintSpec => ({ program: 'token-2022', tlv: tlvEntry(1, transferFeeConfig()), authorityBodies: { mint: oldKeyBytes(4) } });

/** The permanent-delegate mechanism (VERIFIED_FACTS s.11's "RED" case): `12:32`, the delegate none. */
export const permanentDelegateSpec = (withMetadata = false): MintSpec => ({
  program: 'token-2022',
  tlv: withMetadata ? concat(createV2Tlv(), tlvEntry(12, zeros(32))) : tlvEntry(12, zeros(32)),
});

/** Default-frozen accounts: `6:1` value 2 (Frozen), the freeze authority set. */
export const defaultFrozenSpec = (): MintSpec => ({ program: 'token-2022', tlv: tlvEntry(6, Uint8Array.of(2)), freezeAuthority: authorityKey(13) });

/** The jsonParsed trap: the create_v2 shape plus an unknown type 29 of length 0. */
export const unknownTypeSpec = (): MintSpec => ({ program: 'token-2022', tlv: concat(createV2Tlv(), tlvHeader(29, 0)) });
