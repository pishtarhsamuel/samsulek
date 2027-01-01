// The breakers the data plane computes (PHASE3_DESIGN s.21.4, step 3h-2; RISK_POLICY s.7 and s.8): one rule for all.
// A breaker is a cell with `badAt`, the last time its evidence was bad, and `clearMs`:
// - open (until null) while its evidence is bad, or was within clearMs;
// - then quiet for 5 minutes (`until`, by the wall clock; null when that clock cannot be read);
// - then absent. A trip sets badAt whatever the cell shows; a touch only while it is open.
// breakers() reads the live sources itself (the beats, the stream, the slot, the time guard's verdict: C13), so nothing
// waits for the next health step, and a process that froze or slept refuses entries at its first call. It never throws:
// when it cannot tell, the answer is DATA_STALE for everything. Exits never ask it (s.21.5).
// Only P0 to P2 reads are evidence (C49); the audit reaches FOMO_SIGNAL only. Numbers and fixed codes only (D13).
// What the owner hears (s.21.7, step 3h-3): one message when a breaker opens and one when it is gone, not limited; a
// breaker open since the start only once it has lasted 15 minutes; everything else through the one limiter.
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
import { createChainHealth, isOurBug, type ChainCounts } from './chain-health.ts';
import type { Alert, AlertSink, EntryLatch } from './faults.ts';
import { ALERT_RULES, CHAIN_ALERTS, type AlertKey, type AlertLimiter } from './health-alerts.ts';
import type { LoopName } from './loops.ts';
import type { Clock, SlotChannel, SlotFeed } from './slots.ts';
import type { VerdictGuard } from './time-guard.ts';

export const HEALTH_RULES = Object.freeze({
  /** RISK_POLICY s.7: after a breaker closes, entries wait this long. */
  quietMs: 300_000,
  staleSlotMs: 5_000,
  /** The live feed may be this many slots from the slot the bot knows, about 33 s (P307): data-jobs.ts LAG_RULES and ingest/gaps.ts take the same line. */
  feedApartSlots: 150n,
  beatMs: 5_000,
  dataClearMs: 60_000,
  rpcClearMs: 300_000,
  venueClearMs: 1_800_000,
  decodeClearMs: 1_800_000,
  decodeWindowMs: 600_000,
  /** The share of the window the stream must have been live for the decode rate to be judged. */
  decodeLiveBps: 7_500,
  decodeBelowBps: 2_000,
  /** With this many marker notes in the window, fewer legs than this share of them is low too (P145; live 57%). */
  decodeNotesMin: 100,
  decodeLegsBps: 500,
  clusterOverdueMs: 600_000,
  /** Unknown events in the window: the first one opens VENUE_CHANGED (P143, RISK_POLICY s.8). */
  venueEvents: 1,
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
  /** Breaker messages only; every other message goes through the limiter. */
  readonly alerts: AlertSink;
  readonly log: HealthLog;
  readonly limiter: AlertLimiter;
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
  /** What the reads came to, for the report. */
  chain(): ChainCounts;
}

const R = HEALTH_RULES;
const A = ALERT_RULES;

type CellState = 'open' | 'quiet' | 'closed';

interface News {
  readonly to: CellState;
  readonly why: string;
}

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
  why: string;
  /** The last change noted; `news` holds those that nobody heard yet. */
  told: CellState;
  news: News[];
  /** Open since the start: no message until ALERT_RULES.startOpenMs. */
  fromStart: boolean;
  /** The owner heard that it opened. */
  said: boolean;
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

interface Seen {
  readonly at: number;
  readonly n: number;
}
const sum = (list: readonly Seen[]): number => list.reduce((n, x) => n + x.n, 0);

interface Tick {
  readonly at: number;
  /** The time since the tick before it, when this one says the stream is live. */
  readonly liveMs: number;
  /** Accepted notes of the marker. */
  readonly notes: number;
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
    !hasFns(s.log, 'change') ||
    !hasFns(s.limiter, 'send')
  ) {
    throw new TypeError('health needs its clocks, the time guard, the stream, the slot feed, the cluster check, the self-test, the beats, the open positions, the latch, the alerts, the log and the alert limiter');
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
    why: 'start',
    told: start,
    news: start === 'open' ? [{ to: 'open', why: 'start' }] : [],
    fromStart: start === 'open',
    said: false,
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
      return c.told;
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
  /** Notes a change; the next look tells it, so a trip that begins and ends between two looks is heard too. */
  const turn = (c: Cell, to: CellState, why: string): void => {
    if (to !== c.told) {
      c.told = to;
      c.news.push({ to, why });
    }
  };
  const trip = (c: Cell, at: number, why: string): void => {
    if (stateOf(c, at) === 'closed') {
      c.trips += 1;
      turn(c, 'closed', c.why);
    }
    turn(c, 'open', why);
    count(c, at, c.bad);
    c.badAt = Math.max(c.badAt, at); // NaN stays NaN: open until a good clock looks again
    c.why = why;
  };
  const touch = (c: Cell, at: number, why: string): void => {
    if (c.told === 'open') {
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
  const events = Object.fromEntries(Object.keys(CHAIN_ALERTS).map((k) => [k, 0])) as Record<ChainEventCode, number>;
  let bug = false;
  let blocked = false;
  let everOk = false;
  let wrongCluster = false;
  let okSinceBlock = true;
  let dueSince: number | null = null;
  let baseline: Bps | null = null;
  /** The ticks of the last 600,000 ms, and their sums: a look must not add up 2,400 of them. */
  const ticks: Tick[] = [];
  const held = { liveMs: 0, notes: 0, legs: 0, decoded: 0 };
  /** Told while no clock could say when: counted as told at the next look that can. */
  const untimed = { notes: 0, legs: 0, decoded: 0 };
  let lastTickAt = born;
  const deployed = new Set<ProbeVenue>();
  const voids = new Set<ProbeVenue>();
  const unknown: Record<ProbeVenue, Seen[]> = { 'pump-curve': [], pumpswap: [] };
  const newer: Record<ProbeVenue, Seen[]> = { 'pump-curve': [], pumpswap: [] };
  // what only the messages need
  let logsMissingSince: number | null = null;
  let recycledAt = Number.NEGATIVE_INFINITY;
  let shareRecycles: number | null = null;
  let shares: Seen[] = [];
  let slotNullSince: number | null = null;
  let overLimit = false;
  const reportedAt = new Map<SlotChannel, number>();

  /** The latch first of all: approve-tx.ts and the steps read it before they ask breakers(). A failed try is made again. */
  const latchBug = (): void => {
    if (bug) {
      s.latch.set('bug');
      bug = false;
    }
  };
  /** The next refresh tries again, and answers DATA_STALE while it cannot. */
  const tryLatch = (): void => {
    try {
      latchBug();
    } catch {
      // still owed
    }
  };
  /** A message that cannot be sent is our bug (as faults.ts's alertSafely says), never a throw. */
  const say = (f: () => void): void => {
    try {
      f();
    } catch {
      bug = true;
      tryLatch();
    }
  };
  const send = (code: AlertKey, severity: Alert['severity'], about: string | null = null, key: AlertKey = code): void => {
    say(() => {
      s.limiter.send(Object.freeze(about === null ? { code, severity } : { code, severity, codes: Object.freeze([about]) }), key);
    });
  };
  /** A breaker's message: not limited, a cycle lasts at least 5 minutes. */
  const tell = (c: Cell, to: 'open' | 'clear', why: string): void => {
    c.said = to === 'open';
    say(() => {
      s.alerts.alert(Object.freeze(to === 'open' ? { code: `breaker-open:${c.key}`, severity: 'warn', codes: Object.freeze([why]) } : { code: `breaker-clear:${c.key}`, severity: 'info' }));
    });
  };

  const dataWhy = (at: number): string | null => {
    const stats = s.stream.stats();
    if (stats.state !== 'live') {
      return 'stream-down';
    }
    if (!isFresh(stats.lastSlotAtMs, at, R.staleSlotMs)) {
      return 'slot-old';
    }
    const tip = s.slots.currentSlot();
    if (tip === null) {
      return 'slot-unknown';
    }
    if (stats.lastSlot === null || tip - stats.lastSlot > R.feedApartSlots) {
      return 'feed-late'; // it talks, but of a chain long past
    }
    if (stats.lastSlot - tip > R.feedApartSlots) {
      return 'feed-ahead'; // it or the slot the bot knows is wrong: neither is believed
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
    if (t.liveMs === 0 && t.notes === 0 && t.legs === 0) {
      return; // nothing to keep
    }
    ticks.push(t);
    held.liveMs += t.liveMs;
    held.notes += t.notes;
    held.legs += t.legs;
    held.decoded += t.decoded;
  };
  /**
   * Low, fine, or not judged (null): too little time, a stream mostly down, no baseline, or too few notes to miss a leg.
   * P145: many notes with next to no leg are low as well, for then the trades are no longer recognised.
   */
  const decodeLow = (at: number): boolean | null => {
    addTick({ at, liveMs: 0, ...untimed });
    Object.assign(untimed, { notes: 0, legs: 0, decoded: 0 });
    let gone = 0;
    for (const t of ticks) {
      if (at - t.at < R.decodeWindowMs) {
        break;
      }
      held.liveMs -= t.liveMs;
      held.notes -= t.notes;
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
    if ((held.liveMs - before) * 10_000 < R.decodeLiveBps * R.decodeWindowMs) {
      return null;
    }
    if (held.notes >= R.decodeNotesMin && held.legs * 10_000 < R.decodeLegsBps * held.notes) {
      return true;
    }
    if (held.legs < 1) {
      return null;
    }
    return held.decoded * 10_000 <= (baseline - R.decodeBelowBps) * held.legs;
  };
  const lookVenue = (v: ProbeVenue, at: number): void => {
    unknown[v] = within(unknown[v], at, R.venueWindowMs);
    const c = cells[v];
    look(c, at, deployed.has(v) ? 'deploy-changed' : sum(unknown[v]) >= R.venueEvents ? 'unknown-events' : null);
    if (s.selfTest(v) !== 'green') {
      touch(c, at, c.why);
    }
  };

  /** One change: the log, the owner, and the venue's old verdicts. */
  const hear = (c: Cell, n: News): void => {
    if (n.to === 'open' && c.venue !== null) {
      voids.add(c.venue);
    }
    if (n.to === 'open' && !c.fromStart && !c.said) {
      tell(c, 'open', n.why);
    }
    if (n.to === 'closed') {
      c.fromStart = false;
      if (c.said) {
        tell(c, 'clear', n.why);
      }
    }
    try {
      s.log.change(Object.freeze({ breaker: c.name, venue: c.venue, to: n.to, why: n.why }));
    } catch {
      // the log's failure is the log's: a breaker never waits for it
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
    for (const method of e.tokenHigh) {
      send(`token-refusals:${method}`, 'info');
    }
    for (const c of inOrder) {
      const to = stateOf(c, at);
      turn(c, to, c.why);
      for (const n of c.news.splice(0)) {
        hear(c, n);
      }
      if (to === 'open' && c.fromStart && !c.said && at - born >= A.startOpenMs) {
        tell(c, 'open', c.why);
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
    send('health-bug', 'bug');
  };

  /** null or a throw: some may be open. */
  const holding = (): boolean => {
    try {
      return s.openPositions() !== 0;
    } catch {
      return true;
    }
  };
  /** What the owner should know and no breaker says (s.21.7); once a second. */
  const watch = (at: number): void => {
    const stats = s.stream.stats();
    logsMissingSince = stats.state === 'live' && stats.logs.live < 1 ? (logsMissingSince ?? at) : null;
    if (logsMissingSince !== null && at - logsMissingSince >= A.logsMissingMs) {
      send('logs-missing', 'warn');
      if (at - logsMissingSince >= A.logsRecycleMs && !stats.logs.shedding && at - recycledAt >= A.recycleEveryMs) {
        recycledAt = at;
        s.stream.recycle();
      }
    }
    shares.push({ at, n: stats.shareRecycles - (shareRecycles ?? stats.shareRecycles) });
    shareRecycles = stats.shareRecycles;
    shares = within(shares, at, A.shareWindowMs).filter((x) => x.n > 0);
    if (sum(shares) >= A.shareRecycles) {
      send('stream-share-recycles', 'warn');
    }
    for (const v of PROBE_VENUES) {
      newer[v] = within(newer[v], at, R.venueWindowMs);
      if (sum(newer[v]) >= A.newerEvents) {
        send(`venue-events-newer:${v}`, 'info');
      }
    }
    if (overLimit) {
      overLimit = false;
      send('notes-over-limit', 'warn');
    }
    slotNullSince = s.slots.currentSlot() === null ? (slotNullSince ?? at) : null;
    if (!holding()) {
      return;
    }
    if (slotNullSince !== null && at - slotNullSince > A.slotMs) {
      send('slot-unknown-positions', 'warn');
    }
    const channels = [...reportedAt].filter(([, x]) => at - x < A.slotMs).map(([c]) => c);
    if (at - born >= A.slotMs && channels.length === 1) {
      send('slot-one-channel', 'warn', channels[0]);
    }
  };

  const wall = (): number => {
    try {
      const at = s.clock.now();
      return isMillis(at) ? at : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  const slotKnown = (): boolean => {
    try {
      return s.slots.currentSlot() !== null;
    } catch {
      return false;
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

  /** What a chain event says about a breaker. */
  const evidence = (e: ChainEvent): void => {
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
  };

  return Object.freeze({
    outcomes: Object.freeze({
      outcome: (x: ReadOutcome): void => {
        chain.outcome(x);
        bug ||= isOurBug(x);
        tryLatch();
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
      sellDisabled: (v: ProbeVenue) => {
        send('sell-disabled', 'warn', isProbeVenue(v) ? v : null);
      },
    }),
    event: (e: ChainEvent): void => {
      if (typeof e !== 'object' || (e as unknown) === null) {
        send('chain-event-unknown', 'bug');
        return;
      }
      if (Object.hasOwn(CHAIN_ALERTS, e.code)) {
        events[e.code] += 1;
        evidence(e);
        const severity = CHAIN_ALERTS[e.code];
        if (severity !== 'count') {
          send(e.code, severity, e.method ?? null, e.code === 'chain-p0-blind' && e.method !== undefined ? `chain-p0-blind:${e.method}` : e.code);
        }
      } else {
        send('chain-event-unknown', 'bug');
      }
    },
    reported: (c: SlotChannel): void => {
      reportedAt.set(c, now());
    },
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
      const notes = c.markerNotes;
      overLimit ||= c.overLimit > 0;
      if (Number.isNaN(at)) {
        untimed.notes += notes;
        untimed.legs += legs;
        untimed.decoded += decoded;
      } else {
        addTick({ at, liveMs: streamLive ? Math.max(0, at - lastTickAt) : 0, notes, legs, decoded });
        lastTickAt = at;
      }
      if (c.venue.unknown.pump > 0) {
        unknown['pump-curve'].push({ at, n: c.venue.unknown.pump });
      }
      if (c.venue.unknown.pumpswap > 0) {
        unknown.pumpswap.push({ at, n: c.venue.unknown.pumpswap });
      }
      if (c.venue.newer.pump > 0) {
        newer['pump-curve'].push({ at, n: c.venue.newer.pump });
      }
      if (c.venue.newer.pumpswap > 0) {
        newer.pumpswap.push({ at, n: c.venue.newer.pumpswap });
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
    threw: (l: LoopName): void => {
      trip(cells.data, now(), 'loop-threw');
      send(`health-loop-bug:${l}`, 'bug');
    },
    entryRefusal: (k: 'token-expired' | 'money-check-stale'): void => {
      if (k === 'money-check-stale') {
        send(k, 'warn');
      } else if (slotKnown()) {
        send('entry-expired-slot-known', 'warn');
      }
    },
    step: (): void => {
      try {
        watch(refresh());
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
    chain: () => chain.counts(),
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
