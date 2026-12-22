// The count of the vets (PHASE3_DESIGN s.21.2, s.21.8's "Vet counts", s.21.12's 3h-3 list; C78, C89, C100, C103): each
// verdict object once, its codes as keys that can hold no address, the probe's losses, and how long the vets have been
// at work. Synthetic keys only, a hand clock, no network. Written before src/app/vet-tally.ts (D14). The leak test over
// made-up verdicts is in tests/property/app/health-alerts.property.test.ts.
//
// Planted bugs and the tests that catch them:
// - the same object counted at each hand-out (P): 'one verdict object counts once ...';
// - a part left out, in another order, or taken as it is: 'the key ...', 'a part that is no short plain text ...';
// - texts of 22 characters let through, or cut to 21 (P151): 'a tag ...'; 20 at most: 'every reject code ...';
// - `:357` for any size, or whatever the token-program check said: 'tlv-malformed:header ...';
// - 299 or 301 keys: '300 keys, then other';
// - the losses of a refusal left out, or read from another check: 'lossBps and moveBps ...';
// - runningMs from the first call only, or from the newest: 'runningMs ...'.
//
// Readings (numbers go on from health-messages.test.ts's):
// - R241: a busy verdict adds its `busy:<busy>` key and no other, whatever checks it carries.
// - R242: two checks of one verdict with the same key add 1 to it ("+1 a verdict").
// - R243: a code that is no short plain text is 'odd', as a part is. A refusal without a code cannot be built; if one
//   comes it is counted as 'odd' too, never thrown at.
// - R244: a verdict the tally cannot read is handed on all the same: the count is not worth an entry's answer.
// - R245: every settle ends a wait: a verdict, a busy one, 'bad-request' and a rejection.
// - R246: with no readable clock runningMs() is null or a number from 0, never NaN, and nothing throws.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TALLY_RULES, createVetTally, type VetTally } from '../../../src/app/vet-tally.ts';
import type { SafetyService } from '../../../src/safety/cache.ts';
import { checkResult, type CheckResult, type RejectCode, type SafetyCheck } from '../../../src/safety/policy.ts';
import type { VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import { PASS_SUMMARY, mintOf, passChecks, rejectOf, verdictOf } from '../safety/vet-fixtures.ts';
import { M0, frozenDeep } from './health-fixtures.ts';

type Answer = VetVerdict | 'bad-request';
type Numbers = Readonly<Record<string, number | string>>;

const REQUEST = Object.freeze({ mint: mintOf(0), venue: 'pumpswap', pool: mintOf(1), priority: 'P1', feature: 'safety' }) as unknown as VetRequest;

/** A check by hand, whatever it holds: checkResult would refuse some of these. */
const raw = (name: SafetyCheck, result: string, code: unknown, numbers: object = {}): CheckResult => Object.freeze({ name, result, code, numbers: Object.freeze(numbers) }) as unknown as CheckResult;
/** A refusal with these checks at its end. */
const refused = (...checks: readonly CheckResult[]): VetVerdict => verdictOf({ verdict: 'reject', reason: checks[0]?.code ?? 'internal', checks: Object.freeze([...checks]) });
const one = (code: unknown, numbers: object = {}): VetVerdict => refused(raw('venue', 'error', code, numbers));

interface Bench {
  readonly tally: VetTally;
  readonly s: SafetyService;
  readonly t: { mono: unknown; fails: boolean };
  readonly asked: VetRequest[];
  readonly voided: string[];
  /** Counted as the answer of one vet. */
  readonly give: (...answers: readonly Answer[]) => Promise<void>;
  readonly codes: () => Readonly<Record<string, number>>;
}

function bench(inner?: (r: VetRequest) => Promise<Answer>): Bench {
  const t = { mono: M0 as unknown, fails: false };
  const tally = createVetTally({
    mono: {
      nowMs: () => {
        if (t.fails) {
          throw new Error('no clock');
        }
        return t.mono as number;
      },
    },
  });
  const asked: VetRequest[] = [];
  const voided: string[] = [];
  let next: Answer = 'bad-request';
  const s = tally.wrap({
    vet: (r) => {
      asked.push(r);
      return inner === undefined ? Promise.resolve(next) : inner(r);
    },
    voidVenue: (v) => void voided.push(v),
    voidAll: () => void voided.push('all'),
  });
  return {
    tally,
    s,
    t,
    asked,
    voided,
    give: async (...answers) => {
      for (const a of answers) {
        next = a;
        assert.equal(await s.vet(REQUEST), a, 'handed on as it is');
      }
    },
    codes: () => tally.counts().codes,
  };
}

/** An answer to be given later. */
function later(): { readonly promise: Promise<Answer>; readonly done: (a: Answer) => void; readonly fail: (e: unknown) => void } {
  let done: (a: Answer) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  const promise = new Promise<Answer>((res, rej) => {
    done = res;
    fail = rej;
  });
  return { promise, done, fail };
}

describe('the wrap', () => {
  it('the rules, as written, frozen; a TypeError without a clock; the tally and the service it gives are frozen', () => {
    assert.deepEqual({ ...TALLY_RULES }, { maxKeys: 300, bpsClamp: 10_000 });
    assert.ok(Object.isFrozen(TALLY_RULES));
    for (const o of [{}, { mono: null }, { mono: {} }]) {
      assert.throws(() => createVetTally(o as unknown as Parameters<typeof createVetTally>[0]), TypeError);
    }
    const { tally, s } = bench();
    assert.ok(Object.isFrozen(tally) && Object.isFrozen(s));
  });

  it('nothing counted at the start: zeroes, no code, highest null; no vet at work', () => {
    const { tally } = bench();
    assert.deepEqual(tally.counts(), { vets: 0, passed: 0, codes: {}, lossBps: { count: 0, highest: null }, moveBps: { count: 0, highest: null } });
    assert.equal(tally.runningMs(), null);
  });

  it('the request goes in and the answer comes out untouched, the same objects; voidVenue and voidAll pass through', async () => {
    const { s, asked, voided, give } = bench();
    await give(verdictOf(), 'bad-request', rejectOf());
    assert.ok(asked.length === 3 && asked.every((r) => r === REQUEST));
    s.voidVenue('pumpswap');
    s.voidAll();
    s.voidVenue('pump-curve');
    assert.deepEqual(voided, ['pumpswap', 'all', 'pump-curve']);
  });

  it("'bad-request' is no verdict: it counts nothing", async () => {
    const { tally, give } = bench();
    await give('bad-request', 'bad-request');
    assert.deepEqual([tally.counts().vets, tally.counts().codes], [0, {}]);
  });

  it('a rejection comes out as it was; a verdict that cannot be read comes out too, and the next one is counted (R244)', async () => {
    const wrong = new Error('the vet broke');
    const { s } = bench(() => Promise.reject(wrong));
    await assert.rejects(s.vet(REQUEST), (e) => e === wrong);
    const { tally, give } = bench();
    const hostile = Object.freeze(Object.defineProperty({ ...rejectOf() }, 'checks', { get: () => { throw new Error('no'); }, enumerable: true })) as unknown as VetVerdict;
    await give(hostile, one('read-failed'), Object.freeze({}) as unknown as VetVerdict, one('read-failed'));
    assert.equal(tally.counts().codes['read-failed'], 2);
  });
});

describe('what is counted', () => {
  it('one verdict object counts once, from the cache, to a joiner, or again an hour later (P); two alike count twice', async () => {
    const { tally, t, give } = bench();
    const v = rejectOf();
    await give(v, v);
    t.mono = M0 + 3_600_000;
    await give(v);
    assert.deepEqual([tally.counts().vets, tally.counts().codes], [1, { 'too-young:unseen': 1 }]);
    await give(rejectOf());
    assert.deepEqual([tally.counts().vets, tally.counts().codes], [2, { 'too-young:unseen': 2 }]);
    const same = verdictOf();
    const joined = bench(() => Promise.resolve(same));
    await Promise.all([joined.s.vet(REQUEST), joined.s.vet(REQUEST), joined.s.vet(REQUEST)]);
    assert.deepEqual([joined.tally.counts().vets, joined.tally.counts().passed], [1, 1]);
  });

  it('a pass: vets and passed, no code; the counts are frozen and an earlier one never changes', async () => {
    const { tally, give } = bench();
    await give(verdictOf());
    const first = tally.counts();
    assert.deepEqual([first.vets, first.passed, first.codes], [1, 1, {}]);
    frozenDeep(first);
    await give(verdictOf(), rejectOf());
    assert.deepEqual([first.vets, first.passed, first.codes], [1, 1, {}]);
    assert.deepEqual([tally.counts().vets, tally.counts().passed], [3, 2]);
  });

  it('a busy verdict is a vet, no pass, and only its `busy:` key (R241)', async () => {
    const { tally, give } = bench();
    for (const busy of ['queue-full', 'voided', 'voided'] as const) {
      await give(verdictOf({ verdict: 'reject', reason: 'busy', busy, checks: Object.freeze([...passChecks().slice(0, 3), checkResult('extensions', 'reject', 'tlv-malformed', { why: 'header' })]) }));
    }
    assert.deepEqual([tally.counts().vets, tally.counts().passed, tally.counts().codes], [3, 0, { 'busy:queue-full': 1, 'busy:voided': 2 }]);
  });
});

describe('the keys (s.21.8)', () => {
  it('the key is the code, then program, source, read, why, refused, type, code, mayhem that are there, in this order', async () => {
    const all: Numbers = { mayhem: 'm', code: 6_023, type: 14, refused: 'r', why: 'w', read: 'b', source: 's', program: 'p' };
    const cases: readonly (readonly [string, Numbers, string])[] = [
      ['too-young', {}, 'too-young'],
      ['too-young', { why: 'unseen', limitMs: 180_000 }, 'too-young:unseen'],
      ['read-failed', { why: 'timeout', read: 'batch' }, 'read-failed:batch:timeout'],
      ['extension-rejected', { entries: 3, type: 14 }, 'extension-rejected:14'],
      ['metadata-unreadable', { why: 'owner', source: 'metaplex' }, 'metadata-unreadable:metaplex:owner'],
      ['probe-inconclusive', { refused: 'mayhem', why: 'build', attempts: 1 }, 'probe-inconclusive:build:mayhem'],
      ['probe-inconclusive', { code: 0, why: 'sim' }, 'probe-inconclusive:sim:0'],
      ['internal', all, 'internal:p:s:b:w:r:14:6023:m'],
    ];
    for (const [code, numbers, key] of cases) {
      const { codes, give } = bench();
      await give(one(code, numbers));
      assert.deepEqual(codes(), { [key]: 1 }, key);
    }
    for (const [part, at] of [['program', 1], ['source', 2], ['read', 3], ['why', 4], ['refused', 5], ['type', 6], ['code', 7], ['mayhem', 8]] as const) {
      const { codes, give } = bench();
      const { [part]: gone, ...rest } = all as Record<string, number | string>;
      await give(one('internal', rest));
      const expected = 'internal:p:s:b:w:r:14:6023:m'.split(':').filter((_, i) => i !== at).join(':');
      assert.deepEqual(codes(), { [expected]: 1 }, `without ${part} (${String(gone)})`);
    }
  });

  it('every other number says nothing, whatever it is; checks that passed neither', async () => {
    const { codes, give } = bench();
    await give(refused(checkResult('deploy', 'pass', null, { why: 'fine' }), raw('age', 'reject', 'too-young', { ageMs: 5, bytes: 357, limitMs: 9, at: 'x', Why: 'no', whys: 'no' })));
    assert.deepEqual(codes(), { 'too-young': 1 });
  });

  it('a part that is no short plain text and no whole number from 0 to 4,294,967,295 is `odd`', async () => {
    const texts: readonly unknown[] = ['', 'Timeout', 'a b', 'a:b', 'a_b', 'a.b', 'time\n', '\u00e9', 'a'.repeat(22), 'a'.repeat(41), {}, null, true, ['a']];
    const numbers: readonly unknown[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 4_294_967_296, 14n];
    for (const v of [...texts, ...numbers]) {
      const { codes, give } = bench();
      await give(one('read-failed', { read: v, why: 'timeout' }));
      assert.deepEqual(codes(), { 'read-failed:odd:timeout': 1 }, typeof v === 'bigint' ? 'a bigint' : JSON.stringify(v) ?? String(v));
    }
    const good = bench();
    await good.give(one('read-failed', { read: 'a'.repeat(21) }), one('read-failed', { read: 0 }), one('read-failed', { read: 4_294_967_295 }), one('read-failed', { read: '0-9' }));
    assert.deepEqual(good.codes(), { [`read-failed:${'a'.repeat(21)}`]: 1, 'read-failed:0': 1, 'read-failed:4294967295': 1, 'read-failed:0-9': 1 });
    for (const code of [null, undefined, 'Not A Code', 7.5, mintOf(3)]) {
      const { tally, give } = bench();
      await give(one(code));
      assert.deepEqual(tally.counts().codes, { odd: 1 }, `${String(code)} (R243)`);
    }
  });

  it('a tag, 22 characters, is `odd` wherever it stands, also one of small letters, digits and - only (P151)', async () => {
    for (const tag of ['q7f-0c2v9d4k1m8x5b3zhw', '0123456789012345678901', '----------------------', 'abcdefghijklmnopqrstug']) {
      assert.equal(tag.length, 22);
      for (const part of ['program', 'source', 'read', 'why', 'refused', 'type', 'code', 'mayhem'] as const) {
        const { codes, give } = bench();
        await give(one('internal', { [part]: tag }));
        assert.deepEqual(codes(), { 'internal:odd': 1 }, part);
      }
      const { tally, codes, give } = bench();
      await give(one(tag), one(tag, { why: tag }));
      await give(verdictOf({ verdict: 'reject', reason: 'busy', busy: tag as VetVerdict['busy'] }));
      await give(refused(raw('sell-probe', 'error', 'probe-no-holder', { why: 'unfit', examined: 1, tried: 0, [tag]: 4 })));
      assert.deepEqual(codes(), { odd: 1, 'odd:odd': 1, 'busy:odd': 1, 'probe-no-holder:unfit': 1, 'unfit:odd': 4 });
      assert.ok(!JSON.stringify(tally.counts()).includes(tag.slice(0, 21)), 'no piece of it either');
    }
  });

  it('every reject code there is fits by its own name; the longest has 21 characters', async () => {
    const all = [
      'venue-unsupported', 'venue-changed', 'layout-newer', 'quote-not-sol', 'fee-unexpected', 'curve-complete', 'curve-progress', 'token-program-unknown', 'mint-malformed', 'tlv-malformed',
      'extension-unknown', 'extension-rejected', 'mint-authority', 'freeze-authority', 'metadata-mutable', 'metadata-unreadable', 'mayhem', 'too-young', 'liquidity-low', 'holders-sum-mismatch',
      'holders-too-many', 'top10-high', 'creator-high', 'creator-unreadable', 'cost-rule', 'probe-honeypot', 'probe-mismatch', 'probe-loss-high', 'probe-no-holder', 'probe-inconclusive',
      'probe-log-flood', 'probe-venue-disabled', 'read-failed', 'stale-read', 'busy', 'internal', 'venue-disabled',
    ] as const satisfies readonly RejectCode[];
    /** A code added to policy.ts and not here fails the typecheck. */
    const missing: [Exclude<RejectCode, (typeof all)[number]>] extends [never] ? true : never = true;
    assert.ok(missing);
    assert.equal(Math.max(...all.map((c) => c.length)), 21);
    const { codes, give } = bench();
    for (const code of all) {
      await give(one(code));
    }
    assert.deepEqual(codes(), Object.fromEntries(all.map((c) => [c, 1])));
  });

  it('two checks of one verdict: both keys; the same key twice adds 1 (R242)', async () => {
    const { codes, give } = bench();
    await give(refused(raw('holders', 'error', 'internal'), raw('creator', 'error', 'internal')));
    assert.deepEqual(codes(), { internal: 1 });
    await give(refused(raw('holders', 'error', 'read-failed', { read: 'holders' }), raw('creator', 'error', 'internal')));
    assert.deepEqual(codes(), { internal: 2, 'read-failed:holders': 1 });
  });

  it('tlv-malformed:header gets `:357` when the token-program check passed with 357 bytes; 356, 358 and all else do not', async () => {
    const mint = (bytes: unknown, result = 'pass'): CheckResult => raw('token-program', result, result === 'pass' ? null : 'internal', { program: 'token-2022', bytes });
    const header = raw('extensions', 'reject', 'tlv-malformed', { why: 'header', at: 166 });
    const cases: readonly (readonly [readonly CheckResult[], string])[] = [
      [[mint(357), header], 'tlv-malformed:header:357'],
      [[header, mint(357)], 'tlv-malformed:header:357'],
      [[mint(356), header], 'tlv-malformed:header'],
      [[mint(358), header], 'tlv-malformed:header'],
      [[mint('357'), header], 'tlv-malformed:header'],
      [[header], 'tlv-malformed:header'],
      [[raw('venue', 'pass', null, { bytes: 357 }), header], 'tlv-malformed:header'],
      [[mint(357), raw('extensions', 'reject', 'tlv-malformed', { why: 'length' })], 'tlv-malformed:length'],
      [[mint(357), raw('extensions', 'reject', 'extension-rejected', { why: 'header' })], 'extension-rejected:header'],
    ];
    for (const [checks, key] of cases) {
      const { codes, give } = bench();
      await give(refused(...checks));
      assert.deepEqual(codes(), { [key]: 1 }, `${key}, ${checks.map((c) => JSON.stringify(c.numbers)).join(' ')}`);
    }
    const { codes, give } = bench();
    await give(refused(mint(357, 'error'), header));
    assert.equal(codes()['tlv-malformed:header'], 1, 'a token-program check that did not pass says nothing of the size');
  });

  it('probe-no-holder adds its number of holders for each why; `why`, `examined`, `tried` and `attempts` are none', async () => {
    const { codes, give } = bench();
    await give(refused(raw('sell-probe', 'error', 'probe-no-holder', { why: 'none-fit', examined: 20, tried: 1, attempts: 1, 'wallet-missing': 7, balance: 2 })));
    assert.deepEqual(codes(), { 'probe-no-holder:none-fit': 1, 'unfit:wallet-missing': 7, 'unfit:balance': 2 });
    await give(refused(raw('sell-probe', 'error', 'probe-no-holder', { why: 'none-fit', examined: 9, tried: 0, attempts: 0, 'wallet-missing': 1, 'off-curve': 3 })));
    assert.deepEqual(codes(), { 'probe-no-holder:none-fit': 2, 'unfit:wallet-missing': 8, 'unfit:balance': 2, 'unfit:off-curve': 3 });
    await give(refused(raw('holders', 'error', 'read-failed', { why: 'timeout', 'wallet-missing': 4 })));
    assert.equal(codes()['unfit:wallet-missing'], 8, 'only of that code');
  });

  it('300 keys, then `other`: the 301st and all after it; a key already there still counts by its own name', async () => {
    const { codes, give } = bench();
    for (let i = 0; i < 300; i += 1) {
      await give(one('read-failed', { why: `w-${i}` }));
    }
    assert.equal(Object.keys(codes()).length, 300);
    assert.equal(codes()['read-failed:w-299'], 1);
    assert.equal(codes()['other'], undefined);
    await give(one('read-failed', { why: 'w-300' }), one('read-failed', { why: 'w-301' }), one('read-failed', { why: 'w-300' }), one('read-failed', { why: 'w-0' }));
    assert.equal(codes()['other'], 3);
    assert.equal(codes()['read-failed:w-0'], 2);
    assert.equal(codes()['read-failed:w-300'], undefined);
    assert.equal(Object.keys(codes()).length, 301);
  });
});

describe('lossBps and moveBps (C103)', () => {
  const probe = (numbers: Numbers, result: 'pass' | 'reject' | 'error' = 'pass'): VetVerdict => {
    const c = raw('sell-probe', result, result === 'pass' ? null : 'probe-loss-high', numbers);
    return result === 'pass' ? verdictOf({ checks: Object.freeze([...passChecks().slice(0, -1), c]) }) : refused(c);
  };

  it('count and highest, from the sell-probe check, passed or not; each its own; a verdict without one counts none', async () => {
    const { tally, give } = bench();
    await give(probe({ lossBps: 12, moveBps: 3 }), probe({ lossBps: 5 }));
    assert.deepEqual([tally.counts().lossBps, tally.counts().moveBps], [{ count: 2, highest: 12 }, { count: 1, highest: 3 }]);
    await give(probe({ lossBps: 4_000, bound: 1_500 }, 'reject'), probe({ moveBps: 90, why: 'above-quote' }, 'error'), verdictOf(), rejectOf());
    assert.deepEqual([tally.counts().lossBps, tally.counts().moveBps], [{ count: 3, highest: 4_000 }, { count: 2, highest: 90 }]);
    await give(refused(raw('cost-rule', 'reject', 'internal', { lossBps: 9_000, moveBps: 9_000 })), verdictOf({ probe: { ...PASS_SUMMARY, lossBps: 9_999 } }));
    assert.deepEqual([tally.counts().lossBps, tally.counts().moveBps], [{ count: 3, highest: 4_000 }, { count: 2, highest: 90 }], 'no other check, and not the summary');
  });

  it('clamped to 10,000 either way; below 0 is a number like any other', async () => {
    for (const [given, highest] of [[-12, -12], [0, 0], [10_000, 10_000], [10_001, 10_000], [2 ** 40, 10_000], [-10_001, -10_000], [-(2 ** 40), -10_000]] as const) {
      const { tally, give } = bench();
      await give(probe({ lossBps: given, moveBps: given }));
      assert.deepEqual([tally.counts().lossBps, tally.counts().moveBps], [{ count: 1, highest }, { count: 1, highest }], String(given));
    }
    const { tally, give } = bench();
    await give(probe({ lossBps: -50 }), probe({ lossBps: -7 }), probe({ lossBps: -90 }));
    await give(probe({ lossBps: Number.NaN, moveBps: Number.POSITIVE_INFINITY }), probe({ lossBps: 'much', moveBps: Number.NEGATIVE_INFINITY }));
    assert.deepEqual(tally.counts().moveBps, { count: 0, highest: null }, 'no number at all: not counted');
    assert.deepEqual(tally.counts().lossBps, { count: 3, highest: -7 });
  });
});

describe('runningMs', () => {
  /** A service whose answers are given by hand, in the order asked. */
  function held(): Bench & { readonly waits: ReturnType<typeof later>[]; readonly at: (ms: number) => number | null } {
    const waits: ReturnType<typeof later>[] = [];
    const b = bench(() => {
      const w = later();
      waits.push(w);
      return w.promise;
    });
    return {
      ...b,
      waits,
      at: (ms) => {
        b.t.mono = M0 + ms;
        return b.tally.runningMs();
      },
    };
  }

  it('from the oldest call, or the last settle when that is later; null with none waiting', async () => {
    const { s, t, waits, at } = held();
    const first = s.vet(REQUEST);
    assert.equal(at(0), 0);
    assert.equal(at(40), 40);
    const second = s.vet(REQUEST); // at 40
    assert.equal(at(100), 100, 'two waiting: the older one (P: the newer)');
    t.mono = M0 + 130;
    waits[0]?.done(verdictOf());
    await first;
    assert.equal(at(130), 0, 'a settle: the queue moves');
    assert.equal(at(150), 20, 'the second has waited 110, but something settled 20 ago');
    t.mono = M0 + 170;
    waits[1]?.done(rejectOf());
    await second;
    assert.equal(at(171), null);
    assert.equal(at(9_000), null);
    const third = s.vet(REQUEST); // at 9,000: later than the last settle
    assert.equal(at(9_500), 500);
    waits[2]?.done('bad-request');
    await third;
    assert.equal(at(9_600), null);
  });

  it('the younger one settling first leaves the older one waiting: the time starts again at that settle', async () => {
    const { s, t, waits, at } = held();
    void s.vet(REQUEST);
    t.mono = M0 + 10;
    const second = s.vet(REQUEST);
    t.mono = M0 + 50;
    waits[1]?.done(verdictOf());
    await second;
    assert.equal(at(90), 40);
  });

  it("each settle counts: a busy verdict, 'bad-request' and a rejection (R245), and a call that throws at once leaves none waiting", async () => {
    const ends: readonly ((w: ReturnType<typeof later> | undefined) => void)[] = [
      (w) => w?.done(verdictOf({ verdict: 'reject', reason: 'busy', busy: 'queue-full', checks: Object.freeze([]) })),
      (w) => w?.done('bad-request'),
      (w) => w?.fail(new Error('it broke')),
    ];
    for (const end of ends) {
      const { s, t, waits, at } = held();
      const first = s.vet(REQUEST).catch(() => undefined);
      const second = s.vet(REQUEST);
      t.mono = M0 + 70;
      end(waits[1]);
      await second.catch(() => undefined);
      assert.equal(at(100), 30);
      end(waits[0]);
      await first;
      assert.equal(at(200), null);
    }
    const wrong = new Error('at once');
    const b = bench(() => {
      throw wrong;
    });
    await assert.rejects(async () => b.s.vet(REQUEST), (e) => e === wrong);
    assert.equal(b.tally.runningMs(), null);
  });

  it('with no readable clock: nothing throws, never NaN, never below 0 (R246); the vets are counted as ever', async () => {
    for (const break_ of [(t: Bench['t']) => { t.fails = true; }, (t: Bench['t']) => { t.mono = Number.NaN; }, (t: Bench['t']) => { t.mono = M0 - 50_000; }]) {
      const { s, t, tally, waits, at } = held();
      const fine = (): void => {
        const ms = tally.runningMs();
        assert.ok(ms === null || (Number.isFinite(ms) && ms >= 0), String(ms));
      };
      const first = s.vet(REQUEST);
      break_(t);
      fine();
      const second = s.vet(REQUEST);
      fine();
      waits[0]?.done(verdictOf());
      await first;
      fine();
      t.fails = false;
      at(1_000);
      fine();
      waits[1]?.done(verdictOf());
      await second;
      assert.equal(at(2_000), null);
      assert.equal(tally.counts().vets, 2);
    }
  });
});
