// The breakers the data plane computes (PHASE3_DESIGN s.21.4, step 3h-2; RISK_POLICY s.7 and s.8): one rule for all.
// A breaker is a cell with `badAt`, the last time its evidence was bad, and `clearMs`:
// - open (until null) while its evidence is bad, or was within clearMs;
// - then quiet for 5 minutes (`until`, by the wall clock; null when that clock cannot be read);
// - then absent. A trip sets badAt whatever the cell shows; a touch only while it is open.
// breakers() reads the live sources itself (the beats, the stream, the slot, the time guard's verdict: C13), so nothing
// waits for the next health step, and a process that froze or slept refuses entries at its first call. It never throws:
// when it cannot tell, the answer is DATA_STALE for everything. Exits never ask it (s.21.5).
// Only P0 to P2 reads are evidence (C49); the audit reaches FOMO_SIGNAL only. Numbers and fixed codes only (D13).
import type { ChainEvent, ChainEventCode, ChainEvents } from '../chain/events.ts';
import type { OutcomeSink, ReadOutcome } from '../chain/client.ts';
import type { StreamClient } from '../chain/ws.ts';
import type { MonoClock } from '../core/clock.ts';
import { isMillis } from '../core/time.ts';
import type { Bps } from '../core/units.ts';
import type { FomoSignal } from '../fomo/anchors.ts';
import type { IngestCounts } from '../ingest/notes.ts';
import { BREAKER_NAMES, type BreakerName, type BreakerScope, type BreakerState } from '../risk/blocks.ts';
import type { Venue } from '../risk/plan.ts';
import type { DeployNotes } from '../safety/deploy.ts';
import type { ProbeNotes, ProbeVenue } from '../safety/probe.ts';
import type { VenueNotes } from '../safety/vet.ts';
import type { BreakerSource } from './approve-tx.ts';
import { createChainHealth, isOurBug } from './chain-health.ts';
import type { AlertSink, EntryLatch } from './faults.ts';
import type { LoopName } from './loops.ts';
import type { Clock, SlotChannel, SlotFeed } from './slots.ts';
import type { VerdictGuard } from './time-guard.ts';

export const HEALTH_RULES = Object.freeze({
  /** RISK_POLICY s.7: after a breaker closes, entries wait this long. */
  quietMs: 300_000,
  staleSlotMs: 5_000,
  beatMs: 5_000,
  dataClearMs: 60_000,
  rpcClearMs: 300_000,
  venueClearMs: 1_800_000,
  decodeClearMs: 1_800_000,
  decodeWindowMs: 600_000,
  /** The share of the window the stream must have been live for the decode rate to be judged. */
  decodeLiveBps: 7_500,
  decodeBelowBps: 2_000,
  clusterOverdueMs: 600_000,
  venueEvents: 5,
  venueWindowMs: 600_000,
});

export interface HealthLog {
  /** Codes only. */
  change(c: { readonly breaker: BreakerName; readonly venue: ProbeVenue | null; readonly to: 'open' | 'quiet' | 'closed'; readonly why: string }): void;
}

export interface HealthSources {
  readonly mono: MonoClock;
  readonly clock: Clock;
  readonly guard: VerdictGuard;
  readonly stream: Pick<StreamClient, 'stats' | 'recycle'>;
  readonly slots: Pick<SlotFeed, 'currentSlot'>;
  /** ReadClient.needsClusterCheck. */
  clusterDue(): boolean;
  selfTest(v: ProbeVenue): 'green' | 'not-green';
  voidVenue(v: Venue): void;
  beats(): { readonly tick: number | null; readonly health: number | null };
  /** null or a throw: treated as "some are open". */
  openPositions(): number | null;
  readonly latch: Pick<EntryLatch, 'set'>;
  readonly alerts: AlertSink;
  readonly log: HealthLog;
}

export type BreakerKey =
  | 'data-stale'
  | 'fomo-signal'
  | 'decode'
  | 'rpc-errors'
  | 'provider-blocked'
  | 'cluster'
  | 'venue-changed:pump-curve'
  | 'venue-changed:pumpswap'
  | 'clock';

export interface HealthCounts {
  readonly events: Readonly<Record<ChainEventCode, number>>;
  readonly breakers: Readonly<
    Record<
      BreakerKey,
      {
        /** From closed to open, the start's too; opening again while quiet is not a new one. */
        readonly trips: number;
        readonly openMs: number;
        readonly quietMs: number;
      }
    >
  >;
}

export interface Health extends BreakerSource, ChainEvents {
  readonly outcomes: OutcomeSink;
  readonly notes: VenueNotes & DeployNotes & ProbeNotes;
  /** Each slot report, before the feed gets it. */
  reported(c: SlotChannel): void;
  /** A verifyCluster that answered mainnet-beta. */
  clusterOk(): void;
  /** Each tick's counts; a tick that saw no live stream or no feed slot trips DATA_STALE by itself (P132, P140). */
  ingested(c: IngestCounts, streamLive: boolean, feedKnown: boolean): void;
  decodeBaseline(b: Bps | null): void;
  signal(s: FomoSignal): void;
  threw(l: LoopName): void;
  entryRefusal(k: 'token-expired' | 'money-check-stale'): void;
  step(): void;
  counts(): HealthCounts;
}

const R = HEALTH_RULES;

const EVENT_CODES: Readonly<Record<ChainEventCode, true>> = Object.freeze({
  'chain-429': true,
  'chain-blocked': true,
  'chain-unblocked': true,
  'chain-shed-up': true,
  'chain-shed-down': true,
  'chain-budget-80': true,
  'chain-p0-denied': true,
  'chain-limit-learned': true,
  'chain-p0-blind': true,
  'chain-wrong-cluster': true,
  'chain-api-version': true,
  'chain-shape': true,
  'chain-our-bug': true,
  'chain-stale': true,
  'chain-rent-formula': true,
  'chain-ticket-bug': true,
  'chain-ws-up': true,
  'chain-ws-down': true,
  'chain-ws-stall': true,
  'chain-ws-flapping': true,
  'chain-ws-oversize': true,
  'chain-ws-unknown-sub': true,
  'chain-ws-recycle': true,
  'chain-ws-sub-refused': true,
  'chain-ws-logs-shed': true,
  'chain-ws-logs-back': true,
  'chain-ws-share-recycle': true,
  'chain-time-none': true,
});

type CellState = 'open' | 'quiet' | 'closed';

interface Cell {
  readonly key: BreakerKey;
  readonly name: BreakerName;
  readonly venue: ProbeVenue | null;
  readonly scope: BreakerScope;
  readonly clearMs: number;
  /** The last time the evidence was bad. */
  badAt: number;
  /** The evidence was bad at the last look. */
  bad: boolean;
  /** Open at the last look, or tripped since: a touch counts. */
  open: boolean;
  why: string;
  /** What the log last heard. */
  told: CellState;
  trips: number;
  openMs: number;
  quietMs: number;
  /** Up to when openMs and quietMs are counted. */
  mark: number;
}

const ALL: BreakerScope = Object.freeze({ kind: 'all' });
const CROWDFLOW: BreakerScope = Object.freeze({ kind: 'strategy', strategy: 'crowdflow' });
const PROBE_VENUES = Object.freeze(['pump-curve', 'pumpswap'] as const);
const isProbeVenue = (v: string): v is ProbeVenue => (PROBE_VENUES as readonly string[]).includes(v);
/** The one answer when health itself cannot tell. */
const BLIND: readonly BreakerState[] = Object.freeze([Object.freeze({ name: 'DATA_STALE', scope: ALL, until: null } as const)]);

interface Tick {
  readonly at: number;
  /** The time since the tick before it, when this one says the stream is live. */
  readonly liveMs: number;
  readonly legs: number;
  readonly decoded: number;
}

const hasFns = (v: unknown, ...names: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');
/** From a moment not later than now, and less than `limit` ms ago. */
const isFresh = (v: number | null, at: number, limit: number): boolean => typeof v === 'number' && at - v >= 0 && at - v < limit;

/** What is less than `ms` old; what was told while no clock could say when counts as told now. */
const within = <T extends { readonly at: number }>(list: readonly T[], now: number, ms: number): T[] =>
  list.map((x) => (Number.isNaN(x.at) ? { ...x, at: now } : x)).filter((x) => now - x.at < ms);

/** A TypeError for a missing part, or for a monotonic clock that is unreadable now: the start's five would have no start. */
export function createHealth(s: HealthSources): Health {
  if (
    !hasFns(s, 'clusterDue', 'selfTest', 'voidVenue', 'beats', 'openPositions') ||
    !hasFns(s.mono, 'nowMs') ||
    !hasFns(s.clock, 'now') ||
    !hasFns(s.guard, 'verdict') ||
    !hasFns(s.stream, 'stats', 'recycle') ||
    !hasFns(s.slots, 'currentSlot') ||
    !hasFns(s.latch, 'set') ||
    !hasFns(s.alerts, 'alert') ||
    !hasFns(s.log, 'change')
  ) {
    throw new TypeError('health needs its clocks, the time guard, the stream, the slot feed, the cluster check, the self-test, the beats, the open positions, the latch, the alerts and the log');
  }
  /** NaN when the clock cannot say: a cell tripped then stays open until a good clock looks again. */
  const now = (): number => {
    try {
      const at = s.mono.nowMs();
      return Number.isFinite(at) ? at : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  const born = now();
  if (Number.isNaN(born)) {
    throw new TypeError('health needs a monotonic clock it can read');
  }

  const cell = (key: BreakerKey, name: BreakerName, scope: BreakerScope, clearMs: number, start: 'open' | 'closed', venue: ProbeVenue | null = null): Cell => ({
    key,
    name,
    venue,
    scope,
    clearMs,
    badAt: start === 'open' ? born : Number.NEGATIVE_INFINITY,
    bad: start === 'open',
    open: start === 'open',
    why: 'start',
    told: 'closed',
    trips: start === 'open' ? 1 : 0,
    openMs: 0,
    quietMs: 0,
    mark: born,
  });
  const cells = {
    data: cell('data-stale', 'DATA_STALE', ALL, R.dataClearMs, 'open'),
    fomo: cell('fomo-signal', 'FOMO_SIGNAL', CROWDFLOW, 0, 'open'),
    decode: cell('decode', 'DECODE', CROWDFLOW, R.decodeClearMs, 'closed'),
    rpc: cell('rpc-errors', 'RPC_ERRORS', ALL, R.rpcClearMs, 'open'),
    blocked: cell('provider-blocked', 'PROVIDER_BLOCKED', ALL, 0, 'closed'),
    cluster: cell('cluster', 'CLUSTER', ALL, 0, 'open'),
    'pump-curve': cell('venue-changed:pump-curve', 'VENUE_CHANGED', Object.freeze({ kind: 'venue', venue: 'pump-curve' }), R.venueClearMs, 'closed', 'pump-curve'),
    pumpswap: cell('venue-changed:pumpswap', 'VENUE_CHANGED', Object.freeze({ kind: 'venue', venue: 'pumpswap' }), R.venueClearMs, 'closed', 'pumpswap'),
    clock: cell('clock', 'CLOCK', ALL, 0, 'open'),
  } as const;
  const inOrder: readonly Cell[] = Object.values(cells).sort((a, b) => BREAKER_NAMES.indexOf(a.name) - BREAKER_NAMES.indexOf(b.name));

  // ---------------------------------------------------------------- one cell

  /** A clock that went back keeps it open. With no time to judge by: what it was. */
  const stateOf = (c: Cell, at: number): CellState => {
    const age = at - c.badAt;
    if (Number.isNaN(age)) {
      return c.open ? 'open' : c.told;
    }
    if (c.bad || age < c.clearMs) {
      return 'open';
    }
    return age < c.clearMs + R.quietMs ? 'quiet' : 'closed';
  };
  /** The open and quiet time since the mark; `bad`: the evidence was bad all along. */
  const spent = (c: Cell, at: number, bad: boolean): { readonly open: number; readonly quiet: number } => {
    if (!(at > c.mark)) {
      return { open: 0, quiet: 0 };
    }
    if (bad) {
      return { open: at - c.mark, quiet: 0 };
    }
    const clearAt = c.badAt + c.clearMs;
    return {
      open: Math.max(0, Math.min(at, clearAt) - c.mark),
      quiet: Math.max(0, Math.min(at, clearAt + R.quietMs) - Math.max(c.mark, clearAt)),
    };
  };
  const count = (c: Cell, at: number, bad: boolean): void => {
    const t = spent(c, at, bad);
    c.openMs += t.open;
    c.quietMs += t.quiet;
    c.mark = at > c.mark ? at : c.mark;
  };
  const trip = (c: Cell, at: number, why: string): void => {
    c.trips += stateOf(c, at) === 'closed' ? 1 : 0;
    count(c, at, c.bad);
    c.badAt = Math.max(c.badAt, at); // NaN stays NaN: open until a good clock looks again
    c.open = true;
    c.why = why;
  };
  const touch = (c: Cell, at: number, why: string): void => {
    if (c.open) {
      trip(c, at, why);
    }
  };
  /** The evidence read at this look. */
  const look = (c: Cell, at: number, why: string | null): void => {
    if (why !== null) {
      trip(c, at, why);
      c.bad = true;
      return;
    }
    if (Number.isNaN(c.badAt)) {
      c.badAt = at; // bad at a moment no clock could name: counted from now
    }
    c.bad = false;
  };

  // ---------------------------------------------------------------- the evidence

  const chain = createChainHealth({ mono: s.mono });
  const events = Object.fromEntries(Object.keys(EVENT_CODES).map((k) => [k, 0])) as Record<ChainEventCode, number>;
  let bug = false;
  let blocked = false;
  let everOk = false;
  let wrongCluster = false;
  let okSinceBlock = true;
  let dueSince: number | null = null;
  let baseline: Bps | null = null;
  /** The ticks of the last 600,000 ms, and their sums: a look must not add up 2,400 of them. */
  const ticks: Tick[] = [];
  const held = { liveMs: 0, legs: 0, decoded: 0 };
  /** Told while no clock could say when: counted as told at the next look that can. */
  const untimed = { legs: 0, decoded: 0 };
  let lastTickAt = born;
  const deployed = new Set<ProbeVenue>();
  const voids = new Set<ProbeVenue>();
  const unknown: Record<ProbeVenue, { readonly at: number; readonly n: number }[]> = { 'pump-curve': [], pumpswap: [] };

  const dataWhy = (at: number): string | null => {
    const stats = s.stream.stats();
    if (stats.state !== 'live') {
      return 'stream-down';
    }
    if (!isFresh(stats.lastSlotAtMs, at, R.staleSlotMs)) {
      return 'slot-old';
    }
    if (s.slots.currentSlot() === null) {
      return 'slot-unknown';
    }
    const beats = s.beats();
    if (!isFresh(beats.tick, at, R.beatMs)) {
      return 'tick-late';
    }
    return isFresh(beats.health, at, R.beatMs) ? null : 'health-late';
  };
  const clusterWhy = (at: number): string | null => {
    dueSince = s.clusterDue() ? (dueSince ?? at) : null;
    if (wrongCluster) {
      return 'wrong-cluster';
    }
    if (!everOk) {
      return 'unchecked';
    }
    if (!okSinceBlock) {
      return 'unchecked-since-block';
    }
    return dueSince !== null && !(at - dueSince < R.clusterOverdueMs) ? 'overdue' : null;
  };
  /**
   * Read at the call (C13). 'trusted' alone has no action in time-guard.ts's VERDICT_ACTIONS (a test pins it; only the
   * engine may import that file at run time); a clock or a guard that throws is no trusted clock.
   */
  const clockWhy = (): string | null => {
    try {
      const v = s.guard.verdict(s.clock.now());
      return v === 'trusted' ? null : v;
    } catch {
      return 'unreadable';
    }
  };
  const addTick = (t: Tick): void => {
    if (t.liveMs === 0 && t.legs === 0) {
      return; // nothing to keep
    }
    ticks.push(t);
    held.liveMs += t.liveMs;
    held.legs += t.legs;
    held.decoded += t.decoded;
  };
  /** Low, fine, or not judged (null): too little time, a stream mostly down, no leg or no baseline. */
  const decodeLow = (at: number): boolean | null => {
    addTick({ at, liveMs: 0, ...untimed });
    Object.assign(untimed, { legs: 0, decoded: 0 });
    let gone = 0;
    for (const t of ticks) {
      if (at - t.at < R.decodeWindowMs) {
        break;
      }
      held.liveMs -= t.liveMs;
      held.legs -= t.legs;
      held.decoded -= t.decoded;
      gone += 1;
    }
    ticks.splice(0, gone);
    if (baseline === null || !(at - born >= R.decodeWindowMs)) {
      return null;
    }
    const [first] = ticks;
    const before = first === undefined ? 0 : Math.max(0, first.liveMs - (first.at - (at - R.decodeWindowMs))); // from before the window
    if (held.legs < 1 || (held.liveMs - before) * 10_000 < R.decodeLiveBps * R.decodeWindowMs) {
      return null;
    }
    return held.decoded * 10_000 <= (baseline - R.decodeBelowBps) * held.legs;
  };
  const lookVenue = (v: ProbeVenue, at: number): void => {
    unknown[v] = within(unknown[v], at, R.venueWindowMs);
    const c = cells[v];
    const events5 = unknown[v].reduce((sum, x) => sum + x.n, 0) >= R.venueEvents;
    look(c, at, deployed.has(v) ? 'deploy-changed' : events5 ? 'unknown-events' : null);
    if (s.selfTest(v) !== 'green') {
      touch(c, at, c.why);
    }
  };

  /** The latch first of all: approve-tx.ts and the steps read it before they ask breakers(). A failed try is made again. */
  const latchBug = (): void => {
    if (bug) {
      s.latch.set('bug');
      bug = false;
    }
  };

  /** Takes the new evidence and reads the live sources; may throw, and its callers then answer for everything. */
  const refresh = (): number => {
    const at = now();
    if (!Number.isFinite(at)) {
      throw new TypeError('the monotonic clock is unreadable');
    }
    // the chain's evidence first: taking it empties it, so it is applied before anything that may throw
    const e = chain.take();
    bug ||= e.bug;
    if (e.behind) {
      trip(cells.data, at, 'node-behind');
    }
    if (e.rpcBad) {
      trip(cells.rpc, at, 'errors');
    } else if (e.rpcFailed) {
      touch(cells.rpc, at, 'error');
    }
    look(cells.rpc, at, null);
    latchBug();
    look(cells.clock, at, clockWhy());
    look(cells.blocked, at, blocked ? 'blocked' : null);
    look(cells.fomo, at, cells.fomo.bad ? cells.fomo.why : null);
    const low = decodeLow(at);
    if (low === null) {
      touch(cells.decode, at, 'not-judged');
    } else if (low) {
      trip(cells.decode, at, 'decode-low');
    }
    look(cells.decode, at, null);
    look(cells.data, at, dataWhy(at));
    look(cells.cluster, at, clusterWhy(at));
    for (const v of PROBE_VENUES) {
      lookVenue(v, at);
    }
    for (const c of inOrder) {
      const to = stateOf(c, at);
      c.open = to === 'open';
      if (to === c.told) {
        continue;
      }
      if (to === 'open' && c.venue !== null) {
        voids.add(c.venue);
      }
      c.told = to;
      try {
        s.log.change(Object.freeze({ breaker: c.name, venue: c.venue, to, why: c.why }));
      } catch {
        // the log's failure is the log's: a breaker never waits for it
      }
    }
    for (const v of voids) {
      s.voidVenue(v);
      voids.delete(v);
    }
    return at;
  };
  /** health itself cannot tell: everything is off, and DATA_STALE counts from here. */
  const blind = (): void => {
    trip(cells.data, now(), 'health-bug');
  };

  const wall = (): number => {
    try {
      const at = s.clock.now();
      return isMillis(at) ? at : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  const venueOf = (v: Venue): ProbeVenue | null => (isProbeVenue(v) ? v : null);
  const tripVenue = (v: Venue, why: string): void => {
    const known = venueOf(v);
    if (known !== null) {
      trip(cells[known], now(), why);
    }
  };
  /** The evidence of a cell with no clearMs ends here: bad up to this moment, so the quiet time counts from it. */
  const ends = (c: Cell): void => {
    if (c.bad) {
      trip(c, now(), c.why);
      c.bad = false;
    }
  };

  return Object.freeze({
    outcomes: Object.freeze({
      outcome: (x: ReadOutcome): void => {
        chain.outcome(x);
        bug ||= isOurBug(x);
        try {
          latchBug();
        } catch {
          // the next refresh tries again, and answers DATA_STALE while it cannot
        }
      },
    }),
    notes: Object.freeze({
      layoutNewer: (v: Venue) => {
        tripVenue(v, 'layout-newer');
      },
      deployChanged: (v: Venue) => {
        const known = venueOf(v);
        if (known !== null) {
          deployed.add(known);
        }
        tripVenue(v, 'deploy-changed');
      },
      builderSuspect: (v: ProbeVenue) => {
        tripVenue(v, 'builder-suspect');
      },
      sellDisabled: () => undefined,
    }),
    event: (e: ChainEvent): void => {
      if (Object.hasOwn(events, e.code)) {
        events[e.code] += 1;
      }
      switch (e.code) {
        case 'chain-blocked':
          blocked = true;
          trip(cells.blocked, now(), 'blocked');
          cells.blocked.bad = true;
          return;
        case 'chain-unblocked':
          blocked = false;
          okSinceBlock = false;
          ends(cells.blocked);
          trip(cells.cluster, now(), 'unchecked-since-block');
          cells.cluster.bad = true;
          return;
        case 'chain-wrong-cluster':
          wrongCluster = true;
          trip(cells.cluster, now(), 'wrong-cluster');
          cells.cluster.bad = true;
          return;
        case 'chain-our-bug':
          if (e.method === undefined) {
            trip(cells.data, now(), 'stream-bug'); // the stream's own (C10); a read's is the latch, by its outcome
          }
          return;
        default:
      }
    },
    reported: () => undefined,
    clusterOk: (): void => {
      everOk = true;
      okSinceBlock = true;
      if (!wrongCluster) {
        ends(cells.cluster);
      }
    },
    ingested: (c: IngestCounts, streamLive: boolean, feedKnown: boolean): void => {
      const at = now();
      if (!streamLive || !feedKnown) {
        trip(cells.data, at, streamLive ? 'slot-unknown' : 'stream-down');
      }
      const { legs, decoded } = c.decode;
      if (Number.isNaN(at)) {
        untimed.legs += legs;
        untimed.decoded += decoded;
      } else {
        addTick({ at, liveMs: streamLive ? Math.max(0, at - lastTickAt) : 0, legs, decoded });
        lastTickAt = at;
      }
      if (c.venue.unknown.pump > 0) {
        unknown['pump-curve'].push({ at, n: c.venue.unknown.pump });
      }
      if (c.venue.unknown.pumpswap > 0) {
        unknown.pumpswap.push({ at, n: c.venue.unknown.pumpswap });
      }
    },
    decodeBaseline: (b: Bps | null): void => {
      baseline = b;
    },
    signal: (x: FomoSignal): void => {
      if (x.open) {
        trip(cells.fomo, now(), x.reasons[0] ?? 'open');
        cells.fomo.bad = true;
      } else {
        ends(cells.fomo);
      }
    },
    threw: (): void => {
      trip(cells.data, now(), 'loop-threw');
    },
    entryRefusal: () => undefined,
    step: (): void => {
      try {
        refresh();
      } catch {
        blind();
      }
    },
    breakers: (): readonly BreakerState[] => {
      try {
        const at = refresh();
        const list: BreakerState[] = [];
        for (const c of inOrder) {
          const to = stateOf(c, at);
          if (to !== 'closed') {
            const until = Math.ceil(wall() + c.badAt + c.clearMs + R.quietMs - at);
            list.push(Object.freeze({ name: c.name, scope: c.scope, until: to === 'quiet' && isMillis(until) ? until : null }));
          }
        }
        return Object.freeze(list);
      } catch {
        blind();
        return BLIND;
      }
    },
    counts: (): HealthCounts => {
      const at = now();
      const breakers = Object.fromEntries(
        inOrder.map((c) => {
          const t = spent(c, at, c.bad);
          return [c.key, Object.freeze({ trips: c.trips, openMs: c.openMs + t.open, quietMs: c.quietMs + t.quiet })];
        }),
      ) as HealthCounts['breakers'];
      return Object.freeze({ events: Object.freeze({ ...events }), breakers: Object.freeze(breakers) });
    },
  });
}
