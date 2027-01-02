// The data plane (PHASE3_DESIGN s.18.1, s.18.8, s.18.9, s.19.13, s.20.11, s.21): what watches the chain, and what says
// whether the bot may trust what it sees. 3e-3 creates this file, 3f-4 wires the probe, 3g-7 the first-seen book, 3h-5
// createDataPlane: the stream, health, books and loops, and one governor and one read client for each of the two providers
// (s.24.39: Solana's own node for every read, PublicNode for the live feed and a second word on the slot). RESTRICTED (A4): app/engine.ts and cli/ only.
// createSafety fixes the paper pricer and COST_RULES' kept rent here and builds the probe itself on the wiring's
// probeClient: no probe is handed in, so no caller can wire a pass probe into production (P57, C98). Its first-seen
// source is a real FirstSeenBook or nothing is built (P91): a book stamps its own clock, so no caller can make a coin
// look older. Every production vet still rejects before the probe (P74: at 'cost-rule', until C93).
// Five loops, each on its own timer chain (loops.ts): tick (the stream's notes into ingest), health (the breakers, the
// FOMO signal, the settings), p0 (cluster, clock, rent, slot), p3 (the audit pages, new pools) and tip
// (the second provider's cluster and slot). Nothing here places an order.
// What it sees is written down through `records` alone (3i-4, s.22.5): it opens no database, and a passed vet that was not
// written down is handed on as a voided one, which no entry takes.
import { createHash } from 'node:crypto';
import { createBudgetGovernor } from '../chain/budget.ts';
import { createReadClient, type OutcomeSink, type ReadClient, type ReadOutcome, type SlotReporter, type SlotView, type StreamRecycler } from '../chain/client.ts';
import type { SigEntry } from '../chain/decode.ts';
import type { ChainEvent, ChainEventCode, ChainEvents } from '../chain/events.ts';
import type { HttpTransport } from '../chain/http.ts';
import type { ProviderEndpoint } from '../chain/providers.ts';
import type { ChainFailure } from '../chain/rpc.ts';
import type { ChainTimeReading } from '../chain/time.ts';
import { createStreamGroup } from '../chain/ws-group.ts';
import type { FeedMode, SocketFactory } from '../chain/ws.ts';
import { HARD_CAPS } from '../config/caps.ts';
import type { Tunables } from '../config/tunables.ts';
import type { MonoClock, Timers, WallClock } from '../core/clock.ts';
import { base58Exact } from '../core/encode.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { Tagger } from '../core/tags.ts';
import { lamports, type Bps, type Lamports } from '../core/units.ts';
import { exactQuote, type PoolRead } from '../execution/paper-model.ts';
import { FOMO, STREAM_LOGS } from '../fomo/addresses.ts';
import { anchorOf, createBaselines, createFomoSignal, ratioBps, type AnchorReading, type AuditResult, type FomoSignal, type FomoSignalReason, type HourReading } from '../fomo/anchors.ts';
import { AUDIT_RULES, auditOf, type AuditSegment, type CompletenessWhy, type StreamAudit } from '../fomo/audit.ts';
import { FirstSeenBook } from '../fomo/first-seen.ts';
import { createFlowBook, minuteRecordOf, type CrowdFlowSnapshot, type FlowLeg, type FlowMinuteRecord, type FlowSink, type LeftOut } from '../fomo/flow.ts';
import type { GapCode, GapEvent } from '../ingest/gaps.ts';
import { createIngest, type IngestCounts, type PoolAnswer } from '../ingest/notes.ts';
import type { Venue } from '../risk/plan.ts';
import { attemptCost, reserveCapsInEffect, type ReserveCaps } from '../risk/reserve.ts';
import { CACHE_RULES, createSafetyService, createVerdictCache, type SafetyService } from '../safety/cache.ts';
import { COST_RULES, costAt, type Pricer } from '../safety/cost.ts';
import { DEPLOY_RULES, DEPLOY_SLOTS, createDeployWatch, type DeployNotes } from '../safety/deploy.ts';
import { createHeldProbe, type HeldOutcome, type HeldRequest } from '../safety/held.ts';
import { HOLDER_RULES } from '../safety/holders.ts';
import { MINT_RULES } from '../safety/mint.ts';
import { EXTENSION_POLICY, PUMP_SUPPLY } from '../safety/policy.ts';
import { PROBE_RULES, createProbe, type ProbeNotes, type ProbeService, type ProbeVenue, type UnitInterval } from '../safety/probe.ts';
import { VET_CHECKS, passed, type FirstSeen, type KeptRentSource, type RuleSource, type VenueNotes, type VetRequest, type VetVerdict } from '../safety/vet.ts';
import { EVENT_RULES } from '../venues/events.ts';
import { FEE_RULES } from '../venues/fees.ts';
import { METAPLEX_RULES } from '../venues/metaplex.ts';
import { PROGRAM_DATA_RULES } from '../venues/program-data.ts';
import type { BreakerSource, RentSource } from './approve-tx.ts';
import type { ChainCounts } from './chain-health.ts';
import { LAG_RULES, createLagWatch, createP0Plan, createP3Plan, createRentBook, createTipPlan, type P0Job, type P0Result, type P3Job } from './data-jobs.ts';
import type { AccountRent, EntryCost, SafetyVerdict } from './entry-step.ts';
import type { AlertSink, EntryLatch } from './faults.ts';
import { createFeedMeter, createReadMeter, type FeedCounts, type ReadEnds } from './feed-counts.ts';
import { createAlertLimiter } from './health-alerts.ts';
import { createHealth, type HealthCounts, type HealthLog } from './health.ts';
import { createLoop, type Loop, type LoopName } from './loops.ts';
import { createPoolReader, type PoolReadCounts, type ReasonedPoolReader } from './pool-reader.ts';
import type { Clock, SlotFeed } from './slots.ts';
import type { VerdictGuard } from './time-guard.ts';
import { createVetTally, type VetCounts } from './vet-tally.ts';

export interface SafetyWiring {
  /** The vet's and the deploy watch's view of the read client: no simulate (C60, C106). */
  readonly client: Pick<ReadClient, 'accounts' | 'programAccounts'>;
  /** The probe's view, the only field here whose type holds simulate (C60; 3h hands the ReadClient here only, C106). */
  readonly probeClient: Pick<ReadClient, 'accounts' | 'simulate'>;
  /** The stream's book, the one ingest/notes.ts writes, on the same clock as `mono` (C111). */
  readonly firstSeen: FirstSeenBook;
  readonly mono: MonoClock;
  readonly wall: WallClock;
  readonly rent: AccountRent;
  readonly tagger: Tagger;
  /** core/rng.ts's unitInterval in production: the probe's holder draw. */
  readonly random: UnitInterval;
  tunables(): Tunables;
  readonly notes: VenueNotes & DeployNotes & ProbeNotes;
}

/** No first-seen source at all: every coin is unseen, so every vet rejects 'too-young'. Tests only since 3g-7. */
export const NEVER_SEEN: FirstSeen = Object.freeze({ firstSeenMono: (): null => null });

/** The paper model's pricing, the one the fill and T1's quote use (P50, C98). */
const PAPER_PRICER: Pricer = Object.freeze({ exactQuote });

/** The kept rent exactly as COST_RULES has it (C93: null until U36's value is decided, so every cost check fails). */
const COST_KEPT_RENT: KeptRentSource = Object.freeze({ keptRentFor: (venue: 'pump-curve' | 'pumpswap') => COST_RULES.keptRentLamports[venue] });

/** Canonical JSON: keys sorted, bigints as their digits, arrays in order. */
function canonical(v: unknown): string {
  if (typeof v === 'bigint') {
    return v.toString();
  }
  if (Array.isArray(v)) {
    return `[${v.map(canonical).join(',')}]`;
  }
  if (typeof v === 'object' && v !== null) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * The rules' version (s.18.9): "r1-" and the first 16 hex characters of sha256 over the listed rules and tunables.
 * PROBE_RULES (its judging table included) and EVENT_RULES since 3f-4 (P79, C108).
 */
export function ruleVersionOf(t: Tunables): string {
  const input = {
    HOLDER_RULES,
    MINT_RULES,
    EXTENSION_POLICY,
    PUMP_SUPPLY,
    METAPLEX_RULES,
    PROGRAM_DATA_RULES,
    DEPLOY_SLOTS,
    DEPLOY_RULES,
    COST_RULES,
    CACHE_RULES,
    VET_CHECKS,
    FEE_RULES,
    PROBE_RULES,
    EVENT_RULES,
    tunables: {
      safety: t.safety,
      risk: { tokenAgeMs: t.risk.tokenAgeMs, curveProgressBps: t.risk.curveProgressBps, costRuleBps: t.risk.costRuleBps },
      paper: { pFailBps: t.paper.pFailBps },
    },
  };
  return `r1-${createHash('sha256').update(canonical(input)).digest('hex').slice(0, 16)}`;
}

/**
 * The safety service as production runs it (s.18.9, s.19.13, s.20.11): the paper pricer and the kept rent fixed here,
 * the probe built here on probeClient (the narrow client goes to the vet and the deploy watch only). A TypeError unless
 * `firstSeen` is a real book (the vet's type shows only its reading member, and A14 keeps `see` to the stream reader).
 * `selfTest` is the probe's, for VENUE_CHANGED (s.21.4). `held` is the exit loop's held probe (s.24.24): on for a venue
 * exactly while COST_RULES has its kept rent, the value every vet waits for too (P74, P239).
 */
export function createSafety(w: SafetyWiring): SafetyService & Pick<ProbeService, 'selfTest'> & { held(r: HeldRequest): Promise<HeldOutcome> } {
  const { client, probeClient, firstSeen, mono, wall, rent, tagger, random, notes } = w; // each read once
  if (!FirstSeenBook.isBook(firstSeen)) {
    throw new TypeError('createSafety needs firstSeen to be the FirstSeenBook the stream reader writes');
  }
  const tunables = w.tunables.bind(w);
  const cache = createVerdictCache();
  const deploy = createDeployWatch({
    client,
    mono,
    notes,
    voidVenues: (venues) => {
      for (const v of venues) {
        cache.voidVenue(v);
      }
    },
  });
  const rules: RuleSource = Object.freeze({
    snapshot: () => {
      const t = tunables();
      return Object.freeze({ version: ruleVersionOf(t), tunables: t });
    },
  });
  const probe = createProbe({ client: probeClient, rent, pricer: PAPER_PRICER, random, mono, notes });
  const service = createSafetyService({ client, deploy, firstSeen, mono, wall, rent, tagger, notes, probe, pricer: PAPER_PRICER, keptRent: COST_KEPT_RENT }, rules, cache);
  const held = createHeldProbe({ client, probe, maxLossBps: () => tunables().safety.maxProbeLossBps, enabled: (v) => COST_KEPT_RENT.keptRentFor(v) !== null, mono });
  return Object.freeze({ ...service, selfTest: (v: ProbeVenue) => probe.selfTest(v), held });
}

const WSOL = 'So11111111111111111111111111111111111111112';
const isAddress = (v: unknown): v is string => typeof v === 'string' && base58Exact(v, 32) !== null;

/**
 * Step 8's SafetyVerdict from a fresh pass (s.18.8), or null unless all seven conditions hold, each field read once.
 * Never throws.
 */
export function entryVerdictOf(v: VetVerdict, nowMs: number, ruleVersion: string, reserve: ReserveCaps): SafetyVerdict | null {
  try {
    const { verdict, reason, busy, checks, checkedAt, expiresAt, ruleVersion: version, venue, mint, pool, poolMinTrade, tokenAccountBytes, tokenProgram, creatorKey, probe } = v;
    if (verdict !== 'pass' || reason !== null || busy !== null || !passed(checks)) {
      return null;
    }
    if (typeof checkedAt !== 'number' || typeof expiresAt !== 'number' || typeof nowMs !== 'number' || !(checkedAt <= nowMs && nowMs < expiresAt) || !(expiresAt - checkedAt <= CACHE_RULES.passMs)) {
      return null;
    }
    if (typeof ruleVersion !== 'string' || version !== ruleVersion) {
      return null;
    }
    if ((venue !== 'pump-curve' && venue !== 'pumpswap') || !isAddress(mint) || !isAddress(pool)) {
      return null;
    }
    if (typeof poolMinTrade !== 'bigint' || poolMinTrade < HARD_CAPS.minTradeFloorLamports || poolMinTrade > HARD_CAPS.positionLamports) {
      return null;
    }
    if (!((tokenAccountBytes === 165 && tokenProgram === 'spl') || (tokenAccountBytes === 170 && tokenProgram === 'token-2022'))) {
      return null;
    }
    if (typeof creatorKey !== 'string' || creatorKey.length === 0) {
      return null;
    }
    const { outcome } = probe; // read once
    if (outcome !== 'pass') {
      return null;
    }
    return Object.freeze({
      pool: Object.freeze({ id: pool, venue, quoteMint: WSOL }),
      poolMinTrade,
      newPositionP95ExitCost: exitBudgetOf(reserve),
      wsolHelper: true,
      tokenAccountBytes,
    });
  } catch {
    return null;
  }
}

/**
 * s.18.8's newPositionP95ExitCost: risk/reserve.ts's per-position exit budget at the reserve caps in effect (3,380,000
 * at today's caps: 27 x 125,000 + 5,000), a value the reserve HOLDS for the new position. C2 (review L) keeps the
 * function's name inside risk/, so its formula is taken here from the parts risk/reserve.ts exports (attemptCost,
 * reserveCapsInEffect); a test pins it equal to positionExitBudget over random caps (P61, flagged for review R3).
 */
function exitBudgetOf(configured: ReserveCaps): Lamports {
  const caps = reserveCapsInEffect(configured);
  const attempt = attemptCost({ signatures: caps.exitSignatures, cuPrice: caps.exitCuPriceMax, cuLimit: caps.cuLimitMax, tip: lamports(0n) }, caps.baseFeePerSignature);
  return lamports(BigInt(caps.retryWindows) * BigInt(caps.attemptsPerWindow) * attempt + caps.landedTipMax);
}

/**
 * The cost rule at the entry step's own size and read (s.18.7, 3e-4): costAt with the tunables in force (read on each
 * call), the paper pricer and COST_RULES' kept rent (null today, so every figure is null: C93). ok: its costBps (risk
 * compares it with the rule); not ok: null. Never throws.
 */
export function entryCostOf(tunables: () => Tunables): EntryCost {
  return Object.freeze({
    costBpsAt: (read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports): number | null => {
      try {
        const t = tunables();
        const venue: unknown = read.venue;
        if (venue !== 'pump-curve' && venue !== 'pumpswap') {
          return null;
        }
        const c = costAt(read, inAmount, {
          pFailBps: t.paper.pFailBps,
          costRuleBps: t.risk.costRuleBps,
          tokenAccountRent,
          pricer: PAPER_PRICER,
          keptRentLamports: COST_RULES.keptRentLamports[venue],
        });
        return c.ok ? c.costBps : null;
      } catch {
        return null;
      }
    },
  });
}

// ---------------------------------------------------------------- the data plane (s.21)

/** What the plane may do with storage (app/records.ts makes the real one). No function throws. */
export interface PlaneRecords {
  /** True exactly when this verdict is stored. */
  verdict(v: VetVerdict): boolean;
  /** Every coin's record of one minute sample. */
  sample(coins: readonly FlowMinuteRecord[]): void;
  /** Stores the hours not stored yet. */
  hours(rs: readonly HourReading[]): void;
  /** Oldest first; [] when there are none or they could not be read. */
  readHours(): readonly HourReading[];
}

/**
 * The safety service whose passes are written down first (P162): a pass goes through only when `records` said exactly true;
 * else it is handed on in the form of a vet that was voided while it ran. Every other answer goes through as it is.
 */
export function recorded(s: SafetyService, records: Pick<PlaneRecords, 'verdict'> | null): SafetyService {
  const isStored = (v: VetVerdict): boolean => {
    try {
      return records !== null && (records.verdict(v) as unknown) === true;
    } catch {
      return false;
    }
  };
  return Object.freeze({
    vet: async (r: VetRequest): Promise<VetVerdict | 'bad-request'> => {
      const v = await s.vet(r);
      if (v === 'bad-request' || v.busy !== null) {
        return v;
      }
      const stored = isStored(v);
      return stored || v.verdict === 'reject' ? v : Object.freeze({ ...v, verdict: 'reject', reason: 'busy', busy: 'voided', expiresAt: v.checkedAt });
    },
    voidVenue: (v: Venue): void => {
      s.voidVenue(v);
    },
    voidAll: (): void => {
      s.voidAll();
    },
  });
}

/** The second provider (PHASE3_DESIGN s.24.39, P305, P314): the live feed, and its own word on the newest slot. No account, no price and no exit is read there. */
export interface LiveFeed {
  readonly endpoint: ProviderEndpoint;
  readonly transport: HttpTransport;
  readonly socket: SocketFactory;
  readonly mode: FeedMode;
}

export interface DataPlaneOptions {
  /** Every read but the feed's. */
  readonly endpoint: ProviderEndpoint;
  readonly transport: HttpTransport;
  /** Of another provider than `endpoint`: two words of one node are one word. */
  readonly feed: LiveFeed;
  readonly timers: Timers;
  readonly mono: MonoClock;
  /** The clock the time guard watches: chainTime's readings are taken on it. */
  readonly rawWall: WallClock;
  /** The guard's own clock, the bot's one clock for decisions. */
  readonly clock: Clock;
  readonly time: { readonly guard: VerdictGuard; note(r: ChainTimeReading): void };
  readonly slotFeed: SlotFeed;
  readonly latch: EntryLatch;
  readonly alerts: AlertSink;
  readonly log: HealthLog;
  readonly tagger: Tagger;
  readonly random: UnitInterval;
  tunables(): Tunables;
  openPositions(): number | null;
  /** null: nothing is stored, and no pass is usable (the read-only shadow, P169). */
  readonly records: PlaneRecords | null;
}

/** Numbers and fixed codes only: no coin, pool, tag, slot or signature (D13). All since construction. */
export interface DataPlaneReport {
  /** Since start(); 0 before it; it stands still after stop(). */
  readonly runMs: number;
  readonly chain: ChainCounts;
  readonly health: HealthCounts;
  readonly vets: VetCounts;
  readonly pools: PoolReadCounts;
  /** The sums over every tick and every pools answer. */
  readonly ingest: IngestCounts;
  /** The sum of `count`; an open gap once. 'mint-evicted' is made inside the flow book and never passes here. */
  readonly gaps: Readonly<Record<Exclude<GapCode, 'mint-evicted'>, number>>;
  readonly stream: { readonly bytes: number; readonly reconnects: number; readonly shareRecycles: number };
  /** How late the live feed and its trades were (C188). */
  readonly feed: FeedCounts;
  /** How the first provider's reads ended, at every priority (C188). */
  readonly reads: ReadEnds;
  /** The second provider's reads and what it said (C188): they open no breaker (P314). */
  readonly tip: ReadEnds & {
    readonly events: Readonly<Partial<Record<ChainEventCode, number>>>;
  };
  readonly audits: {
    /** Those with a coverage. */
    readonly done: number;
    readonly skipped: Readonly<Record<NonNullable<StreamAudit['skipped']>, number>>;
    /** Over the last 720 done; null: none. */
    readonly lowestBps: number | null;
    /** The lower of the middle two. */
    readonly medianBps: number | null;
    readonly markerLimit: number;
  };
  /** The minute sample: every coin's windows, by why each is or is not complete. */
  readonly windows: Readonly<Record<1 | 5 | 15, Readonly<Record<CompletenessWhy, number>>>>;
  /** Each reason of FOMO_SIGNAL: how often it opened and how long it was open, from signal step to signal step (C115). */
  readonly signal: Readonly<Record<FomoSignalReason, { readonly opened: number; readonly openMs: number }>>;
  readonly sharedSuspectsHighest: number;
  /** The book's size now. */
  readonly firstSeen: number;
  /** chainTime's 'ahead-of-feed' (C16). */
  readonly clockAheadOfFeed: number;
  readonly loops: Readonly<Record<LoopName, { readonly steps: number; readonly throws: number; readonly latestMs: number }>>;
  readonly alertsSuppressed: number;
}

export interface DataPlane {
  /** The stream and the five loops; a second start, or one after stop, does nothing. */
  start(): void;
  /** Final. */
  stop(): void;
  readonly breakers: BreakerSource;
  readonly rent: RentSource & AccountRent;
  readonly safety: SafetyService;
  readonly pools: ReasonedPoolReader;
  /** null: no trade of this coin in the last 15 minutes. */
  crowd(mint: Address): CrowdFlowSnapshot | null;
  mints(): readonly Address[];
  /** Why no pool can be priced now, for the exit loop (P244): the first that holds; null for none, and after stop(). Never throws. */
  why(): 'provider-blocked' | 'cluster' | 'slot' | null;
  /** The held probe, for the exit loop: no answer moves a sale. Never rejects; in no tally and not recorded. */
  held(r: HeldRequest): Promise<HeldOutcome>;
  entryRefusal(k: 'token-expired' | 'money-check-stale'): void;
  report(): DataPlaneReport;
}

export const PLANE_RULES = Object.freeze({
  tickMs: 250,
  /** The health loop and the p3 loop. */
  secondMs: 1_000,
  /** The p0 loop: a slot poll begins at most this long after it is due (P242). */
  p0Ms: 100,
  /** The tip loop, finer than that: else its polls are the slower ones and fall out of the first one's beat (P319). */
  tipMs: 25,
  notesPerTick: 100,
  /** The FOMO signal, the decode baseline and the settings. */
  signalMs: 10_000,
  sampleMs: 60_000,
  /** A vet, or a step of a reading loop, that runs this long is told. */
  stuckMs: 60_000,
  auditsKept: 720,
  /** C194: the second node has told no slot for so many looks of the health loop (an hour); at most one message a day. */
  quietLooks: 3_600,
  quietToldMs: 86_400_000,
});

const D = PLANE_RULES;
/** What the second provider's reads may tell the breakers (P314). */
const TIP_TOLD: ReadonlySet<ChainEventCode> = new Set<ChainEventCode>(['chain-wrong-cluster', 'chain-our-bug', 'chain-ticket-bug']);
const HELD_STOPPED: HeldOutcome = Object.freeze({ kind: 'unclear', code: 'stopped' });
const WHYS: Readonly<Record<CompletenessWhy, 0>> = Object.freeze({ 'gap-free': 0, audited: 0, pending: 0, 'hard-gap': 0, 'open-gap': 0, 'slot-unknown': 0, unaudited: 0, 'too-few': 0, 'coverage-low': 0 });
const GAPS: DataPlaneReport['gaps'] = Object.freeze({
  'seq-jump': 0,
  'new-round': 0,
  'new-generation': 0,
  shed: 0,
  malformed: 0,
  'late-id': 0,
  'queue-dropped': 0,
  oversize: 0,
  'logs-missing': 0,
  'stream-down': 0,
  'note-unreadable': 0,
  'stale-note': 0,
  'ahead-note': 0,
  'note-broken': 0,
  'note-truncated': 0,
  'note-undecoded': 0,
  'over-limit': 0,
  'dedupe-overflow': 0,
  'pool-unresolved': 0,
});
const SKIPS: DataPlaneReport['audits']['skipped'] = Object.freeze({ 'feed-unknown': 0, 'page-short': 0, 'stream-down': 0, unread: 0 });
const FLOW_MINUTES = Object.freeze([1, 5, 15] as const);
const SIGNAL_REASONS: readonly FomoSignalReason[] = Object.freeze(['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven', 'drops-unmeasured']);
/** They say that something is not known yet, not that the hour was bad: such an hour still teaches a baseline (P144, P172). */
const NOT_KNOWN: ReadonlySet<FomoSignalReason> = new Set<FomoSignalReason>(['rate-unproven', 'drops-unmeasured']);

/** Adds every number of `more` to the same one of `sum`, however deep; both have the same shape. */
function plus<T>(sum: T, more: T): T {
  if (typeof sum === 'number') {
    return (sum + (more as number)) as T;
  }
  return Object.freeze(Object.fromEntries(Object.entries(sum as object).map(([k, v]) => [k, plus(v as unknown, (more as Readonly<Record<string, unknown>>)[k])]))) as T;
}

const hasFns = (v: unknown, ...names: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');

/** When a denied read may be asked again; null for any other failure. */
const retryOf = (f: ChainFailure): number | null => (f.kind === 'denied' ? f.retryAtMs : null);

const chainAndSlotOf = (c: ReadClient): Pick<ReadClient, 'verifyCluster' | 'needsClusterCheck' | 'slot'> =>
  Object.freeze({
    verifyCluster: () => c.verifyCluster(),
    needsClusterCheck: () => c.needsClusterCheck(),
    slot: (opts: Parameters<ReadClient['slot']>[0]) => c.slot(opts),
  });

/**
 * Everything that watches the chain, built once per process and joined here (s.21.2: the order is the design's). Nothing
 * is asked and no timer runs before start(). A TypeError for a missing part; after that nothing here throws.
 */
export function createDataPlane(o: DataPlaneOptions): DataPlane {
  const { endpoint, transport, feed, timers, mono, rawWall, clock, time, slotFeed, latch, alerts, log, tagger, random, records } = o; // each read once
  if (
    typeof endpoint !== 'object' ||
    !hasFns(transport, 'post') ||
    typeof feed !== 'object' ||
    typeof feed.endpoint !== 'object' ||
    feed.endpoint.id === endpoint.id ||
    !hasFns(feed.transport, 'post') ||
    typeof feed.socket !== 'function' ||
    !hasFns(timers, 'after', 'timeoutSignal') ||
    !hasFns(mono, 'nowMs') ||
    !hasFns(rawWall, 'now') ||
    !hasFns(clock, 'now') ||
    !hasFns(time, 'note') ||
    !hasFns(time.guard, 'verdict', 'trusted') ||
    !hasFns(slotFeed, 'currentSlot', 'report') ||
    !hasFns(latch, 'set') ||
    !hasFns(alerts, 'alert') ||
    !hasFns(log, 'change') ||
    !hasFns(tagger, 'tag') ||
    !hasFns(random, 'unitInterval') ||
    !hasFns(o, 'tunables', 'openPositions') ||
    !(records === null || hasFns(records, 'verdict', 'sample', 'hours', 'readHours'))
  ) {
    throw new TypeError('the data plane needs an endpoint, a transport, a feed of another provider (its endpoint, transport and socket factory), timers, its clocks, the time guard, the slot feed, the latch, the alerts, the log, a tagger, a random source, the settings, the open positions and the records (null for none)');
  }
  const tunables = (): Tunables => o.tunables();

  // ---------------------------------------------------------------- what the loops keep

  let startedAt: number | null = null;
  let stoppedAt: number | null = null;
  let isBlocked = false;
  /** The last cluster check was good, and none has been owed since. */
  let clusterGood = false;
  let streamBytes = 0;
  let clockAheadOfFeed = 0;
  let lastSignal: FomoSignal | null = null;
  let lastSignalAt = 0;
  const reasons = new Map(SIGNAL_REASONS.map((r) => [r, { opened: 0, openMs: 0 }]));
  let baselineReady = false;
  let newAudit: AuditResult | null = null;
  /** The last audit that had a coverage. */
  let audited: { readonly at: number; readonly coverageBps: Bps } | null = null;
  let segments: readonly AuditSegment[] = [];
  let lastUpper: Slot | null = null;
  let coverages: readonly number[] = [];
  let auditsDone = 0;
  const skipped = { ...SKIPS };
  let sharedSuspectsHighest = 0;
  const windows = { 1: { ...WHYS }, 5: { ...WHYS }, 15: { ...WHYS } };
  const isStopped = (): boolean => stoppedAt !== null;
  const monoNow = (): number => {
    try {
      return mono.nowMs();
    } catch {
      return Number.NaN;
    }
  };

  // ---------------------------------------------------------------- the parts, in the design's order

  const p0 = createP0Plan();
  const tip = createTipPlan();
  const p3 = createP3Plan();
  const lag = createLagWatch();
  /** The feed's best last slot, for the lag watch alone. */
  let streamSlot: { readonly slot: bigint; readonly at: number } | null = null;
  const events: ChainEvents = Object.freeze({
    event: (e: ChainEvent): void => {
      if (isStopped()) {
        return;
      }
      if (e.code === 'chain-blocked' || e.code === 'chain-unblocked') {
        isBlocked = e.code === 'chain-blocked';
        clusterGood = clusterGood && isBlocked; // once it is open again the cluster is asked anew
        p0.blocked(isBlocked);
      }
      if (e.code === 'chain-wrong-cluster') {
        clusterGood = false; // latched in the client until a restart: every read is refused from here on
      }
      health.event(e);
    },
  });
  const governor = createBudgetGovernor({ provider: endpoint.id, mono, events });
  const feedMeter = createFeedMeter();
  const reads = createReadMeter();
  const tipCounts = { reads: createReadMeter(), events: new Map<ChainEventCode, number>() };
  /** The health loop's looks since the second node last told a slot (C194), and when that was last told. */
  let quietLooks = 0;
  let quietToldAt: number | null = null;
  /** The second provider's refusals, limits and failures stop no read of the first and open no breaker (P314): counted, and only what says "another chain" or "our bug" goes on. */
  const tipEvents: ChainEvents = Object.freeze({
    event: (e: ChainEvent): void => {
      if (isStopped()) {
        return;
      }
      tipCounts.events.set(e.code, (tipCounts.events.get(e.code) ?? 0) + 1);
      if (e.code === 'chain-blocked' || e.code === 'chain-unblocked') {
        tip.blocked(e.code === 'chain-blocked');
      }
      if (TIP_TOLD.has(e.code)) {
        health.event(e); // not `events`: what that one stops is the first provider's reads
      }
    },
  });
  /** Its own, so its bytes, its 429 and its 403 are apart from the first provider's: the feed's bytes are charged here. */
  const feedGovernor = createBudgetGovernor({ provider: feed.endpoint.id, mono, events: tipEvents });
  const limiter = createAlertLimiter({ mono, alerts, latch });
  const health = createHealth({
    mono,
    clock,
    guard: time.guard,
    stream: Object.freeze({ stats: () => stream.stats(), recycle: () => stream.recycle() }),
    slots: Object.freeze({ currentSlot: () => slotFeed.currentSlot() }),
    clusterDue: () => client.needsClusterCheck(),
    selfTest: (v) => vetting.selfTest(v),
    voidVenue: (v) => {
      vetting.voidVenue(v);
    },
    beats: () => ({ tick: loops.tick.beatMs(), health: loops.health.beatMs() }),
    openPositions: () => o.openPositions(),
    latch,
    alerts,
    log,
    limiter,
  });
  const outcomes: OutcomeSink = Object.freeze({
    outcome: (x: ReadOutcome): void => {
      if (!isStopped()) {
        reads.end(x.failure);
        health.outcomes.outcome(x);
      }
    },
  });
  /** The newest slot is what the two providers' reads say; each tells it under its own name, whatever its client calls it. */
  const slotsFrom = (channel: 'http' | 'http-2'): SlotReporter & SlotView =>
    Object.freeze({
      report: (_as: unknown, slot: unknown): void => {
        health.reported(channel);
        slotFeed.report(channel, slot);
      },
      currentSlot: () => slotFeed.currentSlot(),
    });
  /** The live feed is late (up to 118 slots measured), so its slots never reach the slot feed (P306): the lag watch alone hears them. */
  const feedSlots: SlotReporter = Object.freeze({
    report: (_as: unknown, slot: unknown): void => {
      if (typeof slot === 'bigint') {
        const at = monoNow();
        if (streamSlot === null || slot >= streamSlot.slot || !(at - streamSlot.at <= LAG_RULES.freshMs)) {
          streamSlot = { slot, at };
        }
      }
    },
  });
  /** The feed does not move the slot, so an answer ahead of it says nothing about the feed (P315): the lag watch renews it. */
  const noRecycle: StreamRecycler = Object.freeze({ recycle: () => undefined });
  const stream = createStreamGroup({
    endpoint: feed.endpoint,
    mode: feed.mode,
    socket: feed.socket,
    timers,
    mono,
    jitter: () => random.unitInterval(),
    slots: feedSlots,
    budget: Object.freeze({
      chargeStream: (bytes: number): boolean => {
        streamBytes += bytes;
        return feedGovernor.chargeStream(bytes);
      },
    }),
    events,
    logs: STREAM_LOGS,
  });
  const client: ReadClient = createReadClient({
    endpoint,
    transport,
    budget: governor,
    mono,
    wall: rawWall,
    slots: slotsFrom('http'),
    stream: noRecycle,
    events,
    outcomes,
  });
  /** All that is ever asked of the second provider: whether it is on our chain, and its slot. Nothing here holds its whole client. */
  const tipReads = chainAndSlotOf(createReadClient({
    endpoint: feed.endpoint,
    transport: feed.transport,
    budget: feedGovernor,
    mono,
    wall: rawWall,
    slots: slotsFrom('http-2'),
    stream: noRecycle,
    events: tipEvents,
    outcomes: Object.freeze({
      outcome: (x: ReadOutcome): void => {
        if (!isStopped()) {
          tipCounts.reads.end(x.failure);
        }
      },
    }),
  }));
  // C106: the whole client goes to the probe only; every other part holds an object without `simulate` and `transaction`
  const accounts: ReadClient['accounts'] = (keys, opts) => client.accounts(keys, opts);
  const vetReads = Object.freeze({ accounts, programAccounts: ((q, opts) => client.programAccounts(q, opts)) satisfies ReadClient['programAccounts'] });
  const poolReads = Object.freeze({ accounts });
  const p0Reads: Pick<ReadClient, 'verifyCluster' | 'needsClusterCheck' | 'chainTime' | 'rentExemptMinimum' | 'slot'> = Object.freeze({
    verifyCluster: () => client.verifyCluster(),
    needsClusterCheck: () => client.needsClusterCheck(),
    chainTime: (opts) => client.chainTime(opts),
    rentExemptMinimum: (bytes, opts) => client.rentExemptMinimum(bytes, opts),
    slot: (opts) => client.slot(opts),
  });
  const p3Reads: Pick<ReadClient, 'recentSignatures'> = Object.freeze({ recentSignatures: (of, q, opts) => client.recentSignatures(of, q, opts) });

  const firstSeen = new FirstSeenBook(mono);
  const flow = createFlowBook();
  const gaps = { ...GAPS };
  const openGaps = new Set<string>();
  const sink: FlowSink = Object.freeze({
    add: (l: FlowLeg): void => {
      flow.add(l);
    },
    leftOut: (l: LeftOut): void => {
      flow.leftOut(l);
    },
    gap: (g: GapEvent): void => {
      flow.gap(g);
      const key = `${g.code}:${g.fromMono}`;
      const again = openGaps.has(key);
      if (g.toMono === null) {
        openGaps.add(key);
      } else {
        openGaps.delete(key);
      }
      if (!again && g.code !== 'mint-evicted') {
        gaps[g.code] += g.count;
      }
    },
    expire: (monoMs: number): void => {
      flow.expire(monoMs);
    },
  });
  const ingest = createIngest({ tagger, firstSeen, flow: sink });
  const baselines = createBaselines();
  const signal = createFomoSignal();
  const rents = createRentBook({ mono });
  const vetting = createSafety({ client: vetReads, probeClient: client, firstSeen, mono, wall: clock, rent: rents.rent, tagger, random, tunables, notes: health.notes });
  const tally = createVetTally({ mono });
  const safety = recorded(tally.wrap(vetting), records); // the tally inside: its counts are the vets' own
  const pools = createPoolReader({ client: poolReads, timers, mono, venues: health.notes });

  // ---------------------------------------------------------------- the tick

  /** Every count since construction: an answer about no pool counts nothing and has every count's shape. */
  let total: IngestCounts = ingest.learnPools([], 0);
  let lastTickAt: number | null = null;
  const newSums = (): { markerNotes: number; liveMs: number; legs: number; decoded: number; signalOpen: boolean } => ({ markerNotes: 0, liveMs: 0, legs: 0, decoded: 0, signalOpen: false });
  /** Since the last wall minute began. */
  let minute = newSums();
  /** Accepted marker notes since the last signal step. */
  let markerNotes = 0;
  const count = (c: IngestCounts): void => {
    total = plus(total, c);
  };

  const tickStep = (): void => {
    const at = mono.nowMs();
    const feedSlot = slotFeed.currentSlot() as Slot | null;
    // with no feed slot to judge them against, the notes stay in the stream's own queue (P132)
    const notes = feedSlot === null ? [] : stream.drainLogs(D.notesPerTick);
    if (feedSlot !== null) {
      for (const n of notes) {
        feedMeter.trade(feedSlot, n.slot);
      }
    }
    const stats = stream.stats();
    const live = stats.state === 'live';
    const c = ingest.tick({ notes, stats, asked: STREAM_LOGS.length, feedSlot, monoMs: at });
    health.ingested(c, live, feedSlot !== null);
    count(c);
    markerNotes += c.markerNotes;
    minute.markerNotes += c.markerNotes;
    minute.legs += c.decode.legs;
    minute.decoded += c.decode.decoded;
    minute.liveMs += live && lastTickAt !== null ? Math.max(0, at - lastTickAt) : 0;
    lastTickAt = at;
  };

  // ---------------------------------------------------------------- the health loop

  let version = '';
  let logsMissingSince: number | null = null;
  /** The last signal step and the last sample, or the first look: both are counted from the start. */
  let signalAt: number | null = null;
  let sampledAt: number | null = null;
  let minuteOf: number | null = null;

  const snapshotOf = (mint: Address, at: number): CrowdFlowSnapshot | null =>
    flow.snapshot(mint, at, {
      ring: ingest.ledger().ring(),
      segments,
      pendingSince: ingest.oldestPendingMono(),
      firstSeenMono: firstSeen.firstSeenMono(mint),
      evidence: Object.freeze({ fomoSignalOpen: lastSignal === null || lastSignal.open, baselineReady, auditAgeMs: audited === null ? null : at - audited.at, auditCoverageBps: audited?.coverageBps ?? null }),
    });
  /** A recorder that throws against its contract changes nothing here: the loop's own throw would open DATA_STALE. */
  const toRecords = (fn: (r: PlaneRecords) => void): void => {
    try {
      if (records !== null) {
        fn(records);
      }
    } catch {
      // it reports its own faults
    }
  };
  let hoursLoaded = false;
  /** Once a process, as soon as the wall clock is trusted, whatever comes back (s.22.6). */
  const loadHours = (): void => {
    const now = clock.now();
    if (!hoursLoaded && time.guard.trusted(now)) {
      hoursLoaded = true;
      toRecords((r) => {
        baselines.load(r.readHours(), now);
      });
    }
  };
  const sample = (at: number): void => {
    const coins: FlowMinuteRecord[] = [];
    for (const mint of flow.mints()) {
      const s = snapshotOf(mint, at);
      if (s === null) {
        continue;
      }
      coins.push(minuteRecordOf(s));
      for (const w of s.windows) {
        windows[w.minutes][w.why] += 1;
      }
    }
    toRecords((r) => {
      r.sample(coins);
    });
    const suspects = flow.sharedSuspects(at);
    sharedSuspectsHighest = Math.max(sharedSuspectsHighest, suspects);
    if (suspects > 0) {
      limiter.send({ code: 'flow-shared-suspects', severity: 'info' });
    }
  };
  const signalStep = (at: number, live: boolean): void => {
    loadHours();
    const base = baselines.current(clock.now());
    baselineReady = base.ready;
    health.decodeBaseline(base.decodeShareBps);
    const s = signal.step({ monoMs: at, streamLive: live, markerNotes, logsMissingSince, baselines: base, audit: newAudit });
    markerNotes = 0;
    newAudit = null; // one audit is given to one step
    for (const [r, n] of reasons) {
      const was = lastSignal?.reasons.includes(r) ?? false;
      n.openMs += was ? at - lastSignalAt : 0;
      n.opened += !was && s.reasons.includes(r) ? 1 : 0;
    }
    lastSignal = s;
    lastSignalAt = at;
    minute.signalOpen ||= s.reasons.some((r) => !NOT_KNOWN.has(r)); // P144: such an hour teaches no baseline
    health.signal(s);
    const now = ruleVersionOf(tunables());
    if (now !== version) {
      version = now;
      vetting.voidAll(); // the settings changed (C91), or this is the first look at them
    }
    toRecords((r) => {
      r.hours(baselines.readings());
    });
  };
  const healthStep = (): void => {
    health.step();
    const at = mono.nowMs();
    const stats = stream.stats();
    const live = stats.state === 'live';
    feedMeter.look(live, slotFeed.currentSlot(), stats.lastSlot);
    quietLooks += 1;
    if (quietLooks > D.quietLooks && (quietToldAt === null || at - quietToldAt >= D.quietToldMs)) {
      quietToldAt = at;
      limiter.send({ code: 'second-node-quiet', severity: 'warn' });
    }
    logsMissingSince = live && stats.logs.live < STREAM_LOGS.length ? (logsMissingSince ?? at) : null;
    for (const name of ['p0', 'p3', 'tip'] as const) {
      const busy = loops[name].busySinceMs();
      if (busy !== null && at - busy >= D.stuckMs) {
        limiter.send({ code: `loop-stuck:${name}`, severity: 'warn' });
      }
    }
    const vet = tally.runningMs();
    if (vet !== null && vet >= D.stuckMs) {
      limiter.send({ code: 'vet-stuck', severity: 'warn' });
    }
    // a wall minute that ended goes in before anything asks for the baselines of a later hour
    const wallMinute = Math.floor(clock.now() / 60_000);
    if (minuteOf !== null && wallMinute !== minuteOf) {
      baselines.minute(minuteOf * 60_000, { markerNotes: minute.markerNotes, liveMs: minute.liveMs, decode: { legs: minute.legs, decoded: minute.decoded }, signalOpen: minute.signalOpen });
    }
    if (wallMinute !== minuteOf) {
      minuteOf = wallMinute;
      minute = newSums();
    }
    signalAt ??= at;
    sampledAt ??= at;
    if (at - sampledAt >= D.sampleMs) {
      sampledAt = at;
      sample(at);
    }
    if (at - signalAt >= D.signalMs) {
      signalAt = at;
      signalStep(at, live);
    }
  };

  // ---------------------------------------------------------------- the reads

  /** One P0 job; `done` hears its end whatever happens, or the plan would give it again at once. */
  const runP0 = async (job: P0Job): Promise<{ readonly r: P0Result; readonly retryAt: number | null }> => {
    if (job.kind === 'cluster') {
      const r = await p0Reads.verifyCluster();
      if (r.ok && !isStopped()) {
        clusterGood = true;
        health.clusterOk();
      }
      return r.ok ? { r: 'ok', retryAt: null } : { r: 'failed', retryAt: retryOf(r.failure) };
    }
    if (job.kind === 'rent') {
      const r = await p0Reads.rentExemptMinimum(job.bytes, { priority: 'P0', feature: 'rent' });
      if (!r.ok) {
        return { r: 'failed', retryAt: retryOf(r.failure) };
      }
      return { r: isStopped() || rents.learn(job.bytes, r.value) ? 'ok' : 'failed', retryAt: null }; // P150: a rent not believed is asked again
    }
    if (job.kind === 'slot') {
      const r = await p0Reads.slot({ priority: 'P0', feature: 'slot' }); // the client itself tells the feed what it read
      if (!isStopped() && lag.poll(r.ok ? r.value : null, monoNow(), streamSlot)) {
        stream.recycle(); // the next connection may reach a node that keeps up
      }
      return r.ok ? { r: 'ok', retryAt: null } : { r: 'failed', retryAt: retryOf(r.failure) };
    }
    const reading = await p0Reads.chainTime({ priority: 'P0', feature: 'clock' });
    if (isStopped()) {
      return { r: 'none', retryAt: null };
    }
    time.note(reading);
    if (reading.kind === 'time') {
      return { r: 'ok', retryAt: null };
    }
    if (reading.why === 'ahead-of-feed') {
      clockAheadOfFeed += 1;
      return { r: 'ahead-of-feed', retryAt: null };
    }
    return reading.why === 'failed' ? { r: 'failed', retryAt: retryOf(reading.failure) } : { r: 'none', retryAt: null };
  };
  /** The first provider answered its last slot poll. One that fails slowly keeps no beat: it must not hold back the only one that answers. */
  let firstAnswers = false;
  const p0Step = async (): Promise<void> => {
    const began = mono.nowMs();
    const job = p0.next(began, p0Reads.needsClusterCheck());
    if (job === null) {
      return;
    }
    if (job.kind === 'slot' && firstAnswers) {
      tip.first(began);
    }
    let end: { readonly r: P0Result; readonly retryAt: number | null } = { r: 'failed', retryAt: null };
    try {
      end = await runP0(job);
    } finally {
      firstAnswers = job.kind === 'slot' ? end.r === 'ok' : firstAnswers;
      p0.done(job, end.r, mono.nowMs(), end.retryAt, began);
    }
  };

  /** In a loop of its own: a slow answer here must not hold up the first provider's reads. */
  const tipStep = async (): Promise<void> => {
    const began = mono.nowMs();
    const job = tip.next(began, tipReads.needsClusterCheck());
    if (job === null) {
      return;
    }
    let end: { readonly ok: boolean; readonly retryAt: number | null } = { ok: false, retryAt: null };
    try {
      const r = job === 'cluster' ? await tipReads.verifyCluster() : await tipReads.slot({ priority: 'P0', feature: 'slot' });
      end = { ok: r.ok, retryAt: r.ok ? null : retryOf(r.failure) };
      quietLooks = r.ok && job === 'slot' ? 0 : quietLooks;
    } finally {
      tip.done(job, end.ok, mono.nowMs(), end.retryAt, began);
    }
  };

  const NO_PAGE: Readonly<Record<'marker' | 'signer' | 'fee-account', AnchorReading | null>> = Object.freeze({ marker: null, signer: null, 'fee-account': null });
  /** The cycle now running: what its pages said. */
  let cycle: { readonly readings: Record<'marker' | 'signer' | 'fee-account', AnchorReading | null>; audit: StreamAudit | null } = { readings: { ...NO_PAGE }, audit: null };

  const auditPage = (page: readonly SigEntry[] | null, at: number): void => {
    const { audit, segment } = auditOf({ page, feedSlot: slotFeed.currentSlot() as Slot | null, streamLive: stream.state() === 'live', previousUpper: lastUpper, monoMs: at }, { tagger, delivered: (tag) => ingest.delivered(tag) });
    cycle.audit = audit;
    segments = Object.freeze([...segments, ...(segment === null ? [] : [segment])].filter((s) => at - s.monoMs <= AUDIT_RULES.keepMs));
    lastUpper = segment?.upperSlot ?? lastUpper;
    if (audit.coverageBps !== null) {
      auditsDone += 1;
      audited = Object.freeze({ at, coverageBps: audit.coverageBps });
      coverages = [...coverages, audit.coverageBps].slice(-D.auditsKept);
    } else if (audit.skipped !== null) {
      skipped[audit.skipped] += 1;
    }
  };
  /** After the last page: the two ratios, and the one result the next signal step gets. */
  const endCycle = (): void => {
    const { marker, signer, 'fee-account': fee } = cycle.readings;
    const ratios = { signerRatioBps: marker === null || signer === null ? null : ratioBps(marker, signer), feeRatioBps: marker === null || fee === null ? null : ratioBps(fee, marker) };
    if (cycle.audit !== null) {
      newAudit = Object.freeze({ stream: cycle.audit, ...ratios });
      baselines.audit(clock.now(), newAudit);
    }
  };
  const PAGE_OF: Readonly<Record<'marker' | 'signer' | 'fee-account', Address>> = Object.freeze({ marker: FOMO.marker, signer: FOMO.signer, 'fee-account': FOMO.feeAccount });

  const runP3 = async (job: P3Job): Promise<'ok' | 'too-large' | 'failed'> => {
    if (job.kind === 'pools') {
      const keys = ingest.pendingPools();
      const r = await poolReads.accounts(keys, { priority: 'P3', feature: 'crowdflow' });
      if (!isStopped()) {
        const answer = r.ok ? keys.map((pool, i): PoolAnswer => ({ pool, owner: r.value[i]?.owner ?? null, data: r.value[i]?.data ?? null })) : 'failed';
        count(ingest.learnPools(answer, mono.nowMs()));
      }
      return r.ok ? 'ok' : 'failed';
    }
    const { kind, limit } = job;
    if (kind === 'marker') {
      cycle = { readings: { ...NO_PAGE }, audit: null };
    }
    let page: readonly SigEntry[] | null = null;
    let end: 'ok' | 'too-large' | 'failed' = 'failed';
    try {
      const r = await p3Reads.recentSignatures(PAGE_OF[kind], { limit }, { priority: 'P3', feature: kind === 'marker' ? 'audit' : 'anchors' });
      page = r.ok ? r.value : null;
      end = r.ok ? 'ok' : r.failure.kind === 'too-large' ? 'too-large' : 'failed';
    } finally {
      if (!isStopped()) {
        const at = mono.nowMs();
        cycle.readings[kind] = anchorOf(kind, page, at);
        if (kind === 'marker') {
          auditPage(page, at);
        } else if (kind === 'fee-account') {
          endCycle();
        }
      }
    }
    if (kind === 'marker' && end === 'too-large' && !isStopped()) {
      limiter.send({ code: 'audit-page-too-large', severity: 'info' });
    }
    return end;
  };
  const p3Step = async (): Promise<void> => {
    const job = p3.next(mono.nowMs(), { ready: clusterGood && !isBlocked, pendingPools: ingest.pendingPools().length });
    if (job === null) {
      return;
    }
    let end: 'ok' | 'too-large' | 'failed' = 'failed';
    try {
      end = await runP3(job);
    } finally {
      p3.done(job, end, mono.nowMs());
    }
  };

  // ---------------------------------------------------------------- the loops

  const loopOf = (name: LoopName, everyMs: number, step: () => void | Promise<void>): Loop =>
    createLoop({
      name,
      everyMs,
      timers,
      mono,
      step,
      threw: (l) => {
        health.threw(l);
      },
    });
  const loops: Readonly<Record<LoopName, Loop>> = Object.freeze({
    tick: loopOf('tick', D.tickMs, tickStep),
    health: loopOf('health', D.secondMs, healthStep),
    p0: loopOf('p0', D.p0Ms, p0Step),
    p3: loopOf('p3', D.secondMs, p3Step),
    tip: loopOf('tip', D.tipMs, tipStep),
  });

  return Object.freeze({
    start: (): void => {
      if (startedAt !== null || isStopped()) {
        return;
      }
      startedAt = monoNow();
      stream.start();
      for (const l of Object.values(loops)) {
        l.start();
      }
    },
    stop: (): void => {
      if (isStopped()) {
        return;
      }
      stoppedAt = monoNow();
      for (const l of Object.values(loops)) {
        l.stop();
      }
      stream.stop();
    },
    breakers: Object.freeze({ breakers: health.breakers }),
    rent: rents.rent,
    safety,
    pools: Object.freeze({
      read: (want, minSlot, priority) => pools.read(want, minSlot, priority),
      readWhy: (want, minSlot, priority) => pools.readWhy(want, minSlot, priority),
    } satisfies ReasonedPoolReader),
    crowd: (mint: Address): CrowdFlowSnapshot | null => {
      try {
        return snapshotOf(mint, mono.nowMs());
      } catch {
        return null; // no clock, no snapshot
      }
    },
    mints: () => flow.mints(),
    why: () => {
      if (isStopped()) {
        return null;
      }
      if (isBlocked || !clusterGood) {
        return isBlocked ? 'provider-blocked' : 'cluster';
      }
      try {
        return slotFeed.currentSlot() === null ? 'slot' : null;
      } catch {
        return 'slot';
      }
    },
    held: (r: HeldRequest): Promise<HeldOutcome> => (isStopped() ? Promise.resolve(HELD_STOPPED) : vetting.held(r)),
    entryRefusal: (k: 'token-expired' | 'money-check-stale'): void => {
      health.entryRefusal(k);
    },
    report: (): DataPlaneReport => {
      const ran = startedAt === null ? 0 : (stoppedAt ?? monoNow()) - startedAt;
      const sorted = [...coverages].sort((a, b) => a - b);
      const stats = stream.stats();
      return Object.freeze({
        runMs: Number.isFinite(ran) ? ran : 0,
        chain: health.chain(),
        health: health.counts(),
        vets: tally.counts(),
        pools: pools.counts(),
        ingest: total,
        gaps: Object.freeze({ ...gaps }),
        stream: Object.freeze({ bytes: streamBytes, reconnects: stats.reconnects, shareRecycles: stats.shareRecycles }),
        feed: feedMeter.counts(),
        reads: reads.counts(),
        tip: Object.freeze({ ...tipCounts.reads.counts(), events: Object.freeze(Object.fromEntries(tipCounts.events)) }),
        audits: Object.freeze({
          done: auditsDone,
          skipped: Object.freeze({ ...skipped }),
          lowestBps: sorted[0] ?? null,
          medianBps: sorted[Math.floor((sorted.length - 1) / 2)] ?? null,
          markerLimit: p3.markerLimit(),
        }),
        windows: Object.freeze(Object.fromEntries(FLOW_MINUTES.map((m) => [m, Object.freeze({ ...windows[m] })]))) as DataPlaneReport['windows'],
        signal: Object.freeze(Object.fromEntries([...reasons].map(([r, n]) => [r, Object.freeze({ ...n })]))) as DataPlaneReport['signal'],
        sharedSuspectsHighest,
        firstSeen: firstSeen.size(),
        clockAheadOfFeed,
        loops: Object.freeze(Object.fromEntries(Object.entries(loops).map(([name, l]) => [name, l.stats()]))) as DataPlaneReport['loops'],
        alertsSuppressed: limiter.suppressed(),
      });
    },
  });
}
