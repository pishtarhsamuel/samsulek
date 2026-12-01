// The paper reconciler's checks (docs/ENGINE_DESIGN.md s.5, s.17; step 8f), pure: paper has no chain balance, so
// the books are checked against themselves. A view read in one go (storage/repo-reconcile.ts gives it) is checked:
// 1. conservation (portfolio/ledger.ts checkConservation: the SOL, each basis and realized against its lines);
// 2. every landed, failed or expired order has exactly one fill, of its own status, and every fill such an order;
// R1. every fill is within what risk approved (review AG, risk 1): its order's kind and position, no more attempts
//    than the plan's, a landed fill's input exactly the order's and its output at least the minimum, a buy's input,
//    fees, tip and rent within its max spend, an exit's fees and tip within its own;
// 3. each order's cost lines equal its fill per kind (the venue's rent is a network cost line), and each position's
//    stored columns are the sum of its fills, as portfolio/ledger.ts books them;
// 5. no opening position whose buy has a fill;
// and no order whose plan cannot be read, no fill at the shadow's costs. Check 4 is not a mismatch: an approved or
// submitted order updated more than 120 s ago that no run holds is stale, and the caller fails it as at a restart
// (C67). An approved one is an order whose submitted mark failed: left alone it would block its position's exits
// (exit-in-flight) or keep a buy's slot (review AI, risk 1); the paper step redeems and marks it in one synchronous
// stretch, so no live step is ever in that state.
import { checkConservation, type Ledger, type Position } from './ledger.ts';

export const RECONCILE_RULES = Object.freeze({ staleOrderMs: 120_000 });

export type ViewPosition = Position;

export interface ViewOrder {
  readonly id: string;
  readonly positionId: string;
  readonly kind: 'buy' | 'sell' | 'close-account';
  readonly status: 'approved' | 'submitted' | 'landed' | 'failed' | 'expired';
  readonly inAmount: bigint;
  readonly minOut: bigint;
  readonly maxSpend: bigint;
  readonly updatedAt: number;
  /** null: the stored plan text cannot be read. */
  readonly plan: { readonly attempts: number; readonly cuPrice: bigint; readonly cuLimit: number } | null;
}

export interface ViewFill {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: 'buy' | 'sell' | 'close-account';
  readonly status: 'landed' | 'failed' | 'expired';
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: bigint;
  readonly networkFee: bigint;
  readonly tip: bigint;
  readonly rentPaid: bigint;
  readonly rentRefunded: bigint;
  readonly costMultiplier: number;
  readonly at: number;
}

export type ViewCostKind = 'venue-fee' | 'base-fee' | 'priority-fee' | 'tip' | 'rent-paid' | 'rent-refunded' | 'venue-rent';

export interface BookView {
  readonly account: { readonly sol: bigint; readonly totalDeposits: bigint; readonly totalWithdrawals: bigint };
  readonly positions: readonly ViewPosition[];
  readonly orders: readonly ViewOrder[];
  readonly fills: readonly ViewFill[];
  readonly lineSums: ReadonlyMap<string, Readonly<Partial<Record<ViewCostKind, bigint>>>>;
  readonly attemptCounts: ReadonlyMap<string, number>;
}

export type PaperProblemCode =
  | 'conservation'
  | 'order-fill'
  | 'fill-not-approved'
  | 'cost-lines'
  | 'position-fills'
  | 'opening-with-fill'
  | 'plan-unreadable'
  | 'shadow-fill';

export interface PaperProblem {
  readonly code: PaperProblemCode;
  readonly orderId?: string;
  readonly positionId?: string;
}

export interface ReconcileResult {
  readonly problems: readonly PaperProblem[];
  /** Submitted orders to fail as at a restart. */
  readonly stale: readonly string[];
}

const SETTLED: ReadonlySet<string> = new Set(['landed', 'failed', 'expired']);

/** The cost lines of one order against its fill. */
function linesAgree(f: ViewFill, sums: Readonly<Partial<Record<ViewCostKind, bigint>>>): boolean {
  const s = (k: ViewCostKind): bigint => sums[k] ?? 0n;
  return (
    s('venue-fee') === f.venueFee &&
    s('base-fee') + s('priority-fee') + s('venue-rent') === f.networkFee &&
    s('tip') === f.tip &&
    s('rent-paid') === f.rentPaid &&
    s('rent-refunded') === f.rentRefunded
  );
}

/** A fill within what risk approved for its order (review AG, risk 1). */
function approved(f: ViewFill, o: ViewOrder, attempts: number): boolean {
  if (o.kind !== f.kind || o.positionId !== f.positionId || o.plan === null || attempts > o.plan.attempts) {
    return false;
  }
  if (f.status === 'landed' && (f.inAmount !== o.inAmount || f.outAmount < o.minOut)) {
    return false;
  }
  return f.kind === 'buy' ? f.inAmount + f.networkFee + f.tip + f.rentPaid <= o.maxSpend : f.networkFee + f.tip <= o.maxSpend;
}

/** A position's columns as its fills make them (portfolio/ledger.ts applyBuy, applySell, applyClose). */
function fromFills(fills: readonly ViewFill[]): Readonly<Record<string, bigint>> {
  const t = { bought: 0n, tokensBought: 0n, sold: 0n, tokensSold: 0n, venueFees: 0n, networkFees: 0n, failedFees: 0n, tips: 0n, rentPaid: 0n, rentRefunded: 0n, exitFees: 0n };
  for (const f of fills) {
    if (f.status !== 'landed') {
      t.failedFees += f.networkFee;
      continue;
    }
    t.venueFees += f.venueFee;
    t.networkFees += f.networkFee;
    t.tips += f.tip;
    t.rentPaid += f.rentPaid;
    t.rentRefunded += f.rentRefunded;
    if (f.kind === 'buy') {
      t.bought += f.inAmount;
      t.tokensBought += f.outAmount;
    } else {
      t.exitFees += f.networkFee + f.tip;
      if (f.kind === 'sell') {
        t.sold += f.outAmount;
        t.tokensSold += f.inAmount;
      }
    }
  }
  return t;
}

/** Every mismatch of the paper book, and the stale submitted orders; `running` holds the orders a paper run holds now. */
export function paperProblems(view: BookView, now: number, running: ReadonlySet<string>): ReconcileResult {
  const problems: PaperProblem[] = [];
  const seen = new Set<string>();
  const add = (p: PaperProblem): void => {
    const key = `${p.code}|${p.orderId ?? ''}|${p.positionId ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      problems.push(Object.freeze(p));
    }
  };
  const { account, positions, orders, fills, lineSums, attemptCounts } = view;

  // 1. conservation
  const ledger: Ledger = {
    mode: 'paper',
    sol: account.sol as Ledger['sol'],
    totalDeposits: account.totalDeposits as Ledger['sol'],
    totalWithdrawals: account.totalWithdrawals as Ledger['sol'],
    positions: new Map(positions.map((p) => [p.id, p])),
    settledOrders: new Set(fills.map((f) => f.orderId)),
    updatedAt: null,
  };
  try {
    checkConservation(ledger);
  } catch {
    add({ code: 'conservation' });
  }

  // 2. one fill per settled order, of its status; a settled order per fill
  const byOrder = new Map<string, ViewFill[]>();
  for (const f of fills) {
    byOrder.set(f.orderId, [...(byOrder.get(f.orderId) ?? []), f]);
  }
  const orderById = new Map(orders.map((o) => [o.id, o]));
  // the order side counts the fills; the fill side checks each one's order exists with the same status (so an
  // unsettled order with a fill, or a settled one whose fill has another status, is caught there)
  for (const o of orders) {
    if (SETTLED.has(o.status) && (byOrder.get(o.id) ?? []).length !== 1) {
      add({ code: 'order-fill', orderId: o.id });
    }
  }
  for (const f of fills) {
    const o = orderById.get(f.orderId);
    if (o === undefined || o.status !== f.status) {
      add({ code: 'order-fill', orderId: f.orderId });
    }
  }

  // R1 and 3a, per fill
  for (const f of fills) {
    const o = orderById.get(f.orderId);
    if (o !== undefined && o.plan !== null && !approved(f, o, attemptCounts.get(f.orderId) ?? 0)) {
      add({ code: 'fill-not-approved', orderId: f.orderId });
    }
    if (!linesAgree(f, lineSums.get(f.orderId) ?? {})) {
      add({ code: 'cost-lines', orderId: f.orderId });
    }
  }

  // 3b and 5, per position
  for (const p of positions) {
    const its = fills.filter((f) => f.positionId === p.id);
    const want = fromFills(its);
    if (Object.entries(want).some(([k, v]) => p[k as keyof Position] !== v)) {
      add({ code: 'position-fills', positionId: p.id });
    }
    if (p.status === 'opening' && its.some((f) => f.kind === 'buy')) {
      add({ code: 'opening-with-fill', positionId: p.id });
    }
  }

  for (const o of orders) {
    if (o.plan === null) {
      add({ code: 'plan-unreadable', orderId: o.id });
    }
  }
  for (const f of fills) {
    if (f.costMultiplier !== 1) {
      add({ code: 'shadow-fill', orderId: f.orderId });
    }
  }

  const stale = orders
    .filter((o) => (o.status === 'approved' || o.status === 'submitted') && now - o.updatedAt > RECONCILE_RULES.staleOrderMs && !running.has(o.id))
    .map((o) => o.id);
  return Object.freeze({ problems: Object.freeze(problems), stale: Object.freeze(stale) });
}
