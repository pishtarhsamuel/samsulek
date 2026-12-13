// A mint's raw bytes into facts that hold no address (PHASE3_DESIGN s.5.5, s.17.2; VERIFIED_FACTS s.11, s.15). Pure:
// the vet (3e) reads the mint as base64 bytes (never jsonParsed) and this file only parses them, as strictly as the
// token programs read them or more (s.17.2's last paragraph lists each place). Only lengths, counts, 'none' / 'set'
// and 'self' / 'other' leave: an authority's key, the metadata's text and every other address stay inside the call
// (D13; the metadata text is third-party text and is never kept, logged or compared).
import type { Account } from '../chain/decode.ts';
import { base58Exact } from '../core/encode.ts';
import type { Address } from '../core/solana.ts';
import type { TokenUnits } from '../core/units.ts';
import { accountBytes, u16, u32, u8, zeroFrom } from '../venues/bytes.ts';
import { PROGRAMS } from '../venues/programs.ts';
import { decodeMintBase, type TokenProgram } from '../venues/spl.ts';

/** An authority: whether it is set, never its key (D13). */
export type Presence = 'none' | 'set';

export interface MetadataPointerValue {
  readonly kind: 'metadata-pointer';
  readonly authority: Presence;
  /** 'self': the metadata address is the mint itself; 'none': the null address. */
  readonly target: 'none' | 'self' | 'other';
}

export interface TokenMetadataValue {
  readonly kind: 'token-metadata';
  readonly updateAuthority: Presence;
  readonly mint: 'self' | 'other';
  /** Lengths only, never the text. */
  readonly nameBytes: number;
  readonly symbolBytes: number;
  readonly uriBytes: number;
  readonly extraPairs: number;
}

export interface ExtensionEntry {
  /** The u16 type. */
  readonly type: number;
  /** The offset of its 4-byte header. */
  readonly at: number;
  readonly length: number;
  /** Null: a type whose value no verdict reads. */
  readonly value: MetadataPointerValue | TokenMetadataValue | null;
}

export interface MintFacts {
  readonly program: TokenProgram;
  /** The account's length. */
  readonly bytes: number;
  readonly supply: TokenUnits;
  readonly decimals: number;
  readonly mintAuthority: Presence;
  readonly freezeAuthority: Presence;
  /** In TLV order; [] for SPL Token and an 82-byte Token-2022 mint. */
  readonly extensions: readonly ExtensionEntry[];
}

export type MintWhy = 'input' | 'length' | 'base' | 'padding' | 'empty' | 'header' | 'overrun' | 'type-zero' | 'duplicate' | 'size' | 'metadata-layout' | 'too-many';

export type MintParse =
  | { readonly ok: true; readonly facts: MintFacts }
  | {
      readonly ok: false;
      readonly code: 'token-program-unknown' | 'mint-malformed' | 'tlv-malformed' | 'internal';
      readonly why: MintWhy | null;
      /** A byte offset, when one is meant. */
      readonly at: number | null;
      /** The copied data's length (s.17.3's `bytes` numbers); 0 when the data could not be read (`input`). */
      readonly bytes: number;
    };

/**
 * The value size of each Token-2022 extension type 0 to 28 (VERIFIED_FACTS s.11, confirmed by s.15): type 19
 * (TokenMetadata) is the only variable one; the program writes every other at exactly this size.
 */
export const EXTENSION_SIZES: readonly (number | 'variable')[] = Object.freeze([
  0, 108, 8, 32, 65, 295, 1, 0, 1, 0, 52, 1, 32, 0, 64, 1, 129, 64, 64, 'variable', 64, 80, 64, 72, 196, 56, 33, 0, 32,
] as const);

export const MINT_RULES = Object.freeze({ accountTypeAt: 165, tlvFrom: 166, mintType: 1, maxEntries: 32 });

/** Multisig::LEN: an account of this length is never a mint (the program refuses it, s.15; rule 4a). */
const MULTISIG_BYTES = 355;
const MINT_BYTES = 82;
const METADATA_POINTER = 18;
const TOKEN_METADATA = 19;
const FIRST_UNKNOWN = 29;
const KEY = 32;

const refusal = (code: Exclude<MintParse, { ok: true }>['code'], bytes: number, why: MintWhy | null = null, at: number | null = null): MintParse =>
  Object.freeze({ ok: false as const, code, why, at, bytes });

const INPUT = refusal('internal', 0, 'input');

/** A COption authority from its tag alone (rule 5): the 32 bytes after a tag 0 are never read (s.15, U34). */
const presenceOfTag = (d: Uint8Array, at: number): Presence => (u32(d, at) === 1 ? 'set' : 'none');

/** A MaybeNull key: 32 zero bytes is none (the program cannot store a zero key as Some, s.15). */
const presenceOfKey = (d: Uint8Array, at: number): Presence => (zeroFrom(d, at, at + KEY) ? 'none' : 'set');

function sameKey(d: Uint8Array, at: number, mint: Uint8Array): boolean {
  for (let j = 0; j < KEY; j += 1) {
    if (d[at + j] !== mint[j]) {
      return false;
    }
  }
  return true;
}

/** Type 18 (rule 9g): authority at value bytes 0..32, the metadata address at 32..64. */
function pointerOf(d: Uint8Array, v: number, mint: Uint8Array): MetadataPointerValue {
  const target = zeroFrom(d, v + KEY, v + 2 * KEY) ? 'none' : sameKey(d, v + KEY, mint) ? 'self' : 'other';
  return Object.freeze({ kind: 'metadata-pointer' as const, authority: presenceOfKey(d, v), target });
}

/**
 * Type 19 (rule 9h; spl-token-metadata-interface 1.0.1): update authority, mint, name, symbol, uri, then the
 * additional pairs. Every length is checked against the bytes left before it is used, the pair count against the
 * bytes left / 8 before the loop, each string is valid UTF-8, and the parse ends exactly at the value's end. Null:
 * anything else. The text is decoded only to check it and then dropped.
 */
function metadataOf(d: Uint8Array, v: number, len: number, mint: Uint8Array): TokenMetadataValue | null {
  const end = v + len;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let p = v + 2 * KEY;
  if (p > end) {
    return null;
  }
  const text = (): number | null => {
    if (end - p < 4) {
      return null;
    }
    const n = u32(d, p);
    if (n > end - p - 4) {
      return null;
    }
    try {
      utf8.decode(d.subarray(p + 4, p + 4 + n)); // the output is discarded: only validity matters
    } catch {
      return null;
    }
    p += 4 + n;
    return n;
  };
  const nameBytes = text();
  const symbolBytes = nameBytes === null ? null : text();
  const uriBytes = symbolBytes === null ? null : text();
  if (uriBytes === null || nameBytes === null || symbolBytes === null || end - p < 4) {
    return null;
  }
  const pairs = u32(d, p);
  p += 4;
  if (pairs > (end - p) / 8) {
    return null;
  }
  for (let k = 0; k < pairs; k += 1) {
    if (text() === null || text() === null) {
      return null;
    }
  }
  if (p !== end) {
    return null; // trailing bytes: the program never writes them (stricter)
  }
  return Object.freeze({
    kind: 'token-metadata' as const,
    updateAuthority: presenceOfKey(d, v),
    mint: sameKey(d, v + KEY, mint) ? ('self' as const) : ('other' as const),
    nameBytes,
    symbolBytes,
    uriBytes,
    extraPairs: pairs,
  });
}

/** A mint account's facts, or why not (s.17.2 rules 1 to 10, in order; the first that fails decides). Never throws. */
export function parseMint(account: Account, mint: Address): MintParse {
  // 1. the inputs, each read once
  let owner: unknown;
  let space: unknown;
  let data: Uint8Array | null;
  let mintBytes: Uint8Array | null;
  try {
    owner = account.owner;
    space = account.space;
    data = accountBytes(account.data);
    mintBytes = typeof mint === 'string' ? base58Exact(mint, KEY) : null;
  } catch {
    return INPUT;
  }
  if (data === null || mintBytes === null) {
    return INPUT;
  }
  try {
    return parse(owner, space, data, mintBytes);
  } catch {
    return INPUT;
  }
}

function parse(owner: unknown, space: unknown, d: Uint8Array, mint: Uint8Array): MintParse {
  // 2. the program, by owner
  const program: TokenProgram | null = owner === PROGRAMS['spl-token'] ? 'spl' : owner === PROGRAMS['token-2022'] ? 'token-2022' : null;
  if (program === null) {
    return refusal('token-program-unknown', d.length);
  }
  // 3. the whole account
  if (space !== d.length) {
    return refusal('mint-malformed', d.length, 'length');
  }
  // 4. the base layout (3c-2's reviewed decoder), and 4a: never the Multisig size
  const base = decodeMintBase(owner as Address, d);
  if (base === null || (program === 'token-2022' && d.length === MULTISIG_BYTES)) {
    return refusal('mint-malformed', d.length, 'base');
  }
  // 5. the authorities, from the tags only
  const head = {
    program,
    bytes: d.length,
    supply: base.supply,
    decimals: base.decimals,
    mintAuthority: presenceOfTag(d, 0),
    freezeAuthority: presenceOfTag(d, 46),
  };
  // 6. no extension area
  if (d.length === MINT_BYTES) {
    return Object.freeze({ ok: true as const, facts: Object.freeze({ ...head, extensions: Object.freeze([]) }) });
  }
  // 7. the padding between the base and the account type
  for (let j = MINT_BYTES; j < MINT_RULES.accountTypeAt; j += 1) {
    if (u8(d, j) !== 0) {
      return refusal('tlv-malformed', d.length, 'padding', j);
    }
  }
  // 8. an account type and no extension
  if (d.length === MINT_RULES.tlvFrom) {
    return refusal('tlv-malformed', d.length, 'empty');
  }
  // 9. the TLV area, entry by entry to the account's end
  const entries: ExtensionEntry[] = [];
  const seen = new Set<number>();
  let i = MINT_RULES.tlvFrom;
  while (i < d.length) {
    if (d.length - i < 4) {
      return refusal('tlv-malformed', d.length, 'header', i);
    }
    if (entries.length === MINT_RULES.maxEntries) {
      return refusal('tlv-malformed', d.length, 'too-many', i);
    }
    const type = u16(d, i);
    const len = u16(d, i + 2);
    if (i + 4 + len > d.length) {
      return refusal('tlv-malformed', d.length, 'overrun', i);
    }
    if (type === 0) {
      return refusal('tlv-malformed', d.length, 'type-zero', i);
    }
    if (seen.has(type)) {
      return refusal('tlv-malformed', d.length, 'duplicate', i);
    }
    seen.add(type);
    const size = type < FIRST_UNKNOWN ? EXTENSION_SIZES[type] : undefined;
    if (typeof size === 'number' && len !== size) {
      return refusal('tlv-malformed', d.length, 'size', i);
    }
    let value: ExtensionEntry['value'] = null;
    if (type === METADATA_POINTER) {
      value = pointerOf(d, i + 4, mint);
    } else if (type === TOKEN_METADATA) {
      value = metadataOf(d, i + 4, len, mint);
      if (value === null) {
        return refusal('tlv-malformed', d.length, 'metadata-layout', i);
      }
    }
    entries.push(Object.freeze({ type, at: i, length: len, value }));
    i += 4 + len;
  }
  // 10. the facts
  return Object.freeze({ ok: true as const, facts: Object.freeze({ ...head, extensions: Object.freeze(entries) }) });
}
