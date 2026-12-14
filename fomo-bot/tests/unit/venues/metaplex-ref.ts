// A test-only reference of PHASE3_DESIGN s.18.5's decodeMetaplexMetadata (step 3e-2) and a builder of Metaplex
// Metadata bytes from VERIFIED_FACTS s.15's layout row ("Metaplex Metadata layout and the `is_mutable` parse path") and
// s.17's 607 and 679 byte shapes. It imports nothing from src/ (D14: an oracle written from the text, independent of
// the code under test), so its keys are raw 32-byte arrays and its UTF-8 check is written out by hand (RFC 3629; a
// property cross-checks it against the platform's fatal TextDecoder).
//
// The layout (borsh 0.9.3): key u8 at 0 (4 = MetadataV1); update_authority 1..33; mint 33..65; name, symbol, uri each
// a u32 LE length then that many bytes; seller_fee_basis_points u16; creators Option<Vec<Creator>> (tag u8 0 or 1; if
// 1 a u32 LE count, then 34 bytes each: address 32, verified bool, share u8); primary_sale_happened bool; is_mutable
// bool; then fields the decoder never reads; the account's last byte is a fee flag outside the Borsh stream.
// is_mutable offset = 65 + 12 + name + symbol + uri + 2 + (1, or 5 + 34 x creators) + 1: 323 with padded strings and
// no creators, 361 with one.
//
// `at` in the reference (readings R5 to R8 of metaplex.test.ts): the offset of the field whose rule failed: 0 for the
// key byte, the u32 length's offset for a string (over its cap, past the end, its header cut short, or not UTF-8), the
// offset of the seller fee, the creators tag, the count, a creator's verified byte, primary_sale_happened and
// is_mutable; 33 for mint-differs; null for the owner, for unreadable bytes and for a copy whose length is not `space`.
// Where the text leaves the offset open (an empty account, a head shorter than 65 bytes, a creator cut short, a mint
// that is no address), the reference marks its `at` as not firm and the tests compare only `ok` and `why`.

export const REF_METAPLEX_RULES = Object.freeze({
  key: 4,
  mintAt: 33,
  headBytes: 65,
  nameMax: 32,
  symbolMax: 10,
  uriMax: 200,
  creatorsMax: 5,
  creatorBytes: 34,
});

/** The live account lengths of VERIFIED_FACTS s.17 (607 B on 17 SPL coins and the public vectors, 679 B on 2). */
export const LIVE_LENGTHS = Object.freeze([607, 679] as const);

// ---------------------------------------------------------------- bytes

export function le32(v: number): Uint8Array {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff_ffff) {
    throw new RangeError('a u32');
  }
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

export function le16(v: number): Uint8Array {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) {
    throw new RangeError('a u16');
  }
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff);
}

export function cat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 32 synthetic non-zero bytes for (index, salt): never a real key (D13). */
export function refKey(i: number, salt: number): Uint8Array {
  const b = Uint8Array.from({ length: 32 }, (_v, j) => ((j * 31 + salt * 47 + 11) % 251) + 1);
  b[0] = i & 0xff;
  b[1] = (i >>> 8) & 0xff;
  b[2] = salt & 0xff;
  return b;
}

/** `n` bytes of synthetic ASCII text (letters, a '-' every fifth character: never address-like). */
export function text(n: number, seed = 0): Uint8Array {
  return Uint8Array.from({ length: n }, (_v, i) => (i % 5 === 4 ? 0x2d : 0x61 + ((i * 7 + seed * 11) % 26)));
}

/** A string field as the program writes it (s.15: `puff_out_data_fields`): `used` text bytes, NUL-padded to `width`. */
export function padded(used: number, width: number, seed = 0): Uint8Array {
  return cat(text(used, seed), new Uint8Array(width - used));
}

// ---------------------------------------------------------------- the builder

export interface RefCreator {
  /** The verified byte (s.15: a bool; the decoder accepts exactly 0 or 1). */
  readonly verified: number;
  readonly share?: number;
  readonly address?: Uint8Array;
}

export interface MetaSpec {
  /** The mint written at 33..65. */
  readonly mint: Uint8Array;
  /** Byte 0, 4 by default. */
  readonly key?: number;
  /** Bytes 1..33, synthetic by default (s.17: pump's mint-authority PDA on every SPL coin; never judged). */
  readonly updateAuthority?: Uint8Array;
  /** The exact string bytes; by default 32, 10 and 200 bytes, NUL-padded (the program's widths, s.15). */
  readonly name?: Uint8Array;
  readonly symbol?: Uint8Array;
  readonly uri?: Uint8Array;
  /** u32 lengths written instead of the true ones. */
  readonly lengths?: { readonly name?: number; readonly symbol?: number; readonly uri?: number };
  /** seller_fee_basis_points (u16, never judged), 0 by default (s.17: 0 on 19 coins). */
  readonly sellerFee?: number;
  /** null or absent: tag 0 (None); a list: tag 1 with its count and 34 bytes each. */
  readonly creators?: readonly RefCreator[] | null;
  /** A creators tag written instead of 0 or 1 (the count and creators follow only when the list is given). */
  readonly creatorsTag?: number;
  /** A u32 count written instead of the list's length. */
  readonly creatorsCount?: number;
  /** primary_sale_happened, 0 by default. */
  readonly primarySale?: number;
  /** is_mutable, 0 by default. */
  readonly isMutable?: number;
  /** The bytes right after is_mutable; by default the edition nonce Some(255) (s.15: edition-nonce tag 1 on all). */
  readonly after?: Uint8Array;
  /** The account's length: zero-padded past `after` (the last byte, the fee flag, 0), or cut short; default 607 or
   *  the content's length + 1 when that is longer. */
  readonly total?: number;
  /** [offset, byte] pairs written last. */
  readonly patch?: readonly (readonly [number, number])[];
}

export interface MetaOffsets {
  readonly name: number;
  readonly symbol: number;
  readonly uri: number;
  readonly sellerFee: number;
  readonly creatorsTag: number;
  /** The count's offset (tag + 1); meaningful only with tag 1. */
  readonly count: number;
  /** Each creator's first byte. */
  readonly creator: readonly number[];
  readonly primarySale: number;
  readonly isMutable: number;
}

export interface Built {
  readonly data: Uint8Array;
  readonly at: MetaOffsets;
}

/** The Metaplex Metadata bytes of a spec (s.15's layout), with the offset of every field the decoder reads. */
export function buildMetaplex(spec: MetaSpec): Built {
  const name = spec.name ?? padded(9, 32, 1);
  const symbol = spec.symbol ?? padded(4, 10, 2);
  const uri = spec.uri ?? padded(67, 200, 3);
  const str = (b: Uint8Array, written: number | undefined): Uint8Array => cat(le32(written ?? b.length), b);
  const creators = spec.creators ?? null;
  const tag = spec.creatorsTag ?? (creators === null ? 0 : 1);
  const creatorBytes =
    creators === null
      ? new Uint8Array(0)
      : cat(
          le32(spec.creatorsCount ?? creators.length),
          ...creators.map((c, i) => cat(c.address ?? refKey(i, 90), Uint8Array.of(c.verified & 0xff), Uint8Array.of((c.share ?? (i === 0 ? 100 : 0)) & 0xff))),
        );
  const head = cat(Uint8Array.of(spec.key ?? 4), spec.updateAuthority ?? refKey(0, 91), spec.mint);
  if (head.length !== 65) {
    throw new RangeError('a 65-byte head');
  }
  const nameAt = 65;
  const symbolAt = nameAt + 4 + name.length;
  const uriAt = symbolAt + 4 + symbol.length;
  const sellerFeeAt = uriAt + 4 + uri.length;
  const creatorsTagAt = sellerFeeAt + 2;
  const creatorAt = (creators ?? []).map((_c, i) => creatorsTagAt + 5 + 34 * i);
  const primarySaleAt = creatorsTagAt + 1 + creatorBytes.length;
  const isMutableAt = primarySaleAt + 1;
  const content = cat(
    head,
    str(name, spec.lengths?.name),
    str(symbol, spec.lengths?.symbol),
    str(uri, spec.lengths?.uri),
    le16(spec.sellerFee ?? 0),
    Uint8Array.of(tag & 0xff),
    creatorBytes,
    Uint8Array.of((spec.primarySale ?? 0) & 0xff),
    Uint8Array.of((spec.isMutable ?? 0) & 0xff),
    spec.after ?? Uint8Array.of(1, 255),
  );
  const total = spec.total ?? Math.max(607, content.length + 1);
  const data = new Uint8Array(total);
  data.set(content.subarray(0, Math.min(total, content.length)));
  for (const [i, b] of spec.patch ?? []) {
    data[i] = b;
  }
  return {
    data,
    at: Object.freeze({
      name: nameAt,
      symbol: symbolAt,
      uri: uriAt,
      sellerFee: sellerFeeAt,
      creatorsTag: creatorsTagAt,
      count: creatorsTagAt + 1,
      creator: Object.freeze(creatorAt),
      primarySale: primarySaleAt,
      isMutable: isMutableAt,
    }),
  };
}

/** s.15's formula, written out: 65 + 12 + name + symbol + uri + 2 + (1, or 5 + 34 x creators) + 1. */
export function isMutableOffset(name: number, symbol: number, uri: number, creators: number | null): number {
  return 65 + 12 + name + symbol + uri + 2 + (creators === null ? 1 : 5 + 34 * creators) + 1;
}

// ---------------------------------------------------------------- UTF-8 (RFC 3629), by hand

/** Whether the bytes are well-formed UTF-8: no overlong form, no surrogate, nothing above U+10FFFF, nothing cut. */
export function refUtf8(b: Uint8Array): boolean {
  let i = 0;
  while (i < b.length) {
    const c = b[i] ?? 0;
    let need: number;
    let min: number;
    let cp: number;
    if (c < 0x80) {
      i += 1;
      continue;
    } else if (c >= 0xc2 && c <= 0xdf) {
      need = 1;
      min = 0x80;
      cp = c & 0x1f;
    } else if (c >= 0xe0 && c <= 0xef) {
      need = 2;
      min = 0x800;
      cp = c & 0x0f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      need = 3;
      min = 0x10000;
      cp = c & 0x07;
    } else {
      return false; // a continuation byte first, 0xc0, 0xc1 (always overlong) or 0xf5 to 0xff
    }
    for (let k = 1; k <= need; k += 1) {
      const x = b[i + k];
      if (x === undefined || (x & 0xc0) !== 0x80) {
        return false;
      }
      cp = (cp << 6) | (x & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return false;
    }
    i += need + 1;
  }
  return true;
}

// ---------------------------------------------------------------- the reference decoder

export type RefParse =
  | { readonly ok: true; readonly isMutable: boolean; readonly creators: number; readonly isMutableAt: number }
  | { readonly ok: false; readonly why: 'owner' | 'layout' | 'mint-differs'; readonly at: number | null; readonly firm: boolean };

export interface RefInput {
  /** The copied bytes, or null when they could not be read (not a Uint8Array, a throw, a detached view). */
  readonly data: Uint8Array | null;
  /** Whether the owner is the Metaplex program. */
  readonly ownerOk: boolean;
  /** The account's `space` as handed in (any type). */
  readonly space: unknown;
  /** The 32 bytes of the mint asked for, or null for a mint that is no address. */
  readonly mint: Uint8Array | null;
}

const fail = (why: 'owner' | 'layout' | 'mint-differs', at: number | null, firm = true): RefParse => ({ ok: false, why, at, firm });

/** s.18.5 rules 1 to 5, in order; the first that fails decides. */
export function refDecodeMetaplex(o: RefInput): RefParse {
  const d = o.data;
  if (d === null) {
    return fail('layout', null); // rule 1
  }
  if (!o.ownerOk) {
    return fail('owner', null); // rule 2
  }
  if (typeof o.space !== 'number' || d.length !== o.space) {
    return fail('layout', null); // rule 3: the copy's length not `space`
  }
  if (d.length === 0) {
    return fail('layout', 0, false); // no key byte: null (rule 1, "no bytes") or 0
  }
  if (d[0] !== REF_METAPLEX_RULES.key) {
    return fail('layout', 0);
  }
  if (d.length < REF_METAPLEX_RULES.headBytes) {
    return fail('layout', REF_METAPLEX_RULES.mintAt, false); // the head cut short: offset left open
  }
  let off = REF_METAPLEX_RULES.headBytes;
  for (const max of [REF_METAPLEX_RULES.nameMax, REF_METAPLEX_RULES.symbolMax, REF_METAPLEX_RULES.uriMax]) {
    if (off + 4 > d.length) {
      return fail('layout', off);
    }
    const n = (d[off] ?? 0) + (d[off + 1] ?? 0) * 0x100 + (d[off + 2] ?? 0) * 0x10000 + (d[off + 3] ?? 0) * 0x1000000;
    if (n > max || off + 4 + n > d.length || !refUtf8(d.subarray(off + 4, off + 4 + n))) {
      return fail('layout', off);
    }
    off += 4 + n;
  }
  if (off + 2 > d.length) {
    return fail('layout', off); // the seller fee (u16, not judged) must be there
  }
  off += 2;
  if (off >= d.length) {
    return fail('layout', off);
  }
  const tag = d[off];
  let creators = 0;
  if (tag === 0) {
    off += 1;
  } else if (tag === 1) {
    const countAt = off + 1;
    if (countAt + 4 > d.length) {
      return fail('layout', countAt);
    }
    const count = (d[countAt] ?? 0) + (d[countAt + 1] ?? 0) * 0x100 + (d[countAt + 2] ?? 0) * 0x10000 + (d[countAt + 3] ?? 0) * 0x1000000;
    if (count > REF_METAPLEX_RULES.creatorsMax) {
      return fail('layout', countAt);
    }
    for (let i = 0; i < count; i += 1) {
      const start = countAt + 4 + REF_METAPLEX_RULES.creatorBytes * i;
      if (start + REF_METAPLEX_RULES.creatorBytes > d.length) {
        return fail('layout', start, false); // a creator cut short: the offset is left open
      }
      const verified = d[start + 32];
      if (verified !== 0 && verified !== 1) {
        return fail('layout', start + 32);
      }
    }
    creators = count;
    off = countAt + 4 + REF_METAPLEX_RULES.creatorBytes * count;
  } else {
    return fail('layout', off);
  }
  if (off >= d.length || (d[off] !== 0 && d[off] !== 1)) {
    return fail('layout', off); // primary_sale_happened
  }
  off += 1;
  const isMutableAt = off;
  if (isMutableAt >= d.length - 1 || (d[isMutableAt] !== 0 && d[isMutableAt] !== 1)) {
    return fail('layout', isMutableAt); // absent, the account's last byte (the fee flag), or not a bool
  }
  if (o.mint === null) {
    return fail('mint-differs', REF_METAPLEX_RULES.mintAt, false); // a mint that is no address: layout at null or this
  }
  for (let k = 0; k < 32; k += 1) {
    if (d[REF_METAPLEX_RULES.mintAt + k] !== o.mint[k]) {
      return fail('mint-differs', REF_METAPLEX_RULES.mintAt); // rule 4
    }
  }
  return { ok: true, isMutable: d[isMutableAt] === 1, creators, isMutableAt };
}
