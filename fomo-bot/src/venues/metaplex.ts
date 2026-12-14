// Metaplex token metadata (PHASE3_DESIGN s.18.1, s.18.5; VERIFIED_FACTS s.15, s.17): the name record of an SPL Token
// pump coin, read only to learn whether it can still be changed (`is_mutable`). Pure. No address and no text leaves
// the parse: the update authority and the creators' keys are skipped, the strings are checked (length, UTF-8) and
// dropped. Stricter than the program's own reader: valid UTF-8, a verified byte of 0 or 1, `is_mutable` never the last
// byte. Any length that holds every field decodes (607 and 679 B are seen live, s.17).
import type { Account } from '../chain/decode.ts';
import { base58Exact } from '../core/encode.ts';
import { address, type Address } from '../core/solana.ts';
import { accountBytes, u32, u8 } from './bytes.ts';
import { findPda } from './pda.ts';

/** The Token Metadata program (s.15); not in PROGRAMS (the log parser's KnownProgram stays as it is). */
export const METAPLEX_PROGRAM: Address = address('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');

/** s.15's layout: key 4 (MetadataV1); the mint at 33..65; string caps; at most 5 creators of 34 bytes. */
export const METAPLEX_RULES = Object.freeze({ key: 4, mintAt: 33, headBytes: 65, nameMax: 32, symbolMax: 10, uriMax: 200, creatorsMax: 5, creatorBytes: 34 });

export type MetaplexParse =
  | { readonly ok: true; readonly isMutable: boolean; readonly creators: number; readonly isMutableAt: number }
  | { readonly ok: false; readonly why: 'owner' | 'layout' | 'mint-differs'; readonly at: number | null };

/** 'absent': no account at the PDA. */
export type MetaplexRead = 'absent' | MetaplexParse;

const SEED = new TextEncoder().encode('metadata');

function keyBytes(what: string, a: unknown): Uint8Array {
  const bytes = typeof a === 'string' ? base58Exact(a, 32) : null;
  if (bytes === null) {
    throw new TypeError(`${what} must be an address`); // the value is never repeated
  }
  return bytes;
}

/** ["metadata", METAPLEX_PROGRAM, mint] under METAPLEX_PROGRAM (s.15). A TypeError when the mint is no address. */
export function metadataPda(mint: Address): Address {
  return findPda([SEED, keyBytes('the program', METAPLEX_PROGRAM), keyBytes('the mint', mint)], METAPLEX_PROGRAM).address;
}

const fail = (why: 'owner' | 'layout' | 'mint-differs', at: number | null): MetaplexParse => Object.freeze({ ok: false, why, at });

/**
 * s.18.5, in order: the account's fields read once, its bytes copied once (a throw or no bytes: 'layout' at null); an
 * owner other than Metaplex: 'owner' at null; the layout, each failure 'layout' at the offset of the field that failed
 * (the copy's length not `space`: at null); then the mint at 33..65 against `mint`: 'mint-differs' at 33; else
 * is_mutable, the number of creators and is_mutable's offset. Never throws.
 */
export function decodeMetaplexMetadata(account: Account, mint: Address): MetaplexParse {
  let owner: unknown;
  let space: unknown;
  let d: Uint8Array | null;
  try {
    const a = account as unknown as Record<string, unknown>;
    ({ owner, space } = a); // each read once
    d = accountBytes(a['data']);
  } catch {
    return fail('layout', null);
  }
  if (d === null) {
    return fail('layout', null);
  }
  if (owner !== METAPLEX_PROGRAM) {
    return fail('owner', null);
  }
  try {
    return parse(d, space, mint);
  } catch {
    return fail('layout', null);
  }
}

function parse(d: Uint8Array, space: unknown, mint: Address): MetaplexParse {
  const R = METAPLEX_RULES;
  if (d.length !== space) {
    return fail('layout', null);
  }
  if (d.length < 1 || u8(d, 0) !== R.key) {
    return fail('layout', 0);
  }
  if (d.length < R.headBytes) {
    return fail('layout', R.mintAt);
  }
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let p = R.headBytes;
  for (const max of [R.nameMax, R.symbolMax, R.uriMax]) {
    if (d.length - p < 4) {
      return fail('layout', p);
    }
    const n = u32(d, p);
    if (n > max || n > d.length - p - 4) {
      return fail('layout', p);
    }
    try {
      utf8.decode(d.subarray(p + 4, p + 4 + n)); // only validity matters; the text is dropped
    } catch {
      return fail('layout', p);
    }
    p += 4 + n;
  }
  if (d.length - p < 2) {
    return fail('layout', p); // seller fee basis points (u16, not judged)
  }
  p += 2;
  if (d.length - p < 1) {
    return fail('layout', p);
  }
  const tag = u8(d, p);
  let creators = 0;
  if (tag === 1) {
    if (d.length - p < 5) {
      return fail('layout', p + 1); // the tag is read; the count is cut short
    }
    const count = u32(d, p + 1);
    if (count > R.creatorsMax) {
      return fail('layout', p + 1);
    }
    for (let i = 0; i < count; i += 1) {
      // in order, as borsh reads them: an earlier creator's bad byte is found before a later one cut short
      const start = p + 5 + i * R.creatorBytes;
      if (d.length - start < R.creatorBytes) {
        return fail('layout', start); // this creator cut short
      }
      const verifiedAt = start + 32; // after the creator's key (skipped)
      const verified = u8(d, verifiedAt);
      if (verified !== 0 && verified !== 1) {
        return fail('layout', verifiedAt);
      }
    }
    creators = count;
    p += 5 + count * R.creatorBytes;
  } else if (tag === 0) {
    p += 1;
  } else {
    return fail('layout', p);
  }
  // primary_sale_happened, then is_mutable, which must not be the account's last byte (s.15: a fee flag follows)
  if (d.length - p < 1 || (u8(d, p) !== 0 && u8(d, p) !== 1)) {
    return fail('layout', p);
  }
  p += 1;
  if (d.length - p < 2 || (u8(d, p) !== 0 && u8(d, p) !== 1)) {
    return fail('layout', p);
  }
  const isMutableAt = p;
  const want = typeof mint === 'string' ? base58Exact(mint, 32) : null; // a mint that is no address differs from any
  for (let i = 0; i < 32; i += 1) {
    if (want === null || d[R.mintAt + i] !== want[i]) {
      return fail('mint-differs', R.mintAt);
    }
  }
  return Object.freeze({ ok: true, isMutable: u8(d, isMutableAt) === 1, creators, isMutableAt });
}
