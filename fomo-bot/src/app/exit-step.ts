// The exit step (docs/ENGINE_DESIGN.md s.3, a paper sell up to T1; s.10 row 8d): an exit request in, T1's outcome
// out. In this order:
// 1. nothing while the slot is unknown or the request is malformed (no flag is read: exits run under KILL, a
//    halt, a pause and latched entries);
// 2. the position, its sells in flight, the exit caps and the pool of its landed orders, read in one transaction that
//    writes nothing; only an open or exiting position is sold, and only where it was bought (app/exit-pool.ts);
// 3. the engine's own pool read (P0: exits first), checked at once (execution/paper-model.ts checkedRead), and our
//    own landed trades in that pool alone (the overlay: review AH, risk 1), then the quote: the read's sell fee and
//    slot, and execution/paper-model.ts's exactOut, the math the fill uses;
// 4. the plan (execution/planner.ts): floor(sellable x fraction / 10,000) of min(ledger, chain) less the sells in
//    flight (C8), or the account close of an exiting position;
// 5. T1, which re-reads the position and the exit number inside its own transaction and approves a valid
//    reduce-only exit whatever the flags. It proves an owner's order and checks the pool again itself.
// A failed, wrong, malformed or stale read, an unreadable overlay, no quote or nothing to sell runs nothing and uses
// no exit number: the exit loop asks again; a failed read carries the reader's reason (C122). Every such not-run, an
// unknown slot and an unreadable position among them, and any throw after the position read (the planner, the fee
// source, the id draw), is told to the exit watch, so five in a row raise exit-blocked (review AH, risk 2); an
// unreadable overlay and a throw are also t1-exit faults. The step never throws (review AH, security F1 and risk 3):
// anything thrown is the not-run 'step-error'. Paper only (the chain's tokens are the ledger's).
import { HARD_CAPS } from '../config/caps.ts';
import { isOwnId } from '../core/ids.ts';
import { slot as slotOf } from '../core/solana.ts';
import type { Bps, TokenUnits } from '../core/units.ts';
import { PAPER_RULES, checkedRead, exactOut, quoteFeeBps, type FeeSource, type Overlay, type PoolRead } from '../execution/paper-model.ts';
import { exitSize, planExit } from '../execution/planner.ts';
import type { PlanUrgency } from '../risk/plan.ts';
import type { ApprovedPool, PlanCaps } from '../risk/recheck.ts';
import { readPosition, type StoredPosition } from '../storage/repo-book.ts';
import { exitsInFlight, type IntentInputs } from '../storage/repo-orders.ts';
import { approveExitTx, exitIntentId, type EngineDeps, type ExitOrigin, type ExitOutcome, type ExitRequest } from './approve-tx.ts';
import { exitPlanCapsOf } from './caps.ts';
import { exitPoolAllowed, exitPoolRecord } from './exit-pool.ts';
import { AppError, classify } from './faults.ts';
import type { PoolReadCode, ReasonedPoolReader } from './pool-reader.ts';
import { readActiveConfig } from './snapshot.ts';

/** What the exit loop asks for (Phase 3 makes it): a position, a fraction and why. */
export interface ExitSignal {
  readonly positionId: string;
  readonly fractionBps: number;
  readonly urgency: PlanUrgency;
  readonly reasons: readonly string[];
  readonly inputs: IntentInputs;
  readonly inputsAsOf: number | null;
  readonly origin: ExitOrigin;
}

/** Our own landed paper trades of a position in one pool, from its fills in that pool only (step 8e wires it). */
export interface OverlaySource {
  overlayOf(positionId: string, pool: string): Overlay;
}

export interface ExitStepDeps {
  readonly engine: EngineDeps;
  readonly pools: Pick<ReasonedPoolReader, 'readWhy'>;
  readonly fees: FeeSource;
  readonly overlays: OverlaySource;
  /** From the engine's Rng. */
  readonly ids: { orderId(): string };
}

export type ExitNotRun =
  | 'slot-unknown'
  | 'bad-request'
  | 'read-error'
  | 'position-not-sellable'
  | 'wrong-pool'
  | 'pool-read-failed'
  | 'wrong-read'
  | 'bad-read'
  | 'stale-read'
  | 'overlay-error'
  | 'no-quote'
  | 'nothing-to-sell'
  | 'step-error';

export type ExitStepOutcome =
  | { readonly kind: 'not-run'; readonly code: Exclude<ExitNotRun, 'pool-read-failed'> }
  | { readonly kind: 'not-run'; readonly code: 'pool-read-failed'; readonly why: PoolReadCode }
  | { readonly kind: 'sent'; readonly request: ExitRequest; readonly outcome: ExitOutcome };

/** Slots of margin for T1: a read older than the freshness window less this is not sent (as the entry step). */
const SLOT_MARGIN = 2;

const notRun = (code: Exclude<ExitNotRun, 'pool-read-failed'>): ExitStepOutcome => Object.freeze({ kind: 'not-run', code });
/** The reader's reasons (a Record of its type: one missing here does not compile); this file loads nothing of the reader. */
const WHYS: Readonly<Record<PoolReadCode, true>> = {
  'venue-unsupported': true,
  missing: true,
  newer: true,
  malformed: true,
  'quote-not-sol': true,
  'fee-unexpected': true,
  'not-canonical': true,
  'wrong-mint': true,
  'curve-complete': true,
  'venue-disabled': true,
  'read-failed': true,
  timeout: true,
  'below-min': true,
  'slot-back': true,
  'no-context': true,
  'bad-input': true,
  error: true,
};
const knownWhy = (code: unknown): PoolReadCode => (typeof code === 'string' && Object.hasOwn(WHYS, code) ? (code as PoolReadCode) : 'error');
const readFailed = (why: PoolReadCode): ExitStepOutcome => Object.freeze({ kind: 'not-run', code: 'pool-read-failed', why });

function fresh(read: PoolRead, current: bigint, caps: PlanCaps): boolean {
  const window = BigInt(Math.max(0, Math.min(caps.planFreshSlots, HARD_CAPS.planFreshSlots) - SLOT_MARGIN));
  const ok = (s: bigint): boolean => s <= current && current - s <= window;
  return ok(read.contextSlot) && ok(read.feeConfigSlot);
}

/** The position the step is about, once it is known by its id's grammar: what keeps it unsold is told to the exit watch. */
interface Seen {
  positionId: string | null;
}

/** Runs an outside call that must not throw (the fault sink and the exit watch, by their contracts). */
function contained(fn: () => void): void {
  try {
    fn();
  } catch {
    // both never throw by contract and contain their own sinks; nothing more can be done here
  }
}

/** The exit step; never throws (anything thrown is 'step-error', a t1-exit fault and, after the position read, a failed exit). */
export async function exitStep(deps: ExitStepDeps, signal: ExitSignal, pool: ApprovedPool): Promise<ExitStepOutcome> {
  const seen: Seen = { positionId: null };
  let out: ExitStepOutcome;
  try {
    out = await exitOnce(deps, signal, pool, seen);
  } catch (err) {
    contained(() => deps.engine.faults.report('t1-exit', classify(err)));
    out = notRun('step-error');
  }
  const id = seen.positionId;
  if (id !== null && out.kind === 'not-run' && BLOCKED.has(out.code)) {
    contained(() => deps.engine.exitWatch.failed(id));
  }
  return out;
}

/** The not-runs that leave a sellable position unsold: each counts toward exit-blocked (RISK_POLICY s.9). */
const BLOCKED: ReadonlySet<ExitNotRun> = new Set<ExitNotRun>(['slot-unknown', 'read-error', 'wrong-pool', 'pool-read-failed', 'wrong-read', 'bad-read', 'stale-read', 'overlay-error', 'no-quote', 'step-error']);

async function exitOnce(deps: ExitStepDeps, signal: ExitSignal, poolIn: ApprovedPool, seen: Seen): Promise<ExitStepOutcome> {
  const pool: ApprovedPool = Object.freeze({ id: poolIn.id, venue: poolIn.venue, quoteMint: poolIn.quoteMint }); // copied: the pool checked is the pool sold in
  const e = deps.engine;
  const current = e.slots.currentSlot();
  if (current === null) {
    const id: unknown = signal.positionId;
    seen.positionId = isOwnId('position', id) ? id : null;
    return notRun('slot-unknown');
  }
  const { positionId, fractionBps, urgency, reasons, inputs, inputsAsOf, origin } = signal; // each read once
  if (!isOwnId('position', positionId) || !Number.isInteger(fractionBps) || fractionBps < 1 || fractionBps > 10_000) {
    return notRun('bad-request');
  }

  // 2. the position, its sells in flight, the caps and its pool, in one transaction that writes nothing
  let p: StoredPosition;
  let inFlightTokens: bigint;
  let caps: PlanCaps;
  let poolOk: boolean;
  try {
    const r = e.db.transaction((tx) => {
      const position = readPosition(tx, positionId);
      return { position, inFlight: exitsInFlight(tx, position.id), caps: exitPlanCapsOf(readActiveConfig(tx).tunables), poolOk: exitPoolAllowed(exitPoolRecord(tx, position.id), pool) };
    });
    p = r.position;
    inFlightTokens = r.inFlight.sellTokens;
    caps = r.caps;
    poolOk = r.poolOk;
  } catch (err) {
    seen.positionId = positionId;
    e.faults.report('t1-exit', classify(err));
    return notRun('read-error');
  }
  if ((p.status !== 'open' && p.status !== 'exiting') || p.mode !== 'paper') {
    return notRun('position-not-sellable');
  }
  seen.positionId = p.id;
  if (!poolOk) {
    e.faults.report('t1-exit', classify(new AppError('wrong-pool', 'the exit loop named a pool that is not the position\'s')));
    return notRun('wrong-pool');
  }

  // 3. the engine's own read, our overlay, the quote
  const back = BigInt(HARD_CAPS.planFreshSlots - SLOT_MARGIN);
  let raw: unknown;
  try {
    const r = await deps.pools.readWhy({ venue: pool.venue, pool: pool.id, mint: p.mint }, slotOf(current > back ? current - back : 0n), 'P0');
    if (!('read' in r)) {
      return readFailed(knownWhy(r.code));
    }
    if ((r.read as unknown) === null || (r.read as unknown) === undefined) {
      return readFailed('error');
    }
    raw = r.read; // the read's slot is checked against the feed below, judged or not (P206)
  } catch {
    return readFailed('error');
  }
  const read: PoolRead | 'wrong-read' | 'bad-read' = checkedRead(raw, { venue: pool.venue, pool: pool.id, mint: p.mint });
  if (typeof read === 'string') {
    return notRun(read);
  }
  const after = e.slots.currentSlot(); // the read is judged by the slot now: one that took a second is newer than `current` (C159)
  if (after === null) {
    return notRun('slot-unknown');
  }
  if (!fresh(read, after, caps)) {
    return notRun('stale-read');
  }
  let overlay: Overlay;
  try {
    overlay = deps.overlays.overlayOf(p.id, read.pool); // the fills of this pool only (review AH, risk 1)
  } catch (err) {
    e.faults.report('t1-exit', classify(err));
    return notRun('overlay-error');
  }
  const held = p.tokenUnits; // paper: the chain's tokens are the ledger's (Phase 8 reads the reconciler)
  const sellable = (held > inFlightTokens ? held - inFlightTokens : 0n) as TokenUnits;
  const open = p.status === 'open';
  const size = open ? exitSize(sellable, fractionBps as Bps) : 0n; // 0: the planner makes no plan (nothing to sell)
  const feeBps = quoteFeeBps(read); // the highest total among the read's near sets (PHASE3_DESIGN s.16.1)
  let quotedOut = 0n;
  if (open) {
    let q: ReturnType<typeof exactOut>;
    try {
      q = exactOut('sell', size, read, overlay);
    } catch (err) {
      e.faults.report('t1-exit', classify(err));
      return notRun('overlay-error');
    }
    if (typeof q !== 'bigint') {
      return notRun('no-quote');
    }
    quotedOut = q;
  }
  const quote = Object.freeze({ slot: read.contextSlot as bigint, feeBps, feeConfigSlot: read.feeConfigSlot as bigint });

  // 4. the plan for the exit number T1 will re-read
  const plan = planExit({
    orderId: deps.ids.orderId(),
    intentId: exitIntentId(p.id, p.exitSeq),
    positionId: p.id,
    mint: p.mint,
    pool,
    wallet: e.identity.wallet,
    tokenAccount: e.identity.tokenAccountOf(p.mint),
    status: p.status,
    sellable,
    ledgerTokens: held,
    chainTokens: held,
    fractionBps: fractionBps as Bps,
    urgency,
    quote,
    quotedOut,
    caps,
    p75: deps.fees.p75(pool.id),
    costBasis: p.costBasis,
    attempts: PAPER_RULES.maxAttempts,
  });
  if (plan === null) {
    return notRun('nothing-to-sell');
  }

  // 5. T1 re-reads everything and decides
  const request: ExitRequest = Object.freeze({
    positionId: p.id,
    fractionBps,
    urgency,
    reasons,
    inputs,
    inputsAsOf,
    origin,
    plan,
    market: Object.freeze({ quote, quotedOut, pool, attemptsAllowed: PAPER_RULES.maxAttempts, simulatedCu: null }),
  });
  return Object.freeze({ kind: 'sent', request, outcome: approveExitTx(e, request) });
}
