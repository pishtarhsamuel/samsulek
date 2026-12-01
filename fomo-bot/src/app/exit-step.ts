// The exit step (docs/ENGINE_DESIGN.md s.3, a paper sell up to T1; s.10 row 8d): an exit request in, T1's outcome
// out. In this order:
// 1. nothing while the slot is unknown or the request is malformed (no flag is read: exits run under KILL, a
//    halt, a pause and latched entries);
// 2. the position, its sells in flight and the exit caps, read in one transaction that writes nothing; only an
//    open or exiting position is sold;
// 3. the engine's own pool read (P0: exits first) and our own landed trades in the pool (the overlay), then the
//    quote: the read's sell fee and slot, and execution/paper-model.ts's exactOut, the math the fill uses;
// 4. the plan (execution/planner.ts): floor(sellable x fraction / 10,000) of min(ledger, chain) less the sells in
//    flight (C8), or the account close of an exiting position;
// 5. T1, which re-reads the position and the exit number inside its own transaction and approves a valid
//    reduce-only exit whatever the flags.
// A failed, wrong or stale read, an unreadable overlay, no quote or nothing to sell runs nothing and uses no exit
// number: the exit loop asks again. Paper only (the chain's tokens are the ledger's).
import { HARD_CAPS } from '../config/caps.ts';
import { isIdText } from '../core/ids.ts';
import { slot as slotOf } from '../core/solana.ts';
import type { Bps, TokenUnits } from '../core/units.ts';
import { PAPER_RULES, exactOut, type FeeSource, type Overlay, type PoolRead, type PoolReader } from '../execution/paper-model.ts';
import { exitSize, planExit } from '../execution/planner.ts';
import type { PlanUrgency } from '../risk/plan.ts';
import type { ApprovedPool, PlanCaps } from '../risk/recheck.ts';
import { readPosition, type StoredPosition } from '../storage/repo-book.ts';
import { exitsInFlight, type IntentInputs } from '../storage/repo-orders.ts';
import { approveExitTx, exitIntentId, type EngineDeps, type ExitOrigin6d, type ExitOutcome, type ExitRequest } from './approve-tx.ts';
import { exitPlanCapsOf } from './caps.ts';
import { classify } from './faults.ts';
import { readActiveConfig } from './snapshot.ts';

/** What the exit loop asks for (Phase 3 makes it): a position, a fraction and why. */
export interface ExitSignal {
  readonly positionId: string;
  readonly fractionBps: number;
  readonly urgency: PlanUrgency;
  readonly reasons: readonly string[];
  readonly inputs: IntentInputs;
  readonly inputsAsOf: number | null;
  readonly origin: ExitOrigin6d;
}

/** Our own landed paper trades in a position's pool, from its fills (step 8e wires it). */
export interface OverlaySource {
  overlayOf(positionId: string): Overlay;
}

export interface ExitStepDeps {
  readonly engine: EngineDeps;
  readonly pools: PoolReader;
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
  | 'pool-read-failed'
  | 'wrong-read'
  | 'stale-read'
  | 'overlay-error'
  | 'no-quote'
  | 'nothing-to-sell';

export type ExitStepOutcome =
  | { readonly kind: 'not-run'; readonly code: ExitNotRun }
  | { readonly kind: 'sent'; readonly request: ExitRequest; readonly outcome: ExitOutcome };

/** Slots of margin for T1: a read older than the freshness window less this is not sent (as the entry step). */
const SLOT_MARGIN = 2;

const notRun = (code: ExitNotRun): ExitStepOutcome => Object.freeze({ kind: 'not-run', code });

function fresh(read: PoolRead, current: bigint, caps: PlanCaps): boolean {
  const window = BigInt(Math.max(0, Math.min(caps.planFreshSlots, HARD_CAPS.planFreshSlots) - SLOT_MARGIN));
  const ok = (s: bigint): boolean => s <= current && current - s <= window;
  return ok(read.contextSlot) && ok(read.feeConfigSlot);
}

export async function exitStep(deps: ExitStepDeps, signal: ExitSignal, pool: ApprovedPool): Promise<ExitStepOutcome> {
  const e = deps.engine;
  const current = e.slots.currentSlot();
  if (current === null) {
    return notRun('slot-unknown');
  }
  const { positionId, fractionBps, urgency, reasons, inputs, inputsAsOf, origin } = signal; // each read once
  if (!isIdText(positionId) || !Number.isInteger(fractionBps) || fractionBps < 1 || fractionBps > 10_000) {
    return notRun('bad-request');
  }

  // 2. the position, its sells in flight and the caps, in one transaction that writes nothing
  let p: StoredPosition;
  let inFlightTokens: bigint;
  let caps: PlanCaps;
  try {
    const r = e.db.transaction((tx) => {
      const position = readPosition(tx, positionId);
      return { position, inFlight: exitsInFlight(tx, position.id), caps: exitPlanCapsOf(readActiveConfig(tx).tunables) };
    });
    p = r.position;
    inFlightTokens = r.inFlight.sellTokens;
    caps = r.caps;
  } catch (err) {
    e.faults.report('t1-exit', classify(err));
    return notRun('read-error');
  }
  if ((p.status !== 'open' && p.status !== 'exiting') || p.mode !== 'paper') {
    return notRun('position-not-sellable');
  }

  // 3. the engine's own read, our overlay, the quote
  const back = BigInt(HARD_CAPS.planFreshSlots - SLOT_MARGIN);
  let read: PoolRead | null;
  try {
    read = await deps.pools.read(pool.id, pool.venue, slotOf(current > back ? current - back : 0n), 'P0');
  } catch {
    read = null;
  }
  if (read === null) {
    return notRun('pool-read-failed');
  }
  if (typeof read !== 'object' || read.pool !== pool.id || read.mint !== p.mint || read.venue !== pool.venue) {
    return notRun('wrong-read');
  }
  if (!fresh(read, current, caps)) {
    return notRun('stale-read');
  }
  let overlay: Overlay;
  try {
    overlay = deps.overlays.overlayOf(p.id);
  } catch {
    return notRun('overlay-error');
  }
  const held = p.tokenUnits; // paper: the chain's tokens are the ledger's (Phase 8 reads the reconciler)
  const sellable = (held > inFlightTokens ? held - inFlightTokens : 0n) as TokenUnits;
  const open = p.status === 'open';
  const size = open ? exitSize(sellable, fractionBps as Bps) : 0n; // 0: the planner makes no plan (nothing to sell)
  const feeBps = read.feeBps.sell;
  let quotedOut = 0n;
  if (open) {
    let q: ReturnType<typeof exactOut>;
    try {
      q = exactOut('sell', size, read, overlay, feeBps);
    } catch {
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
