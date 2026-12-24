// The exit loop (docs/PHASE3_DESIGN.md s.24.8 and s.24.23; step 3k-5b): the only thing that sells. Once a second it looks at
// every open paper position, asks the rules of exits/universal.ts and starts a sale when one says so; every 5 seconds it asks
// for a new price. It carries out the owner's /panic and /sell, also after a restart, and ends them.
// - The step never waits: reads, sales and probes are started and never awaited, so what hangs holds up its own position only.
//   It reads the database without a transaction (P220); only the end of an owner's order is written here.
// - It asks no flag: KILL, a halt, a pause, latched entries or a silent Telegram stop no sale.
// - One sale of a position at a time, and never beside an exit order in flight or an exit token that still counts.
// - Waits, the memory of a move to the new pool and of the probe are in memory only, on the monotonic clock: a restart
//   forgets them. What limits an owner's order is counted by T1 from the stored orders (P222).
// - After a gap in our own time (sleep, a debugger, a locked file) the old highs, and with a graced one the old marks, are
//   forgotten before anyone values with them (P196, C151): look() is also the run loop's, before each equity observation.
// - Nothing here throws but createExitLoop. A throw in one position's part is a t1-exit fault and that position waits.
import { HARD_CAPS } from '../config/caps.ts';
import type { MonoClock, Timers } from '../core/clock.ts';
import { athensDay } from '../core/day.ts';
import { slot, type Address } from '../core/solana.ts';
import { isTimestamp } from '../core/time.ts';
import type { ReadTarget } from '../execution/paper-model.ts';
import { exitCall, type ExitCall, type ExitReason, type ExitSettings } from '../exits/universal.ts';
import type { PlanUrgency } from '../risk/plan.ts';
import type { ApprovedPool } from '../risk/recheck.ts';
import type { HeldOutcome, HeldRequest } from '../safety/held.ts';
import { readActivePositions, readPosition, type StoredPosition } from '../storage/repo-book.ts';
import { exitsInFlight, outstandingExitApprovals, ownerTriesOf } from '../storage/repo-orders.ts';
import { activeOrders, finishRequest, requestCovers, type OwnerOrder } from '../storage/repo-requests.ts';
import { canonicalPoolPda } from '../venues/pda.ts';
import { WSOL } from '../venues/programs.ts';
import { alertSafely } from './approve-tx.ts';
import { OWNER_EXIT_ORDERS } from './caps.ts';
import { exitPoolRecord } from './exit-pool.ts';
import { exitStep, type ExitSignal, type ExitStepDeps, type ExitStepOutcome } from './exit-step.ts';
import { classify, type AlertSeverity } from './faults.ts';
import { createLoop } from './loops.ts';
import { markOf, type MarkBook, type MarkFacts } from './marks.ts';
import { paperStep, type PaperStepDeps, type PaperStepOutcome } from './paper-step.ts';
import type { PoolReadWhy } from './pool-reader.ts';
import { readActiveConfig } from './snapshot.ts';

export const EXIT_LOOP_RULES = Object.freeze({
  everyMs: 1_000,
  markEveryMs: 5_000,
  /** While a sale of the position runs: its run reads the pool too (P283). */
  markSellingMs: 20_000,
  /** No try puts a mark off longer than this after the last one: tries that fail quickly would starve the marks. */
  markAtMostMs: 25_000,
  // the waits (s.24.8; P227: from the fourth quick failure in a row the slower one)
  quickMs: 2_000,
  quickSlowMs: 5_000,
  quickSlowAfter: 3,
  mediumMs: 15_000,
  failedMs: Object.freeze([15_000, 30_000, 60_000] as const),
  refusedMs: 60_000,
  worthlessMs: 300_000,
  restMs: 300_000,
  /** A more urgent reason shortens a wait, never below this after the last order. */
  afterOrderMs: 15_000,
  // the gap (P196, C152)
  gapMs: 5_000,
  graceGapMs: 30_000,
  graceEveryMs: 600_000,
  quietMs: 10_000,
  // the held probe (P231)
  probeFirstMs: 60_000,
  probeEveryMs: 300_000,
  probeLostMs: 60_000,
  // an order no run here holds: past the reconciler's 120 s, then the exit watch
  leftBehindMs: 130_000,
  leftBehindTellMs: 300_000,
  blindEveryMs: 1_800_000,
  /** Further above the chain than this, the approval authority does not come back by itself (P281). */
  slotLeadMax: 1_000n,
  restTellMs: 86_400_000,
  badSteps: 5,
});
const RULES = EXIT_LOOP_RULES;
/** How often the exit watch hears of an order left behind. */
const LEFT_BEHIND_EVERY_MS = 60_000;

export type { HeldOutcome, HeldRequest };
export interface ExitLoopDeps {
  readonly steps: ExitStepDeps;
  readonly paper: PaperStepDeps;
  readonly marks: MarkBook;
  /** The data plane's held probe (safety/held.ts). */
  readonly held: (p: HeldRequest) => Promise<HeldOutcome>;
  /** The data plane's. A throw or another answer counts as null. */
  readonly why: () => 'provider-blocked' | 'cluster' | 'slot' | null;
  /** The engine's. BORDER with 3k-8. A throw or another answer counts as null. */
  readonly slotLead: () => bigint | null;
  readonly mono: MonoClock;
  readonly timers: Pick<Timers, 'after'>;
}
export interface ExitLoop {
  start(): void;
  /** Final. No new read, order or probe; a sale already begun goes on to its end. */
  stop(): void;
  /** BORDER with 3k-7: directly before every equity observation. Never throws. */
  look(): void;
  /** Sales begun and not ended (s.24.10 waits for 0, at most 20 s). */
  running(): number;
  /** BORDER with 3k-7: an exit order that no run here holds has been in flight for over 130 s. */
  needsReconcile(): boolean;
  report(): ExitLoopReport;
}
export interface SaleCounts {
  readonly approved: number;
  readonly landed: number;
  readonly lost: number;
}
export interface ExitLoopReport {
  readonly positions: number;
  /** By rule: orders T1 approved, those that landed, those that did not. */
  readonly sales: Readonly<Record<ExitReason, SaleCounts>>;
  /** Tries that made no order, by code. */
  readonly notSold: Readonly<Record<string, number>>;
  /** C141: how long open positions had no value that counts, by the last reason ('none-yet' before any). */
  readonly unvaluedMs: Readonly<Record<string, number>>;
  /** The waits set, by kind. */
  readonly waiting: Readonly<Record<string, number>>;
  /** Position ids: no mark for over 60 s, a honeypot answer, or the day's budget spent. */
  readonly cannotSell: readonly string[];
}

type WaitKind = 'quick' | 'medium' | 'refused' | 'worthless' | 'day' | 'lost' | 'rest';
interface Wait {
  readonly kind: WaitKind;
  /** On the monotonic clock; never for a day wait. */
  readonly until: number;
  /** What it was set for: a more urgent call, or another owner's order, may shorten it. */
  readonly rank: number;
  readonly requestId: number | null;
  /** A day wait's Athens day; null until a time is known. */
  day: string | null;
}

/** What the loop remembers of one position. */
interface Memory {
  readonly id: string;
  readonly firstSeen: number;
  since: number;
  facts: MarkFacts | null;
  /** After a throw in its part: left alone until then. */
  skipUntil: number;
  reading: boolean;
  readDue: number;
  /** When the last mark was asked for. */
  markAt: number;
  selling: boolean;
  wait: Wait | null;
  /** The end of the last try that reached T1. */
  lastOrder: number;
  quick: number;
  lost: number;
  worthless: number;
  /** A curve's coin is asked for in its canonical pool; `movedOnce`: the hurry of the first time is used up. */
  moved: boolean;
  movedOnce: boolean;
  sells: boolean;
  probeDue: number;
  /** Since when an exit order is in flight that no run here holds. */
  aloneSince: number | null;
  aloneTold: number;
}

/** One sale to start: the position, why, for whom, and the facts it was decided on. */
interface Try {
  readonly m: Memory;
  readonly p: StoredPosition;
  readonly call: ExitCall;
  readonly owner: OwnerOrder | null;
  readonly facts: MarkFacts;
  readonly now: number | null;
  readonly rank: number;
}
interface Order {
  readonly order: OwnerOrder;
  /** `out`: it used up its tries for this position. */
  readonly covers: readonly { readonly p: StoredPosition; readonly out: boolean }[];
}

const RANKS: Readonly<Record<PlanUrgency, number>> = { emergency: 3, protective: 2, normal: 1 };
const REASONS: Readonly<Record<ExitReason, true>> = {
  'owner-panic': true,
  'owner-sell': true,
  'close-rest': true,
  'liquidity-drop': true,
  'hard-stop': true,
  'marks-stale': true,
  'time-stop': true,
};
/** The rules that used the mark: the age of their inputs is the mark's (P229). */
const BY_MARK: ReadonlySet<ExitReason> = new Set<ExitReason>(['liquidity-drop', 'hard-stop', 'time-stop']);
const DAY_PROBLEMS: ReadonlySet<string> = new Set(['exit-fee-budget', 'auto-exits-stopped']);
const SLOT_REASONS: ReadonlySet<string> = new Set(['slot-unknown', 'ahead', 'unjudged']);

type NotRunCode = Extract<ExitStepOutcome, { readonly kind: 'not-run' }>['code'];
type After = 'quick' | 'medium' | 'refused' | 'none';
/** A Record of the step's codes: one missing here does not compile. */
const AFTER_STEP: Readonly<Record<NotRunCode, After>> = {
  'slot-unknown': 'quick',
  'stale-read': 'quick',
  'pool-read-failed': 'quick',
  'read-error': 'medium',
  'wrong-read': 'medium',
  'bad-read': 'medium',
  'overlay-error': 'medium',
  'no-quote': 'medium',
  'step-error': 'medium',
  'bad-request': 'refused',
  'wrong-pool': 'refused',
  'nothing-to-sell': 'refused',
  'position-not-sellable': 'none',
};
/** T1's not-runs; any other one waits 15 s. */
const AFTER_T1: ReadonlyMap<string, After> = new Map<string, After>([
  ['error:slot-unknown', 'quick'],
  ['error:wrong-pool', 'refused'],
  ['error:owner-order-missing', 'refused'],
  ['error:bad-request', 'refused'],
  ['error:owner-order-over', 'none'],
  ['error:owner-order-spent', 'none'],
  ['error:position-not-sellable', 'none'],
]);

/** What an outside call gives, or null for a throw. */
function given<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null; // the caller has an answer of its own for "nothing"
  }
}
const hasFn = (v: unknown, ...names: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');
const whole = (v: number): number | null => (Number.isFinite(v) ? Math.floor(v) : null);
const add = (counts: Map<string, number>, key: string, n = 1): void => void counts.set(key, (counts.get(key) ?? 0) + n);
const plain = (counts: ReadonlyMap<string, number>): Readonly<Record<string, number>> => Object.freeze(Object.fromEntries(counts));
const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function checkDeps(d: ExitLoopDeps): void {
  const { steps, paper, marks, held, why, slotLead, mono, timers } = d;
  const parts =
    hasFn(steps?.pools, 'readWhy') &&
    hasFn(steps.overlays, 'overlayOf') &&
    hasFn(steps.fees, 'p75') &&
    hasFn(steps.ids, 'orderId') &&
    hasFn(steps.engine?.clock, 'now') &&
    hasFn(steps.engine.slots, 'currentSlot') &&
    hasFn(steps.engine.exitWatch, 'failed') &&
    hasFn(steps.engine.faults, 'report') &&
    hasFn(paper?.redeemer, 'redeem') &&
    hasFn(marks, 'took', 'facts', 'gap', 'keep', 'marks') &&
    typeof held === 'function' &&
    typeof why === 'function' &&
    typeof slotLead === 'function' &&
    hasFn(mono, 'nowMs') &&
    hasFn(timers, 'after');
  if (!parts) {
    throw new TypeError('the exit loop needs the exit step, the paper step, the mark book, the probe, the cause, the slot lead, a monotonic clock and a timer');
  }
  if (steps.engine !== paper.engine || steps.engine.marks !== marks) {
    throw new TypeError('the exit loop sells by the marks the engine values with, in one engine');
  }
}

export function createExitLoop(d: ExitLoopDeps): ExitLoop {
  checkDeps(d);
  const { steps, paper, marks, mono, timers } = d;
  const e = steps.engine;
  const memory = new Map<string, Memory>();
  const told = new Map<string, number>();
  const sales = Object.fromEntries(Object.keys(REASONS).map((r) => [r, { approved: 0, landed: 0, lost: 0 }])) as Record<ExitReason, { approved: number; landed: number; lost: number }>;
  const notSold = new Map<string, number>();
  const unvalued = new Map<string, number>();
  const waits = new Map<string, number>();
  /** Owner's orders whose end could not be written: not again before. */
  const endAfter = new Map<number, number>();
  /** Open positions told as blind and not priced since. */
  const blind = new Set<string>();
  let seeAgain = false;
  let probing: { readonly m: Memory; readonly at: number } | null = null;
  let running = 0;
  let stopped = false;
  let bad = 0;
  let lastFault = 'error:unexpected';
  let startedAt: number | null = null;
  let lastStep: number | null = null;
  /** The last readable monotonic time: what a clock that fails later is taken for. */
  let lastMono = 0;
  const looked = { mono: null as number | null, wall: null as number | null };
  let graced = Number.NEGATIVE_INFINITY;
  let quietUntil = Number.NEGATIVE_INFINITY;

  const monoNow = (): number | null => {
    const at = given(() => mono.nowMs()) as unknown;
    if (typeof at !== 'number' || !Number.isFinite(at)) {
      return null;
    }
    lastMono = at;
    return at;
  };
  const wallNow = (): number | null => {
    const at = given(() => e.clock.now()) as unknown;
    return isTimestamp(at) ? at : null;
  };
  const slotNow = (): bigint | null => {
    const at = given(() => e.slots.currentSlot()) as unknown;
    return typeof at === 'bigint' ? at : null;
  };

  /** One message per key and time, on the monotonic clock. */
  const tell = (key: string, everyMs: number, code: string, severity: AlertSeverity, codes: readonly string[] = []): void => {
    const last = told.get(key);
    if (last !== undefined && lastMono - last < everyMs) {
      return;
    }
    told.set(key, lastMono);
    alertSafely(e.alerts, e.latch, { code, severity, codes: Object.freeze([...codes]) });
  };

  // ---------------------------------------------------------------- the gap

  const look = (): void => {
    const at = monoNow();
    const wall = wallNow();
    const gap = Math.max(at === null || looked.mono === null ? 0 : at - looked.mono, wall === null || looked.wall === null ? 0 : wall - looked.wall);
    looked.mono = at ?? looked.mono;
    looked.wall = wall ?? looked.wall;
    if (gap <= RULES.gapMs) {
      return;
    }
    // the ten minutes go by the monotonic clock: without it nothing is graced
    const grace = gap > RULES.graceGapMs && at !== null && at - graced >= RULES.graceEveryMs;
    given(() => {
      marks.gap(grace);
    });
    if (grace) {
      graced = at;
      quietUntil = Math.max(quietUntil, at + RULES.quietMs);
      for (const m of memory.values()) {
        m.since = at;
      }
    }
  };

  // ---------------------------------------------------------------- the waits

  const hold = (t: Try, kind: WaitKind, ms: number): void => {
    const now = kind === 'day' ? wallNow() : null;
    t.m.wait = { kind, until: lastMono + ms, rank: t.rank, requestId: t.owner?.id ?? null, day: now === null ? null : athensDay(now) };
    add(waits, kind);
  };
  /** After one of the simple outcomes. */
  const after = (t: Try, what: After): void => {
    const { m, p } = t;
    if (what !== 'quick') {
      m.quick = 0;
      m.wait = null;
      if (what !== 'none') {
        hold(t, what, what === 'medium' ? RULES.mediumMs : RULES.refusedMs);
      }
      return;
    }
    if (p.status === 'exiting') {
      hold(t, 'rest', RULES.restMs);
      tell(`rest|${m.id}`, RULES.restTellMs, 'exit-rest-locked', 'warn', [m.id]);
      return;
    }
    m.quick += 1;
    hold(t, 'quick', m.quick > RULES.quickSlowAfter ? RULES.quickSlowMs : RULES.quickMs);
  };

  const mayGo = (t: Try, at: number): boolean => {
    const w = t.m.wait;
    if (w === null || at >= w.until) {
      return true;
    }
    if (w.kind === 'day' && t.now !== null) {
      const today = athensDay(t.now);
      w.day ??= today;
      if (w.day !== today) {
        return true;
      }
    }
    const sooner = t.rank > w.rank || (t.owner !== null && t.owner.id !== w.requestId) || (w.kind === 'worthless' && t.facts.value !== null && t.facts.value > 0n);
    return sooner && at >= t.m.lastOrder + RULES.afterOrderMs;
  };

  // ---------------------------------------------------------------- the pool

  const poolOf = (m: Memory): (ApprovedPool & { readonly mint: string; readonly canonical: boolean }) | null => {
    const rec = exitPoolRecord(e.db, m.id);
    if (rec === null) {
      return null;
    }
    const canonical = rec.venue === 'pump-curve' && m.moved;
    return Object.freeze({
      id: canonical ? canonicalPoolPda(rec.mint as Address, WSOL) : rec.pool,
      venue: canonical ? 'pumpswap' : rec.venue,
      quoteMint: WSOL,
      mint: rec.mint,
      canonical,
    });
  };
  type Where = NonNullable<ReturnType<typeof poolOf>>;
  /** What a read's reason says about the pool (P226); true: the coin moved, for the first time in this process. */
  const learn = (m: Memory, where: Where, code: string): boolean => {
    if (code === 'curve-complete' && where.venue === 'pump-curve') {
      m.moved = true;
      if (!m.movedOnce) {
        m.movedOnce = true;
        m.readDue = lastMono;
        return true;
      }
    } else if (code === 'missing' && where.canonical) {
      m.moved = false;
    }
    return false;
  };

  // ---------------------------------------------------------------- one sale

  const signalOf = (t: Try): ExitSignal => {
    const origin: ExitSignal['origin'] = t.owner === null ? { kind: 'automatic', sellSimPassed: t.m.sells } : { kind: 'owner', requestId: t.owner.id };
    const { m, p, call, facts, now } = t;
    const heldMs = Math.max(lastMono - m.firstSeen, now === null ? 0 : now - p.openedAt);
    return Object.freeze({
      positionId: p.id,
      fractionBps: 10_000,
      urgency: call.urgency,
      reasons: Object.freeze([call.reason]),
      inputs: Object.freeze({
        value: facts.value,
        costBasis: p.costBasis,
        unmarkedMs: whole(facts.unmarkedMs),
        heldMs: whole(heldMs),
        reserveNow: facts.reserveNow,
        reserveHigh: facts.reserveHigh60s,
      }),
      inputsAsOf: BY_MARK.has(call.reason) ? (facts.markAt ?? now) : now,
      origin: Object.freeze(origin),
    });
  };

  const settled = (t: Try, out: PaperStepOutcome): void => {
    const { m } = t;
    const counts = sales[t.call.reason];
    m.quick = 0;
    m.worthless = 0;
    if (out.kind === 'settled' && out.fill === 'landed') {
      counts.landed += 1;
      m.wait = null;
      m.lost = 0;
      m.lastOrder = Number.NEGATIVE_INFINITY;
      return;
    }
    counts.lost += 1;
    if (out.kind === 'settled') {
      hold(t, 'lost', RULES.failedMs[Math.min(m.lost, RULES.failedMs.length - 1)] ?? RULES.refusedMs);
      m.lost += 1;
      return;
    }
    after(t, 'medium');
  };

  /** From the exit step's answer to the next wait. */
  const sold = async (t: Try, where: Where, out: ExitStepOutcome): Promise<void> => {
    const { m } = t;
    if (out.kind === 'not-run') {
      monoNow();
      add(notSold, out.code);
      if (out.code === 'pool-read-failed' && learn(m, where, out.why)) {
        m.wait = null;
        return;
      }
      after(t, AFTER_STEP[out.code]);
      return;
    }
    const t1 = out.outcome;
    if (t1.kind === 'approved') {
      sales[t.call.reason].approved += 1;
    }
    const run = await paperStep(paper, { kind: 'exit', request: out.request, outcome: t1 }); // also a refusal: it writes T1's lines (P230)
    m.lastOrder = monoNow() ?? lastMono;
    if (t1.kind === 'approved') {
      settled(t, run);
      return;
    }
    const worthless = t1.kind === 'refused' && t1.problems.includes('worthless-exit');
    const day = t1.kind === 'refused' ? t1.problems.some((q) => DAY_PROBLEMS.has(q)) : t1.kind === 'not-run' && DAY_PROBLEMS.has(t1.code);
    add(notSold, t1.kind === 'refused' ? `plan:${t1.problems[0] ?? 'unknown'}` : t1.code);
    if (day) {
      m.quick = 0;
      hold(t, 'day', Number.POSITIVE_INFINITY);
    } else if (worthless) {
      m.quick = 0;
      hold(t, 'worthless', m.worthless === 0 ? RULES.refusedMs : RULES.worthlessMs);
      m.worthless += 1;
    } else {
      m.worthless = 0;
      after(t, t1.kind === 'refused' ? 'refused' : t1.kind === 'error' ? 'medium' : (AFTER_T1.get(t1.code) ?? 'medium'));
    }
  };

  const sell = async (t: Try, where: Where, began: number): Promise<void> => {
    const { m } = t;
    m.selling = true;
    running += 1;
    try {
      const pool: ApprovedPool = Object.freeze({ id: where.id, venue: where.venue, quoteMint: where.quoteMint });
      await sold(t, where, await exitStep(steps, signalOf(t), pool));
    } catch (err) {
      e.faults.report('t1-exit', classify(err)); // neither step throws: a bug of this file
      m.lastOrder = monoNow() ?? lastMono;
      after(t, 'medium');
    } finally {
      m.selling = false;
      m.readDue = Math.min(m.readDue, Math.max(monoNow() ?? lastMono, began + RULES.markEveryMs));
      running -= 1;
    }
  };

  /** Starts the sale unless something holds it; the first that holds stops it (s.24.23, "From the rule to the order"). */
  const trySale = (t: Try, at: number, chainSlot: bigint | null): void => {
    const { m, p, owner } = t;
    if (m.selling || m.aloneSince !== null || (chainSlot !== null && outstandingExitApprovals(e.db, p.id, chainSlot) > 0)) {
      return;
    }
    if (owner === null) {
      if (at < quietUntil || (p.status === 'open' && !m.sells)) {
        return;
      }
    } else if (chainSlot === null && startedAt !== null && at < startedAt + RULES.quietMs) {
      return; // five quick failures would raise exit-blocked at every start (P233)
    }
    if (!mayGo(t, at)) {
      return;
    }
    const where = poolOf(m);
    if (where === null) {
      add(notSold, 'no-pool');
      tell(`no-pool|${m.id}`, RULES.blindEveryMs, 'exit-no-pool', 'bug', [m.id]);
      e.exitWatch.failed(m.id);
      after(t, 'refused');
      return;
    }
    m.readDue = Math.min(at + RULES.markSellingMs, m.markAt + RULES.markAtMostMs); // P227: the try takes the turn of a mark read
    void sell(t, where, at);
  };

  // ---------------------------------------------------------------- marks and the probe

  /** A reader that throws at once is that position's fault (the step's); one that rejects gave no answer. */
  const readMark = (m: Memory, where: Where): void => {
    const target = Object.freeze({ venue: where.venue, pool: where.id, mint: where.mint });
    void takeMark(m, where, target, steps.pools.readWhy(target, slot(0n), 'P0'));
  };
  const takeMark = async (m: Memory, where: Where, target: ReadTarget, answer: Promise<PoolReadWhy>): Promise<void> => {
    m.reading = true;
    let r: PoolReadWhy;
    try {
      r = await answer;
    } catch {
      r = { code: 'error' };
    }
    m.reading = false;
    if (stopped || memory.get(m.id) !== m) {
      return; // a mark that comes back late touches no database
    }
    try {
      const mark = markOf({ slots: e.slots, clock: e.clock, mono, position: (id) => readPosition(e.db, id), overlays: steps.overlays }, { positionId: m.id, target, sells: m.sells }, r);
      marks.took(m.id, mark);
      monoNow();
      if (mark.kind === 'none' && learn(m, where, mark.code) && m.wait?.kind === 'quick') {
        m.wait = null;
      }
    } catch (err) {
      e.faults.report('t1-exit', classify(err));
    }
  };

  const runProbe = async (m: Memory, request: HeldRequest): Promise<void> => {
    const mine = { m, at: lastMono };
    probing = mine;
    let kind: unknown;
    try {
      kind = (await d.held(request)).kind;
    } catch {
      kind = 'unclear';
    }
    if (probing !== mine) {
      return; // it answered after 60 s: dropped, another one may run
    }
    probing = null;
    if (stopped || memory.get(m.id) !== m) {
      return;
    }
    if (kind === 'sells') {
      m.sells = true;
      told.delete(`honeypot|${m.id}`);
    } else if (kind === 'honeypot') {
      m.sells = false;
      honeypotSaid(m);
    }
  };
  /** Said again while it holds (P282): an unclear answer ends nothing, and `hearing` leaves such a coin to this message. */
  const honeypotSaid = (m: Memory): void => {
    tell(`honeypot|${m.id}`, RULES.blindEveryMs, 'exit-honeypot', 'warn', [m.id]);
  };

  /** One at a time in the whole loop, the longest due first. */
  const probe = (open: readonly { readonly m: Memory; readonly p: StoredPosition }[], at: number, each: (m: Memory, part: () => void) => void): void => {
    if (probing !== null && at - probing.at < RULES.probeLostMs) {
      return;
    }
    probing = null;
    for (const { m, p } of open.filter((x) => at >= x.m.probeDue).sort((a, b) => a.m.probeDue - b.m.probeDue || byId(a.m.id, b.m.id))) {
      each(m, () => {
        m.probeDue = at + RULES.probeEveryMs;
        const where = poolOf(m);
        if (where !== null && where.venue !== 'raydium-cpmm') {
          void runProbe(m, Object.freeze({ mint: where.mint, venue: where.venue, pool: where.id, tokens: p.tokenUnits }));
        }
      });
      if (probing !== null) {
        return;
      }
    }
  };

  // ---------------------------------------------------------------- the owner's orders

  /** Tells what gave up, and ends the orders that have nothing left to sell (P208, P224). */
  const endOrders = (orders: readonly Order[], at: number, now: number | null): void => {
    for (const { order, covers } of orders) {
      const spent = covers.filter(({ p, out }) => out && exitsInFlight(e.db, p.id).count === 0);
      for (const { p } of spent) {
        tell(`gave-up|${order.id}|${p.id}`, Number.POSITIVE_INFINITY, 'owner-order-gave-up', 'warn', [p.id]);
      }
      if (spent.length < covers.length || now === null || at < (endAfter.get(order.id) ?? at)) {
        continue;
      }
      const outcome = spent.length > 0 ? 'gave-up' : 'done';
      try {
        e.db.transaction((tx) => {
          finishRequest(tx, now, order.id, outcome);
        });
        endAfter.delete(order.id);
      } catch (err) {
        e.faults.report('owner', classify(err));
        endAfter.set(order.id, (monoNow() ?? lastMono) + RULES.mediumMs);
      }
    }
  };
  /** The owner's order a position is sold by: a /panic before a /sell, the newest first, none that gave up on it. */
  const orderFor = (orders: readonly Order[], positionId: string): OwnerOrder | null => {
    const mine = orders.filter(({ covers }) => covers.some(({ p, out }) => p.id === positionId && !out)).map(({ order }) => order);
    return mine.findLast((o) => o.kind === 'panic') ?? mine.at(-1) ?? null;
  };

  // ---------------------------------------------------------------- what the owner hears

  const causeOf = (): 'provider' | 'cluster' | 'slot' | null => {
    const why = given(() => d.why()) as unknown;
    return why === 'provider-blocked' ? 'provider' : why === 'cluster' || why === 'slot' ? why : null;
  };
  const hearing = (open: readonly Memory[]): void => {
    const dark = open.filter((m) => m.facts !== null && m.facts.unmarkedMs > HARD_CAPS.markProtectiveMs);
    const all = dark.length === 0 ? null : causeOf();
    for (const m of open.filter((x) => !x.sells)) {
      honeypotSaid(m);
    }
    for (const m of dark) {
      const last = m.facts?.lastNone ?? null;
      const cause = all ?? (last !== null && SLOT_REASONS.has(last) ? 'slot' : 'pool');
      if (cause === 'pool' && last === 'cannot-sell') {
        continue; // exit-honeypot said it
      }
      blind.add(m.id);
      if (cause === 'pool') {
        tell(`blind|pool|${m.id}`, RULES.blindEveryMs, 'exits-blind-pool', 'warn', [m.id, `why:${last ?? 'none-yet'}`]);
      } else {
        tell(`blind|${cause}`, RULES.blindEveryMs, `exits-blind-${cause}`, 'warn');
      }
    }
    const priced = new Set(open.filter((m) => m.facts !== null && m.facts.value !== null).map((m) => m.id));
    for (const id of blind) {
      if (priced.has(id) || !open.some((m) => m.id === id)) {
        blind.delete(id);
        seeAgain ||= priced.has(id); // a position that is gone ends its message without a word
        told.delete(`blind|pool|${id}`);
      }
    }
    if (blind.size === 0) {
      for (const cause of ['provider', 'cluster', 'slot']) {
        told.delete(`blind|${cause}`); // the next time is a new one
      }
      if (seeAgain && priced.size === open.length) {
        seeAgain = false;
        if (open.length > 0) {
          alertSafely(e.alerts, e.latch, { code: 'exits-see-again', severity: 'info' });
        }
      }
    }
  };

  // ---------------------------------------------------------------- the step

  /** An exit order in flight that no run here holds: the reconciler's (P232), and after 5 minutes the exit watch's. */
  const leftBehind = (m: Memory, at: number): void => {
    if (m.selling || exitsInFlight(e.db, m.id).count === 0) {
      m.aloneSince = null;
      return;
    }
    m.aloneSince ??= at;
    if (at - m.aloneSince > RULES.leftBehindTellMs && at - m.aloneTold >= LEFT_BEHIND_EVERY_MS) {
      m.aloneTold = at;
      e.exitWatch.failed(m.id);
    }
  };

  const step = (): void => {
    const at = monoNow();
    if (at === null) {
      throw new Error('the monotonic clock gives no time');
    }
    look();
    const now = wallNow();
    if (startedAt === null) {
      startedAt = at;
      quietUntil = Math.max(quietUntil, at + RULES.quietMs);
    }

    const lead = given(() => d.slotLead()) as unknown;
    if (typeof lead === 'bigint' && lead > RULES.slotLeadMax) {
      tell('slot-lead', RULES.blindEveryMs, 'approvals-stuck', 'bug');
    } else {
      told.delete('slot-lead');
    }

    // 3. the world, by plain reads; a throw ends the step
    const active = readActivePositions(e.db).filter((p) => p.mode === 'paper');
    const settings: ExitSettings = readActiveConfig(e.db).tunables.exits;
    const orders: readonly Order[] = activeOrders(e.db).map((order) => ({
      order,
      covers: active.filter((p) => requestCovers(e.db, order.id, p.id)).map((p) => ({ p, out: ownerTriesOf(e.db, p.id, order.id) >= OWNER_EXIT_ORDERS })),
    }));
    const held = active.filter((p) => p.status === 'open' || p.status === 'exiting');

    // 4. the memory
    const ids = new Set(held.map((p) => p.id));
    for (const id of memory.keys()) {
      if (!ids.has(id)) {
        memory.delete(id);
      }
    }
    marks.keep(ids);
    const here = held.map((p) => {
      const m: Memory = memory.get(p.id) ?? {
        id: p.id,
        firstSeen: at,
        since: at,
        facts: null,
        skipUntil: at,
        reading: false,
        readDue: at,
        markAt: at,
        selling: false,
        wait: null,
        lastOrder: Number.NEGATIVE_INFINITY,
        quick: 0,
        lost: 0,
        worthless: 0,
        moved: false,
        movedOnce: false,
        sells: true,
        probeDue: at + RULES.probeFirstMs,
        aloneSince: null,
        aloneTold: Number.NEGATIVE_INFINITY,
      };
      memory.set(p.id, m);
      return { m, p };
    });

    // 5. the owner's orders
    endOrders(orders, at, now);

    let failed = false;
    /** One position's part: a throw in it stops nothing of the others. */
    const each = (m: Memory, part: () => void): void => {
      if (at < m.skipUntil) {
        return;
      }
      try {
        part();
      } catch (err) {
        failed = true;
        m.skipUntil = at + RULES.mediumMs;
        const f = classify(err);
        lastFault = f.code;
        e.faults.report('t1-exit', f);
      }
    };

    // 6. the sales: the owner's first, then by urgency
    const chainSlot = slotNow();
    const tries: Try[] = [];
    for (const { m, p } of here) {
      each(m, () => {
        leftBehind(m, at);
        const facts = marks.facts(p.id, { tokenUnits: p.tokenUnits, now, mono: at, since: m.since });
        m.facts = facts;
        const owner = orderFor(orders, p.id);
        const call = exitCall(
          {
            status: p.status === 'exiting' ? 'exiting' : 'open',
            costBasis: p.costBasis,
            openedAt: p.openedAt,
            now,
            watchedMs: at - m.firstSeen,
            value: facts.value,
            unmarkedMs: facts.unmarkedMs,
            reserveNow: facts.reserveNow,
            reserveHigh60s: facts.reserveHigh60s,
            owner: owner === null ? null : { kind: owner.kind, requestId: owner.id },
          },
          settings,
        );
        if (call !== null) {
          tries.push({ m, p, call, owner, facts, now, rank: owner === null ? RANKS[call.urgency] : owner.kind === 'panic' ? 5 : 4 });
        }
      });
    }
    for (const t of tries.sort((a, b) => b.rank - a.rank || byId(a.p.id, b.p.id))) {
      each(t.m, () => {
        trySale(t, at, chainSlot);
      });
    }

    // 7. the mark reads, 8. the probe
    const open = here.filter(({ p }) => p.status === 'open');
    for (const { m } of open) {
      each(m, () => {
        if (m.reading || at < m.readDue) {
          return;
        }
        m.readDue = at + (m.selling ? RULES.markSellingMs : RULES.markEveryMs);
        const where = poolOf(m);
        if (where !== null) {
          m.markAt = at;
          readMark(m, where); // without a pool rule 5 asks for a sale after 60 s, and that says exit-no-pool
        }
      });
    }
    probe(open, at, each);

    // 9. what the owner hears, and the counts
    hearing(open.map(({ m }) => m));
    const passed = Math.min(RULES.markEveryMs, Math.max(0, at - (lastStep ?? at)));
    lastStep = at;
    for (const { m } of open) {
      if (m.facts !== null && m.facts.value === null) {
        add(unvalued, m.facts.lastNone ?? 'none-yet', passed);
      }
    }
    if (failed) {
      throw new Error('a position failed in this step');
    }
    bad = 0;
  };

  const loop = createLoop({
    name: 'exits',
    everyMs: RULES.everyMs,
    timers,
    mono,
    step: () => {
      try {
        step();
      } catch (err) {
        bad += 1;
        if (bad >= RULES.badSteps) {
          const f = classify(err);
          tell('loop', RULES.blindEveryMs, 'exit-loop-failed', 'bug', [f.code === 'error:unexpected' ? lastFault : f.code]);
          e.latch.set('bug');
        }
        throw err;
      }
    },
    threw: () => undefined,
  });

  return Object.freeze({
    start: (): void => {
      if (stopped) {
        return;
      }
      look();
      loop.start();
    },
    stop: (): void => {
      stopped = true;
      loop.stop();
    },
    look,
    running: () => running,
    needsReconcile: (): boolean => {
      const at = monoNow() ?? lastMono;
      return [...memory.values()].some((m) => !m.selling && m.aloneSince !== null && at - m.aloneSince > RULES.leftBehindMs);
    },
    report: (): ExitLoopReport =>
      Object.freeze({
        positions: memory.size,
        sales: Object.freeze(Object.fromEntries(Object.entries(sales).map(([r, c]) => [r, Object.freeze({ ...c })])) as Record<ExitReason, SaleCounts>),
        notSold: plain(notSold),
        unvaluedMs: plain(unvalued),
        waiting: plain(waits),
        cannotSell: Object.freeze(
          [...memory.values()].filter((m) => !m.sells || m.wait?.kind === 'day' || (m.facts !== null && m.facts.unmarkedMs > HARD_CAPS.markProtectiveMs)).map((m) => m.id),
        ),
      }),
  });
}
