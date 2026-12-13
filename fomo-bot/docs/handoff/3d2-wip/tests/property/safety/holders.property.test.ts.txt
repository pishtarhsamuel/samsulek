// Property tests of safety/holders.ts and policy.ts's holderChecks, step 3d-2 (PHASE3_DESIGN s.17.1, s.17.3's 'holders'
// and 'creator' rows, s.17.4, s.17.7's 3d-2 row, and the main session's clarifications 1 to 5). Written from the
// contract before reading the code (D14). On random synthetic worlds (SPL Token and Token-2022, up to 32 accounts of
// up to 20 owners, the pool and the creator among them, zero amounts, repeated pubkeys, sums off by a little, any
// slots): (1) holdersOf equals holder-ref.ts's independent bigint reference exactly (ceil by owner over the total
// supply, the excluded owner left out, the creator summed even when excluded); (2) its outcome does not depend on the
// order of the accounts nor on which Token-2022 answer holds an account; (3) it never throws on hostile input (a field
// replaced by anything, a throwing getter, a throwing proxy, at every level) and always returns a frozen outcome of the
// contract's shape; (4) holderChecks never throws on any outcome and any limits, and every CheckResult is frozen, of
// the table's codes, numbers only, and passes assertNoAddress; (5) holderChecks equals the reference on real outcomes;
// (6) holderQueries on random mints is exact and passes checkProgramQuery, and never throws. fast-check prints the
// seed and the shrunk case on failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { KeyedAccount } from '../../../src/chain/decode.ts';
import { checkProgramQuery, type ChainResult, type ProgramQuery } from '../../../src/chain/rpc.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import { holderQueries, holdersOf, type HoldersInput, type HoldersOutcome } from '../../../src/safety/holders.ts';
import { holderChecks, type CheckResult } from '../../../src/safety/policy.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import {
  CREATOR,
  I63_MAX,
  MINT,
  POOL,
  SPL_ID,
  T22_ID,
  U64_MAX,
  accountKey,
  holderFailure,
  FAILURE_KINDS,
  ownerKey,
  throwingAt,
  throwingProxy,
  world,
  type Holding,
  type World,
} from '../../unit/safety/holder-fixtures.ts';
import { CREATOR_INTERNAL, HOLDERS_INTERNAL, refHolderChecks, refHoldersOf } from '../../unit/safety/holder-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
  } catch {
    return typeof v;
  }
};

// ---------------------------------------------------------------- random worlds

const OWNERS: readonly Address[] = [POOL, CREATOR, ...Array.from({ length: 18 }, (_v, i) => ownerKey(i))];
const KEYS: readonly Address[] = Array.from({ length: 64 }, (_v, i) => accountKey(i));
const T22_SPACES: readonly number[] = [165, 166, 170, 174, 175, 182];
const EXTENDED: readonly number[] = [166, 170, 174, 175, 182];
const CREATORS: readonly (Address | null)[] = [null, CREATOR, POOL, ownerKey(0)];

function at<T>(list: readonly T[], i: number): T {
  const v = list[i % list.length];
  assert.ok(v !== undefined, 'an index inside the list');
  return v;
}

interface HoldingGen {
  readonly key: number;
  readonly owner: number;
  readonly amount: bigint;
  readonly space: number;
}
interface WorldGen {
  readonly program: TokenProgram;
  readonly holdings: readonly HoldingGen[];
  readonly creator: number;
  readonly delta: bigint;
  readonly dup: readonly [number, number] | null;
  readonly slots: readonly [bigint, bigint];
}

const amountArb = fc.oneof(
  { weight: 2, arbitrary: fc.constant(0n) },
  { weight: 4, arbitrary: fc.bigInt({ min: 1n, max: 1_000n }) },
  { weight: 3, arbitrary: fc.bigInt({ min: 1n, max: 10n ** 15n }) },
  { weight: 1, arbitrary: fc.bigInt({ min: 1n, max: U64_MAX >> 6n }) },
);
const holdingArb: fc.Arbitrary<HoldingGen> = fc.record({
  key: fc.nat({ max: KEYS.length - 1 }),
  owner: fc.nat({ max: OWNERS.length - 1 }),
  amount: amountArb,
  space: fc.nat({ max: T22_SPACES.length - 1 }),
});
const slotArb = fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: I63_MAX }));
const worldArb: fc.Arbitrary<WorldGen> = fc.record({
  program: fc.constantFrom<TokenProgram>('spl', 'token-2022'),
  holdings: fc.uniqueArray(holdingArb, { selector: (h) => h.key, maxLength: 32, size: 'max' }),
  creator: fc.nat({ max: CREATORS.length - 1 }),
  delta: fc.oneof({ weight: 8, arbitrary: fc.constant(0n) }, { weight: 1, arbitrary: fc.bigInt({ min: -2n, max: 2n }) }),
  dup: fc.option(fc.tuple(fc.nat(), fc.nat()), { freq: 8 }),
  slots: fc.tuple(slotArb, slotArb),
});

/** The holdings of a generated world: distinct pubkeys but for `dup`, which copies one pubkey onto another account. */
function holdingsOf(g: WorldGen): Holding[] {
  const hs = g.holdings.map((h): Holding => {
    const space = g.program === 'spl' ? 165 : at(T22_SPACES, h.space);
    return { owner: at(OWNERS, h.owner), amount: h.amount, pubkey: at(KEYS, h.key), space, query: space === 165 ? 1 : 2 };
  });
  if (g.dup !== null && hs.length >= 2) {
    const i = g.dup[0] % hs.length;
    const j = (i + 1 + (g.dup[1] % (hs.length - 1))) % hs.length;
    hs[j] = { ...at(hs, j), pubkey: at(KEYS, at(g.holdings, i).key) };
  }
  return hs;
}

/** The world (supply = the sum + delta, at least 1) for holdersOf and for the reference. */
function worldOf(g: WorldGen, hs: readonly Holding[] = holdingsOf(g)): World {
  let sum = 0n;
  for (const h of hs) {
    sum += h.amount;
  }
  const supply = sum + g.delta >= 1n ? sum + g.delta : 1n;
  return world({ program: g.program, holdings: hs, supply, creator: at(CREATORS, g.creator), slots: g.slots });
}

function run(input: unknown): HoldersOutcome {
  let o: HoldersOutcome | undefined;
  assert.doesNotThrow(() => {
    o = holdersOf(input as HoldersInput);
  });
  assert.ok(o !== undefined);
  return o;
}

// ---------------------------------------------------------------- the outcome's shape (s.17.1; clarifications 2 and 5)

const OUTCOME_CODES = ['holders-too-many', 'holders-sum-mismatch', 'stale-read', 'read-failed', 'internal'];
const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isBps = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000;

/** A frozen outcome of the contract's shape, whatever the input was. */
function wellFormed(o: HoldersOutcome): void {
  assert.ok(typeof o === 'object' && o !== null && Object.isFrozen(o), 'a frozen outcome');
  if (o.ok) {
    assert.deepEqual(Object.keys(o).sort(), ['holders', 'ok', 'stats']);
    const s = o.stats;
    assert.ok(Object.isFrozen(s) && Object.isFrozen(o.holders), 'stats and the list frozen');
    assert.deepEqual(Object.keys(s).sort(), ['accounts', 'creatorBps', 'excludedBps', 'largestBps', 'owners', 'queries', 'slotFrom', 'slotTo', 'top10Bps']);
    assert.ok(isCount(s.accounts) && isCount(s.owners) && (s.queries === 1 || s.queries === 2), show(s));
    assert.ok(isBps(s.excludedBps) && isBps(s.top10Bps) && isBps(s.largestBps) && (s.creatorBps === null || isBps(s.creatorBps)), show(s));
    assert.ok(s.largestBps <= s.top10Bps, 'the largest owner is inside the top 10');
    assert.ok(typeof s.slotFrom === 'bigint' && typeof s.slotTo === 'bigint' && s.slotFrom <= s.slotTo, 'slotFrom <= slotTo');
    assert.ok(o.holders.length <= s.accounts && s.owners <= o.holders.length, 'owners <= holders <= accounts');
    let previous: bigint | null = null;
    for (const h of o.holders) {
      assert.ok(Object.isFrozen(h), 'each holder frozen');
      assert.deepEqual(Object.keys(h).sort(), ['account', 'amount', 'owner', 'rank']);
      assert.ok(typeof h.amount === 'bigint' && h.amount > 0n, 'a positive amount');
      assert.ok(Number.isSafeInteger(h.rank) && h.rank >= 1 && h.rank <= s.owners, 'a rank among the owners');
      assert.ok(previous === null || h.amount <= previous, 'largest first');
      previous = h.amount;
    }
    return;
  }
  assert.equal(o.ok, false);
  assert.deepEqual(Object.keys(o).sort(), ['accounts', 'code', 'ok', 'over', 'queries', 'query', 'result']);
  assert.ok(OUTCOME_CODES.includes(o.code), o.code);
  const mismatch = o.code === 'holders-sum-mismatch';
  assert.equal(o.result, mismatch || o.code === 'holders-too-many' ? 'reject' : 'error');
  const withQuery = o.code === 'holders-too-many' || o.code === 'stale-read' || o.code === 'read-failed';
  assert.ok(withQuery ? o.query === 1 || o.query === 2 : o.query === null, `query ${String(o.query)} for ${o.code}`);
  if (mismatch) {
    assert.ok(o.over === null || typeof o.over === 'boolean');
    assert.ok(isCount(o.accounts) && (o.queries === 1 || o.queries === 2));
  } else {
    assert.deepEqual([o.over, o.accounts, o.queries], [null, null, null]);
  }
}

// ---------------------------------------------------------------- (1) the reference

describe('holdersOf equals the independent bigint reference (holder-ref.ts) on random worlds', () => {
  it('stats, holder list, mismatches: exactly the reference, and well formed', () => {
    fc.assert(
      fc.property(worldArb, (g) => {
        const w = worldOf(g);
        const o = run(w.input);
        wellFormed(o);
        assert.deepEqual(o, refHoldersOf(w.ref));
      }),
    );
  });

  it('a failed last answer of any kind, after a random query 1: the failure alone (partial reads keep nothing)', () => {
    fc.assert(
      fc.property(worldArb, fc.constantFrom(...FAILURE_KINDS), fc.boolean(), (g, kind, second) => {
        const w = worldOf(g);
        const n = w.input.program === 'spl' ? 1 : 2;
        const query = second && n === 2 ? 2 : 1;
        const answers = query === 2 ? [w.input.answers[0], holderFailure(kind)] : [holderFailure(kind)];
        const o = run({ ...w.input, answers });
        wellFormed(o);
        const code = kind === 'too-large' ? 'holders-too-many' : kind === 'stale' ? 'stale-read' : 'read-failed';
        assert.deepEqual(o, { ok: false, result: code === 'holders-too-many' ? 'reject' : 'error', code, query, over: null, accounts: null, queries: null });
      }),
    );
  });
});

// ---------------------------------------------------------------- (2) order and answer independence

describe('the outcome does not depend on the order of the accounts nor on which answer holds an account', () => {
  it('a random permutation, and for Token-2022 random accounts moved between (a) and (b) (their size changed with them)', () => {
    fc.assert(
      fc.property(
        worldArb,
        fc.array(fc.nat(), { minLength: 32, maxLength: 32 }),
        fc.array(fc.boolean(), { minLength: 32, maxLength: 32 }),
        fc.nat({ max: EXTENDED.length - 1 }),
        (g, sortKeys, flips, to) => {
          const hs = holdingsOf(g);
          const base = run(worldOf(g, hs).input);
          const order = hs.map((_h, i) => i).sort((a, b) => at(sortKeys, a) - at(sortKeys, b) || a - b);
          let moved = order.map((i) => at(hs, i));
          if (g.program === 'token-2022') {
            moved = moved.map((h, i): Holding => {
              if (!at(flips, i)) {
                return h;
              }
              return h.query === 1 ? { ...h, query: 2, space: at(EXTENDED, to) } : { ...h, query: 1, space: 165 };
            });
          }
          const other = run(worldOf(g, moved).input);
          assert.deepEqual(other, base);
        },
      ),
    );
  });
});

// ---------------------------------------------------------------- (3) never a throw on hostile input

type Hostile = { readonly kind: 'replace'; readonly value: unknown } | { readonly kind: 'getter' } | { readonly kind: 'proxy' };

const odd: fc.Arbitrary<unknown> = fc.constantFrom(MINT, POOL, SPL_ID, T22_ID, 'spl', 'token-2022', '', 0n, 1n, -1n, U64_MAX, U64_MAX + 1n, I63_MAX + 1n, 0, 1, -1, 165, 166, 72, Number.NaN, null, undefined, true, [], {}, new Uint8Array(72), new Uint8Array(71));
const hostileArb: fc.Arbitrary<Hostile> = fc.oneof(
  { weight: 4, arbitrary: fc.oneof(fc.anything(), odd).map((value): Hostile => ({ kind: 'replace', value })) },
  { weight: 1, arbitrary: fc.constant<Hostile>({ kind: 'getter' }) },
  { weight: 1, arbitrary: fc.constant<Hostile>({ kind: 'proxy' }) },
);

const INPUT_FIELDS = ['mint', 'program', 'supply', 'excludeOwner', 'creator', 'answers'];
const ANSWER_FIELDS = ['ok', 'value', 'contextSlot', 'failure', 'latencyMs', 'judged'];
const KEYED_FIELDS = ['pubkey', 'account'];
const ACCOUNT_FIELDS = ['owner', 'space', 'data', 'lamports', 'executable'];

/** `obj` with `field` replaced (null: the whole object) by the hostile value, a throwing getter or a throwing proxy. */
function spoil(obj: unknown, field: string | null, h: Hostile): unknown {
  if (field === null || typeof obj !== 'object' || obj === null) {
    return h.kind === 'replace' ? h.value : throwingProxy(typeof obj === 'object' && obj !== null ? obj : {});
  }
  if (h.kind === 'getter') {
    return throwingAt(obj, field);
  }
  return { ...obj, [field]: h.kind === 'replace' ? h.value : throwingProxy({}) };
}

/** A list with item `i` spoiled (a getter on the index, or the item replaced), or one hostile item added at the end. */
function spoilList(list: readonly unknown[], i: number, h: Hostile): unknown[] {
  const out = [...list];
  const j = i % (out.length + 1);
  if (h.kind === 'getter' && j < out.length) {
    Object.defineProperty(out, String(j), {
      enumerable: true,
      get(): never {
        throw new Error('a hostile getter');
      },
    });
    return out;
  }
  out[j] = h.kind === 'replace' ? h.value : throwingProxy({});
  return out;
}

interface Spot {
  readonly level: 'input' | 'answers' | 'answer' | 'keyed' | 'account';
  readonly field: number;
  readonly answer: number;
  readonly account: number;
}
const spotArb: fc.Arbitrary<Spot> = fc.record({
  level: fc.constantFrom<Spot['level']>('input', 'answers', 'answer', 'keyed', 'account'),
  field: fc.nat({ max: 7 }),
  answer: fc.nat({ max: 2 }),
  account: fc.nat(),
});

const fieldOf = (fields: readonly string[], i: number): string | null => fields[i] ?? null;

function hostileInput(input: HoldersInput, s: Spot, h: Hostile): unknown {
  const answers = [...input.answers] as unknown[];
  if (s.level === 'input') {
    return spoil(input, fieldOf(INPUT_FIELDS, s.field), h);
  }
  if (s.level === 'answers') {
    return { ...input, answers: spoilList(answers, s.field, h) };
  }
  const ai = s.answer % answers.length;
  const answer = answers[ai] as ChainResult<readonly KeyedAccount[]>;
  if (s.level === 'answer') {
    answers[ai] = spoil(answer, fieldOf(ANSWER_FIELDS, s.field), h);
    return { ...input, answers };
  }
  if (!answer.ok || answer.value.length === 0) {
    answers[ai] = { ...answer, value: spoilList(answer.ok ? answer.value : [], s.account, h) };
    return { ...input, answers };
  }
  const list = [...answer.value] as unknown[];
  const ki = s.account % list.length;
  const keyed = list[ki] as KeyedAccount;
  list[ki] = s.level === 'keyed' ? spoil(keyed, fieldOf(KEYED_FIELDS, s.field), h) : { ...keyed, account: spoil(keyed.account, fieldOf(ACCOUNT_FIELDS, s.field), h) };
  answers[ai] = { ...answer, value: list };
  return { ...input, answers };
}

describe('holdersOf never throws: a frozen outcome of the contract shape on any hostile input', () => {
  it('a valid world with one spot spoiled: a value replaced by anything, a throwing getter, or a throwing proxy, at every level', () => {
    fc.assert(
      fc.property(worldArb, spotArb, hostileArb, (g, s, h) => {
        wellFormed(run(hostileInput(worldOf(g).input, s, h)));
      }),
    );
  });

  it('anything at all as the input, or as its answers', () => {
    fc.assert(
      fc.property(fc.anything(), fc.array(fc.anything(), { maxLength: 3 }), (v, answers) => {
        wellFormed(run(v));
        wellFormed(run({ mint: MINT, program: 'token-2022', supply: 10n, excludeOwner: POOL, creator: null, answers }));
      }),
    );
  });
});

// ---------------------------------------------------------------- (4) holderChecks on anything

const CHECK_CODES = ['top10-high', 'creator-high', 'creator-unreadable', 'holders-sum-mismatch', 'holders-too-many', 'stale-read', 'read-failed', 'internal'];
const limitOk = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000;

function checksOf(o: unknown, limits: unknown): readonly CheckResult[] {
  let r: readonly CheckResult[] | undefined;
  assert.doesNotThrow(() => {
    r = holderChecks(o as HoldersOutcome, limits as { maxTop10ShareBps: number; maxCreatorShareBps: number });
  });
  assert.ok(r !== undefined);
  return r;
}

/** Frozen, 'holders' then maybe 'creator', the table's codes, numbers only (non-negative safe integers), no address. */
function checksWellFormed(r: readonly CheckResult[]): void {
  assert.ok(Object.isFrozen(r) && (r.length === 1 || r.length === 2), `one or two results, got ${show(r)}`);
  assert.equal(r[0]?.name, 'holders');
  if (r.length === 2) {
    assert.equal(r[1]?.name, 'creator');
    const both = r[0]?.code === 'internal' && r[1]?.code === 'internal';
    // never after a failed outcome's row; after a top10-high is the separate property below (the s.17.1 reading)
    assert.ok(r[0]?.result === 'pass' || r[0]?.code === 'top10-high' || both, "'creator' only after an ok outcome's 'holders' row (or both internal)");
  }
  for (const c of r) {
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.numbers), 'frozen');
    assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
    assert.ok(['pass', 'reject', 'error'].includes(c.result));
    assert.equal(c.code === null, c.result === 'pass', 'code null exactly on a pass');
    assert.ok(c.code === null || CHECK_CODES.includes(c.code), `a code of the table, got ${String(c.code)}`);
    for (const v of Object.values(c.numbers)) {
      assert.ok(isCount(v), `numbers only, got ${show(c.numbers)}`);
    }
    assertNoAddress(c, [], 'safety-check');
  }
  assertNoAddress(r, [], 'safety-check');
}

const STATS_FIELDS = ['accounts', 'queries', 'slotFrom', 'slotTo', 'excludedBps', 'top10Bps', 'creatorBps', 'largestBps', 'owners'];
const FAILURE_FIELDS = ['ok', 'result', 'code', 'query', 'over', 'accounts', 'queries'];
const realOutcomeArb: fc.Arbitrary<HoldersOutcome> = worldArb.map((g) => holdersOf(worldOf(g).input));
const failureOutcomeArb: fc.Arbitrary<unknown> = fc.record({
  ok: fc.constant(false),
  result: fc.constantFrom('reject', 'error', 'pass'),
  code: fc.constantFrom(...OUTCOME_CODES, 'top10-high', 'nope'),
  query: fc.constantFrom(1, 2, null, 0, 3),
  over: fc.constantFrom(true, false, null, 1),
  accounts: fc.oneof(fc.nat({ max: 30_000 }), fc.constantFrom(null, -1, 1.5, MINT)),
  queries: fc.constantFrom(1, 2, null, 3),
});
/**
 * An outcome to hand holderChecks, as a description: the hostile objects (getters, proxies) are built inside the
 * predicate, because fast-check itself reads generated values (its clone check) and a throwing proxy would throw there.
 */
type OutcomeCase = { readonly base: unknown; readonly spoilAt: { readonly f: number; readonly h: Hostile; readonly inStats: boolean } | null };
const statArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.nat({ max: 10_000 }) },
  { weight: 1, arbitrary: fc.constantFrom(null, undefined, -1, 1.5, Number.NaN, 2 ** 53, MINT, 7n, '7') },
);
/** A hand-made ok outcome: random stat values, `creatorBps` sometimes missing altogether (a hostile shape). */
const handOkArb: fc.Arbitrary<unknown> = fc
  .record(
    { accounts: statArb, queries: fc.constantFrom(1, 2, 3, 0), slotFrom: fc.constant(1n), slotTo: fc.constant(2n), excludedBps: statArb, top10Bps: statArb, creatorBps: statArb, largestBps: statArb, owners: statArb },
    { requiredKeys: ['accounts', 'queries', 'slotFrom', 'slotTo', 'excludedBps', 'top10Bps', 'largestBps', 'owners'] },
  )
  .map((stats) => ({ ok: true, stats, holders: [] }));
const outcomeArb: fc.Arbitrary<OutcomeCase> = fc.oneof(
  fc.oneof(realOutcomeArb, failureOutcomeArb, handOkArb, fc.anything()).map((base): OutcomeCase => ({ base, spoilAt: null })),
  fc
    .tuple(fc.oneof(realOutcomeArb, failureOutcomeArb), fc.nat({ max: 9 }), hostileArb, fc.boolean())
    .map(([base, f, h, inStats]): OutcomeCase => ({ base, spoilAt: { f, h, inStats } })),
);

/** A real or a hand-made outcome with one field (of the outcome or of its stats) spoiled. */
function outcomeOf(c: OutcomeCase): unknown {
  const o = c.base;
  if (c.spoilAt === null || typeof o !== 'object' || o === null) {
    return o;
  }
  const { f, h, inStats } = c.spoilAt;
  const outcome = o as Record<string, unknown>;
  if (inStats && outcome['ok'] === true) {
    return { ...outcome, stats: spoil(outcome['stats'], fieldOf(STATS_FIELDS, f), h) };
  }
  return spoil(outcome, fieldOf(FAILURE_FIELDS, f), h);
}

const goodLimitsArb = fc.record({ maxTop10ShareBps: fc.integer({ min: 0, max: 10_000 }), maxCreatorShareBps: fc.integer({ min: 0, max: 10_000 }) });
const limitValueArb: fc.Arbitrary<unknown> = fc.oneof(fc.integer({ min: 0, max: 10_000 }), fc.integer(), fc.double(), fc.anything(), fc.constantFrom(MINT, -1, 10_001, 0.5, 3_000n, '3000'));
/** Limits, tagged with how they were made: plain values (readable), anything, or hostile (built in the predicate). */
type LimitsCase = { readonly kind: 'plain' | 'anything' | 'getter' | 'proxy'; readonly limits: unknown };
const limitsArb: fc.Arbitrary<LimitsCase> = fc.oneof(
  goodLimitsArb.map((limits): LimitsCase => ({ kind: 'plain', limits })),
  fc.record({ maxTop10ShareBps: limitValueArb, maxCreatorShareBps: limitValueArb }).map((limits): LimitsCase => ({ kind: 'plain', limits })),
  fc.anything().map((limits): LimitsCase => ({ kind: 'anything', limits })),
  goodLimitsArb.map((limits): LimitsCase => ({ kind: 'getter', limits })),
  goodLimitsArb.map((limits): LimitsCase => ({ kind: 'proxy', limits })),
);

function limitsOf(c: LimitsCase): unknown {
  const l = c.limits as { maxTop10ShareBps: number; maxCreatorShareBps: number };
  return c.kind === 'getter' ? throwingAt(l, 'maxCreatorShareBps') : c.kind === 'proxy' ? throwingProxy(l) : c.limits;
}

describe('holderChecks never throws: any outcome and any limits give frozen, numbers-only CheckResults with no address', () => {
  it('outcomes real, hand-made, spoiled (address strings and throwing getters included) or anything; limits likewise', () => {
    fc.assert(
      fc.property(outcomeArb, limitsArb, (oc, lc) => {
        const o = outcomeOf(oc);
        const limits = limitsOf(lc);
        const kind = lc.kind === 'getter' || lc.kind === 'proxy' ? 'hostile' : lc.kind;
        const r = checksOf(o, limits);
        checksWellFormed(r);
        const object = typeof limits === 'object' && limits !== null;
        if (kind !== 'hostile' && object) {
          // readable limits with a bad value: both checks internal, whatever the outcome (clarification 3)
          const l = limits as Record<string, unknown>;
          if (!(limitOk(l['maxTop10ShareBps']) && limitOk(l['maxCreatorShareBps']))) {
            assert.deepEqual(r, [HOLDERS_INTERNAL, CREATOR_INTERNAL]);
          }
        } else if (kind === 'hostile' || !object) {
          assert.ok(r.every((c) => c.result === 'error' && c.code === 'internal'), 'hostile limits, or limits that are no object, pass nothing');
        }
      }),
    );
  });

  it('hand-made ok outcomes (random stat values, creatorBps sometimes missing) with good limits: numbers only, no address', () => {
    fc.assert(
      fc.property(handOkArb, goodLimitsArb, (o, limits) => {
        checksWellFormed(checksOf(o, limits));
      }),
    );
  });
});

// ---------------------------------------------------------------- (5) holderChecks against the reference

describe('holderChecks equals the reference on real outcomes and random limits (s.17.3, s.17.4; P32)', () => {
  it('good limits from 0 to 10,000: the table row by row; bad limits: both internal', () => {
    fc.assert(
      fc.property(worldArb, goodLimitsArb, fc.option(fc.oneof(fc.integer({ max: -1 }), fc.integer({ min: 10_001 })), { freq: 5 }), (g, limits, bad) => {
        const w = worldOf(g);
        const o = holdersOf(w.input);
        const used = bad === null ? limits : { ...limits, maxCreatorShareBps: bad };
        const r = checksOf(o, used);
        checksWellFormed(r);
        // row by row; whether a 'creator' row follows a top10-high is the next property's matter
        refHolderChecks(refHoldersOf(w.ref), used).forEach((row, i) => {
          assert.deepEqual(r[i], row);
        });
      }),
    );
  });

  it("no 'creator' row unless the 'holders' row passed (s.17.1 'when the holders passed', s.17.7): the reference's row count", () => {
    fc.assert(
      fc.property(worldArb, goodLimitsArb, (g, limits) => {
        const w = worldOf(g);
        assert.equal(checksOf(holdersOf(w.input), limits).length, refHolderChecks(refHoldersOf(w.ref), limits).length);
      }),
    );
  });

  it('a limit just above the share passes and one equal to it rejects (top 10 and creator, rounded-up shares)', () => {
    fc.assert(
      fc.property(worldArb, (g) => {
        const w = worldOf(g);
        const o = holdersOf(w.input);
        if (!o.ok) {
          return;
        }
        const t = o.stats.top10Bps;
        if (t < 10_000) {
          assert.equal(checksOf(o, { maxTop10ShareBps: t + 1, maxCreatorShareBps: 10_000 })[0]?.result, 'pass');
        }
        assert.equal(checksOf(o, { maxTop10ShareBps: t, maxCreatorShareBps: 10_000 })[0]?.code, 'top10-high');
        const c = o.stats.creatorBps;
        if (c !== null && t < 10_000) {
          assert.equal(checksOf(o, { maxTop10ShareBps: 10_000, maxCreatorShareBps: c })[1]?.code, 'creator-high');
          if (c < 10_000) {
            assert.equal(checksOf(o, { maxTop10ShareBps: 10_000, maxCreatorShareBps: c + 1 })[1]?.result, 'pass');
          }
        }
      }),
    );
  });
});

// ---------------------------------------------------------------- (6) holderQueries

const sized = (program: Address, bytes: Uint8Array): ProgramQuery => ({ program, dataSize: 165, slice: { offset: 0, length: 72 }, memcmp: [{ offset: 0, bytes }] });
const extended = (bytes: Uint8Array): ProgramQuery => ({
  program: T22_ID,
  minBytes: 166,
  slice: { offset: 0, length: 72 },
  memcmp: [
    { offset: 0, bytes },
    { offset: 165, bytes: Uint8Array.of(2) },
  ],
});

describe('holderQueries on random mints: exact, through checkProgramQuery, never a throw', () => {
  it('any 32 bytes as the mint: the exact queries, each unchanged by checkProgramQuery', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constantFrom<TokenProgram>('spl', 'token-2022'), (bytes, program) => {
        const qs = holderQueries(address(base58Of(bytes)), program);
        assert.deepEqual(qs, program === 'spl' ? [sized(SPL_ID, bytes)] : [sized(T22_ID, bytes), extended(bytes)]);
        for (const q of qs ?? []) {
          assert.deepEqual(checkProgramQuery(q), q);
        }
      }),
    );
  });

  it('any text or value as the mint or the program: null unless a canonical 32-byte address and a token program', () => {
    const text = fc.oneof(fc.string({ maxLength: 50 }), fc.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{30,46}$/));
    fc.assert(
      fc.property(fc.oneof(text, fc.anything()), fc.oneof(fc.constantFrom('spl', 'token-2022'), fc.anything()), (m, p) => {
        let qs: readonly ProgramQuery[] | null | undefined;
        assert.doesNotThrow(() => {
          qs = holderQueries(m as Address, p as TokenProgram);
        });
        const bytes = typeof m === 'string' ? base58Exact(m, 32) : null;
        if (bytes === null || (p !== 'spl' && p !== 'token-2022')) {
          assert.equal(qs, null);
        } else {
          assert.deepEqual(qs, p === 'spl' ? [sized(SPL_ID, bytes)] : [sized(T22_ID, bytes), extended(bytes)]);
        }
      }),
    );
  });
});
