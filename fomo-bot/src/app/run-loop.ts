// The run loop (PHASE3_DESIGN s.24.9 and s.24.26, step 3k-7a): the one loop that looks after the engine once a second.
// It sees the KILL file, feeds the breakers RESOURCES and TELEGRAM_DOWN, tells of an order that runs too long, checks the
// money, settles orders a crash or a fault left behind, watches the free disk space and cleans up once a day.
// - It buys nothing, sells nothing and lifts nothing: no halt, no pause, no KILL.
// - A step is synchronous, and each job has its own try: one that throws stops no other, and waits 15 s itself.
// - KILL goes first, before any clock is read, and is not asked again once stored: it is lifted only with the bot stopped.
// - One busy write blocks the whole process for 5 s, so after a busy answer no other database job starts for 15 s (P252).
//   A pending KILL and observe() do not wait for that: the buy that asked needs the observation.
// - Every wait is on the monotonic clock; after it went back, all jobs are due at once.
// - Nothing here throws but createRunLoop.
import type { MonoClock, Timers } from '../core/clock.ts';
import { pruneBans } from '../storage/repo-flags.ts';
import { pruneRequests } from '../storage/repo-requests.ts';
import { alertSafely, persistHaltTx, persistKillTx, type EngineDeps } from './approve-tx.ts';
import { createDayWatch, observeDayTx, type DayDeps } from './day-tx.ts';
import type { ExitLoop } from './exit-loop.ts';
import { classify } from './faults.ts';
import { createLoop } from './loops.ts';
import type { OwnBreakers } from './own-breakers.ts';
import { reconcilePaperTx, type ReconcileDeps } from './reconcile-tx.ts';
import type { VerdictGuard } from './time-guard.ts';

export const RUN_LOOP_RULES = Object.freeze({
  // s.24.9
  everyMs: 1_000,
  observeMs: 5_000,
  pruneMs: 86_400_000,
  /** C45: an order held longer is told once. */
  heldMs: 300_000,
  /** ENGINE_DESIGN s.5. */
  reconcileMs: 300_000,
  /** s.24.23: when the exit loop asks, or after an error, at most once a minute. */
  reconcileAgainMs: 60_000,
  /** ARCHITECTURE s.12; RISK_POLICY s.8: 300 MB, read as the larger number (P255). */
  diskMs: 300_000,
  diskMinBytes: 314_572_800,
  /** P256: the clean-up on a clock the guard does not trust. */
  pruneAgainMs: 60_000,
  /** C188: the counts of the live feed go into the log. */
  feedMs: 600_000,
  /** P252: after a busy answer, and for a job that threw. */
  retryMs: 15_000,
});
const RULES = RUN_LOOP_RULES;

export interface RunLoopDeps {
  readonly engine: EngineDeps;
  /** The engine's (engine.time.guard). */
  readonly guard: VerdictGuard;
  readonly exits: Pick<ExitLoop, 'look' | 'needsReconcile'>;
  /** `running`: the very set the paper step and recoverAtBoot have (C168). */
  readonly reconcile: Pick<ReconcileDeps, 'decisions' | 'ids' | 'running'>;
  readonly breakers: Pick<OwnBreakers, 'step' | 'disk' | 'stop'>;
  /** The free bytes where the database is; null when nobody can say. */
  readonly freeBytes: () => number | null;
  /** Writes the counts of the live feed and the reads into the log (C188). */
  readonly tellFeed: () => void;
  readonly mono: MonoClock;
  readonly timers: Pick<Timers, 'after'>;
}

export interface RunLoop {
  /** A second call does nothing. */
  start(): void;
  /** Final; the breakers stop too. */
  stop(): void;
  /** One equity observation now (C53, C138): the entry step calls it on the line before T1. Never throws. */
  observe(): void;
}

/** The jobs that can wait: when each is due, on the monotonic clock. */
type Job = 'held' | 'feed' | 'observe' | 'reconcile' | 'disk' | 'prune';

const hasFns = (v: unknown, ...names: string[]): boolean => typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');

/** A TypeError for a missing part, and whatever the engine's clock throws: the start is refused then. */
export function createRunLoop(d: RunLoopDeps): RunLoop {
  const { engine, guard, exits, reconcile, breakers, freeBytes, tellFeed, mono, timers } = d;
  const e = engine as EngineDeps | undefined;
  const r = reconcile as RunLoopDeps['reconcile'] | undefined;
  if (
    typeof e?.db !== 'object' || // its methods are only ever called (reviews O, P, Q)
    !hasFns(e?.clock, 'now') ||
    !hasFns(e?.sentinel, 'present') ||
    !hasFns(e?.latch, 'markKill', 'set') ||
    !hasFns(e?.faults, 'report') ||
    !hasFns(e?.alerts, 'alert') ||
    !hasFns(e?.marks, 'marks') ||
    !hasFns(guard, 'verdict', 'trusted') ||
    !hasFns(exits, 'look', 'needsReconcile') ||
    !hasFns(r?.decisions, 'write') ||
    !hasFns(r?.ids, 'seedId') ||
    !hasFns(r?.running, 'has', 'values') ||
    !hasFns(breakers, 'step', 'disk', 'stop') ||
    typeof freeBytes !== 'function' ||
    typeof tellFeed !== 'function' ||
    !hasFns(mono, 'nowMs') ||
    !hasFns(timers, 'after')
  ) {
    throw new TypeError('the run loop needs the engine, its time guard, the exit loop, the parts of the reconciler, the own breakers, the free disk space, the counts of the feed, the monotonic clock and a timer');
  }
  const watch = createDayWatch({ alerts: engine.alerts, latch: engine.latch, startedAt: engine.clock.now() });
  const day: DayDeps = Object.freeze({ ...engine, time: guard, watch });
  const books: ReconcileDeps = Object.freeze({ engine, decisions: reconcile.decisions, ids: reconcile.ids, running: reconcile.running });

  let stopped = false;
  /** 'seen': the file was there and its KILL is not stored yet; it is stored even if the file is gone again. */
  let kill: 'none' | 'seen' | 'stored' = 'none';
  let killAgainAt: number | null = null;
  let killSteps = 0;
  let last = -Infinity;
  /** No database job of this loop starts before it (P252). */
  let pausedUntil = -Infinity;
  const due: Record<Job, number> = { held: -Infinity, feed: -Infinity, observe: -Infinity, reconcile: -Infinity, disk: -Infinity, prune: -Infinity };
  /** When the books are checked without anybody asking; due.reconcile is the earliest they may be checked again. */
  let booksAt = -Infinity;
  /** Since when each running order is seen here, and whether it was told. */
  const held = new Map<string, { since: number; told: boolean }>();

  /** null: the clock cannot say. */
  const monoNow = (): number | null => {
    try {
      const at: unknown = mono.nowMs();
      return typeof at === 'number' && Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };
  /** Now, after a job that may have taken seconds. */
  const after = (at: number): number => Math.max(at, monoNow() ?? at);
  const pause = (at: number): void => {
    pausedUntil = after(at) + RULES.retryMs;
  };
  /** The job threw: a fault, and it waits; a busy file holds the others back too. */
  const failed = (job: Job, at: number, err: unknown): void => {
    const f = classify(err);
    engine.faults.report('run-loop', f);
    due[job] = after(at) + RULES.retryMs;
    if (f.busy) {
      pause(at);
    }
  };
  const attempt = (job: Job, at: number, run: () => void): void => {
    try {
      run();
    } catch (err) {
      failed(job, at, err);
    }
  };

  const present = (): boolean => {
    try {
      return (engine.sentinel.present() as unknown) !== false;
    } catch {
      return true; // any doubt reads as present
    }
  };
  /** Needs no clock: without one, the next try comes after as many steps as fit in the wait. */
  const watchKill = (): void => {
    if (kill === 'stored') {
      return;
    }
    if (kill === 'none') {
      if (!present()) {
        return;
      }
      kill = 'seen';
      engine.latch.markKill(); // no buy in this process from here on, whatever the database says
    } else {
      killSteps += 1;
      const at = monoNow();
      const waits = at === null || killAgainAt === null ? killSteps < RULES.retryMs / RULES.everyMs : at < killAgainAt;
      if (waits) {
        return;
      }
    }
    if (persistKillTx(engine, 'sentinel') !== 'failed') {
      kill = 'stored';
      return;
    }
    const at = monoNow();
    killAgainAt = at === null ? null : at + RULES.retryMs;
    killSteps = 0;
    pausedUntil = Math.max(pausedUntil, killAgainAt ?? pausedUntil); // busy or broken: the other jobs keep off the file
  };

  const wallNow = (): number | null => {
    try {
      const at: unknown = engine.clock.now();
      return typeof at === 'number' && Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  const watchHeld = (at: number): void => {
    const now = new Set(reconcile.running);
    for (const id of held.keys()) {
      if (!now.has(id)) {
        held.delete(id);
      }
    }
    for (const id of now) {
      const h = held.get(id) ?? { since: at, told: false };
      held.set(id, h);
      if (!h.told && at - h.since > RULES.heldMs) {
        h.told = true;
        alertSafely(engine.alerts, engine.latch, { code: 'order-held-long', severity: 'warn' });
      }
    }
  };

  /** The exit loop looks first: marks from before a sleep are forgotten before anything is valued with them (C151). */
  const observeAt = (at: number): void => {
    exits.look(); // a throw: no observation
    due.observe = at + RULES.observeMs;
    const seen = observeDayTx(day);
    if (seen.kind === 'error' && seen.halt === 'not-tried') {
      pause(at);
    }
  };
  const observe = (): void => {
    if (stopped) {
      return;
    }
    const at = monoNow() ?? last;
    attempt('observe', at, () => observeAt(at));
  };

  const settleLeftovers = (at: number): void => {
    if (at < booksAt && !exits.needsReconcile()) {
      return;
    }
    due.reconcile = at + RULES.reconcileAgainMs;
    booksAt = at + RULES.reconcileMs;
    const done = reconcilePaperTx(books);
    if (done.kind === 'error') {
      booksAt = due.reconcile;
      if (done.code === 'error:storage-busy') {
        pause(at);
      }
    }
  };

  const freeNow = (): number | null => {
    try {
      const free: unknown = freeBytes();
      return typeof free === 'number' && Number.isFinite(free) && free >= 0 ? free : null;
    } catch {
      return null;
    }
  };
  const watchDisk = (at: number): void => {
    const free = freeNow();
    breakers.disk(free !== null);
    due.disk = at + RULES.diskMs;
    if (free === null || free >= RULES.diskMinBytes) {
      return; // an unreadable one closes entries through RESOURCES, and sets no lasting halt (P255)
    }
    const halt = persistHaltTx(engine, 'disk-db');
    if (halt === 'set') {
      alertSafely(engine.alerts, engine.latch, { code: 'disk-low', severity: 'warn' });
    } else if (halt === 'failed') {
      pause(at); // it told the owner itself
      due.disk = after(at) + RULES.retryMs;
    }
  };

  /** Only on a trusted clock: a wrong one must not delete (P256). Each of the two for itself. */
  const cleanUp = (at: number, wall: number | null): void => {
    if (wall === null || !guard.trusted(wall)) {
      due.prune = at + RULES.pruneAgainMs;
      return;
    }
    due.prune = at + RULES.pruneMs;
    attempt('prune', at, () => {
      engine.db.transaction((tx) => pruneBans(tx, wall));
    });
    if (at < pausedUntil) {
      return;
    }
    attempt('prune', at, () => {
      engine.db.transaction((tx) => pruneRequests(tx, wall));
    });
  };

  const step = (): void => {
    try {
      watchKill();
    } catch (err) {
      engine.faults.report('run-loop', classify(err));
    }

    const wall = wallNow();
    try {
      breakers.step(wall);
    } catch (err) {
      engine.faults.report('run-loop', classify(err));
    }
    const at = monoNow();
    if (at === null) {
      return;
    }
    if (at < last) {
      // the clock went back: nothing may wait for the old time to come again
      for (const job of Object.keys(due) as Job[]) {
        due[job] = -Infinity;
      }
      pausedUntil = -Infinity;
      booksAt = -Infinity;
      for (const h of held.values()) {
        h.since = at;
      }
    }
    last = at;

    if (at >= due.held) {
      attempt('held', at, () => watchHeld(at));
    }
    if (at >= due.feed) {
      attempt('feed', at, () => {
        tellFeed(); // no database job: it waits for no pause
        due.feed = at + RULES.feedMs;
      });
    }
    /** The database jobs: none starts in the pause; it stays due and runs when that ends. */
    const open = (job: Job): boolean => at >= pausedUntil && at >= due[job];
    if (open('observe')) {
      attempt('observe', at, () => observeAt(at));
    }
    if (open('reconcile')) {
      attempt('reconcile', at, () => settleLeftovers(at));
    }
    if (open('disk')) {
      attempt('disk', at, () => watchDisk(at));
    }
    if (open('prune')) {
      attempt('prune', at, () => cleanUp(at, wall));
    }
  };

  const loop = createLoop<'run'>({ name: 'run', everyMs: RULES.everyMs, timers, mono, step, threw: () => undefined });

  return Object.freeze({
    start: (): void => {
      loop.start();
    },
    stop: (): void => {
      stopped = true;
      loop.stop();
      breakers.stop();
    },
    observe,
  });
}
