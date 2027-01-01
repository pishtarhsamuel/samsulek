// Health, each breaker's own evidence (PHASE3_DESIGN s.21.4's table and its bullets, s.21.3's "Behind, dead or asleep",
// s.21.12's 3h-2 list; RISK_POLICY s.8): what opens each of the eight, what keeps it open, what does neither, every
// number one ms before and on time. The one rule all of them share is in health.test.ts. A hand clock. Written before
// src/app/health.ts (D14).
//
// Planted bugs (s.21.12's P marks) and the tests that catch them:
// - only the step's look counts (P132, P140): 'a tick without a feed or a stream, all good again before the next look';
// - CLOCK from the step's copy: 'read at the call'; - after an unblock CLUSTER closed: 'after chain-unblocked ...';
// - a later clusterOk clears a wrong cluster: 'another cluster is for good';
// - VENUE_CHANGED on both venues: 'each of the four reasons, for its own venue only'; one not-green refresh forgiven:
//   'one not-green refresh starts the 30 minutes again'; a deploy change that clears: 'a deploy change stays';
// - P3 and P4 outcomes: 'no P3 or P4 outcome opens or keeps anything' (and the property);
// - DECODE judged by a rounded share, or closed when it is not judged: the DECODE tests;
// - VENUE_CHANGED still at five unknown events, or a newer event taken for an unknown one (P143): 'one unknown event ...';
// - P145's rule judged on legs decoded, with `<=`, without a baseline or by a stream mostly down, in place of the old rule,
//   notes of a tick without legs or live time dropped, or notes that never leave: 'marker notes without their legs'.
//
// Readings (numbers go on from health.test.ts's; each keeps entries off longer):
// - R220: a verdict VERDICT_ACTIONS does not have is not 'none': CLOCK. (health.ts may not import app/time-guard.ts at
//   run time under today's A4, so it may hold its own list: this file compares it with VERDICT_ACTIONS verdict by verdict.)
// - R221: a window of s.21.4 is never shorter than written: an event 599,999 ms old counts wherever it fell. A window
//   kept in buckets may hold one up to one bucket longer: exact ends are tested only where a bucket ends too.
// - R222: "the plane has run 600,000 ms" counts from createHealth; a tick's live time is the time since the tick before
//   it (the first: since createHealth), counted when that tick says the stream is live.
// - R223: a note for a venue that has no cell ('raydium-cpmm') opens neither and throws nothing: no entry exists there.
// - R224: the clusterDue time runs from the first refresh that saw it true, and starts again after one that saw it false.
// - R363 (s.21.20): a marker note counts in the tick that told it, live or not, with a leg or not, as legs do. An unknown
//   event that no look saw for 600,000 ms is not pinned: every entry looks first, and the health loop looks each second.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHealth, type Health } from '../../../src/app/health.ts';
import type { LoopName } from '../../../src/app/loops.ts';
import { VERDICT_ACTIONS, createTimeGuard, type TimeVerdict } from '../../../src/app/time-guard.ts';
import { FEATURES, classifyFailure } from '../../../src/chain/client.ts';
import type { StreamState } from '../../../src/chain/ws.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, type Bps } from '../../../src/core/units.ts';
import type { DeployProgram } from '../../../src/safety/deploy.ts';
import type { ProbeVenue } from '../../../src/safety/probe.ts';
import {
  CLOSED, DENIED, FAILURES, FEED, M0, OPEN, QUIET, STALE, STALE_ONLY, TIMEOUT, W0, bad, calm, counts, event, goodWorld, look, outcome, run, sourcesOf,
  type At, type World,
} from './health-fixtures.ts';

const HOUR = 3_600_000;
const MIN30 = 1_800_000;

describe('DATA_STALE', () => {
  it('the stream in any state but live, seen at the call; open 60 s from the last time it was so', () => {
    for (const state of ['idle', 'connecting', 'subscribing', 'backoff', 'stopped', 'no-such-state'] as const) {
      const { w, h } = calm();
      w.state = state as StreamState;
      assert.deepEqual(h.breakers(), STALE_ONLY, state);
      run(w, h, 90_000);
      assert.deepEqual(h.breakers(), STALE_ONLY, state);
      w.state = 'live';
      w.pass(59_999);
      assert.equal(look(h, 'data-stale'), null, `${state}: 60 healthy seconds from the last look`);
      w.pass(1);
      assert.equal(look(h, 'data-stale'), w.wall + QUIET, state);
    }
  });

  it('a slot 4,999 ms old is good, 5,000 stale; none, no number, or one from the future is stale (R213)', () => {
    const at = (v: At): readonly unknown[] => {
      const { w, h } = calm();
      w.lastSlotAt = v;
      return h.breakers();
    };
    const now = M0 + 600_000;
    assert.deepEqual(at(now), []);
    assert.deepEqual(at(now - 4_999), []);
    assert.deepEqual(at(now - 5_000), STALE_ONLY);
    assert.deepEqual(at(now - 5_001), STALE_ONLY);
    for (const v of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, now + 1, undefined as unknown as null]) {
      assert.deepEqual(at(v), STALE_ONLY, String(v));
    }
  });

  it('a feed that runs late (P307): 150 slots from the slot the bot knows is good, 151 is stale, behind it or ahead, and none told is stale (P: no look at it; >= for >; one side only)', () => {
    const at = (told: World['told']): readonly unknown[] => {
      const { w, h } = calm();
      w.told = told;
      return h.breakers();
    };
    assert.deepEqual(at('tip'), []);
    assert.deepEqual(at(FEED - 150n), []);
    assert.deepEqual(at(FEED - 151n), STALE_ONLY);
    assert.deepEqual(at(FEED - 1_000_000n), STALE_ONLY);
    assert.deepEqual(at(null), STALE_ONLY);
    assert.deepEqual(at(FEED + 1n), []);
    assert.deepEqual(at(FEED + 150n), []);
    assert.deepEqual(at(FEED + 151n), STALE_ONLY, 'one of the two slots is wrong');
    assert.deepEqual(at((1n << 63n) - 1n), STALE_ONLY);
  });

  it('a late feed says so in the log, opens once and closes only 60 s and the quiet time after it caught up (P307)', () => {
    const { w, h } = calm();
    const before = w.log.length;
    w.told = FEED - 151n;
    h.step();
    assert.deepEqual(w.log.slice(before).map((c) => [c.breaker, c.to, c.why]), [['DATA_STALE', 'open', 'feed-late']]);
    run(w, h, 30_000);
    assert.equal(w.log.length, before + 1);
    w.told = FEED - 150n;
    w.pass(59_999);
    assert.equal(look(h, 'data-stale'), null);
    w.pass(1);
    assert.equal(look(h, 'data-stale'), w.wall + QUIET);
  });

  it('the reasons in their order: a feed that is down, silent or without a known slot is told as that, not as late', () => {
    const why = (set: Partial<World>): string | undefined => {
      const { w, h } = calm();
      const before = w.log.length;
      Object.assign(w, { told: FEED - 151n }, set);
      h.step();
      return w.log[before]?.why;
    };
    assert.equal(why({}), 'feed-late');
    assert.equal(why({ told: null }), 'feed-late');
    assert.equal(why({ told: FEED + 151n }), 'feed-ahead');
    assert.equal(why({ state: 'backoff' }), 'stream-down');
    assert.equal(why({ lastSlotAt: null }), 'slot-old');
    assert.equal(why({ slot: null }), 'slot-unknown');
  });

  it('a feed that knows no slot', () => {
    const { w, h } = calm();
    w.slot = null;
    assert.deepEqual(h.breakers(), STALE_ONLY);
  });

  it('the tick\'s and the health loop\'s beats: 4,999 ms old is good, 5,000, none, no number or the future is not; each alone', () => {
    const now = M0 + 600_000;
    for (const which of ['tick', 'health'] as const) {
      const at = (v: At): readonly unknown[] => {
        const { w, h } = calm();
        w[which] = v;
        return h.breakers();
      };
      assert.deepEqual(at(now - 4_999), [], which);
      for (const v of [now - 5_000, now - 5_001, null, Number.NaN, Number.POSITIVE_INFINITY, now + 1, undefined as unknown as null]) {
        assert.deepEqual(at(v), STALE_ONLY, `${which} ${String(v)}`);
      }
    }
  });

  it('a process that froze or slept refuses at its first call, before any loop has run', () => {
    const { w, h } = calm();
    const now = w.mono;
    Object.assign(w, { tick: now, health: now, lastSlotAt: now });
    w.pass(4_999);
    assert.deepEqual(h.breakers(), []);
    w.pass(1);
    assert.deepEqual(h.breakers(), STALE_ONLY);
    const o = calm();
    Object.assign(o.w, { tick: o.w.mono, health: o.w.mono, lastSlotAt: o.w.mono });
    o.w.pass(8 * HOUR);
    assert.deepEqual(o.h.breakers(), STALE_ONLY);
    Object.assign(o.w, { tick: 'now', health: 'now', lastSlotAt: 'now' }); // every loop ran again
    o.w.pass(59_999);
    assert.deepEqual(o.h.breakers(), STALE_ONLY);
  });

  it('a tick without a feed or a stream, all good again before the next look: open for 60 s, then quiet (P: only the step\'s look counts)', () => {
    for (const [live, known] of [[true, false], [false, true], [false, false]] as const) {
      const { w, h } = calm();
      w.pass(250);
      h.ingested(counts(), live, known);
      const t = w.mono;
      w.pass(250);
      h.ingested(counts(), true, true);
      w.pass(500);
      h.step();
      assert.deepEqual(h.breakers(), STALE_ONLY, `live ${String(live)}, feed ${String(known)}`);
      w.pass(t + 59_999 - w.mono);
      assert.deepEqual(h.breakers(), STALE_ONLY);
      w.pass(1_000);
      const until = look(h, 'data-stale');
      assert.ok(typeof until === 'number' && until > w.wall && until <= w.wall + QUIET, 'then quiet');
      // P132: at least 6 minutes after the tick, whatever came between
      w.pass(t + 359_999 - w.mono);
      assert.notEqual(look(h, 'data-stale'), 'closed');
    }
    const { w, h } = calm();
    for (let i = 0; i < 100; i += 1) {
      w.pass(250);
      h.ingested(counts({ legs: 1, decoded: 1 }), true, true);
    }
    assert.deepEqual(h.breakers(), [], 'good ticks say nothing');
  });

  it('a throw in any of the four loops', () => {
    for (const name of ['tick', 'health', 'p0', 'p3'] satisfies LoopName[]) {
      const { w, h } = calm();
      h.threw(name);
      assert.deepEqual(h.breakers(), STALE_ONLY, name);
      w.pass(59_999);
      assert.deepEqual(h.breakers(), STALE_ONLY, `${name}: from closed too, so a trip and not only a touch`);
      w.pass(1);
      assert.equal(look(h, 'data-stale'), w.wall + QUIET, name);
    }
  });

  it("the stream's own bug ('chain-our-bug' with no method, C10), not the read client's", () => {
    const { h } = calm();
    h.event(event('chain-our-bug', 'getMultipleAccounts'));
    assert.deepEqual(h.breakers(), []);
    h.event(event('chain-our-bug'));
    assert.deepEqual(h.breakers(), STALE_ONLY);
  });
});

describe('the read client\'s outcomes at the breakers (s.21.4 "RPC_ERRORS counts")', () => {
  it('each failure alone at P0, P1 and P2 opens its own breaker or none', () => {
    for (const priority of ['P0', 'P1', 'P2'] as const) {
      for (const f of FAILURES) {
        const { h } = calm();
        const o = outcome(f, priority);
        h.outcomes.outcome(o);
        const c = classifyFailure(f, o);
        const want = c === 'DATA_STALE' ? STALE_ONLY : c === 'RPC_ERRORS' && (f.kind !== 'denied' || priority === 'P0') ? [bad('rpc-errors')] : [];
        assert.deepEqual(h.breakers(), want, `${priority} ${f.kind} (${c})`);
      }
    }
  });

  it('no P3 or P4 outcome opens or keeps anything (P: C49): every failure and feature, while RPC_ERRORS is open and while all is closed', () => {
    const plain = calm();
    const noisy = calm();
    const flood = (h: Health): void => {
      for (const priority of ['P3', 'P4'] as const) {
        for (const feature of FEATURES) {
          for (const f of [null, ...FAILURES]) {
            h.outcomes.outcome(outcome(f, priority, 'getSignaturesForAddress', feature));
          }
        }
      }
    };
    flood(noisy.h);
    assert.deepEqual(noisy.h.breakers(), []);
    for (const { h } of [plain, noisy]) {
      h.outcomes.outcome(outcome(TIMEOUT)); // 1 of 1
    }
    for (let i = 0; i < 80; i += 1) {
      for (const { w, h } of [plain, noisy]) {
        run(w, h, 10_000);
        assert.notEqual(look(h, 'data-stale'), null);
      }
      flood(noisy.h);
      assert.deepEqual(noisy.h.breakers(), plain.h.breakers(), `${(i + 1) * 10} s on`);
    }
    assert.deepEqual(plain.h.breakers(), []);
  });

  it('over one in five of 2 minutes: 1 of 5 no, 2 of 9 yes; the failure leaves the window after 120,000 ms, and 5 clean minutes run from then', () => {
    const { h } = calm();
    const tell = (fails: number, answers: number): void => {
      for (let i = 0; i < fails + answers; i += 1) {
        h.outcomes.outcome(outcome(i < fails ? { kind: 'http', status: 502 } : null));
      }
    };
    tell(1, 4);
    assert.deepEqual(h.breakers(), []);
    tell(1, 3);
    assert.deepEqual(h.breakers(), [bad('rpc-errors')]);

    const alone = calm();
    const t = alone.w.mono;
    alone.h.outcomes.outcome(outcome(TIMEOUT));
    alone.h.step();
    alone.w.pass(119_999);
    alone.h.step(); // still 1 of 1
    alone.w.pass(299_999);
    assert.equal(look(alone.h, 'rpc-errors'), null, 'bad until its last ms in the window');
    alone.w.pass(1);
    assert.equal(look(alone.h, 'rpc-errors'), alone.w.wall + QUIET);
    assert.equal(alone.w.mono, t + 119_999 + 300_000);
  });

  it('a P1 or P2 denial is our own budget: it neither opens nor keeps RPC_ERRORS (P123)', () => {
    const { w, h } = calm();
    for (let i = 0; i < 30; i += 1) {
      h.outcomes.outcome(outcome(null));
    }
    h.outcomes.outcome(outcome(DENIED, 'P0'));
    h.breakers();
    for (let i = 0; i < 299; i += 1) {
      w.pass(1_000);
      h.outcomes.outcome(outcome(DENIED, i % 2 === 0 ? 'P1' : 'P2'));
      h.step();
    }
    w.pass(1_000);
    assert.equal(look(h, 'rpc-errors'), w.wall + QUIET);
  });
});

describe('PROVIDER_BLOCKED and CLUSTER', () => {
  it('a block holds from chain-blocked to chain-unblocked, then 5 minutes quiet from the unblock (R210)', () => {
    const { w, h } = calm();
    h.event(event('chain-blocked', 'getSlot'));
    assert.deepEqual(h.breakers(), [bad('provider-blocked')]);
    w.pass(900_000); // nobody looked: the last bad moment is the unblock all the same
    h.event(event('chain-unblocked', 'getGenesisHash'));
    h.clusterOk();
    const end = w.wall + QUIET;
    assert.deepEqual(h.breakers(), [bad('provider-blocked', end), bad('cluster', end)]);
    w.pass(QUIET - 1);
    assert.deepEqual(h.breakers(), [bad('provider-blocked', end), bad('cluster', end)]);
    w.pass(1);
    assert.deepEqual(h.breakers(), []);
    run(w, h, HOUR);
    assert.deepEqual(h.breakers(), []);
  });

  it('blocked again before the quiet is over; two chain-blocked and one chain-unblocked', () => {
    const { w, h } = calm();
    h.event(event('chain-blocked'));
    h.event(event('chain-blocked'));
    h.event(event('chain-unblocked'));
    h.clusterOk();
    assert.equal(look(h, 'provider-blocked'), w.wall + QUIET);
    w.pass(200_000);
    h.event(event('chain-blocked'));
    assert.equal(look(h, 'provider-blocked'), null);
    run(w, h, 24 * HOUR, 60_000);
    assert.equal(look(h, 'provider-blocked'), null, 'no time limit of its own');
  });

  it('CLUSTER is open before the first clusterOk, however long', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    h.signal(CLOSED);
    run(w, h, 3 * HOUR, 30_000);
    assert.deepEqual(h.breakers(), [bad('cluster')]);
    h.clusterOk();
    assert.deepEqual(h.breakers(), [bad('cluster', w.wall + QUIET)]);
    w.pass(QUIET);
    assert.deepEqual(h.breakers(), []);
  });

  it('after chain-unblocked until the next clusterOk (P), by order and not by time: the same millisecond tells them apart', () => {
    const { w, h } = calm();
    h.event(event('chain-blocked'));
    h.clusterOk(); // while blocked: before the unblock, so it does not count
    h.event(event('chain-unblocked'));
    run(w, h, HOUR);
    assert.deepEqual(h.breakers(), [bad('cluster')], 'the block is over, the check is not made');
    h.clusterOk();
    assert.equal(look(h, 'cluster'), w.wall + QUIET);
    w.pass(QUIET);
    assert.deepEqual(h.breakers(), []);
    h.clusterOk();
    h.event(event('chain-unblocked')); // one with no block before it asks for a new check too
    assert.equal(look(h, 'cluster'), null);
  });

  it('a check due for 599,999 ms is no matter, for 600,000 it is (P); a check that is made starts the time again', () => {
    const { w, h } = calm();
    w.due = true;
    h.step();
    run(w, h, 599_000);
    w.pass(999);
    assert.deepEqual(h.breakers(), []);
    w.pass(1);
    assert.deepEqual(h.breakers(), [bad('cluster')]);
    run(w, h, HOUR);
    assert.deepEqual(h.breakers(), [bad('cluster')]);
    h.clusterOk();
    w.due = false;
    const until = look(h, 'cluster');
    assert.ok(typeof until === 'number' && until > w.wall && until <= w.wall + QUIET);
    w.pass(QUIET);
    assert.deepEqual(h.breakers(), []);
    // R224: never twice 599 s in one
    w.due = true;
    run(w, h, 599_000);
    w.due = false;
    run(w, h, 1_000);
    w.due = true;
    run(w, h, 599_000);
    assert.deepEqual(h.breakers(), []);
    run(w, h, 2_000);
    assert.deepEqual(h.breakers(), [bad('cluster')]);
  });

  it('another cluster is for good, later clusterOk calls included (P)', () => {
    const { w, h } = calm();
    h.event(event('chain-wrong-cluster', 'getGenesisHash'));
    assert.deepEqual(h.breakers(), [bad('cluster')]);
    for (let i = 0; i < 48; i += 1) {
      h.clusterOk();
      run(w, h, HOUR, 60_000);
      assert.deepEqual(h.breakers(), [bad('cluster')], `${i + 1} hours on`);
    }
    h.event(event('chain-unblocked'));
    h.clusterOk();
    assert.deepEqual(h.breakers(), [bad('cluster')]);
  });
});

describe('CLOCK', () => {
  it("every verdict whose action is not 'none', and one nobody knows (R220); the guard is asked about the wall clock's own reading", () => {
    for (const [verdict, action] of [...Object.entries(VERDICT_ACTIONS), ['no-such-verdict', 'halt'], ['toString', 'halt']] as [TimeVerdict, string][]) {
      const { w, h } = calm();
      w.verdict = verdict;
      assert.deepEqual(h.breakers(), action === 'none' ? [] : [bad('clock')], verdict);
      assert.ok(w.judged.length > 0 && w.judged.every((now) => now === w.wall));
    }
  });

  it('read at the call: the guard turns bad between two steps and breakers() shows it with no step (P: the step\'s copy used)', () => {
    const { w, h } = calm();
    h.step();
    w.verdict = 'wall-mono-drift';
    assert.deepEqual(h.breakers(), [bad('clock')]);
    w.verdict = 'trusted';
    assert.deepEqual(h.breakers(), [bad('clock', w.wall + QUIET)]);
    w.verdict = 'chain-skew';
    assert.deepEqual(h.breakers(), [bad('clock')], 'and bad again while quiet');
  });

  it('with the real time guard: a wall step of 2,000 ms is no matter, of 2,001 it is, at once (C13)', () => {
    for (const [step, want] of [[2_000, []], [2_001, [bad('clock')]], [-2_001, [bad('clock')]]] as const) {
      const w = goodWorld();
      const s = sourcesOf(w);
      const time = createTimeGuard({ raw: { now: () => w.wall }, mono: s.mono });
      const h = createHealth({ ...s, clock: time.clock, guard: time.guard });
      h.clusterOk();
      h.signal(CLOSED);
      const read = (n: bigint): void => time.note({ kind: 'time', slot: slot(473_300_561n + n), blockTimeMs: w.wall - 15_000, wallAtMs: w.wall, monoAtMs: w.mono });
      read(0n);
      run(w, h, 300_000);
      read(1n);
      run(w, h, 300_000);
      read(2n);
      assert.deepEqual(h.breakers(), []);
      w.pass(500);
      w.wall += step;
      assert.deepEqual(h.breakers(), want, `${step} ms`);
    }
  });
});

describe('VENUE_CHANGED', () => {
  const VENUES = ['pump-curve', 'pumpswap'] as const;
  const WHY: readonly (readonly [string, (h: Health, v: ProbeVenue) => void])[] = [
    ['a redeployed program', (h, v) => h.notes.deployChanged(v, v === 'pumpswap' ? 'pumpswap' : 'pump')],
    ['a newer layout', (h, v) => h.notes.layoutNewer(v)],
    ['our builder wrong', (h, v) => h.notes.builderSuspect(v)],
    ['one unknown event', (h, v) => h.ingested(counts(v === 'pumpswap' ? { pumpswap: 1 } : { pump: 1 }), true, true)],
  ];

  it('each of the four reasons, for its own venue only (P: both); voidVenue once, for that venue', () => {
    for (const v of VENUES) {
      for (const [what, tell] of WHY) {
        const { w, h } = calm();
        tell(h, v);
        assert.deepEqual(h.breakers(), [bad(`venue-changed:${v}`)], `${what}, ${v}`);
        run(w, h, 60_000);
        tell(h, v);
        run(w, h, 60_000);
        assert.deepEqual(h.breakers(), [bad(`venue-changed:${v}`)], `${what}, ${v}`);
        assert.deepEqual(w.voided, [v], `${what}, ${v}: its verdicts voided once, a second reason while open adds none`);
      }
    }
  });

  it('voidVenue at each opening: from quiet and from closed again, never for quiet or the end', () => {
    const { w, h } = calm();
    h.notes.layoutNewer('pump-curve');
    h.breakers();
    w.pass(MIN30);
    h.breakers();
    assert.deepEqual(w.voided, ['pump-curve']);
    h.notes.builderSuspect('pump-curve'); // while quiet
    h.breakers();
    assert.deepEqual(w.voided, ['pump-curve', 'pump-curve']);
    w.pass(MIN30);
    h.breakers();
    w.pass(QUIET);
    assert.deepEqual(h.breakers(), []);
    assert.equal(w.voided.length, 2);
    h.notes.layoutNewer('pump-curve');
    h.breakers();
    assert.equal(w.voided.length, 3);
  });

  it('a program both venues need: a note for each opens each', () => {
    const { w, h } = calm();
    const shared: DeployProgram = 'pump-fees';
    for (const v of VENUES) {
      h.notes.deployChanged(v, shared);
    }
    assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve'), bad('venue-changed:pumpswap')]);
    assert.deepEqual([...w.voided].sort(), ['pump-curve', 'pumpswap']);
  });

  it('one unknown event is enough (P143; P: five), for its venue only; newer and known ones never', () => {
    const { w, h } = calm();
    h.ingested(counts({ newer: 40, legs: 40, decoded: 40, notes: 40 }), true, true);
    assert.deepEqual(h.breakers(), []);
    w.pass(1_000);
    h.ingested(counts({ pumpswap: 1 }), true, true);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pumpswap')], 'at the very next look');
    assert.deepEqual(w.voided, ['pumpswap']);
    run(w, h, 60_000);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pumpswap')]);
    h.ingested(counts({ pump: 1 }), true, true);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve'), bad('venue-changed:pumpswap')]);
    assert.deepEqual(w.voided, ['pumpswap', 'pump-curve']);
    const many = calm();
    many.h.ingested(counts({ pump: 500 }), true, true);
    assert.deepEqual(many.h.breakers(), [bad('venue-changed:pump-curve')]);
  });

  it('it counts until it is 600,000 ms old, never a shorter time, wherever it fell (R221); the 30 minutes run from the last look that saw it', () => {
    /** Told, seen, and looked at again `gap` ms on: did that second look see it still? */
    const saw = (offset: number, gap: number): boolean => {
      const { w, h } = calm();
      w.pass(offset);
      h.ingested(counts({ pump: 1 }), true, true);
      assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve')]);
      w.pass(gap);
      assert.equal(look(h, 'venue-changed:pump-curve'), null);
      w.pass(MIN30 - gap); // 30 minutes from the first look
      const until = look(h, 'venue-changed:pump-curve');
      if (until !== null) {
        assert.equal(until, w.wall + QUIET);
        return false;
      }
      w.pass(gap - 1);
      assert.equal(look(h, 'venue-changed:pump-curve'), null);
      w.pass(1);
      assert.equal(look(h, 'venue-changed:pump-curve'), w.wall + QUIET, '30 minutes from the second look');
      return true;
    };
    assert.equal(saw(0, 599_999), true);
    assert.equal(saw(0, 600_000), false);
    for (const offset of [1, 4_321, 5_000, 9_999, 10_000]) {
      assert.equal(saw(offset, 599_999), true, `${offset} ms on`);
      assert.equal(saw(offset, 611_000), false, `${offset} ms on, long gone`);
    }
  });

  it('looked at each second it does end, and one more event before the end begins the time anew', () => {
    const { w, h } = calm();
    h.ingested(counts({ pump: 1 }), true, true);
    run(w, h, 599_000);
    w.pass(MIN30 - 1);
    assert.equal(look(h, 'venue-changed:pump-curve'), null);
    h.ingested(counts({ pump: 1 }), true, true);
    run(w, h, 599_000);
    w.pass(MIN30 - 1);
    assert.equal(look(h, 'venue-changed:pump-curve'), null);
    run(w, h, 12_000 + QUIET);
    assert.equal(look(h, 'venue-changed:pump-curve'), 'closed', 'and it does end');
    assert.deepEqual(w.voided, ['pump-curve'], 'one opening');
  });

  it('green for 30 minutes clears a newer layout, a wrong builder and unknown events; one not-green refresh starts the 30 minutes again (P)', () => {
    for (const v of VENUES) {
      const { w, h } = calm();
      h.notes.builderSuspect(v);
      run(w, h, 1_700_000);
      w.green[v] = 'not-green';
      w.pass(1_000);
      h.step();
      w.green[v] = 'green';
      const t = w.mono;
      run(w, h, MIN30 - 1_000);
      w.pass(999);
      assert.equal(look(h, `venue-changed:${v}`), null, 'only 30 whole green minutes');
      w.pass(1);
      assert.equal(look(h, `venue-changed:${v}`), w.wall + QUIET);
      assert.equal(w.mono, t + MIN30);
      w.green[v] = 'not-green';
      assert.equal(look(h, `venue-changed:${v}`), w.wall + QUIET, 'quiet: a self-test does not open it');
      w.pass(QUIET);
      assert.deepEqual(h.breakers(), []);
      run(w, h, HOUR);
      assert.deepEqual(h.breakers(), []);
    }
  });

  it("the other venue's self-test is not asked about this one", () => {
    const { w, h } = calm({ green: { 'pump-curve': 'green', pumpswap: 'not-green' } });
    h.notes.layoutNewer('pump-curve');
    run(w, h, MIN30);
    assert.equal(look(h, 'venue-changed:pump-curve'), w.wall + QUIET);
  });

  it('before C93 no probe runs, so nothing is ever green: closed stays closed, open stays open until a restart', () => {
    const { w, h } = calm({ green: { 'pump-curve': 'not-green', pumpswap: 'not-green' } });
    run(w, h, HOUR);
    assert.deepEqual(h.breakers(), []);
    h.notes.layoutNewer('pump-curve');
    run(w, h, 72 * HOUR, 60_000);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve')]);
  });

  it('a deploy change stays until the process ends, green or not (P: it clears after 30 minutes); a later reason changes nothing', () => {
    for (const program of ['pump', 'pump-fees', 'token-2022'] as const) {
      const { w, h } = calm();
      h.notes.deployChanged('pump-curve', program);
      run(w, h, 48 * HOUR, 60_000);
      assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve')], program);
      h.notes.layoutNewer('pump-curve');
      run(w, h, MIN30 + QUIET);
      assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve')], program);
      assert.deepEqual(w.voided, ['pump-curve'], program);
    }
    const late = calm(); // a deploy change on a breaker that was open for another reason
    late.h.notes.layoutNewer('pumpswap');
    late.h.step();
    late.h.notes.deployChanged('pumpswap', 'pumpswap');
    run(late.w, late.h, 6 * HOUR, 60_000);
    assert.deepEqual(late.h.breakers(), [bad('venue-changed:pumpswap')]);
  });

  it('a venue that has no cell opens neither (R223)', () => {
    const { w, h } = calm();
    h.notes.layoutNewer('raydium-cpmm');
    h.notes.deployChanged('raydium-cpmm', 'token-2022');
    h.step();
    assert.deepEqual(h.breakers(), []);
    assert.deepEqual(w.voided, []);
  });
});

describe('FOMO_SIGNAL', () => {
  it('open while the last signal is, from no signal yet to the first closed one; then 5 minutes quiet from that signal', () => {
    const { w, h } = calm();
    h.signal(OPEN);
    assert.deepEqual(h.breakers(), [bad('fomo-signal')]);
    run(w, h, 6 * HOUR, 60_000);
    h.signal(OPEN);
    assert.deepEqual(h.breakers(), [bad('fomo-signal')], 'the last signal counts, however old');
    w.pass(30_000);
    h.signal(CLOSED);
    assert.deepEqual(h.breakers(), [bad('fomo-signal', w.wall + QUIET)]);
    w.pass(QUIET - 1);
    assert.equal(look(h, 'fomo-signal'), w.wall + 1);
    w.pass(1);
    assert.deepEqual(h.breakers(), []);
    run(w, h, 6 * HOUR, 60_000);
    assert.deepEqual(h.breakers(), []);
  });

  it('an open signal between two looks is not lost', () => {
    const { w, h } = calm();
    h.signal(OPEN);
    w.pass(500);
    h.signal(CLOSED);
    assert.equal(look(h, 'fomo-signal'), w.wall + QUIET);
  });
});

describe('DECODE', () => {
  const TICK = 250;
  type Tick = { readonly legs?: number; readonly decoded?: number; readonly notes?: number; readonly live?: boolean };

  /** A health of its own, every source good, ticking from M0: `at` names what one tick carries, by the time it ends. */
  function ticking(baseline: Bps | null): { readonly w: World; readonly h: Health; ticks(until: number, at?: (ms: number) => Tick): void } {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    h.clusterOk();
    h.signal(CLOSED);
    h.decodeBaseline(baseline);
    return {
      w,
      h,
      ticks: (until, at = () => ({})) => {
        while (w.mono - M0 + TICK <= until) {
          w.pass(TICK);
          const { live = true, ...c } = at(w.mono - M0);
          w.state = live ? 'live' : 'backoff';
          h.ingested(counts(c), live, true);
        }
        w.state = 'live';
        w.pass(M0 + until - w.mono);
      },
    };
  }
  const decode = (h: Health): number | null | 'closed' => look(h, 'decode');
  /** All the legs in one tick, in the middle of the window. */
  const once = (legs: number, decoded: number) => (ms: number): { readonly legs?: number; readonly decoded?: number } => (ms === 300_000 ? { legs, decoded } : {});

  it('2,000 bps under the baseline opens, 1,999 does not, in whole numbers and never a rounded share', () => {
    for (const [baseline, legs, decoded, low] of [
      [10_000, 10_000, 8_000, true],
      [10_000, 10_000, 8_001, false],
      [10_000, 5, 4, true],
      [9_999, 5, 4, false],
      [8_667, 3, 2, true], // 20,000 <= 20,001
      [8_666, 3, 2, false], // 20,000 > 19,998, though 2 of 3 rounds down to 6,666
      [2_000, 7, 0, true],
      [1_999, 7, 0, false],
      [0, 7, 0, false],
      [10_000, 1, 0, true],
      [10_000, 1, 1, false],
    ] as const) {
      const { h, ticks } = ticking(bps(baseline));
      ticks(600_000, once(legs, decoded));
      assert.equal(decode(h), low ? null : 'closed', `${decoded} of ${legs} against ${baseline}`);
    }
  });

  it('not judged before the plane has run 600,000 ms; the scope is crowd flow only', () => {
    const { w, h, ticks } = ticking(bps(10_000));
    ticks(599_999, once(100, 0));
    assert.equal(decode(h), 'closed');
    w.pass(1);
    assert.equal(decode(h), null);
    assert.deepEqual(h.breakers().find((b) => b.name === 'DECODE'), bad('decode'));
  });

  it('judged with the stream live for 75% of the 600,000 ms, not with one tick less, not with 74%', () => {
    // 609,750: the last tick of a 10 s step, where the exact window and one kept in 60 buckets of 10 s hold the same ticks
    const end = 609_750;
    const with_ = (downTicks: number): number | null | 'closed' => {
      const { h, ticks } = ticking(bps(10_000));
      ticks(end, (ms) => ({ ...once(100, 0)(ms), live: ms <= 200_000 || ms > 200_000 + downTicks * TICK }));
      return decode(h);
    };
    assert.equal(with_(0), null);
    assert.equal(with_(600), null, '450,000 of 600,000');
    assert.equal(with_(601), 'closed');
    assert.equal(with_(624), 'closed', '74%');
    assert.equal(with_(2_000), 'closed');
  });

  it('no baseline or no legs: not judged, never opened; judged from the call that brings the baseline', () => {
    const none = ticking(null);
    none.ticks(700_000, (ms) => ({ legs: ms % 1_000 === 0 ? 5 : 0, decoded: 0 }));
    assert.equal(decode(none.h), 'closed');
    none.h.decodeBaseline(bps(10_000));
    assert.equal(decode(none.h), null);
    const empty = ticking(bps(10_000));
    empty.ticks(2_000_000);
    assert.equal(decode(empty.h), 'closed');
  });

  it('only the last 600,000 ms: low legs that left the window are gone, and so are good ones', () => {
    const { h, ticks } = ticking(bps(10_000));
    ticks(1_000_000, (ms) => (ms === 200_000 ? { legs: 1_000, decoded: 0 } : ms > 900_000 ? { legs: 1, decoded: 1 } : {}));
    assert.equal(decode(h), 'closed', 'the bad ones are 800 s old');
    const good = ticking(bps(10_000));
    good.ticks(1_000_000, (ms) => (ms === 200_000 ? { legs: 100_000, decoded: 100_000 } : ms > 900_000 ? { legs: 1, decoded: 0 } : {}));
    assert.equal(decode(good.h), null, 'the good ones hide nothing');
  });

  it('a tick told while the monotonic clock is unreadable: its legs count from the first readable look, and it is no live time', () => {
    const { w, h, ticks } = ticking(bps(10_000));
    ticks(600_000, once(10, 10));
    assert.equal(decode(h), 'closed');
    w.failing.add('mono');
    h.ingested(counts({ legs: 10, decoded: 0 }), true, true);
    w.failing.clear();
    assert.equal(decode(h), null, '10 of 20');
    const many = ticking(bps(10_000));
    many.ticks(600_000, once(100, 100));
    many.w.failing.add('mono');
    many.h.ingested(counts({ legs: 10, decoded: 0 }), true, true);
    many.w.failing.clear();
    for (let i = 0; i < 20; i += 1) {
      assert.equal(decode(many.h), 'closed', '100 of 110, counted once');
    }
    const down = ticking(bps(10_000));
    down.ticks(600_000, (ms) => ({ ...once(10, 0)(ms), live: ms > 150_250 }));
    down.w.failing.add('mono');
    for (let i = 0; i < 100; i += 1) {
      down.h.ingested(counts(), true, true);
    }
    down.w.failing.clear();
    assert.equal(decode(down.h), 'closed', '449,750 ms live');
  });

  it('a live tick longer than what is left of the window counts only with its part inside', () => {
    // the window of 1,000,000 begins at 400,000: the first live tick covers 300,000 to 600,000, the second downUntil to the end
    for (const [downUntil, judged] of [[750_000, true], [750_001, false]] as const) {
      const { w, h } = ticking(bps(10_000));
      const tick = (at: number, live: boolean, legs: number): void => {
        w.pass(M0 + at - w.mono);
        h.ingested(counts({ legs, decoded: 0 }), live, true);
      };
      tick(300_000, false, 0);
      tick(600_000, true, 0);
      tick(downUntil, false, 0);
      tick(1_000_000, true, 10);
      assert.equal(decode(h), judged ? null : 'closed', `${200_000 + 1_000_000 - downUntil} ms live`);
    }
  });

  it('30 minutes judged and normal, to the millisecond, then quiet, then gone', () => {
    const { w, h, ticks } = ticking(bps(10_000));
    const good = (ms: number): { readonly legs: number; readonly decoded: number } => (ms === 300_000 ? { legs: 100, decoded: 0 } : ms === 600_250 ? { legs: 10_000, decoded: 10_000 } : { legs: ms % 1_000 === 0 ? 10 : 0, decoded: ms % 1_000 === 0 ? 10 : 0 });
    ticks(600_000, (ms) => (ms === 300_000 ? good(ms) : {}));
    assert.equal(decode(h), null, 'low at 600,000: the last time');
    ticks(600_250, good);
    assert.equal(decode(h), null);
    ticks(600_000 + MIN30 - 1, good);
    assert.equal(decode(h), null);
    ticks(600_000 + MIN30, good);
    assert.equal(decode(h), w.wall + QUIET);
    ticks(600_000 + MIN30 + QUIET - 1, good);
    assert.equal(decode(h), w.wall + 1);
    ticks(600_000 + MIN30 + QUIET, good);
    assert.equal(decode(h), 'closed');
  });

  it('not judged keeps an open one open, by no baseline, by no legs (with too few notes to tell, P145) and by a stream too often down; and opens nothing while quiet', () => {
    const low = (ms: number): { readonly legs?: number; readonly decoded?: number } => once(100, 0)(ms);
    for (const how of ['baseline', 'legs', 'few-notes', 'live'] as const) {
      const { w, h, ticks } = ticking(bps(10_000));
      ticks(600_000, low);
      assert.equal(decode(h), null, how);
      const none = how === 'legs' || how === 'few-notes';
      const notes = (ms: number): number => (how === 'few-notes' && ms % 10_000 === 0 ? 1 : 0); // 60 in the window
      const idle = (ms: number): Tick => ({ legs: none ? 0 : 1, decoded: none ? 0 : 1, notes: notes(ms), live: how !== 'live' || ms % 1_000 < 500 });
      if (how === 'baseline') {
        h.decodeBaseline(null);
      }
      for (let t = 601_000; t <= 600_000 + 2 * HOUR; t += 1_000) {
        ticks(t, idle);
        h.step();
      }
      assert.equal(decode(h), null, `${how}: two hours on`);
      // judged and normal again: 30 minutes from here at the least
      h.decodeBaseline(bps(10_000));
      const back = w.mono - M0;
      const normal = (): { readonly legs: number; readonly decoded: number } => ({ legs: 1, decoded: 1 });
      for (let t = back + 1_000; t < back + MIN30; t += 1_000) {
        ticks(t, normal);
        h.step();
      }
      assert.equal(decode(h), null, how);
      for (let t = w.mono - M0 + 1_000; decode(h) === null; t += 1_000) {
        assert.ok(t < back + 600_000 + MIN30 + 20_000, `${how}: it does end`);
        ticks(t, normal);
      }
      const until = decode(h);
      assert.ok(typeof until === 'number');
      h.decodeBaseline(null);
      assert.equal(decode(h), until, `${how}: quiet, and not judged moves nothing`);
      w.pass(QUIET);
      assert.equal(decode(h), 'closed', how);
      w.pass(MIN30);
      assert.equal(decode(h), 'closed', how);
    }
  });

  describe('marker notes without their legs (P145)', () => {
    /** The notes in one tick, their legs in another, all in the window. */
    const parts = (notes: number, legs: number, decoded = legs) => (ms: number): Tick => (ms === 200_000 ? { notes } : ms === 400_000 ? { legs, decoded } : {});

    it('from 100 notes on, fewer than 5 legs per 100 is low, every leg read or not; in whole numbers, never a rounded share', () => {
      for (const [notes, legs, low] of [
        [100, 4, true],
        [100, 5, false],
        [100, 0, true],
        [99, 4, false],
        [99, 0, false],
        [101, 5, true], // 50,000 < 50,500, though 495 bps rounds to 5 of 100
        [119, 5, true],
        [120, 6, false],
        [10_000, 499, true],
        [10_000, 500, false],
        [10_000, 5_700, false], // the live share
        [10_000, 0, true],
      ] as const) {
        const { h, ticks } = ticking(bps(10_000));
        ticks(600_000, parts(notes, legs));
        assert.equal(decode(h), low ? null : 'closed', `${legs} legs of ${notes} notes`);
        assert.deepEqual(h.breakers(), low ? [bad('decode')] : [], 'crowd flow only');
      }
    });

    it('any baseline will do, also one too low for the old rule; none at all judges nothing, and the call that brings it does', () => {
      for (const base of [0, 1_999, 9_000]) {
        const { h, ticks } = ticking(bps(base));
        ticks(600_000, parts(100, 4));
        assert.equal(decode(h), null, String(base));
      }
      const none = ticking(null);
      none.ticks(700_000, (ms) => (ms % 1_000 === 0 ? { notes: 5 } : {}));
      assert.equal(decode(none.h), 'closed');
      none.h.decodeBaseline(bps(10_000));
      assert.equal(decode(none.h), null);
    });

    it('the old rule goes on beside it: enough legs and too few of them read, and too few notes to tell with a leg unread', () => {
      for (const [notes, legs, decoded, low] of [[100, 100, 80, true], [100, 100, 81, false], [100, 5, 4, true], [99, 4, 3, true], [99, 1, 0, true], [0, 1, 0, true], [100, 5, 5, false]] as const) {
        const { h, ticks } = ticking(bps(10_000));
        ticks(600_000, parts(notes, legs, decoded));
        assert.equal(decode(h), low ? null : 'closed', `${decoded} read of ${legs} legs of ${notes} notes`);
      }
    });

    it('not before the plane has run 600,000 ms, and not with the stream live for under 75% of the last 600,000', () => {
      const { w, h, ticks } = ticking(bps(10_000));
      ticks(599_999, parts(1_000, 0));
      assert.equal(decode(h), 'closed');
      w.pass(1);
      assert.equal(decode(h), null);
      // 609,750 as in the DECODE tests: where a bucket of 10 s ends
      for (const [down, judged] of [[0, true], [600, true], [601, false], [2_000, false]] as const) {
        const b = ticking(bps(10_000));
        b.ticks(609_750, (ms) => ({ ...parts(1_000, 0)(ms), live: ms <= 200_000 || ms > 200_000 + down * TICK }));
        assert.equal(decode(b.h), judged ? null : 'closed', `${down} ticks down`);
      }
    });

    it('only the last 600,000 ms: notes that left the window are gone, and so are legs', () => {
      const { h, ticks } = ticking(bps(10_000));
      ticks(1_000_000, (ms) => (ms === 200_000 ? { notes: 10_000 } : ms > 900_000 ? { notes: 1, legs: 1, decoded: 1 } : {}));
      assert.equal(decode(h), 'closed', 'the silent ones are 800 s old');
      const late = ticking(bps(10_000));
      late.ticks(1_000_000, (ms) => (ms === 200_000 ? { legs: 100_000, decoded: 100_000 } : ms > 900_000 ? { notes: 1 } : {}));
      assert.equal(decode(late.h), null, 'the old legs hide nothing');
      const edge = ticking(bps(10_000));
      edge.ticks(1_199_750, (ms) => (ms === 600_000 ? { notes: 1 } : ms === 610_000 ? { notes: 99 } : {}));
      assert.equal(decode(edge.h), null, '599,750 ms old, all 100 of them');
      edge.ticks(1_209_750);
      assert.equal(decode(edge.h), null, 'not judged now, so still open');
      const gone = ticking(bps(10_000));
      gone.ticks(1_209_750, (ms) => (ms === 600_000 ? { notes: 1 } : ms === 610_000 ? { notes: 99 } : {}));
      assert.equal(decode(gone.h), 'closed', 'the first of them left before any look');
    });

    it('a tick with notes and nothing else counts, also one told as the stream went down (R363; P: a tick without legs and live time is dropped)', () => {
      const { h, ticks } = ticking(bps(10_000));
      ticks(600_000, (ms) => (ms === 300_000 ? { notes: 100, live: false } : {}));
      assert.equal(decode(h), null);
    });

    it('notes told while the monotonic clock is unreadable count from the first readable look, and once', () => {
      for (const [first, untimed, low] of [[50, 50, true], [50, 49, false]] as const) {
        const { w, h, ticks } = ticking(bps(10_000));
        ticks(600_000, parts(first, 0));
        assert.equal(decode(h), 'closed');
        w.failing.add('mono');
        h.ingested(counts({ notes: untimed }), true, true);
        w.failing.clear();
        for (let i = 0; i < 20; i += 1) {
          assert.equal(decode(h), low ? null : 'closed', `${first} and ${untimed}, look ${i + 1}`);
        }
      }
    });

    it('it ends as the old rule does: 30 minutes judged and normal, then quiet, then gone', () => {
      const { w, h, ticks } = ticking(bps(10_000));
      const at = (ms: number): Tick => (ms === 300_000 ? { notes: 100 } : ms === 600_250 ? { legs: 5, decoded: 5 } : ms > 600_250 && ms % 1_000 === 0 ? { notes: 10, legs: 6, decoded: 6 } : {});
      ticks(600_000, at);
      assert.equal(decode(h), null, 'low at 600,000: the last time');
      ticks(600_250, at);
      assert.equal(decode(h), null);
      ticks(600_000 + MIN30 - 1, at);
      assert.equal(decode(h), null);
      ticks(600_000 + MIN30, at);
      assert.equal(decode(h), w.wall + QUIET);
      ticks(600_000 + MIN30 + QUIET, at);
      assert.equal(decode(h), 'closed');
    });
  });
});

describe('together', () => {
  it('two breakers do not hide or end each other', () => {
    const { w, h } = calm();
    h.notes.layoutNewer('pump-curve');
    h.breakers();
    w.pass(1_000_000);
    h.outcomes.outcome(outcome(STALE));
    assert.deepEqual(h.breakers(), [bad('data-stale'), bad('venue-changed:pump-curve')]);
    w.pass(60_000);
    assert.deepEqual(h.breakers(), [bad('data-stale', w.wall + QUIET), bad('venue-changed:pump-curve')]);
    w.pass(QUIET);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve')]);
    w.pass(MIN30 - 1_360_000);
    assert.deepEqual(h.breakers(), [bad('venue-changed:pump-curve', w.wall + QUIET)]);
    assert.equal(w.wall, W0 + 600_000 + MIN30);
  });
});
