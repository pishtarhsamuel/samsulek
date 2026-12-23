// The paper executor (docs/ENGINE_DESIGN.md s.2 to s.4; step 8e): it pretends to send the frozen plan T2 handed
// over. Nothing is ever signed, sent or written; it never throws. For each attempt n, up to min(plan.attempts, 3):
// 1. wait on the monotonic timers until L(n) without the inputs' age has passed since the run's start (paper-model
//    attemptDelayMs), then 1,000 ms more, so that a node slightly behind can catch up; read the slot feed at the start,
//    before those 1,000 ms and after them (P156); a wait that alone ends past the window is not begun: a buy asks its
//    gate, and the attempt is 'read-failed' with the order expired;
// 2. a buy re-reads the buy gate (KILL, halts, pause, daily stop, breakers, the entry latch): closed, or a gate that
//    throws, stops the order (that attempt is 'gate-closed', no fees); exits never ask it (invariant 21);
// 3. before attempt 2 and 3 the feed's slot must be at or below the window's last feed slot, else 'window-passed'
//    (not sent, no fees) and the order expired; an unknown feed slot counts as passed;
// 4. from here the attempt is sent: its base and priority fees are charged whatever follows. A swap reads the pool
//    at the read floor, the highest slot the chain had surely reached when the wait ended (paper-model readFloor; buys
//    at P1, sells at P0), and checks the read (checkedRead); a feed that is unknown or stood still (unknown at the
//    start: the order ends there, failed), or a failed, wrong or malformed read, is 'read-failed', a read below the
//    floor 'read-early', a floor or a read past the window's end 'read-failed' with the order expired (it was sent and
//    cannot land); then the paper model's price (fillQuote, with our own overlay), 'curve-complete', 'read-failed' for
//    reserves that give no fill, 'below-min-out'; an account close reads no pool and needs a known feed slot. Last, the
//    landing roll: p from the executor's own p75 (unknown, malformed or throwing: clamped), landed when the seeded roll
//    is at or above p. The slippage limit is the plan's minimum output against the price at the real costs on the same
//    read: the 2x shadow (costMultiplier 2, step 8i) fails it only where the real order would on that read, and its own
//    doubled costs come off its output after (s.36: against the real plan's limit, the doubled costs alone would fail
//    nearly every shadow, and the 2x ledger would measure nothing).
// A landed buy pays its rent; a landed close (a sell that closes the account, or a close-account order) refunds
// exactly the rent locked; the tip only when it lands. A bug (a PaperModelError, look-ahead included, a malformed
// run, a part that throws where it may not) gives no fill and its code: the order stays submitted, and the
// reconciler fails it with every allowed attempt charged (s.5, C67's worst case), never a fill on a guess.
import type { MonoClock, Timers, WallClock } from '../core/clock.ts';
import { isOwnId } from '../core/ids.ts';
import { slot, type Slot } from '../core/solana.ts';
import type { Lamports, MicroLamportsPerCu } from '../core/units.ts';
import type { OrderPlan } from '../risk/plan.ts';
import {
  PAPER_MODEL_ERROR_CODES,
  PAPER_RULES,
  PaperModelError,
  attemptDelayMs,
  attemptFees,
  attemptWindow,
  bidClamped,
  checkedRead,
  fillQuote,
  landedTip,
  latencyMs,
  pFailFor,
  readFloor,
  rollBps,
  type AttemptOutcome,
  type AttemptWindow,
  type FeeSource,
  type FeedReading,
  type Overlay,
  type PaperAttempt,
  type PaperFill,
  type PaperModel,
  type PaperModelErrorCode,
  type PoolReader,
} from './paper-model.ts';

/** The engine's buy gate, re-read before every buy attempt: false while anything blocks entries. */
export interface BuyGate {
  open(): boolean;
}

/** The slot feed (app/slots.ts gives the engine's): null while unknown. */
export interface SlotFeed {
  currentSlot(): bigint | null;
}

/** One paper order to run: the frozen plan T2 returned, its seed (one per order, from the engine's Rng), the model. */
export interface PaperRun {
  readonly plan: OrderPlan;
  readonly seed: string;
  readonly decidedAt: number;
  readonly inputsAsOf: number | null;
  /** Our own landed trades in the plan's pool (overlayOf(fills, plan.pool)). */
  readonly overlay: Overlay;
  /** The rent the position's token account holds: a landed close refunds exactly this. */
  readonly rentLocked: Lamports;
  readonly model: PaperModel;
}

/** The fill, or none and the bug's code (the order then stays submitted for the reconciler). */
export type PaperRunResult = { readonly fill: PaperFill; readonly fault: null } | { readonly fill: null; readonly fault: PaperModelErrorCode | 'unexpected' };

export interface PaperExecutor {
  /** Never throws, never writes, never sends. */
  run(r: PaperRun): Promise<PaperRunResult>;
}

export interface PaperExecutorParts {
  readonly pools: PoolReader;
  readonly fees: FeeSource;
  readonly gate: BuyGate;
  readonly timers: Timers;
  readonly mono: MonoClock;
  /** The guarded clock: it stamps the fill. */
  readonly clock: WallClock;
  readonly slots: SlotFeed;
}

const ZERO = Object.freeze({ base: 0n as Lamports, priority: 0n as Lamports });
const isFn = (v: unknown): boolean => typeof v === 'function';
const has = (v: unknown, ...members: string[]): boolean => typeof v === 'object' && v !== null && members.every((m) => isFn((v as Record<string, unknown>)[m]));
const isU64 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= (1n << 64n) - 1n;

/** The run's inputs, each read once and checked; anything wrong throws (a bug: no fill). */
interface Inputs {
  readonly plan: OrderPlan;
  readonly kind: 'buy' | 'sell' | 'close-account';
  readonly seed: string;
  readonly overlay: Overlay;
  readonly rentLocked: Lamports;
  readonly model: PaperModel;
  readonly steps: readonly { readonly latency: number; readonly delay: number; readonly inVain: boolean; readonly window: AttemptWindow }[];
  readonly fees: { readonly base: Lamports; readonly priority: Lamports };
  readonly tip: Lamports;
  /** The model at the real costs: the slippage limit's price (s.36). */
  readonly realModel: PaperModel;
}

function inputsOf(r: PaperRun): Inputs {
  if (typeof r !== 'object' || (r as unknown) === null) {
    throw new TypeError('a paper run is an object'); // a caller's bug: 'unexpected'
  }
  const { seed, decidedAt, inputsAsOf, overlay, rentLocked, model } = r; // each read once
  // the plan copied once; the checks and the run use only the copy, so a getter cannot pass a check with one value and
  // fill with another (review AI, security 2)
  const given: unknown = r.plan;
  if (typeof given !== 'object' || given === null) {
    throw new PaperModelError('bad-plan', 'a plan is an object');
  }
  const plan = Object.freeze({ ...(given as OrderPlan) });
  const { mode, kind, orderId, positionId, attempts, inAmount, minOut, rentLamports, closeAccountAfter, quoteSlot, cuPrice, cuLimit, tip } = plan;
  if (mode !== 'paper') {
    throw new PaperModelError('not-paper', 'the paper executor runs paper plans only');
  }
  if (kind !== 'buy' && kind !== 'sell' && kind !== 'close-account') {
    throw new PaperModelError('not-a-swap', 'a paper order is a buy, a sell or an account close');
  }
  if (!isOwnId('seed', seed)) {
    throw new PaperModelError('bad-seed', 'a paper seed is sd_ and 32 lower-case hex characters');
  }
  if (!isOwnId('order', orderId) || !isOwnId('position', positionId) || !Number.isInteger(attempts) || attempts < 1) {
    throw new PaperModelError('bad-plan', 'a plan needs its own order and position ids and at least one attempt');
  }
  if (!isU64(inAmount) || !isU64(minOut) || !isU64(rentLamports) || !isU64(rentLocked) || typeof closeAccountAfter !== 'boolean') {
    throw new PaperModelError('bad-plan', 'a plan needs u64 amounts and a close flag');
  }
  const steps = [];
  for (let n = 1; n <= Math.min(attempts, PAPER_RULES.maxAttempts); n += 1) {
    const latency = latencyMs(n, decidedAt, inputsAsOf, model);
    const delay = attemptDelayMs(n, decidedAt, inputsAsOf, model);
    // P156 item 8: the wait alone, in slots after the quote, ends past the window
    const inVain = attemptWindow(quoteSlot as Slot, delay).lastFeedSlot < quoteSlot;
    steps.push(Object.freeze({ latency, delay, inVain, window: attemptWindow(quoteSlot as Slot, latency) }));
  }
  return Object.freeze({
    plan,
    kind,
    seed,
    overlay,
    rentLocked,
    model,
    steps: Object.freeze(steps),
    fees: attemptFees({ cuPrice, cuLimit }, model),
    tip: landedTip({ tip }, model),
    realModel: Object.freeze({ pFailBps: model.pFailBps, extraLatencyMs: model.extraLatencyMs, competitionBps: model.competitionBps, costMultiplier: 1 as const }),
  });
}

/** A PaperModelError's code, read as its own data property and checked against the list; anything else unexpected. */
function faultOf(e: unknown): PaperModelErrorCode | 'unexpected' {
  try {
    if (e instanceof PaperModelError) {
      const d = Object.getOwnPropertyDescriptor(e, 'code');
      const code: unknown = d !== undefined && 'value' in d ? d.value : undefined;
      if (typeof code === 'string' && (PAPER_MODEL_ERROR_CODES as readonly string[]).includes(code)) {
        return code as PaperModelErrorCode;
      }
    }
  } catch {
    // a hostile error object: unexpected
  }
  return 'unexpected';
}

export function createPaperExecutor(o: PaperExecutorParts): PaperExecutor {
  const { pools, fees, gate, timers, mono, clock, slots } = o ?? ({} as PaperExecutorParts);
  if (!has(pools, 'read') || !has(fees, 'p75') || !has(gate, 'open') || !has(timers, 'after') || !has(mono, 'nowMs') || !has(clock, 'now') || !has(slots, 'currentSlot')) {
    throw new TypeError('the paper executor needs the pool reader, the fee source, the buy gate, the timers, both clocks and the slot feed');
  }
  /** Closed when it says anything but true, or throws (fail closed). */
  const gateOpen = (): boolean => {
    try {
      return gate.open() === true;
    } catch {
      return false;
    }
  };
  const feedSlot = (): bigint | null => {
    try {
      const s: unknown = slots.currentSlot();
      return typeof s === 'bigint' && s >= 0n ? s : null;
    } catch {
      return null;
    }
  };
  /** Clamped unless the executor's own p75 is known, well formed and at or below our bid (never the planner's word). */
  const clamped = (cuPrice: MicroLamportsPerCu, pool: string): boolean => {
    try {
      return bidClamped(cuPrice, fees.p75(pool));
    } catch {
      return true;
    }
  };
  const nowMs = (): number => {
    const now = mono.nowMs();
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError('the monotonic clock must give a finite number');
    }
    return now;
  };
  const readFeed = (): FeedReading => ({ slot: feedSlot(), atMs: nowMs() });
  const sleepUntil = async (target: number): Promise<void> => {
    const ms = Math.ceil(target - nowMs());
    if (ms > 0) {
      await new Promise<void>((resolve) => {
        timers.after(ms, resolve);
      });
    }
  };

  const runOnce = async (r: PaperRun): Promise<PaperFill> => {
    const begun = readFeed();
    const x = inputsOf(r);
    const { plan, kind, seed } = x;
    const list: PaperAttempt[] = [];
    const push = (n: number, readSlot: bigint | null, outcome: AttemptOutcome, f: { base: Lamports; priority: Lamports }, quotedOut: bigint, roll: number | null, p: number): void => {
      list.push(Object.freeze({ n, at: clock.now(), readSlot: readSlot === null ? null : slot(readSlot), outcome, baseFee: f.base, priorityFee: f.priority, quotedOut, rollBps: roll, pFailBps: p }));
    };
    let status: 'failed' | 'expired' = 'failed';
    let landed: { readonly out: bigint; readonly venueFee: Lamports; readonly slot: bigint } | null = null;
    let latency = 0;
    for (const [i, step] of x.steps.entries()) {
      const n = i + 1;
      const w = step.window;
      latency = step.latency;
      let readings: readonly [FeedReading, FeedReading] | null = null;
      if (!step.inVain) {
        await sleepUntil(begun.atMs + step.delay);
        const ended = readFeed();
        await sleepUntil(ended.atMs + PAPER_RULES.settleMs);
        readings = [ended, readFeed()];
      }
      if (kind === 'buy' && !gateOpen()) {
        push(n, null, 'gate-closed', ZERO, 0n, null, 0);
        break;
      }
      if (readings === null) {
        push(n, null, 'read-failed', x.fees, 0n, null, pFailFor(x.model, clamped(plan.cuPrice, plan.pool))); // too old before its wait began
        status = 'expired';
        break;
      }
      const [waited, settled] = readings;
      if (n >= 2 && (settled.slot === null || settled.slot > w.lastFeedSlot)) {
        push(n, null, 'window-passed', ZERO, 0n, null, 0);
        status = 'expired';
        break;
      }
      // sent: its fees are charged from here on
      const p = pFailFor(x.model, clamped(plan.cuPrice, plan.pool));
      const floor = kind === 'close-account' ? null : readFloor(plan.quoteSlot as Slot, step.delay, begun, waited, settled);
      let readSlot: bigint;
      let out = 0n;
      let venueFee = 0n as Lamports;
      if (kind === 'close-account') {
        if (settled.slot === null) {
          push(n, null, 'read-failed', x.fees, 0n, null, p);
          continue;
        }
        readSlot = settled.slot;
      } else if (floor === null || floor > w.endSlot) {
        push(n, null, 'read-failed', x.fees, 0n, null, p); // no state would do: none is asked for
        if (floor === null && begun.slot !== null) {
          continue;
        }
        status = floor === null ? 'failed' : 'expired'; // the start stays unknown however long it waits
        break;
      } else {
        let raw: unknown;
        try {
          raw = await pools.read({ venue: plan.venue, pool: plan.pool, mint: plan.mint }, floor, kind === 'buy' ? 'P1' : 'P0');
        } catch {
          raw = null;
        }
        const read = raw === null ? 'bad-read' : checkedRead(raw, { venue: plan.venue, pool: plan.pool, mint: plan.mint });
        if (typeof read === 'string') {
          push(n, null, 'read-failed', x.fees, 0n, null, p);
          continue;
        }
        readSlot = read.contextSlot;
        if (readSlot < floor) {
          push(n, readSlot, 'read-early', x.fees, 0n, null, p);
          continue;
        }
        if (readSlot <= w.endSlot) {
          const q = fillQuote(plan, read, x.overlay, x.model);
          if (q === 'curve-complete' || q === 'bad-reserves') {
            push(n, readSlot, q === 'curve-complete' ? 'curve-complete' : 'read-failed', x.fees, 0n, null, p);
            continue;
          }
          // the limit at the real costs on this read (s.36); for the 1x run that is its own price
          const limit = x.model.costMultiplier === 1 ? q : fillQuote(plan, read, x.overlay, x.realModel);
          if (typeof limit !== 'object' || limit.out < plan.minOut) {
            push(n, readSlot, 'below-min-out', x.fees, q.out, null, p);
            continue;
          }
          out = q.out;
          venueFee = q.venueFee;
        }
      }
      if (readSlot > w.endSlot) {
        // sent after its window: it cannot land
        push(n, readSlot, 'read-failed', x.fees, 0n, null, p);
        status = 'expired';
        break;
      }
      const roll = rollBps(seed, n);
      if (roll < p) {
        push(n, readSlot, 'rolled-fail', x.fees, out, roll, p);
        continue;
      }
      push(n, readSlot, 'landed', x.fees, out, roll, p);
      landed = Object.freeze({ out, venueFee, slot: readSlot });
      break;
    }
    const networkFee = list.reduce((a, t) => a + t.baseFee + t.priorityFee, 0n) as Lamports;
    const closes = kind === 'close-account' || (kind === 'sell' && plan.closeAccountAfter);
    return Object.freeze({
      orderId: plan.orderId,
      positionId: plan.positionId,
      kind,
      status: landed !== null ? 'landed' : status,
      attempts: Object.freeze(list),
      inAmount: landed !== null ? plan.inAmount : 0n,
      outAmount: landed !== null ? landed.out : 0n,
      venueFee: landed !== null ? landed.venueFee : (0n as Lamports),
      networkFee,
      tip: landed !== null ? x.tip : (0n as Lamports),
      rentPaid: landed !== null && kind === 'buy' ? plan.rentLamports : (0n as Lamports),
      rentRefunded: landed !== null && closes ? x.rentLocked : (0n as Lamports),
      fillSlot: landed !== null ? slot(landed.slot) : null,
      latencyMs: latency,
      seed,
      costMultiplier: x.model.costMultiplier,
      at: clock.now(),
    });
  };

  return Object.freeze({
    async run(r: PaperRun): Promise<PaperRunResult> {
      try {
        return Object.freeze({ fill: await runOnce(r), fault: null });
      } catch (e) {
        return Object.freeze({ fill: null, fault: faultOf(e) });
      }
    },
  });
}
