// The entry step (docs/ENGINE_DESIGN.md s.3, a paper buy up to T1; s.10 row 8d): a strategy's signal and the
// safety filter's verdict in, T1's outcome out. In this order:
// 1. nothing at all while entries are latched, the slot is unknown or the signal is malformed;
// 2. the intent id; a window already decided is a duplicate, found before anything is read;
// 3. the engine's own pool read (P1), never the strategy's; the market facts from it, by this file alone: the
//    quote (the read's slot, buy fee and fee config's slot), the output (execution/paper-model.ts's exactOut, the
//    math the fill uses), the rent from the cache for the account's size (unknown: no entry);
// 4. the size preview: T1's own blocks and sizing (risk/approve.ts previewBuy) on a snapshot read in a
//    transaction that writes nothing;
// 5. the plan (execution/planner.ts) for the preview's size, or, when the preview refused, for the pool's minimum,
//    so T1 records the refusal once and spends the window; with it the cost rule's figure at that size on the same
//    read (deps.cost, PHASE3_DESIGN s.18.7), which T1 judges;
// 6. the day's money check (deps.observe, C53) and, with nothing between them, T1, which re-reads, sizes again and
//    re-checks on its own snapshot, and refuses a plan the world moved past. A check that throws: no buy.
// A failed, wrong or malformed read (execution/paper-model.ts checkedRead, right after the read), an unknown rent,
// a read or fee config too old for T1, no quote, or a preview that failed runs nothing and records nothing: the
// strategy may ask again. The step never throws (review AH, security F1 and risk 3): anything that throws outside
// those checks (the planner, the fee source, the id draws, the quote) is the not-run 'step-error', reported as a
// t1-buy fault. Paper only.
import { HARD_CAPS } from '../config/caps.ts';
import { isStrategyId, type StrategyId } from '../core/ids.ts';
import { slot as slotOf } from '../core/solana.ts';
import type { Lamports } from '../core/units.ts';
import { PAPER_RULES, checkedRead, exactOut, quoteFeeBps, type FeeSource, type PoolRead, type PoolReader, NO_OVERLAY } from '../execution/paper-model.ts';
import { planBuy } from '../execution/planner.ts';
import { previewBuy, type BuyPreview } from '../risk/approve.ts';
import type { PlanCaps } from '../risk/recheck.ts';
import type { ApprovedPool } from '../risk/recheck.ts';
import { intentExists, type IntentInputs } from '../storage/repo-orders.ts';
import { approveBuyTx, entryIntentId, type EngineDeps, type EntryOutcome, type EntryRequest } from './approve-tx.ts';
import { classify } from './faults.ts';
import { readBuySnapshot } from './snapshot.ts';

/** What a strategy asks for (Phase 4 makes it): no size, no plan, no route. */
export interface EntrySignal {
  readonly strategy: StrategyId;
  readonly mint: string;
  /** To the entry blocks only; never stored. */
  readonly creator: string | null;
  readonly sizeHint: 'min' | 'normal';
  readonly windowStartMs: number;
  readonly confidenceBps: number | null;
  readonly inputsAsOf: number | null;
  readonly reasons: readonly string[];
  readonly inputs: IntentInputs;
}

/** What the safety filter approved for this mint (Phase 3 makes it). */
export interface SafetyVerdict {
  readonly pool: ApprovedPool;
  /** The smallest size that meets the cost rule for this pool. */
  readonly poolMinTrade: Lamports;
  readonly newPositionP95ExitCost: Lamports;
  readonly wsolHelper: boolean;
  /** The token account's size for the mint's token program (165 for SPL Token): its rent is read for it. */
  readonly tokenAccountBytes: number;
}

/** getMinimumBalanceForRentExemption, read once per size and cached daily by the chain client (review Z, risk 7). */
export interface AccountRent {
  rentFor(bytes: number): Lamports | null;
}

/**
 * The cost rule's figure at the plan's own size (PHASE3_DESIGN s.18.7, 3e-4): the expected round-trip cost in bps of
 * `inAmount` on `read`, with the token account's rent; null when it cannot be priced. app/data-plane.ts's entryCostOf
 * makes it (safety/cost.ts's costAt with the tunables in force). T1 judges it; this file never does.
 */
export interface EntryCost {
  costBpsAt(read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports): number | null;
}

export interface EntryStepDeps {
  readonly engine: EngineDeps;
  readonly pools: PoolReader;
  readonly fees: FeeSource;
  readonly accountRent: AccountRent;
  readonly cost: EntryCost;
  /** The run loop's money check (app/run-loop.ts observe, C53): a stop it sets is one T1 sees. */
  readonly observe: () => void;
  /** From the engine's Rng. */
  readonly ids: { positionId(): string; orderId(): string };
}

export type EntryNotRun =
  | 'latched'
  | 'slot-unknown'
  | 'bad-request'
  | 'pool-read-failed'
  | 'wrong-read'
  | 'bad-read'
  | 'rent-unknown'
  | 'stale-read'
  | 'no-quote'
  | 'preview-error'
  | 'step-error';

export type EntryStepOutcome =
  | { readonly kind: 'not-run'; readonly code: EntryNotRun }
  | { readonly kind: 'duplicate'; readonly intentId: string }
  /** T1 decided: `previewed` is false when the preview refused and the plan was made at the pool's minimum. */
  | { readonly kind: 'sent'; readonly request: EntryRequest; readonly outcome: EntryOutcome; readonly previewed: boolean };

/** Slots of margin for the preview and T1: a read older than the freshness window less this is not sent. */
const SLOT_MARGIN = 2;

const notRun = (code: EntryNotRun): EntryStepOutcome => Object.freeze({ kind: 'not-run', code });

/** The read and its fee config are fresh enough for T1, with a margin, and not ahead of our slot. */
function fresh(read: PoolRead, current: bigint, caps: PlanCaps): boolean {
  const window = BigInt(Math.max(0, Math.min(caps.planFreshSlots, HARD_CAPS.planFreshSlots) - SLOT_MARGIN));
  const ok = (s: bigint): boolean => s <= current && current - s <= window;
  return ok(read.contextSlot) && ok(read.feeConfigSlot);
}

/** The entry step; never throws (anything thrown is 'step-error' and a t1-buy fault). */
export async function entryStep(deps: EntryStepDeps, signal: EntrySignal, verdict: SafetyVerdict): Promise<EntryStepOutcome> {
  try {
    return await entryOnce(deps, signal, verdict);
  } catch (err) {
    try {
      deps.engine.faults.report('t1-buy', classify(err));
    } catch {
      // the fault sink never throws by its contract; entries stay as they are
    }
    return notRun('step-error');
  }
}

async function entryOnce(deps: EntryStepDeps, signal: EntrySignal, verdict: SafetyVerdict): Promise<EntryStepOutcome> {
  const e = deps.engine;
  if (e.latch.blocked().length > 0) {
    return notRun('latched');
  }
  const current = e.slots.currentSlot();
  if (current === null) {
    return notRun('slot-unknown');
  }
  const { strategy, mint, creator, sizeHint, windowStartMs, confidenceBps, inputsAsOf, reasons, inputs } = signal; // each read once
  const { pool, poolMinTrade, newPositionP95ExitCost, wsolHelper, tokenAccountBytes } = verdict;
  let intentId: string;
  try {
    if (!isStrategyId(strategy)) {
      return notRun('bad-request');
    }
    intentId = entryIntentId(strategy, mint, windowStartMs);
  } catch {
    return notRun('bad-request');
  }

  // 2. a window already decided: nothing else is read
  let decided: boolean;
  try {
    decided = intentExists(e.db, intentId);
  } catch (err) {
    e.faults.report('t1-buy', classify(err));
    return notRun('preview-error');
  }
  if (decided) {
    return Object.freeze({ kind: 'duplicate', intentId });
  }

  // 3. the engine's own read and the market facts from it
  let raw: unknown;
  const back = BigInt(HARD_CAPS.planFreshSlots - SLOT_MARGIN); // older is never fresh enough for T1
  try {
    raw = await deps.pools.read({ venue: pool.venue, pool: pool.id, mint }, slotOf(current > back ? current - back : 0n), 'P1');
  } catch {
    raw = null;
  }
  if (raw === null) {
    return notRun('pool-read-failed');
  }
  // the plan's facts T1 checks it against come from the read: of the verdict's pool, mint and venue, well formed
  const read: PoolRead | 'wrong-read' | 'bad-read' = checkedRead(raw, { venue: pool.venue, pool: pool.id, mint });
  if (typeof read === 'string') {
    return notRun(read);
  }
  const rent = deps.accountRent.rentFor(tokenAccountBytes);
  const wsolRent = e.rent.wsolHelperRent();
  if (rent === null || wsolRent === null) {
    return notRun('rent-unknown');
  }
  const feeBps = quoteFeeBps(read); // the highest total among the read's near sets (PHASE3_DESIGN s.16.1)
  const quote = Object.freeze({ slot: read.contextSlot as bigint, feeBps, feeConfigSlot: read.feeConfigSlot as bigint });
  const positionId = deps.ids.positionId();
  const market = {
    pool,
    quote,
    poolRealSolReserve: read.quoteReserve,
    poolMinTrade,
    simulatedCu: null,
    attemptsAllowed: PAPER_RULES.maxAttempts,
    rentRequired: rent,
    newPositionP95ExitCost,
    wsolHelper,
    liveRampHalf: false,
  };

  // 4. the size preview, on a snapshot read in one transaction that writes nothing
  let preview: BuyPreview;
  let caps: PlanCaps;
  try {
    const at = e.clock.now();
    const marks = e.marks.marks();
    const breakers = e.breakers.breakers();
    const killSeen = e.latch.killSeen();
    const r = e.db.transaction((tx) => {
      const snap = readBuySnapshot(tx, { now: at, slot: current, mode: 'paper', marks, breakers, wsolHelperRent: wsolRent, killSeen });
      const p = previewBuy({
        intent: { strategy, mode: 'paper', mint, creator, sizeHint, positionId, intentId },
        world: snap.world,
        market: { ...market, quotedOut: 0n, costBps: null, wallet: e.identity.wallet, ownTokenAccount: e.identity.tokenAccountOf(mint), wsolMint: e.identity.wsolMint },
        caps: snap.caps,
      });
      return { preview: p, caps: snap.caps.plan };
    });
    preview = r.preview;
    caps = r.caps;
  } catch (err) {
    e.faults.report('t1-buy', classify(err));
    return notRun('preview-error');
  }
  const after = e.slots.currentSlot(); // the read is judged by the slot now: one that took a second is newer than `current` (C159)
  if (after === null) {
    return notRun('slot-unknown');
  }
  if (!fresh(read, after, caps)) {
    return notRun('stale-read');
  }

  // 5. the plan, for the preview's size (a refused preview: the pool's minimum, for T1 to record)
  const inAmount = preview.ok ? preview.size : poolMinTrade;
  const quotedOut = exactOut('buy', inAmount, read, NO_OVERLAY);
  if (typeof quotedOut !== 'bigint') {
    return notRun('no-quote');
  }
  // the cost rule's figure at the plan's input on this same read (limit 14 at risk's own size, s.18.7): passed to T1
  // as it comes, which refuses null or anything above the rule; a throw is the step-error below
  const costBps = deps.cost.costBpsAt(read, inAmount, rent);
  const plan = planBuy({
    orderId: deps.ids.orderId(),
    intentId,
    positionId,
    mint,
    pool,
    wallet: e.identity.wallet,
    tokenAccount: e.identity.tokenAccountOf(mint),
    inAmount,
    quote,
    quotedOut,
    slippageBps: caps.buySlippageMaxBps,
    caps,
    p75: deps.fees.p75(pool.id),
    rent,
    attempts: PAPER_RULES.maxAttempts,
  });

  // 6. T1 decides on its own snapshot
  const request: EntryRequest = Object.freeze({
    strategy,
    mode: 'paper',
    mint,
    creator,
    sizeHint,
    windowStartMs,
    positionId,
    confidenceBps,
    inputsAsOf,
    reasons,
    inputs,
    plan,
    market: Object.freeze({ ...market, quotedOut, costBps }),
  });
  deps.observe();
  const outcome = approveBuyTx(e, request);
  return Object.freeze({ kind: 'sent', request, outcome, previewed: preview.ok });
}
