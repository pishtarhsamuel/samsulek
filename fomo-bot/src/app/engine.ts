// The paper engine's start (STORAGE_DESIGN.md s.16.6; conditions C1, C7, C13, C21, C64, C65 and review
// T's conditions for 6d-3), the process's composition root for storage and approvals:
// 1. the inputs are checked (a TypeError), the time guard is made from the raw wall and monotonic clocks
//    (step 7g: its guarded clock is the one clock every part below reads, R11), and the slot feed, before
//    anything touches a file;
// 2. bootStorage (app/storage-boot.ts) runs every start-up check, with the KILL file and the audit
//    anchor of the run folder; its refusal (a BootError, the database already closed) comes through;
// 3. on the boot's latch (KILL already marked when it is on): the fault sink, whose disk trouble
//    stores the disk-db halt and whose first fatal fault calls the caller's onFatal; exactly one paper
//    authority, bound to the database and the one slot feed, its mode asserted (C64); the data plane
//    (step 3h-6: the chain clients, the stream, the vets and the health that opens the breakers), made here and
//    started by the caller; the deps the app/ transactions need, with the plane's rent and its breakers joined to the
//    caller's; and the redeemer, the only thing the executor gets (C65).
// Any throw after the boot closes the database and alerts. Paper only: there is no live start here,
// and Phase 8 adds one with its own review. Only cli/ may import this file (the architecture test),
// and nothing in cli/ starts it yet (a later step, with the run lock of the ops step).
// startReadOnlyShadow (PHASE3_DESIGN s.21.9, C115) runs the data plane alone and counts: no database, no file, no
// authority, token, redeemer or executor, so nothing in it could place an order.
import path from 'node:path';
import type { MonoClock, WallClock } from '../core/clock.ts';
import { unitInterval, type Rng } from '../core/rng.ts';
import type { Address } from '../core/solana.ts';
import type { ChainTimeReading } from '../chain/time.ts';
import type { Tunables } from '../config/tunables.ts';
import type { ApprovalRedeemer } from '../risk/approval.ts';
import type { BreakerState } from '../risk/blocks.ts';
import { readActivePositions } from '../storage/repo-book.ts';
import { canonicalPoolPda, curvePda } from '../venues/pda.ts';
import { WSOL } from '../venues/programs.ts';
import { persistHaltTx, type BreakerSource, type EngineDeps, type MarkReader, type PaperIdentity, type RentSource, type StoreDeps } from './approve-tx.ts';
import { createEngineAuthority } from './authority.ts';
import { createDataPlane, type DataPlane, type DataPlaneOptions, type DataPlaneReport } from './data-plane.ts';
import { createExitWatch } from './exit-watch.ts';
import { createEntryLatch, createFaultSink, type Alert, type AlertSink } from './faults.ts';
import type { HealthLog } from './health.ts';
import { createRecords, type RecordCounts } from './records.ts';
import { createAnchorFile, createKillSentinel } from './run-files.ts';
import { createSlotFeed, type SlotFeed, type SlotFeedOptions } from './slots.ts';
import { readActiveConfig } from './snapshot.ts';
import { bootStorage, type BootOptions, type BootReport } from './storage-boot.ts';
import { bootTagger } from './tags.ts';
import { createTimeGuard, type VerdictGuard } from './time-guard.ts';

export interface PaperEngineOptions {
  /** The boot's options but the four the engine makes or shares: the clock, the alerts, the KILL file and the anchor. */
  readonly boot: Omit<BootOptions, 'clock' | 'alerts' | 'sentinel' | 'anchors'>;
  /** systemWall and systemMono from cli/ (the same ones the read client gets); the engine guards them. */
  readonly wall: WallClock;
  readonly mono: MonoClock;
  /** systemRng from cli/; tests pass their own. */
  readonly rng: Rng;
  readonly alerts: AlertSink;
  readonly marks: MarkReader;
  /** What the data plane reads and hears with, from cli/: the engine makes the plane itself (P138). */
  readonly data: Pick<DataPlaneOptions, 'endpoint' | 'transport' | 'feed' | 'timers'>;
  /** Every change of a breaker, with its reason. */
  readonly log: HealthLog;
  /** Breakers the plane does not know (Telegram, resources): joined to the plane's, never instead of them. */
  readonly breakers: BreakerSource;
  readonly identity: PaperIdentity;
  readonly slotOptions: Omit<SlotFeedOptions, 'clock' | 'alerts'>;
  /** The run loop's exit (a later step): called once, for the first fatal fault. */
  readonly onFatal: (code: string) => void;
}

export interface PaperEngine {
  /** For the app/ transactions (T1, the small writes). */
  readonly deps: EngineDeps;
  /** For the executor: redeem only, never the issuer or the verifier (review N security 2, C65). */
  readonly redeemer: ApprovalRedeemer;
  /** For the exit loop: how far the authority's highest slot stands above the feed's (P281). */
  readonly slotLead: () => bigint | null;
  /** The chain clients report the slot here (a later step); the deps and the authority read it. */
  readonly slotFeed: SlotFeed;
  /** The one time guard: the loop notes each chainTime reading, and the day observation takes the guard. */
  readonly time: { readonly guard: VerdictGuard; note(r: ChainTimeReading): void };
  /** The ids the steps draw; seedId is one paper seed per order (step 8e, ENGINE_DESIGN s.17). */
  readonly ids: { positionId(): string; orderId(): string; seedId(): string };
  readonly report: BootReport;
  /** How many positions are open now, from the database; throws when it cannot be read (the stop's last message, s.24.27). */
  readonly openPositions: () => number;
  /** Made, not started: no request and no timer before its start(). */
  readonly data: DataPlane;
  /** What Phase 3's records wrote, and what kept them from it (/status, C119). */
  readonly records: { counts(): RecordCounts };
  /** Stops the data plane, closes the records, then the database; a second call does nothing. */
  close(): void;
}

const hasFns = (v: unknown, ...members: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && members.every((m) => typeof (v as Record<string, unknown>)[m] === 'function');
const isText = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
/** createDataPlane checks them again, but only after the boot: a missing part must not cost a boot. */
const isDataParts = (v: unknown): boolean => {
  const partsOf = (x: unknown): Readonly<Record<string, unknown>> => (typeof x === 'object' && x !== null ? (x as Readonly<Record<string, unknown>>) : {});
  const isEndpoint = (x: unknown): boolean => ['id', 'httpUrl', 'wsUrl'].every((k) => isText(partsOf(x)[k]));
  const { endpoint, transport, feed, timers } = partsOf(v);
  const live = partsOf(feed);
  return (
    isEndpoint(endpoint) &&
    hasFns(transport, 'post') &&
    isEndpoint(live['endpoint']) &&
    partsOf(live['endpoint'])['id'] !== partsOf(endpoint)['id'] &&
    hasFns(live['transport'], 'post') &&
    typeof live['socket'] === 'function' &&
    hasFns(timers, 'after', 'timeoutSignal')
  );
};

/**
 * C64: the authority the engine made serves paper and can issue. createEngineAuthority writes the mode
 * as a literal, so this only fails if that file changes; it is exported so its refusals are tested.
 */
export function assertPaperAuthority(a: { readonly issuer: unknown; readonly redeemer: unknown }): void {
  const { issuer, redeemer } = a;
  if (!hasFns(issuer, 'issue') || !hasFns(redeemer, 'redeem') || (redeemer as { readonly mode?: unknown }).mode !== 'paper') {
    throw new TypeError('the paper engine needs one paper authority with an issuer and a redeemer');
  }
}

const UNKNOWN: BreakerState = Object.freeze({ name: 'DATA_STALE', scope: Object.freeze({ kind: 'all' }), until: null });

/**
 * The plane's breakers, then the caller's: nothing merged, nothing dropped, so the caller can add a block and never
 * end one. When the caller's source throws, or gives no list, everything is blocked.
 */
function joinBreakers(plane: BreakerSource, more: BreakerSource): BreakerSource {
  return Object.freeze({
    breakers: (): readonly BreakerState[] => {
      const list = plane.breakers();
      try {
        const others: unknown = more.breakers();
        if (Array.isArray(others)) {
          return Object.freeze([...list, ...(others as readonly BreakerState[])]);
        }
      } catch {
        // as no list
      }
      return Object.freeze([...list, UNKNOWN]);
    },
  });
}

export function startPaperEngine(o: PaperEngineOptions): PaperEngine {
  const { wall, mono, rng, alerts, marks, data, log, breakers, identity, slotOptions, onFatal } = o; // each read once
  const boot = typeof o.boot === 'object' && o.boot !== null ? { ...o.boot } : null;
  if (
    typeof onFatal !== 'function' ||
    !hasFns(rng, 'approvalKey', 'tokenId', 'positionId', 'orderId', 'seedId') ||
    !hasFns(alerts, 'alert') ||
    !hasFns(marks, 'marks') ||
    !isDataParts(data) ||
    !hasFns(log, 'change') ||
    !hasFns(breakers, 'breakers') ||
    !hasFns(identity, 'tokenAccountOf') ||
    !isText(identity.wallet) ||
    !isText(identity.wsolMint) ||
    boot === null ||
    typeof boot.dataDir !== 'string' ||
    typeof boot.runDir !== 'string'
  ) {
    throw new TypeError('the paper engine needs onFatal, an Rng, the wall and monotonic clocks, the alerts, the marks, the parts of the data plane, the health log, the breakers, the paper identity and the boot options');
  }
  const guarded = createTimeGuard({ raw: wall, mono }); // no clocks, or clocks that give no numbers: a TypeError here, before the boot
  const clock = guarded.clock;
  // the guard's own functions are only called here (the restricted-file rule): the loop gets a wrapper
  const time = Object.freeze({ guard: guarded.guard, note: (r: ChainTimeReading): void => guarded.note(r) });
  const slotFeed = createSlotFeed({ ...slotOptions, clock, alerts }); // bad slot options throw here, before the boot
  // the boot checks that runDir is a plain name inside the data folder before either file is touched
  const runDir = path.join(boot.dataDir, boot.runDir);
  const sentinel = createKillSentinel(runDir);
  const anchors = createAnchorFile(runDir);
  const booted = bootStorage({ ...boot, clock, alerts, sentinel, anchors });
  const { db, latch } = booted;
  try {
    // a disk fault or a busy storm stores the disk-db halt; persistHaltTx never reports its own
    // failure back here (review T), so a full disk asks for the halt once per fault, not without end
    const faults = createFaultSink({ latch, alerts, clock, onFatal, onDiskTrouble: () => void persistHaltTx(store, 'disk-db') });
    const store: StoreDeps = Object.freeze({ db, clock, slots: slotFeed, latch, faults, alerts, anchors });
    const authority = createEngineAuthority({ db, clock, slots: slotFeed, rng, faults, latch, sentinel });
    assertPaperAuthority(authority);
    const { endpoint, transport, feed, timers } = data;
    const records = createRecords({ db, clock, guard: guarded.guard, mono, faults, alerts });
    const plane = createDataPlane({
      endpoint,
      transport,
      feed,
      timers,
      mono,
      rawWall: wall,
      clock,
      time,
      slotFeed,
      latch,
      alerts,
      log,
      tagger: bootTagger(),
      random: Object.freeze({ unitInterval: (): number => unitInterval() }),
      tunables: (): Tunables => readActiveConfig(db).tunables,
      openPositions: (): number => readActivePositions(db).length,
      records,
    });
    const deps: EngineDeps = Object.freeze({
      mode: 'paper',
      db,
      clock,
      slots: slotFeed,
      issuer: authority.issuer,
      marks,
      rent: plane.rent,
      breakers: joinBreakers(plane.breakers, breakers),
      identity,
      sentinel,
      latch,
      faults,
      alerts,
      exitWatch: createExitWatch({ alerts, clock, latch }),
      anchors,
    });
    const ids = Object.freeze({ positionId: (): string => rng.positionId(), orderId: (): string => rng.orderId(), seedId: (): string => rng.seedId() });
    const close = (): void => {
      try {
        plane.stop();
      } finally {
        records.close(); // a vet that ends late writes nothing
        db.close();
      }
    };
    return Object.freeze({ deps, redeemer: authority.redeemer, slotLead: () => authority.slotLead(), slotFeed, time, ids, report: booted.report, openPositions: (): number => readActivePositions(db).length, data: plane, records: Object.freeze({ counts: () => records.counts() }), close });
  } catch (e) {
    db.close();
    try {
      alerts.alert(Object.freeze({ code: 'engine-start-failed', severity: 'fatal' }));
    } catch {
      // the start is refused below either way
    }
    throw e;
  }
}

export interface ShadowOptions {
  readonly data: PaperEngineOptions['data'];
  readonly wall: WallClock;
  readonly mono: MonoClock;
  readonly slotOptions: PaperEngineOptions['slotOptions'];
  readonly tunables: Tunables;
  /** 0 to 40 safety vets in the whole run, a pool's after its curve's included. */
  readonly maxVets: number;
}

/** Numbers and fixed codes only: never a coin, a pool, a tag, a slot or a signature. */
export interface ShadowReport {
  readonly data: DataPlaneReport;
  /** By Alert.code, as the sink got them. */
  readonly alerts: Readonly<Record<string, number>>;
}

export interface ShadowRun {
  stop(): void;
  report(): ShadowReport;
}

const SHADOW = Object.freeze({ maxVets: 40, lookMs: 1_000, youngVets: 3, everyMs: 60_000, knownMs: 240_000, maxKnown: 20_000 });

/**
 * C115: the data plane against the real chain, to count what it does. Nothing is stored and nothing could trade. The
 * first coins the stream shows are vetted at once (to see 'too-young'), then one a minute that it has known for 4
 * minutes: its curve, and the canonical pool when the curve is complete. A coin is vetted once.
 */
export function startReadOnlyShadow(o: ShadowOptions): ShadowRun {
  const { data, wall, mono, slotOptions, tunables, maxVets } = o; // each read once
  if (!isDataParts(data) || typeof tunables !== 'object' || tunables === null || !Number.isInteger(maxVets) || maxVets < 0 || maxVets > SHADOW.maxVets) {
    throw new TypeError(`the shadow needs the data plane's parts, the settings and 0 to ${SHADOW.maxVets} vets`);
  }
  const guarded = createTimeGuard({ raw: wall, mono });
  let isOver = false;
  const heard = new Map<string, number>();
  const alerts: AlertSink = Object.freeze({
    alert: (a: Alert): void => {
      heard.set(a.code, (heard.get(a.code) ?? 0) + 1);
    },
  });
  const { endpoint, transport, feed, timers } = data;
  /** A vet that still runs at stop() asks the chain nothing more: the plane does not end it. */
  const untilStop = (t: DataPlaneOptions['transport']): DataPlaneOptions['transport'] =>
    Object.freeze({
      post: (r: Parameters<DataPlaneOptions['transport']['post']>[0]): ReturnType<DataPlaneOptions['transport']['post']> =>
        isOver ? Promise.resolve(Object.freeze({ kind: 'shutdown', bytes: 0 })) : t.post(r),
    });
  const plane = createDataPlane({
    endpoint,
    transport: untilStop(transport),
    feed: Object.freeze({ ...feed, transport: untilStop(feed.transport) }),
    timers,
    mono,
    rawWall: wall,
    clock: guarded.clock,
    time: Object.freeze({ guard: guarded.guard, note: (r: ChainTimeReading): void => guarded.note(r) }),
    slotFeed: createSlotFeed({ ...slotOptions, clock: guarded.clock, alerts }),
    latch: createEntryLatch(),
    alerts,
    log: Object.freeze({ change: (): void => undefined }), // the report counts the changes
    tagger: bootTagger(),
    random: Object.freeze({ unitInterval: (): number => unitInterval() }),
    tunables: (): Tunables => tunables,
    openPositions: (): number => 0,
    records: null, // nothing is stored, and so no pass is usable (s.22.7)
  });

  /** When this run first saw each coin, also one that left the stream and came back; full, it takes no other (P154). */
  const known = new Map<Address, number>();
  const taken = new Set<Address>();
  let asked = 0;
  let lastAt = Number.NEGATIVE_INFINITY;
  let cancel: (() => void) | null = null;
  let last: ShadowReport | null = null;

  const vet = async (mint: Address, venue: 'pump-curve' | 'pumpswap', pool: Address): Promise<string | null> => {
    if (isOver || asked >= maxVets) {
      return null;
    }
    asked += 1;
    const v = await plane.safety.vet({ mint, venue, pool, priority: 'P1', feature: 'safety' });
    return v === 'bad-request' ? v : v.reason;
  };
  const vetCoin = async (mint: Address): Promise<void> => {
    if ((await vet(mint, 'pump-curve', curvePda(mint))) === 'curve-complete') {
      await vet(mint, 'pumpswap', canonicalPoolPda(mint, WSOL));
    }
  };
  const failed = (): void => {
    if (!isOver) {
      alerts.alert({ code: 'shadow-vet-failed', severity: 'bug' });
    }
  };
  /** The coins to vet at this look. */
  const due = (at: number): readonly Address[] => {
    const listed = plane.mints();
    for (const m of listed) {
      if (!known.has(m) && known.size < SHADOW.maxKnown) {
        known.set(m, at);
      }
    }
    const fresh = listed.filter((m) => !taken.has(m));
    if (taken.size < SHADOW.youngVets) {
      return fresh.slice(0, SHADOW.youngVets - taken.size);
    }
    const one = at - lastAt >= SHADOW.everyMs ? fresh.find((m) => at - (known.get(m) ?? at) >= SHADOW.knownMs) : undefined;
    return one === undefined ? [] : [one];
  };
  const look = (): void => {
    const at = mono.nowMs();
    for (const mint of due(at)) {
      taken.add(mint);
      lastAt = at;
      vetCoin(mint).catch(failed); // its answer holds no look up
    }
  };
  const arm = (): void => {
    cancel = timers.after(SHADOW.lookMs, () => {
      arm();
      try {
        look();
      } catch {
        failed();
      }
    });
  };
  const now = (): ShadowReport => Object.freeze({ data: plane.report(), alerts: Object.freeze(Object.fromEntries(heard)) });
  plane.start();
  arm();
  return Object.freeze({
    stop: (): void => {
      if (isOver) {
        return;
      }
      isOver = true;
      cancel?.();
      plane.stop();
      last = now(); // what a late answer still changes is not the run's
    },
    report: (): ShadowReport => last ?? now(),
  });
}
