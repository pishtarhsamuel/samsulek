// What health tells the owner (PHASE3_DESIGN s.21.7, s.21.3, s.21.4, s.21.12's 3h-3 list; C5, C9, C10, C24, C52, C55,
// C56, C103): the breakers' messages, which go straight to the alert sink, and every other one, which goes through the
// limiter (the fixture's writes down each send with its key; how often one may go is in health-alerts.test.ts). A hand
// clock, no real time, no network, no key. Written before health.ts's messages (D14).
//
// Planted bugs and the tests that catch them:
// - the start's opens sent at once (P), or a clear with no open before it: 'the start ...';
// - a second open for a re-opening while quiet, or no clear: 'one open and one clear a cycle ...';
// - a breaker's message limited: 'a breaker message is never limited ...';
// - chain-p0-blind limited by its code (P); an event counted only when it was sent: the chain-event tests;
// - a recycle while shedding (P), or a second one too soon: 'logs missing';
// - openPositions null read as none open (P): 'with positions open';
// - a condition looked at in breakers(): 'what needs time is looked at in step() only';
// - a sink that throws and leaves no latch, or leaves health as a throw: 'a message that cannot be sent';
// - the newer events' message at the breaker's one (P143), or both told by one window: 'venue-events-newer ...';
// - a note over the limit told each step, from breakers(), past the limiter, or opening something (P147): 'notes-over-limit'.
//
// Readings (numbers go on from health-alerts.test.ts's):
// - R233: a breaker's message goes at the latest at the next look (step or breakers()) after its change; a chain event's,
//   a loop's, a note's and a refusal's before the call that told it returns. `<why>` is the one the change log has.
// - R234: a trip of the start that is quiet at 900,000 ms says nothing then; when it opens again before it was ever
//   closed it is "still open after 900,000 ms", and the owner hears of it (else nobody would, however long it lasts).
// - R235: a cycle that begins and ends between two looks is told whole: an open, then a clear.
// - R236: a failed refresh says `health-bug` from step() too: breakers() is only asked when a buy is judged.
// - R237: of an event whose code nobody knows only the class is told; its own text never leaves. Whether its method is in
//   `codes` is open. An event that is no object at all throws nothing.
// - R238: a condition that needs time runs from the first step() that saw it and starts again after one that did not. How
//   often health sends while it lasts is open (the limiter answers for that): at least once.
// - R239: "rose by 2 in 900,000 ms" and "5 in 600,000 ms" are windows open at their old end, as those of s.21.4.
// - R240: only a plain 0 means no position is open: null, a throw, NaN and a negative number read as "some are open".
// - R364 (s.21.20): 'in the step after a tick with `overLimit` over 0' is one send for however many such ticks came before
//   that step, none for a step without a new one; a step that fails loses none (sent by it or by the next good one).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createChainHealth } from '../../../src/app/chain-health.ts';
import type { Alert } from '../../../src/app/faults.ts';
import { createAlertLimiter, type AlertKey, type AlertLimiter } from '../../../src/app/health-alerts.ts';
import { createHealth, type BreakerKey, type Health } from '../../../src/app/health.ts';
import type { SlotChannel } from '../../../src/app/slots.ts';
import type { ChainEvent, ChainEventCode } from '../../../src/chain/events.ts';
import type { ReadMethod } from '../../../src/chain/limits.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { bps } from '../../../src/core/units.ts';
import type { IngestCounts } from '../../../src/ingest/notes.ts';
import type { ProbeVenue } from '../../../src/safety/probe.ts';
import {
  CLEAR, CLOSED, DENIED, EVENT_CODES, FAILURES, FEED, KEYS, M0, OPEN, OUR_BUG, QUIET, STALE_ONLY, TIMEOUT, calm, counts, event, frozenDeep, goodWorld, keyOf, look, outcome, run, sourcesOf,
  type World,
} from './health-fixtures.ts';

interface Plain {
  readonly code: string;
  readonly severity: string;
  readonly codes: readonly string[];
}
/** An alert as the owner's side sees it: no `codes` and an empty list are the same. */
const plain = (a: Alert): Plain => ({ code: a.code, severity: a.severity, codes: [...(a.codes ?? [])] });
/** Every message sent under a key. */
const under = (w: World, key: AlertKey): readonly Plain[] => w.sent.filter((s) => s.key === key).map((s) => plain(s.alert));
const has = (w: World, key: AlertKey): boolean => under(w, key).length > 0;
/** The keys of everything sent. */
const said = (w: World): readonly AlertKey[] => w.sent.map((s) => s.key);
const direct = (w: World): readonly Plain[] => w.alerts.map(plain);
const START: readonly BreakerKey[] = ['data-stale', 'fomo-signal', 'rpc-errors', 'cluster', 'clock'];

/** The real limiter in front of the fixture's sink: what reaches the owner is then in `w.alerts`. */
const real = (w: World): AlertLimiter => createAlertLimiter({ mono: sourcesOf(w).mono, alerts: sourcesOf(w).alerts, latch: sourcesOf(w).latch });

/** Each breaker tripped once, its evidence over at once (DECODE: at the next good tick). */
const TRIP: Readonly<Record<BreakerKey, (w: World, h: Health) => void>> = {
  'data-stale': (_w, h) => h.ingested(counts(), true, false),
  'fomo-signal': (_w, h) => {
    h.signal(OPEN);
    h.signal(CLOSED);
  },
  decode: (_w, h) => {
    h.decodeBaseline(bps(10_000));
    h.ingested(counts({ legs: 10, decoded: 0 }), true, true);
  },
  // our own refusal of a P0 read is bad by itself, and with 20 answers beside it only for that one look
  'rpc-errors': (_w, h) => {
    for (let i = 0; i < 20; i += 1) {
      h.outcomes.outcome(outcome(null));
    }
    h.outcomes.outcome(outcome(DENIED, 'P0'));
  },
  'provider-blocked': (_w, h) => {
    h.event(event('chain-blocked'));
    h.event(event('chain-unblocked'));
    h.clusterOk();
  },
  cluster: (_w, h) => {
    h.event(event('chain-unblocked'));
    h.clusterOk();
  },
  'venue-changed:pump-curve': (_w, h) => h.notes.layoutNewer('pump-curve'),
  'venue-changed:pumpswap': (_w, h) => h.notes.builderSuspect('pumpswap'),
  clock: (w, h) => {
    w.verdict = 'wall-mono-drift';
    h.step();
    w.verdict = 'trusted';
  },
};
/** The breaker messages of one key, in order: [code without the key, severity]. */
const cycle = (w: World, key: BreakerKey): readonly string[] =>
  direct(w).filter((a) => a.code === `breaker-open:${key}` || a.code === `breaker-clear:${key}`).map((a) => `${a.code.slice('breaker-'.length, -key.length - 1)}/${a.severity}`);

describe('the breakers\' messages (s.21.7)', () => {
  it('one open and one clear a cycle, each at its moment, with the code of the change log; none through the limiter', () => {
    for (const key of KEYS.filter((k) => k !== 'decode')) {
      const { w, h } = calm();
      const t = w.mono;
      TRIP[key](w, h);
      h.step();
      const why = w.log.find((c) => c.to === 'open' && IS_KEY(c.breaker, c.venue) === key)?.why ?? 'no line in the log';
      const opened = direct(w).filter((a) => a.code === `breaker-open:${key}`);
      assert.deepEqual(opened, [{ code: `breaker-open:${key}`, severity: 'warn', codes: [why] }], key);
      w.mono = t + CLEAR[key] + QUIET - 1;
      h.step();
      assert.deepEqual(cycle(w, key), ['open/warn'], `${key}: its last quiet ms`);
      w.mono = t + CLEAR[key] + QUIET;
      h.step();
      assert.deepEqual(cycle(w, key), ['open/warn', 'clear/info'], key);
      assert.deepEqual(direct(w).filter((a) => a.code === `breaker-clear:${key}`), [{ code: `breaker-clear:${key}`, severity: 'info', codes: [] }]);
      run(w, h, 60_000);
      assert.deepEqual(cycle(w, key), ['open/warn', 'clear/info'], `${key}: said once`);
      assert.ok(w.sent.every((s) => !s.alert.code.startsWith('breaker-')), key);
    }
  });

  it('DECODE too', () => {
    const { w, h } = calm();
    TRIP.decode(w, h);
    h.step();
    assert.deepEqual(cycle(w, 'decode'), ['open/warn']);
    for (let i = 0; i < 2_400 && w.log.at(-1)?.to !== 'closed'; i += 1) {
      w.pass(1_000);
      h.ingested(counts({ legs: 100, decoded: 100 }), true, true);
      h.step();
    }
    assert.deepEqual(cycle(w, 'decode'), ['open/warn', 'clear/info']);
    assert.equal(look(h, 'decode'), 'closed');
  });

  it('only breaker messages, and each only for its own breaker', () => {
    for (const key of KEYS.filter((k) => k !== 'decode' && k !== 'provider-blocked')) {
      const { w, h } = calm();
      TRIP[key](w, h);
      h.step();
      run(w, h, CLEAR[key] + QUIET, 10_000);
      assert.deepEqual(direct(w).map((a) => a.code), [`breaker-open:${key}`, `breaker-clear:${key}`], key);
    }
  });

  it('evidence that only a look sees, and a look that is breakers() alone: told all the same (R233)', () => {
    const { w, h } = calm();
    w.state = 'backoff';
    h.breakers();
    assert.deepEqual(cycle(w, 'data-stale'), ['open/warn']);
    w.state = 'live';
    w.pass(60_000 + QUIET);
    h.breakers();
    assert.deepEqual(cycle(w, 'data-stale'), ['open/warn', 'clear/info']);
  });

  it('opening again while quiet is the same trip: no second open, one clear, after the last quiet (P); lasting evidence is one message', () => {
    for (const key of KEYS.filter((k) => k !== 'decode')) {
      const { w, h } = calm();
      TRIP[key](w, h);
      h.step();
      for (let i = 0; i < 3; i += 1) {
        w.pass(CLEAR[key] + 100_000);
        h.step();
        assert.notEqual(look(h, key), null, `${key}: quiet`);
        TRIP[key](w, h);
        h.step();
      }
      assert.deepEqual(cycle(w, key), ['open/warn'], key);
      w.pass(CLEAR[key] + QUIET);
      h.step();
      assert.deepEqual(cycle(w, key), ['open/warn', 'clear/info'], key);
    }
    const { w, h } = calm();
    w.verdict = 'stale-reading';
    run(w, h, 1_800_000, 1_000);
    assert.deepEqual(cycle(w, 'clock'), ['open/warn']);
  });

  it('closed and open again: a new trip, told again; a breaker message is never limited, though a cycle is under 600,000 ms', () => {
    const { w, h } = calm({}, real);
    for (let i = 0; i < 3; i += 1) {
      TRIP['provider-blocked'](w, h);
      h.step();
      w.pass(QUIET);
      h.step();
    }
    assert.deepEqual(cycle(w, 'provider-blocked'), ['open/warn', 'clear/info', 'open/warn', 'clear/info', 'open/warn', 'clear/info']);
    assert.equal(direct(w).filter((a) => a.code === 'chain-blocked').length, 2, 'the chain event itself is limited: at 0 and 600,000 ms, held back at 300,000');
  });

  it('a cycle that began and ended between two looks is told whole: an open, then a clear (R235)', () => {
    for (const key of ['data-stale', 'provider-blocked', 'venue-changed:pumpswap'] as const) {
      const { w, h } = calm();
      TRIP[key](w, h);
      w.pass(CLEAR[key] + QUIET + 5_000);
      h.step();
      assert.deepEqual(cycle(w, key), ['open/warn', 'clear/info'], key);
    }
  });

  it('a trip that ended unseen before the next one began: its clear is told too, and it is two trips (R235)', () => {
    for (const key of ['data-stale', 'provider-blocked', 'venue-changed:pumpswap'] as const) {
      const { w, h } = calm();
      const before = h.counts().breakers[key].trips;
      TRIP[key](w, h);
      h.step();
      w.pass(CLEAR[key] + QUIET);
      TRIP[key](w, h);
      h.step();
      assert.deepEqual(cycle(w, key), ['open/warn', 'clear/info', 'open/warn'], key);
      assert.deepEqual(w.log.filter((c) => IS_KEY(c.breaker, c.venue) === key && c.to !== 'quiet').map((c) => c.to), ['open', 'closed', 'open'], key);
      assert.equal(h.counts().breakers[key].trips, before + 2, key);
    }
  });
});

/** The key of a line of the change log. */
function IS_KEY(breaker: string, venue: ProbeVenue | null): string {
  const name = breaker.toLowerCase().replaceAll('_', '-');
  return venue === null ? name : `${name}:${venue}`;
}

describe('the start (s.21.7: "only if still open after 900,000 ms")', () => {
  /** A health at its first moment, every source bad. */
  const dead = (): { readonly w: World; readonly h: Health } => {
    const w = goodWorld();
    Object.assign(w, { state: 'idle', lastSlotAt: null, slot: null, tick: null, health: null, verdict: 'no-reading' });
    return { w, h: createHealth(sourcesOf(w)) };
  };

  it('all five open: nothing at 899,999 ms, all five at 900,000 (P: at once), each once; each clear only after them', () => {
    const { w, h } = dead();
    h.step();
    h.outcomes.outcome(outcome(TIMEOUT));
    run(w, h, 600_000, 10_000);
    h.outcomes.outcome(outcome(TIMEOUT)); // RPC_ERRORS: open since the start
    run(w, h, 299_999, 10_000);
    assert.deepEqual(direct(w), []);
    run(w, h, 1);
    assert.equal(w.mono, M0 + 900_000);
    assert.deepEqual(direct(w).map((a) => a.code).sort(), START.map((k) => `breaker-open:${k}`).sort());
    for (const a of direct(w)) {
      assert.equal(a.severity, 'warn');
      assert.ok(a.codes.length === 1 && /^[a-z0-9:-]{1,64}$/.test(a.codes[0] ?? ''), a.code);
    }
    for (let i = 0; i < 9; i += 1) {
      h.outcomes.outcome(outcome(TIMEOUT));
      run(w, h, 200_000, 10_000);
    }
    assert.equal(direct(w).length, 5, 'once');
    Object.assign(w, { state: 'live', lastSlotAt: 'now', slot: FEED, tick: 'now', health: 'now', verdict: 'trusted' });
    h.clusterOk();
    h.signal(CLOSED);
    run(w, h, 900_000, 10_000);
    assert.deepEqual(h.breakers(), []);
    assert.deepEqual(direct(w).slice(5).map(({ code, severity }) => `${code}/${severity}`).sort(), START.map((k) => `breaker-clear:${k}/info`).sort());
  });

  it('a start that goes well says nothing at all, for an hour: no open, no clear, nothing through the limiter', () => {
    const w = goodWorld();
    w.positions = 1;
    const h = createHealth(sourcesOf(w));
    for (let i = 0; i < 3_600; i += 1) {
      if (i === 3) {
        h.clusterOk();
        h.signal(CLOSED);
      }
      h.reported('stream');
      h.reported('http');
      h.ingested(counts({ legs: 1, decoded: 1 }), true, true);
      h.outcomes.outcome(outcome(null));
      h.step();
      w.pass(1_000);
    }
    assert.deepEqual(h.breakers(), []);
    assert.deepEqual([direct(w), w.sent, w.latched, w.recycled], [[], [], [], []]);
  });

  it('only the one still open is told, and its clear; the four that closed before never say anything', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    h.signal(CLOSED);
    run(w, h, 1_000_000, 10_000);
    assert.deepEqual(direct(w).map((a) => a.code), ['breaker-open:cluster']);
    h.clusterOk();
    run(w, h, QUIET + 10_000, 10_000);
    assert.deepEqual(direct(w).map((a) => a.code), ['breaker-open:cluster', 'breaker-clear:cluster']);
  });

  it('one of the five that closed and trips again is an ordinary trip: told at once, before 900,000 ms too', () => {
    const { w, h } = calm(); // 600,000 ms in
    h.threw('tick');
    h.step();
    assert.deepEqual(cycle(w, 'data-stale'), ['open/warn']);
    run(w, h, 60_000 + QUIET, 10_000);
    assert.deepEqual(cycle(w, 'data-stale'), ['open/warn', 'clear/info']);
  });

  it('one that begins closed and trips in the first minute is told at once', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    w.pass(5_000);
    h.notes.layoutNewer('pumpswap');
    h.step();
    assert.deepEqual(direct(w).map((a) => a.code), ['breaker-open:venue-changed:pumpswap']);
  });

  it('quiet at 900,000 ms: nothing, and no clear when it closes; open again before that: told then, and cleared (R234)', () => {
    for (const again of [false, true]) {
      const w = goodWorld();
      w.verdict = 'no-reading';
      const h = createHealth(sourcesOf(w));
      h.clusterOk();
      h.signal(CLOSED);
      run(w, h, 800_000, 10_000);
      w.verdict = 'trusted';
      run(w, h, 150_000, 10_000);
      assert.deepEqual(direct(w), [], 'quiet since 800,000');
      if (again) {
        w.verdict = 'stale-reading';
        run(w, h, 10_000, 10_000);
        assert.deepEqual(cycle(w, 'clock'), ['open/warn']);
        w.verdict = 'trusted';
      }
      run(w, h, QUIET + 20_000, 10_000);
      assert.deepEqual(h.breakers(), []);
      assert.deepEqual(cycle(w, 'clock'), again ? ['open/warn', 'clear/info'] : []);
      assert.equal(direct(w).length, again ? 2 : 0);
    }
  });
});

describe('chain events (C5, C9, C10)', () => {
  const SEVERITY: Readonly<Record<ChainEventCode, 'count' | 'info' | 'warn' | 'bug' | 'fatal'>> = {
    'chain-429': 'info', 'chain-blocked': 'warn', 'chain-unblocked': 'info', 'chain-shed-up': 'count', 'chain-shed-down': 'count', 'chain-budget-80': 'warn', 'chain-p0-denied': 'warn',
    'chain-limit-learned': 'warn', 'chain-p0-blind': 'fatal', 'chain-wrong-cluster': 'fatal', 'chain-api-version': 'info', 'chain-shape': 'warn', 'chain-our-bug': 'bug', 'chain-stale': 'info',
    'chain-rent-formula': 'warn', 'chain-ticket-bug': 'bug', 'chain-ws-up': 'count', 'chain-ws-down': 'count', 'chain-ws-stall': 'info', 'chain-ws-flapping': 'warn', 'chain-ws-oversize': 'info',
    'chain-ws-unknown-sub': 'info', 'chain-ws-recycle': 'info', 'chain-ws-sub-refused': 'warn', 'chain-ws-logs-shed': 'info', 'chain-ws-logs-back': 'count', 'chain-ws-share-recycle': 'warn',
    'chain-time-none': 'count',
  };

  it('each code by its class, before event() returns: a method in `codes`, nothing else of the event; six say nothing', () => {
    for (const code of EVENT_CODES) {
      for (const method of [undefined, 'getSlot'] as const) {
        const { w, h } = calm();
        h.event({ ...event(code, method), priority: 'P0', apiVersion: '4.1.2' });
        const key: AlertKey = code === 'chain-p0-blind' && method !== undefined ? 'chain-p0-blind:getSlot' : code;
        const expected = SEVERITY[code] === 'count' ? [] : [{ key, alert: { code, severity: SEVERITY[code], codes: method === undefined ? [] : [method] } }];
        assert.deepEqual(w.sent.map((s) => ({ key: s.key, alert: plain(s.alert) })), expected, `${code} ${method ?? ''}`);
        assert.ok(w.alerts.every((a) => a.code.startsWith('breaker-')), code);
        assert.deepEqual(w.latched, [], `${code}: the client's own bug sets the latch by its outcome, not by its event`);
      }
    }
  });

  it("two methods' chain-p0-blind both reach the owner at once (P: limited by the code), a repeat of one does not", () => {
    const { w, h } = calm({}, real);
    h.event(event('chain-p0-blind', 'getMultipleAccounts'));
    h.event(event('chain-p0-blind', 'getProgramAccounts'));
    h.event(event('chain-p0-blind', 'getMultipleAccounts'));
    assert.deepEqual(direct(w), [
      { code: 'chain-p0-blind', severity: 'fatal', codes: ['getMultipleAccounts'] },
      { code: 'chain-p0-blind', severity: 'fatal', codes: ['getProgramAccounts'] },
    ]);
  });

  it('every event is counted, sent, limited, silent or refused by a limiter that throws', () => {
    const { w, h } = calm({}, real);
    for (let i = 0; i < 5; i += 1) {
      for (const code of EVENT_CODES) {
        h.event(event(code));
      }
    }
    assert.deepEqual({ ...h.counts().events }, Object.fromEntries(EVENT_CODES.map((c) => [c, 5])));
    assert.equal(direct(w).filter((a) => a.code === 'chain-429').length, 1);
    const b = calm();
    b.w.failing.add('limiter');
    b.h.event(event('chain-429'));
    b.h.event(event('chain-429'));
    assert.equal(b.h.counts().events['chain-429'], 2);
  });

  it("a code that is not in the table (a cast): 'chain-event-unknown', a bug, in no count, its own text nowhere (R237)", () => {
    for (const code of ['chain-nope', 'toString', 'constructor', '__proto__', 'hasOwnProperty', '', 'Chain-429', undefined, 7]) {
      const { w, h } = calm();
      const before = h.counts();
      assert.doesNotThrow(() => h.event({ code, provider: 'public-mainnet' } as unknown as ChainEvent));
      assert.deepEqual(w.sent.map((s) => ({ key: s.key, alert: plain(s.alert) })), [{ key: 'chain-event-unknown', alert: { code: 'chain-event-unknown', severity: 'bug', codes: [] } }], String(code));
      assert.deepEqual(h.counts().events, before.events);
      assert.deepEqual(Object.keys(h.counts().events).sort(), [...EVENT_CODES].sort());
      assert.deepEqual(h.breakers(), []);
    }
    const { h } = calm();
    for (const e of [null, undefined, 'chain-429', 3]) {
      assert.doesNotThrow(() => h.event(e as unknown as ChainEvent));
    }
  });
});

describe('our own faults', () => {
  it("a loop's throw: `health-loop-bug:<name>`, a bug, before threw() returns, each loop by its own key; no latch (s.21.3)", () => {
    const { w, h } = calm();
    for (const l of ['tick', 'health', 'p0', 'p3'] as const) {
      h.threw(l);
      assert.deepEqual(under(w, `health-loop-bug:${l}`), [{ code: `health-loop-bug:${l}`, severity: 'bug', codes: [] }]);
    }
    assert.equal(w.sent.length, 4);
    h.step();
    assert.deepEqual(w.latched, []);
    assert.deepEqual(cycle(w, 'data-stale'), ['open/warn']);
  });

  it('a refresh that failed: `health-bug`, a bug, through the limiter, from breakers() and from step() (R236)', () => {
    for (const source of ['stats', 'currentSlot', 'clusterDue', 'selfTest', 'beats', 'mono'] as const) {
      for (const by of ['breakers', 'step'] as const) {
        const { w, h } = calm();
        w.failing.add(source);
        h[by]();
        const bugs = under(w, 'health-bug');
        assert.ok(bugs.length >= 1, `${source}, ${by}`);
        assert.ok(bugs.every((a) => a.code === 'health-bug' && a.severity === 'bug' && a.codes.length === 0));
        assert.ok(w.sent.every((s) => s.key === 'health-bug'), `${source}, ${by}: nothing else`);
        w.failing.clear();
        const before = w.sent.length;
        h.step();
        h.breakers();
        assert.equal(w.sent.length, before, `${source}, ${by}: only while it fails`);
        assert.deepEqual(cycle(w, 'data-stale'), ['open/warn'], 'and DATA_STALE is told as any trip (R211)');
      }
    }
  });

  it('a guard or a wall clock that throws is CLOCK, no bug of health; through the real limiter an hour of failing is one message each 10 minutes', () => {
    for (const source of ['verdict', 'clock'] as const) {
      const { w, h } = calm();
      w.failing.add(source);
      h.breakers();
      h.step();
      assert.deepEqual(said(w), [], source);
      assert.deepEqual(cycle(w, 'clock'), ['open/warn']);
    }
    const { w, h } = calm({}, real);
    w.failing.add('beats');
    run(w, h, 3_600_000, 1_000);
    assert.equal(direct(w).filter((a) => a.code === 'health-bug').length, 6);
  });
});

describe('what the reads said', () => {
  const LINES: ChainFailure = { kind: 'bad-response', code: 'lines' };
  const told = (h: Health, n: number, failure: ChainFailure | null, method: ReadMethod = 'simulateTransaction'): void => {
    for (let i = 0; i < n; i += 1) {
      h.outcomes.outcome(outcome(failure, 'P1', method));
    }
  };

  it('`token-refusals:<method>`: 4 no, 5 yes, 5 of 10 yes, 5 of 11 no; by method; an info, and no breaker (C55)', () => {
    for (const [refused, answered, yes] of [[4, 0, false], [5, 0, true], [5, 5, true], [5, 6, false]] as const) {
      const { w, h } = calm();
      told(h, answered, null);
      told(h, refused, LINES);
      h.step();
      assert.equal(has(w, 'token-refusals:simulateTransaction'), yes, `${refused} of ${refused + answered}`);
      assert.deepEqual(w.sent.map((s) => plain(s.alert)).slice(0, 1), yes ? [{ code: 'token-refusals:simulateTransaction', severity: 'info', codes: [] }] : []);
      assert.deepEqual(h.breakers(), []);
      assert.deepEqual(w.alerts, []);
    }
    const { w, h } = calm();
    told(h, 3, LINES);
    told(h, 3, LINES, 'getTransaction');
    h.step();
    assert.deepEqual(said(w), [], '3 and 3 are not 6 of one');
    told(h, 2, LINES, 'getTransaction');
    h.step();
    assert.deepEqual([...new Set(w.sent.map((s) => s.key))], ['token-refusals:getTransaction']);
  });

  it('no P3 or P4 outcome sends anything (C49), nor does an answer or a refusal of our own governor at P1 and P2', () => {
    const { w, h } = calm();
    for (const p of ['P3', 'P4'] as const) {
      for (const f of [...FAILURES, null].filter((x) => x === null || x.kind !== 'our-bug')) {
        for (const m of ['getSignaturesForAddress', 'simulateTransaction', 'getMultipleAccounts'] as const) {
          for (let i = 0; i < 6; i += 1) {
            h.outcomes.outcome(outcome(f, p, m));
          }
        }
      }
    }
    for (const p of ['P1', 'P2'] as const) {
      h.outcomes.outcome(outcome(DENIED, p));
    }
    h.step();
    h.breakers();
    assert.deepEqual([w.sent, w.alerts, w.latched], [[], [], []]);
  });

  it('chain(): what the count of the reads holds, by the numbers of createChainHealth; frozen, never changed afterwards, no clock needed', () => {
    const { w, h } = calm();
    const other = createChainHealth({ mono: { nowMs: () => M0 } });
    assert.deepEqual(h.chain(), other.counts(), 'zeroes');
    const first = h.chain();
    for (const p of ['P0', 'P1', 'P2', 'P3', 'P4'] as const) {
      for (const f of [...FAILURES, null]) {
        for (const m of ['getMultipleAccounts', 'simulateTransaction'] as const) {
          const o = outcome(f, p, m, 'safety', 11);
          h.outcomes.outcome(o);
          other.outcome(o);
        }
      }
    }
    h.step(); // a look that takes the evidence takes no count
    assert.deepEqual(h.chain(), other.counts());
    assert.equal(h.chain().httpBytes, 5 * (FAILURES.length + 1) * 2 * 11);
    frozenDeep(h.chain());
    assert.equal(first.httpBytes, 0);
    w.failing.add('mono');
    assert.deepEqual(h.chain(), other.counts());
  });
});

describe('logs missing (C24)', () => {
  /** Calm, then the logs subscription gone, first seen by a step at `t`. */
  const gone = (change: Partial<World> = {}): { readonly w: World; readonly h: Health; readonly t: number; at(ms: number): void } => {
    const { w, h } = calm();
    Object.assign(w, { logs: 0, ...change });
    h.step();
    const t = w.mono;
    return {
      w,
      h,
      t,
      at: (ms) => {
        w.pass(t + ms - w.mono);
        h.step();
      },
    };
  };

  it('the message at 30,000 ms, not at 29,999; a warn, and no breaker of health\'s own', () => {
    const { w, h, at } = gone();
    at(29_999);
    assert.deepEqual(said(w), []);
    at(30_000);
    assert.deepEqual(under(w, 'logs-missing')[0], { code: 'logs-missing', severity: 'warn', codes: [] });
    assert.ok(w.sent.every((s) => s.key === 'logs-missing'));
    assert.deepEqual(h.breakers(), []);
  });

  it('back for one step, or the stream not live for one: the time starts again (R238)', () => {
    for (const gap of [{ logs: 1 }, { state: 'backoff' }] as const) {
      const { w, at } = gone();
      at(29_000);
      Object.assign(w, gap);
      at(29_500);
      Object.assign(w, { logs: 0, state: 'live' });
      at(30_000);
      at(59_999);
      assert.deepEqual([said(w), w.recycled], [[], []], JSON.stringify(gap));
      at(60_000);
      assert.ok(has(w, 'logs-missing'), JSON.stringify(gap));
    }
    const { w, at } = gone({ state: 'connecting' });
    for (let s = 1; s <= 600; s += 1) {
      at(s * 1_000);
    }
    assert.deepEqual([said(w), w.recycled], [[], []], 'a stream that is not live is DATA_STALE\'s');
  });

  it('recycle() at 60,000 ms, not at 59,999; the second 300,000 ms after the first, not a ms sooner; then so on', () => {
    const { w, t, at } = gone();
    at(59_999);
    assert.deepEqual(w.recycled, []);
    at(60_000);
    assert.deepEqual(w.recycled, [t + 60_000]);
    for (let s = 61; s < 360; s += 1) {
      at(s * 1_000);
    }
    at(359_999);
    assert.deepEqual(w.recycled, [t + 60_000]);
    at(360_000);
    assert.deepEqual(w.recycled, [t + 60_000, t + 360_000]);
    at(659_999);
    at(660_000);
    assert.deepEqual(w.recycled, [t + 60_000, t + 360_000, t + 660_000]);
  });

  it('never while shedding (P), though the message goes; at the first step after it', () => {
    const { w, t, at } = gone({ shedding: true });
    for (let s = 1; s <= 600; s += 1) {
      at(s * 1_000);
    }
    assert.deepEqual(w.recycled, [], 'a new socket would not help: the stream is over its share');
    assert.ok(has(w, 'logs-missing'));
    w.shedding = false;
    at(601_000);
    assert.deepEqual(w.recycled, [t + 601_000]);
  });

  it('the 300,000 ms hold across a reconnect: missing again for 60,000 ms is not enough', () => {
    const { w, t, at } = gone();
    at(60_000);
    w.state = 'backoff';
    at(62_000);
    w.state = 'live';
    at(64_000);
    at(124_000);
    at(359_999);
    assert.equal(w.recycled.length, 1);
    at(360_000);
    assert.deepEqual(w.recycled, [t + 60_000, t + 360_000]);
    w.logs = null;
    at(700_000);
    at(1_400_000);
    assert.equal(w.recycled.length, 2, 'and none once the logs are back');
  });

  it('a recycle() that throws leaves no step and no answer as a throw', () => {
    const { w, h, at } = gone();
    w.failing.add('recycle');
    assert.doesNotThrow(() => at(60_000));
    assert.doesNotThrow(() => h.breakers());
    assert.equal(w.recycled.length, 1);
  });
});

describe('share recycles (C56) and newer events', () => {
  it('`stream-share-recycles` when they rose by 2 within 900,000 ms: 899,999 yes, 900,000 no, 1 never; both at once yes (R239)', () => {
    for (const [apart, yes] of [[0, true], [1_000, true], [899_999, true], [900_000, false], [1_000_000, false]] as const) {
      const { w, h } = calm({ shareRecycles: 3 });
      h.step();
      w.pass(1_000);
      w.shareRecycles = 4;
      if (apart > 0) {
        h.step();
        assert.deepEqual(said(w), [], 'one is not two');
        w.pass(apart);
      }
      w.shareRecycles = 5;
      h.step();
      assert.equal(has(w, 'stream-share-recycles'), yes, `${apart} ms apart`);
      if (yes) {
        assert.deepEqual(under(w, 'stream-share-recycles')[0], { code: 'stream-share-recycles', severity: 'warn', codes: [] });
      }
      assert.ok(w.sent.every((s) => s.key === 'stream-share-recycles'));
      assert.deepEqual(h.breakers(), []);
    }
  });

  it('one every 900,000 ms for a day, and a count that falls: nothing', () => {
    const { w, h } = calm();
    for (let i = 0; i < 96; i += 1) {
      w.shareRecycles += 1;
      run(w, h, 900_000, 100_000);
    }
    assert.deepEqual(said(w), []);
    w.shareRecycles = 0;
    h.step();
    assert.deepEqual(said(w), []);
    w.shareRecycles = 2;
    h.step();
    assert.deepEqual(said(w), ['stream-share-recycles'], 'the fall takes nothing off the next two');
  });

  const newer = (pump: number, pumpswap: number): IngestCounts => {
    const c = counts();
    return { ...c, venue: { ...c.venue, newer: { pump, pumpswap } } };
  };

  it('one unknown event is the breaker\'s message and no info; four newer ones beside it are still four (P143, P: one window for both)', () => {
    const { w, h } = calm();
    const c = counts({ pump: 1 });
    h.ingested({ ...c, venue: { ...c.venue, newer: { pump: 4, pumpswap: 4 } } }, true, true);
    run(w, h, 10_000);
    assert.deepEqual(said(w), []);
    assert.deepEqual(direct(w).map((a) => [a.code, a.severity]), [['breaker-open:venue-changed:pump-curve', 'warn']]);
  });

  it('`venue-events-newer:<venue>` at 5 in 600,000 ms (ALERT_RULES.newerEvents since P143): 4 no, 5 yes; the fifth at 599,999 yes, at 600,000 no; its own venue; an info and no breaker', () => {
    for (const [venue, tell] of [['pump-curve', (n: number) => newer(n, 0)], ['pumpswap', (n: number) => newer(0, n)]] as const) {
      const { w, h } = calm();
      h.ingested(tell(4), true, true);
      h.step();
      assert.deepEqual(said(w), [], venue);
      h.ingested(tell(1), true, true);
      h.step();
      assert.deepEqual(under(w, `venue-events-newer:${venue}`)[0], { code: `venue-events-newer:${venue}`, severity: 'info', codes: [] });
      assert.ok(w.sent.every((s) => s.key === `venue-events-newer:${venue}`), `${venue}: only its own`);
      run(w, h, 60_000);
      assert.deepEqual(h.breakers(), []);
      for (const [apart, yes] of [[599_999, true], [600_000, false]] as const) {
        const b = calm();
        b.h.ingested(tell(4), true, true);
        b.h.step();
        b.w.pass(apart);
        b.h.ingested(tell(1), true, true);
        b.h.step();
        assert.equal(has(b.w, `venue-events-newer:${venue}`), yes, `${venue}: ${apart}`);
      }
    }
  });
});

describe('`notes-over-limit` (P147)', () => {
  const KEY = 'notes-over-limit';

  it('a warn in the step after a tick with one, not from breakers(), and not again without a new one; no breaker', () => {
    const { w, h } = calm();
    h.ingested(counts({ notes: 100 }), true, true);
    run(w, h, 5_000);
    assert.deepEqual(said(w), [], 'many notes are not too many trades');
    h.ingested(counts({ notes: 1, over: 1 }), true, true);
    assert.deepEqual(h.breakers(), []);
    assert.deepEqual(said(w), [], 'not from breakers()');
    h.step();
    assert.deepEqual(under(w, KEY), [{ code: KEY, severity: 'warn', codes: [] }]);
    run(w, h, 60_000);
    assert.deepEqual(said(w), [KEY], 'told once');
    for (const over of [3, 1, 70]) {
      h.ingested(counts({ notes: 100, over }), true, true);
      w.pass(250);
    }
    h.ingested(counts({ notes: 100 }), true, true); // a good tick after them hides nothing
    h.step();
    assert.deepEqual(said(w), [KEY, KEY], 'three ticks, one step');
    assert.deepEqual([h.breakers(), direct(w), w.log, w.voided], [[], [], [], []], 'and it opens nothing');
  });

  it('by the limiter: over in every tick for 20 minutes reaches the owner at 0, 600,000 and 1,200,000 ms', () => {
    const { w, h } = calm({}, real);
    const at: number[] = [];
    const from = w.mono;
    for (let i = 0; i <= 1_200; i += 1) {
      h.ingested(counts({ notes: 1, over: 1 }), true, true);
      const before = w.alerts.length;
      h.step();
      if (w.alerts.length > before) {
        at.push(w.mono - from);
      }
      w.pass(1_000);
    }
    assert.deepEqual(at, [0, 600_000, 1_200_000]);
    assert.ok(w.alerts.every((a) => a.code === KEY && a.severity === 'warn'));
  });

  it('a step that fails loses none, nor a tick told under a clock that cannot be read (R364)', () => {
    for (const source of ['mono', 'stats', 'beats', 'selfTest'] as const) {
      const { w, h } = calm();
      w.failing.add(source);
      h.ingested(counts({ notes: 1, over: 1 }), true, true);
      h.step();
      w.failing.clear();
      h.step();
      assert.equal(under(w, KEY).length, 1, source);
    }
  });
});

describe('with positions open (C52)', () => {
  /** Calm with this many positions; both channels have just reported. */
  const holding = (positions: number | null): { readonly w: World; readonly h: Health } => {
    const c = calm();
    c.w.positions = positions;
    return c;
  };

  it('`slot-unknown-positions` strictly over 30,000 ms: 30,000 no, 30,001 yes; a warn; a slot in between starts again', () => {
    const { w, h } = holding(1);
    w.slot = null;
    h.step();
    w.pass(30_000);
    h.step();
    assert.equal(has(w, 'slot-unknown-positions'), false);
    w.pass(1);
    h.step();
    assert.deepEqual(under(w, 'slot-unknown-positions')[0], { code: 'slot-unknown-positions', severity: 'warn', codes: [] });
    const b = holding(1);
    b.w.slot = null;
    b.h.step();
    run(b.w, b.h, 29_000);
    b.w.slot = FEED;
    run(b.w, b.h, 1_000);
    b.w.slot = null;
    run(b.w, b.h, 31_000);
    assert.equal(has(b.w, 'slot-unknown-positions'), false, '30,000 since the first look without one');
    run(b.w, b.h, 1_000);
    assert.equal(has(b.w, 'slot-unknown-positions'), true);
  });

  it('no position, no message, however long; one that opens later finds the time already run; null, a throw or no real count reads as open (P, R240)', () => {
    const { w, h } = holding(0);
    w.slot = null;
    h.step();
    h.reported('stream');
    run(w, h, 120_000);
    assert.deepEqual(said(w), []);
    w.positions = 1;
    h.step();
    assert.equal(has(w, 'slot-unknown-positions'), true, 'the slot has been unknown for 120 s');
    for (const positions of [null, 'throws', Number.NaN, -1, 2] as const) {
      const b = holding(positions === 'throws' ? 0 : positions);
      if (positions === 'throws') {
        b.w.failing.add('openPositions');
      }
      b.w.slot = null;
      b.h.step();
      b.w.pass(30_001);
      b.h.step();
      assert.equal(has(b.w, 'slot-unknown-positions'), true, String(positions));
      assert.equal(has(b.w, 'health-bug'), false, `${String(positions)}: the refresh went well`);
    }
  });

  it('`slot-one-channel`: exactly one channel under 30,000 ms old; named in `codes`; none or two say nothing', () => {
    const all: readonly SlotChannel[] = ['stream', 'http', 'http-2'];
    for (const one of all) {
      const { w, h } = holding(1);
      h.reported(one);
      h.step();
      assert.deepEqual(under(w, 'slot-one-channel')[0], { code: 'slot-one-channel', severity: 'warn', codes: [one] });
      for (const second of all.filter((c) => c !== one)) {
        const b = holding(1);
        b.h.reported(one);
        b.h.reported(second);
        b.h.step();
        assert.deepEqual(said(b.w), [], `${one} and ${second}`);
        // the older one's last ms, and the first without it
        b.w.pass(10_000);
        b.h.reported(second);
        b.w.pass(19_999);
        b.h.step();
        assert.deepEqual(said(b.w), [], '29,999 ms old');
        b.w.pass(1);
        b.h.step();
        assert.deepEqual(under(b.w, 'slot-one-channel')[0]?.codes, [second], '30,000 ms old');
      }
    }
    const none = holding(1);
    none.h.step();
    assert.deepEqual(said(none.w), [], 'no channel at all is the slot unknown, not one channel');
    const old = holding(1);
    old.h.reported('stream');
    old.w.pass(30_000);
    old.h.step();
    assert.deepEqual(said(old.w), [], 'one that has stopped too');
    for (const positions of [null, 0] as const) {
      const p = holding(positions);
      p.h.reported('stream');
      p.h.step();
      assert.equal(has(p.w, 'slot-one-channel'), positions === null, String(positions));
    }
  });

  it('`slot-one-channel` is not judged in the first 30,000 ms: 29,999 no, 30,000 yes', () => {
    const w = goodWorld();
    w.positions = 1;
    const h = createHealth(sourcesOf(w));
    for (let ms = 0; ms < 30_000; ms += 1_000) {
      h.reported('stream');
      h.step();
      w.pass(1_000);
    }
    w.pass(-1);
    h.reported('stream');
    h.step();
    assert.equal(w.mono, M0 + 29_999);
    assert.deepEqual(said(w), []);
    w.pass(1);
    h.step();
    assert.deepEqual(under(w, 'slot-one-channel')[0]?.codes, ['stream']);
  });

  it('a report while the clock is unreadable throws nothing', () => {
    const { w, h } = holding(1);
    w.failing.add('mono');
    assert.doesNotThrow(() => h.reported('stream'));
  });
});

describe('told by a call: sell-disabled, and the entry refusals', () => {
  it('sellDisabled: a warn with the venue, before it returns (C103)', () => {
    const { w, h } = calm();
    h.notes.sellDisabled('pumpswap');
    assert.deepEqual(w.sent.map((s) => ({ key: s.key, alert: plain(s.alert) })), [{ key: 'sell-disabled', alert: { code: 'sell-disabled', severity: 'warn', codes: ['pumpswap'] } }]);
    h.step();
    assert.deepEqual(h.breakers(), []);
  });

  it("entryRefusal('token-expired') says `entry-expired-slot-known` only with a slot; 'money-check-stale' always; no breaker (C52)", () => {
    const { w, h } = calm();
    h.entryRefusal('token-expired');
    h.entryRefusal('money-check-stale');
    assert.deepEqual(w.sent.map((s) => ({ key: s.key, alert: plain(s.alert) })), [
      { key: 'entry-expired-slot-known', alert: { code: 'entry-expired-slot-known', severity: 'warn', codes: [] } },
      { key: 'money-check-stale', alert: { code: 'money-check-stale', severity: 'warn', codes: [] } },
    ]);
    assert.deepEqual(h.breakers(), []);
    const b = calm();
    b.w.slot = null;
    b.h.entryRefusal('token-expired');
    assert.deepEqual(said(b.w), [], 'an expired token is what an unknown slot gives');
    b.h.entryRefusal('money-check-stale');
    assert.equal(b.w.sent.length, 1);
    b.w.failing.add('currentSlot');
    assert.doesNotThrow(() => b.h.entryRefusal('token-expired'));
    assert.equal(has(b.w, 'entry-expired-slot-known'), false, 'a slot that cannot be read is not known');
  });
});

describe('what needs time is looked at in step() only', () => {
  it('breakers() alone, each second for 20 minutes: none of the six, no recycle; and no time has run for the first step', () => {
    const { w, h } = calm();
    Object.assign(w, { logs: 0, positions: 1 });
    for (let i = 0; i < 1_200; i += 1) {
      w.pass(1_000);
      w.shareRecycles += 1;
      h.reported('stream');
      const c = counts({ notes: 1, over: 1 });
      h.ingested({ ...c, venue: { ...c.venue, newer: { pump: 1, pumpswap: 1 } } }, true, true);
      h.breakers();
    }
    assert.deepEqual([said(w), w.recycled], [[], []]);
    h.step();
    assert.deepEqual([has(w, 'logs-missing'), w.recycled], [false, []], 'the first step only begins to count');
    const b = calm();
    Object.assign(b.w, { slot: null, positions: 1 });
    for (let i = 0; i < 60; i += 1) {
      b.w.pass(1_000);
      b.h.breakers();
    }
    b.h.step();
    assert.deepEqual(said(b.w), []);
  });
});

describe('a message that cannot be sent is our bug (RISK_POLICY s.8)', () => {
  const TELLS: readonly (readonly [string, (w: World, h: Health) => void])[] = [
    ['a chain event', (_w, h) => h.event(event('chain-429'))],
    ['an unknown event', (_w, h) => h.event({ code: 'chain-nope', provider: 'public-mainnet' } as unknown as ChainEvent)],
    ['a loop that threw', (_w, h) => h.threw('p3')],
    ['sellDisabled', (_w, h) => h.notes.sellDisabled('pumpswap')],
    ['a refusal', (_w, h) => h.entryRefusal('token-expired')],
    ['the other refusal', (_w, h) => h.entryRefusal('money-check-stale')],
    ['a note over the limit', (_w, h) => {
      h.ingested(counts({ notes: 1, over: 1 }), true, true);
      h.step();
    }],
    ['a refresh that failed', (w, h) => {
      w.failing.add('beats');
      h.breakers();
    }],
    ['a condition of step()', (w, h) => {
      w.logs = 0;
      h.step();
      w.pass(30_000);
      h.step();
    }],
  ];

  it("a limiter that throws: no throw leaves health, the latch is set 'bug'", () => {
    for (const [what, tell] of TELLS) {
      const { w, h } = calm();
      w.failing.add('limiter');
      assert.doesNotThrow(() => tell(w, h), what);
      assert.doesNotThrow(() => h.step(), what);
      assert.ok(w.sent.length > 0, `${what}: it was tried`);
      assert.ok(w.latched.length > 0 && w.latched.every((r) => r === 'bug'), what);
      assert.deepEqual(direct(w).filter((a) => !a.code.startsWith('breaker-')), [], `${what}: not sent past the limiter`);
    }
  });

  it("an alert sink that throws at a breaker's open or clear: the same, and the breaker is there", () => {
    const { w, h } = calm();
    w.failing.add('alerts');
    h.notes.layoutNewer('pumpswap');
    assert.doesNotThrow(() => h.step());
    assert.equal(look(h, 'venue-changed:pumpswap'), null);
    assert.deepEqual([...new Set(w.latched)], ['bug']);
    const b = calm();
    TRIP['provider-blocked'](b.w, b.h);
    b.h.step();
    b.w.failing.add('alerts');
    b.w.pass(QUIET);
    assert.doesNotThrow(() => b.h.step());
    assert.deepEqual([...new Set(b.w.latched)], ['bug'], 'a clear too');
  });

  it('the latch throwing as well: every look tries it again and breakers() answers DATA_STALE; once it is set, no more tries', () => {
    for (const [what, tell] of [...TELLS, ['an our-bug outcome', (_w: World, h: Health) => h.outcomes.outcome(outcome(OUR_BUG))] as const]) {
      const { w, h } = calm();
      w.failing.add('limiter');
      w.failing.add('latch');
      assert.doesNotThrow(() => tell(w, h), what);
      w.failing.delete('limiter');
      w.failing.delete('beats');
      Object.assign(w, { logs: null });
      for (const by of ['breakers', 'step', 'breakers'] as const) {
        const before = w.latched.length;
        assert.doesNotThrow(() => h[by](), what);
        assert.ok(w.latched.length > before, `${what}, ${by}: tried again`);
      }
      const answer = h.breakers();
      assert.ok(answer.some((b) => keyOf(b) === 'data-stale' && b.until === null), `${what}: entries off while the latch is not set`);
      w.failing.clear();
      w.latched.length = 0;
      h.step();
      assert.deepEqual(w.latched, ['bug'], what);
      h.step();
      h.breakers();
      assert.deepEqual(w.latched, ['bug'], `${what}: set once`);
      run(w, h, 60_000 + QUIET + 1_000);
      assert.deepEqual(h.breakers(), [], `${what}: the latch speaks for itself from here`);
    }
  });

  it('every sink throwing, no clock: still one answer', () => {
    const { w, h } = calm();
    for (const s of ['limiter', 'alerts', 'latch', 'log', 'mono'] as const) {
      w.failing.add(s);
    }
    for (const [what, tell] of TELLS) {
      assert.doesNotThrow(() => tell(w, h), what);
      assert.deepEqual(h.breakers(), STALE_ONLY, what);
    }
  });
});
