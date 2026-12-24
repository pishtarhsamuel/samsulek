// The read client's outcomes as evidence (PHASE3_DESIGN s.21.2, s.21.4 "RPC_ERRORS counts", s.21.12's 3h-2 list; P122,
// P123; C49, C55): which results open RPC_ERRORS and DATA_STALE, which are our own bug, and which change nothing at all.
// A hand clock. Written before src/app/chain-health.ts (D14).
//
// Planted bugs (s.21.12's P marks) and the tests that catch them:
// - `>=` for `>` in the share: '1 failure of 5 is not over the share, 2 of 9 is';
// - 'TOKEN' counted as a result, or as a failure; a P1 or a P2 denial counted: 'neither a result nor a failure';
// - a P0 denial that waits for the share: 'a P0 denial alone, however many answers there are';
// - a P3 or P4 outcome counted: 'no P3 or P4 outcome changes the evidence ...' (exhaustive).
//
// Readings:
// - R204: an outcome classifyFailure refuses (a cast: no failure the client makes, no outcome at all) is our own bug:
//   `bug` is true at the next take. outcome() never throws into a read.
// - R205: a counted failure told while the clock gives no finite number has no place in the window, so it is bad evidence
//   at the next take whatever the share is; an answer told then is not counted (it would water the share down).
// - R206: a P0 denial is a result and a failure of the window too (s.21.4 exempts P1 and P2 only), so alone it keeps the
//   share over the limit until it leaves the window. `counts().read` leaves it out all the same, as 21.2 writes.
// - R207: `counts()`: `answered` is `failure: null`; `failed` every other outcome but a denial, whatever its class (a
//   'TOKEN' refusal is there and in `token`); `background` the same for P3 and P4. A tally needs no clock.
// - R208: the share is judged at the take, over the window that ends there; the order of the results does not matter.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CHAIN_HEALTH_RULES, createChainHealth, type ChainCounts, type ChainEvidence, type ChainHealth } from '../../../src/app/chain-health.ts';
import { FAILURE_RULES, FEATURES, classifyFailure, type ReadOutcome } from '../../../src/chain/client.ts';
import { METHOD_TABLE, type ReadMethod } from '../../../src/chain/limits.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { DENIED, FAILURES, M0, OUR_BUG, STALE, TIMEOUT, frozenDeep, outcome } from './health-fixtures.ts';

const GOOD: ChainEvidence = { rpcBad: false, rpcFailed: false, behind: false, bug: false, tokenHigh: [] };
const LINES: ChainFailure = { kind: 'bad-response', code: 'lines' };
const TOO_LARGE: ChainFailure = { kind: 'too-large' };
const METHODS = Object.keys(METHOD_TABLE) as ReadMethod[];

interface Clock {
  now: number;
  fails: boolean;
}

function make(): { readonly t: Clock; readonly h: ChainHealth; tell(n: number, o: ReadOutcome): void } {
  const t: Clock = { now: M0, fails: false };
  const h = createChainHealth({
    mono: {
      nowMs: () => {
        if (t.fails) {
          throw new Error('no clock');
        }
        return t.now;
      },
    },
  });
  return {
    t,
    h,
    tell: (n, o) => {
      for (let i = 0; i < n; i += 1) {
        h.outcome(o);
      }
    },
  };
}

const answered = outcome(null);
const failed = outcome(TIMEOUT);

describe('CHAIN_HEALTH_RULES and construction', () => {
  it('the numbers of s.21.2, frozen', () => {
    assert.deepEqual(CHAIN_HEALTH_RULES, { windowMs: 120_000, shareOneIn: 5, tokenWindowMs: 1_800_000, tokenMin: 5, tokenShareBps: 5_000 });
    assert.ok(Object.isFrozen(CHAIN_HEALTH_RULES));
  });

  it('a TypeError without a clock; frozen; nothing told is no evidence', () => {
    assert.throws(() => createChainHealth({} as Parameters<typeof createChainHealth>[0]), TypeError);
    assert.throws(() => createChainHealth({ mono: {} } as Parameters<typeof createChainHealth>[0]), TypeError);
    const { h } = make();
    assert.ok(Object.isFrozen(h));
    assert.deepEqual(h.take(), GOOD);
    frozenDeep(h.take());
  });
});

describe('the RPC share: over one in five of the last 2 minutes (RISK_POLICY s.8: errors over 20% in 2 min)', () => {
  it('1 failure of 5 is not over the share, 2 of 9 is (P: >=); no minimum sample: one failure alone is', () => {
    for (const [fails, results, over] of [
      [1, 1, true],
      [1, 4, true],
      [1, 5, false],
      [1, 6, false],
      [2, 9, true],
      [2, 10, false],
      [3, 14, true],
      [3, 15, false],
      [20, 99, true],
      [20, 100, false],
      [0, 0, false],
      [0, 50, false],
    ] as const) {
      const first = make();
      first.tell(fails, failed);
      first.tell(results - fails, answered);
      assert.equal(first.h.take().rpcBad, over, `${fails} of ${results}, the failures first`);
      const last = make(); // R208
      last.tell(results - fails, answered);
      last.tell(fails, failed);
      assert.equal(last.h.take().rpcBad, over, `${fails} of ${results}, the failures last`);
    }
  });

  it('a result exactly 120,000 ms old is out, 1 ms younger in: a failure, and the answers that outvote one', () => {
    const { t, h, tell } = make();
    tell(1, failed);
    t.now = M0 + 119_999;
    assert.equal(h.take().rpcBad, true);
    t.now = M0 + 120_000;
    assert.equal(h.take().rpcBad, false);

    const o = make();
    o.tell(9, answered);
    o.t.now = M0 + 60_000;
    o.tell(1, failed);
    o.t.now = M0 + 119_999;
    assert.equal(o.h.take().rpcBad, false, '1 of 10');
    o.t.now = M0 + 120_000;
    assert.equal(o.h.take().rpcBad, true, 'the nine answers left: 1 of 1');
    o.t.now = M0 + 179_999;
    assert.equal(o.h.take().rpcBad, true);
    o.t.now = M0 + 180_000;
    assert.equal(o.h.take().rpcBad, false);
  });

  it('the share stays judged at every take; `rpcFailed` only since the last one', () => {
    const { t, h, tell } = make();
    tell(1, failed);
    assert.deepEqual(h.take(), { ...GOOD, rpcBad: true, rpcFailed: true });
    t.now += 1;
    assert.deepEqual(h.take(), { ...GOOD, rpcBad: true });
    tell(8, answered);
    assert.deepEqual(h.take(), GOOD, '1 of 9');
    tell(1, failed);
    assert.deepEqual(h.take(), { ...GOOD, rpcFailed: true }, '2 of 10: a counted failure under the share');
    assert.deepEqual(h.take(), GOOD);
  });

  it('every failure kind at P0, P1 and P2 by its class: a failure, a stale answer, our bug, or nothing', () => {
    for (const priority of ['P0', 'P1', 'P2'] as const) {
      for (const f of FAILURES) {
        const o = outcome(f, priority);
        const c = classifyFailure(f, o);
        const { h } = make();
        h.outcome(o);
        const counted = c === 'RPC_ERRORS' && (f.kind !== 'denied' || priority === 'P0');
        assert.deepEqual(h.take(), { rpcBad: counted, rpcFailed: counted, behind: c === 'DATA_STALE', bug: c === 'BUG', tokenHigh: [] }, `${priority} ${JSON.stringify(f, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`);
      }
    }
    assert.deepEqual(new Set(FAILURES.map((f) => f.kind)), new Set(Object.keys(FAILURE_RULES)), 'every kind the client makes was tried');
  });

  it("'TOKEN', P1 and P2 denials, a block, the cluster lock, the shutdown and our bug: neither a result nor a failure (P each)", () => {
    const neither: readonly (readonly [string, ReadOutcome])[] = [
      ['TOKEN, a simulation', outcome(LINES, 'P1', 'simulateTransaction')],
      ['TOKEN, a transaction', outcome(LINES, 'P1', 'getTransaction', 'expiry')],
      ['TOKEN, the holders', outcome(TOO_LARGE, 'P1', 'getProgramAccounts', 'safety')],
      ['a P1 denial', outcome(DENIED, 'P1')],
      ['a P2 denial', outcome(DENIED, 'P2')],
      ['blocked', outcome({ kind: 'blocked' }, 'P0')],
      ['unverified', outcome({ kind: 'unverified' }, 'P0')],
      ['shutdown', outcome({ kind: 'shutdown' }, 'P0')],
      ['our bug', outcome(OUR_BUG, 'P1')],
    ];
    for (const [what, o] of neither) {
      const alone = make();
      alone.tell(3, o);
      assert.equal(alone.h.take().rpcBad, false, `${what}: no failure`);
      assert.equal(alone.h.take().rpcFailed, false, what);
      const mixed = make();
      mixed.tell(2, failed);
      mixed.tell(7, answered);
      mixed.tell(50, o);
      assert.equal(mixed.h.take().rpcBad, true, `${what}: no result, so 2 of 9 stays 2 of 9`);
      const under = make();
      under.tell(1, failed);
      under.tell(4, answered);
      under.tell(50, o);
      assert.equal(under.h.take().rpcBad, false, `${what}: no failure, so 1 of 5 stays 1 of 5`);
    }
  });

  it("the class 'DATA_STALE' is a result and no failure, and says `behind` once", () => {
    for (const f of [STALE, { kind: 'node-behind', code: -32005, nodeSlot: null }] as const) {
      const { h, tell } = make();
      tell(1, failed);
      tell(4, outcome(f, 'P2'));
      assert.deepEqual(h.take(), { ...GOOD, rpcFailed: true, behind: true }, '1 of 5');
      assert.deepEqual(h.take(), GOOD);
    }
  });

  it('a P0 denial alone, however many answers there are, is bad at the next take (P), and once: then only the share counts', () => {
    const { t, h, tell } = make();
    tell(1, outcome(DENIED, 'P0', 'getGenesisHash', 'boot'));
    assert.equal(h.take().rpcBad, true);
    assert.equal(h.take().rpcBad, true, 'R206: 1 failure of 1 result');
    t.now = M0 + 119_999;
    assert.equal(h.take().rpcBad, true);
    t.now = M0 + 120_000;
    assert.equal(h.take().rpcBad, false);

    const many = make();
    many.tell(500, answered);
    many.tell(1, outcome(DENIED, 'P0', 'getSlot', 'clock'));
    assert.deepEqual(many.h.take(), { ...GOOD, rpcBad: true, rpcFailed: true });
    assert.deepEqual(many.h.take(), GOOD);
  });
});

describe('the slot polls do not water the share down (P243)', () => {
  const poll = outcome(null, 'P0', 'getSlot', 'slot');
  const lostPoll = outcome(TIMEOUT, 'P0', 'getSlot', 'slot');
  /** Is the evidence bad after these results? [good polls, lost polls, good others, failed others] */
  const badAfter = (polls: number, lostPolls: number, others: number, lostOthers: number): boolean => {
    const { h, tell } = make();
    tell(polls, poll);
    tell(lostPolls, lostPoll);
    tell(others, answered);
    tell(lostOthers, failed);
    return h.take().rpcBad;
  };

  it('beside 65 good polls 2 failures of 5 other reads are over the share, 1 of 4 too, 1 of 5 is not (P: judged over all alone)', () => {
    assert.deepEqual([badAfter(65, 0, 3, 2), badAfter(65, 0, 3, 1), badAfter(65, 0, 4, 1)], [true, true, false]);
  });

  it('and all together are judged as before: lost polls count beside other reads that are good (P: judged without the polls alone)', () => {
    assert.deepEqual([badAfter(2, 2, 5, 0), badAfter(3, 2, 5, 0)], [true, false], '2 of 9, 2 of 10');
    // the polls alone, no other read at all: none is no share over the limit
    assert.deepEqual([badAfter(9, 1, 0, 0), badAfter(8, 2, 0, 0), badAfter(7, 3, 0, 0), badAfter(65, 0, 0, 0)], [false, false, true, false]);
    assert.equal(badAfter(0, 1, 0, 0), true, 'one lost poll as the only result, as any read');
    // 1 of 5 others and 1 of 5 polls: neither share is over; one more of either is
    assert.deepEqual([badAfter(4, 1, 4, 1), badAfter(4, 2, 4, 1), badAfter(4, 1, 4, 2)], [false, true, true]);
  });

  it("only getSlot for the feature 'slot' is a poll: the clock's getSlot and another method are other reads (P: by the method alone, by the feature alone)", () => {
    for (const other of [outcome(null, 'P0', 'getSlot', 'clock'), outcome(null, 'P1', 'getMultipleAccounts', 'slot')]) {
      const { h, tell } = make();
      tell(65, other);
      tell(3, answered);
      tell(2, failed);
      assert.equal(h.take().rpcBad, false, `2 of 70: ${other.method} ${other.feature}`);
    }
  });

  it('a denied poll is bad at once however many answers there are, and counted; a stale one is a result and says `behind`', () => {
    const { h, tell } = make();
    tell(500, poll);
    tell(500, answered);
    tell(1, outcome(DENIED, 'P0', 'getSlot', 'slot'));
    assert.deepEqual(h.take(), { ...GOOD, rpcBad: true, rpcFailed: true });
    tell(1, outcome(STALE, 'P0', 'getSlot', 'slot'));
    assert.deepEqual(h.take(), { ...GOOD, behind: true });
    assert.deepEqual([h.counts().read, h.counts().denied.P0], [{ answered: 1_000, failed: 1 }, 1]);
  });

  it('both shares run over the same 120,000 ms', () => {
    const { t, h, tell } = make();
    tell(4, answered);
    t.now = M0 + 60_000;
    tell(65, poll);
    tell(1, failed);
    assert.equal(h.take().rpcBad, false, '1 of 5');
    t.now = M0 + 120_000;
    assert.equal(h.take().rpcBad, true, 'the four answers left: 1 of 1');
    t.now = M0 + 180_000;
    assert.equal(h.take().rpcBad, false);
  });
});

describe('P3 and P4 (C49)', () => {
  it("no P3 or P4 outcome changes the evidence, but `bug` for 'our-bug' (P): every method, feature and failure", () => {
    const { t, h, tell } = make();
    tell(1, failed);
    tell(4, answered); // 1 of 5: one more failure or one result less would be over
    assert.deepEqual(h.take(), { ...GOOD, rpcFailed: true });
    for (const priority of ['P3', 'P4'] as const) {
      for (const method of METHODS) {
        for (const feature of FEATURES) {
          for (const f of [null, ...FAILURES]) {
            h.outcome(outcome(f, priority, method, feature));
            assert.deepEqual(h.take(), { ...GOOD, bug: f?.kind === 'our-bug' }, `${priority} ${method} ${feature} ${String(f?.kind)}`);
          }
        }
      }
    }
    t.now += 119_999;
    assert.equal(h.take().rpcBad, false);
    tell(1, failed);
    assert.equal(h.take().rpcBad, true, '2 of 6: the thousands of P3 answers watered nothing down');
  });

  it("'our-bug' is `bug` at every priority, once per take", () => {
    for (const priority of ['P0', 'P1', 'P2', 'P3', 'P4'] as const) {
      const { h } = make();
      h.outcome(outcome(OUR_BUG, priority));
      assert.deepEqual(h.take(), { ...GOOD, bug: true }, priority);
      assert.deepEqual(h.take(), GOOD, priority);
    }
  });
});

describe('TOKEN refusals per method (C55)', () => {
  const lines = outcome(LINES, 'P1', 'simulateTransaction');
  const fine = outcome(null, 'P1', 'simulateTransaction');

  it('4 no, 5 yes, 5 of 10 yes, 5 of 11 no: at least 5, and at least half of that method\'s P0 to P2 results', () => {
    for (const [refused, others, high] of [
      [4, 0, false],
      [5, 0, true],
      [5, 5, true],
      [5, 6, false],
      [6, 6, true],
      [6, 7, false],
    ] as const) {
      const { h, tell } = make();
      tell(refused, lines);
      tell(others, fine);
      assert.deepEqual(h.take().tokenHigh, high ? ['simulateTransaction'] : [], `${refused} of ${refused + others}`);
    }
  });

  it('per method: another method\'s answers and a P3 answer change nothing; two methods are both named', () => {
    const { h, tell } = make();
    tell(5, lines);
    tell(200, answered); // getMultipleAccounts
    tell(200, outcome(null, 'P3', 'simulateTransaction', 'twins'));
    assert.deepEqual(h.take().tokenHigh, ['simulateTransaction']);
    tell(5, outcome(TOO_LARGE, 'P1', 'getProgramAccounts', 'safety'));
    const both = h.take().tokenHigh;
    assert.deepEqual([...both].sort(), ['getProgramAccounts', 'simulateTransaction']);
    const split = make();
    split.tell(4, lines);
    split.tell(4, outcome(TOO_LARGE, 'P1', 'getProgramAccounts', 'safety'));
    assert.deepEqual(split.h.take().tokenHigh, [], '8 in all, 4 each');
  });

  it('over the last 1,800,000 ms, at every take while it holds', () => {
    const { t, h, tell } = make();
    tell(5, lines);
    assert.deepEqual(h.take().tokenHigh, ['simulateTransaction']);
    t.now = M0 + 1_799_999;
    assert.deepEqual(h.take().tokenHigh, ['simulateTransaction']);
    t.now = M0 + 1_800_000; // M0 is a whole minute: a window kept in buckets of 60 s ends here too
    assert.deepEqual(h.take().tokenHigh, []);
  });
});

describe('counts() (ChainCounts, s.21.2)', () => {
  const NONE: ChainCounts = {
    read: { answered: 0, failed: 0 },
    denied: { P0: 0, P1: 0, P2: 0 },
    token: {},
    background: { answered: 0, failed: 0, denied: {} },
    httpBytes: 0,
    simulations: 0,
  };

  it('every key from the start, at 0; a Partial only what was counted; frozen in depth', () => {
    const { h } = make();
    assert.deepEqual(h.counts(), NONE);
    frozenDeep(h.counts());
  });

  it('each field on its own', () => {
    const cases: readonly (readonly [string, ReadOutcome, Partial<ChainCounts>])[] = [
      ['an answer', outcome(null, 'P1', 'getMultipleAccounts', 'safety', 700), { read: { answered: 1, failed: 0 }, httpBytes: 700 }],
      ['a failure', outcome(TIMEOUT, 'P2', 'getSlot', 'slot', 31), { read: { answered: 0, failed: 1 }, httpBytes: 31 }],
      ['a stale answer', outcome(STALE, 'P0'), { read: { answered: 0, failed: 1 } }],
      ['a P0 denial', outcome(DENIED, 'P0'), { denied: { P0: 1, P1: 0, P2: 0 } }],
      ['a P1 denial', outcome(DENIED, 'P1'), { denied: { P0: 0, P1: 1, P2: 0 } }],
      ['a P2 denial', outcome(DENIED, 'P2'), { denied: { P0: 0, P1: 0, P2: 1 } }],
      ['a token refusal', outcome(TOO_LARGE, 'P1', 'getProgramAccounts', 'safety', 5), { read: { answered: 0, failed: 1 }, token: { getProgramAccounts: 1 }, httpBytes: 5 }],
      ['a P3 answer', outcome(null, 'P3', 'getSignaturesForAddress', 'audit', 224_000), { background: { answered: 1, failed: 0, denied: {} }, httpBytes: 224_000 }],
      ['a P4 failure', outcome({ kind: 'transport' }, 'P4', 'getSignaturesForAddress', 'anchors', 9), { background: { answered: 0, failed: 1, denied: {} }, httpBytes: 9 }],
      ['a P3 denial', outcome({ kind: 'denied', reason: 'shed', retryAtMs: 5 }, 'P3', 'getMultipleAccounts', 'crowdflow'), { background: { answered: 0, failed: 0, denied: { shed: 1 } } }],
      ['a P3 simulation refused for its lines', outcome(LINES, 'P3', 'simulateTransaction', 'twins'), { background: { answered: 0, failed: 1, denied: {} }, simulations: 1 }],
      ['a P1 simulation answered', outcome(null, 'P1', 'simulateTransaction', 'safety', 88), { read: { answered: 1, failed: 0 }, httpBytes: 88, simulations: 1 }],
      ['a P1 simulation denied', outcome(DENIED, 'P1', 'simulateTransaction'), { denied: { P0: 0, P1: 1, P2: 0 }, simulations: 1 }],
      ['a P1 simulation refused by its builder', outcome(OUR_BUG, 'P1', 'simulateTransaction'), { read: { answered: 0, failed: 1 }, simulations: 1 }],
    ];
    for (const [what, o, change] of cases) {
      const { h } = make();
      h.outcome(o);
      assert.deepEqual(h.counts(), { ...NONE, ...change }, what);
      assert.deepEqual(h.counts(), { ...NONE, ...change }, `${what}: reading counts nothing`);
    }
  });

  it('sums since construction: no window, no take and no broken clock takes anything away (R207)', () => {
    const { t, h, tell } = make();
    tell(3, outcome(null, 'P0', 'getSlot', 'clock', 100));
    h.take();
    t.now += 10_000_000;
    tell(2, outcome(TIMEOUT, 'P1', 'getMultipleAccounts', 'safety', 10));
    tell(4, outcome(LINES, 'P1', 'simulateTransaction', 'safety', 1));
    t.fails = true;
    tell(2, outcome({ kind: 'denied', reason: 'connections', retryAtMs: 5 }, 'P4', 'getMultipleAccounts', 'momentum'));
    tell(1, outcome({ kind: 'denied', reason: 'total-cap', retryAtMs: 5 }, 'P3', 'getMultipleAccounts', 'momentum'));
    t.fails = false;
    h.take();
    const c = h.counts();
    assert.deepEqual(c, {
      read: { answered: 3, failed: 6 },
      denied: { P0: 0, P1: 0, P2: 0 },
      token: { simulateTransaction: 4 },
      background: { answered: 0, failed: 0, denied: { connections: 2, 'total-cap': 1 } },
      httpBytes: 324,
      simulations: 4,
    });
    frozenDeep(c);
    tell(1, answered);
    assert.equal(c.read.answered, 3, 'an answer given does not change afterwards');
  });
});

describe('a bad outcome and a bad clock never leave as a throw', () => {
  it('an outcome nobody can class is our own bug (R204)', () => {
    for (const o of [null, undefined, 7, {}, { ...outcome(null), failure: { kind: 'no-such-kind' } }, { ...outcome(null), failure: 'timeout' }, { ...outcome(TIMEOUT), method: 'sendTransaction' }]) {
      const { h } = make();
      assert.doesNotThrow(() => h.outcome(o as ReadOutcome));
      assert.equal(h.take().bug, true, JSON.stringify(o));
      assert.doesNotThrow(() => h.counts());
    }
  });

  it('the clock throwing or giving no finite number: no throw; a failure then is not lost, an answer then waters nothing down (R205)', () => {
    for (const break_ of [(t: Clock) => { t.fails = true; }, (t: Clock) => { t.now = Number.NaN; }, (t: Clock) => { t.now = Number.NEGATIVE_INFINITY; }, (t: Clock) => { t.now = Number.POSITIVE_INFINITY; }]) {
      const lost = make();
      lost.tell(99, answered);
      break_(lost.t);
      assert.doesNotThrow(() => lost.tell(1, failed));
      lost.t.fails = false;
      lost.t.now = M0 + 1;
      const e = lost.h.take();
      assert.equal(e.rpcBad, true, 'nobody knows when it was: bad');
      assert.equal(e.rpcFailed, true);

      const water = make();
      break_(water.t);
      water.tell(100, answered);
      water.t.fails = false;
      water.t.now = M0 + 1;
      water.tell(1, failed);
      assert.equal(water.h.take().rpcBad, true, '1 of 1');

      const asked = make();
      asked.tell(1, failed);
      break_(asked.t);
      assert.doesNotThrow(() => asked.h.take());
      assert.doesNotThrow(() => asked.h.counts());
      frozenDeep(asked.h.take());
    }
  });

  it('an answer, a stale answer or a token refusal that no clock can place opens nothing by itself', () => {
    const { t, h, tell } = make();
    t.fails = true;
    tell(3, answered);
    tell(3, outcome(LINES, 'P1', 'simulateTransaction'));
    t.fails = false;
    assert.deepEqual(h.take(), GOOD);
    t.fails = true;
    tell(1, outcome(STALE));
    t.fails = false;
    assert.deepEqual(h.take(), { ...GOOD, behind: true });
  });

  it('a clock that goes back loses no failure', () => {
    const { t, h, tell } = make();
    tell(1, failed);
    t.now = M0 - 1;
    assert.equal(h.take().rpcBad, true);
    t.now = M0 - 100_000;
    assert.equal(h.take().rpcBad, true);
    t.now = M0 + 119_999;
    assert.equal(h.take().rpcBad, true);
    t.now = M0 + 120_000;
    assert.equal(h.take().rpcBad, false);
  });
});
