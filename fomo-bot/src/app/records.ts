// What Phase 3 writes down, and what happens when it cannot (PHASE3_DESIGN s.22.4; step 3i-3): each finished vet, the ten
// busiest coins once a minute, FOMO's normal rates once an hour. These rows are records, never permissions; but a passed
// vet that could not be stored may not be used (the plane asks `verdict` and hands it on only for true).
// - Every write is one transaction, only while the wall clock is trusted (P166): a wrong clock would prune what is new.
// - After a write that failed, found the database busy or took over 250 ms there is none for five minutes (P163, P164):
//   everything runs on one thread, and the exits need the same disk. Entries wait with it; exits never do.
// - A busy database is not told to the fault sink: three busy faults store a halt that only the owner lifts, and a note
//   that waited must not do that. Every other fault goes the usual way (a full disk halts, a foreign address latches).
// No function throws. app/engine.ts alone makes one (architecture rule), and the read-only shadow gets none.
import { addFlowSample, addHour, pruneFlow, readHours, type FlowRow } from '../storage/repo-flow.ts';
import { addVerdict, pruneVerdicts, type VerdictRecord } from '../storage/repo-safety.ts';
import { classify, type AlertSink, type FaultSink } from './faults.ts';
import type { MonoClock } from '../core/clock.ts';
import type { HourReading } from '../fomo/anchors.ts';
import type { FlowMinuteRecord } from '../fomo/flow.ts';
import type { VetVerdict } from '../safety/vet.ts';
import type { Db } from '../storage/sqlite.ts';
import type { PlaneRecords } from './data-plane.ts';
import type { Clock } from './slots.ts';
import type { TimeGuard } from './time-guard.ts';

export const RECORD_RULES = Object.freeze({
  /** The coins of one minute sample (P160). */
  topCoins: 10,
  /** A write over this is slow... */
  slowMs: 250,
  /** ...and after a slow, busy or failed one there is none for this long. */
  pauseMs: 300_000,
  alertEveryMs: 3_600_000,
});
/** The largest amount the chain can hold (core/units.ts has the same; this file imports the writers and the faults alone, A12). */
const U64_MAX = 2n ** 64n - 1n;

export interface RecordCounts {
  readonly verdicts: number;
  readonly samples: number;
  readonly flowRows: number;
  /** Coins left out of a written sample for an amount no chain can hold (P173). */
  readonly impossible: number;
  readonly hours: number;
  readonly pruned: number;
  /** Calls that wrote nothing: the clock was not trusted; a pause; `at` not later than the newest. */
  readonly noClock: number;
  readonly paused: number;
  readonly notLater: number;
  readonly failed: number;
  readonly slow: number;
  /** The longest write, in ms. */
  readonly longestMs: number;
}

export interface Records extends PlaneRecords {
  counts(): RecordCounts;
  close(): void;
}

export interface RecordsOptions {
  readonly db: Db;
  readonly clock: Clock;
  readonly guard: TimeGuard;
  readonly mono: MonoClock;
  readonly faults: FaultSink;
  readonly alerts: AlertSink;
}

/** A cost over what a number holds exactly is written as that (P174); the vet judged the exact one. */
const capped = (bps: number | null): number | null => (bps === null ? null : Math.min(bps, Number.MAX_SAFE_INTEGER));

/** The row of a finished vet: its codes and numbers, each read once; no creator, no pool, no check's numbers (P159). */
export function verdictRecordOf(v: VetVerdict, at: number): VerdictRecord {
  const { checks, estCostBps, holders, probe, reason, ruleVersion } = v;
  const failed = checks.find((c) => c.result !== 'pass');
  return {
    at,
    mint: v.mint,
    venue: v.venue,
    verdict: v.verdict,
    reason: reason as VerdictRecord['reason'], // 'busy' is refused by the repository
    failedCheck: failed === undefined ? null : failed.name,
    ruleVersion: ruleVersion === '' ? null : ruleVersion,
    slot: v.slot,
    tokenProgram: v.tokenProgram,
    liquidity: v.liquidityLamports,
    poolMinTrade: v.poolMinTrade,
    costMinBps: capped(estCostBps.atMin),
    costMaxBps: capped(estCostBps.atMax),
    holders:
      holders === null
        ? null
        : {
            accounts: holders.accounts,
            owners: holders.owners,
            top10Bps: holders.top10Bps,
            largestBps: holders.largestBps,
            venueHeldBps: holders.excludedBps,
            creatorBps: holders.creatorBps,
          },
    // without its check in the list no probe ran, whatever the summary says
    probe: checks.some((c) => c.name === 'sell-probe') ? { outcome: probe.outcome, attempts: probe.attempts, lossBps: probe.lossBps } : null,
  };
}

/**
 * The coins traded in the last 5 minutes, and the windows of the ten with the most buyers (then legs, then name). A coin
 * with an amount no chain can hold was made up by the data server: it is left out and counted, the others stay (P173).
 */
export function busiest(coins: readonly FlowMinuteRecord[]): { readonly coins: number; readonly rows: readonly FlowRow[]; readonly impossible: number } {
  const possible = coins.filter((c) => c.windows.every((w) => w.buyLamports <= U64_MAX && w.sellLamports <= U64_MAX && (w.medianBuyLamports ?? 0n) <= U64_MAX));
  const active = possible.flatMap((c) => {
    const five = c.windows.find((w) => w.minutes === 5);
    return five === undefined || five.legs === 0 ? [] : [{ c, buyers: five.distinctBuyers, legs: five.legs }];
  });
  active.sort((a, b) => b.buyers - a.buyers || b.legs - a.legs || (a.c.mint < b.c.mint ? -1 : 1));
  const rows = active.slice(0, RECORD_RULES.topCoins).flatMap(({ c }) =>
    c.windows.map((w): FlowRow => ({
      mint: c.mint,
      minutes: w.minutes,
      why: w.why,
      legs: w.legs,
      buys: w.buys,
      noUserLegs: w.noUserLegs,
      solLegs: w.solLegs,
      distinctBuyers: w.distinctBuyers,
      distinctSellers: w.distinctSellers,
      leftOutLegs: w.leftOutLegs,
      buyLamports: w.buyLamports,
      sellLamports: w.sellLamports,
      medianBuy: w.medianBuyLamports,
      topBuyerBps: w.topBuyerShareBps,
      sameSlotBps: w.sameSlotBuyShareBps,
      sameSizeBps: w.identicalSizeShareBps,
      accelerationBps: w.minutes === 1 ? c.accelerationBps : null,
    })),
  );
  return { coins: active.length, rows, impossible: coins.length - possible.length };
}

const hasFns = (v: unknown, ...names: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && names.every((n) => typeof (v as Record<string, unknown>)[n] === 'function');

/** A moment on the monotonic clock; 'unknown' when it could not be read then. */
type Mark = number | 'unknown';

export function createRecords(o: RecordsOptions): Records {
  const { db, clock, guard, mono, faults, alerts } = o;
  if (typeof db !== 'object' || db === null || !hasFns(clock, 'now') || !hasFns(guard, 'trusted') || !hasFns(mono, 'nowMs') || !hasFns(faults, 'report') || !hasFns(alerts, 'alert')) {
    throw new TypeError('the records need the database, the clock, the time guard, the monotonic clock, the fault sink and the alert sink');
  }
  const n = { verdicts: 0, samples: 0, flowRows: 0, impossible: 0, hours: 0, pruned: 0, noClock: 0, paused: 0, notLater: 0, failed: 0, slow: 0, longestMs: 0 };
  const storedVerdicts = new WeakSet<VetVerdict>();
  const storedHours = new Set<number>();
  let closed = false;
  let pause: Mark | null = null;
  let alerted: Mark | null = null;

  const monoNow = (): Mark => {
    try {
      const t = mono.nowMs();
      return Number.isFinite(t) ? t : 'unknown';
    } catch {
      return 'unknown';
    }
  };
  /** True once `ms` have passed since the mark, both ends read. */
  const passed = (since: Mark, now: Mark, ms: number): boolean => since !== 'unknown' && now !== 'unknown' && now - since >= ms;
  const contained = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // the sinks do not throw; if one does, a record is still no reason to stop the bot
    }
  };
  const startPause = (at: Mark, why: 'busy' | 'slow' | null): void => {
    pause = at;
    if (why !== null && (alerted === null || passed(alerted, at, RECORD_RULES.alertEveryMs))) {
      alerted = at;
      contained(() => {
        alerts.alert(Object.freeze({ code: 'records-paused', severity: 'warn', codes: Object.freeze([why]) }));
      });
    } else if (alerted === 'unknown') {
      alerted = at; // the hour runs from the first moment that could be read
    }
  };
  const inPause = (): boolean => {
    if (pause === null) {
      return false;
    }
    const at = monoNow();
    if (passed(pause, at, RECORD_RULES.pauseMs)) {
      pause = null;
      return false;
    }
    if (pause === 'unknown') {
      pause = at;
    }
    return true;
  };
  const failed = (e: unknown): void => {
    n.failed += 1;
    const fault = classify(e);
    startPause(monoNow(), fault.busy ? 'busy' : null);
    if (!fault.busy) {
      contained(() => {
        faults.report('record', fault);
      });
    }
  };
  const trustedNow = (): number | null => {
    try {
      const now = clock.now();
      return guard.trusted(now) === true ? now : null;
    } catch {
      return null;
    }
  };

  // Each write below is begin, one transaction written in place (C32: nothing in it catches), then ended or failed.
  /** The time to write with and the moment it began, or null when nothing may be written now. */
  const begin = (): { readonly now: number; readonly from: Mark } | null => {
    if (inPause()) {
      n.paused += 1;
      return null;
    }
    const now = trustedNow();
    if (now === null) {
      n.noClock += 1;
      return null;
    }
    return { now, from: monoNow() };
  };
  /** After the commit: a slow write starts a pause, and so does one whose time could not be read. */
  const ended = (from: Mark): void => {
    const to = monoNow();
    const took = from === 'unknown' || to === 'unknown' ? null : to - from;
    if (took !== null && took > n.longestMs) {
      n.longestMs = took;
    }
    if (took === null || took > RECORD_RULES.slowMs) {
      n.slow += 1;
      startPause(to, 'slow');
    }
  };

  return Object.freeze({
    verdict(v: VetVerdict): boolean {
      try {
        if (storedVerdicts.has(v)) {
          return true; // it is in the file, also in a pause and after close
        }
        if (closed || v.busy !== null) {
          return false;
        }
        const w = begin();
        if (w === null) {
          return false;
        }
        const row = verdictRecordOf(v, w.now);
        db.transaction((tx) => {
          addVerdict(tx, row);
        });
        ended(w.from);
        n.verdicts += 1;
        storedVerdicts.add(v);
        return true;
      } catch (e) {
        failed(e);
        return false;
      }
    },
    sample(coins: readonly FlowMinuteRecord[]): void {
      if (closed) {
        return;
      }
      try {
        const w = begin();
        if (w === null) {
          return;
        }
        const { impossible, ...s } = busiest(coins);
        const { stored, pruned } = db.transaction((tx) => {
          const isStored = addFlowSample(tx, { at: w.now, ...s });
          const verdicts = pruneVerdicts(tx, w.now);
          const old = pruneFlow(tx, w.now);
          return { stored: isStored, pruned: verdicts + old.flow + old.hours };
        });
        ended(w.from);
        n.pruned += pruned;
        if (!stored) {
          n.notLater += 1;
          return;
        }
        n.impossible += impossible;
        if (s.rows.length > 0) {
          n.samples += 1;
          n.flowRows += s.rows.length;
        }
      } catch (e) {
        failed(e);
      }
    },
    hours(rs: readonly HourReading[]): void {
      if (closed) {
        return;
      }
      try {
        const fresh = rs.filter((r) => !storedHours.has(r.hourUtcMs)).sort((a, b) => a.hourUtcMs - b.hourUtcMs);
        if (fresh.length === 0) {
          return;
        }
        const w = begin();
        if (w === null) {
          return;
        }
        const added = db.transaction((tx) => fresh.filter((r) => addHour(tx, r)).length);
        ended(w.from);
        n.hours += added;
        for (const r of fresh) {
          storedHours.add(r.hourUtcMs);
        }
      } catch (e) {
        failed(e);
      }
    },
    readHours(): readonly HourReading[] {
      if (closed) {
        return Object.freeze([]);
      }
      try {
        const rows = readHours(db, clock.now()) as readonly HourReading[];
        for (const r of rows) {
          storedHours.add(r.hourUtcMs);
        }
        return rows;
      } catch (e) {
        failed(e);
        return Object.freeze([]);
      }
    },
    counts: (): RecordCounts => Object.freeze({ ...n }),
    close(): void {
      closed = true;
    },
  });
}
