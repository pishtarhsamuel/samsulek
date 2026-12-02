// The readers that explain a trade (ENGINE_DESIGN s.1.1, s.7 /why and /trades; deferred from 8a to 8h, s.14 item 6).
// Reads only: anyone may import this file. One order with everything that explains it (its intent's codes and
// numbers, the risk decision, the fill, the attempts, the cost lines, its position as stored now); a position's
// orders in the order they were made; the last n orders, newest first, one line each. Every cell goes through its
// codec reader (a bad one is a bad cell, never a guess); everything returned is frozen; an unknown id is null. The
// fill's seed is never read (s.22.2: never in a Telegram text); a mint is handed out whole, and only the formatter
// shortens it for a text (s.7).
import { STRATEGY_IDS, isOwnId, type StrategyId } from '../core/ids.ts';
import type { Lamports, SignedLamports, TokenUnits } from '../core/units.ts';
import {
  boolCell,
  codeCell,
  idCell,
  intCell,
  jsonCell,
  lamportsCell,
  lamportsCellOrNull,
  msCell,
  msCellOrNull,
  signedCell,
  slotCell,
  tokenUnitsCell,
} from './codec.ts';
import { cellOneOf } from './repo-util.ts';
import { SCHEMA_V1_COPIES } from './schema-v1.ts';
import { SCHEMA_V2_COPIES } from './schema-v2.ts';
import { StorageError, type Reader, type Row } from './sqlite.ts';

const ORDER_STATUSES = Object.freeze(['approved', 'submitted', 'landed', 'failed', 'expired'] as const);
const POSITION_STATUSES = Object.freeze(['opening', 'open', 'exiting', 'stuck', 'closed'] as const);
const MODES = SCHEMA_V1_COPIES.modes;
const KINDS = SCHEMA_V1_COPIES.orderKinds;
/**
 * The cost lines that are fees, which sum to the fill's venue fee, network fee and tip: venue rent is booked inside the
 * network fee and never refunded (repo-settle.ts; review AJ, risk 2). The token account's rent is a deposit, refunded on
 * close: shown apart.
 */
const FEE_KINDS: ReadonlySet<string> = new Set(['venue-fee', 'base-fee', 'priority-fee', 'tip', 'venue-rent']);
/** /trades shows at most this many (s.7). */
export const MAX_TRADES = 10;

export interface ExplainedOrder {
  readonly id: string;
  readonly positionId: string;
  readonly intentId: string;
  readonly kind: (typeof KINDS)[number];
  readonly mode: (typeof MODES)[number];
  readonly status: (typeof ORDER_STATUSES)[number];
  readonly inAmount: bigint;
  readonly minOut: bigint;
  readonly maxSpend: Lamports;
  readonly quoteSlot: bigint;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type InputValue = number | string | boolean | null;

export interface ExplainedIntent {
  readonly kind: 'entry' | 'exit';
  readonly strategy: StrategyId | null;
  readonly sizeHint: 'min' | 'normal' | null;
  readonly confidenceBps: number | null;
  readonly exitSeq: number | null;
  readonly fractionBps: number | null;
  readonly urgency: (typeof SCHEMA_V1_COPIES.urgencies)[number] | null;
  /** Codes. */
  readonly reasons: readonly string[];
  /** Numbers and short labels (D13: never another person's address). */
  readonly inputs: Readonly<Record<string, InputValue>>;
}

export interface ExplainedDecision {
  readonly approved: boolean;
  readonly stage: string | null;
  readonly reasons: readonly string[];
  readonly size: Lamports | null;
  readonly limitedBy: string | null;
  readonly binding: string | null;
  readonly slot: bigint;
}

export interface ExplainedFill {
  readonly status: (typeof SCHEMA_V2_COPIES.fillStatuses)[number];
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  readonly fillSlot: bigint | null;
  readonly latencyMs: number;
  readonly at: number;
}

export interface ExplainedAttempt {
  readonly n: number;
  readonly outcome: (typeof SCHEMA_V2_COPIES.attemptOutcomes)[number];
  readonly baseFee: Lamports;
  readonly priorityFee: Lamports;
}

export interface ExplainedCost {
  readonly kind: (typeof SCHEMA_V2_COPIES.costKinds)[number];
  readonly lamports: Lamports;
}

export interface ExplainedPosition {
  readonly id: string;
  readonly mint: string;
  readonly strategy: StrategyId;
  readonly mode: (typeof MODES)[number];
  readonly status: (typeof POSITION_STATUSES)[number];
  readonly openedAt: number;
  readonly closedAt: number | null;
  readonly tokenUnits: TokenUnits;
  readonly costBasis: Lamports;
  readonly realized: SignedLamports;
  readonly bought: Lamports;
  readonly sold: Lamports;
  readonly venueFees: Lamports;
  readonly networkFees: Lamports;
  readonly failedFees: Lamports;
  readonly tips: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
}

export interface Explanation {
  readonly order: ExplainedOrder;
  readonly intent: ExplainedIntent;
  readonly decision: ExplainedDecision;
  /** null while the order has not settled. */
  readonly fill: ExplainedFill | null;
  readonly attempts: readonly ExplainedAttempt[];
  readonly costs: readonly ExplainedCost[];
  readonly position: ExplainedPosition;
}

export interface TradeLine {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: (typeof KINDS)[number];
  readonly mode: (typeof MODES)[number];
  readonly status: (typeof ORDER_STATUSES)[number];
  readonly inAmount: bigint;
  /** What the order received; null unless it landed. */
  readonly outAmount: bigint | null;
  /** Venue, network and tip fees of its cost lines (rent apart). */
  readonly fees: Lamports;
  readonly updatedAt: number;
}

const bad = (want: string): StorageError => new StorageError('bad-param', `expected ${want}`);
const badCell = (col: string, want: string): StorageError => new StorageError('bad-cell', `column ${col} does not hold ${want}`);

const ORDER = 'SELECT id, position_id, intent_id, kind, mode, status, in_amount, min_out, max_spend, quote_slot, created_at, updated_at FROM orders WHERE id = ?';
const INTENT = 'SELECT kind, strategy, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, reasons_json, inputs_json FROM intents WHERE id = ?';
const DECISION = 'SELECT approved, stage, reasons_json, size, limited_by, binding, slot FROM risk_decisions WHERE intent_id = ?';
const FILL = 'SELECT status, in_amount, out_amount, venue_fee, network_fee, tip, rent_paid, rent_refunded, fill_slot, latency_ms, at FROM fills WHERE order_id = ?';
const ATTEMPTS = 'SELECT n, outcome, base_fee, priority_fee FROM attempts WHERE order_id = ? ORDER BY n';
const COSTS = 'SELECT kind, lamports FROM cost_lines WHERE order_id = ? ORDER BY seq';
const POSITION =
  'SELECT id, mint, strategy, mode, status, opened_at, closed_at, token_units, cost_basis, realized, bought, sold, venue_fees, network_fees, failed_fees, tips, rent_paid, rent_refunded FROM positions WHERE id = ?';
const POSITION_ORDERS = 'SELECT id FROM orders WHERE position_id = ? ORDER BY rowid';
const POSITION_EXISTS = 'SELECT count(*) AS n FROM positions WHERE id = ?';
const TRADES =
  "SELECT o.id, o.position_id, o.kind, o.mode, o.status, o.in_amount, o.updated_at, f.out_amount, f.status AS fill_status FROM orders AS o LEFT JOIN fills AS f ON f.order_id = o.id ORDER BY o.rowid DESC LIMIT ?";

const nullable = <T>(r: Row, col: string, read: (r: Row, col: string) => T): T | null => (Object.hasOwn(r, col) && r[col] === null ? null : read(r, col));

/** A JSON list of codes. */
function codesCell(r: Row, col: string): readonly string[] {
  const v = jsonCell(r, col);
  if (!Array.isArray(v) || !v.every((c) => typeof c === 'string' && /^[a-z0-9][a-z0-9:._-]{0,63}$/.test(c))) {
    throw badCell(col, 'a list of codes');
  }
  return v as readonly string[];
}

/** A JSON object of numbers, short texts, flags and nulls. */
function inputsCell(r: Row, col: string): Readonly<Record<string, InputValue>> {
  const v = jsonCell(r, col);
  if (typeof v !== 'object' || v === null || Array.isArray(v) || !Object.values(v).every((x) => x === null || ['number', 'string', 'boolean'].includes(typeof x))) {
    throw badCell(col, 'an object of plain values');
  }
  return v as Readonly<Record<string, InputValue>>;
}

const strategyCell = (r: Row, col: string): StrategyId => cellOneOf(r, col, STRATEGY_IDS);

function orderOf(row: Row): ExplainedOrder {
  return Object.freeze({
    id: idCell(row, 'id'),
    positionId: idCell(row, 'position_id'),
    intentId: idCell(row, 'intent_id'),
    kind: cellOneOf(row, 'kind', KINDS),
    mode: cellOneOf(row, 'mode', MODES),
    status: cellOneOf(row, 'status', ORDER_STATUSES),
    inAmount: lamportsCell(row, 'in_amount') as bigint,
    minOut: lamportsCell(row, 'min_out') as bigint,
    maxSpend: lamportsCell(row, 'max_spend'),
    quoteSlot: slotCell(row, 'quote_slot'),
    createdAt: msCell(row, 'created_at'),
    updatedAt: msCell(row, 'updated_at'),
  });
}

function intentOf(row: Row): ExplainedIntent {
  return Object.freeze({
    kind: cellOneOf(row, 'kind', ['entry', 'exit'] as const),
    strategy: nullable(row, 'strategy', strategyCell),
    sizeHint: nullable(row, 'size_hint', (r, c) => cellOneOf(r, c, ['min', 'normal'] as const)),
    confidenceBps: nullable(row, 'confidence_bps', (r, c) => intCell(r, c, 0, 10_000)),
    exitSeq: nullable(row, 'exit_seq', (r, c) => intCell(r, c, 0, 1_000_000)),
    fractionBps: nullable(row, 'fraction_bps', (r, c) => intCell(r, c, 1, 10_000)),
    urgency: nullable(row, 'urgency', (r, c) => cellOneOf(r, c, SCHEMA_V1_COPIES.urgencies)),
    reasons: codesCell(row, 'reasons_json'),
    inputs: inputsCell(row, 'inputs_json'),
  });
}

function decisionOf(row: Row): ExplainedDecision {
  return Object.freeze({
    approved: boolCell(row, 'approved'),
    stage: nullable(row, 'stage', codeCell),
    reasons: codesCell(row, 'reasons_json'),
    size: lamportsCellOrNull(row, 'size'),
    limitedBy: nullable(row, 'limited_by', codeCell),
    binding: nullable(row, 'binding', codeCell),
    slot: slotCell(row, 'slot'),
  });
}

function fillOf(row: Row): ExplainedFill {
  return Object.freeze({
    status: cellOneOf(row, 'status', SCHEMA_V2_COPIES.fillStatuses),
    inAmount: lamportsCell(row, 'in_amount') as bigint,
    outAmount: lamportsCell(row, 'out_amount') as bigint,
    venueFee: lamportsCell(row, 'venue_fee'),
    networkFee: lamportsCell(row, 'network_fee'),
    tip: lamportsCell(row, 'tip'),
    rentPaid: lamportsCell(row, 'rent_paid'),
    rentRefunded: lamportsCell(row, 'rent_refunded'),
    fillSlot: nullable(row, 'fill_slot', slotCell),
    latencyMs: intCell(row, 'latency_ms', 0, SCHEMA_V2_COPIES.maxLatencyMs),
    at: msCell(row, 'at'),
  });
}

function positionOf(row: Row): ExplainedPosition {
  return Object.freeze({
    id: idCell(row, 'id'),
    mint: idCell(row, 'mint'),
    strategy: strategyCell(row, 'strategy'),
    mode: cellOneOf(row, 'mode', MODES),
    status: cellOneOf(row, 'status', POSITION_STATUSES),
    openedAt: msCell(row, 'opened_at'),
    closedAt: msCellOrNull(row, 'closed_at'),
    tokenUnits: tokenUnitsCell(row, 'token_units'),
    costBasis: lamportsCell(row, 'cost_basis'),
    realized: signedCell(row, 'realized'),
    bought: lamportsCell(row, 'bought'),
    sold: lamportsCell(row, 'sold'),
    venueFees: lamportsCell(row, 'venue_fees'),
    networkFees: lamportsCell(row, 'network_fees'),
    failedFees: lamportsCell(row, 'failed_fees'),
    tips: lamportsCell(row, 'tips'),
    rentPaid: lamportsCell(row, 'rent_paid'),
    rentRefunded: lamportsCell(row, 'rent_refunded'),
  });
}

function costsOf(r: Reader, orderId: string): readonly ExplainedCost[] {
  return Object.freeze(r.all(COSTS, orderId).map((row) => Object.freeze({ kind: cellOneOf(row, 'kind', SCHEMA_V2_COPIES.costKinds), lamports: lamportsCell(row, 'lamports') })));
}

function present(row: Row | undefined, what: string): Row {
  if (row === undefined) {
    throw new StorageError('row-missing', `${what} is missing`);
  }
  return row;
}

/** One order (its own id only) with everything that explains it; null when there is no such order. */
export function readOrderExplanation(r: Reader, orderId: string): Explanation | null {
  if (!isOwnId('order', orderId)) {
    throw bad("an order's own id");
  }
  const row = r.get(ORDER, orderId);
  if (row === undefined) {
    return null;
  }
  const order = orderOf(row);
  const fillRow = r.get(FILL, orderId);
  return Object.freeze({
    order,
    intent: intentOf(present(r.get(INTENT, order.intentId), "the order's intent")),
    decision: decisionOf(present(r.get(DECISION, order.intentId), "the order's decision")),
    fill: fillRow === undefined ? null : fillOf(fillRow),
    attempts: Object.freeze(
      r.all(ATTEMPTS, orderId).map((a) =>
        Object.freeze({
          n: intCell(a, 'n', 1, SCHEMA_V2_COPIES.maxAttempts),
          outcome: cellOneOf(a, 'outcome', SCHEMA_V2_COPIES.attemptOutcomes),
          baseFee: lamportsCell(a, 'base_fee'),
          priorityFee: lamportsCell(a, 'priority_fee'),
        }),
      ),
    ),
    costs: costsOf(r, orderId),
    position: positionOf(present(r.get(POSITION, order.positionId), "the order's position")),
  });
}

/** A position's (its own id only) orders in the order they were made; null when there is no such position. */
export function readPositionOrders(r: Reader, positionId: string): readonly string[] | null {
  if (!isOwnId('position', positionId)) {
    throw bad("a position's own id");
  }
  if (intCell(present(r.get(POSITION_EXISTS, positionId), 'the position count'), 'n', 0, 1) === 0) {
    return null;
  }
  return Object.freeze(r.all(POSITION_ORDERS, positionId).map((row) => idCell(row, 'id')));
}

/** The last n orders (1 to 10), newest first, one line each. */
export function readTrades(r: Reader, n: number): readonly TradeLine[] {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > MAX_TRADES) {
    throw bad(`a count from 1 to ${MAX_TRADES}`);
  }
  return Object.freeze(
    r.all(TRADES, BigInt(n)).map((row) => {
      const orderId = idCell(row, 'id');
      const landed = Object.hasOwn(row, 'fill_status') && row['fill_status'] === 'landed';
      const fees = costsOf(r, orderId)
        .filter((c) => FEE_KINDS.has(c.kind))
        .reduce((sum, c) => sum + c.lamports, 0n);
      return Object.freeze({
        orderId,
        positionId: idCell(row, 'position_id'),
        kind: cellOneOf(row, 'kind', KINDS),
        mode: cellOneOf(row, 'mode', MODES),
        status: cellOneOf(row, 'status', ORDER_STATUSES),
        inAmount: lamportsCell(row, 'in_amount') as bigint,
        outAmount: landed ? (lamportsCell(row, 'out_amount') as bigint) : null,
        fees: fees as Lamports,
        updatedAt: msCell(row, 'updated_at'),
      });
    }),
  );
}
