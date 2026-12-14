// Property tests of safety/policy.ts's two 3e-2 exports, checkResult and metadataCheck (PHASE3_DESIGN s.18.1, s.18.5),
// written from the design text before the code exists (D14). The oracle below is test-only: it decides from the
// design's rules alone whether an input is valid, and assertNoAddress (core/redact.ts, reviewed 3d code) is the scan
// the text names. Readings as tests/unit/safety/policy-metadata.test.ts (R1 to R6 there):
// - checkResult(name, result, code, numbers) returns exactly {name, result, code, numbers (a copy)} when the name is a
//   SafetyCheck, the result one of three, the code null exactly on a pass and a RejectCode otherwise, numbers a plain
//   object of own enumerable string-keyed data values that are strings or finite numbers, and the whole result passes
//   assertNoAddress; else error `internal` {} of that name, or (R1) of some SafetyCheck name when the name is bad;
// - metadataCheck(f, m) on random facts and reads: never a throw, always one frozen 'metadata' result, and a pass only
//   in the two rows that pass (Token-2022 in-mint pass with 'absent'; SPL with an ok, immutable parse).
// fast-check prints the seed and the shrunk case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { MintFacts } from '../../../src/safety/mint.ts';
import { checkResult, inMintMetadataCheck, metadataCheck, type CheckResult, type RejectCode, type SafetyCheck } from '../../../src/safety/policy.ts';
import type { MetaplexRead } from '../../../src/venues/metaplex.ts';
import { synthKey } from '../../unit/ingest/pool-fixtures.ts';

fc.configureGlobal({ numRuns: 1000 });

const NAMES: readonly SafetyCheck[] = ['deploy', 'venue', 'token-program', 'extensions', 'authorities', 'metadata', 'mayhem', 'age', 'liquidity', 'holders', 'creator', 'cost-rule', 'sell-probe'];
const CODES: readonly RejectCode[] = [
  'venue-unsupported', 'venue-changed', 'layout-newer', 'quote-not-sol', 'fee-unexpected', 'curve-complete', 'curve-progress',
  'token-program-unknown', 'mint-malformed', 'tlv-malformed', 'extension-unknown', 'extension-rejected', 'mint-authority',
  'freeze-authority', 'metadata-mutable', 'metadata-unreadable', 'mayhem', 'too-young', 'liquidity-low', 'holders-sum-mismatch',
  'holders-too-many', 'top10-high', 'creator-high', 'creator-unreadable', 'cost-rule', 'probe-honeypot', 'probe-mismatch',
  'probe-loss-high', 'probe-no-holder', 'probe-inconclusive', 'probe-log-flood', 'probe-venue-disabled', 'read-failed',
  'stale-read', 'busy', 'internal', 'venue-disabled',
];
const SALT = 62;

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return typeof v;
  }
};

function wellFormed(c: CheckResult): void {
  assert.ok(c !== null && typeof c === 'object' && Object.isFrozen(c) && Object.isFrozen(c.numbers), `frozen: ${show(c)}`);
  assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
  assert.ok(NAMES.includes(c.name), show(c));
  assert.ok(c.result === 'pass' || c.result === 'reject' || c.result === 'error', show(c));
  assert.equal(c.code === null, c.result === 'pass', show(c));
  assert.ok(c.code === null || CODES.includes(c.code), show(c));
  for (const v of Object.values(c.numbers)) {
    assert.ok(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)), show(c));
  }
  assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'));
}

// ---------------------------------------------------------------- checkResult

const WORDS = ['why', 'source', 'n', 'programs', 'pump', 'slot', 'x', 'limitMs', 'read', 'known', 'absent', ''];
const keyArb = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom(...WORDS) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 7 }).map((i) => synthKey(i, SALT) as string) },
);
const valueArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: -1_000_000, max: 1_000_000 }) },
  { weight: 2, arbitrary: fc.double({ noNaN: false }) },
  { weight: 4, arbitrary: fc.constantFrom(...WORDS, '477469970', 'second-metadata', 'token-2022') },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 7 }).map((i) => synthKey(i, SALT) as string) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(1n, true, null, undefined, [1], {}) },
);
const numbersArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 10, arbitrary: fc.array(fc.tuple(keyArb, valueArb), { maxLength: 5 }).map((kv) => Object.fromEntries(kv)) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(null, [], 'numbers', 3, new Map()) },
);
const nameArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 10, arbitrary: fc.constantFrom(...NAMES) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>('', 'Deploy', 'probe', 'metadata ', null, 7, {}) },
);
const resultArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 10, arbitrary: fc.constantFrom('pass', 'reject', 'error') },
  { weight: 1, arbitrary: fc.constantFrom<unknown>('fail', 'PASS', null, 1) },
);
const codeArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  { weight: 10, arbitrary: fc.constantFrom(...CODES) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>('nope', 'INTERNAL', '', 42) },
);

/** The oracle: the design's rules for a valid checkResult input, or null. */
function expected(name: unknown, result: unknown, code: unknown, numbers: unknown): CheckResult | null {
  if (typeof name !== 'string' || !(NAMES as readonly string[]).includes(name)) {
    return null;
  }
  if (result !== 'pass' && result !== 'reject' && result !== 'error') {
    return null;
  }
  if (result === 'pass' ? code !== null : typeof code !== 'string' || !(CODES as readonly string[]).includes(code)) {
    return null;
  }
  if (typeof numbers !== 'object' || numbers === null || Object.getPrototypeOf(numbers) !== Object.prototype) {
    return null;
  }
  const copy: Record<string, number | string> = {};
  for (const k of Reflect.ownKeys(numbers)) {
    const d = Object.getOwnPropertyDescriptor(numbers, k);
    if (typeof k !== 'string' || d === undefined || !('value' in d) || d.enumerable !== true) {
      return null;
    }
    const v: unknown = d.value;
    if (!(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) {
      return null;
    }
    copy[k] = v;
  }
  const out: CheckResult = { name: name as SafetyCheck, result: result as CheckResult['result'], code: code as RejectCode | null, numbers: copy };
  try {
    assertNoAddress(out, [], 'safety-check');
  } catch {
    return null;
  }
  return out;
}

describe('checkResult on random arguments (s.18.1)', () => {
  it('exactly the input (numbers copied) when the oracle says valid, else the internal error {} of that name; never a throw', () => {
    let valid = 0;
    let refused = 0;
    fc.assert(
      fc.property(nameArb, resultArb, codeArb, numbersArb, (name, result, code, numbers) => {
        let r: CheckResult | undefined;
        assert.doesNotThrow(() => {
          r = checkResult(name as SafetyCheck, result as 'pass', code as RejectCode | null, numbers as Readonly<Record<string, number | string>>);
        });
        assert.ok(r !== undefined);
        wellFormed(r);
        const want = expected(name, result, code, numbers);
        if (want !== null) {
          valid += 1;
          assert.deepEqual(r, want);
          assert.notEqual(r.numbers, numbers, 'numbers are a copy (R3)');
          assert.ok(!Object.isFrozen(numbers), "the caller's object is not frozen in place (R3)");
        } else {
          refused += 1;
          assert.equal(r.result, 'error');
          assert.equal(r.code, 'internal');
          assert.deepEqual(r.numbers, {}, 'R2');
          if (typeof name === 'string' && (NAMES as readonly string[]).includes(name)) {
            assert.equal(r.name, name, 'the internal error of that name');
          } else {
            assert.notEqual(r.name, name, 'R1: never the bad name');
          }
        }
      }),
    );
    assert.ok(valid >= 100 && refused >= 100, `both paths reached: ${valid} valid, ${refused} refused`);
  });
});

// ---------------------------------------------------------------- metadataCheck

const factsArb: fc.Arbitrary<unknown> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      program: fc.constantFrom('spl', 'token-2022'),
      pointer: fc.constantFrom('none', 'self-none', 'self-set', 'other'),
      metadata: fc.constantFrom('none', 'ok', 'update-set', 'other-mint'),
    }).map(({ program, pointer, metadata }) => {
      const extensions: unknown[] = [];
      if (program === 'token-2022' && pointer !== 'none') {
        extensions.push({ type: 18, at: 166, length: 64, value: { kind: 'metadata-pointer', authority: pointer === 'self-set' ? 'set' : 'none', target: pointer === 'other' ? 'other' : 'self' } });
      }
      if (program === 'token-2022' && metadata !== 'none') {
        extensions.push({
          type: 19,
          at: 234,
          length: 153,
          value: { kind: 'token-metadata', updateAuthority: metadata === 'update-set' ? 'set' : 'none', mint: metadata === 'other-mint' ? 'other' : 'self', nameBytes: 3, symbolBytes: 3, uriBytes: 67, extraPairs: 0 },
        });
      }
      return { program, bytes: program === 'spl' ? 82 : 391, supply: 1_000_000_000_000_000n, decimals: 6, mintAuthority: 'none', freezeAuthority: 'none', extensions };
    }),
  },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(null, 42, 'facts', [], { program: 'SPL' }, { program: null }) },
);
const readArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 2, arbitrary: fc.constant('absent') },
  { weight: 4, arbitrary: fc.record({ ok: fc.constant(true), isMutable: fc.boolean(), creators: fc.integer({ min: 0, max: 5 }), isMutableAt: fc.integer({ min: 323, max: 527 }) }) },
  { weight: 3, arbitrary: fc.record({ ok: fc.constant(false), why: fc.constantFrom('owner', 'layout', 'mint-differs'), at: fc.constantFrom(null, 0, 33, 65, 323) }) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(null, 'ABSENT', 42, {}, { ok: 'true' }, { ok: true, isMutable: 0, creators: 0, isMutableAt: 323 }, { ok: false, why: 'nope', at: null }) },
);

describe('metadataCheck on random facts and reads (s.18.5)', () => {
  it('never a throw, one frozen metadata result, and a pass only in the two passing rows', () => {
    let passes = 0;
    fc.assert(
      fc.property(factsArb, readArb, (f, m) => {
        let r: CheckResult | undefined;
        assert.doesNotThrow(() => {
          r = metadataCheck(f as MintFacts, m as MetaplexRead);
        });
        assert.ok(r !== undefined && r !== null, 'always one result');
        wellFormed(r);
        assert.equal(r.name, 'metadata');
        const program = typeof f === 'object' && f !== null ? (f as { program?: unknown }).program : undefined;
        if (r.result === 'pass') {
          passes += 1;
          if (program === 'token-2022') {
            const own = inMintMetadataCheck(f as MintFacts);
            assert.ok(own !== null && own.result === 'pass' && m === 'absent', `a Token-2022 pass only with an in-mint pass and nothing at the PDA: ${show(m)}`);
            assert.deepEqual(r, own);
          } else {
            assert.equal(program, 'spl');
            assert.ok(typeof m === 'object' && m !== null && (m as { ok?: unknown }).ok === true && (m as { isMutable?: unknown }).isMutable === false, `an SPL pass only on an ok, immutable parse: ${show(m)}`);
            assert.deepEqual(r, { name: 'metadata', result: 'pass', code: null, numbers: { source: 'metaplex' } });
          }
        }
        if (program === 'spl' && m === 'absent') {
          assert.deepEqual(r, { name: 'metadata', result: 'reject', code: 'metadata-unreadable', numbers: { why: 'absent', source: 'metaplex' } });
        }
        if (program === 'spl' && typeof m === 'object' && m !== null && (m as { ok?: unknown }).ok === true && (m as { isMutable?: unknown }).isMutable === true) {
          assert.deepEqual(r, { name: 'metadata', result: 'reject', code: 'metadata-mutable', numbers: { source: 'metaplex', mutable: 1 } });
        }
        if (program !== 'spl' && program !== 'token-2022') {
          assert.deepEqual(r, { name: 'metadata', result: 'error', code: 'internal', numbers: {} }, 'any other input');
        }
      }),
    );
    assert.ok(passes >= 50, `the passing rows were reached: ${passes}`);
  });
});
