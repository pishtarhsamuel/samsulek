// A position as the bot really leaves it after its buy (PHASE3_DESIGN s.24.20): opened, its buy approved, redeemed, submitted
// and landed, every row written by the storage layer's own writers (intent, decision, opening, approval, order, attempt, cost
// line, fill). A position written by plain SQL has no landed order, so T1 and the exit step have no pool to compare with and
// refuse to sell it. The money is small on purpose (a 10,000-lamport buy and one base fee: BUY_SPENT), so a world that
// measures sizes or losses barely moves. The plan was never risk's: its token is made here. exitOrder writes an exit of any
// end in any pool the same way: what T1 itself would no longer approve, so only for the tests of what reads the orders.
import { createHash } from 'node:crypto';
import { ledgerOf } from '../../../src/app/snapshot.ts';
import type { StrategyId } from '../../../src/core/ids.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import { applyBuy, applyClose, applySell, type Ledger, type Position } from '../../../src/portfolio/ledger.ts';
import type { ApprovalToken, RedeemSnapshot } from '../../../src/risk/approval.ts';
import { canonicalPlan, planHash, type OrderPlan, type Venue } from '../../../src/risk/plan.ts';
import { insertOpening, readBook, readPosition } from '../../../src/storage/repo-book.ts';
import { insertApproval, insertDecision, insertEntryIntent, insertExitIntent, type IntentInputs } from '../../../src/storage/repo-orders.ts';
import { redeemApproval } from '../../../src/storage/repo-redeem.ts';
import { markSubmitted, settleOrder } from '../../../src/storage/repo-settle.ts';
import type { Db, Tx } from '../../../src/storage/sqlite.ts';
import { BUY } from './money-fixtures.ts';

export const BUY_IN: Lamports = lamports(10_000n);
const BASE_FEE: Lamports = lamports(5_000n);
/** What one landed buy takes from the paper SOL: its input and one base fee. */
export const BUY_SPENT: Lamports = lamports(15_000n);
const NONE: Lamports = lamports(0n);
const SOLD_FOR: Lamports = lamports(1_000n);

export interface LandedBuy {
  readonly id: string;
  readonly mint: string;
  /** The pool it was bought in: the one it may be sold in. */
  readonly pool: string;
  readonly venue?: Venue;
  readonly units?: bigint;
  readonly openedAt: number;
  /** When it landed: 1 s after the opening unless given. */
  readonly landedAt?: number;
  readonly strategy?: StrategyId;
}

export interface ExitOrder {
  readonly positionId: string;
  readonly kind?: 'sell' | 'close-account';
  readonly pool: string;
  readonly venue: Venue;
  readonly status: 'approved' | 'submitted' | 'landed' | 'failed' | 'expired';
  /** The tokens a sell spends (100,000 unless given). */
  readonly units?: bigint;
  /** Asked, approved and settled then: at or after the position's opening. */
  readonly at: number;
  readonly orderId?: string;
  /** What its one attempt paid (one base fee unless given): what a failed exit takes from the day's fee budget. */
  readonly fee?: bigint;
  /** What T1 stored with the exit (nothing unless given): an owner's carries `ownerRequest` (s.24.23, P222). */
  readonly inputs?: IntentInputs;
}

/** An id of the test world's own, in the grammar of core/rng.ts: a prefix and `n` hex characters. */
const own = (prefix: string, what: string, n = 32): string => `${prefix}_${createHash('sha256').update(what).digest('hex').slice(0, n)}`;

/** The plan of an order without a priority fee, a tip or rent, one attempt. */
const planOf = (over: Partial<OrderPlan> & Pick<OrderPlan, 'orderId' | 'intentId' | 'positionId' | 'mint' | 'venue' | 'pool'>): OrderPlan =>
  Object.freeze({ ...BUY, tokenAccount: `AtaOf${over.mint}`, slippageBps: bps(0), cuPrice: microLamportsPerCu(0n), tip: Object.freeze({ path: 'none' as const, lamports: NONE }), rentLamports: NONE, attempts: 1, ...over });

/** The approved intent's token, stored, used and its order written; the order is `approved` after it. */
function redeem(tx: Tx, plan: OrderPlan, maxSpend: Lamports, at: number): void {
  const text = canonicalPlan(plan);
  const token = { id: own('tk', `token of ${plan.orderId}`), intentId: plan.intentId, mode: 'paper', kind: plan.kind, reduceOnly: plan.kind !== 'buy', positionId: plan.positionId, planHash: planHash(plan), maxSpendLamports: maxSpend, minOut: plan.minOut, expiresAtSlot: 1_010n };
  insertApproval(tx, token as unknown as ApprovalToken, text, at);
  if (!redeemApproval(tx, token.id, { ...token, slot: 1_002n } as unknown as RedeemSnapshot, text, at)) {
    throw new Error('an order of a test world was not redeemed');
  }
}

/**
 * The paper ledger with this position alone, its deposits what its SOL then says they are: the maths of a settlement
 * without asking whether the rest of the book adds up (a test may have closed other positions by plain SQL).
 */
function aloneIn(tx: Tx, positionId: string): Ledger {
  const book = ledgerOf(readBook(tx, 'paper'));
  const p = readPosition(tx, positionId);
  return { ...book, positions: new Map([[p.id, p]]), totalDeposits: lamports(book.sol - (p.realized - p.costBasis)), totalWithdrawals: NONE };
}

/** The submitted order's settlement, as T3 books it: the position and the paper SOL of the next ledger. */
function settle(tx: Tx, plan: OrderPlan, status: 'landed' | 'failed' | 'expired', out: bigint, fee: Lamports, at: number, latencyMs: number, book: (l: Ledger) => Ledger): void {
  if (!markSubmitted(tx, plan.orderId, at)) {
    throw new Error('an order of a test world was not submitted');
  }
  const lands = status === 'landed';
  const before = aloneIn(tx, plan.positionId);
  const after = book(before);
  settleOrder(tx, {
    fill: {
      orderId: plan.orderId,
      positionId: plan.positionId,
      kind: plan.kind as 'buy' | 'sell' | 'close-account',
      status,
      inAmount: lands ? plan.inAmount : 0n,
      outAmount: lands ? out : 0n,
      venueFee: NONE,
      networkFee: fee,
      tip: NONE,
      rentPaid: NONE,
      rentRefunded: NONE,
      fillSlot: lands ? 1_003n : null,
      latencyMs,
      seed: own('sd', `seed of ${plan.orderId}`),
      at,
    },
    attempts: [{ n: 1, at, readSlot: 1_003n, outcome: lands ? 'landed' : 'rolled-fail', baseFee: BASE_FEE, priorityFee: lamports(fee - BASE_FEE), quotedOut: lands ? out : 0n, rollBps: lands ? 9_999 : 0, pFailBps: 2_000 }],
    costLines: [{ kind: 'base-fee' as const, lamports: BASE_FEE }, ...(fee > BASE_FEE ? [{ kind: 'priority-fee' as const, lamports: lamports(fee - BASE_FEE) }] : [])],
    position: after.positions.get(plan.positionId) as Position,
    solBefore: before.sol,
    solAfter: after.sol,
    at,
  });
}

const activeVersion = (tx: Tx): number => Number(tx.get('SELECT max(id) AS v FROM config_versions')?.['v']);

/** Opens the position and lands its buy, in the caller's transaction. */
export function landBuyIn(tx: Tx, o: LandedBuy): void {
  const { id, mint, pool, venue = 'pumpswap', units = 400_000n, openedAt, landedAt = openedAt + 1_000, strategy = 'momentum' } = o;
  const intentId = own('en', `buy intent of ${id}`, 40);
  const plan = planOf({ orderId: own('or', `buy order of ${id}`), intentId, positionId: id, mint, venue, pool, inAmount: BUY_IN, expectedOut: units, minOut: units });
  insertEntryIntent(tx, { id: intentId, mode: 'paper', strategy, mint, positionId: id, sizeHint: 'normal', confidenceBps: null, createdAt: openedAt, inputsAsOf: null, reasons: ['flow-up'], inputs: {} });
  insertOpening(tx, { id, mint, strategy, mode: 'paper', openedAt, maxSpend: BUY_SPENT }, lamports(125_000n));
  insertDecision(tx, { outcome: 'entry-approved', intentId, at: openedAt, configVersion: activeVersion(tx), slot: 1_001n, size: BUY_IN, limitedBy: 'per-trade', binding: 'per-trade' });
  redeem(tx, plan, BUY_SPENT, openedAt);
  const fill = { orderId: plan.orderId, positionId: id, landed: true, networkFee: BASE_FEE, at: landedAt, quoteIn: BUY_IN, venueFee: NONE, tokensOut: tokenUnits(units), tip: NONE, rentPaid: NONE };
  settle(tx, plan, 'landed', units, BASE_FEE, landedAt, landedAt - openedAt, (l) => applyBuy(l, fill));
}

export function landBuy(db: Db, o: LandedBuy): void {
  db.transaction((tx) => landBuyIn(tx, o));
}

/** One exit of an open position (a close: of an exiting one), brought to `status` in the pool named, in one transaction. */
export function exitOrder(db: Db, o: ExitOrder): void {
  db.transaction((tx) => {
    const { positionId, kind = 'sell', pool, venue, status, units = 100_000n, at } = o;
    const fee = lamports(o.fee ?? BASE_FEE);
    const { mint, exitSeq } = readPosition(tx, positionId);
    const sells = kind === 'sell';
    const out = sells ? SOLD_FOR : 0n;
    const intentId = own('ex', `exit ${exitSeq} of ${positionId}`, 40);
    const plan = planOf({ kind, orderId: o.orderId ?? own('or', `exit order ${exitSeq} of ${positionId}`), intentId, positionId, mint, venue, pool, inAmount: sells ? units : 0n, expectedOut: out, minOut: out });
    insertExitIntent(tx, { id: intentId, positionId, exitSeq, fractionBps: 10_000, urgency: 'normal', createdAt: at, inputsAsOf: null, reasons: ['take-profit'], inputs: o.inputs ?? {} });
    insertDecision(tx, { outcome: 'exit-approved', intentId, at, configVersion: activeVersion(tx), slot: 1_001n });
    redeem(tx, plan, fee, at);
    if (status === 'approved') {
      return;
    }
    if (status === 'submitted') {
      markSubmitted(tx, plan.orderId, at);
      return;
    }
    const landed = status === 'landed';
    const base = { orderId: plan.orderId, positionId, landed, networkFee: fee, at };
    settle(tx, plan, status, out, fee, at, 1_000, (l) =>
      sells
        ? applySell(l, { ...base, tokensIn: tokenUnits(landed ? units : 0n), quoteOut: landed ? SOLD_FOR : NONE, venueFee: NONE, tip: NONE, closeAccount: false, rentRefunded: NONE })
        : applyClose(l, { ...base, rentRefunded: NONE }),
    );
  });
}
