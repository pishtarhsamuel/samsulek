// Health, its cells (PHASE3_DESIGN s.21.2, s.21.4, s.21.5, s.21.12's 3h-2 list; RISK_POLICY s.7 and s.8): the one rule of
// every breaker (open, 5 minutes quiet, gone), the start, the scopes and the order, a source or a clock that fails, the
// change log, the latch and counts(). Each breaker's own evidence is in health-breakers.test.ts. A hand clock, no real
// time, no network, no key. Written before src/app/health.ts (D14). This decides when the bot may NOT buy.
//
// Planted bugs (s.21.12's P marks) and the tests that catch them:
// - `until` missing, quiet counted from the trip, `>` for `>=`: 'every breaker at its exact edges' (all but DECODE, which
//   has its own in health-breakers.test.ts), 'a refresh that comes late ...';
// - a source that throws, or a clock: 'each source throwing in turn', 'a monotonic clock ...' (P: a throw gets out);
// - evidence lost with a refresh that failed: 'what was told before a refresh failed is still there after it';
// - evidence that lasts, ended by time and opened again at every look (a clearMs of 0): 'evidence that lasts is one trip';
// - a re-opening counted as a trip: 'counts(): opening again while quiet is not a new trip'.
//
// Readings (the design is silent or says two things; each keeps entries off longer):
// - R210: evidence that is told (an event, a note, a tick, a signal, a loop's throw) counts from the moment it was told,
//   even when no refresh came between it and its end; a block, a missing cluster check and an open signal end at the call
//   that ends them (chain-unblocked, clusterOk, a closed signal), and that call is the last moment they were bad.
// - R211: a refresh that failed (a source threw, or the monotonic clock was no finite number) is bad evidence for
//   DATA_STALE: the answer it gave is `{DATA_STALE, all, null}`, and the next good refresh trips DATA_STALE. Without it
//   entries would come back 1 ms after an open DATA_STALE, against RISK_POLICY s.7's five minutes (P124).
// - R212: evidence told while the monotonic clock is unreadable is not lost: it counts at the first readable refresh.
// - R213: a time later than now (a last slot, a beat) or no finite number is not fresh, as in app/slots.ts.
// - R214: a touch counts when the cell was open at the last refresh: the evidence of a refresh is taken before the cell
//   is judged, so a counted failure 1 ms before the end, or a self-test not green at the very refresh that would have
//   ended the open time, keeps it open. Once a refresh has shown it quiet, a touch does nothing.
// - R215: an `our-bug` outcome sets the latch before outcome() returns: approve-tx.ts, entry-step.ts and paper-step.ts
//   read the latch before they call breakers(), so a latch set by that call's refresh would miss the buy being judged.
// - R216: `why` in HealthLog is a code of [a-z0-9:-], 1 to 64 long; its words are not named by the design, nor here. The
//   start's opens are logged by the first step() at the latest. For a cell the design has no venue for, `venue` is null.
// - R217: a sink that throws (log, alerts, latch, voidVenue) takes no breaker away: the answer holds it, or is R211's.
// - R218: a monotonic clock unreadable at construction: a TypeError, or a health whose five start breakers run from the
//   first readable refresh. Never a health with nothing open.
// - R219: counts(): the start's five have trips 1 from construction on. openMs ends at badAt + clearMs and quietMs
//   300,000 ms later, however late the refresh that sees it. No clock breaks counts().
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LAG_RULES } from '../../../src/app/data-jobs.ts';
import { HEALTH_RULES, createHealth, type BreakerKey, type Health, type HealthSources } from '../../../src/app/health.ts';
import { GAP_RULES } from '../../../src/ingest/gaps.ts';
import { BREAKER_NAMES, entryBlocks, type BreakerState, type EntryCheck, type EntryState } from '../../../src/risk/blocks.ts';
import {
  CLEAR, CLOSED, DENIED, EVENT_CODES, IS, KEYS, M0, OPEN, OUR_BUG, QUIET, STALE, STALE_ONLY, TIMEOUT, W0, bad, calm, counts, event, frozenDeep, goodWorld, keyOf, look, outcome, run, sourcesOf,
  type Source, type World,
} from './health-fixtures.ts';

const HOUR = 3_600_000;
const START: readonly BreakerKey[] = ['data-stale', 'fomo-signal', 'rpc-errors', 'cluster', 'clock'];
const keys = (l: readonly BreakerState[]): readonly BreakerKey[] => l.map(keyOf);

/** One instant of bad evidence for each cell but DECODE's, with every source good again before the next refresh. */
const PULSE: Readonly<Record<Exclude<BreakerKey, 'decode'>, (w: World, h: Health) => void>> = {
  'data-stale': (_w, h) => h.ingested(counts(), true, false),
  'fomo-signal': (_w, h) => {
    h.signal(OPEN);
    h.signal(CLOSED);
  },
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
const PULSED = Object.keys(PULSE) as (keyof typeof PULSE)[];

describe('HEALTH_RULES and construction', () => {
  it('the numbers of s.21.2 and s.21.20 (P143, P145), frozen', () => {
    assert.deepEqual(HEALTH_RULES, {
      quietMs: 300_000,
      staleSlotMs: 5_000,
      feedApartSlots: 150n, // P307
      beatMs: 5_000,
      dataClearMs: 60_000,
      rpcClearMs: 300_000,
      venueClearMs: 1_800_000,
      decodeClearMs: 1_800_000,
      decodeWindowMs: 600_000,
      decodeLiveBps: 7_500,
      decodeBelowBps: 2_000,
      decodeNotesMin: 100, // P145
      decodeLegsBps: 500,
      clusterOverdueMs: 600_000,
      venueEvents: 1, // P143: RISK_POLICY s.8 says one; ALERT_RULES.newerEvents keeps the info message's five
      venueWindowMs: 600_000,
    });
    assert.ok(Object.isFrozen(HEALTH_RULES));
    assert.equal(HEALTH_RULES.feedApartSlots, LAG_RULES.slots, 'the same line as the lag watch');
    assert.equal(HEALTH_RULES.feedApartSlots, BigInt(GAP_RULES.padSlots), 'and as the note judgement');
  });

  it('a TypeError for each missing part, and for a part without its member', () => {
    const good = sourcesOf(goodWorld());
    assert.doesNotThrow(() => createHealth(good));
    for (const part of Object.keys(good) as (keyof HealthSources)[]) {
      assert.throws(() => createHealth({ ...good, [part]: undefined }), TypeError, `without ${part}`);
      if (typeof good[part] === 'object') {
        assert.throws(() => createHealth({ ...good, [part]: {} }), TypeError, `${part} without its member`);
      }
    }
  });

  it('health, its sinks and every answer are frozen', () => {
    const { w, h } = calm();
    assert.ok(Object.isFrozen(h));
    assert.ok(Object.isFrozen(h.outcomes));
    assert.ok(Object.isFrozen(h.notes));
    frozenDeep(h.breakers());
    for (const key of PULSED) {
      PULSE[key](w, h);
    }
    const list = h.breakers();
    assert.equal(list.length, PULSED.length);
    frozenDeep(list);
    w.failing.add('stats');
    frozenDeep(h.breakers());
  });
});

describe('the start (s.21.5)', () => {
  it('the first call after construction has the five, in BREAKER_NAMES\' order; the other four begin closed', () => {
    const w = goodWorld();
    Object.assign(w, { state: 'idle', lastSlotAt: null, slot: null, due: true, tick: null, health: null, verdict: 'no-reading' });
    const h = createHealth(sourcesOf(w));
    assert.deepEqual(h.breakers(), START.map((k) => bad(k)));
    h.step();
    assert.deepEqual(h.breakers(), START.map((k) => bad(k)));
  });

  it('every source good from the first moment on: still the five, each from the moment of construction (badAt)', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    h.clusterOk();
    h.signal(CLOSED);
    const quiet = w.wall + QUIET; // the three without a clearMs are quiet at once: nothing is bad any more
    assert.deepEqual(h.breakers(), [bad('data-stale'), bad('fomo-signal', quiet), bad('rpc-errors'), bad('cluster', quiet), bad('clock', quiet)]);
  });

  it('10 minutes is the first moment an entry could pass, to the millisecond, by the real entryBlocks', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    const refused = (): readonly string[] => entryBlocks({ ...CLEAR_STATE, now: w.wall, breakers: h.breakers() }, ENTRY);
    h.step();
    run(w, h, 2_000);
    h.clusterOk(); // about 2 s in
    h.signal(CLOSED);
    assert.deepEqual(refused(), ['breaker:data_stale', 'breaker:fomo_signal', 'breaker:rpc_errors', 'breaker:cluster', 'breaker:clock']);
    run(w, h, 57_999);
    assert.equal(look(h, 'data-stale'), null);
    run(w, h, 1);
    assert.equal(look(h, 'data-stale'), w.wall + QUIET, 'a minute in, DATA_STALE is quiet');
    run(w, h, 239_999);
    assert.equal(look(h, 'rpc-errors'), null);
    run(w, h, 1);
    assert.equal(look(h, 'rpc-errors'), w.wall + QUIET, 'five minutes in, RPC_ERRORS is quiet');
    run(w, h, 299_999);
    assert.deepEqual(refused(), ['breaker:rpc_errors']);
    run(w, h, 1);
    assert.deepEqual(refused(), []);
    assert.deepEqual(h.breakers(), []);
    assert.equal(w.mono, M0 + 600_000);
  });

  it('a data plane never started: null beats keep DATA_STALE open for good', () => {
    const w = goodWorld();
    Object.assign(w, { tick: null, health: null });
    const h = createHealth(sourcesOf(w));
    w.pass(24 * HOUR);
    assert.equal(look(h, 'data-stale'), null);
    run(w, h, HOUR, 60_000);
    assert.equal(look(h, 'data-stale'), null);
  });

  it('nothing said yet: no cluster check and no signal keep CLUSTER and FOMO_SIGNAL open for good', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    run(w, h, 2 * HOUR, 60_000);
    assert.deepEqual(h.breakers(), [bad('fomo-signal'), bad('cluster')]);
  });

  it('R218: a monotonic clock that is unreadable at construction leaves no health with nothing open', () => {
    for (const break_ of [(w: World) => { w.failing.add('mono'); }, (w: World) => { w.mono = Number.NaN; }, (w: World) => { w.mono = Number.POSITIVE_INFINITY; }]) {
      const w = goodWorld();
      break_(w);
      let h: Health;
      try {
        h = createHealth(sourcesOf(w));
      } catch (e) {
        assert.ok(e instanceof TypeError);
        continue;
      }
      assert.deepEqual(h.breakers(), STALE_ONLY);
      w.failing.clear();
      w.mono = M0;
      assert.deepEqual(keys(h.breakers()), START);
      h.clusterOk();
      h.signal(CLOSED);
      w.pass(QUIET - 1);
      assert.deepEqual(keys(h.breakers()), START);
    }
  });
});

describe('the one rule of a cell (s.21.4): open, 300,000 ms quiet, gone', () => {
  it('every breaker at its exact edges, with a step each second and with none between (P: until missing; quiet from the trip; > for >=)', () => {
    for (const every of [1_000, Number.POSITIVE_INFINITY]) {
      for (const key of PULSED) {
        const { w, h } = calm();
        const clear = CLEAR[key];
        const what = `${key}, ${every === 1_000 ? 'stepped' : 'jumped'}`;
        const t = w.mono;
        const to = (at: number): void => {
          if (every === 1_000) {
            run(w, h, at - 1 - w.mono);
          }
          w.pass(at - w.mono);
        };
        PULSE[key](w, h);
        if (clear > 0) {
          assert.equal(look(h, key), null, `${what}: open at once`);
          to(t + clear - 1);
          assert.equal(look(h, key), null, `${what}: open for ${clear} ms`);
          to(t + clear);
        }
        assert.equal(look(h, key), w.wall + QUIET, `${what}: then quiet, the end of it 300,000 ms on`);
        to(t + clear + 1);
        assert.equal(look(h, key), w.wall + QUIET - 1, `${what}: the end does not move`);
        to(t + clear + QUIET - 1);
        assert.equal(look(h, key), w.wall + 1, `${what}: the last ms of quiet`);
        to(t + clear + QUIET);
        assert.equal(look(h, key), 'closed', `${what}: then gone`);
        run(w, h, 10_000);
        assert.deepEqual(h.breakers(), [], `${what}: and it stays gone`);
      }
    }
  });

  it('only its own breaker, with its own scope (P: a wider or narrower scope)', () => {
    for (const key of PULSED) {
      const { w, h } = calm();
      PULSE[key](w, h);
      const others = key === 'provider-blocked' ? [key, 'cluster'] : [key]; // a lifted block asks for a new cluster check
      const list = h.breakers();
      assert.deepEqual(keys(list), others, key);
      for (const b of list) {
        assert.deepEqual({ name: b.name, scope: b.scope }, IS[keyOf(b)], key);
        assert.deepEqual(Object.keys(b).sort(), ['name', 'scope', 'until']);
      }
    }
  });

  it('a refresh that comes late: quiet began at badAt + clearMs, not when somebody looked', () => {
    for (const key of PULSED) {
      const { w, h } = calm();
      PULSE[key](w, h);
      h.breakers();
      w.pass(CLEAR[key] + 100_000);
      assert.equal(look(h, key), w.wall + QUIET - 100_000, key);
    }
  });

  it('evidence no refresh ever saw while it lasted is not lost (R210)', () => {
    for (const key of PULSED.filter((k) => k !== 'clock')) {
      const { w, h } = calm();
      PULSE[key](w, h);
      w.pass(CLEAR[key] + QUIET - 1);
      assert.notEqual(look(h, key), 'closed', key);
    }
  });

  it('a second trip starts the time again: while open, while quiet, after it closed', () => {
    for (const key of PULSED) {
      const clear = CLEAR[key];
      for (const [when, wait] of [['open', clear - 1], ['quiet', clear + 1_000], ['the last ms of quiet', clear + QUIET - 1], ['closed', clear + QUIET]] as const) {
        if (wait < 0) {
          continue; // no clearMs: never open by time alone
        }
        const { w, h } = calm();
        PULSE[key](w, h);
        h.breakers();
        w.pass(wait);
        h.breakers();
        const again = w.mono;
        PULSE[key](w, h);
        const what = `${key}, tripped again while ${when}`;
        assert.equal(look(h, key), clear > 0 ? null : w.wall + QUIET, what);
        w.pass(clear + QUIET - 1);
        assert.equal(look(h, key), w.wall + 1, what);
        w.pass(1);
        assert.equal(look(h, key), 'closed', what);
        assert.equal(w.mono, again + clear + QUIET);
      }
    }
  });

  it('until is the wall clock at the call plus the quiet time left, rounded up: a wall step moves it, a fraction never shortens it', () => {
    const { w, h } = calm();
    PULSE['data-stale'](w, h);
    w.pass(60_000 + 100_000);
    w.wall += HOUR;
    assert.equal(look(h, 'data-stale'), w.wall + 200_000);
    w.wall -= 2 * HOUR;
    assert.equal(look(h, 'data-stale'), w.wall + 200_000);
    // performance.now() has fractions
    w.mono += 0.25;
    assert.equal(look(h, 'data-stale'), w.wall + 200_000, '199,999.75 left: up, never down');
    w.mono += 0.75;
    assert.equal(look(h, 'data-stale'), w.wall + 199_999);
    w.mono += 199_998.5;
    assert.equal(look(h, 'data-stale'), w.wall + 1, 'half a ms left is a whole one');
    w.mono += 0.5;
    assert.equal(look(h, 'data-stale'), 'closed');
  });

  it('a wall clock that gives no usable time: a quiet breaker is `until: null`, never a time that ends it', () => {
    for (const wall of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER, 1e300, -1e12, '5', undefined, null]) {
      const { w, h } = calm();
      PULSE['data-stale'](w, h);
      w.pass(60_000);
      w.wall = wall as number;
      assert.equal(look(h, 'data-stale'), null, String(wall));
      w.wall = W0;
      assert.equal(look(h, 'data-stale'), W0 + QUIET, `${String(wall)}: and back`);
    }
  });

  it('a clock that goes back keeps an open breaker open, and never ends a quiet one sooner', () => {
    for (const key of PULSED) {
      const clear = CLEAR[key];
      const { w, h } = calm();
      const t = w.mono;
      PULSE[key](w, h);
      h.breakers();
      if (clear > 0) {
        w.pass(10_000);
        h.breakers();
        w.mono = t - 5_000;
        assert.equal(look(h, key), null, `${key}: before its own trip`);
        w.mono = t + clear;
        assert.notEqual(look(h, key), 'closed', key);
      }
      w.mono = t + clear + 200_000;
      assert.equal(look(h, key), w.wall + 100_000, `${key}: quiet`);
      w.mono = t + clear + 100_000;
      const until = look(h, key);
      assert.ok(until === null || (until !== 'closed' && until >= w.wall + 200_000), `${key}: 100,000 ms back`);
      w.mono = t + clear + QUIET - 1;
      assert.notEqual(look(h, key), 'closed', key);
    }
  });

  it('BREAKER_NAMES\' order, pump-curve before pumpswap, whatever tripped first', () => {
    for (const order of [PULSED, [...PULSED].reverse()]) {
      const { w, h } = calm();
      for (const key of order) {
        PULSE[key](w, h);
      }
      const list = h.breakers();
      assert.deepEqual(keys(list), KEYS.filter((k) => k !== 'decode'));
      const places = list.map((b) => BREAKER_NAMES.indexOf(b.name));
      assert.deepEqual(places, [...places].sort((a, b) => a - b));
    }
  });

  it('breakers() and step() are the same refresh: either sees a change the other has not, and neither waits for the other', () => {
    const { w, h } = calm();
    w.state = 'backoff';
    assert.deepEqual(h.breakers(), STALE_ONLY, 'no step came');
    w.state = 'live';
    h.step();
    assert.deepEqual(h.breakers(), STALE_ONLY);
    const o = calm();
    o.w.state = 'backoff';
    o.h.step();
    o.w.state = 'live';
    assert.deepEqual(o.h.breakers(), STALE_ONLY, 'the step saw it');
    const twice = calm();
    assert.deepEqual([twice.h.breakers(), twice.h.breakers(), twice.h.breakers()], [[], [], []]);
  });
});

describe('a touch keeps a breaker open; it opens nothing (s.21.4, R214)', () => {
  const failure = outcome(TIMEOUT);

  /** RPC_ERRORS open since t by a P0 denial, among so many answers that one failure is far under the share. */
  function rpcOpen(): { readonly w: World; readonly h: Health; readonly t: number; answers(): void } {
    const { w, h } = calm();
    const answers = (): void => {
      for (let i = 0; i < 50; i += 1) {
        h.outcomes.outcome(outcome(null));
      }
    };
    answers();
    h.outcomes.outcome(outcome(DENIED, 'P0'));
    assert.equal(look(h, 'rpc-errors'), null);
    return { w, h, t: w.mono, answers };
  }

  it('RPC_ERRORS: a counted failure under the share restarts the 5 minutes while open; while quiet or closed it does nothing', () => {
    const { w, h, answers } = rpcOpen();
    w.pass(200_000);
    answers();
    h.outcomes.outcome(failure);
    assert.equal(look(h, 'rpc-errors'), null);
    w.pass(299_999);
    assert.equal(look(h, 'rpc-errors'), null, '5 minutes from the failure');
    w.pass(1);
    const end = w.wall + QUIET;
    assert.equal(look(h, 'rpc-errors'), end);
    w.pass(100_000);
    answers();
    h.outcomes.outcome(failure);
    assert.equal(look(h, 'rpc-errors'), end, 'quiet: the end stays');
    w.pass(QUIET - 100_000);
    assert.equal(look(h, 'rpc-errors'), 'closed');
    answers();
    h.outcomes.outcome(failure);
    assert.equal(look(h, 'rpc-errors'), 'closed');
  });

  it('RPC_ERRORS: a failure 1 ms before the end counts although the first refresh after it comes later', () => {
    const { w, h, answers } = rpcOpen();
    w.pass(299_999);
    answers();
    h.outcomes.outcome(failure);
    const at = w.mono;
    w.pass(400);
    assert.equal(look(h, 'rpc-errors'), null);
    w.pass(at + 299_999 - w.mono);
    assert.equal(look(h, 'rpc-errors'), null);
  });

  it('VENUE_CHANGED: a self-test not green at the very refresh that would have ended the 30 minutes keeps it open', () => {
    for (const late of [0, 400]) {
      const { w, h } = calm();
      h.notes.layoutNewer('pumpswap');
      run(w, h, 1_799_000);
      assert.equal(look(h, 'venue-changed:pumpswap'), null);
      w.pass(1_000 + late);
      w.green.pumpswap = 'not-green';
      assert.equal(look(h, 'venue-changed:pumpswap'), null, `${late} ms after the end`);
      w.green.pumpswap = 'green';
      w.pass(1_799_999);
      assert.equal(look(h, 'venue-changed:pumpswap'), null);
      w.pass(1);
      assert.equal(look(h, 'venue-changed:pumpswap'), w.wall + QUIET);
    }
  });
});

describe('a touch between a trip and the first look at it', () => {
  it('VENUE_CHANGED: a self-test not green at that look counts: the 30 minutes run from the look, not from the note', () => {
    const { w, h } = calm();
    h.notes.layoutNewer('pumpswap');
    w.pass(900);
    w.green.pumpswap = 'not-green';
    assert.equal(look(h, 'venue-changed:pumpswap'), null);
    w.green.pumpswap = 'green';
    w.pass(1_799_999);
    assert.equal(look(h, 'venue-changed:pumpswap'), null);
    w.pass(1);
    assert.equal(look(h, 'venue-changed:pumpswap'), w.wall + QUIET);
  });
});

describe('a source that fails (s.21.4: breakers() never throws)', () => {
  const FALLBACK: readonly Source[] = ['stats', 'currentSlot', 'clusterDue', 'selfTest', 'beats'];

  /** A calm health in which every source is read: VENUE_CHANGED is open, so the self-test matters. */
  const busy = (): { readonly w: World; readonly h: Health } => {
    const c = calm();
    c.h.notes.layoutNewer('pump-curve');
    c.h.step();
    return c;
  };

  it('each source throwing in turn: DATA_STALE for all, until null, and no throw (P); from step() too', () => {
    for (const source of FALLBACK) {
      const { w, h } = busy();
      w.failing.add(source);
      const list = h.breakers();
      assert.ok(list.some((b) => b.name === 'DATA_STALE' && b.scope.kind === 'all' && b.until === null), source);
      assert.doesNotThrow(() => h.step(), source);
      assert.equal(look(h, 'data-stale'), null, source);
    }
  });

  it('a failed refresh is bad evidence: DATA_STALE stays its 60 s and its 5 minutes after the source is back (R211)', () => {
    for (const source of FALLBACK) {
      for (const by of ['breakers', 'step'] as const) {
        const { w, h } = busy();
        w.failing.add(source);
        h[by]();
        w.failing.clear();
        assert.equal(look(h, 'data-stale'), null, `${source}, ${by}: the source is back`);
        w.pass(59_999);
        assert.equal(look(h, 'data-stale'), null, `${source}, ${by}`);
        w.pass(1);
        assert.notEqual(look(h, 'data-stale'), 'closed', `${source}, ${by}`);
        w.pass(QUIET - 1);
        assert.notEqual(look(h, 'data-stale'), 'closed', `${source}, ${by}`);
        w.pass(1_000);
        assert.equal(look(h, 'data-stale'), 'closed', `${source}, ${by}: and it does end`);
      }
    }
  });

  const TOLD: readonly (readonly [string, BreakerKey, (h: Health) => void])[] = [
    ['a P0 denial', 'rpc-errors', (h) => {
      for (let i = 0; i < 20; i += 1) {
        h.outcomes.outcome(outcome(null));
      }
      h.outcomes.outcome(outcome(DENIED, 'P0'));
    }],
    ['a stale answer', 'data-stale', (h) => h.outcomes.outcome(outcome(STALE))],
    ['a tick without a feed', 'data-stale', (h) => h.ingested(counts(), true, false)],
    ['a tick without a stream', 'data-stale', (h) => h.ingested(counts(), false, true)],
    ['a loop that threw', 'data-stale', (h) => h.threw('p3')],
    ['the stream\'s own bug', 'data-stale', (h) => h.event(event('chain-our-bug'))],
    ['a block', 'provider-blocked', (h) => h.event(event('chain-blocked'))],
    ['a lifted block', 'cluster', (h) => h.event(event('chain-unblocked'))],
    ['another cluster', 'cluster', (h) => h.event(event('chain-wrong-cluster'))],
    ['a redeployed program', 'venue-changed:pumpswap', (h) => h.notes.deployChanged('pumpswap', 'pumpswap')],
    ['a newer layout', 'venue-changed:pump-curve', (h) => h.notes.layoutNewer('pump-curve')],
    ['our builder wrong', 'venue-changed:pumpswap', (h) => h.notes.builderSuspect('pumpswap')],
    ['one unknown event', 'venue-changed:pump-curve', (h) => h.ingested(counts({ pump: 1 }), true, true)],
    ['an open signal', 'fomo-signal', (h) => h.signal(OPEN)],
  ];

  it('what was told before a refresh failed is still there after it (P: evidence taken, then lost with the throw)', () => {
    for (const source of FALLBACK) {
      for (const [what, key, tell] of TOLD) {
        const { w, h } = busy();
        tell(h);
        w.failing.add(source);
        h.step();
        assert.doesNotThrow(() => h.breakers());
        w.failing.clear();
        assert.equal(look(h, key), null, `${what}, while ${source} threw`);
      }
    }
  });

  it('what was told while the monotonic clock was unreadable counts at the first readable refresh (R212)', () => {
    for (const break_ of [(w: World) => { w.failing.add('mono'); }, (w: World) => { w.mono = Number.NaN; }]) {
      for (const [what, key, tell] of TOLD) {
        const { w, h } = calm();
        const t = w.mono;
        break_(w);
        assert.doesNotThrow(() => tell(h), what);
        w.failing.clear();
        w.mono = t + 5;
        assert.equal(look(h, key), null, what);
        if (key !== 'provider-blocked' && key !== 'cluster' && key !== 'fomo-signal') {
          w.pass(CLEAR[key] - 1);
          assert.equal(look(h, key), null, `${what}: its whole time`);
        }
        w.pass(1 + QUIET - 1);
        assert.notEqual(look(h, key), 'closed', what);
      }
    }
  });

  it('a monotonic clock that throws or gives no finite number: exactly one DATA_STALE, all, until null; then R211', () => {
    for (const break_ of [
      (w: World) => { w.failing.add('mono'); },
      (w: World) => { w.mono = Number.NaN; },
      (w: World) => { w.mono = Number.POSITIVE_INFINITY; },
      (w: World) => { w.mono = Number.NEGATIVE_INFINITY; },
      (w: World) => { w.mono = undefined as unknown as number; },
      (w: World) => { w.mono = '7000000' as unknown as number; },
    ]) {
      const { w, h } = calm();
      const t = w.mono;
      h.notes.layoutNewer('pumpswap');
      break_(w);
      assert.deepEqual(h.breakers(), STALE_ONLY);
      assert.doesNotThrow(() => h.step());
      assert.deepEqual(h.breakers(), STALE_ONLY);
      w.failing.clear();
      w.mono = t + 1_000;
      assert.deepEqual(h.breakers(), [bad('data-stale'), bad('venue-changed:pumpswap')]);
      w.pass(59_999);
      assert.equal(look(h, 'data-stale'), null);
      w.pass(QUIET);
      assert.notEqual(look(h, 'data-stale'), 'closed');
      w.pass(1);
      assert.equal(look(h, 'data-stale'), 'closed');
    }
  });

  it('the guard or the wall clock throwing is CLOCK, not DATA_STALE (s.21.4: "a throw counts as bad")', () => {
    for (const source of ['verdict', 'clock'] as const) {
      const { w, h } = calm();
      w.failing.add(source);
      assert.deepEqual(h.breakers(), [bad('clock')], source);
      w.failing.clear();
      assert.equal(look(h, 'clock'), w.wall + QUIET, `${source}: back`);
      w.pass(QUIET);
      assert.deepEqual(h.breakers(), [], source);
    }
    const { w, h } = calm();
    PULSE['data-stale'](w, h);
    w.pass(60_000);
    w.failing.add('clock');
    assert.deepEqual(h.breakers(), [bad('data-stale'), bad('clock')], 'a quiet breaker with no wall clock has no end');
  });

  it('openPositions throwing or null changes no breaker: it is for the alerts, and reads as "some are open"', () => {
    const { w, h } = calm();
    w.positions = null;
    assert.deepEqual(h.breakers(), []);
    w.failing.add('openPositions');
    assert.deepEqual(h.breakers(), []);
    run(w, h, 60_000);
    assert.deepEqual(h.breakers(), []);
  });

  it('a sink that throws takes no breaker away (R217): log, alerts, latch, voidVenue, recycle', () => {
    for (const sink of ['log', 'alerts', 'latch', 'voidVenue', 'recycle'] as const) {
      for (const [what, key, tell] of TOLD) {
        const { w, h } = calm();
        const held = (): boolean => look(h, key) === null || look(h, 'data-stale') === null;
        w.failing.add(sink);
        assert.doesNotThrow(() => {
          tell(h);
          h.outcomes.outcome(outcome(OUR_BUG));
          h.threw('health');
          h.step();
        }, `${sink}, ${what}`);
        assert.ok(held(), `${sink}, ${what}`);
        w.failing.clear();
        assert.equal(look(h, key), null, `${sink}, ${what}: the sink is back`);
      }
    }
  });

  it('what a failing sink missed is made up, once: the latch, the voided verdicts; a log that fails changes no answer', () => {
    const latch = calm();
    latch.w.failing.add('latch');
    latch.h.outcomes.outcome(outcome(OUR_BUG));
    assert.equal(look(latch.h, 'data-stale'), null, 'blocked while the latch cannot be set');
    latch.w.failing.clear();
    latch.w.latched.length = 0; // the fixture notes a failed try too
    latch.h.step();
    latch.h.step();
    assert.deepEqual(latch.w.latched, ['bug']);

    const venue = calm();
    venue.w.failing.add('voidVenue');
    venue.h.notes.layoutNewer('pump-curve');
    assert.equal(look(venue.h, 'data-stale'), null, 'blocked while old verdicts may be left');
    venue.w.failing.clear();
    venue.w.voided.length = 0;
    venue.h.step();
    venue.h.step();
    assert.deepEqual(venue.w.voided, ['pump-curve']);

    const log = calm();
    log.w.failing.add('log');
    log.h.notes.layoutNewer('pump-curve');
    assert.deepEqual(log.h.breakers().map((b) => b.name), ['VENUE_CHANGED']);
  });

  it('all of them at once, for an hour, then none: never a throw, always blocked, and it recovers', () => {
    const { w, h } = calm();
    for (const s of ['clock', 'verdict', 'stats', 'recycle', 'currentSlot', 'clusterDue', 'selfTest', 'voidVenue', 'beats', 'openPositions', 'latch', 'alerts', 'log'] as const) {
      w.failing.add(s);
    }
    for (let i = 0; i < 360; i += 1) {
      w.pass(10_000);
      h.step();
      h.ingested(counts({ pump: 9, pumpswap: 9 }), false, false);
      h.outcomes.outcome(outcome(OUR_BUG));
      h.entryRefusal('token-expired');
      h.reported('stream');
      assert.equal(look(h, 'data-stale'), null);
      assert.doesNotThrow(() => h.counts());
    }
    w.failing.clear();
    run(w, h, 3 * HOUR, 10_000);
    assert.deepEqual(h.breakers(), []);
  });
});

describe('what tells health nothing about entries', () => {
  it('a slot report, an entry refusal, a sell-disabled note and every event but four change no breaker', () => {
    const { w, h } = calm();
    for (const c of ['stream', 'http', 'http-2'] as const) {
      h.reported(c);
    }
    h.entryRefusal('token-expired');
    h.entryRefusal('money-check-stale');
    h.notes.sellDisabled('pumpswap');
    h.clusterOk();
    h.signal({ open: false, reasons: [], degraded: true, since: null });
    h.ingested(counts({ legs: 10, decoded: 0, newer: 50, notes: 1_000, over: 1_000 }), true, true); // DECODE has no baseline; a newer event is an alert's (s.21.7), and so is a note over the limit (P147)
    for (const code of EVENT_CODES) {
      if (code !== 'chain-blocked' && code !== 'chain-unblocked' && code !== 'chain-wrong-cluster' && code !== 'chain-our-bug') {
        h.event(event(code));
        h.event(event(code, 'getSlot'));
        assert.deepEqual(h.breakers(), [], code);
      }
    }
    h.event(event('chain-our-bug', 'getSlot')); // the read client's: its outcome sets the latch
    h.step();
    assert.deepEqual(h.breakers(), []);
    assert.deepEqual(w.latched, []);
  });
});

describe('the latch (C6, R215)', () => {
  it("an 'our-bug' outcome at any priority sets the latch 'bug', before outcome() returns, and opens no breaker", () => {
    for (const priority of ['P0', 'P1', 'P2', 'P3', 'P4'] as const) {
      const { w, h } = calm();
      h.outcomes.outcome(outcome(OUR_BUG, priority));
      assert.ok(w.latched.length > 0 && w.latched.every((r) => r === 'bug'), `${priority}: no refresh came yet`);
      assert.deepEqual(h.breakers(), [], priority);
      h.step();
      assert.ok(w.latched.every((r) => r === 'bug'), priority);
    }
  });

  it('an outcome no read client makes sets it too, before outcome() returns (R204)', () => {
    for (const o of [null, {}, { ...outcome(TIMEOUT), method: 'sendTransaction' }]) {
      const { w, h } = calm();
      assert.doesNotThrow(() => h.outcomes.outcome(o as Parameters<Health['outcomes']['outcome']>[0]));
      assert.deepEqual(w.latched, ['bug']);
    }
  });

  it('nothing else of the read client\'s sets it', () => {
    const { w, h } = calm();
    for (const p of ['P0', 'P1', 'P2', 'P3', 'P4'] as const) {
      for (const f of [null, TIMEOUT, STALE, DENIED]) {
        h.outcomes.outcome(outcome(f, p));
      }
    }
    h.step();
    h.breakers();
    assert.deepEqual(w.latched, []);
  });
});

describe('HealthLog: every change, once (R216)', () => {
  const CODE = /^[a-z0-9:-]{1,64}$/;
  const said = (w: World): readonly (readonly [string, string | null, string])[] => w.log.map((c) => [c.breaker, c.venue, c.to]);

  it('open, quiet, closed, with a code; a venue only for VENUE_CHANGED; no change, no line', () => {
    for (const key of PULSED.filter((k) => k !== 'provider-blocked')) {
      const { w, h } = calm();
      const { name, scope } = IS[key];
      const venue = scope.kind === 'venue' ? scope.venue : null;
      const steps: string[] = [];
      PULSE[key](w, h);
      run(w, h, CLEAR[key] + QUIET + 60_000);
      for (const c of w.log) {
        assert.deepEqual(Object.keys(c).sort(), ['breaker', 'to', 'venue', 'why']);
        assert.deepEqual([c.breaker, c.venue], [name, venue], key);
        assert.match(c.why, CODE, key);
        steps.push(c.to);
      }
      // a pulse with no clearMs may be told as an opening first, or as quiet at once
      assert.deepEqual(CLEAR[key] > 0 || steps.length === 3 ? steps : ['open', ...steps], ['open', 'quiet', 'closed'], key);
    }
  });

  it("the start's opens too, each once, by the first step; and the change breakers() found is not told again by step()", () => {
    const w = goodWorld();
    Object.assign(w, { state: 'idle', slot: null, tick: null, health: null, verdict: 'no-reading' });
    const h = createHealth(sourcesOf(w));
    h.step();
    run(w, h, 5_000);
    assert.deepEqual([...said(w)].sort(), START.map((k) => [IS[k].name, null, 'open']).sort());
    const o = calm();
    o.w.state = 'connecting';
    o.h.breakers();
    o.h.step();
    o.h.breakers();
    o.h.step();
    assert.deepEqual(said(o.w), [['DATA_STALE', null, 'open']]);
  });

  it('opening again while quiet is told, and so is the second quiet', () => {
    const { w, h } = calm();
    PULSE['data-stale'](w, h);
    run(w, h, 90_000);
    PULSE['data-stale'](w, h);
    run(w, h, 60_000 + QUIET);
    assert.deepEqual(said(w).map((c) => c[2]), ['open', 'quiet', 'open', 'quiet', 'closed']);
  });
});

describe('counts() (HealthCounts, s.21.2; R219)', () => {
  const zero = { trips: 0, openMs: 0, quietMs: 0 };

  it('its shape: every event code and every breaker key from the start; the start\'s five have one trip', () => {
    const w = goodWorld();
    const h = createHealth(sourcesOf(w));
    const c = h.counts();
    assert.deepEqual(Object.keys(c).sort(), ['breakers', 'events']);
    assert.equal(EVENT_CODES.length, 28);
    assert.deepEqual(c.events, Object.fromEntries(EVENT_CODES.map((code) => [code, 0])));
    assert.deepEqual(c.breakers, Object.fromEntries(KEYS.map((k) => [k, START.includes(k) ? { ...zero, trips: 1 } : zero])));
    frozenDeep(c);
  });

  it('every event is counted by its code, with a method or without; a code nobody knows is in no count', () => {
    const { h } = calm();
    EVENT_CODES.forEach((code, i) => {
      for (let n = 0; n <= i; n += 1) {
        h.event(event(code, n % 2 === 0 ? undefined : 'getSlot'));
      }
    });
    const want = Object.fromEntries(EVENT_CODES.map((code, i) => [code, i + 1]));
    assert.deepEqual(h.counts().events, want);
    for (const code of ['chain-new-code', 'toString', 'constructor', '__proto__']) {
      assert.doesNotThrow(() => h.event({ code, provider: 'public-mainnet' } as unknown as Parameters<Health['event']>[0]));
    }
    assert.deepEqual(h.counts().events, want);
    assert.deepEqual(Object.keys(h.counts().events).sort(), [...EVENT_CODES].sort());
  });

  it('trips, openMs and quietMs of one cycle of each breaker, up to the moment of the call', () => {
    for (const key of PULSED.filter((k) => CLEAR[k] > 0)) {
      const { w, h } = calm();
      const clear = CLEAR[key];
      const of = (): object => {
        const { trips, openMs, quietMs } = h.counts().breakers[key];
        return { trips: trips - before.trips, openMs: openMs - before.openMs, quietMs: quietMs - before.quietMs };
      };
      const before = h.counts().breakers[key];
      PULSE[key](w, h);
      h.step();
      assert.deepEqual(of(), { trips: 1, openMs: 0, quietMs: 0 }, key);
      w.pass(700);
      assert.deepEqual(of(), { trips: 1, openMs: 700, quietMs: 0 }, `${key}: between two steps`);
      run(w, h, clear - 1_200);
      assert.deepEqual(of(), { trips: 1, openMs: clear - 500, quietMs: 0 }, key);
      w.pass(1_500);
      assert.deepEqual(of(), { trips: 1, openMs: clear, quietMs: 1_000 }, `${key}: the open time ended between two steps`);
      run(w, h, QUIET - 1_500);
      assert.deepEqual(of(), { trips: 1, openMs: clear, quietMs: QUIET - 500 }, key);
      w.pass(9_000);
      assert.deepEqual(of(), { trips: 1, openMs: clear, quietMs: QUIET }, `${key}: closed between two steps`);
      run(w, h, 60_000);
      assert.deepEqual(of(), { trips: 1, openMs: clear, quietMs: QUIET }, key);
      PULSE[key](w, h);
      h.step();
      assert.deepEqual(of(), { trips: 2, openMs: clear, quietMs: QUIET }, `${key}: a second trip`);
    }
  });

  it('told twice while the monotonic clock was unreadable: one trip; told again while open: none', () => {
    const { w, h } = calm();
    const before = h.counts().breakers['data-stale'].trips;
    w.failing.add('mono');
    h.threw('p0');
    h.threw('p0');
    w.failing.clear();
    h.step();
    assert.equal(h.counts().breakers['data-stale'].trips, before + 1);
    w.failing.add('mono');
    h.threw('p0');
    w.failing.clear();
    h.step();
    assert.equal(h.counts().breakers['data-stale'].trips, before + 1);
  });

  it('the start: five trips, their times from construction', () => {
    const { h } = calm();
    const { breakers } = h.counts();
    assert.deepEqual(breakers, {
      'data-stale': { trips: 1, openMs: 60_000, quietMs: QUIET },
      'fomo-signal': { trips: 1, openMs: 0, quietMs: QUIET },
      decode: zero,
      'rpc-errors': { trips: 1, openMs: 300_000, quietMs: QUIET },
      'provider-blocked': zero,
      cluster: { trips: 1, openMs: 0, quietMs: QUIET },
      'venue-changed:pump-curve': zero,
      'venue-changed:pumpswap': zero,
      clock: { trips: 1, openMs: 0, quietMs: QUIET },
    });
  });

  it('evidence that lasts is one trip, one line in the log and all open time, however many steps see it', () => {
    const lasting: readonly (readonly [BreakerKey, (w: World, h: Health) => void])[] = [
      ['data-stale', (w) => { w.state = 'backoff'; }],
      ['provider-blocked', (_w, h) => h.event(event('chain-blocked'))],
      ['cluster', (_w, h) => h.event(event('chain-unblocked'))],
      ['fomo-signal', (_w, h) => h.signal(OPEN)],
      ['clock', (w) => { w.verdict = 'stale-reading'; }],
      ['venue-changed:pumpswap', (_w, h) => h.notes.deployChanged('pumpswap', 'pumpswap')],
    ];
    for (const [key, begin] of lasting) {
      const { w, h } = calm();
      const before = h.counts().breakers[key];
      begin(w, h);
      h.step();
      run(w, h, 100_000);
      assert.deepEqual(h.breakers(), [bad(key)], key);
      w.pass(400);
      assert.deepEqual(h.counts().breakers[key], { trips: before.trips + 1, openMs: before.openMs + 100_400, quietMs: before.quietMs }, key);
      assert.deepEqual(w.log.map((c) => c.to), ['open'], key);
    }
  });

  it('opening again while quiet is not a new trip (P); while open it is none either', () => {
    const { w, h } = calm();
    PULSE['data-stale'](w, h);
    h.step();
    run(w, h, 30_000);
    PULSE['data-stale'](w, h);
    h.step();
    run(w, h, 60_000 + 100_000);
    assert.deepEqual(h.counts().breakers['data-stale'], { trips: 2, openMs: 60_000 + 90_000, quietMs: QUIET + 100_000 });
    PULSE['data-stale'](w, h);
    h.step();
    run(w, h, 60_000 + QUIET);
    assert.deepEqual(h.counts().breakers['data-stale'], { trips: 2, openMs: 60_000 + 150_000, quietMs: 2 * QUIET + 100_000 });
    assert.deepEqual(h.breakers(), []);
    PULSE['data-stale'](w, h);
    h.step();
    assert.equal(h.counts().breakers['data-stale'].trips, 3, 'from closed it is');
  });

  it('counts() changes nothing, never throws, and gives finite numbers with a broken clock', () => {
    const { w, h } = calm();
    const c = h.counts();
    h.event(event('chain-429'));
    assert.equal(c.events['chain-429'], 0, 'an answer given does not change afterwards');
    PULSE['data-stale'](w, h);
    h.step();
    run(w, h, 5_000);
    const good = h.counts();
    for (const break_ of [() => { w.failing.add('mono'); }, () => { w.failing.clear(); w.mono = Number.NaN; }]) {
      break_();
      const b = h.counts();
      frozenDeep(b);
      for (const k of KEYS) {
        const { trips, openMs, quietMs } = b.breakers[k];
        assert.ok([trips, openMs, quietMs].every((n) => Number.isFinite(n) && n >= 0), k);
        assert.equal(trips, good.breakers[k].trips);
      }
    }
  });
});

const CLEAR_STATE: EntryState = {
  now: W0,
  kill: false,
  haltReasons: [],
  haltClearedAt: null,
  paused: false,
  dailyStop: false,
  entriesStopped: false,
  equityKnown: true,
  equityJumpPending: false,
  modes: { crowdflow: 'paper', momentum: 'paper', launch: 'off' },
  breakers: [],
  strategyPausedUntil: {},
  strategyOffUntil: {},
  tokenCooldownUntil: new Map(),
  bannedMints: new Set(),
  blockedCreators: new Set(),
  activeMints: new Set(),
  entriesToday: 0,
  entriesPerDay: 8,
  activePositions: 0,
  maxPositions: 4,
};
const ENTRY: EntryCheck = { strategy: 'crowdflow', mode: 'paper', mint: 'MintA', venue: 'pumpswap', creator: 'CreatorA' };
