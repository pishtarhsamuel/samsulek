// Property tests of safety/mint.ts and policy.ts's mint checks, step 3d-3 (PHASE3_DESIGN s.17.1, s.17.2, s.17.3, s.17.7's
// 3d-3 row). Written from the contract before reading the code (D14). On random synthetic mints (SPL Token and
// Token-2022, random authorities and the bytes under a tag 0, random supplies, up to 32 TLV entries of every kind: a
// MetadataPointer and a TokenMetadata with random keys, random UTF-8 strings and pairs, fixed types at their s.11 size,
// unknown types of random length, in random order): (1) parseMint gives exactly the facts the bytes were built from (an
// independent reference); (2) it never throws on random bytes of 0 to 2,000 under either token program, under random
// owners, spaces and mint arguments, nor on a valid mint with random bytes overwritten, cut or added, and always returns
// a frozen result of the contract's shape (entries contiguous from 166 to the account's end, types unique, no type 0);
// (3) one changed byte in a COption tag, is_initialized, the padding, the AccountType or any TLV header (type and
// length) never turns a mint that passes every 3d check into a pass with other facts, and never turns a mint rejected
// for another reason (an extra extension, a mayhem supply, a metadata authority, a pointer or metadata elsewhere) into
// a pass; (4) the bytes under a tag 0 never change the facts; (5) mintChecks, inMintMetadataCheck, mayhemCheck and
// accountBytesFor equal an independent reference of s.17.3 on every parse, never throw on any input, and every
// CheckResult is frozen, of the table's shape and passes assertNoAddress. fast-check prints the seed and the shrunk case.
// The readings of the unit tests hold here, more loosely where a point is open: `at` of a loop refusal is null or
// inside the area, `bytes` of an internal result is 0 or the data's length.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import { parseMint, type ExtensionEntry, type MintFacts, type MintParse } from '../../../src/safety/mint.ts';
import { accountBytesFor, inMintMetadataCheck, mayhemCheck, mintChecks, type CheckResult } from '../../../src/safety/policy.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { throwingAt, throwingProxy } from '../../unit/safety/holder-fixtures.ts';
import {
  AUTHORITY,
  MINT,
  OTHER_MINT,
  S11_PUMP_SUPPLY,
  S11_SIZES,
  SPL_ID,
  T22_ID,
  U64_MAX,
  concat,
  keyBytes,
  le16,
  le32,
  le64,
  mintAccount,
  tlvEntry,
} from '../../unit/safety/mint-fixtures.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? `<${x.length} bytes>` : x));
  } catch {
    return typeof v;
  }
};

// ---------------------------------------------------------------- a model of a mint and its reference facts

type KeyKind = 'zero' | 'mint' | 'other' | 'one-bit' | 'authority';
const keyKindArb: fc.Arbitrary<KeyKind> = fc.constantFrom<KeyKind>('zero', 'mint', 'other', 'one-bit', 'authority');
function keyOf(k: KeyKind): Uint8Array {
  switch (k) {
    case 'zero':
      return new Uint8Array(32);
    case 'mint':
      return keyBytes(MINT);
    case 'other':
      return keyBytes(OTHER_MINT);
    case 'authority':
      return keyBytes(AUTHORITY);
    case 'one-bit': {
      const b = new Uint8Array(32);
      b[31] = 1;
      return b;
    }
  }
}
const presenceOf = (k: KeyKind): 'none' | 'set' => (k === 'zero' ? 'none' : 'set');
/** The mint asked for: MINT ('mint') or OTHER_MINT ('other'); a key of that kind is `self`. */
type Asked = 'mint' | 'other';
const targetOf = (k: KeyKind, asked: Asked): 'none' | 'self' | 'other' => (k === 'zero' ? 'none' : k === asked ? 'self' : 'other');
const selfOf = (k: KeyKind, asked: Asked): 'self' | 'other' => (k === asked ? 'self' : 'other');

type Auth = { readonly tag: 0; readonly body: Uint8Array } | { readonly tag: 1; readonly key: KeyKind };
const authArb: fc.Arbitrary<Auth> = fc.oneof(
  { weight: 3, arbitrary: fc.uint8Array({ minLength: 32, maxLength: 32 }).map((body): Auth => ({ tag: 0, body })) },
  { weight: 1, arbitrary: fc.constant<Auth>({ tag: 0, body: new Uint8Array(32) }) },
  { weight: 1, arbitrary: keyKindArb.map((key): Auth => ({ tag: 1, key })) },
);

type EntryGen =
  | { readonly kind: 'pointer'; readonly authority: KeyKind; readonly address: KeyKind }
  | {
      readonly kind: 'metadata';
      readonly updateAuthority: KeyKind;
      readonly mint: KeyKind;
      readonly name: Uint8Array;
      readonly symbol: Uint8Array;
      readonly uri: Uint8Array;
      readonly pairs: readonly (readonly [Uint8Array, Uint8Array])[];
    }
  | { readonly kind: 'fixed'; readonly type: number; readonly value: Uint8Array }
  | { readonly kind: 'unknown'; readonly type: number; readonly value: Uint8Array };

const typeOfGen = (e: EntryGen): number => (e.kind === 'pointer' ? 18 : e.kind === 'metadata' ? 19 : e.type);

const utf8 = new TextEncoder();
const textArb = (max: number): fc.Arbitrary<Uint8Array> =>
  fc.oneof(fc.string({ unit: 'grapheme-ascii', maxLength: max }), fc.string({ unit: 'binary', maxLength: Math.ceil(max / 4) })).map((s) => utf8.encode(s));

const pointerArb: fc.Arbitrary<EntryGen> = fc.record({ kind: fc.constant('pointer' as const), authority: keyKindArb, address: keyKindArb });
const metadataArb: fc.Arbitrary<EntryGen> = fc.record({
  kind: fc.constant('metadata' as const),
  updateAuthority: keyKindArb,
  mint: keyKindArb,
  name: textArb(32),
  symbol: textArb(10),
  uri: textArb(120),
  pairs: fc.array(fc.tuple(textArb(12), textArb(24)), { maxLength: 4 }),
});
const FIXED: readonly number[] = Array.from({ length: 28 }, (_v, i) => i + 1).filter((t) => t !== 18 && t !== 19);
const sizeOf = (t: number): number => {
  const s = S11_SIZES[t];
  assert.ok(typeof s === 'number');
  return s;
};
const fixedArb: fc.Arbitrary<EntryGen> = fc
  .constantFrom(...FIXED)
  .chain((type) => fc.uint8Array({ minLength: sizeOf(type), maxLength: sizeOf(type) }).map((value): EntryGen => ({ kind: 'fixed', type, value })));
const unknownArb: fc.Arbitrary<EntryGen> = fc.record({
  kind: fc.constant('unknown' as const),
  type: fc.oneof(fc.integer({ min: 29, max: 300 }), fc.integer({ min: 29, max: 0xffff })),
  value: fc.uint8Array({ maxLength: 40 }),
});

/** The pump create_v2 pair, or any of the four kinds. */
const entriesArb: fc.Arbitrary<readonly EntryGen[]> = fc.uniqueArray(fc.oneof({ weight: 2, arbitrary: pointerArb }, { weight: 2, arbitrary: metadataArb }, { weight: 2, arbitrary: fixedArb }, { weight: 1, arbitrary: unknownArb }), {
  selector: typeOfGen,
  maxLength: 32,
});

interface MintGen {
  readonly program: TokenProgram;
  readonly supply: bigint;
  readonly decimals: number;
  readonly mintAuth: Auth;
  readonly freezeAuth: Auth;
  /** null: an 82-byte mint (no extension area). */
  readonly entries: readonly EntryGen[] | null;
}

const supplyArb: fc.Arbitrary<bigint> = fc.oneof(
  fc.constant(S11_PUMP_SUPPLY),
  fc.constant(S11_PUMP_SUPPLY + 1n),
  fc.bigInt({ min: 1n, max: S11_PUMP_SUPPLY }),
  fc.bigInt({ min: 1n, max: U64_MAX }),
);

const mintArb: fc.Arbitrary<MintGen> = fc.record({
  program: fc.constantFrom<TokenProgram>('spl', 'token-2022'),
  supply: supplyArb,
  decimals: fc.nat({ max: 255 }),
  mintAuth: authArb,
  freezeAuth: authArb,
  entries: fc.option(entriesArb, { freq: 6 }),
}).map((g) => (g.program === 'spl' ? { ...g, entries: null } : g));

function valueOf(e: EntryGen): Uint8Array {
  switch (e.kind) {
    case 'pointer':
      return concat(keyOf(e.authority), keyOf(e.address));
    case 'metadata': {
      const str = (b: Uint8Array): Uint8Array => concat(le32(b.length), b);
      return concat(keyOf(e.updateAuthority), keyOf(e.mint), str(e.name), str(e.symbol), str(e.uri), le32(e.pairs.length), ...e.pairs.flatMap(([k, v]) => [str(k), str(v)]));
    }
    default:
      return e.value;
  }
}

/** The bytes of a model mint, and the offset of each entry's header. */
function bytesOf(g: MintGen): { readonly data: Uint8Array; readonly ats: readonly number[] } {
  const auth = (a: Auth): Uint8Array => concat(le32(a.tag), a.tag === 0 ? a.body : keyOf(a.key));
  const head = concat(auth(g.mintAuth), le64(g.supply), Uint8Array.of(g.decimals, 1), auth(g.freezeAuth));
  assert.equal(head.length, 82);
  if (g.entries === null) {
    return { data: head, ats: [] };
  }
  const ats: number[] = [];
  let at = 166;
  const parts = g.entries.map((e) => {
    const part = tlvEntry(typeOfGen(e), valueOf(e));
    ats.push(at);
    at += part.length;
    return part;
  });
  return { data: concat(head, new Uint8Array(83), Uint8Array.of(1), ...parts), ats };
}

/** The reference: what parseMint must give for a model mint (s.17.2). */
function refParse(g: MintGen, data: Uint8Array, ats: readonly number[], asked: Asked = 'mint'): MintParse {
  const n = data.length;
  if (g.supply === 0n || (g.program === 'token-2022' && n === 355)) {
    return { ok: false, code: 'mint-malformed', why: 'base', at: null, bytes: n };
  }
  if (g.entries !== null && g.entries.length === 0) {
    return { ok: false, code: 'tlv-malformed', why: 'empty', at: null, bytes: n };
  }
  const extensions: ExtensionEntry[] = (g.entries ?? []).map((e, i) => {
    const at = ats[i] ?? -1;
    const length = valueOf(e).length;
    switch (e.kind) {
      case 'pointer':
        return { type: 18, at, length, value: { kind: 'metadata-pointer', authority: presenceOf(e.authority), target: targetOf(e.address, asked) } };
      case 'metadata':
        return {
          type: 19,
          at,
          length,
          value: { kind: 'token-metadata', updateAuthority: presenceOf(e.updateAuthority), mint: selfOf(e.mint, asked), nameBytes: e.name.length, symbolBytes: e.symbol.length, uriBytes: e.uri.length, extraPairs: e.pairs.length },
        };
      default:
        return { type: e.type, at, length, value: null };
    }
  });
  const presence = (a: Auth): 'none' | 'set' => (a.tag === 0 ? 'none' : 'set');
  return {
    ok: true,
    facts: { program: g.program, bytes: n, supply: g.supply as TokenUnits, decimals: g.decimals, mintAuthority: presence(g.mintAuth), freezeAuthority: presence(g.freezeAuth), extensions },
  };
}

// ---------------------------------------------------------------- the shape of every result

const MINT_WHYS = ['input', 'length', 'base', 'padding', 'empty', 'header', 'overrun', 'type-zero', 'duplicate', 'size', 'metadata-layout', 'too-many'];
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function run(account: unknown, ...rest: [] | [unknown]): MintParse {
  const mint = rest.length === 0 ? MINT : rest[0]; // an explicit undefined stays undefined
  let r: MintParse | undefined;
  assert.doesNotThrow(() => {
    r = parseMint(account as Account, mint as Address);
  });
  assert.ok(r !== undefined);
  return r;
}

/** A frozen result of s.17.1's shape for data of `n` bytes (null: the data was not a Uint8Array). */
function wellFormedParse(r: MintParse, n: number | null): void {
  assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), 'a frozen result');
  assert.doesNotThrow(() => assertNoAddress(r, [], 'mint-parse'));
  if (r.ok) {
    assert.ok(n !== null);
    const f = r.facts;
    assert.ok(Object.isFrozen(f) && Object.isFrozen(f.extensions));
    assert.deepEqual(Object.keys(f).sort(), ['bytes', 'decimals', 'extensions', 'freezeAuthority', 'mintAuthority', 'program', 'supply']);
    assert.ok(f.program === 'spl' || f.program === 'token-2022');
    assert.equal(f.bytes, n);
    assert.ok(typeof f.supply === 'bigint' && f.supply >= 1n && f.supply <= U64_MAX);
    assert.ok(Number.isInteger(f.decimals) && f.decimals >= 0 && f.decimals <= 255);
    assert.ok((f.mintAuthority === 'none' || f.mintAuthority === 'set') && (f.freezeAuthority === 'none' || f.freezeAuthority === 'set'));
    assert.ok(f.extensions.length <= 32);
    if (f.program === 'spl' || n === 82) {
      assert.equal(f.extensions.length, 0);
      assert.equal(n, 82);
      return;
    }
    assert.ok(n >= 170 && n !== 355, `a Token-2022 mint with extensions: ${n}`);
    let next = 166;
    const seen = new Set<number>();
    for (const e of f.extensions) {
      assert.ok(Object.isFrozen(e));
      assert.deepEqual(Object.keys(e).sort(), ['at', 'length', 'type', 'value']);
      assert.ok(Number.isInteger(e.type) && e.type >= 1 && e.type <= 0xffff && !seen.has(e.type), `type ${e.type}`);
      seen.add(e.type);
      assert.equal(e.at, next, 'entries are contiguous from 166');
      assert.ok(isCount(e.length) && e.length <= 0xffff);
      next = e.at + 4 + e.length;
      if (e.type === 18) {
        assert.ok(e.value !== null && e.value.kind === 'metadata-pointer' && Object.isFrozen(e.value));
        assert.equal(e.length, 64);
      } else if (e.type === 19) {
        assert.ok(e.value !== null && e.value.kind === 'token-metadata' && Object.isFrozen(e.value));
        const v = e.value;
        assert.ok(e.length >= 80 + v.nameBytes + v.symbolBytes + v.uriBytes + 8 * v.extraPairs, 'the formula bounds the length');
      } else {
        assert.equal(e.value, null);
        const size = S11_SIZES[e.type];
        if (typeof size === 'number') {
          assert.equal(e.length, size, `type ${e.type} at its size`);
        }
      }
    }
    assert.equal(next, n, 'the last entry ends at the account\'s end');
    return;
  }
  assert.deepEqual(Object.keys(r).sort(), ['at', 'bytes', 'code', 'ok', 'why']);
  assert.ok(['token-program-unknown', 'mint-malformed', 'tlv-malformed', 'internal'].includes(r.code), r.code);
  assert.ok(r.why === null || MINT_WHYS.includes(r.why));
  switch (r.code) {
    case 'internal':
      assert.equal(r.why, 'input');
      assert.equal(r.at, null);
      assert.ok(r.bytes === 0 || r.bytes === n, `internal bytes ${r.bytes}`);
      return;
    case 'token-program-unknown':
      assert.deepEqual([r.why, r.at, r.bytes], [null, null, n]);
      return;
    case 'mint-malformed':
      assert.ok(r.why === 'length' || r.why === 'base');
      assert.deepEqual([r.at, r.bytes], [null, n]);
      return;
    case 'tlv-malformed': {
      assert.equal(r.bytes, n);
      assert.ok(n !== null && n >= 166 && n !== 355);
      const at = r.at;
      if (r.why === 'empty') {
        assert.deepEqual([at, n], [null, 166]);
      } else if (r.why === 'padding') {
        assert.ok(at !== null && at >= 82 && at <= 164);
      } else if (r.why === 'header') {
        assert.ok(at !== null && at >= 166 && n - at >= 1 && n - at <= 3, `header at ${String(at)} of ${n}`);
      } else {
        assert.ok(['overrun', 'type-zero', 'duplicate', 'size', 'metadata-layout', 'too-many'].includes(r.why ?? ''), String(r.why));
        assert.ok(at === null || (at >= 166 && at < n), `at ${String(at)} of ${n}`);
      }
    }
  }
}

// ---------------------------------------------------------------- the reference of s.17.3's checks

type Numbers = Record<string, number | string>;
const cr = (name: CheckResult['name'], result: CheckResult['result'], code: CheckResult['code'], numbers: Numbers): CheckResult => ({ name, result, code, numbers });

function refChecks(p: MintParse): CheckResult[] {
  if (!p.ok) {
    switch (p.code) {
      case 'internal':
        return [cr('token-program', 'error', 'internal', { why: 'input' })];
      case 'token-program-unknown':
        return [cr('token-program', 'reject', 'token-program-unknown', { bytes: p.bytes })];
      case 'mint-malformed':
        return [cr('token-program', 'reject', 'mint-malformed', { bytes: p.bytes, why: p.why ?? '' })];
      case 'tlv-malformed':
        return [cr('token-program', 'pass', null, { program: 'token-2022', bytes: p.bytes }), cr('extensions', 'reject', 'tlv-malformed', p.at === null ? { why: p.why ?? '' } : { why: p.why ?? '', at: p.at })];
    }
  }
  const f = p.facts;
  const out = [cr('token-program', 'pass', null, { program: f.program, bytes: f.bytes })];
  const entries = f.extensions.length;
  const bad = f.extensions.find((e) => e.type !== 18 && e.type !== 19);
  if (bad !== undefined) {
    out.push(cr('extensions', 'reject', bad.type >= 29 ? 'extension-unknown' : 'extension-rejected', { entries, type: bad.type }));
    return out;
  }
  out.push(cr('extensions', 'pass', null, { entries }));
  const numbers = { mint: f.mintAuthority === 'set' ? 1 : 0, freeze: f.freezeAuthority === 'set' ? 1 : 0 };
  out.push(
    f.mintAuthority === 'set'
      ? cr('authorities', 'reject', 'mint-authority', numbers)
      : f.freezeAuthority === 'set'
        ? cr('authorities', 'reject', 'freeze-authority', numbers)
        : cr('authorities', 'pass', null, numbers),
  );
  return out;
}

function refMetadata(f: MintFacts): CheckResult | null {
  if (f.program === 'spl') {
    return null;
  }
  const unreadable = (why: string): CheckResult => cr('metadata', 'reject', 'metadata-unreadable', { why });
  const p = f.extensions.find((e) => e.type === 18)?.value;
  const m = f.extensions.find((e) => e.type === 19)?.value;
  if (p === undefined || p === null || p.kind !== 'metadata-pointer') {
    return unreadable('no-pointer');
  }
  if (m === undefined || m === null || m.kind !== 'token-metadata') {
    return unreadable('no-metadata');
  }
  if (p.target !== 'self') {
    return unreadable('pointer-elsewhere');
  }
  if (m.mint !== 'self') {
    return unreadable('mint-differs');
  }
  if (p.authority === 'set' || m.updateAuthority === 'set') {
    return cr('metadata', 'reject', 'metadata-mutable', { pointer: p.authority === 'set' ? 1 : 0, update: m.updateAuthority === 'set' ? 1 : 0 });
  }
  return cr('metadata', 'pass', null, { source: 'token-2022' });
}

const refMayhem = (f: MintFacts, flag: boolean): CheckResult =>
  cr('mayhem', flag || f.supply > S11_PUMP_SUPPLY ? 'reject' : 'pass', flag || f.supply > S11_PUMP_SUPPLY ? 'mayhem' : null, { flag: flag ? 1 : 0, supply: f.supply.toString() });

const refBytes = (f: MintFacts): 165 | 170 | null => (f.program === 'spl' ? 165 : f.extensions.every((e) => e.type === 18 || e.type === 19) ? 170 : null);

const TABLE_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'token-program pass': ['bytes', 'program'],
  'token-program token-program-unknown': ['bytes'],
  'token-program mint-malformed': ['bytes', 'why'],
  'token-program internal': ['why'],
  'extensions pass': ['entries'],
  'extensions extension-rejected': ['entries', 'type'],
  'extensions extension-unknown': ['entries', 'type'],
  'authorities pass': ['freeze', 'mint'],
  'authorities mint-authority': ['freeze', 'mint'],
  'authorities freeze-authority': ['freeze', 'mint'],
  'metadata pass': ['source'],
  'metadata metadata-unreadable': ['why'],
  'metadata metadata-mutable': ['pointer', 'update'],
  'mayhem pass': ['flag', 'supply'],
  'mayhem mayhem': ['flag', 'supply'],
});

/** A CheckResult of the table: frozen, its keys, numbers only, no address. */
function wellFormedCheck(c: CheckResult): void {
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.numbers), 'frozen');
  assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
  assert.equal(c.code === null, c.result === 'pass');
  for (const v of Object.values(c.numbers)) {
    assert.ok(typeof v === 'number' || typeof v === 'string', show(c));
  }
  assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'), show(c));
  const key = `${c.name} ${c.code ?? 'pass'}`;
  if (c.name === 'extensions' && c.code === 'tlv-malformed') {
    const keys = Object.keys(c.numbers).sort();
    assert.ok(show(keys) === show(['at', 'why']) || show(keys) === show(['why']), show(c));
    return;
  }
  if (c.code === 'internal' && c.name !== 'token-program') {
    return; // no table row: its numbers are not pinned
  }
  const want = TABLE_KEYS[key];
  assert.ok(want !== undefined, `a row of the table: ${key}`);
  assert.deepEqual(Object.keys(c.numbers).sort(), [...want], key);
}

function allChecks(p: MintParse, flag: boolean): void {
  let cs: readonly CheckResult[] | undefined;
  assert.doesNotThrow(() => {
    cs = mintChecks(p);
  });
  assert.ok(cs !== undefined && Object.isFrozen(cs));
  cs.forEach(wellFormedCheck);
  assert.deepEqual(cs, refChecks(p), show(p));
  if (!p.ok) {
    return;
  }
  const f = p.facts;
  let m: CheckResult | null | undefined;
  let y: CheckResult | undefined;
  let b: 165 | 170 | null | undefined;
  assert.doesNotThrow(() => {
    m = inMintMetadataCheck(f);
    y = mayhemCheck(f, flag);
    b = accountBytesFor(f);
  });
  assert.ok(m !== undefined && y !== undefined && b !== undefined);
  if (m !== null) {
    wellFormedCheck(m);
  }
  wellFormedCheck(y);
  assert.deepEqual(m, refMetadata(f));
  assert.deepEqual(y, refMayhem(f, flag));
  assert.equal(b, refBytes(f));
}

/** Every 3d check passes (the vet's view of a mint after 3d): the parse, the three mint checks, the metadata and mayhem. */
function passesAll(p: MintParse): boolean {
  if (!p.ok) {
    return false;
  }
  const cs = mintChecks(p);
  const m = inMintMetadataCheck(p.facts);
  return cs.length === 3 && cs.every((c) => c.result === 'pass') && (m === null || m.result === 'pass') && mayhemCheck(p.facts, false).result === 'pass';
}

const account = (g: MintGen, data: Uint8Array): Account => mintAccount(data, g.program);

// ---------------------------------------------------------------- (1) the reference

describe('parseMint gives exactly the facts the bytes were built from (random model mints)', () => {
  it('every model mint: the reference result, well formed, and the checks equal their reference', () => {
    fc.assert(
      fc.property(mintArb, fc.boolean(), (g, flag) => {
        const { data, ats } = bytesOf(g);
        const r = run(account(g, data));
        wellFormedParse(r, data.length);
        assert.deepEqual(r, refParse(g, data, ats));
        allChecks(r, flag);
      }),
    );
  });

  it('the same bytes under another mint argument: self is judged against the mint asked for (P: self and other inverted)', () => {
    fc.assert(
      fc.property(mintArb, fc.boolean(), (g, flag) => {
        const { data, ats } = bytesOf(g);
        const theirs = run(account(g, data), OTHER_MINT);
        wellFormedParse(theirs, data.length);
        assert.deepEqual(theirs, refParse(g, data, ats, 'other'));
        allChecks(theirs, flag);
      }),
    );
  });
});

// ---------------------------------------------------------------- (2) never a throw

const OWNERS: readonly Address[] = [SPL_ID, T22_ID, PROGRAMS.system, PROGRAMS.pump, MINT, AUTHORITY];

describe('parseMint never throws and always returns a frozen result of the contract\'s shape', () => {
  it('random bytes of 0 to 2,000 under either token program (space = the length)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 2_000 }), fc.constantFrom(SPL_ID, T22_ID), (data, owner) => {
        const r = run(mintAccount(data, owner));
        wellFormedParse(r, data.length);
        allChecks(r, false);
      }),
    );
  });

  it('random bytes with a plausible base (tags 0 or 1, is_initialized 1, a supply, byte 165 = 1) and a random tail', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 82, maxLength: 2_000 }), fc.boolean(), fc.boolean(), fc.boolean(), (raw, t1, t2, zeroPad) => {
        const d = raw.slice();
        d.set(le32(t1 ? 1 : 0), 0);
        d.set(le32(t2 ? 1 : 0), 46);
        d[45] = 1;
        d[36] = (d[36] ?? 0) | 1;
        if (d.length > 165) {
          d[165] = 1;
          if (zeroPad) {
            d.fill(0, 82, 165);
          }
        }
        const r = run(mintAccount(d, T22_ID));
        wellFormedParse(r, d.length);
        allChecks(r, false);
      }),
    );
  });

  it('a model mint with random bytes overwritten, cut or added', () => {
    fc.assert(
      fc.property(
        mintArb,
        fc.array(fc.tuple(fc.nat(), fc.nat({ max: 255 })), { maxLength: 6 }),
        fc.oneof(fc.constant(0), fc.integer({ min: -8, max: 8 })),
        (g, writes, resize) => {
          const { data } = bytesOf(g);
          let d: Uint8Array = data.slice();
          for (const [i, b] of writes) {
            if (d.length > 0) {
              d[i % d.length] = b;
            }
          }
          if (resize < 0) {
            d = d.slice(0, Math.max(0, d.length + resize));
          } else if (resize > 0) {
            d = concat(d, new Uint8Array(resize).fill(resize));
          }
          const r = run(account(g, d));
          wellFormedParse(r, d.length);
          allChecks(r, false);
        },
      ),
    );
  });

  it('random owners, spaces and mint arguments', () => {
    const ownerArb: fc.Arbitrary<unknown> = fc.oneof(fc.constantFrom<unknown>(...OWNERS), fc.string(), fc.anything());
    const mintArgArb: fc.Arbitrary<unknown> = fc.oneof({ weight: 4, arbitrary: fc.constant<unknown>(MINT) }, { weight: 1, arbitrary: fc.oneof(fc.string(), fc.anything(), fc.constant<unknown>(base58Of(new Uint8Array(33)))) });
    fc.assert(
      fc.property(mintArb, ownerArb, fc.oneof(fc.constant<unknown>(null), fc.integer(), fc.anything()), mintArgArb, (g, owner, space, mint) => {
        const { data } = bytesOf(g);
        const acct = { ...account(g, data), owner, ...(space === null ? {} : { space }) };
        const r = run(acct, mint);
        wellFormedParse(r, data.length);
        allChecks(r, false);
        if (r.ok) {
          assert.ok(owner === SPL_ID || owner === T22_ID, 'only a token program owner parses');
          assert.equal(acct.space, data.length, 'only a matching space parses');
          assert.equal(mint, MINT);
        }
      }),
    );
  });

  it('hostile accounts: a throwing getter or proxy at any field, data of another kind', () => {
    const fieldArb = fc.constantFrom('owner', 'space', 'data', 'lamports', 'executable', 'rentEpoch');
    fc.assert(
      fc.property(mintArb, fieldArb, fc.constantFrom('getter', 'proxy', 'replace'), fc.anything(), (g, field, how, value) => {
        const { data } = bytesOf(g);
        const base = account(g, data);
        const acct = how === 'getter' ? throwingAt(base, field) : how === 'proxy' ? throwingProxy(base) : { ...base, [field]: value };
        const r = run(acct);
        wellFormedParse(r, data.length);
        allChecks(r, false);
      }),
    );
  });
});

// ---------------------------------------------------------------- (3) one changed structural byte

/** A model mint that passes every 3d check: SPL with tags 0, or Token-2022 with exactly 18 and 19, both clean. */
const passingArb: fc.Arbitrary<MintGen> = fc
  .record({
    program: fc.constantFrom<TokenProgram>('spl', 'token-2022'),
    supply: fc.bigInt({ min: 1n, max: S11_PUMP_SUPPLY }),
    decimals: fc.nat({ max: 255 }),
    mintBody: fc.uint8Array({ minLength: 32, maxLength: 32 }),
    freezeBody: fc.uint8Array({ minLength: 32, maxLength: 32 }),
    meta: metadataArb,
    swap: fc.boolean(),
  })
  .map(({ program, supply, decimals, mintBody, freezeBody, meta, swap }): MintGen => {
    const pointer: EntryGen = { kind: 'pointer', authority: 'zero', address: 'mint' };
    const m: EntryGen = { ...(meta as Extract<EntryGen, { kind: 'metadata' }>), updateAuthority: 'zero', mint: 'mint' };
    return {
      program,
      supply,
      decimals,
      mintAuth: { tag: 0, body: mintBody },
      freezeAuth: { tag: 0, body: freezeBody },
      entries: program === 'spl' ? null : swap ? [m, pointer] : [pointer, m],
    };
  });

/** The structural offsets: the COption tags, is_initialized, and with an extension area the padding, the AccountType and every TLV header. */
function structural(data: Uint8Array, ats: readonly number[]): number[] {
  const out = [0, 1, 2, 3, 45, 46, 47, 48, 49];
  if (data.length > 82) {
    for (let i = 82; i <= 165; i += 1) {
      out.push(i);
    }
  }
  for (const at of ats) {
    out.push(at, at + 1, at + 2, at + 3);
  }
  return out;
}

const changed = (data: Uint8Array, at: number, b: number): Uint8Array => {
  const d = data.slice();
  const old = d[at] ?? 0;
  d[at] = b === old ? (b + 1) & 0xff : b;
  return d;
};

/** A mint rejected for a reason that is not a structural byte. */
type RejectWhy = 'extra' | 'supply' | 'pointer-authority' | 'update-authority' | 'pointer-elsewhere' | 'mint-differs';
function rejected(g: MintGen, why: RejectWhy, extra: EntryGen, place: number): MintGen {
  const entries = [...(g.entries ?? [])];
  const edit = <K extends EntryGen['kind']>(kind: K, f: (e: Extract<EntryGen, { kind: K }>) => EntryGen): void => {
    const i = entries.findIndex((e) => e.kind === kind);
    const e = entries[i];
    if (e !== undefined) {
      entries[i] = f(e as Extract<EntryGen, { kind: K }>);
    }
  };
  switch (why) {
    case 'extra':
      if (g.program === 'spl') {
        return { ...g, program: 'token-2022', entries: [extra] };
      }
      entries.splice(place % (entries.length + 1), 0, extra);
      return { ...g, entries };
    case 'supply':
      return { ...g, supply: S11_PUMP_SUPPLY + 1n + BigInt(place) };
    case 'pointer-authority':
      edit('pointer', (e) => ({ ...e, authority: 'authority' }));
      break;
    case 'update-authority':
      edit('metadata', (e) => ({ ...e, updateAuthority: 'one-bit' }));
      break;
    case 'pointer-elsewhere':
      edit('pointer', (e) => ({ ...e, address: place % 2 === 0 ? 'zero' : 'other' }));
      break;
    case 'mint-differs':
      edit('metadata', (e) => ({ ...e, mint: place % 2 === 0 ? 'zero' : 'other' }));
      break;
  }
  return g.program === 'spl' ? { ...g, supply: S11_PUMP_SUPPLY + 1n } : { ...g, entries };
}

describe('one changed byte in a tag, is_initialized, the padding, the AccountType or a TLV header (s.17.7)', () => {
  it('a mint that passes every 3d check never becomes a pass with other facts', () => {
    fc.assert(
      fc.property(passingArb, fc.nat(), fc.nat({ max: 255 }), (g, pick, b) => {
        const { data, ats } = bytesOf(g);
        const original = run(account(g, data));
        fc.pre(data.length !== 355);
        assert.ok(passesAll(original), `the model passes: ${show(original)}`);
        const offsets = structural(data, ats);
        const at = offsets[pick % offsets.length] ?? 0;
        const r = run(account(g, changed(data, at, b)));
        wellFormedParse(r, data.length);
        if (passesAll(r)) {
          assert.ok(r.ok && original.ok);
          assert.deepEqual(r.facts, original.facts, `byte ${at} changed, still a pass`);
        }
      }),
    );
  });

  it('every structural byte of one passing mint, every value: never a pass with other facts', () => {
    fc.assert(
      fc.property(passingArb, (g) => {
        const { data, ats } = bytesOf(g);
        fc.pre(data.length !== 355);
        const original = run(account(g, data));
        assert.ok(passesAll(original) && original.ok);
        for (const at of structural(data, ats)) {
          for (const b of [0, 1, 2, 0x12, 0x13, 0x1d, 0x40, 0x80, 0xff]) {
            const r = run(account(g, changed(data, at, b)));
            if (passesAll(r)) {
              assert.ok(r.ok);
              assert.deepEqual(r.facts, original.facts, `byte ${at} to ${b}`);
            }
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it('a mint rejected for another reason (an extra extension, a mayhem supply, a metadata authority, a pointer or metadata elsewhere) never becomes a pass', () => {
    const whyArb = fc.constantFrom<RejectWhy>('extra', 'supply', 'pointer-authority', 'update-authority', 'pointer-elsewhere', 'mint-differs');
    fc.assert(
      fc.property(passingArb, whyArb, fc.oneof(fixedArb, unknownArb), fc.nat(), fc.nat(), fc.nat({ max: 255 }), (g0, why, extra, place, pick, b) => {
        const g = rejected(g0, why, extra, place);
        const { data, ats } = bytesOf(g);
        const original = run(account(g, data));
        assert.ok(!passesAll(original), `the model is rejected: ${why}`);
        const offsets = structural(data, ats);
        const at = offsets[pick % offsets.length] ?? 0;
        const r = run(account(g, changed(data, at, b)));
        wellFormedParse(r, data.length);
        assert.ok(!passesAll(r), `byte ${at} changed turned a ${why} reject into a pass: ${show(r)}`);
      }),
    );
  });

  it('a type 0 written over any entry\'s type, or added after the last entry with any bytes after it, never passes (P27)', () => {
    fc.assert(
      fc.property(passingArb, fc.nat(), fc.uint8Array({ maxLength: 16 }), fc.nat({ max: 0xffff }), (g, pick, tail, len) => {
        fc.pre(g.program === 'token-2022');
        const { data, ats } = bytesOf(g);
        const at = ats[pick % ats.length] ?? 166;
        const over = data.slice();
        over.set(le16(0), at);
        assert.ok(!passesAll(run(account(g, over))), 'a type 0 over an entry');
        const added = concat(data, le16(0), le16(len % (tail.length + 1)), tail);
        assert.ok(!passesAll(run(account(g, added))), 'a type 0 after the last entry');
      }),
    );
  });
});

// ---------------------------------------------------------------- (4) the bytes under a tag 0

describe('the 32 bytes after a tag 0 are never read (rule 5, P28)', () => {
  it('any body under either tag 0 gives the same facts', () => {
    fc.assert(
      fc.property(mintArb, fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.boolean(), (g, body, which) => {
        const before = bytesOf(g);
        const auth = which ? g.mintAuth : g.freezeAuth;
        fc.pre(auth.tag === 0);
        const d = before.data.slice();
        d.set(body, which ? 4 : 50);
        const a = run(account(g, before.data));
        const b = run(account(g, d));
        assert.deepEqual(b, a);
        assert.equal(passesAll(b), passesAll(a));
      }),
    );
  });
});

// ---------------------------------------------------------------- (5) the checks on any input

describe('the mint checks never throw on any input, and every result is of the table and free of addresses', () => {
  const entryLike: fc.Arbitrary<unknown> = fc.oneof(
    fc.record({ type: fc.oneof(fc.integer({ min: -2, max: 70_000 }), fc.constantFrom<unknown>('18', 18n, Number.NaN, null, MINT)), at: fc.anything(), length: fc.anything(), value: fc.anything() }),
    fc.anything(),
  );
  const factsLike: fc.Arbitrary<unknown> = fc.oneof(
    fc.record({
      program: fc.constantFrom<unknown>('spl', 'token-2022', 'other', null, 1, MINT),
      bytes: fc.oneof(fc.nat(), fc.anything()),
      supply: fc.oneof(fc.bigInt({ min: -2n, max: U64_MAX + 2n }), fc.anything()),
      decimals: fc.anything(),
      mintAuthority: fc.constantFrom<unknown>('none', 'set', 'maybe', null, true, MINT),
      freezeAuthority: fc.constantFrom<unknown>('none', 'set', 'maybe', null, 0),
      extensions: fc.oneof(fc.array(entryLike, { maxLength: 6 }), fc.anything()),
    }),
    fc.anything(),
  );
  const parseLike: fc.Arbitrary<unknown> = fc.oneof(
    factsLike.map((facts) => ({ ok: true, facts })),
    fc.record({
      ok: fc.constantFrom<unknown>(false, true, 'false', 0),
      code: fc.constantFrom<unknown>('token-program-unknown', 'mint-malformed', 'tlv-malformed', 'internal', 'extension-rejected', MINT, null),
      why: fc.oneof(fc.constantFrom<unknown>(...MINT_WHYS, null, MINT), fc.anything()),
      at: fc.oneof(fc.constant<unknown>(null), fc.integer(), fc.anything()),
      bytes: fc.oneof(fc.nat(), fc.integer(), fc.anything()),
    }),
    fc.anything(),
  );

  it('mintChecks: never a throw; a frozen list of table rows; at most 3; nothing after a result that is not a pass', () => {
    fc.assert(
      fc.property(parseLike, fc.constantFrom('plain', 'getter', 'proxy'), (p, how) => {
        const input = how === 'plain' || typeof p !== 'object' || p === null ? p : how === 'getter' ? throwingAt(p, 'ok') : throwingProxy(p);
        let cs: readonly CheckResult[] | undefined;
        assert.doesNotThrow(() => {
          cs = mintChecks(input as MintParse);
        });
        assert.ok(cs !== undefined && Array.isArray(cs) && Object.isFrozen(cs) && cs.length >= 1 && cs.length <= 3);
        cs.forEach(wellFormedCheck);
        const names = cs.map((c) => c.name);
        assert.deepEqual(names, (['token-program', 'extensions', 'authorities'] as const).slice(0, cs.length), 'the order');
        cs.slice(0, -1).forEach((c) => assert.equal(c.result, 'pass', 'only passes before the last'));
        if (how !== 'plain') {
          assert.deepEqual(cs, [cr('token-program', 'error', 'internal', { why: 'input' })]);
        }
      }),
    );
  });

  it('inMintMetadataCheck, mayhemCheck and accountBytesFor: never a throw; a table row, an internal error, null or a size', () => {
    fc.assert(
      fc.property(factsLike, fc.oneof(fc.boolean(), fc.anything()), fc.constantFrom('plain', 'proxy'), (f0, flag, how) => {
        const f = how === 'proxy' && typeof f0 === 'object' && f0 !== null ? throwingProxy(f0) : f0;
        let m: CheckResult | null | undefined;
        let y: CheckResult | undefined;
        let b: unknown;
        assert.doesNotThrow(() => {
          m = inMintMetadataCheck(f as MintFacts);
          y = mayhemCheck(f as MintFacts, flag as boolean);
          b = accountBytesFor(f as MintFacts);
        });
        assert.ok(m !== undefined && y !== undefined);
        if (m !== null) {
          wellFormedCheck(m);
          assert.equal(m.name, 'metadata');
        }
        wellFormedCheck(y);
        assert.equal(y.name, 'mayhem');
        assert.ok(b === 165 || b === 170 || b === null, show(b));
        if (typeof flag !== 'boolean') {
          assert.equal(y.code, 'internal', 'a flag that is no boolean');
        }
        if (how === 'proxy') {
          assert.equal(y.code, 'internal');
          assert.ok(m !== null && m.code === 'internal');
          assert.equal(b, null);
        }
      }),
    );
  });
});
