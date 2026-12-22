// safety/policy.ts, step 3d-2: holderChecks and the s.3 types policy.ts exports (PHASE3_DESIGN s.17.1, s.17.3's table
// rows 'holders' and 'creator', s.17.4 "holderChecks", s.17.6's "a creator dump", s.17.7's 3d-2 row, s.17.8 P31, P32,
// and the main session's clarifications 2 and 3). Written from the contract before reading the code (D14). Outcomes
// are built by hand for every row of the table and every edge, and end to end from holdersOf on synthetic worlds
// (holder-fixtures.ts). Readings of points the contract leaves open (each named where it is tested):
// - 'creator' follows only a PASSING 'holders' (s.17.1 "then 'creator' when the holders passed", s.17.7 "the creator
//   check absent after a failed holders check"): a top10-high gives one result;
// - "a throwing getter anywhere gives one 'holders' error internal" includes a getter on the limits object;
// - a failed outcome "fits the table" only with its code's result, `query` 1 or 2 where the table has it, and for a
//   mismatch `accounts` a count, `queries` 1 or 2 and `over` a boolean or null.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import { holdersOf, type HolderStats, type HoldersOutcome } from '../../../src/safety/holders.ts';
import { failureWord, holderChecks, type CheckResult, type RejectCode, type SafetyCheck, type SafetyLimits } from '../../../src/safety/policy.ts';
import { CREATOR, FAILURE_KINDS, MINT, POOL, PUMP_SUPPLY, holderFailure, ownerKey, throwingAt, throwingProxy, withInput, world, type Holding } from './holder-fixtures.ts';
import { CREATOR_INTERNAL, HOLDERS_INTERNAL, refHolderChecks, refHoldersOf, type RefCheck } from './holder-ref.ts';

type Limits = Pick<SafetyLimits, 'maxTop10ShareBps' | 'maxCreatorShareBps'>;

// ---------------------------------------------------------------- the types (s.3, s.17.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const SAFETY_CHECKS = ['deploy', 'venue', 'token-program', 'extensions', 'authorities', 'metadata', 'mayhem', 'age', 'liquidity', 'holders', 'creator', 'cost-rule', 'sell-probe'] as const;
const REJECT_CODES = [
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
] as const;
interface ContractCheckResult {
  readonly name: SafetyCheck;
  readonly result: 'pass' | 'reject' | 'error';
  readonly code: RejectCode | null;
  readonly numbers: Readonly<Record<string, number | string>>;
}
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<SafetyCheck, (typeof SAFETY_CHECKS)[number]>,
  true satisfies Same<RejectCode, (typeof REJECT_CODES)[number]>,
  true satisfies Same<CheckResult, ContractCheckResult>,
  true satisfies Same<SafetyLimits, Tunables['safety']>,
  true satisfies Same<Parameters<typeof holderChecks>, [HoldersOutcome, Limits]>,
  true satisfies Same<ReturnType<typeof holderChecks>, readonly CheckResult[]>,
];

describe('the s.3 types policy.ts exports (pinned by tsc: SafetyCheck, RejectCode, CheckResult, SafetyLimits)', () => {
  it('13 checks, 37 codes, each once', () => {
    assert.equal(TYPES_PINNED.length, 6);
    assert.equal(new Set(SAFETY_CHECKS).size, 13);
    assert.equal(new Set(REJECT_CODES).size, 37);
  });
});

describe("failureWord: the client's own words only (C87, s.21.20 point 12)", () => {
  it('each kind of ChainFailure is its own word', () => {
    assert.equal(FAILURE_KINDS.length, 16);
    assert.deepEqual(FAILURE_KINDS.map((k) => failureWord(k)), [...FAILURE_KINDS]);
  });

  it('anything else is unknown, however near or short: the text is never handed on (P: any string, a cut one)', () => {
    for (const x of ['', 'x', 'TIMEOUT', 'timeout ', 'time', 'constructor', '__proto__', 'a transport bug', 42, 0n, null, undefined, {}, ['timeout'], Symbol('timeout'), throwingProxy({})]) {
      assert.equal(failureWord(x), 'unknown');
    }
  });
});

// ---------------------------------------------------------------- helpers

const LIMITS: Limits = Object.freeze({ maxTop10ShareBps: 3_000, maxCreatorShareBps: 500 });

/** holderChecks, asserted never to throw, frozen all the way down, and free of addresses (s.17.3). */
function checks(o: unknown, ...rest: [] | [unknown]): readonly CheckResult[] {
  const limits = rest.length === 0 ? LIMITS : rest[0]; // an explicit undefined stays undefined
  let r: readonly CheckResult[] | undefined;
  assert.doesNotThrow(() => {
    r = holderChecks(o as HoldersOutcome, limits as Limits);
  });
  assert.ok(r !== undefined);
  assert.ok(Object.isFrozen(r), 'the list is frozen');
  for (const c of r) {
    assert.ok(Object.isFrozen(c), 'each CheckResult is frozen');
    assert.ok(Object.isFrozen(c.numbers), 'its numbers are frozen');
    assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
    assert.equal(c.code === null, c.result === 'pass', 'code null exactly on a pass');
    assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'), `the address scan refused ${show(c)}`);
  }
  return r;
}

const show = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));

const okOutcome = (s: Partial<Record<keyof HolderStats, unknown>> = {}): HoldersOutcome =>
  Object.freeze({
    ok: true,
    stats: Object.freeze({ accounts: 42, queries: 2, slotFrom: 100n, slotTo: 101n, excludedBps: 7_000, top10Bps: 1_500, creatorBps: 200, largestBps: 600, owners: 30, ...s }),
    holders: Object.freeze([]),
  }) as unknown as HoldersOutcome;

const failed = (f: Record<string, unknown>): HoldersOutcome =>
  Object.freeze({ ok: false, result: 'reject', code: 'holders-sum-mismatch', query: null, over: null, accounts: null, queries: null, ...f }) as unknown as HoldersOutcome;

const pass = (numbers: Record<string, number>): RefCheck => ({ name: 'holders', result: 'pass', code: null, numbers });
const HOLDERS_PASS_DEFAULT = pass({ accounts: 42, queries: 2, owners: 30, top10Bps: 1_500, largestBps: 600, excludedBps: 7_000, limit: 3_000 });

// ---------------------------------------------------------------- a failed outcome (s.17.3's table)

describe("holderChecks, a failed outcome: exactly one 'holders' result, the table's numbers, no 'creator' (P: the creator check after a failure)", () => {
  it('holders-sum-mismatch: { accounts, queries, over: 1 or 0 }, `over` left out for a pubkey seen twice', () => {
    assert.deepEqual(checks(failed({ over: true, accounts: 7, queries: 2 })), [{ name: 'holders', result: 'reject', code: 'holders-sum-mismatch', numbers: { accounts: 7, queries: 2, over: 1 } }]);
    assert.deepEqual(checks(failed({ over: false, accounts: 3, queries: 1 })), [{ name: 'holders', result: 'reject', code: 'holders-sum-mismatch', numbers: { accounts: 3, queries: 1, over: 0 } }]);
    assert.deepEqual(checks(failed({ over: null, accounts: 0, queries: 2 })), [{ name: 'holders', result: 'reject', code: 'holders-sum-mismatch', numbers: { accounts: 0, queries: 2 } }]);
  });

  it('holders-too-many: a reject { query }, at query 1 and 2', () => {
    for (const query of [1, 2]) {
      assert.deepEqual(checks(failed({ code: 'holders-too-many', query })), [{ name: 'holders', result: 'reject', code: 'holders-too-many', numbers: { query } }]);
    }
  });

  it('stale-read and read-failed: an error { query }, at query 1 and 2 (P37)', () => {
    for (const code of ['stale-read', 'read-failed']) {
      for (const query of [1, 2]) {
        assert.deepEqual(checks(failed({ result: 'error', code, query })), [{ name: 'holders', result: 'error', code, numbers: { query } }]);
      }
    }
  });

  it('internal: an error {}', () => {
    assert.deepEqual(checks(failed({ result: 'error', code: 'internal' })), [HOLDERS_INTERNAL]);
  });

  it('the limits do not matter to a failed outcome (any valid pair, 0 and 10,000 included)', () => {
    for (const limits of [{ maxTop10ShareBps: 0, maxCreatorShareBps: 0 }, { maxTop10ShareBps: 10_000, maxCreatorShareBps: 10_000 }]) {
      assert.deepEqual(checks(failed({ code: 'holders-too-many', query: 2 }), limits), [{ name: 'holders', result: 'reject', code: 'holders-too-many', numbers: { query: 2 } }]);
    }
  });

  it("a failed outcome that does not fit the table is one 'holders' error internal (clarification 3)", () => {
    const misfits: Record<string, unknown>[] = [
      { result: 'error', over: true, accounts: 3, queries: 1 }, // a mismatch with result 'error'
      { code: 'holders-too-many', query: null }, // too-many with query null
      { code: 'holders-too-many', query: 3 },
      { code: 'holders-too-many', result: 'error', query: 1 },
      { code: 'stale-read', result: 'reject', query: 1 },
      { code: 'read-failed', result: 'error', query: null },
      { code: 'read-failed', result: 'error', query: 0 },
      { code: 'stale-read', result: 'error', query: '1' },
      { code: 'top10-high', result: 'reject' }, // a RejectCode no outcome has
      { code: 'nope', result: 'error' },
      { code: undefined },
      { over: true, accounts: null, queries: 1 }, // a mismatch without its counts
      { over: true, accounts: 3, queries: null },
      { over: true, accounts: 3, queries: 3 },
      { over: 'yes', accounts: 3, queries: 1 },
      { over: true, accounts: '3', queries: 1 },
      { result: 'pass', over: true, accounts: 3, queries: 1 },
    ];
    for (const f of misfits) {
      assert.deepEqual(checks(failed(f)), [HOLDERS_INTERNAL], JSON.stringify(f));
    }
  });

  it('a mismatch whose account count is not a count (negative, fractional) does not fit the table either', () => {
    for (const accounts of [-1, 1.5, Number.NaN, 2 ** 53]) {
      assert.deepEqual(checks(failed({ over: true, accounts, queries: 1 })), [HOLDERS_INTERNAL], String(accounts));
    }
  });
});

// ---------------------------------------------------------------- an ok outcome

describe("holderChecks, an ok outcome: 'holders' on the rounded-up top 10 UNDER its limit, then 'creator' (P32; P: `<=`, the top-10 limit for the creator)", () => {
  it('a pass of both, with the table numbers (limit = maxTop10ShareBps, then maxCreatorShareBps)', () => {
    assert.deepEqual(checks(okOutcome()), [HOLDERS_PASS_DEFAULT, { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 200, limit: 500 } }]);
  });

  it('top 10: at the limit rejects top10-high { accounts, top10Bps, limit }; one bps under passes (P: `<=`)', () => {
    // the 'holders' row only: whether a 'creator' row follows a top10-high is the next test's
    assert.deepEqual(checks(okOutcome({ top10Bps: 3_000 }))[0], { name: 'holders', result: 'reject', code: 'top10-high', numbers: { accounts: 42, top10Bps: 3_000, limit: 3_000 } });
    assert.deepEqual(checks(okOutcome({ top10Bps: 3_001 }))[0], { name: 'holders', result: 'reject', code: 'top10-high', numbers: { accounts: 42, top10Bps: 3_001, limit: 3_000 } });
    assert.deepEqual(checks(okOutcome({ top10Bps: 2_999 }))[0], pass({ accounts: 42, queries: 2, owners: 30, top10Bps: 2_999, largestBps: 600, excludedBps: 7_000, limit: 3_000 }));
  });

  it("no 'creator' result after a top10-high (s.17.1 'when the holders passed'; s.17.7)", () => {
    assert.equal(checks(okOutcome({ top10Bps: 9_000, creatorBps: 9_000 })).length, 1);
    assert.equal(checks(okOutcome({ top10Bps: 3_000, creatorBps: null })).length, 1);
    assert.equal(checks(okOutcome({ top10Bps: 3_000, creatorBps: 200 })).length, 1);
  });

  it('creator: at the limit rejects creator-high { creatorBps, limit }; one bps under passes (P: `<=`)', () => {
    assert.deepEqual(checks(okOutcome({ creatorBps: 500 }))[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 500, limit: 500 } });
    assert.deepEqual(checks(okOutcome({ creatorBps: 501 }))[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 501, limit: 500 } });
    assert.deepEqual(checks(okOutcome({ creatorBps: 499 }))[1], { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 499, limit: 500 } });
    assert.deepEqual(checks(okOutcome({ creatorBps: 0 }))[1], { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 0, limit: 500 } });
  });

  it('creatorBps null is creator-unreadable {} (C31: a zero key always rejects)', () => {
    assert.deepEqual(checks(okOutcome({ creatorBps: null })), [HOLDERS_PASS_DEFAULT, { name: 'creator', result: 'reject', code: 'creator-unreadable', numbers: {} }]);
  });

  it("each check reads its own limit (P: the top-10 limit used for the creator, or the creator's for the top 10)", () => {
    // with the top-10 limit (3,000), 1,000 would pass the creator check
    assert.deepEqual(checks(okOutcome({ creatorBps: 1_000 }))[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 1_000, limit: 500 } });
    // with the creator limit (500), 1,000 would fail the top 10
    assert.equal(checks(okOutcome({ top10Bps: 1_000 }))[0]?.result, 'pass');
    // a creator limit above the top-10 one: 1,500 passes the creator check at 2,000, though 1,500 >= 1,000
    const swapped = { maxTop10ShareBps: 1_000, maxCreatorShareBps: 2_000 };
    assert.deepEqual(checks(okOutcome({ top10Bps: 900, creatorBps: 1_500 }), swapped)[1], { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 1_500, limit: 2_000 } });
  });

  it('a limit of 0 rejects every token (P32): top 10 of 0 at 0 is top10-high; creator 0 at 0 is creator-high', () => {
    assert.deepEqual(checks(okOutcome({ top10Bps: 0 }), { maxTop10ShareBps: 0, maxCreatorShareBps: 500 })[0]?.code, 'top10-high');
    assert.deepEqual(checks(okOutcome({ creatorBps: 0 }), { maxTop10ShareBps: 3_000, maxCreatorShareBps: 0 })[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 0, limit: 0 } });
  });

  it('the limit 10,000 is a limit: 10,000 rejects, 9,999 passes', () => {
    const top = { maxTop10ShareBps: 10_000, maxCreatorShareBps: 10_000 };
    assert.equal(checks(okOutcome({ top10Bps: 10_000 }), top)[0]?.code, 'top10-high');
    assert.equal(checks(okOutcome({ top10Bps: 9_999, creatorBps: 9_999 }), top).map((c) => c.result).join(), 'pass,pass');
    assert.equal(checks(okOutcome({ top10Bps: 9_999, creatorBps: 10_000 }), top)[1]?.code, 'creator-high');
  });

  it("the whole `safety` group is accepted as the limits (3e passes tunables.safety), its two values used", () => {
    assert.deepEqual(checks(okOutcome(), DEFAULT_TUNABLES.safety), [HOLDERS_PASS_DEFAULT, { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 200, limit: 500 } }]);
    assert.equal(DEFAULT_TUNABLES.safety.maxTop10ShareBps, 3_000);
    assert.equal(DEFAULT_TUNABLES.safety.maxCreatorShareBps, 500);
  });

  it("an ok outcome whose stats are not non-negative safe integers is one 'holders' error internal (clarification 3)", () => {
    const bad: Partial<Record<keyof HolderStats, unknown>>[] = [];
    for (const name of ['accounts', 'queries', 'owners', 'top10Bps', 'largestBps', 'excludedBps'] as const) {
      for (const v of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '7', 7n, null, undefined]) {
        bad.push({ [name]: v });
      }
    }
    for (const v of [-1, 0.5, Number.NaN, 2 ** 53, '7', 7n]) {
      bad.push({ creatorBps: v });
    }
    for (const s of bad) {
      assert.deepEqual(checks(okOutcome(s)), [HOLDERS_INTERNAL], String(Object.entries(s)[0]));
    }
  });

  it("an ok outcome whose creatorBps is undefined (neither null nor a count) is one 'holders' error internal, not a creator row", () => {
    assert.deepEqual(checks(okOutcome({ creatorBps: undefined })), [HOLDERS_INTERNAL]);
  });

  it('an ok outcome with an address string where a number belongs is internal, and no CheckResult carries it', () => {
    for (const name of ['accounts', 'top10Bps', 'creatorBps', 'owners'] as const) {
      assert.deepEqual(checks(okOutcome({ [name]: MINT })), [HOLDERS_INTERNAL], name);
    }
  });
});

// ---------------------------------------------------------------- the limits (s.17.4; clarification 3)

describe('holderChecks, limits that are not safe integers from 0 to 10,000: both checks internal, whatever the outcome', () => {
  const BAD = [-1, 10_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, '3000', 3_000n, null, undefined, {}];
  const OUTCOMES: readonly unknown[] = [okOutcome(), failed({ result: 'error', code: 'stale-read', query: 1 }), failed({ code: 'nope' }), null, throwingProxy({})];

  it('a bad maxTop10ShareBps or maxCreatorShareBps gives [holders internal, creator internal]', () => {
    for (const v of BAD) {
      for (const o of OUTCOMES) {
        assert.deepEqual(checks(o, { maxTop10ShareBps: v, maxCreatorShareBps: 500 }), [HOLDERS_INTERNAL, CREATOR_INTERNAL], `top10 ${String(v)}`);
        assert.deepEqual(checks(o, { maxTop10ShareBps: 3_000, maxCreatorShareBps: v }), [HOLDERS_INTERNAL, CREATOR_INTERNAL], `creator ${String(v)}`);
      }
    }
  });

  it('a missing limit is a bad limit', () => {
    assert.deepEqual(checks(okOutcome(), { maxTop10ShareBps: 3_000 }), [HOLDERS_INTERNAL, CREATOR_INTERNAL]);
    assert.deepEqual(checks(okOutcome(), { maxCreatorShareBps: 500 }), [HOLDERS_INTERNAL, CREATOR_INTERNAL]);
    assert.deepEqual(checks(okOutcome(), {}), [HOLDERS_INTERNAL, CREATOR_INTERNAL]);
  });

  it('0 and 10,000 are good limits (the bounds of holderChecks, wider than caps.ts)', () => {
    assert.equal(checks(okOutcome({ top10Bps: 0, creatorBps: 0 }), { maxTop10ShareBps: 10_000, maxCreatorShareBps: 10_000 }).map((c) => c.result).join(), 'pass,pass');
    assert.equal(checks(okOutcome(), { maxTop10ShareBps: 0, maxCreatorShareBps: 0 })[0]?.code, 'top10-high');
  });
});

// ---------------------------------------------------------------- never a throw (s.17.1; clarification 3)

describe("holderChecks never throws: a throwing getter anywhere is one 'holders' error internal", () => {
  it('the outcome: not an object, a throwing proxy, a throwing getter on any field', () => {
    for (const o of [null, undefined, 42, 'x', [], throwingProxy(okOutcome()), throwingProxy(failed({}))]) {
      assert.deepEqual(checks(o), [HOLDERS_INTERNAL], typeof o);
    }
    // (the holder list is not read by holderChecks, which judges the stats only: a getter there need not fire)
    for (const name of ['ok', 'stats']) {
      assert.deepEqual(checks(throwingAt(okOutcome(), name)), [HOLDERS_INTERNAL], name);
    }
    for (const name of ['ok', 'result', 'code', 'query', 'over', 'accounts', 'queries']) {
      assert.deepEqual(checks(throwingAt(failed({ over: true, accounts: 3, queries: 1 }), name)), [HOLDERS_INTERNAL], name);
    }
  });

  it("a throwing getter in the stats, the creator's included (no 'holders' pass is kept when a later read throws)", () => {
    const o = okOutcome();
    for (const name of ['accounts', 'queries', 'owners', 'top10Bps', 'largestBps', 'excludedBps', 'creatorBps']) {
      const hostile = { ...o, stats: throwingAt(o.ok ? o.stats : ({} as HolderStats), name) };
      assert.deepEqual(checks(hostile), [HOLDERS_INTERNAL], name);
    }
  });

  it('a throwing getter or proxy in the limits (the reading of "anywhere")', () => {
    assert.deepEqual(checks(okOutcome(), throwingAt(LIMITS, 'maxTop10ShareBps')), [HOLDERS_INTERNAL]);
    assert.deepEqual(checks(okOutcome(), throwingAt(LIMITS, 'maxCreatorShareBps')), [HOLDERS_INTERNAL]);
    assert.deepEqual(checks(okOutcome(), throwingProxy({ ...LIMITS })), [HOLDERS_INTERNAL]);
  });

  it('limits that are not an object at all (null, a number) never throw and pass nothing', () => {
    for (const limits of [null, undefined, 3_000, 'x']) {
      const r = checks(okOutcome(), limits);
      assert.ok(r.length >= 1 && r.every((c) => c.result === 'error' && c.code === 'internal'), String(limits));
    }
  });
});

// ---------------------------------------------------------------- end to end: holdersOf into holderChecks (s.17.6)

/** A pump-like coin of 1e15: the curve (the request's pool) holds the rest, the creator `creator`, 20 owners 0.5% each. */
function pumpWorld(creatorUnits: bigint, extra: readonly Holding[] = []): ReturnType<typeof world> {
  const others = Array.from({ length: 20 }, (_v, i): Holding => ({ owner: ownerKey(200 + i), amount: 5_000_000_000_000n }));
  const held = others.reduce((a, h) => a + h.amount, 0n) + creatorUnits + extra.reduce((a, h) => a + h.amount, 0n);
  return world({ supply: PUMP_SUPPLY, holdings: [{ owner: POOL, amount: PUMP_SUPPLY - held }, { owner: CREATOR, amount: creatorUnits }, ...others, ...extra] });
}

/** The rows the reference has (a 'creator' row after a top10-high is the unit test's matter, not repeated here). */
function endToEnd(w: ReturnType<typeof world>, limits: Limits = DEFAULT_TUNABLES.safety): readonly CheckResult[] {
  const o = holdersOf(w.input);
  const r = checks(o, limits);
  const want = refHolderChecks(refHoldersOf(w.ref), limits);
  want.forEach((row, i) => {
    assert.deepEqual(r[i], row);
  });
  return r;
}

describe("end to end (s.17.6): holdersOf's outcome through holderChecks at the placeholder limits (3,000 and 500)", () => {
  it('a creator dump: the creator holding 5.01% of the supply is creator-high at a limit of 500 (501 bps)', () => {
    const r = endToEnd(pumpWorld(50_100_000_000_000n));
    assert.equal(r[0]?.result, 'pass');
    assert.deepEqual(r[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 501, limit: 500 } });
  });

  it('the creator at exactly 5.00% rejects (at the limit); at 4.99% passes; a hair under 5% rounds up to 500 and rejects', () => {
    assert.equal(endToEnd(pumpWorld(50_000_000_000_000n))[1]?.code, 'creator-high');
    assert.deepEqual(endToEnd(pumpWorld(49_900_000_000_000n))[1], { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: 499, limit: 500 } });
    assert.deepEqual(endToEnd(pumpWorld(49_999_999_999_999n))[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 500, limit: 500 } });
  });

  it('the creator split over several accounts is summed before the limit (4 x 1.3% = 5.2%)', () => {
    const split = Array.from({ length: 3 }, (): Holding => ({ owner: CREATOR, amount: 13_000_000_000_000n }));
    assert.deepEqual(endToEnd(pumpWorld(13_000_000_000_000n, split))[1], { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: 520, limit: 500 } });
  });

  it('the top 10 by owner at 30%: top10-high; the curve never counts (the curve at 89.9% passes)', () => {
    const whales = Array.from({ length: 10 }, (_v, i): Holding => ({ owner: ownerKey(300 + i), amount: 30_000_000_000_000n }));
    const r = endToEnd(world({ supply: PUMP_SUPPLY, holdings: [{ owner: POOL, amount: PUMP_SUPPLY - 300_000_000_000_000n }, ...whales] }));
    assert.deepEqual(r[0], { name: 'holders', result: 'reject', code: 'top10-high', numbers: { accounts: 11, top10Bps: 3_000, limit: 3_000 } });
    const curve = endToEnd(pumpWorld(1_000_000_000_000n));
    // 10 of the 20 owners at 0.5% each (the creator's 0.1% is 21st): 500 exactly; the curve's 89.9% is excluded
    assert.deepEqual(curve[0], pass({ accounts: 22, queries: 1, owners: 21, top10Bps: 500, largestBps: 50, excludedBps: 8_990, limit: 3_000 }));
  });

  it('the zero-key creator (null) is creator-unreadable, never a pass', () => {
    const w = pumpWorld(0n);
    const r = endToEnd({ ...w, input: withInput(w.input, { creator: null }), ref: { ...w.ref, creator: null } });
    assert.deepEqual(r[1], { name: 'creator', result: 'reject', code: 'creator-unreadable', numbers: {} });
  });

  it('a too-large holder query (s.17.6): holders-too-many { query }, a reject, never read-failed', () => {
    const w = pumpWorld(0n);
    assert.deepEqual(checks(holdersOf(withInput(w.input, { answers: [holderFailure('too-large')] }))), [{ name: 'holders', result: 'reject', code: 'holders-too-many', numbers: { query: 1 } }]);
    assert.deepEqual(checks(holdersOf(withInput(w.input, { answers: [holderFailure('stale')] }))), [{ name: 'holders', result: 'error', code: 'stale-read', numbers: { query: 1 } }]);
    assert.deepEqual(checks(holdersOf(withInput(w.input, { answers: [holderFailure('timeout')] }))), [{ name: 'holders', result: 'error', code: 'read-failed', numbers: { query: 1 } }]);
  });

  it('a sum mismatch and an internal outcome go through as their rows', () => {
    const w = pumpWorld(0n);
    assert.deepEqual(checks(holdersOf(withInput(w.input, { supply: PUMP_SUPPLY - 1n }))), [{ name: 'holders', result: 'reject', code: 'holders-sum-mismatch', numbers: { accounts: 22, queries: 1, over: 1 } }]);
    assert.deepEqual(checks(holdersOf(withInput(w.input, { mint: 'x' }))), [HOLDERS_INTERNAL]);
  });
});
