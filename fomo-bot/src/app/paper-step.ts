// The paper step (docs/ENGINE_DESIGN.md s.3, s.17, s.22.2, s.22.4, s.24; step 8e): from T1's outcome to a booked paper
// trade. In this order:
// 1. T1's lines (app/decisions.ts entryLines, exitLines), written before anything else: a buy's before its T2 redeem
//    (review AG, risk); the writer never throws, so an exit never waits for the log;
// 2. nothing more unless T1 approved;
// 3. read before the token is used, so a failure leaves it unused (it expires; T1's opening is abandoned as before):
//    the paper model from the active config (a value below its floor alerts as a bug; the config's bounds are the
//    floors, so none is stored today), one seed from the engine's Rng (the own-id grammar), the latency check
//    (look-ahead: inputs stamped after the decision latch entries), our own fills in the plan's pool (the overlay)
//    and, for an exit, the rent the position holds;
// 4. T2's redeem with T1's plan: from here on only the frozen plan it returns is used;
// 5. the order marked submitted (app/settle-tx.ts markSubmittedTx);
// 6. the executor (execution/paper-exec.ts), made for this order: the engine's guarded clock, and its buy gate on the
//    engine's one entry latch, the KILL file, the stored KILL, pause, entry stop and halts, the day state (daily stop,
//    streak halt, held jump) and the breakers in scope (all, this strategy, mint or venue), re-read before every buy
//    attempt; exits never ask it (invariant 21). The 2x shadow (app/shadow-step.ts, step 8i) starts with it, on the
//    same plan, seed and gate, and is handed the real fill once T3 booked it (else null); the step never waits for
//    it, and a shadow that throws is ignored, so it never stops or delays a trade;
// 7. no fill (a bug of the run): the order stays submitted for the reconciler (8f, C67's worst case), a bug alert
//    with the code, a refusal line;
// 8. T3 (app/settle-tx.ts settleTx), retried every 2 s while the database is busy, at most 5 times with the fill in
//    memory; then the order stays submitted, entries latch (storage-busy) and an alert goes out;
// 9. T3's lines and an info alert of the trade (codes and the position's own id: never a seed or an address); an exit that did not
//    land or was not booked is told to the exit watch (five in a row raise exit-blocked).
// The step never throws: anything thrown is the not-run 'step-error' or its fault's code, reported to the fault sink.
// Paper only. createOverlaySource gives the exit step our own fills, each in its own order's pool.
import type { Timers } from '../core/clock.ts';
import type { DecisionInput } from '../ops/decision-log.ts';
import { isOwnId, type StrategyId } from '../core/ids.ts';
import type { Lamports } from '../core/units.ts';
import { createPaperExecutor, type BuyGate, type PaperExecutorParts } from '../execution/paper-exec.ts';
import { PaperModelError, latencyMs, paperModel, type Overlay, type PaperFill, type PaperModel, type PaperModelErrorCode } from '../execution/paper-model.ts';
import type { ApprovalRedeemer } from '../risk/approval.ts';
import type { BreakerScope } from '../risk/blocks.ts';
import { dailyStopActive } from '../risk/daystate.ts';
import type { OrderPlan } from '../risk/plan.ts';
import { readPosition } from '../storage/repo-book.ts';
import { readDayState } from '../storage/repo-day.ts';
import { activeBans, readFlags, readHalts, readModes } from '../storage/repo-flags.ts';
import { alertSafely, persistHaltTx, type EngineDeps, type EntryOutcome, type EntryRequest, type ExitOutcome, type ExitRequest } from './approve-tx.ts';
import { entryLines, exitLines, paperRefusalLine, settleLines, type DecisionWriter } from './decisions.ts';
import type { OverlaySource } from './exit-step.ts';
import { AppError, classify, type FaultSite } from './faults.ts';
import { markSubmittedTx, overlayFor, settleTx, type SettleOutcome } from './settle-tx.ts';
import type { ShadowJob, ShadowRunner, ShadowStart } from './shadow-step.ts';
import { readActiveConfig } from './snapshot.ts';

export interface PaperStepDeps {
  readonly engine: EngineDeps;
  /** The engine's redeemer (C65): redeem only. */
  readonly redeemer: ApprovalRedeemer;
  /** The executor's parts but the gate and the clock: the gate is made here, the clock is the engine's guarded one. */
  readonly exec: Omit<PaperExecutorParts, 'gate' | 'clock'>;
  readonly decisions: DecisionWriter;
  /** The engine's Rng: one paper seed per order. */
  readonly ids: { seedId(): string };
  /** The orders a run holds now, shared with the reconciler (its 120-second rule passes them over: s.5, check 4). */
  readonly running: Set<string>;
  /** The 2x shadow (step 8i): started with every run, never waited for. */
  readonly shadow: ShadowRunner;
}

/** What the entry or exit step sent to T1, and T1's answer. */
export type PaperOrder =
  | { readonly kind: 'entry'; readonly request: EntryRequest; readonly outcome: EntryOutcome }
  | { readonly kind: 'exit'; readonly request: ExitRequest; readonly outcome: ExitOutcome };

export type PaperStepOutcome =
  /** T1 did not approve: its lines only. */
  | { readonly kind: 'not-approved' }
  /** Nothing used (the token stays unused): a read, the model, the seed or the latency check failed, or a throw. */
  | { readonly kind: 'not-run'; readonly code: string }
  | { readonly kind: 'redeem-refused'; readonly problems: readonly string[] }
  /** Redeemed, but not marked submitted: the order stays approved for the reconciler (8f). */
  | { readonly kind: 'not-submitted'; readonly orderId: string }
  /** The run had a bug: no fill, the order stays submitted for the reconciler. */
  | { readonly kind: 'no-fill'; readonly orderId: string; readonly code: string }
  | { readonly kind: 'settled'; readonly orderId: string; readonly fill: 'landed' | 'failed' | 'expired'; readonly status: string }
  | { readonly kind: 'halted'; readonly orderId: string; readonly code: string }
  /** T3 did not book it (busy five times, or an environment fault): the order stays submitted. */
  | { readonly kind: 'unsettled'; readonly orderId: string; readonly code: string };

/** T3's busy retries: every 2 s, at most 5 (s.3). */
const SETTLE_RETRIES = 5;
const SETTLE_RETRY_MS = 2_000;

/** A breaker blocks this buy while it is open or in its quiet time, and its scope covers it (paper: never 'live'). */
function covers(scope: BreakerScope, strategy: StrategyId, plan: OrderPlan): boolean {
  switch (scope.kind) {
    case 'all':
      return true;
    case 'strategy':
      return scope.strategy === strategy;
    case 'mint':
      return scope.mint === plan.mint;
    case 'venue':
      return scope.venue === plan.venue;
    case 'live':
      return false;
  }
}

/** The buy gate of one order, re-read before every buy attempt (s.4, Buy gate); a throw is closed (the executor). */
function buyGate(e: EngineDeps, strategy: StrategyId, plan: OrderPlan): BuyGate {
  return Object.freeze({
    open(): boolean {
      if (e.latch.blocked().length > 0 || e.latch.killSeen()) {
        return false;
      }
      if (e.sentinel.present()) {
        e.latch.markKill();
        return false;
      }
      const now = e.clock.now();
      if (e.breakers.breakers().some((b) => (b.until === null || now < b.until) && covers(b.scope, strategy, plan))) {
        return false;
      }
      const flags = readFlags(e.db);
      if (flags.kill !== null) {
        e.latch.markKill();
        return false;
      }
      if (flags.pausedAt !== null || flags.entriesStopped || readHalts(e.db).length > 0) {
        return false;
      }
      // the strategy still in paper, not paused or off, and the token not banned (RISK_POLICY s.6 and s.8; review AI, risk 4)
      if (readModes(e.db)[strategy].mode !== 'paper') {
        return false;
      }
      if (activeBans(e.db, now).some((b) => ((b.kind === 'strategy-pause' || b.kind === 'strategy-off') && b.key === strategy) || (b.kind === 'mint-ban' && b.key === plan.mint))) {
        return false;
      }
      const day = readDayState(e.db, 'paper');
      return !day.streakHalt && !day.jumpPending && !dailyStopActive(day, now);
    },
  });
}

/** An exit's gate: the executor never asks it (invariant 21); closed were it ever asked (fail closed). */
const NEVER_ASKED: BuyGate = Object.freeze({ open: (): boolean => false });

/** A shadow that could not start: handed nothing. */
const NO_SHADOW: ShadowJob = Object.freeze({ done: (): void => undefined });

/** The order's 2x shadow, started now; a runner that throws is ignored (the shadow never stops a trade). */
function startShadow(runner: ShadowRunner, s: ShadowStart): ShadowJob {
  try {
    return runner.start(s);
  } catch {
    return NO_SHADOW;
  }
}

/** The real fill, or null, handed to the shadow; a job that throws is ignored. */
function shadowDone(job: ShadowJob, real: PaperFill | null): void {
  try {
    job.done(real);
  } catch {
    // the shadow never stops a trade
  }
}

/** The exit watch's run for a position; it never throws by contract. */
function exitFailed(e: EngineDeps, positionId: string): void {
  try {
    e.exitWatch.failed(positionId);
  } catch {
    // the exit watch contains its own alert sink
  }
}

/**
 * Lines to the log; the writer never throws by its contract (app/decisions.ts), and were it to, the lines are lost,
 * entries latch ('decision-log', as for a failed write) and the step goes on: lines never stop a run (review AG, risk).
 */
function writeLines(deps: PaperStepDeps, lines: readonly DecisionInput[]): void {
  try {
    deps.decisions.write(lines);
  } catch {
    deps.engine.latch.set('decision-log');
  }
}

const sleep = (timers: Timers, ms: number): Promise<void> =>
  new Promise((resolve) => {
    timers.after(ms, resolve);
  });

/** The step's own fault, reported at its site; its code. */
function reported(e: EngineDeps, site: FaultSite, err: unknown): string {
  const f = classify(err);
  try {
    e.faults.report(site, f);
  } catch {
    // the fault sink never throws by its contract
  }
  return f.code;
}

/** An exit order's position id, or null when the order is no exit or its id cannot be read (getters included). */
function exitPositionOf(order: unknown): { readonly exit: boolean; readonly positionId: string | null } {
  try {
    if (typeof order !== 'object' || order === null || (order as { readonly kind?: unknown }).kind !== 'exit') {
      return { exit: false, positionId: null };
    }
  } catch {
    return { exit: false, positionId: null };
  }
  // an order that said it is an exit stays one when a later read throws: its fault is at paper-exit, which always
  // alerts (review AI re-check, security N1)
  try {
    const request: unknown = (order as { readonly request?: unknown }).request;
    const id: unknown = typeof request === 'object' && request !== null ? (request as { readonly positionId?: unknown }).positionId : null;
    return { exit: true, positionId: typeof id === 'string' && isOwnId('position', id) ? id : null };
  } catch {
    return { exit: true, positionId: null };
  }
}

/** The paper step; never throws, and never rejects, whatever the order looks like (review AI, security 1). */
export async function paperStep(deps: PaperStepDeps, order: PaperOrder): Promise<PaperStepOutcome> {
  try {
    return await stepOnce(deps, order);
  } catch (err) {
    const { exit, positionId } = exitPositionOf(order);
    const code = reported(deps.engine, exit ? 'paper-exit' : 'paper-run', err);
    if (positionId !== null) {
      exitFailed(deps.engine, positionId);
    }
    return Object.freeze({ kind: 'not-run', code });
  }
}

async function stepOnce(deps: PaperStepDeps, order: PaperOrder): Promise<PaperStepOutcome> {
  const e = deps.engine;
  if (typeof order !== 'object' || (order as unknown) === null || (order.kind !== 'entry' && order.kind !== 'exit')) {
    throw new AppError('bad-request', 'a paper order is an entry or an exit with its T1 outcome');
  }
  const decidedAt = e.clock.now();
  // 1. T1's lines first: a buy's before its redeem
  writeLines(deps, order.kind === 'entry' ? entryLines(order.request, order.outcome, decidedAt) : exitLines(order.request, order.outcome, decidedAt));
  const { outcome } = order;
  if (outcome.kind !== 'approved') {
    return Object.freeze({ kind: 'not-approved' });
  }
  const exit = order.kind === 'exit';
  const site: FaultSite = exit ? 'paper-exit' : 'paper-run';
  const t1Plan = outcome.plan;
  const positionId = t1Plan.positionId;
  const strategy: StrategyId | null = order.kind === 'entry' ? order.request.strategy : null;
  const inputsAsOf = order.request.inputsAsOf;

  // 3. everything that can fail, before the token is used
  const { tunables } = readActiveConfig(e.db);
  const { model, belowFloor } = paperModel(
    { pFailBps: tunables.paper.pFailBps, extraLatencyMs: tunables.paper.extraLatencyMs, competitionBpsPerLeg: tunables.paper.competitionBpsPerLeg },
    1,
  );
  if (belowFloor.length > 0) {
    // the floor is used; the config's bounds are the floors, so a value below one is a bug (s.22.2)
    alertSafely(e.alerts, e.latch, { code: 'paper-model-below-floor', severity: 'bug', codes: belowFloor.map((f) => `floor:${f.toLowerCase()}`) });
  }
  const seed = deps.ids.seedId();
  if (!isOwnId('seed', seed)) {
    throw new PaperModelError('bad-seed', 'a paper seed is sd_ and 32 lower-case hex characters');
  }
  latencyMs(1, decidedAt, inputsAsOf, model); // look-ahead throws here, before the token is used
  const overlay: Overlay = overlayFor(e, positionId, t1Plan.pool);
  const rentLocked: Lamports = exit ? readPosition(e.db, positionId).rentLocked : (0n as Lamports);

  // 4. T2: from here on, only the frozen plan it returns (its hash is T1's plan's)
  const redeemed = deps.redeemer.redeem(outcome.token, t1Plan);
  if (!redeemed.ok) {
    writeLines(deps, [paperRefusalLine({ positionId }, ['redeem:refused', ...redeemed.problems], e.clock.now())]);
    alertSafely(e.alerts, e.latch, { code: 'paper-redeem-refused', severity: 'warn', codes: [...redeemed.problems] });
    if (exit) {
      exitFailed(e, positionId);
    }
    return Object.freeze({ kind: 'redeem-refused', problems: Object.freeze([...redeemed.problems]) });
  }
  const plan = redeemed.plan;
  const ref = { intentId: plan.intentId, positionId: plan.positionId, orderId: plan.orderId };

  // 5. submitted
  if (markSubmittedTx(e, plan.orderId) !== 'ok') {
    writeLines(deps, [paperRefusalLine(ref, ['submit:not-run'], e.clock.now())]);
    if (exit) {
      exitFailed(e, positionId);
    }
    return Object.freeze({ kind: 'not-submitted', orderId: plan.orderId });
  }

  deps.running.add(plan.orderId);
  try {
    return await runAndSettle(deps, { plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model, strategy, exit, positionId, ref, site });
  } finally {
    deps.running.delete(plan.orderId);
  }
}

interface Submitted {
  readonly plan: OrderPlan;
  readonly seed: string;
  readonly decidedAt: number;
  readonly inputsAsOf: number | null;
  readonly overlay: Overlay;
  readonly rentLocked: Lamports;
  readonly model: PaperModel;
  readonly strategy: StrategyId | null;
  readonly exit: boolean;
  readonly positionId: string;
  readonly ref: { readonly intentId: string; readonly positionId: string; readonly orderId: string };
  readonly site: FaultSite;
}

async function runAndSettle(deps: PaperStepDeps, s: Submitted): Promise<PaperStepOutcome> {
  const e = deps.engine;
  const { plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model, strategy } = s;
  // 6. the run, with this order's gate on the engine's one latch; its 2x shadow starts with it (step 8i)
  const gate = strategy === null ? NEVER_ASKED : buyGate(e, strategy, plan);
  const shadow = startShadow(deps.shadow, { plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model, gate });
  let booked: PaperFill | null = null;
  try {
    const outcome = await runOrder(deps, s, gate);
    booked = outcome.booked;
    return outcome.step;
  } finally {
    shadowDone(shadow, booked);
  }
}

async function runOrder(deps: PaperStepDeps, s: Submitted, gate: BuyGate): Promise<{ readonly step: PaperStepOutcome; readonly booked: PaperFill | null }> {
  const e = deps.engine;
  const { plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model, exit, positionId, ref, site } = s;
  const only = (step: PaperStepOutcome): { readonly step: PaperStepOutcome; readonly booked: null } => Object.freeze({ step, booked: null });
  const executor = createPaperExecutor({ ...deps.exec, gate, clock: e.clock });
  const result = await executor.run({ plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model });
  if (result.fill === null) {
    // 7. a bug of the run: no fill; the reconciler fails the order with every allowed attempt charged
    // classify reads the code: a listed one is error:paper-<code> (look-ahead latches), 'unexpected' is not listed
    const code = reported(e, site, new PaperModelError(result.fault as PaperModelErrorCode, 'the paper run gave no fill'));
    writeLines(deps, [paperRefusalLine(ref, ['run:no-fill', code], e.clock.now())]);
    if (exit) {
      exitFailed(e, positionId);
    }
    return only(Object.freeze({ kind: 'no-fill', orderId: plan.orderId, code }));
  }

  // 8. T3, with the busy retries
  const fill: PaperFill = result.fill;
  let settled: SettleOutcome = settleTx(e, fill);
  for (let i = 0; i < SETTLE_RETRIES && settled.kind === 'error' && settled.busy; i += 1) {
    await sleep(deps.exec.timers, SETTLE_RETRY_MS);
    settled = settleTx(e, fill);
  }
  if (settled.kind === 'error' && settled.busy) {
    // entries are latched already: T3 reported each busy refusal, and three in ten minutes are the fault sink's
    // busy storm (storage-busy, and its disk-db halt)
    alertSafely(e.alerts, e.latch, { code: 'settle-busy', severity: 'warn', codes: [plan.kind] });
  }

  // 9. the lines, the alert, the exit watch
  writeLines(deps, settleLines(plan, fill, settled, e.clock.now()));
  if (settled.kind === 'settled') {
    alertSafely(e.alerts, e.latch, { code: plan.kind === 'buy' ? 'paper-buy' : plan.kind === 'sell' ? 'paper-sell' : 'paper-close', severity: 'info', codes: [plan.positionId, `fill:${settled.fill}`, `position:${settled.status}`] });
  }
  if (exit && (settled.kind !== 'settled' || settled.fill !== 'landed')) {
    exitFailed(e, positionId);
  }
  switch (settled.kind) {
    case 'settled':
      // booked: only now is the real fill the shadow's to clamp to
      return Object.freeze({ step: Object.freeze({ kind: 'settled', orderId: plan.orderId, fill: settled.fill, status: settled.status }), booked: fill });
    case 'duplicate': {
      // someone else settled this order while it ran (the reconciler's 120-second rule, or a second run): the books
      // hold a fill this run did not make, so this one is lost. Never silence (s.17, 8f): the paper-ledger halt
      persistHaltTx(e, 'paper-ledger:paper');
      e.latch.set('bug');
      alertSafely(e.alerts, e.latch, { code: 'settle-duplicate', severity: 'bug', codes: [plan.kind] });
      return only(Object.freeze({ kind: 'halted', orderId: plan.orderId, code: 'duplicate' }));
    }
    case 'halted':
      return only(Object.freeze({ kind: 'halted', orderId: plan.orderId, code: settled.code }));
    case 'error':
      return only(Object.freeze({ kind: 'unsettled', orderId: plan.orderId, code: settled.code }));
  }
}

/** Our own landed paper trades of a position in one pool, for the exit step (app/settle-tx.ts overlayFor). */
export function createOverlaySource(engine: Pick<EngineDeps, 'db'>): OverlaySource {
  return Object.freeze({ overlayOf: (positionId: string, pool: string): Overlay => overlayFor(engine, positionId, pool) });
}
