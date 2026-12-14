// safety/policy.ts, step 3e-2: the two new exports checkResult (the existing private `check` helper, exported) and
// metadataCheck (the one 'metadata' CheckResult) (PHASE3_DESIGN s.18.1's policy block, s.18.5's metadataCheck rows,
// s.17.1 and s.17.3 for MintFacts, CheckResult, SafetyCheck, RejectCode and inMintMetadataCheck, s.18.12 P45, s.18.14
// U37). Written from the design text before the code exists (D14). Facts are hand-built (as policy-mint.test.ts) and,
// end to end, come from parseMint on mint-fixtures.ts's synthetic shapes and from decodeMetaplexMetadata on
// metaplex-ref.ts's builder. Every key is synthetic. Each test names the planted bug it aims at (P: ...).
//
// The rows of s.18.5: Token-2022 (`f.program`): inMintMetadataCheck(f)'s result, unless it passed and `metaplex` is not
// 'absent' (any account at the PDA, whatever its owner, System-owned lamports included): then reject
// `metadata-unreadable` {why: 'second-metadata', source: 'token-2022'}. SPL: 'absent' is `metadata-unreadable` {why:
// 'absent', source: 'metaplex'}; a failed parse the same with its why; isMutable `metadata-mutable` {source:
// 'metaplex', mutable: 1}; else pass {source: 'metaplex'}. Any other input: error `internal` {}.
//
// Readings of points the text leaves open (each named where it is tested):
// - R1, checkResult with a name that is no SafetyCheck: "the 'internal' error of that name" cannot carry that name, so
//   the result is an error `internal` {} under some SafetyCheck name (which one is left open), never the bad name and
//   never a throw;
// - R2, the `internal` error's numbers are {} (nothing of a refused input is kept);
// - R3, numbers are copied: the caller's object is neither frozen nor kept (the existing helper copies);
// - R4, a number in numbers must be finite: NaN and the infinities are refused (no JSON writer holds them); a bigint, a
//   boolean, null, undefined or a nested object is refused (the type says number | string);
// - R5, numbers must be plain data as assertNoAddress sees it: an array, a Map, a class instance, a getter (even one
//   that does not throw), a symbol key, an address-like key or value, or more than 8,192 values is refused;
// - R6, metadataCheck's "any other input" (error `internal` {}): facts that are not MintFacts at the depth the check
//   reads, or a `metaplex` that is neither 'absent' nor a well-formed MetaplexParse (`ok` exactly true with `isMutable`
//   a boolean, or `ok` exactly false with a why of the three). For Token-2022 the text's row reads only "not
//   'absent'", so a malformed `metaplex` there may also give the second-metadata reject after an in-mint pass, or the
//   in-mint reject: any of these refuses, none passes;
// - R7, a Token-2022 in-mint result is passed on unchanged (3d-3's numbers, without `source`);
// - R8, SPL facts with other fields broken: not pinned beyond "never a throw, a well-formed 'metadata' result";
// - R9, the metadata check judges metadata only: SPL facts with authorities set and an immutable Metaplex parse pass
//   here ('authorities' is another check).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADDRESS_SCAN_RULES, addressLike, assertNoAddress } from '../../../src/core/redact.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import { parseMint, type ExtensionEntry, type MetadataPointerValue, type MintFacts, type TokenMetadataValue } from '../../../src/safety/mint.ts';
import { CHECK_RESULT_RULES, checkResult, inMintMetadataCheck, metadataCheck, type CheckResult, type RejectCode, type SafetyCheck } from '../../../src/safety/policy.ts';
import { METAPLEX_PROGRAM, decodeMetaplexMetadata, type MetaplexParse, type MetaplexRead } from '../../../src/venues/metaplex.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { bytesOf, synthKey } from '../ingest/pool-fixtures.ts';
import { buildMetaplex } from '../venues/metaplex-ref.ts';
import { throwingAt, throwingProxy } from './holder-fixtures.ts';
import { MAYHEM_SUPPLY, MINT, OTHER_MINT, S11_PUMP_SUPPLY, accountOf, createV2Spec, legacyPumpSpec, mintAccount, oldRevokedT22Spec } from './mint-fixtures.ts';

// ---------------------------------------------------------------- the types (s.18.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** s.3's 13 check names (policy.ts's SafetyCheck), written out here. */
const NAMES = [
  'deploy',
  'venue',
  'token-program',
  'extensions',
  'authorities',
  'metadata',
  'mayhem',
  'age',
  'liquidity',
  'holders',
  'creator',
  'cost-rule',
  'sell-probe',
] as const satisfies readonly SafetyCheck[];

/** Every RejectCode of policy.ts, written out here. */
const CODES = [
  'venue-unsupported',
  'venue-changed',
  'layout-newer',
  'quote-not-sol',
  'fee-unexpected',
  'curve-complete',
  'curve-progress',
  'token-program-unknown',
  'mint-malformed',
  'tlv-malformed',
  'extension-unknown',
  'extension-rejected',
  'mint-authority',
  'freeze-authority',
  'metadata-mutable',
  'metadata-unreadable',
  'mayhem',
  'too-young',
  'liquidity-low',
  'holders-sum-mismatch',
  'holders-too-many',
  'top10-high',
  'creator-high',
  'creator-unreadable',
  'cost-rule',
  'probe-honeypot',
  'probe-mismatch',
  'probe-loss-high',
  'probe-no-holder',
  'probe-inconclusive',
  'probe-log-flood',
  'probe-venue-disabled',
  'read-failed',
  'stale-read',
  'busy',
  'internal',
  'venue-disabled',
] as const satisfies readonly RejectCode[];

const TYPES_PINNED: readonly true[] = [
  true satisfies Same<(typeof NAMES)[number], SafetyCheck>,
  true satisfies Same<(typeof CODES)[number], RejectCode>,
  true satisfies Same<Parameters<typeof checkResult>, [SafetyCheck, 'pass' | 'reject' | 'error', RejectCode | null, Readonly<Record<string, number | string>>]>,
  true satisfies Same<ReturnType<typeof checkResult>, CheckResult>,
  true satisfies Same<Parameters<typeof metadataCheck>, [MintFacts, MetaplexRead]>,
  true satisfies Same<ReturnType<typeof metadataCheck>, CheckResult>,
];

// ---------------------------------------------------------------- helpers

type Numbers = Readonly<Record<string, number | string>>;

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return typeof v;
  }
};

/** One CheckResult: frozen, numbers frozen, the four keys, code null exactly on a pass, numbers only, no address. */
function wellFormed(c: CheckResult): void {
  assert.ok(c !== null && typeof c === 'object', 'a CheckResult');
  assert.ok(Object.isFrozen(c), `a frozen CheckResult: ${show(c)}`);
  assert.ok(Object.isFrozen(c.numbers), 'frozen numbers');
  assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
  assert.ok((NAMES as readonly string[]).includes(c.name), show(c));
  assert.ok(c.result === 'pass' || c.result === 'reject' || c.result === 'error', show(c));
  assert.equal(c.code === null, c.result === 'pass', `code null exactly on a pass: ${show(c)}`);
  assert.ok(c.code === null || (CODES as readonly string[]).includes(c.code), show(c));
  for (const v of Object.values(c.numbers)) {
    assert.ok(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)), `numbers or short words only: ${show(c)}`);
  }
  assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'), `the address scan refused ${show(c)}`);
}

function made(name: unknown, result: unknown, code: unknown, numbers: unknown): CheckResult {
  let r: CheckResult | undefined;
  assert.doesNotThrow(() => {
    r = checkResult(name as SafetyCheck, result as 'pass', code as RejectCode | null, numbers as Numbers);
  }, 'checkResult never throws');
  assert.ok(r !== undefined);
  wellFormed(r);
  return r;
}

/** The 'internal' error of that name (R2: numbers {}). */
const internalOf = (name: SafetyCheck): CheckResult => ({ name, result: 'error', code: 'internal', numbers: {} });

function isInternalOf(r: CheckResult, name: SafetyCheck, what: string): void {
  assert.deepEqual(r, internalOf(name), what);
}

function metaOf(f: unknown, m: unknown): CheckResult {
  let r: CheckResult | undefined;
  assert.doesNotThrow(() => {
    r = metadataCheck(f as MintFacts, m as MetaplexRead);
  }, 'metadataCheck never throws');
  assert.ok(r !== undefined && r !== null, 'always one result (P: SPL null kept)');
  wellFormed(r);
  assert.equal(r.name, 'metadata');
  return r;
}

const pass = (numbers: Numbers): CheckResult => ({ name: 'metadata', result: 'pass', code: null, numbers });
const reject = (code: RejectCode, numbers: Numbers): CheckResult => ({ name: 'metadata', result: 'reject', code, numbers });
const META_INTERNAL = internalOf('metadata');
const METAPLEX_PASS = pass({ source: 'metaplex' });
const T22_PASS = pass({ source: 'token-2022' });
const SECOND = reject('metadata-unreadable', { why: 'second-metadata', source: 'token-2022' });
const unreadableMetaplex = (why: 'absent' | 'owner' | 'layout' | 'mint-differs'): CheckResult => reject('metadata-unreadable', { why, source: 'metaplex' });
const MUTABLE = reject('metadata-mutable', { source: 'metaplex', mutable: 1 });

// MintFacts by hand (as policy-mint.test.ts)
const pointer = (authority: 'none' | 'set', target: 'none' | 'self' | 'other'): MetadataPointerValue => ({ kind: 'metadata-pointer', authority, target });
const tmeta = (o: Partial<Omit<TokenMetadataValue, 'kind'>> = {}): TokenMetadataValue => ({
  kind: 'token-metadata',
  updateAuthority: 'none',
  mint: 'self',
  nameBytes: 3,
  symbolBytes: 3,
  uriBytes: 67,
  extraPairs: 0,
  ...o,
});
const entry = (type: number, at = 166, length = 0, value: ExtensionEntry['value'] = null): ExtensionEntry => ({ type, at, length, value });
const E18 = (p: MetadataPointerValue = pointer('none', 'self')): ExtensionEntry => entry(18, 166, 64, p);
const E19 = (m: TokenMetadataValue = tmeta()): ExtensionEntry => entry(19, 234, 153, m);
const facts = (o: Partial<MintFacts> = {}): MintFacts => ({
  program: 'token-2022',
  bytes: 391,
  supply: S11_PUMP_SUPPLY as TokenUnits,
  decimals: 6,
  mintAuthority: 'none',
  freezeAuthority: 'none',
  extensions: [E18(), E19()],
  ...o,
});
const T22_FACTS = facts();
const SPL_FACTS = facts({ program: 'spl', bytes: 82, extensions: [] });

/** Token-2022 facts whose in-mint metadata check rejects, one per step of s.17.3. */
const T22_REJECTS: readonly (readonly [string, MintFacts])[] = [
  ['no-pointer', facts({ extensions: [E19()] })],
  ['no-metadata', facts({ extensions: [E18()] })],
  ['pointer-elsewhere', facts({ extensions: [E18(pointer('none', 'other')), E19()] })],
  ['mint-differs', facts({ extensions: [E18(), E19(tmeta({ mint: 'other' }))] })],
  ['metadata-mutable (pointer)', facts({ extensions: [E18(pointer('set', 'self')), E19()] })],
  ['metadata-mutable (update)', facts({ extensions: [E18(), E19(tmeta({ updateAuthority: 'set' }))] })],
];

/** Every well-formed MetaplexParse kind the decoder can give. */
const PARSES: readonly (readonly [string, MetaplexParse])[] = [
  ['ok, immutable, no creators', { ok: true, isMutable: false, creators: 0, isMutableAt: 323 }],
  ['ok, immutable, one creator', { ok: true, isMutable: false, creators: 1, isMutableAt: 361 }],
  ['ok, mutable', { ok: true, isMutable: true, creators: 1, isMutableAt: 361 }],
  ['owner (a System-owned account at the PDA)', { ok: false, why: 'owner', at: null }],
  ['layout at null', { ok: false, why: 'layout', at: null }],
  ['layout at 323', { ok: false, why: 'layout', at: 323 }],
  ['mint-differs', { ok: false, why: 'mint-differs', at: 33 }],
];
const READS: readonly (readonly [string, MetaplexRead])[] = [['absent', 'absent'], ...PARSES];

// ---------------------------------------------------------------- checkResult

describe('checkResult: the existing helper, exported (s.18.1)', () => {
  it('the types of s.18.1 hold (tsc), and the names and codes written here are all of them', () => {
    assert.equal(TYPES_PINNED.length, 6);
    assert.equal(NAMES.length, 13);
    assert.equal(new Set(CODES).size, CODES.length);
  });

  it('a pass, a reject and an error come back as given, frozen, numbers frozen', () => {
    assert.deepEqual(made('deploy', 'pass', null, { programs: 3 }), { name: 'deploy', result: 'pass', code: null, numbers: { programs: 3 } });
    assert.deepEqual(made('deploy', 'reject', 'venue-changed', { program: 'pump', why: 'slot', known: '477469970', read: '477469971' }), {
      name: 'deploy',
      result: 'reject',
      code: 'venue-changed',
      numbers: { program: 'pump', why: 'slot', known: '477469970', read: '477469971' },
    });
    assert.deepEqual(made('venue', 'error', 'read-failed', { read: 'batch', why: 'length' }), { name: 'venue', result: 'error', code: 'read-failed', numbers: { read: 'batch', why: 'length' } });
    assert.deepEqual(made('creator', 'reject', 'creator-unreadable', {}), { name: 'creator', result: 'reject', code: 'creator-unreadable', numbers: {} });
  });

  it('every name with a pass, and every code with a reject and an error, is kept as given', () => {
    for (const name of NAMES) {
      assert.deepEqual(made(name, 'pass', null, { n: 1 }), { name, result: 'pass', code: null, numbers: { n: 1 } }, name);
    }
    for (const code of CODES) {
      for (const result of ['reject', 'error'] as const) {
        assert.deepEqual(made('metadata', result, code, { why: 'x' }), { name: 'metadata', result, code, numbers: { why: 'x' } }, `${result} ${code}`);
      }
    }
  });

  it('R3: numbers are copied: the caller\'s object is not frozen, and changing it later changes no result', () => {
    const n: Record<string, number | string> = { a: 1, b: 'word' };
    const r = made('age', 'reject', 'too-young', n);
    assert.ok(!Object.isFrozen(n), "the caller's object is not frozen in place");
    n['a'] = 2;
    n['c'] = 3;
    assert.deepEqual(r.numbers, { a: 1, b: 'word' });
    assert.notEqual(r.numbers, n);
  });

  it('code null exactly on a pass: a pass with a code, a reject or an error without one, is the internal error of that name (P)', () => {
    isInternalOf(made('mayhem', 'pass', 'mayhem', {}), 'mayhem', 'a pass with a code');
    isInternalOf(made('mayhem', 'pass', 'internal', {}), 'mayhem', 'a pass with internal');
    isInternalOf(made('liquidity', 'reject', null, { reserve: '1' }), 'liquidity', 'a reject without a code');
    isInternalOf(made('holders', 'error', null, {}), 'holders', 'an error without a code');
  });

  it('a result that is not pass, reject or error is the internal error of that name', () => {
    for (const result of ['fail', 'PASS', '', null, undefined, 1, true, ['pass'], throwingProxy({})]) {
      isInternalOf(made('venue', result, 'venue-unsupported', {}), 'venue', show(result));
    }
  });

  it('a code that is no RejectCode is the internal error of that name', () => {
    for (const code of ['nope', 'INTERNAL', '', 'internal ', 42, true, {}, ['busy'], undefined]) {
      isInternalOf(made('cost-rule', 'reject', code, {}), 'cost-rule', show(code));
    }
  });

  it('R1: a name that is no SafetyCheck gives an internal error {} under a SafetyCheck name, never the bad name', () => {
    for (const name of ['', 'Deploy', 'probe', 'metadata ', null, undefined, 7, {}, throwingProxy({}), synthKey(0, 61)]) {
      const r = made(name, 'pass', null, {});
      assert.equal(r.result, 'error', show(name));
      assert.equal(r.code, 'internal');
      assert.deepEqual(r.numbers, {}, 'R2');
      assert.notEqual(r.name, name);
    }
  });

  it('R4: a number that is not finite, and any value that is not a number or a string, is the internal error', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1n, true, false, null, undefined, {}, [1], (): number => 1, Symbol('s')]) {
      isInternalOf(made('mayhem', 'reject', 'mayhem', { flag: 1, supply: v }), 'mayhem', show(v));
    }
    assert.deepEqual(made('mayhem', 'reject', 'mayhem', { flag: 1, supply: '2000000000000000' }).numbers, { flag: 1, supply: '2000000000000000' });
    assert.deepEqual(made('age', 'reject', 'too-young', { ageMs: 0, limitMs: -1, x: 0.5 }).numbers, { ageMs: 0, limitMs: -1, x: 0.5 }, 'finite numbers of any sign are kept');
  });

  it('R5: numbers that are not plain data: null, an array, a string, a Map, a class instance, a getter, a symbol key, a proxy', () => {
    class Box {
      readonly a = 1;
    }
    const withGetter = Object.defineProperty({}, 'a', { enumerable: true, get: (): number => 1 });
    const withSymbol = { a: 1, [Symbol('k')]: 2 };
    const kinds = ['null', 'an array', 'a string', 'a number', 'a Map', 'a class instance', 'a getter', 'a symbol key', 'a throwing proxy', 'a throwing getter'];
    const values: readonly unknown[] = [null, [1, 2], 'numbers', 42, new Map([['a', 1]]), new Box(), withGetter, withSymbol, throwingProxy({ a: 1 }), throwingAt({ a: 1, b: 2 }, 'b')];
    values.forEach((n, i) => {
      isInternalOf(made('holders', 'pass', null, n), 'holders', kinds[i] ?? String(i));
    });
  });

  it('every string passes assertNoAddress: an address-like value or key is the internal error (D13; P: a key not scanned)', () => {
    const a = synthKey(1, 61);
    isInternalOf(made('creator', 'reject', 'creator-high', { creatorBps: 100, who: a }), 'creator', 'an address as a value');
    isInternalOf(made('creator', 'reject', 'creator-high', { [a]: 1 }), 'creator', 'an address as a key');
    isInternalOf(made('creator', 'reject', 'creator-high', { note: `held by ${a}` }), 'creator', 'an address inside a text');
    isInternalOf(made('venue', 'pass', null, { mint: METAPLEX_PROGRAM }), 'venue', 'even a public program id: no allow list');
  });

  it('R5: more than 8,192 values in numbers is the internal error (the scan\'s bound)', () => {
    const many: Record<string, number> = {};
    for (let i = 0; i <= ADDRESS_SCAN_RULES.maxValues; i += 1) {
      many[`k${i}`] = i;
    }
    isInternalOf(made('holders', 'pass', null, many), 'holders', 'too many');
  });

  it('settled (main session): at most 16 entries, each key and string at most 31 characters, so no text is address-like (A11 unchanged)', () => {
    // CHECK_RESULT_RULES is stricter than the scan: a run of 31 base58 characters is not address-like, one of 32 is.
    // If core/redact.ts's scan ever looks for shorter runs, this test fails and the rule must follow it.
    const run = '1'.repeat(CHECK_RESULT_RULES.maxTextChars);
    assert.equal(addressLike(run), false, 'the longest text checkResult keeps');
    assert.equal(addressLike(`${run}1`), true, 'one more character');
    const atMost: Record<string, number | string> = {};
    for (let i = 0; i < CHECK_RESULT_RULES.maxNumbers; i += 1) {
      atMost[`${'k'.repeat(29)}${String(i).padStart(2, '0')}`] = run;
    }
    assert.deepEqual(made('holders', 'reject', 'top10-high', atMost).numbers, atMost, '16 entries of 31-character keys and strings are kept');
    isInternalOf(made('holders', 'reject', 'top10-high', { ...atMost, k: 1 }), 'holders', 'a 17th entry');
    isInternalOf(made('holders', 'reject', 'top10-high', { why: `${run}-` }), 'holders', 'a 32-character string that is not address-like');
    isInternalOf(made('holders', 'reject', 'top10-high', { [`${'k'.repeat(31)}-`]: 1 }), 'holders', 'a 32-character key');
    const hidden = Object.defineProperty({ a: 1 }, 'b', { value: 2, enumerable: false });
    isInternalOf(made('holders', 'pass', null, hidden), 'holders', 'a hidden property (the oracle refuses it too)');
    assert.equal(made('nope' as SafetyCheck, 'pass', null, {}).name, 'deploy', "R1, settled: a name that is no SafetyCheck is 'deploy' internal");
  });

  it('never a throw on hostile arguments in any position', () => {
    const hostile = [throwingProxy({}), throwingAt({ a: 1 }, 'a'), Symbol('x'), 10n];
    for (const h of hostile) {
      made(h, 'pass', null, {});
      made('deploy', h, null, {});
      made('deploy', 'reject', h, {});
      made('deploy', 'pass', null, h);
    }
  });
});

// ---------------------------------------------------------------- metadataCheck: Token-2022

describe("metadataCheck, Token-2022: inMintMetadataCheck's result; after a pass, any account at the PDA is second-metadata (s.18.5)", () => {
  it("the create_v2 facts with no Metaplex account: inMintMetadataCheck's pass, { source: 'token-2022' }", () => {
    assert.deepEqual(metaOf(T22_FACTS, 'absent'), T22_PASS);
    assert.deepEqual(metaOf(T22_FACTS, 'absent'), inMintMetadataCheck(T22_FACTS));
  });

  it('after an in-mint pass, every MetaplexRead other than absent is second-metadata, a System-owned one included (P: ignored)', () => {
    for (const [what, m] of PARSES) {
      assert.deepEqual(metaOf(T22_FACTS, m), SECOND, what);
    }
  });

  it('R7: an in-mint reject is passed on unchanged, with or without an account at the PDA', () => {
    for (const [what, f] of T22_REJECTS) {
      const own = inMintMetadataCheck(f);
      assert.ok(own !== null && own.result === 'reject', what);
      for (const [mWhat, m] of READS) {
        assert.deepEqual(metaOf(f, m), own, `${what}, ${mWhat}`);
      }
    }
  });

  it('the in-mint check runs whatever the Metaplex read says: a mutable or unreadable parse never turns an in-mint reject into a pass', () => {
    for (const [, f] of T22_REJECTS) {
      for (const [, m] of READS) {
        assert.notEqual(metaOf(f, m).result, 'pass');
      }
    }
  });

  it('end to end: a create_v2 mint parsed by parseMint, with absent, a System-owned PDA and a Metaplex-owned one', () => {
    const p = parseMint(accountOf(createV2Spec()), MINT);
    assert.ok(p.ok);
    const f = p.facts;
    assert.deepEqual(metaOf(f, 'absent'), T22_PASS);
    const systemOwned = decodeMetaplexMetadata(mintAccount(new Uint8Array(0), PROGRAMS.system), MINT);
    assert.equal(systemOwned.ok, false);
    assert.deepEqual(metaOf(f, systemOwned), SECOND, 'lamports sent to the PDA (griefing): fail closed');
    const seeded = decodeMetaplexMetadata(mintAccount(buildMetaplex({ mint: bytesOf(MINT) }).data, METAPLEX_PROGRAM), MINT);
    assert.equal(seeded.ok, true, 'a valid, immutable Metaplex account seeded later');
    assert.deepEqual(metaOf(f, seeded), SECOND, 'never trusted for a Token-2022 coin');
    const old = parseMint(accountOf(oldRevokedT22Spec()), MINT);
    assert.ok(old.ok);
    assert.deepEqual(metaOf(old.facts, 'absent'), T22_PASS, 'old revoked bodies do not matter here');
  });

  it("hostile Token-2022 facts: error internal {} (the in-mint check's own internal), never a pass", () => {
    const bad: readonly unknown[] = [
      { ...T22_FACTS, extensions: null },
      { ...T22_FACTS, extensions: [E18(), { ...E19(), value: null }] },
      { ...T22_FACTS, extensions: [E18({ ...pointer('none', 'self'), target: 'maybe' } as unknown as MetadataPointerValue), E19()] },
      throwingAt(T22_FACTS, 'extensions'),
    ];
    for (const f of bad) {
      for (const [, m] of READS) {
        const r = metaOf(f, m);
        assert.ok(r.result === 'error' && r.code === 'internal', show(r));
      }
    }
  });

  it('added by the main session: an extension value that throws when read is internal, in both checks, never a throw', () => {
    const hostile = [
      facts({ extensions: [entry(18, 166, 64, throwingProxy({}) as ExtensionEntry['value']), E19()] }),
      facts({ extensions: [E18(), entry(19, 234, 153, throwingProxy({}) as ExtensionEntry['value'])] }),
    ];
    for (const f of hostile) {
      assert.deepEqual(metaOf(f, 'absent'), { name: 'metadata', result: 'error', code: 'internal', numbers: {} });
      let r: CheckResult | null = null;
      assert.doesNotThrow(() => {
        r = inMintMetadataCheck(f);
      });
      assert.deepEqual(r, { name: 'metadata', result: 'error', code: 'internal', numbers: {} });
    }
  });

  it('R6: a malformed `metaplex` after an in-mint pass refuses: second-metadata or internal, never a pass', () => {
    for (const m of [null, undefined, 42, 'ABSENT', 'absent ', '', {}, { ok: 'true' }, { ok: true, isMutable: 0, creators: 0, isMutableAt: 323 }, throwingProxy({})]) {
      const r = metaOf(T22_FACTS, m);
      assert.ok(
        (r.result === 'reject' && r.code === 'metadata-unreadable' && r.numbers['why'] === 'second-metadata') || (r.result === 'error' && r.code === 'internal'),
        `${show(m)}: ${show(r)}`,
      );
    }
  });
});

// ---------------------------------------------------------------- metadataCheck: SPL

describe("metadataCheck, SPL Token: the Metaplex row (s.18.5, C79; P: mutable passes, SPL's null kept)", () => {
  it("absent: metadata-unreadable { why: 'absent', source: 'metaplex' }", () => {
    assert.deepEqual(metaOf(SPL_FACTS, 'absent'), unreadableMetaplex('absent'));
  });

  it('each failed parse: metadata-unreadable with its why and source metaplex (the offset is not kept)', () => {
    assert.deepEqual(metaOf(SPL_FACTS, { ok: false, why: 'owner', at: null }), unreadableMetaplex('owner'));
    assert.deepEqual(metaOf(SPL_FACTS, { ok: false, why: 'layout', at: null }), unreadableMetaplex('layout'));
    assert.deepEqual(metaOf(SPL_FACTS, { ok: false, why: 'layout', at: 361 }), unreadableMetaplex('layout'));
    assert.deepEqual(metaOf(SPL_FACTS, { ok: false, why: 'mint-differs', at: 33 }), unreadableMetaplex('mint-differs'));
  });

  it("isMutable: metadata-mutable { source: 'metaplex', mutable: 1 } (P: a mutable parse passes)", () => {
    assert.deepEqual(metaOf(SPL_FACTS, { ok: true, isMutable: true, creators: 1, isMutableAt: 361 }), MUTABLE);
    assert.deepEqual(metaOf(SPL_FACTS, { ok: true, isMutable: true, creators: 0, isMutableAt: 323 }), MUTABLE);
  });

  it("immutable: pass { source: 'metaplex' }", () => {
    assert.deepEqual(metaOf(SPL_FACTS, { ok: true, isMutable: false, creators: 0, isMutableAt: 323 }), METAPLEX_PASS);
    assert.deepEqual(metaOf(SPL_FACTS, { ok: true, isMutable: false, creators: 5, isMutableAt: 497 }), METAPLEX_PASS);
  });

  it("SPL's null from inMintMetadataCheck is never the answer: one result for every read (P: SPL's null kept)", () => {
    assert.equal(inMintMetadataCheck(SPL_FACTS), null);
    for (const [what, m] of READS) {
      assert.ok(metaOf(SPL_FACTS, m) !== null, what);
    }
  });

  it('R9: the check judges metadata only: SPL facts with both authorities set and a mayhem supply pass on an immutable parse', () => {
    const f = facts({ program: 'spl', bytes: 82, extensions: [], mintAuthority: 'set', freezeAuthority: 'set', supply: MAYHEM_SUPPLY as TokenUnits });
    assert.deepEqual(metaOf(f, { ok: true, isMutable: false, creators: 1, isMutableAt: 361 }), METAPLEX_PASS);
  });

  it('end to end: the legacy pump mint (parseMint) with Metaplex accounts built from the layout (s.17: 19 pass, 0 rejects)', () => {
    const p = parseMint(mintAccount(accountOf(legacyPumpSpec()).data, 'spl'), MINT);
    assert.ok(p.ok && p.facts.program === 'spl');
    const f = p.facts;
    const decoded = (o: Parameters<typeof buildMetaplex>[0], owner = METAPLEX_PROGRAM): MetaplexParse =>
      decodeMetaplexMetadata(mintAccount(buildMetaplex(o).data, owner), MINT);
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT) })), METAPLEX_PASS, "Fartcoin's shape");
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT), creators: [{ verified: 0, share: 100 }] })), METAPLEX_PASS, "the example coin's shape");
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT), total: 679 })), METAPLEX_PASS, 'the 679 B shape');
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT), creators: [{ verified: 0, share: 100 }], isMutable: 1 })), MUTABLE, "LIBRA's shape");
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(OTHER_MINT) })), unreadableMetaplex('mint-differs'), 'another mint');
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT) }, PROGRAMS.system)), unreadableMetaplex('owner'), 'another owner');
    assert.deepEqual(metaOf(f, decoded({ mint: bytesOf(MINT), key: 5 })), unreadableMetaplex('layout'), 'key 5');
  });

  it('R6: a malformed `metaplex` for SPL is error internal {} (P: a non-boolean isMutable read as falsy and passed)', () => {
    const bad: readonly unknown[] = [
      null,
      undefined,
      42,
      '',
      'ABSENT',
      'absent ',
      {},
      [],
      { ok: 'true', isMutable: false, creators: 0, isMutableAt: 323 },
      { ok: 1, isMutable: false, creators: 0, isMutableAt: 323 },
      { ok: true, isMutable: 0, creators: 0, isMutableAt: 323 },
      { ok: true, isMutable: 'false', creators: 0, isMutableAt: 323 },
      { ok: true, isMutable: null, creators: 0, isMutableAt: 323 },
      { ok: true, creators: 0, isMutableAt: 323 },
      // added by the main session after the planted-bug run: a count or an offset no parse can give (P: not checked)
      { ok: true, isMutable: false, creators: 6, isMutableAt: 323 },
      { ok: true, isMutable: false, creators: -1, isMutableAt: 323 },
      { ok: true, isMutable: false, creators: 0, isMutableAt: 1.5 },
      { ok: false, why: 'absent', at: null },
      { ok: false, why: 'second-metadata', at: null },
      { ok: false, why: 'nope', at: null },
      { ok: false, at: null },
      throwingProxy({ ok: true, isMutable: false, creators: 0, isMutableAt: 323 }),
      throwingAt({ ok: true, isMutable: false, creators: 0, isMutableAt: 323 }, 'isMutable'),
      throwingAt({ ok: false, why: 'layout', at: null }, 'why'),
    ];
    for (const m of bad) {
      assert.deepEqual(metaOf(SPL_FACTS, m), META_INTERNAL, show(m));
    }
  });

  it('R8: SPL facts with other fields broken: never a throw, a well-formed result', () => {
    for (const f of [{ program: 'spl' }, { ...SPL_FACTS, extensions: null }, { ...SPL_FACTS, supply: 'x' }]) {
      for (const [, m] of READS) {
        metaOf(f, m);
      }
    }
  });
});

// ---------------------------------------------------------------- any other input

describe('metadataCheck: any other input is error internal {} (s.18.5)', () => {
  it('facts that are not MintFacts: null, a number, a string, an array, a proxy, a throwing program getter, another program', () => {
    const bad: readonly unknown[] = [null, undefined, 42, 'facts', [], throwingProxy(T22_FACTS), throwingAt(T22_FACTS, 'program'), { ...T22_FACTS, program: 'token-2023' }, { ...T22_FACTS, program: 'SPL' }, { ...SPL_FACTS, program: null }];
    for (const f of bad) {
      for (const [what, m] of READS) {
        assert.deepEqual(metaOf(f, m), META_INTERNAL, `${show(f)}, ${what}`);
      }
    }
  });

  it('only two passes exist: Token-2022 with an in-mint pass and absent, SPL with an immutable parse', () => {
    const allFacts: readonly (readonly [string, MintFacts])[] = [['t22', T22_FACTS], ['spl', SPL_FACTS], ...T22_REJECTS];
    for (const [fWhat, f] of allFacts) {
      for (const [mWhat, m] of READS) {
        const r = metaOf(f, m);
        const shouldPass = (fWhat === 't22' && m === 'absent') || (fWhat === 'spl' && m !== 'absent' && m.ok && !m.isMutable);
        assert.equal(r.result === 'pass', shouldPass, `${fWhat}, ${mWhat}: ${show(r)}`);
      }
    }
  });
});
