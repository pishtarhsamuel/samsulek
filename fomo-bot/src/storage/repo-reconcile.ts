// What the paper reconciler and the exit fee budget read (docs/ENGINE_DESIGN.md s.5, s.9, s.17; step 8f). Reads only:
// nothing here writes. The view is read in one read of the caller's (a transaction, so it is one state):
// - the paper account and every paper position (repo-book.ts, the same decoding as the book);
// - every paper order with what the checks and a restart's worst case need: its status and time, what risk
//   approved (in_amount, min_out, max_spend), and from its stored plan text the attempts, CU price and CU limit
//   (null when the text cannot be read: the reconciler reports it, never guesses);
// - every paper fill, its attempts' count and its cost lines summed per kind.
// exitFillsOf gives a position's sell and close fills, oldest first, for the per-day exit fee budget and the 2-day
// stop (RISK_POLICY s.3a). Only app/ may import this file (the architecture test).
import { parseLossless } from '../core/json.ts';
import type { Lamports } from '../core/units.ts';
import { idCell, idParam, intCell, lamportsCell, msCell, tokenUnitsCell } from './codec.ts';
import { readBook, type StoredAccount, type StoredPosition } from './repo-book.ts';
import { cellOneOf } from './repo-util.ts';
import { SCHEMA_V2_COPIES } from './schema-v2.ts';
import type { Reader, Row } from './sqlite.ts';

export type ReconcileKind = 'buy' | 'sell' | 'close-account';
export type ReconcileStatus = 'approved' | 'submitted' | 'landed' | 'failed' | 'expired';
export type ReconcileCostKind = (typeof SCHEMA_V2_COPIES.costKinds)[number];

/** The plan fields a restart's worst case needs; null when the stored text cannot be read. */
export interface PlanCost {
  readonly attempts: number;
  readonly cuPrice: bigint;
  readonly cuLimit: number;
}

export interface ReconcileOrder {
  readonly id: string;
  readonly positionId: string;
  readonly kind: ReconcileKind;
  readonly status: ReconcileStatus;
  readonly inAmount: bigint;
  readonly minOut: bigint;
  readonly maxSpend: Lamports;
  readonly updatedAt: number;
  readonly plan: PlanCost | null;
}

export interface ReconcileFill {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: ReconcileKind;
  readonly status: 'landed' | 'failed' | 'expired';
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  readonly costMultiplier: number;
  readonly at: number;
}

export interface ReconcileView {
  readonly account: StoredAccount;
  readonly positions: readonly StoredPosition[];
  readonly orders: readonly ReconcileOrder[];
  readonly fills: readonly ReconcileFill[];
  /** Per order: its cost lines summed per kind (kinds with no line absent). */
  readonly lineSums: ReadonlyMap<string, Readonly<Partial<Record<ReconcileCostKind, bigint>>>>;
  /** Per order: how many attempts are stored. */
  readonly attemptCounts: ReadonlyMap<string, number>;
}

export interface ExitFill {
  readonly status: 'landed' | 'failed' | 'expired';
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly at: number;
}

const KINDS = Object.freeze(['buy', 'sell', 'close-account'] as const);
const STATUSES = Object.freeze(['approved', 'submitted', 'landed', 'failed', 'expired'] as const);
const MAX_CU_LIMIT = 4_294_967_295;

const ORDERS = "SELECT id, position_id, kind, status, in_amount, min_out, max_spend, updated_at, plan_json FROM orders WHERE mode = 'paper' ORDER BY id";
const FILLS =
  "SELECT f.order_id, f.position_id, f.kind, f.status, f.in_amount, f.out_amount, f.venue_fee, f.network_fee, f.tip, f.rent_paid, f.rent_refunded, f.cost_multiplier, f.at FROM fills AS f JOIN positions AS p ON p.id = f.position_id WHERE p.mode = 'paper' ORDER BY f.order_id";
const LINES = "SELECT c.order_id, c.kind, c.lamports FROM cost_lines AS c JOIN orders AS o ON o.id = c.order_id WHERE o.mode = 'paper' ORDER BY c.order_id, c.seq";
const ATTEMPTS = "SELECT a.order_id, count(*) AS n FROM attempts AS a JOIN orders AS o ON o.id = a.order_id WHERE o.mode = 'paper' GROUP BY a.order_id ORDER BY a.order_id";
// Oldest first; at the same millisecond a landed fill first, so one that did not land counts as the later (the 2-day
// stop errs toward stopping: fills of one millisecond are in no known order, and a rowid can change in a VACUUM).
const EXIT_FILLS =
  "SELECT status, network_fee, tip, at FROM fills WHERE position_id = ? AND kind IN ('sell', 'close-account') ORDER BY at, CASE status WHEN 'landed' THEN 0 ELSE 1 END, order_id";

/** A whole number from a parsed plan: a bigint (parseLossless) or decimal text (canonical plans write bigints so). */
function whole(v: unknown): bigint | null {
  if (typeof v === 'bigint') {
    return v;
  }
  return typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(v) ? BigInt(v) : null;
}

/** The stored plan's cost fields, or null when the (JSON-checked) text lacks them; a text that does not parse throws. */
function planCostOf(row: Row): PlanCost | null {
  const text = row['plan_json'];
  const plan: unknown = typeof text === 'string' ? parseLossless(text) : null;
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    return null;
  }
  const p = plan as Readonly<Record<string, unknown>>;
  const attempts = whole(p['attempts']);
  const cuPrice = whole(p['cuPrice']);
  const cuLimit = whole(p['cuLimit']);
  if (attempts === null || attempts < 1n || attempts > 3n || cuPrice === null || cuLimit === null || cuLimit < 1n || cuLimit > BigInt(MAX_CU_LIMIT)) {
    return null;
  }
  return Object.freeze({ attempts: Number(attempts), cuPrice, cuLimit: Number(cuLimit) });
}

function orderOf(r: Row): ReconcileOrder {
  return Object.freeze({
    id: idCell(r, 'id'),
    positionId: idCell(r, 'position_id'),
    kind: cellOneOf(r, 'kind', KINDS),
    status: cellOneOf(r, 'status', STATUSES),
    inAmount: tokenUnitsCell(r, 'in_amount'),
    minOut: tokenUnitsCell(r, 'min_out'),
    maxSpend: lamportsCell(r, 'max_spend'),
    updatedAt: msCell(r, 'updated_at'),
    plan: planCostOf(r),
  });
}

function fillOf(r: Row): ReconcileFill {
  return Object.freeze({
    orderId: idCell(r, 'order_id'),
    positionId: idCell(r, 'position_id'),
    kind: cellOneOf(r, 'kind', KINDS),
    status: cellOneOf(r, 'status', SCHEMA_V2_COPIES.fillStatuses),
    inAmount: tokenUnitsCell(r, 'in_amount'),
    outAmount: tokenUnitsCell(r, 'out_amount'),
    venueFee: lamportsCell(r, 'venue_fee'),
    networkFee: lamportsCell(r, 'network_fee'),
    tip: lamportsCell(r, 'tip'),
    rentPaid: lamportsCell(r, 'rent_paid'),
    rentRefunded: lamportsCell(r, 'rent_refunded'),
    costMultiplier: intCell(r, 'cost_multiplier', 1, 2),
    at: msCell(r, 'at'),
  });
}

/** Everything the paper reconciler checks, in one read. */
export function readReconcileView(r: Reader): ReconcileView {
  const book = readBook(r, 'paper');
  const lineSums = new Map<string, Partial<Record<ReconcileCostKind, bigint>>>();
  for (const row of r.all(LINES)) {
    const id = idCell(row, 'order_id');
    const kind = cellOneOf(row, 'kind', SCHEMA_V2_COPIES.costKinds);
    const sums = lineSums.get(id) ?? {};
    sums[kind] = (sums[kind] ?? 0n) + lamportsCell(row, 'lamports');
    lineSums.set(id, sums);
  }
  const attemptCounts = new Map<string, number>();
  for (const row of r.all(ATTEMPTS)) {
    attemptCounts.set(idCell(row, 'order_id'), intCell(row, 'n', 0, 1_000_000));
  }
  return Object.freeze({
    account: book.account,
    positions: book.positions,
    orders: Object.freeze(r.all(ORDERS).map(orderOf)),
    fills: Object.freeze(r.all(FILLS).map(fillOf)),
    lineSums,
    attemptCounts,
  });
}

/** A position's sell and close fills, oldest first (the exit fee budget per Athens day and the 2-day stop). */
export function exitFillsOf(r: Reader, positionId: string): readonly ExitFill[] {
  return Object.freeze(
    r.all(EXIT_FILLS, idParam(positionId)).map((row) =>
      Object.freeze({
        status: cellOneOf(row, 'status', SCHEMA_V2_COPIES.fillStatuses),
        networkFee: lamportsCell(row, 'network_fee'),
        tip: lamportsCell(row, 'tip'),
        at: msCell(row, 'at'),
      }),
    ),
  );
}
