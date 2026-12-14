// venues/metaplex.ts, step 3e-2 (PHASE3_DESIGN s.18.1's metaplex block, s.18.5's decodeMetaplexMetadata, s.18.12 P45,
// s.18.14 (the 679-byte vector); VERIFIED_FACTS s.14 (Fartcoin's Metaplex PDA), s.15 ("Metaplex Token Metadata
// program", "Metaplex Metadata layout and the `is_mutable` parse path") and s.17 ("Metaplex on SPL pump coins", "SPL
// vectors for 3e's tests")). Written from the design text before the code exists (D14). The bytes come from
// metaplex-ref.ts's builder (s.15's layout, written out there); expected results are worked by hand or come from
// metaplex-ref.ts's reference decoder, which imports nothing from src/. Every mint and key in a decoded account is
// synthetic (pool-fixtures.ts's synthKey); the only literals are the Metaplex program id and the public coins' mints
// and Metaplex PDAs of VERIFIED_FACTS s.14, s.15 and s.17 (no account bytes copied from the chain). Each test names
// the planted bug it aims at (P: ...), as s.18.13's 3e-2 row lists them.
//
// Readings of points the text leaves open (each named where it is tested; metaplex-ref.ts follows them):
// - R1, rule 1 comes first: an account that is not an object, a throwing getter or proxy, or data that cannot be copied
//   as a Uint8Array (an array, another typed array, an ArrayBuffer, a DataView, a proxy, a detached or out-of-bounds
//   view) is `layout` at null, whatever the owner;
// - R2, `space` is compared strictly with the copy's length: a `space` of another type ('607', 607n) is `layout` at null;
// - R3, the owner is compared as the exact string METAPLEX_PROGRAM;
// - R4, `owner`, `space` and `data` are each read at most once (rule 1);
// - R5, `at` is null for `owner` and for the copy's length not `space` (no byte offset is meant); 0 for the key byte;
//   33 (METAPLEX_RULES.mintAt) for `mint-differs`;
// - R6, every failure of a string field (its length over the cap, past the end, its u32 cut short, its bytes not
//   UTF-8) is at the offset of that field's u32 length (65 for the name);
// - R7, the seller fee cut short, the creators tag, the count, a creator's verified byte, primary_sale_happened and
//   is_mutable each fail at their own offset; is_mutable absent or the account's last byte fails at isMutableAt;
// - R8, left open and not pinned (only `ok` and `why`): the `at` of an empty account (null or 0), of a head shorter than
//   65 bytes, and of a creator cut short;
// - R9, metadataPda of a mint that is no canonical address: a TypeError that does not repeat the value, or a value that
//   is no canonical 32-byte address; never an address (a PDA of garbage bytes could be read as a key);
// - R10, decodeMetaplexMetadata with a mint that is no canonical address is never ok and never throws (`layout` at null,
//   or `mint-differs`);
// - R11, creators tag 1 with a count of 0 is accepted ("a u32 count of at most 5"): creators 0, isMutableAt with 5 + 0;
// - R12, an empty string is a valid field, and NUL bytes are valid UTF-8 (the program pads with NUL, s.15).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import * as metaplexFile from '../../../src/venues/metaplex.ts';
import { METAPLEX_PROGRAM, METAPLEX_RULES, decodeMetaplexMetadata, metadataPda, type MetaplexParse, type MetaplexRead } from '../../../src/venues/metaplex.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { bytesOf, synthKey } from '../ingest/pool-fixtures.ts';
import { throwingAt, throwingProxy } from '../safety/holder-fixtures.ts';
import { refFindPda, utf8 } from './pda-ref.ts';
import { REF_METAPLEX_RULES, buildMetaplex, cat, isMutableOffset, le32, refDecodeMetaplex, text, type MetaSpec, type RefCreator, type RefParse } from './metaplex-ref.ts';

// ---------------------------------------------------------------- the types (s.18.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type ContractParse =
  | { readonly ok: true; readonly isMutable: boolean; readonly creators: number; readonly isMutableAt: number }
  | { readonly ok: false; readonly why: 'owner' | 'layout' | 'mint-differs'; readonly at: number | null };
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<typeof METAPLEX_PROGRAM, Address>,
  true satisfies Same<Parameters<typeof metadataPda>, [Address]>,
  true satisfies Same<ReturnType<typeof metadataPda>, Address>,
  true satisfies Same<Parameters<typeof decodeMetaplexMetadata>, [Account, Address]>,
  true satisfies Same<ReturnType<typeof decodeMetaplexMetadata>, MetaplexParse>,
  true satisfies Same<MetaplexParse, ContractParse>,
  true satisfies Same<MetaplexRead, 'absent' | ContractParse>,
];

// ---------------------------------------------------------------- fixtures

/** VERIFIED_FACTS s.15: the Metaplex Token Metadata program id (lib.rs `declare_id!`). */
const METAPLEX_TEXT = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const U64_MAX = (1n << 64n) - 1n;
/** The salt of synthKey here (pool-fixtures.ts 1 to 4, holder-fixtures.ts 20 to 24, mint-fixtures.ts 40 to 42, program-data 70). */
const MX_SALT = 60;
const MINT: Address = synthKey(0, MX_SALT);
const OTHER_MINT: Address = synthKey(1, MX_SALT);
const MINT_BYTES = bytesOf(MINT);

/**
 * The public vectors of VERIFIED_FACTS s.14, s.15 and s.17: each coin's mint and its Metaplex PDA with the bump. Mints
 * and PDAs only, no account bytes (the decoder's vectors below are built from the layout with synthetic keys).
 */
const PDA_VECTORS = Object.freeze([
  { what: 'Fartcoin (s.14, s.15, s.17)', mint: '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump', pda: '9XQ1xyaxP4ALeRbzj9Rm9KByCuwcLjf5yJ4nbyKLxG5u', bump: 253 },
  { what: "the pump docs' example coin (s.15, s.17)", mint: '7LSsEoJGhLeZzGvDofTdNg7M3JttxQqGWNLo6vWMpump', pda: 'DmwqzAppxfZoXLB3CXRxMxMWTkG2DSWeMfup9JBg7Kzx', bump: 254 },
  { what: 'the pump FAQ coin with curve bump 255 (s.14, s.17)', mint: 'Coyj3LtKn1BNSgWc9HsGK5SKoGfEoDaymig4wrN6pump', pda: '5W1MPfnYVQmmdHRXVpjGKHtA7tn1ops2N1d4t6TYcEb2', bump: 255 },
  { what: 'the pump FAQ coin with curve bump 251 (s.14, s.17)', mint: '3cLSxG6eXcCD9NSMawkhUcrvVCUC8KHKHMCxx6bhpump', pda: 'J9MhYF8k5jmtKKweZtSte45GcYc6ZqPywxreUpWFLEjC', bump: 255 },
]);

function mxAccount(data: Uint8Array, o: { readonly owner?: unknown; readonly space?: unknown } = {}): Account {
  return Object.freeze({
    lamports: 5_115_600n as Lamports,
    owner: (o.owner === undefined ? METAPLEX_TEXT : o.owner) as Address,
    executable: false,
    rentEpoch: U64_MAX,
    space: (o.space === undefined ? data.length : o.space) as number,
    data,
  });
}

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return typeof v;
  }
};

/** decodeMetaplexMetadata, never a throw, frozen, the contract's exact shape, no address and no text in it. */
function decodeMx(a: unknown, mint: unknown = MINT): MetaplexParse {
  let r: MetaplexParse | undefined;
  assert.doesNotThrow(() => {
    r = decodeMetaplexMetadata(a as Account, mint as Address);
  }, 'decodeMetaplexMetadata never throws');
  assert.ok(r !== undefined && typeof r === 'object' && r !== null);
  assert.ok(Object.isFrozen(r), `a frozen result: ${show(r)}`);
  wellFormedParse(r);
  return r;
}

function wellFormedParse(r: MetaplexParse): void {
  if (r.ok === true) {
    assert.deepEqual(Object.keys(r).sort(), ['creators', 'isMutable', 'isMutableAt', 'ok'], show(r));
    assert.equal(typeof r.isMutable, 'boolean');
    assert.ok(Number.isInteger(r.creators) && r.creators >= 0 && r.creators <= 5, show(r));
    assert.ok(Number.isInteger(r.isMutableAt) && r.isMutableAt >= 65 + 12 + 2 + 1 + 1, show(r));
  } else {
    assert.equal(r.ok, false);
    assert.deepEqual(Object.keys(r).sort(), ['at', 'ok', 'why'], show(r));
    assert.ok(r.why === 'owner' || r.why === 'layout' || r.why === 'mint-differs', show(r));
    assert.ok(r.at === null || (Number.isInteger(r.at) && r.at >= 0), show(r));
  }
  const strings = Object.values(r).filter((v) => typeof v === 'string');
  assert.ok(strings.length <= 1 && strings.every((s) => s === (r as { why?: string }).why), `no text but the why: ${show(r)}`);
  assert.doesNotThrow(() => assertNoAddress(r, [], 'metaplex-parse'), `no address in ${show(r)}`);
}

const okParse = (isMutable: boolean, creators: number, isMutableAt: number): MetaplexParse => ({ ok: true, isMutable, creators, isMutableAt });
const layoutAt = (at: number | null): MetaplexParse => ({ ok: false, why: 'layout', at });
const OWNER: MetaplexParse = { ok: false, why: 'owner', at: null };
const MINT_DIFFERS: MetaplexParse = { ok: false, why: 'mint-differs', at: 33 };

/** A spec for the mint under test. */
const spec = (o: Partial<MetaSpec> = {}): MetaSpec => ({ mint: MINT_BYTES, ...o });
const one: readonly RefCreator[] = [{ verified: 0, share: 100 }];
const creatorsOf = (n: number, verified = 0): RefCreator[] => Array.from({ length: n }, (_v, i) => ({ verified, share: i === 0 ? 100 : 0 }));

/** The built account decoded by the code and by the reference: `ok` and `why` always equal, `at` where the reference is firm. */
function agrees(s: MetaSpec, o: { readonly owner?: unknown; readonly space?: unknown; readonly mint?: Address } = {}): MetaplexParse {
  const { data } = buildMetaplex(s);
  const account = mxAccount(data, o);
  const mint = o.mint ?? MINT;
  const r = decodeMx(account, mint);
  const ref = refDecodeMetaplex({ data, ownerOk: account.owner === METAPLEX_TEXT, space: account.space, mint: bytesOf(mint) });
  sameAsRef(r, ref);
  return r;
}

function sameAsRef(r: MetaplexParse, ref: RefParse): void {
  if (ref.ok) {
    assert.deepEqual(r, { ok: true, isMutable: ref.isMutable, creators: ref.creators, isMutableAt: ref.isMutableAt });
  } else {
    assert.equal(r.ok, false, `the reference refuses (${ref.why} at ${ref.at}): ${show(r)}`);
    assert.equal(r.ok === false ? r.why : null, ref.why, show(r));
    if (ref.firm && r.ok === false) {
      assert.equal(r.at, ref.at, `${ref.why} at ${ref.at}: ${show(r)}`);
    }
  }
}

// ---------------------------------------------------------------- constants

describe('METAPLEX_PROGRAM and METAPLEX_RULES (s.18.1; VERIFIED_FACTS s.15)', () => {
  it('the types of s.18.1 hold (tsc)', () => {
    assert.equal(TYPES_PINNED.length, 7);
  });

  it('METAPLEX_PROGRAM is the program id of s.15, a canonical address', () => {
    assert.equal(METAPLEX_PROGRAM, METAPLEX_TEXT);
    assert.equal(address(METAPLEX_PROGRAM), METAPLEX_TEXT);
  });

  it("METAPLEX_PROGRAM is NOT added to PROGRAMS (the log parser's KnownProgram stays as it is)", () => {
    assert.ok(!Object.values(PROGRAMS).includes(METAPLEX_PROGRAM));
    assert.deepEqual(Object.keys(PROGRAMS).sort(), ['ata', 'jupiter-v6', 'pump', 'pump-fees', 'pumpswap', 'spl-token', 'system', 'token-2022']);
  });

  it('METAPLEX_RULES is s.18.1\'s, frozen (P: any value changed)', () => {
    assert.deepEqual({ ...METAPLEX_RULES }, { key: 4, mintAt: 33, headBytes: 65, nameMax: 32, symbolMax: 10, uriMax: 200, creatorsMax: 5, creatorBytes: 34 });
    assert.deepEqual({ ...METAPLEX_RULES }, { ...REF_METAPLEX_RULES }, 'the reference uses the same values');
    assert.ok(Object.isFrozen(METAPLEX_RULES));
  });

  it('the file exports exactly METAPLEX_PROGRAM, METAPLEX_RULES, decodeMetaplexMetadata and metadataPda at run time', () => {
    assert.deepEqual(Object.keys(metaplexFile).sort(), ['METAPLEX_PROGRAM', 'METAPLEX_RULES', 'decodeMetaplexMetadata', 'metadataPda']);
  });
});

// ---------------------------------------------------------------- metadataPda

describe('metadataPda: ["metadata", METAPLEX_PROGRAM, mint] under METAPLEX_PROGRAM (s.15; P: seed order)', () => {
  for (const v of PDA_VECTORS) {
    it(`${v.what}: ${v.pda.slice(0, 6)}..., bump ${v.bump}`, () => {
      assert.equal(metadataPda(address(v.mint)), v.pda);
      const ref = refFindPda([utf8('metadata'), bytesOf(METAPLEX_TEXT), bytesOf(v.mint)], METAPLEX_TEXT);
      assert.deepEqual({ address: ref.address, bump: ref.bump }, { address: v.pda, bump: v.bump }, 'the reference derivation agrees with the recorded PDA and bump');
    });
  }

  it('the seed order and the program matter: a swapped order or another program gives another address (the vectors can catch both)', () => {
    for (const v of PDA_VECTORS) {
      const swapped = refFindPda([utf8('metadata'), bytesOf(v.mint), bytesOf(METAPLEX_TEXT)], METAPLEX_TEXT).address;
      const noProgramSeed = refFindPda([utf8('metadata'), bytesOf(v.mint)], METAPLEX_TEXT).address;
      const otherProgram = refFindPda([utf8('metadata'), bytesOf(METAPLEX_TEXT), bytesOf(v.mint)], PROGRAMS['spl-token']).address;
      for (const wrong of [swapped, noProgramSeed, otherProgram]) {
        assert.notEqual(wrong, v.pda);
        assert.notEqual(metadataPda(address(v.mint)), wrong);
      }
    }
  });

  it('on 24 synthetic mints it equals the reference derivation', () => {
    for (let i = 0; i < 24; i += 1) {
      const mint = synthKey(100 + i, MX_SALT);
      assert.equal(metadataPda(mint), refFindPda([utf8('metadata'), bytesOf(METAPLEX_TEXT), bytesOf(mint)], METAPLEX_TEXT).address, `mint ${i}`);
    }
  });

  it('R9: a mint that is no canonical address gives a TypeError that does not repeat it, or a value that is no address', () => {
    const sig = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => 255 - i));
    const short = base58Of(Uint8Array.from({ length: 31 }, (_v, i) => 200 - i));
    const nonCanonical = `1${MINT}`;
    for (const bad of [sig, short, nonCanonical, '', 'metadata', null, undefined, 42, bytesOf(MINT), { toString: (): string => MINT }]) {
      let out: unknown;
      let error: unknown = null;
      try {
        out = metadataPda(bad as Address);
      } catch (e) {
        error = e;
      }
      if (error !== null) {
        assert.ok(error instanceof TypeError, `a TypeError for ${typeof bad}`);
        if (typeof bad === 'string' && bad.length >= 32) {
          assert.ok(!error.message.includes(bad), 'the message does not repeat the value');
        }
      } else {
        assert.ok(typeof out !== 'string' || base58Exact(out, 32) === null, `no address for a bad mint (${typeof bad}): ${show(out)}`);
      }
    }
  });
});

// ---------------------------------------------------------------- the live shapes

describe("the live shapes of VERIFIED_FACTS s.15 and s.17, built from the layout with synthetic keys", () => {
  it("Fartcoin's shape: 607 B, strings 32/10/200 NUL-padded, creators None, is_mutable 0 at 323: a pass", () => {
    const b = buildMetaplex(spec());
    assert.equal(b.data.length, 607);
    assert.equal(b.at.isMutable, 323);
    assert.deepEqual(decodeMx(mxAccount(b.data)), okParse(false, 0, 323));
  });

  it("the pump docs' example coin's shape: 607 B, one creator (unverified, share 100), is_mutable 0 at 361", () => {
    const b = buildMetaplex(spec({ creators: one }));
    assert.equal(b.data.length, 607);
    assert.equal(b.at.isMutable, 361);
    assert.deepEqual(decodeMx(mxAccount(b.data)), okParse(false, 1, 361));
  });

  it("LIBRA's shape (s.15): one creator, is_mutable 1 at 361: decoded, isMutable true", () => {
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ creators: one, isMutable: 1 })).data)), okParse(true, 1, 361));
  });

  it('the 679 B vector of s.17 and s.18.14: creators None, zeros after the fields, the last byte 0: decodes (P: a fixed 607)', () => {
    const b = buildMetaplex(spec({ total: 679 }));
    assert.equal(b.data.length, 679);
    assert.ok(b.data.subarray(326).every((x) => x === 0), 'zeros after the edition nonce');
    assert.deepEqual(decodeMx(mxAccount(b.data)), okParse(false, 0, 323));
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ total: 679, creators: one })).data)), okParse(false, 1, 361), 'with one creator too');
  });

  it('any length that holds is_mutable before the last byte decodes: 325, 400, 1,000 and 10,000 bytes', () => {
    for (const total of [325, 400, 1_000, 10_000]) {
      assert.deepEqual(agrees(spec({ total })), okParse(false, 0, 323), `${total}`);
    }
  });

  it('strings without NUL padding (3, 3 and 67 bytes): the formula with their own lengths, 154 (no fixed layout)', () => {
    const s = spec({ name: text(3, 1), symbol: text(3, 2), uri: text(67, 3) });
    assert.equal(isMutableOffset(3, 3, 67, null), 154);
    assert.deepEqual(agrees(s), okParse(false, 0, 154));
  });

  it('the update authority (1..33) and the seller fee are not judged: zeros, 0xff bytes, fees 0, 10,000 and 65,535', () => {
    assert.deepEqual(agrees(spec({ updateAuthority: new Uint8Array(32) })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ updateAuthority: new Uint8Array(32).fill(0xff) })), okParse(false, 0, 323));
    for (const sellerFee of [0, 10_000, 65_535]) {
      assert.deepEqual(agrees(spec({ sellerFee })), okParse(false, 0, 323), `fee ${sellerFee}`);
    }
  });
});

// ---------------------------------------------------------------- rule 2: the owner

describe('rule 2: the owner must be METAPLEX_PROGRAM (P: the owner not checked)', () => {
  it('the system, token, pump programs and a synthetic key are owner, at null (R5)', () => {
    const data = buildMetaplex(spec()).data;
    for (const owner of [PROGRAMS.system, PROGRAMS['spl-token'], PROGRAMS['token-2022'], PROGRAMS.pump, synthKey(9, MX_SALT)]) {
      assert.deepEqual(decodeMx(mxAccount(data, { owner })), OWNER);
    }
  });

  it('R3: the id as a String object, in another case, or as bytes is owner', () => {
    const data = buildMetaplex(spec()).data;
    for (const owner of [new String(METAPLEX_TEXT), METAPLEX_TEXT.toUpperCase(), bytesOf(METAPLEX_TEXT), 42]) {
      assert.deepEqual(decodeMx(mxAccount(data, { owner })), OWNER, typeof owner);
    }
  });

  it('owner before layout and before the mint: a wrong owner with key 5, a bad length or another mint is owner', () => {
    const other = synthKey(10, MX_SALT);
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ key: 5 })).data, { owner: other })), OWNER);
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec()).data, { owner: other, space: 1 })), OWNER);
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ isMutable: 2 })).data, { owner: other })), OWNER);
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec()).data, { owner: other }), OTHER_MINT), OWNER);
  });
});

// ---------------------------------------------------------------- rule 3: the layout, each rule at its edge

describe('rule 3: the copy and the key byte', () => {
  it('R2/R5: the copy\'s length not `space` is layout at null: space - 1, + 1, the length of a bigger account, a string, a bigint (P: `space` ignored)', () => {
    const data = buildMetaplex(spec()).data;
    for (const space of [606, 608, 10_485_760, 0, '607', 607n, Number.NaN, null]) {
      assert.deepEqual(decodeMx(mxAccount(data, { space })), layoutAt(null), show(space));
    }
    assert.deepEqual(decodeMx(mxAccount(data, { space: 607 })), okParse(false, 0, 323));
  });

  it('the key byte 3, 5, 0, 1 and 255 is layout at 0; 4 decodes (P: key 3 or 5 accepted)', () => {
    for (const key of [0, 1, 3, 5, 6, 255]) {
      assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ key })).data)), layoutAt(0), `key ${key}`);
    }
    assert.equal(decodeMx(mxAccount(buildMetaplex(spec({ key: 4 })).data)).ok, true);
  });

  it('R8: an empty account and a head shorter than 65 bytes are layout (their `at` left open)', () => {
    const empty = decodeMx(mxAccount(new Uint8Array(0)));
    assert.ok(empty.ok === false && empty.why === 'layout' && (empty.at === null || empty.at === 0), show(empty));
    const full = buildMetaplex(spec()).data;
    for (const n of [1, 32, 33, 64, 65]) {
      const r = decodeMx(mxAccount(full.slice(0, n)));
      assert.ok(r.ok === false && r.why === 'layout', `${n} bytes: ${show(r)}`);
    }
  });
});

describe('rule 3: name, symbol and uri (u32 LE length, at most 32, 10, 200 bytes, within the data, valid UTF-8)', () => {
  it('the name at 32 bytes decodes and at 33 is layout at 65 (P: 33 accepted)', () => {
    assert.deepEqual(agrees(spec({ name: text(32, 1) })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ name: text(33, 1) })), layoutAt(65));
  });

  it('the symbol at 10 bytes decodes and at 11 is layout at its u32 (65 + 4 + 32 = 101) (P: 11 accepted)', () => {
    assert.deepEqual(agrees(spec({ symbol: text(10, 2) })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ symbol: text(11, 2) })), layoutAt(101));
  });

  it('the uri at 200 bytes decodes and at 201 is layout at its u32 (101 + 4 + 10 = 115) (P: 201 accepted)', () => {
    assert.deepEqual(agrees(spec({ uri: text(200, 3) })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ uri: text(201, 3) })), layoutAt(115));
  });

  it('R12: empty strings decode (isMutableAt 65 + 12 + 0 + 0 + 0 + 2 + 1 + 1 = 81)', () => {
    assert.equal(isMutableOffset(0, 0, 0, null), 81);
    assert.deepEqual(agrees(spec({ name: new Uint8Array(0), symbol: new Uint8Array(0), uri: new Uint8Array(0) })), okParse(false, 0, 81));
  });

  it('R6: a length past the end of the data is layout at the field\'s u32 (P: a length past the end read as zeros)', () => {
    const b = buildMetaplex(spec());
    // the uri says 200 bytes but the account ends 100 bytes into it
    const cutUri = b.data.slice(0, b.at.uri + 4 + 100);
    assert.deepEqual(decodeMx(mxAccount(cutUri)), layoutAt(115));
    // the symbol says 10 but the account ends 5 bytes into it
    assert.deepEqual(decodeMx(mxAccount(b.data.slice(0, b.at.symbol + 4 + 5))), layoutAt(101));
    // the name's u32 itself cut short
    assert.deepEqual(decodeMx(mxAccount(b.data.slice(0, 67))), layoutAt(65));
    // a length within its cap that runs past a short account: name 20 of a 32-byte field, the data cut 10 bytes in
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ name: text(20, 1) })).data.slice(0, 65 + 4 + 10))), layoutAt(65));
  });

  it('R6: a huge u32 length (2^32 - 1, 2^31) is layout at its field, never a read past the data', () => {
    for (const n of [0xffff_ffff, 0x8000_0000, 0x0100_0000]) {
      assert.deepEqual(agrees(spec({ lengths: { name: n } })), layoutAt(65), `name ${n}`);
      assert.deepEqual(agrees(spec({ lengths: { symbol: n } })), layoutAt(101), `symbol ${n}`);
      assert.deepEqual(agrees(spec({ lengths: { uri: n } })), layoutAt(115), `uri ${n}`);
    }
  });

  it('R6: invalid UTF-8 in the name, the symbol or the uri is layout at that field (P: the text not checked)', () => {
    const bad: readonly (readonly [string, Uint8Array])[] = [
      ['0xff', Uint8Array.of(0xff)],
      ['a lone continuation byte', Uint8Array.of(0x80)],
      ['an overlong NUL (c0 80)', Uint8Array.of(0xc0, 0x80)],
      ['an overlong slash (e0 80 af)', Uint8Array.of(0xe0, 0x80, 0xaf)],
      ['a surrogate (ed a0 80)', Uint8Array.of(0xed, 0xa0, 0x80)],
      ['above U+10FFFF (f4 90 80 80)', Uint8Array.of(0xf4, 0x90, 0x80, 0x80)],
      ['a sequence cut short (e2 82)', Uint8Array.of(0xe2, 0x82)],
    ];
    for (const [what, seq] of bad) {
      assert.deepEqual(agrees(spec({ name: cat(text(4, 1), seq, new Uint8Array(32 - 4 - seq.length)) })), layoutAt(65), `name: ${what}`);
      assert.deepEqual(agrees(spec({ symbol: cat(seq, new Uint8Array(10 - seq.length)) })), layoutAt(101), `symbol: ${what}`);
      assert.deepEqual(agrees(spec({ uri: cat(text(150, 3), seq, new Uint8Array(50 - seq.length)) })), layoutAt(115), `uri: ${what}`);
    }
  });

  it('valid multi-byte UTF-8 and NUL padding decode (R12): e-acute, the euro sign, an emoji', () => {
    const name = cat(Uint8Array.of(0xc3, 0xa9), Uint8Array.of(0xe2, 0x82, 0xac), Uint8Array.of(0xf0, 0x9f, 0x98, 0x80), new Uint8Array(23));
    assert.equal(name.length, 32);
    assert.deepEqual(agrees(spec({ name })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ symbol: new Uint8Array(10) })), okParse(false, 0, 323), 'all NUL');
  });
});

describe('rule 3: creators (tag 0, or tag 1 with a count of at most 5, 34 bytes each, the verified byte 0 or 1)', () => {
  it('tag 0: creators 0 at 323; tag 1 with 1 to 5 creators: the formula (361, 395, 429, 463, 497)', () => {
    assert.deepEqual(agrees(spec({ creators: null })), okParse(false, 0, 323));
    for (let n = 1; n <= 5; n += 1) {
      const at = isMutableOffset(32, 10, 200, n);
      assert.equal(at, 327 + 34 * n);
      assert.deepEqual(agrees(spec({ creators: creatorsOf(n) })), okParse(false, n, at), `${n} creators`);
    }
  });

  it('R11: tag 1 with a count of 0: creators 0, isMutableAt 327', () => {
    assert.deepEqual(agrees(spec({ creators: [] })), okParse(false, 0, 327));
  });

  it('tag 2 and 255 are layout at the tag (65 + 12 + 242 + 2 = 321) (P: tag 2 accepted)', () => {
    for (const creatorsTag of [2, 255]) {
      assert.deepEqual(agrees(spec({ creatorsTag })), layoutAt(321), `tag ${creatorsTag} alone`);
      assert.deepEqual(agrees(spec({ creatorsTag, creators: one })), layoutAt(321), `tag ${creatorsTag} with a creator after it`);
    }
  });

  it('a count of 6 is layout at the count (322), with six creators written or only five (P: 6 accepted)', () => {
    assert.deepEqual(agrees(spec({ creators: creatorsOf(6) })), layoutAt(322));
    assert.deepEqual(agrees(spec({ creators: creatorsOf(5), creatorsCount: 6 })), layoutAt(322));
    assert.deepEqual(agrees(spec({ creators: creatorsOf(5), creatorsCount: 0xffff_ffff })), layoutAt(322));
  });

  it('the verified byte 0 and 1 decode; 2 and 255 are layout at that byte (P: verified 2 accepted)', () => {
    assert.deepEqual(agrees(spec({ creators: [{ verified: 1, share: 100 }] })), okParse(false, 1, 361));
    for (const verified of [2, 255]) {
      assert.deepEqual(agrees(spec({ creators: [{ verified, share: 100 }] })), layoutAt(326 + 32), `verified ${verified}`);
      const five = creatorsOf(5).map((c, i) => (i === 3 ? { ...c, verified } : c));
      assert.deepEqual(agrees(spec({ creators: five })), layoutAt(326 + 34 * 3 + 32), `the fourth of five, verified ${verified}`);
    }
  });

  it('the share byte and the creator addresses are not judged (share 255, a zero address)', () => {
    assert.deepEqual(agrees(spec({ creators: [{ verified: 0, share: 255, address: new Uint8Array(32) }] })), okParse(false, 1, 361));
  });

  it('R8: a creator cut short is layout (its `at` left open)', () => {
    const b = buildMetaplex(spec({ creators: creatorsOf(2) }));
    const r = decodeMx(mxAccount(b.data.slice(0, (b.at.creator[1] ?? 0) + 20)));
    assert.ok(r.ok === false && r.why === 'layout', show(r));
  });

  it('added by the main session: creators are read in order, so a bad verified byte before a creator cut short is reported first', () => {
    // a random property found the first version reporting the count (it checked the whole list's length first)
    const b = buildMetaplex(spec({ creators: creatorsOf(3).map((c, i) => (i === 0 ? { ...c, verified: 2 } : c)) }));
    const first = b.at.creator[0] ?? 0;
    const cut = b.data.slice(0, (b.at.creator[2] ?? 0) + 20);
    assert.deepEqual(decodeMx(mxAccount(cut)), layoutAt(first + 32), 'the first creator\'s verified byte');
    // R8, settled by the main session: a creator cut short is layout at its own start (never read past the end)
    const good = buildMetaplex(spec({ creators: creatorsOf(3) }));
    const third = good.at.creator[2] ?? 0;
    assert.deepEqual(decodeMx(mxAccount(good.data.slice(0, third + 20))), layoutAt(third), 'the third creator cut short');
  });
});

describe('rule 3: primary_sale_happened and is_mutable (each 0 or 1; is_mutable never the last byte)', () => {
  it('primary_sale_happened 0 and 1 decode; 2 and 255 are layout at it (322 with no creators) (P: flags 2 accepted)', () => {
    assert.deepEqual(agrees(spec({ primarySale: 1 })), okParse(false, 0, 323));
    for (const primarySale of [2, 255]) {
      assert.deepEqual(agrees(spec({ primarySale })), layoutAt(322), `primary sale ${primarySale}`);
      assert.deepEqual(agrees(spec({ primarySale, creators: one })), layoutAt(360), `with a creator, ${primarySale}`);
    }
  });

  it('is_mutable 0 is false, 1 is true; 2 and 255 are layout at isMutableAt (P: flags 2 accepted, any non-zero read as mutable)', () => {
    assert.deepEqual(agrees(spec({ isMutable: 0 })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ isMutable: 1 })), okParse(true, 0, 323));
    for (const isMutable of [2, 255]) {
      assert.deepEqual(agrees(spec({ isMutable })), layoutAt(323), `${isMutable}`);
      assert.deepEqual(agrees(spec({ isMutable, creators: one })), layoutAt(361), `${isMutable}, one creator`);
    }
  });

  it('is_mutable as the account\'s last byte is layout at isMutableAt; one byte more decodes (P: the last byte accepted)', () => {
    for (const [creators, at] of [
      [null, 323],
      [one, 361],
    ] as const) {
      assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ creators, total: at + 1 })).data)), layoutAt(at), `${at + 1} bytes`);
      assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ creators, total: at + 1, isMutable: 1 })).data)), layoutAt(at), `${at + 1} bytes, mutable`);
      assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ creators, total: at + 2 })).data)), okParse(false, creators === null ? 0 : 1, at), `${at + 2} bytes`);
    }
  });

  it('R7: is_mutable or primary_sale_happened absent (the data ends before them) is layout at that field', () => {
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ total: 323 })).data)), layoutAt(323));
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ total: 322 })).data)), layoutAt(322));
    const b = buildMetaplex(spec());
    assert.deepEqual(decodeMx(mxAccount(b.data.slice(0, b.at.sellerFee + 1))), layoutAt(b.at.sellerFee), 'the seller fee cut short');
    assert.deepEqual(decodeMx(mxAccount(b.data.slice(0, b.at.creatorsTag))), layoutAt(b.at.creatorsTag), 'the creators tag absent');
    const c = buildMetaplex(spec({ creators: one }));
    assert.deepEqual(decodeMx(mxAccount(c.data.slice(0, c.at.count + 2))), layoutAt(c.at.count), 'the count cut short');
  });
});

describe('the is_mutable offset: 65 + 12 + name + symbol + uri + 2 + (1, or 5 + 34 x creators) + 1 (P: off by one)', () => {
  it('323 and 361, with the bytes on each side set so that a read one byte off answers differently', () => {
    // is_mutable 0 between primary_sale 1 and an edition-nonce tag 1: a read at 322 or 324 would say mutable
    assert.deepEqual(agrees(spec({ primarySale: 1, isMutable: 0, after: Uint8Array.of(1, 1) })), okParse(false, 0, 323));
    assert.deepEqual(agrees(spec({ creators: one, primarySale: 1, isMutable: 0, after: Uint8Array.of(1, 1) })), okParse(false, 1, 361));
    // is_mutable 1 between primary_sale 0 and a byte 0: a read one off would say immutable
    assert.deepEqual(agrees(spec({ primarySale: 0, isMutable: 1, after: Uint8Array.of(0, 0) })), okParse(true, 0, 323));
    assert.deepEqual(agrees(spec({ creators: one, primarySale: 0, isMutable: 1, after: Uint8Array.of(0, 0) })), okParse(true, 1, 361));
  });

  it('the formula over a grid of string lengths and creator counts agrees with the builder and the reference', () => {
    for (const n of [0, 1, 31, 32]) {
      for (const s of [0, 9, 10]) {
        for (const u of [0, 1, 199, 200]) {
          for (const c of [null, 0, 1, 5]) {
            const creators = c === null ? null : creatorsOf(c);
            const b = buildMetaplex(spec({ name: text(n, 1), symbol: text(s, 2), uri: text(u, 3), creators }));
            assert.equal(b.at.isMutable, isMutableOffset(n, s, u, c));
            assert.deepEqual(agrees(spec({ name: text(n, 1), symbol: text(s, 2), uri: text(u, 3), creators })), okParse(false, c ?? 0, isMutableOffset(n, s, u, c)), `${n}/${s}/${u}/${c}`);
          }
        }
      }
    }
  });
});

// ---------------------------------------------------------------- rule 4: the mint

describe("rule 4: `mint-differs` at 33, only after a valid layout (P: the mint compared before the layout)", () => {
  it('another mint with a valid layout is mint-differs at 33 (R5)', () => {
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec()).data), OTHER_MINT), MINT_DIFFERS);
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec({ creators: one, isMutable: 1 })).data), OTHER_MINT), MINT_DIFFERS);
  });

  it('all 32 bytes of 33..65 are compared: the last byte (64) or the first (33) changed is mint-differs (P: a prefix)', () => {
    for (const at of [33, 48, 64]) {
      const b = buildMetaplex(spec());
      const d = b.data.slice();
      d[at] = (d[at] ?? 0) ^ 0x01;
      assert.deepEqual(decodeMx(mxAccount(d)), MINT_DIFFERS, `byte ${at}`);
    }
  });

  it('the update authority (1..33) is not the mint: the mint written there and another at 33..65 is mint-differs', () => {
    const d = buildMetaplex(spec({ updateAuthority: MINT_BYTES, mint: bytesOf(OTHER_MINT) })).data;
    assert.deepEqual(decodeMx(mxAccount(d), MINT), MINT_DIFFERS);
  });

  it('another mint with an invalid layout is that layout failure, never mint-differs', () => {
    const cases: readonly (readonly [string, Partial<MetaSpec>, MetaplexParse])[] = [
      ['key 5', { key: 5 }, layoutAt(0)],
      ['a name of 33 bytes', { name: text(33, 1) }, layoutAt(65)],
      ['creators tag 2', { creatorsTag: 2 }, layoutAt(321)],
      ['a count of 6', { creators: creatorsOf(6) }, layoutAt(322)],
      ['verified 2', { creators: [{ verified: 2 }] }, layoutAt(358)],
      ['primary sale 2', { primarySale: 2 }, layoutAt(322)],
      ['is_mutable 2', { isMutable: 2 }, layoutAt(323)],
      ['is_mutable the last byte', { total: 324 }, layoutAt(323)],
    ];
    for (const [what, s, want] of cases) {
      assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec(s)).data), OTHER_MINT), want, what);
    }
    assert.deepEqual(decodeMx(mxAccount(buildMetaplex(spec()).data, { space: 608 }), OTHER_MINT), layoutAt(null), 'space');
  });

  it('R10: a mint that is no canonical address is never ok and never throws', () => {
    const data = buildMetaplex(spec()).data;
    const sig = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => 255 - i));
    for (const mint of [null, 42, '', sig, `1${MINT}`, bytesOf(MINT), throwingProxy({})]) {
      const r = decodeMx(mxAccount(data), mint);
      assert.ok(r.ok === false && (r.why === 'layout' || r.why === 'mint-differs'), `${typeof mint}: ${show(r)}`);
    }
    // undefined itself (decodeMx's default parameter would put the right mint in its place)
    let u: MetaplexParse | undefined;
    assert.doesNotThrow(() => {
      u = decodeMetaplexMetadata(mxAccount(data), undefined as unknown as Address);
    });
    assert.ok(u !== undefined && Object.isFrozen(u) && u.ok === false && (u.why === 'layout' || u.why === 'mint-differs'), `undefined: ${show(u)}`);
  });
});

// ---------------------------------------------------------------- no address, no text

describe('no address and no text in any parse (D13; s.18.1 "no address, no text")', () => {
  it('a uri holding an address-like text and a name holding base58 letters: the parse has neither', () => {
    const addressText = utf8(synthKey(11, MX_SALT));
    assert.ok(addressText.length >= 43 && addressText.length <= 44);
    const uri = cat(addressText, new Uint8Array(200 - addressText.length));
    const name = cat(utf8(synthKey(12, MX_SALT).slice(0, 32)), new Uint8Array(0));
    const r = agrees(spec({ uri, name }));
    assert.deepEqual(r, okParse(false, 0, 323));
  });

  it('every refusal names only its why and an offset', () => {
    for (const r of [
      decodeMx(mxAccount(buildMetaplex(spec()).data, { owner: synthKey(13, MX_SALT) })),
      decodeMx(mxAccount(buildMetaplex(spec()).data), OTHER_MINT),
      decodeMx(mxAccount(buildMetaplex(spec({ key: 5 })).data)),
    ]) {
      assert.equal(r.ok, false);
    }
  });
});

// ---------------------------------------------------------------- hostile input

describe('hostile input: never a throw, `layout` at null by rule 1 (R1), each field read at most once (R4)', () => {
  it('not an account: null, undefined, a number, a string, an array, an empty object', () => {
    for (const a of [null, undefined, 42, 'account', [], {}]) {
      assert.deepEqual(decodeMx(a), layoutAt(null), show(a));
    }
  });

  it('a throwing getter on owner, space or data, or a throwing proxy, is layout at null', () => {
    const a = mxAccount(buildMetaplex(spec()).data);
    for (const name of ['owner', 'space', 'data']) {
      assert.deepEqual(decodeMx(throwingAt(a, name)), layoutAt(null), name);
    }
    assert.deepEqual(decodeMx(throwingProxy(a)), layoutAt(null), 'a proxy');
  });

  it('data that is not a Uint8Array is layout at null, before the owner is judged (rule 1 before rule 2)', () => {
    const good = buildMetaplex(spec()).data;
    for (const data of [Array.from(good), new Uint16Array(607), good.buffer.slice(0), new DataView(good.buffer.slice(0)), 'BAAA', null]) {
      assert.deepEqual(decodeMx({ ...mxAccount(good), data }), layoutAt(null), Object.prototype.toString.call(data));
      assert.deepEqual(decodeMx({ ...mxAccount(good, { owner: synthKey(14, MX_SALT) }), data }), layoutAt(null), `${Object.prototype.toString.call(data)}, wrong owner`);
    }
  });

  it('a proxy of a good Uint8Array, a detached view and an out-of-bounds view are layout at null', () => {
    const good = buildMetaplex(spec()).data;
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: new Proxy(good.slice(), {}) }), layoutAt(null), 'a proxy');
    const detached = good.slice();
    detached.buffer.transfer();
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: detached }), layoutAt(null), 'detached');
    const rb = new ArrayBuffer(607, { maxByteLength: 1_024 });
    const fixed = new Uint8Array(rb, 0, 607);
    fixed.set(good);
    rb.resize(400);
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: fixed }), layoutAt(null), 'out of bounds');
  });

  it('a length-tracking view of a resized buffer is judged on what it holds when copied (shrunk: not `space`)', () => {
    const good = buildMetaplex(spec()).data;
    const rb = new ArrayBuffer(607, { maxByteLength: 1_024 });
    const tracking = new Uint8Array(rb);
    tracking.set(good);
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: tracking }), okParse(false, 0, 323));
    rb.resize(500);
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: tracking }), layoutAt(null), 'shrunk below space');
    rb.resize(700);
    assert.deepEqual(decodeMx({ ...mxAccount(good), data: tracking }), layoutAt(null), 'grown above space');
  });

  it('R4: owner, space and data each read at most once, and getters that change their answer change nothing', () => {
    const reads = { owner: 0, space: 0, data: 0 };
    const good = buildMetaplex(spec()).data;
    const mutable = buildMetaplex(spec({ isMutable: 1 })).data;
    const a = {
      lamports: 1n,
      executable: false,
      rentEpoch: 0n,
      get owner(): string {
        reads.owner += 1;
        return reads.owner === 1 ? METAPLEX_TEXT : PROGRAMS.system;
      },
      get space(): number {
        reads.space += 1;
        return reads.space === 1 ? 607 : 1;
      },
      get data(): Uint8Array {
        reads.data += 1;
        return reads.data === 1 ? good : mutable;
      },
    };
    assert.deepEqual(decodeMx(a), okParse(false, 0, 323));
    assert.ok(reads.owner <= 1 && reads.space <= 1 && reads.data <= 1, show(reads));
  });

  it('the bytes are copied once: the caller changing them afterwards changes no result', () => {
    const d = buildMetaplex(spec()).data;
    const r = decodeMx(mxAccount(d));
    d[323] = 1;
    assert.deepEqual(r, okParse(false, 0, 323));
  });

  it('a mint passed as a throwing proxy or an object with a throwing toString never throws', () => {
    const data = buildMetaplex(spec()).data;
    const hostile = {
      toString(): string {
        throw new Error('a hostile toString');
      },
    };
    for (const mint of [throwingProxy({}), hostile]) {
      assert.equal(decodeMx(mxAccount(data), mint).ok, false);
    }
  });

  it('a 5 MB account of random-looking bytes with key 4 and huge lengths is refused quickly, never a throw', () => {
    const big = new Uint8Array(5 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 1) {
      big[i] = (i * 131 + 7) & 0xff;
    }
    big[0] = 4;
    big.set(le32(0xffff_fff0), 65);
    assert.deepEqual(decodeMx(mxAccount(big)), layoutAt(65));
  });
});
