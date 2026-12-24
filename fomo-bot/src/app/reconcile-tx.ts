// The paper reconciler (docs/ENGINE_DESIGN.md s.5, s.9, s.17; step 8f): our own books against themselves, at the
// boot and every 5 minutes (the run loop calls it; the engine's start does not yet: no process entry exists).
// - recoverAtBoot (C67): every paper order left approved or submitted by a crash is failed as at a restart: an
//   approved one is first marked submitted (never approved>failed without a fill: review AG), then T3 books the
//   worst case, every allowed attempt (at most 3) charged its base and priority fee at the plan's CU price and
//   limit (paper-model attemptFees), outcome 'restart', with a new seed; a failed buy is abandoned by T3 itself.
// - reconcilePaperTx: the view read in one read transaction, the pure checks (portfolio/reconcile.ts), the stale
//   approved or submitted orders (over 120 s, held by no run; review AI, risk 1) failed the same way with an alert,
//   and any mismatch, an order
//   whose plan cannot be read included, sets the paper-ledger:paper halt (only the owner lifts it, at the server),
//   with a bug alert and the entry latch. Exits go on.
// Its lines hold counts and codes only (review AG, security). A fault is reported at 'reconcile';
// nothing here throws but recoverAtBoot called while an order runs (C43).
import type { Lamports, MicroLamportsPerCu } from '../core/units.ts';
import { attemptFees, paperModel, type PaperAttempt, type PaperFill, type PaperModel } from '../execution/paper-model.ts';
import { paperProblems } from '../portfolio/reconcile.ts';
import { readReconcileView, type ReconcileOrder, type ReconcileView } from '../storage/repo-reconcile.ts';
import { alertSafely, persistHaltTx, type StoreDeps } from './approve-tx.ts';
import { reconcileLine, type DecisionWriter, type ReconcileCounts } from './decisions.ts';
import { classify } from './faults.ts';
import { markSubmittedTx, settleTx } from './settle-tx.ts';
import { readActiveConfig } from './snapshot.ts';

export interface ReconcileDeps {
  readonly engine: StoreDeps;
  readonly decisions: DecisionWriter;
  /** The engine's Rng: a new seed for each restarted order's fill. */
  readonly ids: { seedId(): string };
  /** The orders a paper run holds now (app/paper-step.ts adds each after its submitted mark, removes it at the end). */
  readonly running: ReadonlySet<string>;
}

export type ReconcileOutcome =
  | { readonly kind: 'ok'; readonly restarted: number }
  | { readonly kind: 'halted'; readonly codes: readonly string[]; readonly restarted: number }
  | { readonly kind: 'error'; readonly code: string };

const PAPER_LEDGER_HALT = 'paper-ledger:paper';
const MAX_ATTEMPTS = 3;

/** The worst case of an order a restart cut off (C67): every allowed attempt sent and failed. */
function restartFill(o: ReconcileOrder & { readonly plan: NonNullable<ReconcileOrder['plan']> }, model: PaperModel, seed: string, at: number): PaperFill {
  const fees = attemptFees({ cuPrice: o.plan.cuPrice as MicroLamportsPerCu, cuLimit: o.plan.cuLimit }, model);
  const attempts: PaperAttempt[] = [];
  for (let n = 1; n <= Math.min(o.plan.attempts, MAX_ATTEMPTS); n += 1) {
    attempts.push(Object.freeze({ n, at, readSlot: null, outcome: 'restart', baseFee: fees.base, priorityFee: fees.priority, quotedOut: 0n, rollBps: null, pFailBps: 0 }));
  }
  const zero = 0n as Lamports;
  return Object.freeze({
    orderId: o.id,
    positionId: o.positionId,
    kind: o.kind,
    status: 'failed',
    attempts: Object.freeze(attempts),
    inAmount: 0n,
    outAmount: 0n,
    venueFee: zero,
    networkFee: attempts.reduce((s, a) => s + a.baseFee + a.priorityFee, 0n) as Lamports,
    tip: zero,
    rentPaid: zero,
    rentRefunded: zero,
    fillSlot: null,
    latencyMs: 0,
    seed,
    costMultiplier: 1,
    at,
  });
}

/** The paper model in effect (the active config's values, clamped to their floors). */
function modelOf(deps: ReconcileDeps): PaperModel {
  const { tunables } = readActiveConfig(deps.engine.db);
  return paperModel({ pFailBps: tunables.paper.pFailBps, extraLatencyMs: tunables.paper.extraLatencyMs, competitionBpsPerLeg: tunables.paper.competitionBpsPerLeg }, 1).model;
}

/** One order failed as at a restart; 'halted' when T3 refused it (its own halt is set). */
function restart(deps: ReconcileDeps, o: ReconcileOrder, model: PaperModel): 'restarted' | 'halted' | 'unreadable' | 'error' {
  if (o.plan === null) {
    return 'unreadable';
  }
  if (o.status === 'approved' && markSubmittedTx(deps.engine, o.id) !== 'ok') {
    return 'error';
  }
  const out = settleTx(deps.engine, restartFill({ ...o, plan: o.plan }, model, deps.ids.seedId(), deps.engine.clock.now()));
  return out.kind === 'settled' ? 'restarted' : out.kind === 'halted' ? 'halted' : 'error';
}

function halt(deps: ReconcileDeps, codes: readonly string[]): void {
  persistHaltTx(deps.engine, PAPER_LEDGER_HALT);
  deps.engine.latch.set('bug');
  alertSafely(deps.engine.alerts, deps.engine.latch, { code: 'paper-reconcile', severity: 'bug', codes: [...codes] });
}

function line(deps: ReconcileDeps, codes: readonly string[], nums: ReconcileCounts): void {
  const l = reconcileLine(codes, nums, deps.engine.clock.now());
  try {
    deps.decisions.write([l]);
  } catch {
    deps.engine.latch.set('decision-log');
  }
}

const readView = (deps: ReconcileDeps): ReconcileView => deps.engine.db.transaction((tx) => readReconcileView(tx));

/** Restarts the given orders; the codes of what stopped it ('plan-unreadable', 'settle-refused', 'restart-failed'). */
function restartAll(deps: ReconcileDeps, orders: readonly ReconcileOrder[]): { readonly restarted: number; readonly codes: readonly string[] } {
  const model = modelOf(deps);
  let restarted = 0;
  const codes = new Set<string>();
  for (const o of orders) {
    const r = restart(deps, o, model);
    if (r === 'restarted') {
      restarted += 1;
    } else {
      codes.add(r === 'unreadable' ? 'plan-unreadable' : r === 'halted' ? 'settle-refused' : 'restart-failed');
    }
  }
  return { restarted, codes: [...codes].sort() };
}

/** C67: every paper order a crash left approved or submitted is failed with every allowed attempt charged. */
export function recoverAtBoot(deps: ReconcileDeps): ReconcileOutcome {
  if (deps.running.size !== 0) {
    throw new TypeError('recoverAtBoot runs before any order does: a running one must not be booked as cut off (C43)');
  }
  try {
    const view = readView(deps);
    const left = view.orders.filter((o) => o.status === 'approved' || o.status === 'submitted');
    const { restarted, codes } = restartAll(deps, left);
    if (restarted > 0) {
      alertSafely(deps.engine.alerts, deps.engine.latch, { code: 'paper-orders-restarted', severity: 'warn', codes: [`orders:${restarted}`] });
    }
    if (codes.length > 0) {
      halt(deps, codes);
      line(deps, ['reconcile:boot', 'reconcile:mismatch', ...codes], { restarted });
      return Object.freeze({ kind: 'halted', codes: Object.freeze([...codes]), restarted });
    }
    line(deps, ['reconcile:boot'], { restarted });
    return Object.freeze({ kind: 'ok', restarted });
  } catch (e) {
    const f = classify(e);
    deps.engine.faults.report('reconcile', f);
    return Object.freeze({ kind: 'error', code: f.code });
  }
}

/** The periodic check (every 5 minutes, and after a T3 the caller chooses): stale orders failed, any mismatch halts. */
export function reconcilePaperTx(deps: ReconcileDeps): ReconcileOutcome {
  try {
    const view = readView(deps);
    const result = paperProblems(view, deps.engine.clock.now(), deps.running);
    const stale = view.orders.filter((o) => result.stale.includes(o.id));
    const { restarted, codes: restartCodes } = restartAll(deps, stale);
    if (restarted > 0) {
      alertSafely(deps.engine.alerts, deps.engine.latch, { code: 'paper-order-stale', severity: 'warn', codes: [`orders:${restarted}`] });
    }
    const codes = [...new Set([...result.problems.map((p) => p.code), ...restartCodes])].sort();
    const nums = { orders: view.orders.length, fills: view.fills.length, positions: view.positions.length, problems: result.problems.length, restarted };
    if (codes.length > 0) {
      halt(deps, codes);
      line(deps, ['reconcile:mismatch', ...codes], nums);
      return Object.freeze({ kind: 'halted', codes: Object.freeze(codes), restarted });
    }
    line(deps, ['reconcile:ok'], nums);
    return Object.freeze({ kind: 'ok', restarted });
  } catch (e) {
    const f = classify(e);
    deps.engine.faults.report('reconcile', f);
    return Object.freeze({ kind: 'error', code: f.code });
  }
}
