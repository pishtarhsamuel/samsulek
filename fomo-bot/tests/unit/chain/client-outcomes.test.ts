// Step 3h-1 (PHASE3_DESIGN s.21.2's chain/client.ts block, s.21.4 "RPC_ERRORS counts", s.21.12): the read client tells its
// `outcomes` sink one outcome per request made or refused: {method, feature, priority, failure, bytes}. app/chain-health.ts
// (3h-2) feeds the breakers from it, so a missing, doubled or flattering outcome is a breaker that lies. The real client
// over outcome-fixtures.ts's fakes; the same over random calls and answers is client-outcomes.property.test.ts.
// Synthetic keys only (D13). Written before the code (D14).
//
// Planted bugs, and the tests that catch them:
// - only failures reported: "each read, answered"; the gate forgotten: "a closed gate"; a builder's refusal or a denial
//   forgotten: "a builder's refusal", "a denial".
// - the outcome sent before the slot checks, so 'stale' reads as answered: "the caller's failure"; before transaction's own
//   check or verifyCluster's: "transaction far above the feed", "a wrong genesis hash".
// - two outcomes for a wrong hash or a refused transaction (one from the request, one from the check): the same two.
// - a sink that throws: "a sink that throws". A sink called as a bare function: every test (its list is private).
// - chainTime told as one, or its 'unjudged' as one: "chainTime".
// - the text's length in place of the settled bytes: every test that compares bytes.
//
// Readings:
// - R162 an outcome is told once the caller's result is known, and before the caller has it (its promise is settled
//   after): what app/chain-health.ts has taken in when a read returns includes that read. It comes after the budget's
//   settle, and `bytes` is what was settled (a refused, stale or oversize answer costs its bytes too). An outcome is
//   frozen, with exactly the five fields: no key, no signature, no slot beyond the failure's own.
// - R163 where the client judges after the request (a transaction above the feed, a wrong genesis hash, a check overtaken
//   by the latch), "the failure is the one the caller got" holds: one outcome, that failure, the settled bytes.
// - R164 a closed gate names the request the read would have made first: getSlot for chainTime, getBlockHeight for both
//   heights; verifyCluster once latched: getGenesisHash, P0, 'boot', 'wrong-cluster', bytes 0.
// - R165 chainTime: one outcome per request it made or was refused. A reading that is no failure ('lagging',
//   'ahead-of-feed', a feed lost after the slot, 'null-time', 'implausible') leaves each request answered.
//   'not-readable' too: chainTime hands its caller no failure for a skipped or missing block, so that it never reaches
//   RPC_ERRORS (review Z, risk 7; CHAIN_DESIGN s.23, s.26; chain/time.ts), and classifyFailure would send it there. Any other
//   read's 'not-readable' is its caller's failure, and its outcome's. FOR THE ARCHITECT: s.21 does not name this case.
// - R166 what rejects is no request and has no outcome: bad call options (no priority to name) and the three builders that
//   throw a TypeError at their caller since 7e (accounts, priorityFees, rentExemptMinimum). FOR THE ARCHITECT: no breaker
//   hears of those three. A transport that throws (a bug: it answers its failures) still rejects, its ticket settled; it is
//   pinned only that no outcome calls it answered.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CallOpts, OutcomeSink, ReadClientOptions, ReadOutcome, Feature } from '../../../src/chain/client.ts';
import type { HttpOutcome } from '../../../src/chain/http.ts';
import type { Priority, ReadMethod } from '../../../src/chain/limits.ts';
import type { ChainFailure, ChainResult } from '../../../src/chain/rpc.ts';
import { address, slot, type Address } from '../../../src/core/solana.ts';
import { CALLS, DEVNET, FEED, REFUSED, RETRY_AT, good, holders, key, nodeError, ok200, open, plain, result, rig, status, type Answer, type Rig, type Sent } from './outcome-fixtures.ts';

// ---------------------------------------------------------------- the types (s.21.2): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<ReadOutcome, { readonly method: ReadMethod; readonly feature: Feature; readonly priority: Priority; readonly failure: ChainFailure | null; readonly bytes: number }>,
  true satisfies Same<Parameters<OutcomeSink['outcome']>, [ReadOutcome]>,
  true satisfies Same<Exclude<ReadClientOptions['outcomes'], undefined>, OutcomeSink>,
];

const P1: CallOpts = Object.freeze({ priority: 'P1', feature: 'safety' });
const CLOCK: CallOpts = Object.freeze({ priority: 'P0', feature: 'clock' });
const failureOf = (r: ChainResult<unknown>): ChainFailure | null => (r.ok ? null : r.failure);
const told = (r: Rig): ReadOutcome[] => r.outcomes.map(plain);
const last = (r: Rig): number => r.settled.at(-1)?.decodedBytes ?? 0;

describe('one outcome per request the client makes (3h-1, s.21.2)', () => {
  it('each read, answered: one outcome with its own method, feature and priority, failure null and the bytes settled (P: only failures reported)', async () => {
    assert.equal(TYPES_PINNED.length, 3);
    const uses: readonly CallOpts[] = [
      { priority: 'P1', feature: 'safety' },
      { priority: 'P2', feature: 'momentum' },
      { priority: 'P3', feature: 'audit' },
      { priority: 'P4', feature: 'twins' },
    ];
    for (const c of CALLS) {
      for (const o of c.method === 'getProgramAccounts' ? uses : [...uses, { priority: 'P0', feature: 'exit-marks' } as const]) {
        const r = await open();
        assert.ok((await c.go(r.client, o)).ok, c.name);
        assert.ok(last(r) > 0, 'an answer has bytes');
        assert.deepEqual(told(r), [{ method: c.method, feature: o.feature, priority: o.priority, failure: null, bytes: last(r) }], `${c.name} at ${o.priority}`);
      }
    }
  });

  it('verifyCluster: one outcome, getGenesisHash at P0 for boot, on the first check and on the hourly one', async () => {
    const r = rig();
    for (const n of [1, 2]) {
      assert.ok((await r.client.verifyCluster()).ok);
      assert.equal(r.outcomes.length, n);
      assert.deepEqual(told(r).at(-1), { method: 'getGenesisHash', feature: 'boot', priority: 'P0', failure: null, bytes: last(r) });
    }
  });

  it('it is told after the settle and before the caller has its result, once, also for reads in flight together (R162)', async () => {
    const r = await open();
    let seen = -1;
    await r.client.accounts([key(1)], P1).then(() => {
      seen = r.outcomes.length;
    });
    assert.equal(seen, 1, 'there when the read returns');
    assert.ok(r.steps.indexOf('outcome') > r.steps.indexOf('settle') && r.steps.filter((s) => s === 'outcome').length === 1, r.steps.join(' '));
    r.clear();
    const waiting = new Map<ReadMethod, () => void>();
    r.answer = (s) => new Promise<HttpOutcome>((resolve) => void waiting.set(s.method, () => resolve(s.method === 'getSlot' ? { kind: 'timeout', bytes: 11 } : good(s, r) as HttpOutcome)));
    const slotRead = r.client.slot({ priority: 'P0', feature: 'slot' });
    const fees = r.client.priorityFees(key(1), { priority: 'P2', feature: 'fees' });
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(told(r), [], 'none before an answer');
    waiting.get('getRecentPrioritizationFees')?.();
    assert.ok((await fees).ok);
    assert.deepEqual(told(r), [{ method: 'getRecentPrioritizationFees', feature: 'fees', priority: 'P2', failure: null, bytes: last(r) }]);
    waiting.get('getSlot')?.();
    assert.ok(!(await slotRead).ok);
    assert.deepEqual(told(r).slice(1), [{ method: 'getSlot', feature: 'slot', priority: 'P0', failure: { kind: 'timeout' }, bytes: 11 }], 'each with its own feature, in the order they ended');
  });
});

describe('the caller\'s failure, whatever it was (3h-1, s.21.12)', () => {
  const http = (kind: 'timeout' | 'shutdown' | 'transport' | 'too-large' | 'content-type' | 'utf8' | 'request-too-large', bytes: number): Answer => () => ({ kind, bytes });
  const error = (code: number): Answer => (s) => nodeError(s, code);
  const FAILURES: readonly (readonly [string, Answer, ChainFailure])[] = [
    ['timeout', http('timeout', 900), { kind: 'timeout' }],
    ['timeout before a byte', http('timeout', 0), { kind: 'timeout' }],
    ['shutdown', http('shutdown', 0), { kind: 'shutdown' }],
    ['transport', http('transport', 12), { kind: 'transport' }],
    ['too large', http('too-large', 65_537), { kind: 'too-large' }],
    ['content type', http('content-type', 0), { kind: 'bad-response', code: 'content-type' }],
    ['utf8', http('utf8', 40), { kind: 'bad-response', code: 'utf8' }],
    ['request too large', http('request-too-large', 0), { kind: 'our-bug', code: 413 }],
    ['403', () => status(403), { kind: 'blocked' }],
    ['400', () => status(400), { kind: 'our-bug', code: 400 }],
    ['503', () => status(503), { kind: 'http', status: 503 }],
    ['no json', () => ok200('<html>'), { kind: 'bad-response', code: 'json' }],
    ['no envelope', () => ok200('{}'), { kind: 'bad-response', code: 'envelope' }],
    ['another id', (s) => result({ ...s, id: s.id + 1n }, null), { kind: 'bad-response', code: 'id' }],
    ['a shape the decoder refuses', (s) => result(s, { odd: 1n }), { kind: 'bad-response', code: 'shape' }],
    ['a parameter refused', error(-32602), { kind: 'our-bug', code: -32602 }],
    ['node behind', error(-32005), { kind: 'node-behind', code: -32005, nodeSlot: null }],
    ['not readable', error(-32004), { kind: 'not-readable', code: -32004, permanent: false }],
    ['rpc', error(-32603), { kind: 'rpc', code: -32603 }],
  ];

  it('each way a request can fail, on each read: one outcome, the failure the caller got, the bytes it cost', async () => {
    for (const c of CALLS) {
      for (const [what, answer, failure] of FAILURES) {
        const r = await open();
        r.answer = answer;
        const got = await c.go(r.client, P1);
        assert.deepEqual(failureOf(got), failure, `${c.name}: ${what}`);
        assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure, bytes: last(r) }], `${c.name}: ${what}`);
      }
    }
  });

  it('429, as a status and in the body: rate-limited, with the caller\'s own time', async () => {
    for (const answer of [(): HttpOutcome => status(429), (s: Sent): HttpOutcome => nodeError(s, 429)] as readonly Answer[]) {
      const r = await open();
      r.answer = answer;
      const f = failureOf(await r.client.slot(P1));
      assert.equal(f?.kind, 'rate-limited');
      assert.deepEqual(told(r), [{ method: 'getSlot', feature: 'safety', priority: 'P1', failure: f, bytes: last(r) }]);
    }
  });

  it('an answer the slot checks refuse is no answer: stale, far ahead and went-back each carry their failure (P: told before the slot check)', async () => {
    const judged = CALLS.filter((c) => c.judged);
    assert.equal(judged.length, 4);
    for (const c of judged) {
      for (const [at, failure] of [
        [FEED - 151n, { kind: 'stale', contextSlot: slot(FEED - 151n) }],
        [FEED + 151n, { kind: 'bad-response', code: 'ahead' }],
      ] as const) {
        const r = await open();
        r.contextSlot = at;
        assert.deepEqual(failureOf(await c.go(r.client, P1)), failure, c.name);
        assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure, bytes: last(r) }], `${c.name} at ${String(at - FEED)}`);
      }
      const r = await open();
      assert.ok((await r.client.slot(P1)).ok); // the mark is at the feed now
      r.clear();
      r.contextSlot = FEED - 1n;
      const failure = { kind: 'bad-response', code: 'went-back' } as const;
      assert.deepEqual(failureOf(await c.go(r.client, P1)), failure, c.name);
      assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure, bytes: last(r) }], `${c.name} went back`);
      // the control: exactly 150 behind or ahead is an answer
      for (const at of [FEED - 150n, FEED + 150n]) {
        const ok = await open();
        ok.contextSlot = at;
        assert.ok((await c.go(ok.client, P1)).ok);
        assert.deepEqual(told(ok).map((o) => o.failure), [null]);
      }
    }
  });

  it('a transaction far above the feed: one outcome, \'ahead\', with its bytes (R163; P: told as answered by the request, or told twice)', async () => {
    const r = await open();
    r.txSlot = FEED + 151n;
    const failure = { kind: 'bad-response', code: 'ahead' } as const;
    const read = CALLS.find((c) => c.name === 'transaction');
    assert.deepEqual(failureOf(await (read as (typeof CALLS)[number]).go(r.client, P1)), failure);
    assert.deepEqual(told(r), [{ method: 'getTransaction', feature: 'safety', priority: 'P1', failure, bytes: last(r) }]);
    r.clear();
    r.answer = (s) => result(s, null); // not found: "unknown, ask later" is an answer
    assert.ok((await (read as (typeof CALLS)[number]).go(r.client, P1)).ok);
    assert.deepEqual(told(r).map((o) => o.failure), [null]);
  });

  it('a wrong genesis hash: one outcome, wrong-cluster, with its bytes; a check the latch overtook the same (R163; P: told as answered)', async () => {
    const boot = { method: 'getGenesisHash', feature: 'boot', priority: 'P0' } as const;
    const r = rig();
    r.genesis = DEVNET;
    assert.deepEqual(failureOf(await r.client.verifyCluster()), { kind: 'wrong-cluster' });
    assert.deepEqual(told(r), [{ ...boot, failure: { kind: 'wrong-cluster' }, bytes: last(r) }]);
    assert.ok(last(r) > 0);
    const two = rig();
    const waiting: ((genesis: string) => void)[] = [];
    two.answer = (s) => new Promise<HttpOutcome>((resolve) => void waiting.push((g) => resolve(result(s, g))));
    const checks = [two.client.verifyCluster(), two.client.verifyCluster()];
    await new Promise((done) => setImmediate(done));
    assert.equal(waiting.length, 2);
    waiting[0]?.(DEVNET);
    await checks[0];
    waiting[1]?.(two.genesis); // the right hash, too late
    assert.deepEqual(failureOf((await checks[1]) as ChainResult<unknown>), { kind: 'wrong-cluster' });
    assert.deepEqual(told(two), two.settled.map((s) => ({ ...boot, failure: { kind: 'wrong-cluster' }, bytes: s.decodedBytes })));
    assert.equal(two.outcomes.length, 2);
  });

  it('a failed genesis check: one outcome with its own failure', async () => {
    const r = rig();
    r.answer = () => ({ kind: 'timeout', bytes: 5 });
    assert.deepEqual(failureOf(await r.client.verifyCluster()), { kind: 'timeout' });
    assert.deepEqual(told(r), [{ method: 'getGenesisHash', feature: 'boot', priority: 'P0', failure: { kind: 'timeout' }, bytes: 5 }]);
  });
});

describe('what the client refuses without sending it is an outcome too (3h-1, s.21.12)', () => {
  it('a closed gate, before the check and after a wrong hash: one outcome per read, unverified or wrong-cluster, bytes 0 (P: the gate forgotten)', async () => {
    for (const [genesis, kind] of [[null, 'unverified'], [DEVNET, 'wrong-cluster']] as const) {
      const r = rig();
      if (genesis !== null) {
        r.genesis = genesis;
        await r.client.verifyCluster();
        r.clear();
      }
      for (const c of CALLS) {
        r.clear();
        assert.deepEqual(failureOf(await c.go(r.client, P1)), { kind }, c.name);
        assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure: { kind }, bytes: 0 }], `${c.name} ${kind}`);
      }
      r.clear();
      assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind } });
      assert.deepEqual(told(r), [{ method: 'getSlot', feature: 'clock', priority: 'P0', failure: { kind }, bytes: 0 }], 'chainTime: the getSlot it would have asked first (R164)');
      assert.deepEqual([r.sent, r.asked], [[], []], 'nothing sent, nothing asked of the budget');
    }
  });

  it('verifyCluster once latched: one outcome each time, wrong-cluster, nothing sent (R164)', async () => {
    const r = rig();
    r.genesis = DEVNET;
    await r.client.verifyCluster();
    r.clear();
    await r.client.verifyCluster();
    await r.client.verifyCluster();
    const one = { method: 'getGenesisHash', feature: 'boot', priority: 'P0', failure: { kind: 'wrong-cluster' }, bytes: 0 };
    assert.deepEqual([told(r), r.sent.length], [[one, one], 0]);
  });

  it('a builder\'s refusal: one outcome, our-bug code 0, bytes 0; a request over the size cap: one, code 413, bytes 0', async () => {
    assert.deepEqual(REFUSED.map((c) => c.name), ['recentSignatures', 'transaction', 'simulate', 'programAccounts']);
    const r = await open();
    for (const c of REFUSED) {
      r.clear();
      assert.deepEqual(failureOf(await c.go(r.client, P1)), { kind: 'our-bug', code: 0 }, c.name);
      assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure: { kind: 'our-bug', code: 0 }, bytes: 0 }], c.name);
      assert.deepEqual([r.sent, r.asked], [[], []]);
    }
    const small = await open({ tighten: { maxRequestBytes: 200 } });
    assert.deepEqual(failureOf(await small.client.accounts([key(1), key(2), key(3), key(4)], P1)), { kind: 'our-bug', code: 413 });
    assert.deepEqual(told(small), [{ method: 'getMultipleAccounts', feature: 'safety', priority: 'P1', failure: { kind: 'our-bug', code: 413 }, bytes: 0 }]);
    assert.deepEqual(small.asked, []);
  });

  it('a denial: one outcome per read, the budget\'s own reason and time, bytes 0; the genesis check\'s too', async () => {
    const r = await open();
    for (const reason of ['method-cap', 'shed', 'blocked', 'connections'] as const) {
      r.deny = reason;
      const failure = { kind: 'denied', reason, retryAtMs: RETRY_AT };
      for (const c of CALLS) {
        r.clear();
        assert.deepEqual(failureOf(await c.go(r.client, P1)), failure, c.name);
        assert.deepEqual(told(r), [{ method: c.method, feature: 'safety', priority: 'P1', failure, bytes: 0 }], `${c.name} ${reason}`);
        assert.equal(r.sent.length, 0);
      }
      r.clear();
      await r.client.verifyCluster();
      assert.deepEqual(told(r), [{ method: 'getGenesisHash', feature: 'boot', priority: 'P0', failure, bytes: 0 }]);
    }
  });
});

describe('chainTime: an outcome for each request it made (3h-1, s.21.12, R165)', () => {
  const clock = (method: ReadMethod, failure: ChainFailure | null, bytes: number): ReadOutcome => ({ method, feature: 'clock', priority: 'P0', failure, bytes });

  it('a good reading makes two, getSlot then getBlockTime, each with its own bytes', async () => {
    const r = await open();
    assert.equal((await r.client.chainTime(CLOCK)).kind, 'time');
    assert.equal(r.settled.length, 2);
    assert.deepEqual(told(r), [clock('getSlot', null, r.settled[0]?.decodedBytes ?? -1), clock('getBlockTime', null, r.settled[1]?.decodedBytes ?? -1)]);
    assert.notEqual(r.settled[0]?.decodedBytes, r.settled[1]?.decodedBytes);
  });

  it('unjudged makes none: nothing was asked; a feed lost after the slot, lagging and ahead-of-feed make one, answered', async () => {
    const none = await open();
    none.feed = null;
    assert.deepEqual(await none.client.chainTime(CLOCK), { kind: 'none', why: 'unjudged' });
    assert.deepEqual([told(none), none.sent], [[], []]);
    const lost: Answer = (s, x) => {
      const a = good(s, x);
      x.feed = null;
      return a;
    };
    for (const [why, set] of [
      ['unjudged', (r: Rig): unknown => (r.answer = lost)],
      ['lagging', (r: Rig): unknown => (r.contextSlot = FEED - 76n)],
      ['ahead-of-feed', (r: Rig): unknown => (r.contextSlot = FEED + 1n)],
    ] as const) {
      const r = await open();
      set(r);
      assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why });
      assert.equal(r.sent.length, 1, why);
      assert.deepEqual(told(r), [clock('getSlot', null, last(r))], why);
    }
  });

  it('a slot the checks refuse makes one with that failure: stale, ahead, a timeout, a denial', async () => {
    for (const [set, failure] of [
      [(r: Rig): unknown => (r.contextSlot = FEED - 151n), { kind: 'stale', contextSlot: slot(FEED - 151n) }],
      [(r: Rig): unknown => (r.contextSlot = FEED + 151n), { kind: 'bad-response', code: 'ahead' }],
      [(r: Rig): unknown => (r.answer = (): HttpOutcome => ({ kind: 'timeout', bytes: 3 })), { kind: 'timeout' }],
      [(r: Rig): unknown => (r.deny = 'method-cap'), { kind: 'denied', reason: 'method-cap', retryAtMs: RETRY_AT }],
    ] as readonly (readonly [(r: Rig) => unknown, ChainFailure])[]) {
      const r = await open();
      set(r);
      assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure });
      assert.deepEqual(told(r), [clock('getSlot', failure, last(r))]);
    }
  });

  it('the block time\'s own failure is the second\'s; no reading for its own reasons leaves both answered, a skipped block too (R165)', async () => {
    const timed = (answer: Answer): Answer => (s, x) => (s.method === 'getBlockTime' ? answer(s, x) : good(s, x));
    const r = await open();
    r.answer = timed(() => ({ kind: 'transport', bytes: 9 }));
    assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'transport' } });
    assert.deepEqual(told(r), [clock('getSlot', null, r.settled[0]?.decodedBytes ?? -1), clock('getBlockTime', { kind: 'transport' }, 9)]);
    r.clear();
    r.answer = (s, x) => {
      x.deny = 'method-cap'; // the slot is granted, the block time is not
      return good(s, x);
    };
    const denied: ChainFailure = { kind: 'denied', reason: 'method-cap', retryAtMs: RETRY_AT };
    assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: denied });
    assert.deepEqual(told(r), [clock('getSlot', null, last(r)), clock('getBlockTime', denied, 0)]);
    r.deny = null;
    for (const [why, answer] of [
      ['null-time', (s: Sent) => result(s, null)],
      ['implausible', (s: Sent) => result(s, 1_000n)],
      ...[-32001, -32004, -32007, -32009, -32011, -32014, -32019].map((code) => ['not-readable', (s: Sent) => nodeError(s, code)] as const),
    ] as readonly (readonly [string, Answer])[]) {
      r.clear();
      r.answer = timed(answer);
      assert.deepEqual(await r.client.chainTime(CLOCK), { kind: 'none', why });
      assert.deepEqual(told(r), [clock('getSlot', null, r.settled[0]?.decodedBytes ?? -1), clock('getBlockTime', null, r.settled[1]?.decodedBytes ?? -1)], why);
    }
  });
});

describe('the sink never touches a read (3h-1, s.21.2)', () => {
  it('a sink that throws changes no result, no event, no report and no settlement, on any path (P: the throw reaches the caller)', async () => {
    const paths: readonly (readonly [string, (r: Rig) => void])[] = [
      ['answered', () => undefined],
      ['a timeout', (r) => void (r.answer = () => ({ kind: 'timeout', bytes: 3 }))],
      ['stale', (r) => void (r.contextSlot = FEED - 151n)],
      ['denied', (r) => void (r.deny = 'shed')],
    ];
    const reads = [...CALLS, ...REFUSED];
    for (const [what, set] of paths) {
      const [calm, angry] = [await open(), await open({ sink: 'throws' })];
      for (const r of [calm, angry]) {
        set(r);
      }
      for (const c of reads) {
        assert.deepEqual(await c.go(angry.client, P1), await c.go(calm.client, P1), `${c.name}, ${what}`);
      }
      assert.deepEqual(await angry.client.chainTime(CLOCK), await calm.client.chainTime(CLOCK), what);
      assert.deepEqual(await angry.client.verifyCluster(), await calm.client.verifyCluster(), what);
      assert.deepEqual([angry.events, angry.reports, angry.settled, angry.sent], [calm.events, calm.reports, calm.settled, calm.sent], what);
      assert.deepEqual(told(angry), told(calm), 'and it was told the same');
      assert.ok(calm.outcomes.length >= reads.length + 2);
    }
    const shut = rig({ sink: 'throws' });
    assert.deepEqual(failureOf(await shut.client.slot(P1)), { kind: 'unverified' }, 'a closed gate');
    assert.ok((await shut.client.verifyCluster()).ok, 'the lock still opens');
  });

  it('the sink is optional: without one every read is as it was', async () => {
    const [without, with_] = [await open({ sink: 'none' }), await open()];
    for (const c of [...CALLS, ...REFUSED]) {
      assert.deepEqual(await c.go(without.client, P1), await c.go(with_.client, P1), c.name);
    }
    assert.deepEqual(await without.client.chainTime(CLOCK), await with_.client.chainTime(CLOCK));
    assert.deepEqual([without.events, without.reports, without.settled], [with_.events, with_.reports, with_.settled]);
    assert.equal(without.outcomes.length, 0);
    assert.equal(with_.outcomes.length, CALLS.length + REFUSED.length + 2);
  });

  it('a call that rejects is no request: bad options and the three builders that throw have no outcome; a transport that throws is never told as answered (R166)', async () => {
    const r = await open();
    for (const bad of [{ priority: 'P5', feature: 'clock' }, { priority: 'P0', feature: 'nope' }, {}, null] as unknown[]) {
      for (const c of CALLS) {
        await assert.rejects(c.go(r.client, bad as CallOpts), TypeError, c.name);
      }
      await assert.rejects(r.client.chainTime(bad as CallOpts), TypeError);
    }
    await assert.rejects(r.client.accounts([], P1), TypeError);
    await assert.rejects(r.client.accounts([key(1), key(1)], P1), TypeError);
    await assert.rejects(r.client.priorityFees('x' as Address, P1), TypeError);
    await assert.rejects(r.client.rentExemptMinimum(-1, P1), TypeError);
    assert.deepEqual([told(r), r.sent, r.asked], [[], [], []]);
    r.answer = () => {
      throw new Error('transport bug');
    };
    await assert.rejects(r.client.slot(P1), /transport bug/);
    assert.deepEqual(r.settled.map((s) => s.decodedBytes), [0], 'its ticket is settled all the same');
    assert.ok(told(r).length <= 1 && told(r).every((o) => o.failure !== null && o.bytes === 0), 'never "answered"');
    r.clear();
    r.answer = good;
    assert.ok((await r.client.slot(P1)).ok);
    assert.equal(r.outcomes.length, 1);
  });

  it('an outcome holds nothing of what was asked: no key, no signature, no query (D13)', async () => {
    const r = await open();
    for (const c of [...CALLS, ...REFUSED]) {
      await c.go(r.client, P1);
    }
    const text = JSON.stringify(told(r), (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
    for (const secret of [key(1), key(2), key(7), key(20), address(holders().program)]) {
      assert.ok(!text.includes(secret));
    }
    assert.ok(told(r).length === CALLS.length + REFUSED.length);
  });
});
