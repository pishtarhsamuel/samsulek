// safety/policy.ts, step 3d-3: EXTENSION_POLICY, PUMP_SUPPLY, mintChecks, inMintMetadataCheck, mayhemCheck and
// accountBytesFor (PHASE3_DESIGN s.17.1, s.17.3 and its CheckResult numbers table, s.17.6's fixtures, s.17.7's 3d-3 row,
// s.17.8 P26, P29, P30; VERIFIED_FACTS s.11). Written from the contract before reading the code (D14). Results are
// asserted by hand for every row of the table, on hand-built MintParse and MintFacts values and end to end from parseMint
// on mint-fixtures.ts's synthetic shapes. Readings of points the contract leaves open (each named where it is tested):
// - EXTENSION_POLICY[0] (Uninitialized, refused by the parse) is 'reject': only 18 and 19 are 'allow' (s.17.3: "Only 18
//   and 19 pass"); the table is frozen;
// - `entries` is the number of entries in the facts (extensions.length), the same word in the pass and the reject rows;
// - a hostile input is anything the parse cannot give, checked as deep as the verdict reads it: a MintParse whose
//   `why` is no MintWhy or is null where the table prints it, whose `at` or `bytes` is no count, a facts object whose
//   program, Presences, extension list or entry types are of the wrong kind, an 18 or 19 entry whose value is not its
//   kind (inMintMetadataCheck): each gives the function's `internal` result, never a pass or a verdict built on it;
// - the numbers of a 'metadata' or 'mayhem' internal error are not pinned (the table has no row); they pass the
//   address scan;
// - a facts object with program 'spl' but other fields broken may give null or internal from inMintMetadataCheck;
// - mayhemCheck: `venueMayhem` must be a boolean, the supply a bigint; a supply the parse can never give (0, negative)
//   is no pass (fail closed);
// - accountBytesFor: a Token-2022 mint with no extension (82 bytes) is 170, as "every extension is 18 or 19" reads for
//   an empty list and as its ATA is (165 + 1 + 4); the metadata check rejects that mint anyway.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import { parseMint, type ExtensionEntry, type MetadataPointerValue, type MintFacts, type MintParse, type TokenMetadataValue } from '../../../src/safety/mint.ts';
import {
  EXTENSION_POLICY,
  PUMP_SUPPLY,
  accountBytesFor,
  inMintMetadataCheck,
  mayhemCheck,
  mintChecks,
  type CheckResult,
} from '../../../src/safety/policy.ts';
import { throwingAt, throwingProxy } from './holder-fixtures.ts';
import {
  AUTHORITY,
  CREATE_V2_425_META,
  FIXED_TYPES,
  MAYHEM_SUPPLY,
  MINT,
  OTHER_MINT,
  S11_PUMP_SUPPLY,
  U64_MAX,
  accountOf,
  bernShapeSpec,
  buildTokenMetadata,
  concat,
  createV2Spec,
  createV2Tlv,
  defaultFrozenSpec,
  end357Spec,
  legacyPumpSpec,
  manyEntries,
  multisig355Spec,
  oldRevokedT22Spec,
  permanentDelegateSpec,
  pyusdShapeSpec,
  tlvEntry,
  tlvHeader,
  tucatShapeSpec,
  unknownTypeSpec,
  usdcShapeSpec,
  zeros,
  type MintSpec,
} from './mint-fixtures.ts';

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return typeof v;
  }
};

// ---------------------------------------------------------------- the types (s.17.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<typeof EXTENSION_POLICY, readonly ('allow' | 'reject')[]>,
  true satisfies Same<Parameters<typeof mintChecks>, [MintParse]>,
  true satisfies Same<ReturnType<typeof mintChecks>, readonly CheckResult[]>,
  true satisfies Same<Parameters<typeof inMintMetadataCheck>, [MintFacts]>,
  true satisfies Same<ReturnType<typeof inMintMetadataCheck>, CheckResult | null>,
  true satisfies Same<Parameters<typeof mayhemCheck>, [MintFacts, boolean]>,
  true satisfies Same<ReturnType<typeof mayhemCheck>, CheckResult>,
  true satisfies Same<Parameters<typeof accountBytesFor>, [MintFacts]>,
  true satisfies Same<ReturnType<typeof accountBytesFor>, 165 | 170 | null>,
];

// ---------------------------------------------------------------- helpers

/** One CheckResult: frozen, numbers frozen, the four keys, code null exactly on a pass, numbers only, no address. */
function wellFormed(c: CheckResult): void {
  assert.ok(Object.isFrozen(c), 'a frozen CheckResult');
  assert.ok(Object.isFrozen(c.numbers), 'frozen numbers');
  assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
  assert.ok(c.result === 'pass' || c.result === 'reject' || c.result === 'error', show(c));
  assert.equal(c.code === null, c.result === 'pass', 'code null exactly on a pass');
  for (const v of Object.values(c.numbers)) {
    assert.ok(typeof v === 'number' || typeof v === 'string', `numbers or short words only: ${show(c)}`);
  }
  assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'), `the address scan refused ${show(c)}`);
}

function checksOf(p: unknown): readonly CheckResult[] {
  let r: readonly CheckResult[] | undefined;
  assert.doesNotThrow(() => {
    r = mintChecks(p as MintParse);
  });
  assert.ok(r !== undefined && Array.isArray(r), 'a list');
  assert.ok(Object.isFrozen(r), 'the list is frozen');
  for (const c of r) {
    wellFormed(c);
  }
  return r;
}

function metadataOf(f: unknown): CheckResult | null {
  let r: CheckResult | null | undefined;
  assert.doesNotThrow(() => {
    r = inMintMetadataCheck(f as MintFacts);
  });
  assert.ok(r !== undefined);
  if (r !== null) {
    wellFormed(r);
    assert.equal(r.name, 'metadata');
  }
  return r;
}

function mayhemOf(f: unknown, flag: unknown): CheckResult {
  let r: CheckResult | undefined;
  assert.doesNotThrow(() => {
    r = mayhemCheck(f as MintFacts, flag as boolean);
  });
  assert.ok(r !== undefined);
  wellFormed(r);
  assert.equal(r.name, 'mayhem');
  return r;
}

function bytesFor(f: unknown): 165 | 170 | null {
  let r: 165 | 170 | null | undefined;
  assert.doesNotThrow(() => {
    r = accountBytesFor(f as MintFacts);
  });
  assert.ok(r === 165 || r === 170 || r === null, show(r));
  return r;
}

type Numbers = Readonly<Record<string, number | string>>;
const pass = (name: CheckResult['name'], numbers: Numbers): CheckResult => ({ name, result: 'pass', code: null, numbers });
const reject = (name: CheckResult['name'], code: NonNullable<CheckResult['code']>, numbers: Numbers): CheckResult => ({ name, result: 'reject', code, numbers });
const MINT_INTERNAL: readonly CheckResult[] = [{ name: 'token-program', result: 'error', code: 'internal', numbers: { why: 'input' } }];

const pointer = (authority: 'none' | 'set', target: 'none' | 'self' | 'other'): MetadataPointerValue => ({ kind: 'metadata-pointer', authority, target });
const meta = (o: Partial<Omit<TokenMetadataValue, 'kind'>> = {}): TokenMetadataValue => ({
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
const E19 = (m: TokenMetadataValue = meta()): ExtensionEntry => entry(19, 234, 153, m);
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
const SPL_FACTS = facts({ program: 'spl', bytes: 82, extensions: [] });
const okParse = (f: MintFacts): MintParse => ({ ok: true, facts: f });
const failedParse = (code: Extract<MintParse, { ok: false }>['code'], why: Extract<MintParse, { ok: false }>['why'], at: number | null, bytes: number): MintParse => ({ ok: false, code, why, at, bytes });

const parsed = (spec: MintSpec): MintParse => {
  const p = parseMint(accountOf(spec), MINT);
  assert.ok(Object.isFrozen(p));
  return p;
};
const factsOf = (spec: MintSpec): MintFacts => {
  const p = parsed(spec);
  assert.ok(p.ok, `a parse that holds, got ${show(p)}`);
  return p.facts;
};

const CREATE_V2_PASS: readonly CheckResult[] = [
  pass('token-program', { program: 'token-2022', bytes: 391 }),
  pass('extensions', { entries: 2 }),
  pass('authorities', { mint: 0, freeze: 0 }),
];
const METADATA_PASS = pass('metadata', { source: 'token-2022' });
const unreadable = (why: string): CheckResult => reject('metadata', 'metadata-unreadable', { why });

// ---------------------------------------------------------------- the constants

describe('EXTENSION_POLICY and PUMP_SUPPLY (s.17.3; VERIFIED_FACTS s.11)', () => {
  it('29 rows, only 18 and 19 allow (P26; P: any row flipped)', () => {
    assert.equal(EXTENSION_POLICY.length, 29);
    for (let t = 0; t <= 28; t += 1) {
      assert.equal(EXTENSION_POLICY[t], t === 18 || t === 19 ? 'allow' : 'reject', `type ${t}`);
    }
    assert.deepEqual([...EXTENSION_POLICY], [...Array<string>(18).fill('reject'), 'allow', 'allow', ...Array<string>(9).fill('reject')]);
  });

  it('nothing past 28: 29, 255 and 65,535 have no row (unknown)', () => {
    for (const t of [29, 255, 65_535]) {
      assert.equal(EXTENSION_POLICY[t], undefined, String(t));
    }
  });

  it('the table is frozen (reading)', () => {
    assert.ok(Object.isFrozen(EXTENSION_POLICY));
  });

  it('PUMP_SUPPLY is s.11\'s Global.token_total_supply, 1e15 (P30)', () => {
    assert.equal(typeof PUMP_SUPPLY, 'bigint');
    assert.equal(PUMP_SUPPLY, 1_000_000_000_000_000n);
    assert.equal(PUMP_SUPPLY, 10n ** 15n);
    assert.equal(PUMP_SUPPLY, S11_PUMP_SUPPLY);
  });

  it('the signatures are the contract\'s (checked by tsc; see TYPES_PINNED)', () => {
    assert.equal(TYPES_PINNED.length, 9);
  });
});

// ---------------------------------------------------------------- mintChecks: the parse refusals

describe("mintChecks on a refused parse: 'token-program' first, stopping after the first result that is not a pass", () => {
  it('internal: one error { why: input }, whatever its why, at and bytes', () => {
    assert.deepEqual(checksOf(failedParse('internal', 'input', null, 0)), MINT_INTERNAL);
  });

  it('token-program-unknown: one reject { bytes } (0 when unreadable)', () => {
    for (const bytes of [82, 391, 0]) {
      assert.deepEqual(checksOf(failedParse('token-program-unknown', null, null, bytes)), [reject('token-program', 'token-program-unknown', { bytes })]);
    }
  });

  it('mint-malformed: one reject { bytes, why } for length and base', () => {
    assert.deepEqual(checksOf(failedParse('mint-malformed', 'length', null, 72)), [reject('token-program', 'mint-malformed', { bytes: 72, why: 'length' })]);
    assert.deepEqual(checksOf(failedParse('mint-malformed', 'base', null, 355)), [reject('token-program', 'mint-malformed', { bytes: 355, why: 'base' })]);
  });

  it("tlv-malformed: 'token-program' passes { program: token-2022, bytes }, then 'extensions' rejects { why, at }, and nothing after", () => {
    const whys = ['padding', 'header', 'overrun', 'type-zero', 'duplicate', 'size', 'metadata-layout', 'too-many'] as const;
    for (const why of whys) {
      assert.deepEqual(checksOf(failedParse('tlv-malformed', why, 300, 391)), [pass('token-program', { program: 'token-2022', bytes: 391 }), reject('extensions', 'tlv-malformed', { why, at: 300 })], why);
    }
  });

  it('tlv-malformed with at null (empty): `at` left out of the numbers', () => {
    const r = checksOf(failedParse('tlv-malformed', 'empty', null, 166));
    assert.deepEqual(r, [pass('token-program', { program: 'token-2022', bytes: 166 }), reject('extensions', 'tlv-malformed', { why: 'empty' })]);
    assert.ok(!Object.hasOwn(r[1]?.numbers ?? {}, 'at'), 'no `at` key at all');
  });
});

// ---------------------------------------------------------------- mintChecks: a parse that holds

describe("mintChecks on a parse that holds: 'token-program', 'extensions', 'authorities' in this order (P: the order and the stop rule)", () => {
  it('the create_v2 facts: three passes with the table numbers', () => {
    assert.deepEqual(checksOf(okParse(facts())), CREATE_V2_PASS);
  });

  it('an SPL mint and an 82-byte Token-2022 mint: entries 0', () => {
    assert.deepEqual(checksOf(okParse(SPL_FACTS)), [pass('token-program', { program: 'spl', bytes: 82 }), pass('extensions', { entries: 0 }), pass('authorities', { mint: 0, freeze: 0 })]);
    assert.deepEqual(checksOf(okParse(facts({ bytes: 82, extensions: [] })))[1], pass('extensions', { entries: 0 }));
  });

  it('authorities: mint-authority when the mint authority is set, else freeze-authority, else a pass; numbers { mint, freeze } (no launchpad exception)', () => {
    const cases: readonly (readonly ['none' | 'set', 'none' | 'set', CheckResult])[] = [
      ['set', 'set', reject('authorities', 'mint-authority', { mint: 1, freeze: 1 })],
      ['set', 'none', reject('authorities', 'mint-authority', { mint: 1, freeze: 0 })],
      ['none', 'set', reject('authorities', 'freeze-authority', { mint: 0, freeze: 1 })],
      ['none', 'none', pass('authorities', { mint: 0, freeze: 0 })],
    ];
    for (const [mintAuthority, freezeAuthority, want] of cases) {
      for (const base of [facts(), SPL_FACTS]) {
        const r = checksOf(okParse({ ...base, mintAuthority, freezeAuthority }));
        assert.equal(r.length, 3);
        assert.deepEqual(r[2], want, `${base.program} ${mintAuthority} ${freezeAuthority}`);
      }
    }
  });

  it('every rejected known type, alone and beside 18 and 19: extension-rejected { entries, type }, and no authorities after it (the stop rule)', () => {
    for (const type of FIXED_TYPES.filter((t) => t !== 18)) {
      const alone = checksOf(okParse(facts({ mintAuthority: 'set', extensions: [entry(type)] })));
      assert.deepEqual(alone, [pass('token-program', { program: 'token-2022', bytes: 391 }), reject('extensions', 'extension-rejected', { entries: 1, type })], `type ${type}`);
      const beside = checksOf(okParse(facts({ freezeAuthority: 'set', extensions: [E18(), E19(), entry(type, 391)] })));
      assert.deepEqual(beside[1], reject('extensions', 'extension-rejected', { entries: 3, type }), `type ${type} after 18 and 19`);
      assert.equal(beside.length, 2);
    }
  });

  it('an unknown type 29, 30, 255, 4096 or 65,535: extension-unknown { entries, type } (P: unknown allowed)', () => {
    for (const type of [29, 30, 255, 4096, 65_535]) {
      assert.deepEqual(checksOf(okParse(facts({ extensions: [E18(), E19(), entry(type, 391)] }))), [pass('token-program', { program: 'token-2022', bytes: 391 }), reject('extensions', 'extension-unknown', { entries: 3, type })], String(type));
    }
  });

  it('18 and 19 pass the extensions check whatever their values (their conditions are the metadata check\'s)', () => {
    const odd = facts({ extensions: [E18(pointer('set', 'other')), E19(meta({ updateAuthority: 'set', mint: 'other' }))] });
    assert.deepEqual(checksOf(okParse(odd)), CREATE_V2_PASS);
    assert.deepEqual(checksOf(okParse(facts({ extensions: [E18()] })))[1], pass('extensions', { entries: 1 }));
    assert.deepEqual(checksOf(okParse(facts({ extensions: [E19()] })))[1], pass('extensions', { entries: 1 }));
  });

  it('the first refused type in TLV order, not the smallest nor the first known (P: sorted, rejected before unknown)', () => {
    const at = (types: readonly number[]): CheckResult | undefined => checksOf(okParse(facts({ extensions: types.map((t, i) => entry(t, 166 + 4 * i)) })))[1];
    assert.deepEqual(at([3, 12, 1]), reject('extensions', 'extension-rejected', { entries: 3, type: 3 }));
    assert.deepEqual(at([18, 19, 29, 3]), reject('extensions', 'extension-unknown', { entries: 4, type: 29 }));
    assert.deepEqual(at([18, 3, 29]), reject('extensions', 'extension-rejected', { entries: 3, type: 3 }));
    assert.deepEqual(at([12, 1]), reject('extensions', 'extension-rejected', { entries: 2, type: 12 }));
    assert.deepEqual(at([65_535, 28]), reject('extensions', 'extension-unknown', { entries: 2, type: 65_535 }));
  });

  it('a type 0 entry (the parse never gives one) is no pass', () => {
    const r = checksOf(okParse(facts({ extensions: [entry(0), E18(), E19()] })));
    assert.ok(r.some((c) => c.result !== 'pass'), show(r));
  });
});

// ---------------------------------------------------------------- mintChecks: hostile inputs

describe("mintChecks on a hostile input: one 'token-program' error internal { why: input }, never a throw", () => {
  const good = okParse(facts());

  it('no MintParse at all: null, undefined, a number, a string, an array, {}, an ok that is no boolean', () => {
    for (const p of [null, undefined, 0, 'ok', [], {}, { ok: 'true', facts: facts() }, { ok: 1, facts: facts() }, { ok: true }, { ok: true, facts: null }, { ok: false }]) {
      assert.deepEqual(checksOf(p), MINT_INTERNAL, show(p));
    }
  });

  it('a throwing getter on ok, facts, code, extensions or an authority; a throwing proxy', () => {
    assert.deepEqual(checksOf(throwingAt(good, 'ok')), MINT_INTERNAL);
    assert.deepEqual(checksOf(throwingAt(good, 'facts')), MINT_INTERNAL);
    assert.deepEqual(checksOf(throwingProxy(good)), MINT_INTERNAL);
    for (const field of ['program', 'bytes', 'extensions', 'mintAuthority', 'freezeAuthority']) {
      assert.deepEqual(checksOf({ ok: true, facts: throwingAt(facts(), field) }), MINT_INTERNAL, field);
    }
    assert.deepEqual(checksOf({ ok: true, facts: facts({ extensions: [E18(), throwingProxy(E19())] }) }), MINT_INTERNAL);
    assert.deepEqual(checksOf({ ok: true, facts: facts({ extensions: throwingProxy([E18(), E19()]) }) }), MINT_INTERNAL);
    const failed = failedParse('mint-malformed', 'base', null, 82);
    for (const field of ['code', 'why', 'bytes']) {
      assert.deepEqual(checksOf(throwingAt(failed, field)), MINT_INTERNAL, field);
    }
  });

  it('a refusal the parse cannot give: an unknown code, a why that is no MintWhy or null where the table prints it, a bad at or bytes', () => {
    const misfits: Record<string, unknown>[] = [
      { ok: false, code: 'banana', why: null, at: null, bytes: 82 },
      { ok: false, code: 'extension-rejected', why: null, at: null, bytes: 82 },
      { ok: false, code: 'mint-malformed', why: 'banana', at: null, bytes: 82 },
      { ok: false, code: 'mint-malformed', why: MINT, at: null, bytes: 82 }, // an address where a word goes
      { ok: false, code: 'mint-malformed', why: null, at: null, bytes: 82 },
      { ok: false, code: 'mint-malformed', why: 'base', at: null, bytes: -1 },
      { ok: false, code: 'mint-malformed', why: 'base', at: null, bytes: 1.5 },
      { ok: false, code: 'mint-malformed', why: 'base', at: null, bytes: '82' },
      { ok: false, code: 'token-program-unknown', why: null, at: null, bytes: Number.NaN },
      { ok: false, code: 'token-program-unknown', why: null, at: null, bytes: 10n },
      { ok: false, code: 'tlv-malformed', why: null, at: 200, bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: 'banana', at: 200, bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: MINT, at: 200, bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: 'header', at: -1, bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: 'header', at: 1.5, bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: 'header', at: '200', bytes: 391 },
      { ok: false, code: 'tlv-malformed', why: 'header', at: 200, bytes: -391 },
    ];
    for (const p of misfits) {
      assert.deepEqual(checksOf(p), MINT_INTERNAL, show(p));
    }
  });

  it('facts the parse cannot give: a wrong program, bytes, Presence, extension list or entry type', () => {
    const misfits: Partial<Record<keyof MintFacts, unknown>>[] = [
      { program: 'Token-2022' },
      { program: null },
      { program: MINT },
      { bytes: -1 },
      { bytes: 391.5 },
      { bytes: '391' },
      { mintAuthority: 'maybe' },
      { mintAuthority: null },
      { mintAuthority: true },
      { freezeAuthority: 'unset' },
      { freezeAuthority: 0 },
      { extensions: null },
      { extensions: 'none' },
      { extensions: { length: 0 } },
      { extensions: [null] },
      { extensions: [E18(), { ...E19(), type: '19' }] },
      { extensions: [{ ...E18(), type: '18' }, E19()] },
      { extensions: [{ ...entry(3), type: 18.5 }] },
      { extensions: [{ ...entry(3), type: -1 }] },
      { extensions: [{ ...entry(3), type: 65_536 }] },
      { extensions: [{ ...entry(3), type: Number.NaN }] },
      { extensions: [{ ...entry(3), type: 18n }] },
      { extensions: [{ ...entry(3), type: MINT }] },
    ];
    for (const m of misfits) {
      assert.deepEqual(checksOf({ ok: true, facts: { ...facts(), ...m } }), MINT_INTERNAL, show(m));
    }
  });

  it('a facts object with a type 0 entry (the parse never gives one, rule 9d) is internal in every check (R2 part 4, risk 3)', () => {
    for (const extensions of [[entry(0)], [E18(), E19(), entry(0)], [entry(0, 166, 64), E19()]]) {
      const f = { ...facts(), extensions };
      assert.deepEqual(checksOf({ ok: true, facts: f }), MINT_INTERNAL, show(extensions));
      const m = inMintMetadataCheck(f);
      assert.ok(m !== null && m.result === 'error' && m.code === 'internal', show(m));
      const y = mayhemCheck(f, false);
      assert.ok(y.result === 'error' && y.code === 'internal', show(y));
      assert.equal(accountBytesFor(f), null);
    }
  });

  it('an SPL mint with extension entries (the parse never gives one: SPL has no TLV area) is internal in every check', () => {
    // Added by the main session after the planted-bug run: "an SPL mint with entries accepted" survived.
    for (const extensions of [[E18(), E19()], [entry(1, 166, 108)], [entry(29)]]) {
      const f = { ...SPL_FACTS, bytes: 391, extensions };
      assert.deepEqual(checksOf({ ok: true, facts: f }), MINT_INTERNAL, show(extensions));
      const m = inMintMetadataCheck(f);
      assert.ok(m !== null && m.result === 'error' && m.code === 'internal', show(m));
      const y = mayhemCheck(f, false);
      assert.ok(y.result === 'error' && y.code === 'internal', show(y));
      assert.equal(accountBytesFor(f), null);
    }
  });

  it('whatever the hostile input, never a pass of all three (fail closed), and every result passes the address scan', () => {
    const hostile: unknown[] = [
      { ok: true, facts: { ...facts(), mintAuthority: 'maybe' } },
      { ok: true, facts: { ...facts(), extensions: [{ ...entry(3), type: '18' }] } },
      { ok: true, facts: { ...facts(), extensions: [{ ...entry(3), type: 18.000_000_1 }] } },
      { ok: false, code: 'mint-malformed', why: MINT, at: null, bytes: 82 },
    ];
    for (const p of hostile) {
      const r = checksOf(p);
      assert.ok(!(r.length === 3 && r.every((c) => c.result === 'pass')), show(p));
    }
  });
});

// ---------------------------------------------------------------- inMintMetadataCheck

describe('inMintMetadataCheck: null for SPL; for Token-2022 steps 1 to 6 in order (s.17.3; P29; P: the order)', () => {
  it('SPL Token: null (3e reads Metaplex), with or without authorities', () => {
    assert.equal(metadataOf(SPL_FACTS), null);
    assert.equal(metadataOf({ ...SPL_FACTS, mintAuthority: 'set' }), null);
  });

  it('step 6: the create_v2 facts pass { source: token-2022 }', () => {
    assert.deepEqual(metadataOf(facts()), METADATA_PASS);
  });

  it('step 1: no type 18 is metadata-unreadable no-pointer, whatever else is there (no Metaplex fallback)', () => {
    assert.deepEqual(metadataOf(facts({ extensions: [] })), unreadable('no-pointer'));
    assert.deepEqual(metadataOf(facts({ bytes: 82, extensions: [] })), unreadable('no-pointer'));
    assert.deepEqual(metadataOf(facts({ extensions: [E19(meta({ updateAuthority: 'set', mint: 'other' }))] })), unreadable('no-pointer'));
    assert.deepEqual(metadataOf(facts({ extensions: [entry(20, 166, 64), E19()] })), unreadable('no-pointer'), 'a group pointer is no metadata pointer');
  });

  it('step 2: no type 19 is no-metadata, even with a pointer elsewhere and an authority set', () => {
    assert.deepEqual(metadataOf(facts({ extensions: [E18()] })), unreadable('no-metadata'));
    assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('set', 'other'))] })), unreadable('no-metadata'));
    assert.deepEqual(metadataOf(facts({ extensions: [E18(), entry(21, 234, 80)] })), unreadable('no-metadata'), 'a token group is no metadata');
  });

  it('step 3: a pointer target that is not self (none or other) is pointer-elsewhere, before the metadata mint and the authorities', () => {
    for (const target of ['none', 'other'] as const) {
      assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('set', target)), E19(meta({ mint: 'other', updateAuthority: 'set' }))] })), unreadable('pointer-elsewhere'), target);
      assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('none', target)), E19()] })), unreadable('pointer-elsewhere'), target);
    }
  });

  it('step 4: a metadata mint that is not self is mint-differs, before the authorities', () => {
    assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('set', 'self')), E19(meta({ mint: 'other', updateAuthority: 'set' }))] })), unreadable('mint-differs'));
    assert.deepEqual(metadataOf(facts({ extensions: [E18(), E19(meta({ mint: 'other' }))] })), unreadable('mint-differs'));
  });

  it('step 5: a pointer authority or an update authority set is metadata-mutable { pointer, update }', () => {
    assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('set', 'self')), E19()] })), reject('metadata', 'metadata-mutable', { pointer: 1, update: 0 }));
    assert.deepEqual(metadataOf(facts({ extensions: [E18(), E19(meta({ updateAuthority: 'set' }))] })), reject('metadata', 'metadata-mutable', { pointer: 0, update: 1 }));
    assert.deepEqual(metadataOf(facts({ extensions: [E18(pointer('set', 'self')), E19(meta({ updateAuthority: 'set' }))] })), reject('metadata', 'metadata-mutable', { pointer: 1, update: 1 }));
  });

  it('the order of the entries and other types beside them do not matter to this check (19 before 18; with 3 and 29)', () => {
    assert.deepEqual(metadataOf(facts({ extensions: [E19(), E18()] })), METADATA_PASS);
    assert.deepEqual(metadataOf(facts({ extensions: [entry(3), E18(), entry(29, 300), E19()] })), METADATA_PASS);
    assert.deepEqual(metadataOf(facts({ mintAuthority: 'set', freezeAuthority: 'set', supply: MAYHEM_SUPPLY as TokenUnits })), METADATA_PASS, 'authorities and supply are other checks');
  });

  it("hostile facts: a 'metadata' error internal, never a throw, never null for a Token-2022 shape, never a pass", () => {
    const internal = (f: unknown): void => {
      const r = metadataOf(f);
      assert.ok(r !== null && r.result === 'error' && r.code === 'internal', `${show(f)}: ${show(r)}`);
    };
    for (const f of [null, undefined, 42, 'facts', [], {}, throwingProxy(facts())]) {
      internal(f);
    }
    internal(throwingAt(facts(), 'extensions'));
    internal(throwingAt(facts(), 'program'));
    internal({ ...facts(), program: 'token-2023' });
    internal({ ...facts(), extensions: null });
    internal({ ...facts(), extensions: [E18(), throwingProxy(E19())] });
    internal({ ...facts(), extensions: [{ ...E18(), value: null }, E19()] });
    internal({ ...facts(), extensions: [E18(), { ...E19(), value: null }] });
    internal({ ...facts(), extensions: [{ ...E18(), value: meta() }, E19()] });
    internal({ ...facts(), extensions: [E18(), { ...E19(), value: pointer('none', 'self') }] });
    internal({ ...facts(), extensions: [E18({ ...pointer('none', 'self'), target: 'maybe' } as unknown as MetadataPointerValue), E19()] });
    internal({ ...facts(), extensions: [E18({ ...pointer('none', 'self'), authority: 'unset' } as unknown as MetadataPointerValue), E19()] });
    internal({ ...facts(), extensions: [E18(), E19({ ...meta(), updateAuthority: 'unset' } as unknown as TokenMetadataValue)] });
    internal({ ...facts(), extensions: [E18(), E19({ ...meta(), mint: 'maybe' } as unknown as TokenMetadataValue)] });
    internal({ ...facts(), extensions: [E18(), E19({ ...meta(), mint: MINT } as unknown as TokenMetadataValue)] });
    internal({ ...facts(), extensions: [{ ...E18(), type: '18' }, E19()] });
  });

  it('a broken SPL facts object is null or internal, never a pass (reading)', () => {
    for (const f of [{ program: 'spl' }, { ...SPL_FACTS, extensions: null }]) {
      const r = metadataOf(f);
      assert.ok(r === null || (r.result === 'error' && r.code === 'internal'), show(r));
    }
  });
});

// ---------------------------------------------------------------- mayhemCheck

describe('mayhemCheck: the venue flag, or a supply above PUMP_SUPPLY (s.17.3; P30; P: `>=`, the flag ignored)', () => {
  const at = (supply: bigint, flag: boolean, program: 'spl' | 'token-2022' = 'token-2022'): CheckResult =>
    mayhemOf(program === 'spl' ? { ...SPL_FACTS, supply } : facts({ supply: supply as TokenUnits }), flag);

  it('at 1e15 a pass { flag: 0, supply: digits }; 1e15 + 1 and 2e15 reject mayhem', () => {
    for (const program of ['spl', 'token-2022'] as const) {
      assert.deepEqual(at(S11_PUMP_SUPPLY, false, program), pass('mayhem', { flag: 0, supply: '1000000000000000' }), program);
      assert.deepEqual(at(S11_PUMP_SUPPLY + 1n, false, program), reject('mayhem', 'mayhem', { flag: 0, supply: '1000000000000001' }), program);
      assert.deepEqual(at(MAYHEM_SUPPLY, false, program), reject('mayhem', 'mayhem', { flag: 0, supply: '2000000000000000' }), program);
    }
  });

  it('a burned mayhem coin below 2e15 but above 1e15 still rejects; a smaller supply passes', () => {
    assert.deepEqual(at(1_999_999_999_999_999n, false), reject('mayhem', 'mayhem', { flag: 0, supply: '1999999999999999' }));
    assert.deepEqual(at(1n, false), pass('mayhem', { flag: 0, supply: '1' }));
    assert.deepEqual(at(999_999_999_999_999n, false), pass('mayhem', { flag: 0, supply: '999999999999999' }));
  });

  it('the flag alone rejects, at 1e15 and at 1; both together reject', () => {
    assert.deepEqual(at(S11_PUMP_SUPPLY, true), reject('mayhem', 'mayhem', { flag: 1, supply: '1000000000000000' }));
    assert.deepEqual(at(1n, true), reject('mayhem', 'mayhem', { flag: 1, supply: '1' }));
    assert.deepEqual(at(MAYHEM_SUPPLY, true), reject('mayhem', 'mayhem', { flag: 1, supply: '2000000000000000' }));
  });

  it('u64 max: reject, its digits in full', () => {
    assert.deepEqual(at(U64_MAX, false), reject('mayhem', 'mayhem', { flag: 0, supply: U64_MAX.toString() }));
  });

  it("hostile input: a 'mayhem' error internal (a flag that is no boolean, a supply that is no bigint, no facts)", () => {
    const internal = (f: unknown, flag: unknown): void => {
      const r = mayhemOf(f, flag);
      assert.ok(r.result === 'error' && r.code === 'internal', `${show(f)} ${show(flag)}: ${show(r)}`);
    };
    for (const flag of [undefined, null, 0, 1, 'true', 'false', {}, []]) {
      internal(facts(), flag);
    }
    for (const supply of [1_000, '1000', null, undefined, Number.NaN]) {
      internal({ ...facts(), supply }, false);
    }
    for (const f of [null, undefined, 42, {}, throwingProxy(facts()), throwingAt(facts(), 'supply')]) {
      internal(f, false);
    }
  });

  it('a supply the parse can never give (0, negative) is no pass (reading: fail closed)', () => {
    for (const supply of [0n, -1n]) {
      const r = mayhemOf({ ...facts(), supply }, false);
      assert.notEqual(r.result, 'pass', show(r));
    }
  });
});

// ---------------------------------------------------------------- accountBytesFor

describe('accountBytesFor: SPL 165, Token-2022 with only 18 and 19 170, else null (C39; P: any of the three)', () => {
  it('SPL Token: 165', () => {
    assert.equal(bytesFor(SPL_FACTS), 165);
    assert.equal(bytesFor({ ...SPL_FACTS, mintAuthority: 'set' }), 165);
  });

  it('Token-2022 whose every extension is 18 or 19: 170 (18 and 19, either alone, none at all: reading)', () => {
    assert.equal(bytesFor(facts()), 170);
    assert.equal(bytesFor(facts({ extensions: [E18()] })), 170);
    assert.equal(bytesFor(facts({ extensions: [E19()] })), 170);
    assert.equal(bytesFor(facts({ extensions: [E19(), E18()] })), 170);
    assert.equal(bytesFor(facts({ bytes: 82, extensions: [] })), 170);
  });

  it('any other extension: null (every rejected known type, unknown types, beside 18 and 19 or alone)', () => {
    for (const type of [...FIXED_TYPES.filter((t) => t !== 18), 0, 29, 255, 65_535]) {
      assert.equal(bytesFor(facts({ extensions: [E18(), E19(), entry(type, 391)] })), null, `type ${type}`);
      assert.equal(bytesFor(facts({ extensions: [entry(type)] })), null, `type ${type} alone`);
    }
  });

  it('hostile facts: null, never a throw', () => {
    for (const f of [null, undefined, 42, {}, { program: 'token-2023', extensions: [] }, throwingProxy(facts()), throwingAt(facts(), 'extensions'), throwingAt(facts(), 'program'), { ...facts(), extensions: null }, { ...facts(), extensions: [{ ...E18(), type: '18' }] }, { ...facts(), extensions: [null] }]) {
      assert.equal(bytesFor(f), null, show(f));
    }
  });
});

// ---------------------------------------------------------------- s.17.6's fixtures end to end

describe("s.17.6's fixtures end to end: parseMint, then mintChecks, inMintMetadataCheck, mayhemCheck and accountBytesFor", () => {
  it('pump create_v2 at 391 and 425 bytes: every 3d check passes; accountBytesFor 170', () => {
    for (const [spec, bytes] of [
      [createV2Spec(), 391],
      [createV2Spec({ metadata: CREATE_V2_425_META }), 425],
    ] as const) {
      const p = parsed(spec);
      assert.deepEqual(checksOf(p), [pass('token-program', { program: 'token-2022', bytes }), pass('extensions', { entries: 2 }), pass('authorities', { mint: 0, freeze: 0 })]);
      assert.ok(p.ok);
      assert.deepEqual(metadataOf(p.facts), METADATA_PASS);
      assert.deepEqual(mayhemOf(p.facts, false), pass('mayhem', { flag: 0, supply: '1000000000000000' }));
      assert.equal(bytesFor(p.facts), 170);
    }
  });

  it('mayhem create_v2: supply 2e15, and supply 1e15 with the venue flag, are mayhem (the other checks pass)', () => {
    const big = factsOf(createV2Spec({ supply: MAYHEM_SUPPLY }));
    assert.deepEqual(checksOf(okParse(big)), CREATE_V2_PASS);
    assert.deepEqual(metadataOf(big), METADATA_PASS);
    assert.deepEqual(mayhemOf(big, false), reject('mayhem', 'mayhem', { flag: 0, supply: '2000000000000000' }));
    assert.deepEqual(mayhemOf(factsOf(createV2Spec()), true), reject('mayhem', 'mayhem', { flag: 1, supply: '1000000000000000' }));
  });

  it('legacy pump (the Fartcoin shape): passes; the metadata check null (3e\'s); 165', () => {
    const p = parsed(legacyPumpSpec());
    assert.deepEqual(checksOf(p), [pass('token-program', { program: 'spl', bytes: 82 }), pass('extensions', { entries: 0 }), pass('authorities', { mint: 0, freeze: 0 })]);
    assert.ok(p.ok);
    assert.equal(metadataOf(p.facts), null);
    assert.deepEqual(mayhemOf(p.facts, false), pass('mayhem', { flag: 0, supply: '1000000000000000' }));
    assert.equal(bytesFor(p.facts), 165);
  });

  it('old revoked Token-2022 (non-zero bodies under both tags 0): passes everything (the body is never read)', () => {
    const p = parsed(oldRevokedT22Spec());
    assert.deepEqual(checksOf(p), CREATE_V2_PASS);
    assert.ok(p.ok);
    assert.deepEqual(metadataOf(p.facts), METADATA_PASS);
    assert.equal(bytesFor(p.facts), 170);
  });

  it('the 357-byte end: token-program passes { 357 }, extensions rejects tlv-malformed { header, 355 } (P27)', () => {
    assert.deepEqual(checksOf(parsed(end357Spec())), [pass('token-program', { program: 'token-2022', bytes: 357 }), reject('extensions', 'tlv-malformed', { why: 'header', at: 355 })]);
  });

  it('the Multisig size (355 bytes): mint-malformed { 355, base }', () => {
    assert.deepEqual(checksOf(parsed(multisig355Spec())), [reject('token-program', 'mint-malformed', { bytes: 355, why: 'base' })]);
  });

  it('the USDC shape: mint-authority; the TUCAT shape: freeze-authority', () => {
    assert.deepEqual(checksOf(parsed(usdcShapeSpec()))[2], reject('authorities', 'mint-authority', { mint: 1, freeze: 1 }));
    assert.deepEqual(checksOf(parsed(tucatShapeSpec()))[2], reject('authorities', 'freeze-authority', { mint: 0, freeze: 1 }));
  });

  it('the PYUSD TLV shape: extension-rejected, type 3 (the first in TLV order), entries 8; its metadata mutable', () => {
    const p = parsed(pyusdShapeSpec());
    assert.deepEqual(checksOf(p), [pass('token-program', { program: 'token-2022', bytes: 866 }), reject('extensions', 'extension-rejected', { entries: 8, type: 3 })]);
    assert.ok(p.ok);
    assert.deepEqual(metadataOf(p.facts), reject('metadata', 'metadata-mutable', { pointer: 1, update: 1 }));
    assert.equal(bytesFor(p.facts), null);
  });

  it('the BERN TLV shape: extension-rejected, type 1, at 0 bps with both authorities none (C72)', () => {
    const p = parsed(bernShapeSpec());
    assert.deepEqual(checksOf(p), [pass('token-program', { program: 'token-2022', bytes: 278 }), reject('extensions', 'extension-rejected', { entries: 1, type: 1 })]);
    assert.ok(p.ok);
    assert.deepEqual(metadataOf(p.facts), unreadable('no-pointer'));
    assert.equal(bytesFor(p.facts), null);
  });

  it('the permanent delegate (delegate none): extension-rejected, type 12, alone and beside 18 and 19', () => {
    assert.deepEqual(checksOf(parsed(permanentDelegateSpec()))[1], reject('extensions', 'extension-rejected', { entries: 1, type: 12 }));
    assert.deepEqual(checksOf(parsed(permanentDelegateSpec(true)))[1], reject('extensions', 'extension-rejected', { entries: 3, type: 12 }));
  });

  it('default-frozen (6:1 value 2, freeze authority set): extension-rejected, type 6, before the authorities', () => {
    assert.deepEqual(checksOf(parsed(defaultFrozenSpec())), [pass('token-program', { program: 'token-2022', bytes: 171 }), reject('extensions', 'extension-rejected', { entries: 1, type: 6 })]);
  });

  it('the unknown type (the jsonParsed trap): extension-unknown, type 29; the metadata check alone would pass', () => {
    const p = parsed(unknownTypeSpec());
    assert.deepEqual(checksOf(p), [pass('token-program', { program: 'token-2022', bytes: 395 }), reject('extensions', 'extension-unknown', { entries: 3, type: 29 })]);
    assert.ok(p.ok);
    assert.deepEqual(metadataOf(p.facts), METADATA_PASS);
    assert.equal(bytesFor(p.facts), null);
  });

  it('malformed areas and loose base bytes, end to end, each to its code and why', () => {
    const tlvCases: readonly (readonly [MintSpec, string, number | null, number])[] = [
      [createV2Spec({ padding: [[82, 1]] }), 'padding', 82, 391],
      [{ tlv: zeros(0) }, 'empty', null, 166],
      [createV2Spec({ trailing: zeros(3) }), 'header', 391, 394],
      [{ tlv: concat(createV2Tlv(), tlvHeader(0, 0), Uint8Array.of(1)) }, 'type-zero', 391, 396],
      [{ tlv: concat(createV2Tlv(), tlvEntry(18, zeros(64))) }, 'duplicate', 391, 459],
      [{ tlv: concat(tlvEntry(18, zeros(65)), tlvEntry(19, buildTokenMetadata())) }, 'size', 166, 392],
      [{ tlv: concat(tlvEntry(18, zeros(64)), tlvEntry(19, buildTokenMetadata({ trailing: zeros(1) }))) }, 'metadata-layout', 234, 392],
      [{ tlv: manyEntries(33) }, 'too-many', 511, 515],
    ];
    for (const [spec, why, at, bytes] of tlvCases) {
      const numbers = at === null ? { why } : { why, at };
      assert.deepEqual(checksOf(parsed(spec)), [pass('token-program', { program: 'token-2022', bytes }), reject('extensions', 'tlv-malformed', numbers)], why);
    }
    for (const spec of [createV2Spec({ isInitialized: 2 }), createV2Spec({ tags: { mint: 2 } }), createV2Spec({ tags: { freeze: 0x0100_0001 } })]) {
      assert.deepEqual(checksOf(parsed(spec)), [reject('token-program', 'mint-malformed', { bytes: 391, why: 'base' })]);
    }
  });

  it('a mint not owned by a token program, a short read, an unreadable input: the token-program rows', () => {
    const data = accountOf(createV2Spec());
    assert.deepEqual(checksOf(parseMint({ ...data, owner: AUTHORITY }, MINT)), [reject('token-program', 'token-program-unknown', { bytes: 391 })]);
    assert.deepEqual(checksOf(parseMint({ ...data, space: 392 }, MINT)), [reject('token-program', 'mint-malformed', { bytes: 391, why: 'length' })]);
    assert.deepEqual(checksOf(parseMint({ ...data, data: null as unknown as Uint8Array }, MINT)), MINT_INTERNAL);
    assert.deepEqual(checksOf(parseMint(data, 'mint' as typeof MINT)), MINT_INTERNAL);
  });

  it('another mint asked for: the create_v2 metadata points elsewhere', () => {
    const p = parseMint(accountOf(createV2Spec()), OTHER_MINT);
    assert.ok(p.ok);
    assert.deepEqual(checksOf(p), CREATE_V2_PASS, 'the mint checks do not read the pointer');
    assert.deepEqual(metadataOf(p.facts), unreadable('pointer-elsewhere'));
  });

  it('the metadata check on parsed shapes: mint-differs, and mutable by either authority', () => {
    assert.deepEqual(metadataOf(factsOf(createV2Spec({ metadata: { mint: OTHER_MINT } }))), unreadable('mint-differs'));
    assert.deepEqual(metadataOf(factsOf(createV2Spec({ pointer: { authority: AUTHORITY } }))), reject('metadata', 'metadata-mutable', { pointer: 1, update: 0 }));
    assert.deepEqual(metadataOf(factsOf(createV2Spec({ metadata: { updateAuthority: AUTHORITY } }))), reject('metadata', 'metadata-mutable', { pointer: 0, update: 1 }));
    assert.deepEqual(metadataOf(factsOf({ tlv: concat(tlvEntry(18, zeros(64)), tlvEntry(19, buildTokenMetadata())) })), unreadable('pointer-elsewhere'), 'a null pointer target');
  });
});
