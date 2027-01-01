// Fixtures of health's tests (steps 3h-2 and 3h-3; PHASE3_DESIGN s.21.2, s.21.4, s.21.7, s.21.12): a hand clock and a set
// of sources a test turns good or bad, or makes throw, one by one. `sourcesOf` is the one place that builds
// HealthSources. Its `limiter` only writes down what it is sent (`sent`), so what health says and how often it may be
// said are tested apart; a test that wants the real one hands it in.
// No key, no address, no network, no real time. Written before the code (D14).
import assert from 'node:assert/strict';
import type { Alert, LatchReason } from '../../../src/app/faults.ts';
import { createHealth, type BreakerKey, type Health, type HealthLog, type HealthSources } from '../../../src/app/health.ts';
import type { AlertKey, AlertLimiter } from '../../../src/app/health-alerts.ts';
import type { Clock } from '../../../src/app/slots.ts';
import type { TimeVerdict } from '../../../src/app/time-guard.ts';
import type { Feature, ReadOutcome } from '../../../src/chain/client.ts';
import type { ChainEvent, ChainEventCode } from '../../../src/chain/events.ts';
import type { Priority, ReadMethod } from '../../../src/chain/limits.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import type { StreamState, StreamStats } from '../../../src/chain/ws.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import type { FomoSignal } from '../../../src/fomo/anchors.ts';
import type { IngestCounts } from '../../../src/ingest/notes.ts';
import type { BreakerScope, BreakerState } from '../../../src/risk/blocks.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import type { ProbeVenue } from '../../../src/safety/probe.ts';

/** The start of every world: a whole number of 10 s, 60 s and 600 s steps, so that a window kept in buckets starts one. */
export const M0 = 6_000_000;
/** The wall clock at M0: unrelated to it. */
export const W0 = 1_795_513_830_000;
export const FEED: Slot = slot(473_300_561n);
/** RISK_POLICY s.7: entries wait this long after a breaker closed. */
export const QUIET = 300_000;

/** What a source gives as a time: a number as it is, null, or 'now' (always fresh). */
export type At = number | null | 'now';
export type Change = Parameters<HealthLog['change']>[0];
export type Source =
  | 'mono' | 'clock' | 'verdict' | 'stats' | 'recycle' | 'currentSlot' | 'clusterDue' | 'selfTest' | 'voidVenue' | 'beats' | 'openPositions' | 'latch' | 'alerts' | 'log' | 'limiter';
/** One message given to the limiter, with the key it is limited by. */
export interface Sent {
  readonly alert: Alert;
  readonly key: AlertKey;
}

export interface World {
  mono: number;
  wall: number;
  state: StreamState;
  lastSlotAt: At;
  slot: bigint | null;
  /** The last slot the live feed told; 'tip': the slot the bot knows, so not late at all. */
  told: bigint | null | 'tip';
  due: boolean;
  readonly green: Record<ProbeVenue, 'green' | 'not-green'>;
  tick: At;
  health: At;
  verdict: TimeVerdict;
  positions: number | null;
  /** The stream's live logs subscriptions; null: one while it is live, none else. */
  logs: number | null;
  shedding: boolean;
  shareRecycles: number;
  /** The sources that throw now. */
  readonly failing: Set<Source>;
  /** Every wall time the guard was asked about. */
  readonly judged: number[];
  readonly voided: Venue[];
  readonly latched: LatchReason[];
  /** What reached the alert sink itself: with the writing limiter, only what health sends past it. */
  readonly alerts: Alert[];
  readonly sent: Sent[];
  /** The monotonic time of each stream.recycle(). */
  readonly recycled: number[];
  readonly log: Change[];
  /** Both clocks move: real time passing. */
  pass(ms: number): void;
}

/** Every source good, both clocks at their start. */
export function goodWorld(): World {
  return {
    mono: M0,
    wall: W0,
    state: 'live',
    lastSlotAt: 'now',
    slot: FEED,
    told: 'tip',
    due: false,
    green: { 'pump-curve': 'green', pumpswap: 'green' },
    tick: 'now',
    health: 'now',
    verdict: 'trusted',
    positions: 0,
    logs: null,
    shedding: false,
    shareRecycles: 0,
    failing: new Set(),
    judged: [],
    voided: [],
    latched: [],
    alerts: [],
    sent: [],
    recycled: [],
    log: [],
    pass(ms: number): void {
      this.mono += ms;
      this.wall += ms;
    },
  };
}

const statsOf = (w: World, lastSlotAtMs: number | null): StreamStats => ({
  state: w.state,
  generation: 1,
  reconnects: 0,
  lastSlotAtMs,
  lastSlot: w.told === 'tip' ? (w.slot ?? FEED) : w.told,
  overShare: 0,
  shareRecycles: w.shareRecycles,
  dropped: { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 },
  logs: { live: w.logs ?? (w.state === 'live' ? 1 : 0), queued: 0, dropped: 0, refused: 0, shedding: w.shedding, rounds: 1, sheds: 0, malformed: 0, late: 0 },
});

/** A limiter that lets everything through and writes it down. */
export const writing = (w: World): AlertLimiter => ({
  send: (alert, key) => {
    w.sent.push({ alert, key: key ?? alert.code });
    if (w.failing.has('limiter')) {
      throw new Error('the limiter failed');
    }
    return true;
  },
  suppressed: () => 0,
});

/** THE place that builds the sources. */
export function sourcesOf(w: World, limiter: AlertLimiter = writing(w)): HealthSources {
  const may = (s: Source): void => {
    if (w.failing.has(s)) {
      throw new Error(`the ${s} source failed`);
    }
  };
  const at = (v: At): number | null => (v === 'now' ? w.mono : v);
  const verdict = (now: number): TimeVerdict => {
    w.judged.push(now);
    may('verdict');
    return w.verdict;
  };
  return {
    mono: {
      nowMs: () => {
        may('mono');
        return w.mono;
      },
    },
    clock: {
      now: () => {
        may('clock');
        return w.wall;
      },
    } as unknown as Clock, // the brand only: app/time-guard.ts alone mints it
    guard: { verdict, trusted: (now) => verdict(now) === 'trusted' },
    stream: {
      stats: () => {
        may('stats');
        return statsOf(w, at(w.lastSlotAt));
      },
      recycle: () => {
        w.recycled.push(w.mono);
        may('recycle');
      },
    },
    slots: {
      currentSlot: () => {
        may('currentSlot');
        return w.slot;
      },
    },
    clusterDue: () => {
      may('clusterDue');
      return w.due;
    },
    selfTest: (v) => {
      may('selfTest');
      return w.green[v];
    },
    voidVenue: (v) => {
      w.voided.push(v);
      may('voidVenue');
    },
    beats: () => {
      may('beats');
      return { tick: at(w.tick), health: at(w.health) };
    },
    openPositions: () => {
      may('openPositions');
      return w.positions;
    },
    latch: {
      set: (r) => {
        w.latched.push(r);
        may('latch');
      },
    },
    alerts: {
      alert: (a) => {
        w.alerts.push(a);
        may('alerts');
      },
    },
    log: {
      change: (c) => {
        w.log.push(c);
        may('log');
      },
    },
    limiter,
  };
}

/** Time in steps of `every` ms, health.step() after each, as the health loop does it. */
export function run(w: World, h: Health, ms: number, every = 1_000): void {
  for (let left = ms; left > 0; left -= every) {
    w.pass(Math.min(every, left));
    h.step();
  }
}

export const CLOSED: FomoSignal = Object.freeze({ open: false, reasons: Object.freeze([]), degraded: false, since: null });
export const OPEN: FomoSignal = Object.freeze({ open: true, reasons: Object.freeze(['drops-unmeasured'] as const), degraded: false, since: M0 });

/** A health whose every breaker is closed: started at M0, all good since, 10 minutes on (so again on a whole 600 s). */
export function calm(change: Partial<World> = {}, limiterOf: (w: World) => AlertLimiter = writing): { readonly w: World; readonly h: Health } {
  const w = Object.assign(goodWorld(), change);
  const h = createHealth(sourcesOf(w, limiterOf(w)));
  h.clusterOk();
  h.signal(CLOSED);
  h.step();
  run(w, h, 600_000);
  assert.deepEqual(h.breakers(), [], 'ten good minutes after the start every breaker is closed');
  w.log.length = 0;
  w.voided.length = 0;
  w.alerts.length = 0;
  w.sent.length = 0;
  w.recycled.length = 0;
  w.judged.length = 0;
  return { w, h };
}

// ---------------------------------------------------------------- what health is told

/** One call's counts of ingest/notes.ts, zero but for what health reads: P145 asked for the marker notes, P147 for `over`. */
export function counts(
  c: { readonly legs?: number; readonly decoded?: number; readonly pump?: number; readonly pumpswap?: number; readonly newer?: number; readonly notes?: number; readonly over?: number } = {},
): IngestCounts {
  const { legs = 0, decoded = 0, pump = 0, pumpswap = 0, newer = 0, notes = 0, over = 0 } = c;
  return {
    notes,
    accepted: notes,
    duplicates: 0,
    ahead: 0,
    stale: 0,
    late: 0,
    unreadable: 0,
    broken: 0,
    truncated: 0,
    failed: 0,
    failedWithEvents: 0,
    markerNotes: notes,
    overLimit: over,
    family: { pump: 0, other: 0, unknown: 0 },
    router: { dflow: 0, 'okx-router': 0, 'jupiter-v6': 0, direct: 0, other: 0 },
    legs: { total: legs, multi: 0, zeroFee: 0, noUserRouter: 0, noUserPda: 0, nonSol: 0, pending: 0, resolved: 0, unresolved: 0, sizeIncomplete: 0, foreign: 0 },
    decode: { legs, decoded },
    venue: { unknown: { pump, pumpswap }, newer: { pump: newer, pumpswap: newer }, known: legs },
    oddData: 0,
  };
}

/** One event of chain/, with a method when it is the read client's. */
export const event = (code: ChainEventCode, method?: ReadMethod): ChainEvent => (method === undefined ? { code, provider: 'public-mainnet' } : { code, provider: 'public-mainnet', method });

export const outcome = (failure: ChainFailure | null, priority: Priority = 'P1', method: ReadMethod = 'getMultipleAccounts', feature: Feature = 'safety', bytes = 0): ReadOutcome => ({ method, feature, priority, failure, bytes });

export const DENIED: ChainFailure = Object.freeze({ kind: 'denied', reason: 'method-cap', retryAtMs: 1 });
export const TIMEOUT: ChainFailure = Object.freeze({ kind: 'timeout' });
export const STALE: ChainFailure = Object.freeze({ kind: 'stale', contextSlot: FEED });
export const OUR_BUG: ChainFailure = Object.freeze({ kind: 'our-bug', code: 0 });

/** Every failure kind the client makes, each code that classifyFailure tells apart included. */
export const FAILURES: readonly ChainFailure[] = Object.freeze([
  { kind: 'unverified' },
  { kind: 'wrong-cluster' },
  { kind: 'blocked' },
  { kind: 'shutdown' },
  TIMEOUT,
  { kind: 'transport' },
  { kind: 'too-large' },
  DENIED,
  { kind: 'denied', reason: 'blocked', retryAtMs: 2 },
  { kind: 'rate-limited', retryAtMs: 3 },
  { kind: 'http', status: 503 },
  { kind: 'bad-response', code: 'json' },
  { kind: 'bad-response', code: 'lines' },
  OUR_BUG,
  { kind: 'node-behind', code: -32016, nodeSlot: null },
  { kind: 'not-readable', code: -32007, permanent: true },
  STALE,
  { kind: 'rpc', code: -32603 },
] satisfies ChainFailure[]);

export const EVENT_CODES = Object.freeze([
  'chain-429', 'chain-blocked', 'chain-unblocked', 'chain-shed-up', 'chain-shed-down', 'chain-budget-80', 'chain-p0-denied', 'chain-limit-learned',
  'chain-p0-blind', 'chain-wrong-cluster', 'chain-api-version', 'chain-shape', 'chain-our-bug', 'chain-stale', 'chain-rent-formula', 'chain-ticket-bug',
  'chain-ws-up', 'chain-ws-down', 'chain-ws-stall', 'chain-ws-flapping', 'chain-ws-oversize', 'chain-ws-unknown-sub', 'chain-ws-recycle', 'chain-ws-sub-refused',
  'chain-ws-logs-shed', 'chain-ws-logs-back', 'chain-ws-share-recycle', 'chain-time-none',
] as const satisfies readonly ChainEventCode[]);
/** Fails to compile when chain/events.ts has a code that is not above. */
export const NO_CODE_MISSING: [Exclude<ChainEventCode, (typeof EVENT_CODES)[number]>] extends [never] ? true : never = true;

// ---------------------------------------------------------------- what health answers

/** s.21.4's order (BREAKER_NAMES; the two venues in their order), with each cell's clearMs. */
export const CLEAR: Readonly<Record<BreakerKey, number>> = Object.freeze({
  'data-stale': 60_000,
  'fomo-signal': 0,
  decode: 1_800_000,
  'rpc-errors': 300_000,
  'provider-blocked': 0,
  cluster: 0,
  'venue-changed:pump-curve': 1_800_000,
  'venue-changed:pumpswap': 1_800_000,
  clock: 0,
});
export const KEYS = Object.freeze(Object.keys(CLEAR) as BreakerKey[]);

/** Each cell's name and scope, as 21.4's literals. */
export const IS: Readonly<Record<BreakerKey, { readonly name: BreakerState['name']; readonly scope: BreakerScope }>> = Object.freeze({
  'data-stale': { name: 'DATA_STALE', scope: { kind: 'all' } },
  'fomo-signal': { name: 'FOMO_SIGNAL', scope: { kind: 'strategy', strategy: 'crowdflow' } },
  decode: { name: 'DECODE', scope: { kind: 'strategy', strategy: 'crowdflow' } },
  'rpc-errors': { name: 'RPC_ERRORS', scope: { kind: 'all' } },
  'provider-blocked': { name: 'PROVIDER_BLOCKED', scope: { kind: 'all' } },
  cluster: { name: 'CLUSTER', scope: { kind: 'all' } },
  'venue-changed:pump-curve': { name: 'VENUE_CHANGED', scope: { kind: 'venue', venue: 'pump-curve' } },
  'venue-changed:pumpswap': { name: 'VENUE_CHANGED', scope: { kind: 'venue', venue: 'pumpswap' } },
  clock: { name: 'CLOCK', scope: { kind: 'all' } },
});

export const bad = (key: BreakerKey, until: number | null = null): BreakerState => ({ ...IS[key], until });
export const STALE_ONLY: readonly BreakerState[] = Object.freeze([bad('data-stale')]);

export function keyOf(b: BreakerState): BreakerKey {
  const key = KEYS.find((k) => IS[k].name === b.name && (b.scope.kind !== 'venue' || k.endsWith(`:${b.scope.venue}`)));
  assert.ok(key !== undefined, `a breaker s.21.4 does not have: ${b.name}`);
  assert.deepEqual(b.scope, IS[key].scope, `${key}: its scope`);
  return key;
}

/** One breaker of an answer: its `until`, or 'closed' when it is not there. */
export function look(h: Health, key: BreakerKey): number | null | 'closed' {
  const found = h.breakers().filter((b) => keyOf(b) === key);
  assert.ok(found.length <= 1, `${key} is there once`);
  return found[0] === undefined ? 'closed' : found[0].until;
}

/** Frozen through and through, and no getter. */
export function frozenDeep(v: unknown, path = 'value'): void {
  if ((typeof v !== 'object' && typeof v !== 'function') || v === null) {
    return;
  }
  assert.ok(Object.isFrozen(v), `${path} is frozen`);
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
    if (typeof v !== 'function') {
      assert.ok('value' in d, `${path}.${k} is no getter`);
      frozenDeep(d.value, `${path}.${k}`);
    }
  }
}
