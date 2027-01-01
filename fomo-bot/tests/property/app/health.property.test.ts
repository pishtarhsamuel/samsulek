// Property tests of app/health.ts (step 3h-2, PHASE3_DESIGN s.21.4, s.21.12; RISK_POLICY s.7 and s.8). Written before the
// code (D14). Any events in any order, sources that turn bad, throw or lie, clocks that stop, jump and go back:
// 1. no P3 or P4 outcome and no missing audit changes one answer of breakers(), one line of the change log, one voided
//    venue or one breaker's counts (C49; P: a background result counted);
// 2. the real entryBlocks takes every answer: each `until` is null or a time, each name and scope is known, and every open
//    or quiet breaker refuses exactly the entries of its scope (P: an `until` that throws or lets an entry through);
// 3. breakers() never throws, and after bad evidence no answer within the breaker's clearMs + 300,000 ms lacks it, nor
//    shows it quiet within its clearMs (P: evidence lost, a time counted from the wrong moment). An answer that shows a
//    breaker open is evidence itself: RISK_POLICY s.7's five minutes run after it;
// 4. DECODE equals a reference that looks back over every tick, at any mix of ticks, legs, marker notes (P145), baselines
//    and outages.
// What a failed refresh answers (`{DATA_STALE, all, null}` and nothing of the others) refuses every entry, so 3 takes it
// for that one call. Readings R210 to R213, R221 and R222 of the unit tests are used here, each where it is named.
//
// Reading R225 (s.21.4 says only "a clock that goes back keeps it open"): after a jump back a breaker that is open stays
// at least clearMs + 300,000 ms from the next look on; one that a look has already seen quiet or gone may stay so.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createHealth, type BreakerKey, type Health } from '../../../src/app/health.ts';
import type { LoopName } from '../../../src/app/loops.ts';
import { VERDICT_ACTIONS, type TimeVerdict } from '../../../src/app/time-guard.ts';
import { FEATURES, classifyFailure, type ReadOutcome } from '../../../src/chain/client.ts';
import { METHOD_TABLE, type ReadMethod } from '../../../src/chain/limits.ts';
import type { StreamState } from '../../../src/chain/ws.ts';
import { isMillis } from '../../../src/core/time.ts';
import { bps } from '../../../src/core/units.ts';
import { createFomoSignal, type AuditResult, type Baselines, type FomoSignal } from '../../../src/fomo/anchors.ts';
import { entryBlocks, type BlockReason, type BreakerState, type EntryCheck, type EntryState } from '../../../src/risk/blocks.ts';
import {
  CLEAR, CLOSED, EVENT_CODES, FAILURES, FEED, KEYS, M0, OPEN, QUIET, W0, calm, counts, event, frozenDeep, goodWorld, keyOf, outcome, sourcesOf,
  type At, type Source, type World,
} from '../../unit/app/health-fixtures.ts';

const VENUES = ['pump-curve', 'pumpswap'] as const;
const METHODS = Object.keys(METHOD_TABLE) as ReadMethod[];
const HOUR = 3_600_000;

// ---------------------------------------------------------------- what can happen

type Ev =
  | { readonly do: 'pass'; readonly ms: number }
  | { readonly do: 'step' }
  | { readonly do: 'ask' }
  | { readonly do: 'outcome'; readonly o: ReadOutcome; readonly n: number }
  | { readonly do: 'event'; readonly code: (typeof EVENT_CODES)[number]; readonly method: boolean }
  | { readonly do: 'clusterOk' }
  | { readonly do: 'tick'; readonly live: boolean; readonly known: boolean; readonly pump: number; readonly pumpswap: number; readonly over: number }
  | { readonly do: 'signal'; readonly open: boolean }
  | { readonly do: 'threw'; readonly loop: LoopName }
  | { readonly do: 'note'; readonly kind: 'deploy' | 'layout' | 'builder' | 'sell'; readonly venue: (typeof VENUES)[number] }
  | { readonly do: 'neutral'; readonly n: number }
  | { readonly do: 'world'; readonly set: Partial<World> }
  | { readonly do: 'green'; readonly venue: (typeof VENUES)[number]; readonly to: 'green' | 'not-green' }
  | { readonly do: 'fail'; readonly source: Source; readonly on: boolean }
  | { readonly do: 'heal' }
  | { readonly do: 'mono'; readonly to: number | null } // null: throws; else added to it, NaN included
  | { readonly do: 'wall'; readonly to: number };

const passes = fc.record({ do: fc.constant('pass' as const), ms: fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 5_000 }) }, { weight: 3, arbitrary: fc.integer({ min: 5_000, max: 400_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 400_000, max: 2 * HOUR }) }, { weight: 2, arbitrary: fc.constantFrom(1, 999, 59_999, 60_000, 119_999, 120_000, 299_999, 300_000, 599_999, 600_000, 1_799_999, 1_800_000) }) });
const fronts: fc.Arbitrary<Ev> = fc.record({
  do: fc.constant('outcome' as const),
  n: fc.integer({ min: 1, max: 6 }),
  o: fc.record({ method: fc.constantFrom(...METHODS), feature: fc.constantFrom(...FEATURES), priority: fc.constantFrom('P0', 'P1', 'P2'), failure: fc.option(fc.constantFrom(...FAILURES), { freq: 2 }), bytes: fc.nat(10_000) }),
});
const backs: fc.Arbitrary<ReadOutcome> = fc.record({ method: fc.constantFrom(...METHODS), feature: fc.constantFrom(...FEATURES), priority: fc.constantFrom('P3', 'P4'), failure: fc.option(fc.constantFrom(...FAILURES), { freq: 4 }), bytes: fc.nat(10_000) });
const times: fc.Arbitrary<At> = fc.oneof({ weight: 4, arbitrary: fc.constant('now' as const) }, { weight: 1, arbitrary: fc.constantFrom<At>(null, Number.NaN, 0, Number.POSITIVE_INFINITY, M0) });
const worlds: fc.Arbitrary<Partial<World>> = fc.oneof(
  fc.record({ state: fc.oneof({ weight: 3, arbitrary: fc.constant<StreamState>('live') }, { weight: 1, arbitrary: fc.constantFrom<StreamState>('idle', 'connecting', 'subscribing', 'backoff', 'stopped') }) }),
  fc.record({ lastSlotAt: times }),
  fc.record({ told: fc.oneof({ weight: 3, arbitrary: fc.constant('tip' as const) }, { weight: 2, arbitrary: fc.constantFrom<World['told']>(null, FEED - 150n, FEED - 151n, FEED + 150n, FEED + 151n) }) }),
  fc.record({ tick: times }),
  fc.record({ health: times }),
  fc.record({ slot: fc.option(fc.constant<bigint>(FEED), { freq: 3 }) }),
  fc.record({ due: fc.boolean() }),
  fc.record({ verdict: fc.oneof({ weight: 2, arbitrary: fc.constant<TimeVerdict>('trusted') }, { weight: 1, arbitrary: fc.constantFrom(...(Object.keys(VERDICT_ACTIONS) as TimeVerdict[])) }) }),
  fc.record({ positions: fc.constantFrom(null, 0, 3) }),
);
/** Unknown events of one tick: one opens VENUE_CHANGED (P143), so most ticks have none. */
const events = fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 3 }) });
/** What the bot meets when its parts work: no source throws, no clock lies. */
const plain: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 8, arbitrary: passes },
  { weight: 4, arbitrary: fc.constantFrom<Ev>({ do: 'step' }, { do: 'ask' }) },
  { weight: 4, arbitrary: fronts },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('event' as const), code: fc.oneof(fc.constantFrom(...EVENT_CODES), fc.constantFrom('chain-blocked' as const, 'chain-unblocked' as const, 'chain-our-bug' as const)), method: fc.boolean() }) },
  { weight: 3, arbitrary: fc.constant<Ev>({ do: 'clusterOk' }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant('tick' as const), live: fc.oneof(fc.constant(true), fc.boolean()), known: fc.oneof(fc.constant(true), fc.boolean()), pump: events, pumpswap: events, over: fc.constantFrom(0, 1, 90) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('signal' as const), open: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('threw' as const), loop: fc.constantFrom<LoopName>('tick', 'health', 'p0', 'p3') }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('note' as const), kind: fc.constantFrom('deploy' as const, 'layout' as const, 'builder' as const, 'sell' as const), venue: fc.constantFrom(...VENUES) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('neutral' as const), n: fc.nat(4) }) },
  { weight: 6, arbitrary: fc.record({ do: fc.constant('world' as const), set: worlds }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('green' as const), venue: fc.constantFrom(...VENUES), to: fc.constantFrom('green' as const, 'not-green' as const) }) },
);
const SOURCES: readonly Source[] = ['mono', 'clock', 'verdict', 'stats', 'recycle', 'currentSlot', 'clusterDue', 'selfTest', 'voidVenue', 'beats', 'openPositions', 'latch', 'alerts', 'log'];
/** And everything that can go wrong with the parts themselves. */
const hostile: fc.Arbitrary<Ev> = fc.oneof(
  { weight: 12, arbitrary: plain },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('fail' as const), source: fc.constantFrom(...SOURCES), on: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant<Ev>({ do: 'heal' }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('mono' as const), to: fc.constantFrom(null, Number.NaN, Number.POSITIVE_INFINITY, -1, -10_000, -700_000, 0.5) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('wall' as const), to: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, -1e15, 1e300, -HOUR, HOUR, 0.25) }) },
);

/** The world's clock beside what it reads: a broken reading is set back to this one by 'heal'. */
interface Run {
  readonly w: World;
  readonly h: Health;
  real: { mono: number; wall: number };
}
const begin = (from: 'start' | 'calm'): Run => {
  if (from === 'calm') {
    const { w, h } = calm();
    return { w, h, real: { mono: w.mono, wall: w.wall } };
  }
  const w = goodWorld();
  return { w, h: createHealth(sourcesOf(w)), real: { mono: w.mono, wall: w.wall } };
};

function play(r: Run, e: Ev): readonly BreakerState[] | null {
  const { w, h } = r;
  switch (e.do) {
    case 'pass':
      r.real = { mono: r.real.mono + e.ms, wall: r.real.wall + e.ms };
      w.pass(e.ms);
      return null;
    case 'step':
      h.step();
      return null;
    case 'ask':
      return h.breakers();
    case 'outcome':
      for (let i = 0; i < e.n; i += 1) {
        h.outcomes.outcome(e.o);
      }
      return null;
    case 'event':
      h.event(event(e.code, e.method ? 'getSlot' : undefined));
      return null;
    case 'clusterOk':
      h.clusterOk();
      return null;
    case 'tick':
      h.ingested(counts({ pump: e.pump, pumpswap: e.pumpswap, notes: e.over, over: e.over }), e.live, e.known);
      return null;
    case 'signal':
      h.signal(e.open ? OPEN : CLOSED);
      return null;
    case 'threw':
      h.threw(e.loop);
      return null;
    case 'note':
      if (e.kind === 'deploy') {
        h.notes.deployChanged(e.venue, 'pump-fees');
      } else if (e.kind === 'layout') {
        h.notes.layoutNewer(e.venue);
      } else if (e.kind === 'builder') {
        h.notes.builderSuspect(e.venue);
      } else {
        h.notes.sellDisabled('pumpswap');
      }
      return null;
    case 'neutral':
      [(): void => h.reported('stream'), (): void => h.reported('http'), (): void => h.entryRefusal('token-expired'), (): void => h.entryRefusal('money-check-stale'), (): void => void h.counts()][e.n]?.();
      return null;
    case 'world':
      Object.assign(w, e.set);
      return null;
    case 'green':
      w.green[e.venue] = e.to;
      return null;
    case 'fail':
      if (e.on) {
        w.failing.add(e.source);
      } else {
        w.failing.delete(e.source);
      }
      return null;
    case 'heal':
      w.failing.clear();
      Object.assign(w, r.real);
      return null;
    case 'mono':
      if (e.to === null) {
        w.failing.add('mono');
      } else {
        w.mono += e.to;
        r.real = Number.isFinite(w.mono) ? { ...r.real, mono: w.mono } : r.real;
      }
      return null;
    case 'wall':
      w.wall += e.to;
      return null;
  }
}

// ---------------------------------------------------------------- 1. the background

describe('1. nothing in the background moves a breaker (C49)', () => {
  it('two healths with the same history, one of them with P3 and P4 outcomes of every kind in between: the same answers', () => {
    let opened = 0;
    fc.assert(
      fc.property(fc.constantFrom('start' as const, 'calm' as const), fc.array(fc.tuple(plain, fc.array(backs, { maxLength: 8 })), { minLength: 5, maxLength: 60 }), (from, events) => {
        const a = begin(from);
        const b = begin(from);
        for (const [e, background] of events) {
          play(a, e);
          play(b, e);
          for (const o of background) {
            b.h.outcomes.outcome(o);
          }
          const want = a.h.breakers();
          assert.deepEqual(b.h.breakers(), want);
          opened += want.length;
        }
        assert.deepEqual(b.w.log, a.w.log);
        assert.deepEqual(b.w.voided, a.w.voided);
        assert.deepEqual(b.h.counts(), a.h.counts());
        const bug = events.some(([, l]) => l.some((o) => o.failure?.kind === 'our-bug'));
        assert.equal(b.w.latched.length > 0, bug || a.w.latched.length > 0, "'our-bug' is the latch at any priority (C6), and only the latch");
      }),
      { numRuns: 300 },
    );
    assert.ok(opened > 0, 'the runs did open breakers');
  });

  it('a missing audit: the real FOMO signal with every audit there and with any of them missing gives the same answers', () => {
    const baselines: Baselines = { markerPerMin: 240, decodeShareBps: bps(10_000), signerRatioBps: bps(10_000), feeRatioBps: bps(10_000), hoursOfReadings: 48, ready: true };
    const good: AuditResult = { signerRatioBps: bps(10_000), feeRatioBps: bps(10_000), stream: { coverageBps: bps(10_000) } as AuditResult['stream'] };
    /** The signal as it will be once C110 is done: without the one reason that is always there today. */
    const later = (s: FomoSignal): FomoSignal => {
      const reasons = s.reasons.filter((x) => x !== 'drops-unmeasured');
      return { ...s, reasons, open: reasons.length > 0 };
    };
    let closed = 0;
    let open = 0;
    fc.assert(
      fc.property(fc.array(fc.record({ missing: fc.boolean(), notes: fc.oneof({ weight: 2, arbitrary: fc.constant(480) }, { weight: 1, arbitrary: fc.constant(0) }), live: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }) }), { minLength: 10, maxLength: 120 }), (cycles) => {
        const a = calm();
        const b = calm();
        const signals = [createFomoSignal(), createFomoSignal()] as const;
        for (const { missing, notes, live } of cycles) {
          for (const [i, { w, h }] of [a, b].entries()) {
            w.pass(120_000);
            const audit = i === 1 && missing ? null : good;
            h.signal(later((signals[i] as (typeof signals)[0]).step({ monoMs: w.mono, streamLive: live, markerNotes: notes, logsMissingSince: null, baselines, audit })));
            if (i === 1 && missing) {
              h.outcomes.outcome(outcome({ kind: 'denied', reason: 'shed', retryAtMs: 1 }, 'P3', 'getSignaturesForAddress', 'audit'));
            }
          }
          const want = a.h.breakers();
          assert.deepEqual(b.h.breakers(), want);
          if (want.some((x) => x.name === 'FOMO_SIGNAL' && x.until === null)) {
            open += 1;
          } else {
            closed += 1;
          }
        }
      }),
      { numRuns: 60 },
    );
    assert.ok(closed > 0 && open > 0, `both were met: ${closed} closed, ${open} open`);
  });
});

// ---------------------------------------------------------------- 2. entryBlocks

const CLEAR_STATE: Omit<EntryState, 'now' | 'breakers'> = {
  kill: false,
  haltReasons: [],
  haltClearedAt: null,
  paused: false,
  dailyStop: false,
  entriesStopped: false,
  equityKnown: true,
  equityJumpPending: false,
  modes: { crowdflow: 'paper', momentum: 'paper', launch: 'paper' },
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

describe('2. the real entryBlocks takes every answer', () => {
  it('every until is null or a time, frozen, in order; each breaker refuses the entries of its scope and no others', () => {
    fc.assert(
      fc.property(fc.constantFrom('start' as const, 'calm' as const), fc.array(hostile, { minLength: 1, maxLength: 80 }), (from, events) => {
        const r = begin(from);
        for (const e of events) {
          play(r, e);
          const list = r.h.breakers();
          frozenDeep(list);
          const keys = list.map(keyOf); // each name and scope is one of s.21.4's
          assert.deepEqual(keys, KEYS.filter((k) => keys.includes(k)), 'in order, each once');
          for (const b of list) {
            assert.ok(b.until === null || isMillis(b.until), `${b.name}: ${String(b.until)}`);
          }
          const now = isMillis(r.w.wall) ? r.w.wall : W0;
          for (const strategy of ['crowdflow', 'momentum', 'launch'] as const) {
            for (const venue of VENUES) {
              const entry: EntryCheck = { strategy, mode: 'paper', mint: 'MintA', venue, creator: 'CreatorA' };
              const reasons = entryBlocks({ ...CLEAR_STATE, now, breakers: list }, entry);
              const want = new Set<BlockReason>();
              for (const b of list) {
                const mine = b.scope.kind === 'all' || (b.scope.kind === 'strategy' && strategy === 'crowdflow') || (b.scope.kind === 'venue' && b.scope.venue === venue);
                if (mine && (b.until === null || now < b.until)) {
                  want.add(`breaker:${b.name.toLowerCase() as Lowercase<BreakerState['name']>}`);
                }
              }
              assert.deepEqual(reasons, [...want]);
              if (now === r.w.wall && list.some((b) => b.scope.kind === 'all')) {
                assert.ok(reasons.length > 0, 'a breaker for all refuses every entry, quiet or open');
              }
            }
          }
        }
      }),
      { numRuns: 400 },
    );
  });
});

// ---------------------------------------------------------------- 3. bad evidence holds

/**
 * The least that must hold, by s.21.4's table alone: per breaker the last moment its evidence was certainly bad. It follows
 * the refreshes (step and breakers) of the run, not the code's own idea of them.
 */
function model(from: 'start' | 'calm'): {
  before(r: Run, e: Ev): void;
  after(r: Run, e: Ev, answer: readonly BreakerState[] | null): void;
  /** Each breaker that must still be there, with the last moment it was bad. */
  bad(): ReadonlyMap<BreakerKey, number>;
  /** A look has seen its open time end: only a clock gone back could make it open again, and it need not (R225). */
  ended(key: BreakerKey): boolean;
} {
  const at = new Map<BreakerKey, number>();
  const quiet = new Set<BreakerKey>();
  /** Told while the clock was unreadable: it counts from the first readable refresh (R212). */
  const waiting = new Set<BreakerKey>();
  const results: { readonly at: number; readonly failed: boolean }[] = [];
  const unknown = { 'pump-curve': [] as number[], pumpswap: [] as number[] };
  const deployed = new Set<BreakerKey>();
  let blocked = false;
  let wrongCluster = false;
  // calm() has made its check and shown a closed signal; at the start neither came yet, and the five run from M0 (s.21.5)
  let clusterGood = from === 'calm';
  let open = from === 'start';
  if (from === 'start') {
    for (const key of ['data-stale', 'fomo-signal', 'rpc-errors', 'cluster', 'clock'] as const) {
      at.set(key, M0);
    }
  }

  const readable = (w: World): boolean => !w.failing.has('mono') && Number.isFinite(w.mono);
  const put = (w: World, key: BreakerKey): void => {
    if (readable(w)) {
      at.set(key, w.mono); // the last moment told, not the largest: a clock that went back counts from where it is
      quiet.delete(key);
    } else {
      waiting.add(key);
    }
  };
  /** Certainly still open at this time: a touch counts. */
  const isOpen = (key: BreakerKey, now: number): boolean => {
    const t = at.get(key);
    return t !== undefined && !quiet.has(key) && now - t < CLEAR[key];
  };
  /**
   * A look at a readable time (R225). A trip sets badAt to now even when now is earlier, and the model cannot see every
   * trip: evidence from later than now counts from now. What a look has seen run its whole time is over. While the clock
   * only goes forward this changes nothing that is asked for.
   */
  const settle = (now: number): void => {
    for (const [key, t] of at) {
      if (t > now) {
        at.set(key, now);
      }
      if (now - t >= CLEAR[key]) {
        quiet.add(key);
      }
      if (now - t >= CLEAR[key] + QUIET) {
        at.delete(key);
      }
    }
  };
  const notFresh = (v: At, now: number): boolean => v !== 'now' && (v === null || !Number.isFinite(v) || v > now || now - v >= 5_000);

  /** What one refresh that went well saw. */
  const refresh = (w: World): void => {
    const now = w.mono;
    for (const key of waiting) {
      put(w, key);
    }
    waiting.clear();
    const isApart = w.told === null || (w.told !== 'tip' && (FEED - w.told > 150n || w.told - FEED > 150n));
    if (w.state !== 'live' || w.slot === null || isApart || notFresh(w.lastSlotAt, now) || notFresh(w.tick, now) || notFresh(w.health, now)) {
      put(w, 'data-stale');
    }
    const inWindow = results.filter((r) => r.at > now - 120_000 && r.at <= now);
    if (inWindow.filter((r) => r.failed).length * 5 > inWindow.length && results.every((r) => r.at <= now)) {
      put(w, 'rpc-errors');
    }
    if (blocked) {
      put(w, 'provider-blocked');
    }
    if (!clusterGood || wrongCluster) {
      put(w, 'cluster');
    }
    if (open) {
      put(w, 'fomo-signal');
    }
    if (w.failing.has('verdict') || w.failing.has('clock') || VERDICT_ACTIONS[w.verdict] !== 'none') {
      put(w, 'clock');
    }
    for (const v of VENUES) {
      const key = `venue-changed:${v}` as const;
      if (deployed.has(key) || unknown[v].filter((t) => t > now - 600_000 && t <= now).length >= 1 || (isOpen(key, now) && w.green[v] !== 'green')) {
        put(w, key);
      }
    }
  };
  /** The sources that make a whole refresh fail; the others are sinks, or CLOCK's own. */
  const fails = (w: World): boolean => !readable(w) || (['stats', 'currentSlot', 'clusterDue', 'selfTest', 'beats', 'voidVenue', 'log', 'latch', 'alerts', 'recycle'] as const).some((s) => w.failing.has(s));

  return {
    bad: () => at,
    ended: (key) => quiet.has(key),
    before: (r, e) => {
      const { w } = r;
      if (e.do === 'outcome') {
        const { failure } = e.o;
        const c = failure === null ? null : classifyFailure(failure, e.o);
        const denial = failure?.kind === 'denied';
        const failed = c === 'RPC_ERRORS' && (!denial || e.o.priority === 'P0');
        for (let i = 0; i < e.n; i += 1) {
          if ((c === null || c === 'DATA_STALE' || failed) && readable(w)) {
            results.push({ at: w.mono, failed });
          }
        }
        if (c === 'DATA_STALE') {
          put(w, 'data-stale');
        }
        if (failed && (denial || (readable(w) && isOpen('rpc-errors', w.mono)))) {
          put(w, 'rpc-errors');
        }
      } else if (e.do === 'event') {
        if (e.code === 'chain-blocked') {
          blocked = true;
          put(w, 'provider-blocked');
        } else if (e.code === 'chain-unblocked') {
          if (blocked) {
            put(w, 'provider-blocked'); // R210: bad until this call
          }
          blocked = false;
          clusterGood = false;
          put(w, 'cluster');
        } else if (e.code === 'chain-wrong-cluster') {
          wrongCluster = true;
          put(w, 'cluster');
        } else if (e.code === 'chain-our-bug' && !e.method) {
          put(w, 'data-stale');
        }
      } else if (e.do === 'clusterOk') {
        if (!clusterGood) {
          put(w, 'cluster');
        }
        clusterGood = true;
      } else if (e.do === 'tick') {
        if (!e.live || !e.known) {
          put(w, 'data-stale');
        }
        for (const v of VENUES) {
          for (let i = 0; i < (v === 'pumpswap' ? e.pumpswap : e.pump); i += 1) {
            if (readable(w)) {
              unknown[v].push(w.mono);
            }
          }
        }
      } else if (e.do === 'signal') {
        if (e.open || open) {
          put(w, 'fomo-signal');
        }
        open = e.open;
      } else if (e.do === 'threw') {
        put(w, 'data-stale');
      } else if (e.do === 'note' && e.kind !== 'sell') {
        put(w, `venue-changed:${e.venue}`);
        if (e.kind === 'deploy') {
          deployed.add(`venue-changed:${e.venue}`);
        }
      }
    },
    after: (r, e, answer) => {
      const { w } = r;
      if (e.do !== 'step' && e.do !== 'ask') {
        return;
      }
      if (readable(w)) {
        settle(w.mono);
      }
      if (fails(w)) {
        // it may still have looked before (or without) reaching the part that fails: what waited for a clock counts from here at
        // the earliest (found 2026-12-23 by a random run: a failing latch and nothing to latch)
        if (readable(w)) {
          for (const key of waiting) {
            put(w, key);
          }
          waiting.clear();
        }
        // whether this refresh failed is the code's business: what its answer says open is evidence for later (s.7)
        for (const b of answer ?? []) {
          if (b.until === null) {
            const key = keyOf(b);
            if (readable(w)) {
              const known = at.get(key);
              at.set(key, Math.max(known ?? Number.NEGATIVE_INFINITY, w.mono - CLEAR[key]));
            } else {
              waiting.add(key); // R211
            }
          }
        }
        return;
      }
      refresh(w);
    },
  };
}

describe('3. bad evidence holds (RISK_POLICY s.7 and s.8)', () => {
  const holds = (gen: fc.Arbitrary<Ev>, numRuns: number): Map<BreakerKey, number> => {
    /** Per breaker, how often an answer was held to it. */
    const met = new Map<BreakerKey, number>();
    fc.assert(
      fc.property(fc.constantFrom('start' as const, 'calm' as const), fc.array(gen, { minLength: 1, maxLength: 100 }), (from, events) => {
        const r = begin(from);
        const m = model(from);
        for (const e of [...events, { do: 'ask' } as const]) {
          m.before(r, e);
          const answer = play(r, e); // never a throw
          m.after(r, e, answer);
          if (answer === null) {
            continue;
          }
          const has = new Map(answer.map((b) => [keyOf(b), b.until]));
          if (!Number.isFinite(r.w.mono) || r.w.failing.has('mono')) {
            assert.deepEqual([...has], [['data-stale', null]]);
            continue;
          }
          const fallback = r.w.failing.size > 0 && has.get('data-stale') === null;
          for (const [key, badAt] of m.bad()) {
            const age = r.w.mono - badAt;
            if (age < CLEAR[key] + QUIET && !fallback) {
              assert.ok(has.has(key), `${key}: bad ${age} ms ago, and not there`);
              met.set(key, (met.get(key) ?? 0) + 1);
              if (age < CLEAR[key] && !m.ended(key)) {
                assert.equal(has.get(key), null, `${key}: bad ${age} ms ago, and not open`);
              }
            }
          }
        }
      }),
      { numRuns },
    );
    return met;
  };

  it('with parts that work: no answer lacks a breaker within clearMs + 300,000 ms of its evidence, or shows it quiet within clearMs', () => {
    const met = holds(plain, 800);
    assert.deepEqual([...met.keys()].sort(), KEYS.filter((k) => k !== 'decode').sort(), 'every breaker but DECODE (4.) was met');
  });

  it('with sources and sinks that throw, and clocks that stop, lie and go back', () => {
    const met = holds(hostile, 1_200);
    assert.deepEqual([...met.keys()].sort(), KEYS.filter((k) => k !== 'decode').sort());
  });
});

// ---------------------------------------------------------------- 4. DECODE

describe('4. DECODE against a reference that looks back over every tick (s.21.4, P145; R221, R222)', () => {
  const TICK = 250;
  /** `notes`: the marker notes of a tick; 20 to a leg are just enough legs, 21 too few. */
  type Block = { readonly len: number; readonly live: boolean; readonly legs: number; readonly missed: number; readonly notes: number; readonly base: number | null | undefined };
  const block = (max: number): fc.Arbitrary<Block> =>
    fc.record({ len: fc.integer({ min: 1, max }), live: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }), legs: fc.constantFrom(0, 1, 3, 7), missed: fc.constantFrom(0, 0, 1, 2, 3), notes: fc.constantFrom(0, 0, 1, 5, 20, 21, 150), base: fc.constantFrom(undefined, undefined, undefined, null, 10_000, 9_000, 2_000, 1_000) });
  /** Looks of 10 s with every leg decoded: 1,800,000 ms of them end the open time, 300,000 more the quiet one. */
  const good = (len: number): Block => ({ len, live: true, legs: 3, missed: 0, notes: 5, base: 10_000 });
  const none = (len: number): Block => ({ len, live: true, legs: 3, missed: 3, notes: 5, base: 10_000 });
  const silent = (len: number): Block => ({ len, live: true, legs: 0, missed: 0, notes: 5, base: 10_000 });
  /** Anything, a long good stretch (random blocks alone hardly ever reach the quiet time), then anything again. */
  const blocks = fc
    .tuple(fc.array(block(40), { minLength: 3, maxLength: 10 }), fc.integer({ min: 150, max: 300 }), fc.array(block(20), { minLength: 0, maxLength: 8 }))
    .map(([before, len, after]): readonly Block[] => [...before, good(len), ...after]);
  /** Open, quiet, open again from quiet, quiet, closed: whatever the seed. */
  const whole: readonly Block[] = [good(70), none(30), good(250), none(40), good(300)];
  /** The same by trades that are no longer recognised (P145). */
  const unseen: readonly Block[] = [good(70), silent(70), good(280), silent(80), good(320)];

  it('the same answer at every look, over up to 2.5 hours of ticks', () => {
    const seen = { open: 0, quiet: 0, closed: 0, byNotes: 0 };
    fc.assert(
      fc.property(blocks, (plan) => {
        const w = goodWorld();
        const h = createHealth(sourcesOf(w));
        h.decodeBaseline(bps(10_000));
        let base: number | null = 10_000;
        let ticks: { readonly at: number; readonly live: number; readonly legs: number; readonly decoded: number; readonly notes: number }[] = [];
        let first = true;
        let badAt: number | null = null;
        let was: 'open' | 'quiet' | 'closed' = 'closed';
        for (const b of plan) {
          if (b.base !== undefined) {
            base = b.base;
            h.decodeBaseline(base === null ? null : bps(base));
          }
          for (let i = 0; i < b.len; i += 1) {
            // 10 s of ticks; looked at after the last one, where a window in buckets of 10 s holds the same ticks (R221)
            for (let k = 0; k < 40; k += 1) {
              if (!first) {
                w.pass(TICK); // the first tick is at M0 itself: no time is behind it
              }
              const decoded = Math.max(0, b.legs - b.missed);
              ticks.push({ at: w.mono, live: b.live && !first ? TICK : 0, legs: b.legs, decoded, notes: b.notes });
              first = false;
              h.ingested(counts({ legs: b.legs, decoded, notes: b.notes }), b.live, true);
            }
            const now = w.mono;
            ticks = ticks.filter((t) => t.at > now - 600_000);
            const sum = (f: (t: (typeof ticks)[number]) => number): number => ticks.reduce((a, t) => a + f(t), 0);
            const legs = sum((t) => t.legs);
            const notes = sum((t) => t.notes);
            const could = now - M0 >= 600_000 && sum((t) => t.live) * 10_000 >= 7_500 * 600_000 && base !== null;
            const unread = could && legs >= 1 && base !== null && sum((t) => t.decoded) * 10_000 <= (base - 2_000) * legs;
            const unrecognised = could && notes >= 100 && legs * 100 < 5 * notes;
            const judged = could && (legs >= 1 || notes >= 100);
            const low = unread || unrecognised;
            seen.byNotes += unrecognised && !unread ? 1 : 0;
            if (low || (!judged && was === 'open')) {
              badAt = now;
            }
            const age: number = badAt === null ? Number.POSITIVE_INFINITY : now - badAt;
            was = age < CLEAR.decode ? 'open' : age < CLEAR.decode + QUIET ? 'quiet' : 'closed';
            const got = h.breakers().find((x) => x.name === 'DECODE');
            seen[was] += 1;
            assert.deepEqual(got === undefined ? 'closed' : got.until, was === 'open' ? null : was === 'closed' ? 'closed' : w.wall + CLEAR.decode + QUIET - age, `${now - M0} ms on: ${was}`);
          }
        }
      }),
      { numRuns: 40, examples: [[whole], [unseen]] },
    );
    assert.ok(seen.open > 0 && seen.quiet > 0 && seen.closed > 0 && seen.byNotes > 0, JSON.stringify(seen));
  });
});
