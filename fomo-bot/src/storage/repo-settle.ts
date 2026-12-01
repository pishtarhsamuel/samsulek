// T3's reviewed writers (docs/ENGINE_DESIGN.md s.2, s.3 step 5; STORAGE_DESIGN s.15.15): restricted to
// app/settle-tx.ts, which runs them inside one BEGIN IMMEDIATE transaction with the ledger's own checks.
// - markSubmitted: an approved paper order goes to submitted, once (the executor's run starts).
// - settleOrder: a submitted paper order settles once (one fill per order, s.12.1): the order moves to its
//   final status, then its fill, attempts and cost lines are added, the position moves by one of the
//   pinned pairs of statuses its order kind makes (WHERE id = ? AND status = '<from>', a literal pair the
//   architecture test reads), and the paper SOL is set from the value read (compare-and-set). A buy that never landed
//   is abandoned in the same settlement (review S, risk 2), and its held-back spend is cleared either way.
//   The landed move and the booking are one transaction (review S, risk 3a).
// - The readers of the settlement record, and (step 8e) of what T3 and the overlay need of an order: its
//   stored plan's close flag and pool, and a position's fills each with its own order's pool.
// Every check runs before the first write, so a refusal writes nothing even when a caller catches it: each
// value is converted to its parameter first, and the rules the schema would refuse at a write are checked in
// code too. The ledger's math is not repeated here: T3 re-reads the book and runs checkConservation after
// these writes.
import { isIdText } from '../core/ids.ts';
import { parseLossless } from '../core/json.ts';
import type { Lamports } from '../core/units.ts';
import type { Position } from '../portfolio/ledger.ts';
import {
  amountParam,
  codeParam,
  idCell,
  idParam,
  intCell,
  intParam,
  lamportsCell,
  msCell,
  msParam,
  signedParam,
  slotCell,
  slotParam,
  tokenUnitsCell,
} from './codec.ts';
import { readAccount, readPosition, type StoredPosition } from './repo-book.ts';
import { cellOneOf, expectChanges, oneOf, required } from './repo-util.ts';
import { SCHEMA_V2_COPIES } from './schema-v2.ts';
import { StorageError, type Reader, type Row, type SqlParam, type Tx } from './sqlite.ts';

export type FillKind = 'buy' | 'sell' | 'close-account';
export type FillStatus = (typeof SCHEMA_V2_COPIES.fillStatuses)[number];
export type AttemptOutcome = (typeof SCHEMA_V2_COPIES.attemptOutcomes)[number];
export type CostKind = (typeof SCHEMA_V2_COPIES.costKinds)[number];

/** An order's settlement record (the `fills` row). */
export interface FillRecord {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: FillKind;
  readonly status: FillStatus;
  /** The swap's input and output (lamports or token units by kind); zero unless landed. */
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  /** Every attempt's base and priority fee, and a venue's rent. */
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  /** Set exactly when landed. */
  readonly fillSlot: bigint | null;
  readonly latencyMs: number;
  readonly seed: string;
  readonly at: number;
}

/** A stored fill: always at the real costs (the 2x shadow has its own table). */
export interface StoredFill extends FillRecord {
  readonly costMultiplier: 1;
}

export interface AttemptRecord {
  readonly n: number;
  readonly at: number;
  readonly readSlot: bigint | null;
  readonly outcome: AttemptOutcome;
  readonly baseFee: Lamports;
  readonly priorityFee: Lamports;
  readonly quotedOut: bigint;
  readonly rollBps: number | null;
  readonly pFailBps: number;
}

export interface CostLine {
  readonly kind: CostKind;
  readonly lamports: Lamports;
}

export interface Settlement {
  readonly fill: FillRecord;
  /** In order from 1; the last one lands exactly when the fill did. */
  readonly attempts: readonly AttemptRecord[];
  /** In order from 1; per kind they add up to the fill's columns. */
  readonly costLines: readonly CostLine[];
  /** The position as the next ledger holds it (a buy that never landed: after its abandon). */
  readonly position: Position;
  /** The paper SOL T3 read, and the next ledger's. */
  readonly solBefore: Lamports;
  readonly solAfter: Lamports;
  /** When it is booked: max(now, openedAt) (C29). */
  readonly at: number;
}

const KINDS = Object.freeze(['buy', 'sell', 'close-account'] as const);
const MAX_ATTEMPTS = SCHEMA_V2_COPIES.maxAttempts;
const MAX_COST_LINES = SCHEMA_V2_COPIES.maxCostLines;
const MAX_LATENCY_MS = SCHEMA_V2_COPIES.maxLatencyMs;

/** A position's move in a settlement, from>to. */
type Move = 'opening>open' | 'opening>closed' | 'open>open' | 'open>exiting' | 'open>closed' | 'exiting>exiting' | 'exiting>closed';

/** The moves each order kind makes, landed or not (ENGINE_DESIGN s.3 step 5; a failed close stays exiting). */
const MOVES: Readonly<Record<FillKind, { readonly landed: readonly Move[]; readonly not: readonly Move[] }>> = Object.freeze({
  buy: Object.freeze({ landed: Object.freeze(['opening>open'] as const), not: Object.freeze(['opening>closed'] as const) }),
  sell: Object.freeze({ landed: Object.freeze(['open>open', 'open>exiting', 'open>closed'] as const), not: Object.freeze(['open>open'] as const) }),
  'close-account': Object.freeze({ landed: Object.freeze(['exiting>closed'] as const), not: Object.freeze(['exiting>exiting'] as const) }),
});

const ORDER = 'SELECT id, position_id, mode, kind, status, in_amount, min_out, max_spend, plan_json FROM orders WHERE id = ?';
const SUBMIT = "UPDATE orders SET status = 'submitted', updated_at = ? WHERE id = ? AND status = 'approved'";
const LAND = "UPDATE orders SET status = 'landed', updated_at = ? WHERE id = ? AND status = 'submitted'";
const FAIL = "UPDATE orders SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'submitted'";
const EXPIRE = "UPDATE orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'submitted'";
const FILL_COLUMNS =
  'order_id, position_id, kind, status, in_amount, out_amount, venue_fee, network_fee, tip, rent_paid, rent_refunded, fill_slot, latency_ms, seed, cost_multiplier, at';
const INSERT_FILL = `INSERT INTO fills (${FILL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`;
const FILL_BY_ORDER = `SELECT ${FILL_COLUMNS} FROM fills WHERE order_id = ?`;
const FILLS_OF = `SELECT ${FILL_COLUMNS} FROM fills WHERE position_id = ? ORDER BY at, order_id`;
const ATTEMPT_COLUMNS = 'order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps';
const INSERT_ATTEMPT = `INSERT INTO attempts (${ATTEMPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const ATTEMPTS_OF = `SELECT ${ATTEMPT_COLUMNS} FROM attempts WHERE order_id = ? ORDER BY n`;
const INSERT_COST_LINE = 'INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES (?, ?, ?, ?)';
const COST_LINES_OF = 'SELECT kind, lamports FROM cost_lines WHERE order_id = ? ORDER BY seq';
const SET_SOL = "UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?";
// a position's 16 amounts, set from the next ledger (read and written in one transaction)
const MONEY_SET =
  'token_units = ?, cost_basis = ?, rent_locked = ?, realized = ?, bought = ?, sold = ?, venue_fees = ?, network_fees = ?, failed_fees = ?, tips = ?, rent_paid = ?, rent_refunded = ?, tokens_bought = ?, tokens_sold = ?, exit_fees = ?, basis_released = ?';
const OPENING_TO_OPEN = `UPDATE positions SET status = 'open', max_spend = NULL, ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'opening'`;
const OPENING_TO_CLOSED = `UPDATE positions SET status = 'closed', closed_at = ?, max_spend = NULL, ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'opening'`;
const OPEN_TO_OPEN = `UPDATE positions SET status = 'open', ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'open'`;
const OPEN_TO_EXITING = `UPDATE positions SET status = 'exiting', ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'open'`;
const OPEN_TO_CLOSED = `UPDATE positions SET status = 'closed', closed_at = ?, ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'open'`;
const EXITING_TO_EXITING = `UPDATE positions SET status = 'exiting', ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'exiting'`;
const EXITING_TO_CLOSED = `UPDATE positions SET status = 'closed', closed_at = ?, ${MONEY_SET}, updated_at = ? WHERE id = ? AND status = 'exiting'`;

const bad = (message: string): StorageError => new StorageError('bad-param', message);

function moneyParams(p: Position): string[] {
  return [
    amountParam(p.tokenUnits),
    amountParam(p.costBasis),
    amountParam(p.rentLocked),
    signedParam(p.realized),
    amountParam(p.bought),
    amountParam(p.sold),
    amountParam(p.venueFees),
    amountParam(p.networkFees),
    amountParam(p.failedFees),
    amountParam(p.tips),
    amountParam(p.rentPaid),
    amountParam(p.rentRefunded),
    amountParam(p.tokensBought),
    amountParam(p.tokensSold),
    amountParam(p.exitFees),
    amountParam(p.basisReleased),
  ];
}

interface OrderRow {
  readonly positionId: string;
  readonly mode: 'paper' | 'live';
  readonly kind: FillKind;
  readonly status: 'approved' | 'submitted' | 'landed' | 'failed' | 'expired';
  /** What risk approved (review AG, risk 1): the swap's input, its minimum output, the buy's spend cap, the plan's attempts. */
  readonly inAmount: bigint;
  readonly minOut: bigint;
  readonly maxSpend: Lamports;
  readonly planAttempts: number;
}

/** The approved plan's attempts, from the order's stored plan text; anything unreadable refuses. */
function planAttemptsOf(row: Row): number {
  const text = row['plan_json'];
  const plan: unknown = typeof text === 'string' ? parseLossless(text) : null;
  const a = typeof plan === 'object' && plan !== null && !Array.isArray(plan) ? (plan as Readonly<Record<string, unknown>>)['attempts'] : undefined;
  const n = typeof a === 'bigint' && a >= 1n && a <= BigInt(MAX_ATTEMPTS) ? Number(a) : null;
  if (n === null) {
    throw bad("the approved plan's attempts (1 to 3) cannot be read from the order");
  }
  return n;
}

function readOrderRow(r: Reader, orderId: string): OrderRow {
  const row = required(r.get(ORDER, orderId), 'the order');
  return {
    positionId: idCell(row, 'position_id'),
    mode: cellOneOf(row, 'mode', ['paper', 'live'] as const),
    kind: cellOneOf(row, 'kind', KINDS),
    status: cellOneOf(row, 'status', ['approved', 'submitted', 'landed', 'failed', 'expired'] as const),
    inAmount: tokenUnitsCell(row, 'in_amount'),
    minOut: tokenUnitsCell(row, 'min_out'),
    maxSpend: lamportsCell(row, 'max_spend'),
    planAttempts: planAttemptsOf(row),
  };
}

/**
 * The fill is what risk approved (review AG, risk 1): no more attempts than the plan allowed; a landed swap
 * moved exactly the approved input (swaps land whole) for at least the approved minimum; a buy spent at most
 * the approved cap, fees and rent included.
 */
function checkApproved(fill: FillRecord, attempts: readonly AttemptRecord[], order: OrderRow): void {
  if (attempts.length > order.planAttempts) {
    throw bad('more attempts than the approved plan allows');
  }
  if (fill.status === 'landed' && fill.inAmount !== order.inAmount) {
    throw bad("a landed fill moves exactly the approved order's input");
  }
  if (fill.status === 'landed' && fill.outAmount < order.minOut) {
    throw bad("a landed fill gives at least the approved order's minimum output");
  }
  if (fill.kind === 'buy' && fill.inAmount + fill.networkFee + fill.tip + fill.rentPaid > order.maxSpend) {
    throw bad("a buy spends at most the approved order's max spend, fees and rent included");
  }
  // an exit's cap is every attempt's fees (and rent): its fees stay within it (review AG re-check, risk)
  if (fill.kind !== 'buy' && fill.networkFee + fill.tip > order.maxSpend) {
    throw bad("an exit's fees stay within the approved order's max spend");
  }
}

/** The executor's run starts: an approved paper order becomes submitted; false, and nothing written, when it is not approved. */
export function markSubmitted(tx: Tx, orderId: string, at: number): boolean {
  const id = idParam(orderId);
  const atParam = msParam(at);
  const order = readOrderRow(tx, id);
  if (order.mode !== 'paper') {
    throw bad('only a paper order is submitted here (live sending is Phase 8)');
  }
  if (order.status !== 'approved') {
    return false;
  }
  expectChanges(tx.run(SUBMIT, atParam, id), 1, 'submitting the order');
  return true;
}

function sumOf(lines: readonly CostLine[], ...kinds: readonly CostKind[]): bigint {
  return lines.filter((l) => kinds.includes(l.kind)).reduce((a, l) => a + l.lamports, 0n);
}

/** Per kind the cost lines add up to the fill, and the attempts' fees to the lines (ENGINE_DESIGN s.2). */
function checkLines(fill: FillRecord, attempts: readonly AttemptRecord[], lines: readonly CostLine[]): void {
  const sums: readonly (readonly [string, bigint, readonly CostKind[]])[] = [
    ['venue fee', fill.venueFee, ['venue-fee']],
    ['network fee', fill.networkFee, ['base-fee', 'priority-fee', 'venue-rent']],
    ['tip', fill.tip, ['tip']],
    ['rent paid', fill.rentPaid, ['rent-paid']],
    ['rent refunded', fill.rentRefunded, ['rent-refunded']],
  ];
  for (const [what, want, kinds] of sums) {
    if (sumOf(lines, ...kinds) !== want) {
      throw bad(`the cost lines do not add up to the fill's ${what}`);
    }
  }
  if (attempts.length < 1 || attempts.length > MAX_ATTEMPTS) {
    throw bad(`the attempts: from 1 to ${MAX_ATTEMPTS} of them`);
  }
  if (attempts.some((a, i) => a.n !== i + 1)) {
    throw bad('the attempts are numbered in order from 1');
  }
  const landedAt = attempts.findIndex((a) => a.outcome === 'landed');
  const lands = fill.status === 'landed';
  if (lands ? landedAt !== attempts.length - 1 : landedAt !== -1) {
    throw bad('the attempts: the last one lands exactly when the fill did, and none before it');
  }
  const base = attempts.reduce((a, t) => a + t.baseFee, 0n);
  const priority = attempts.reduce((a, t) => a + t.priorityFee, 0n);
  if (base !== sumOf(lines, 'base-fee') || priority !== sumOf(lines, 'priority-fee')) {
    throw bad("the attempts' base and priority fees do not match the cost lines");
  }
}

const within = (v: number, lo: number, hi: number): boolean => Number.isSafeInteger(v) && v >= lo && v <= hi;

/** The rules migration 2 would refuse at a write, checked before the first one. */
function checkRecord(fill: FillRecord, attempts: readonly AttemptRecord[], lines: readonly CostLine[]): void {
  const lands = fill.status === 'landed';
  if (lands !== (fill.fillSlot !== null)) {
    throw bad('a fill has a fill slot exactly when it landed');
  }
  if (!lands && [fill.inAmount, fill.outAmount, fill.venueFee, fill.tip, fill.rentPaid, fill.rentRefunded].some((v) => v !== 0n)) {
    throw bad('a fill that did not land moved nothing: only its network fee is charged');
  }
  if (!within(fill.latencyMs, 0, MAX_LATENCY_MS)) {
    throw bad('a paper latency is a whole number of milliseconds from 0 to a day');
  }
  for (const a of attempts) {
    oneOf(a.outcome, SCHEMA_V2_COPIES.attemptOutcomes, 'an attempt outcome');
    if (!(a.rollBps === null || within(a.rollBps, 0, 9_999)) || !within(a.pFailBps, 0, 10_000)) {
      throw bad("an attempt's roll is from 0 to 9,999 (or none) and its p from 0 to 10,000");
    }
  }
  if (lines.length > MAX_COST_LINES) {
    throw bad(`at most ${MAX_COST_LINES} cost lines an order`);
  }
  for (const l of lines) {
    oneOf(l.kind, SCHEMA_V2_COPIES.costKinds, 'a cost kind');
  }
}

/** The position is the stored one, moved by a pair its order kind makes, at a time it can be booked. */
function checkMove(s: Settlement, stored: StoredPosition): Move {
  const { fill, position: next, at } = s;
  // the database ties an order's mode to its position's, and the order was checked to be paper
  if (next.id !== stored.id || next.mint !== stored.mint || next.strategy !== stored.strategy || next.openedAt !== stored.openedAt) {
    throw bad('the position is not the stored one (its id, mint, strategy or opening time)');
  }
  const asked = `${stored.status}>${String(next.status)}`;
  const move = MOVES[fill.kind][fill.status === 'landed' ? 'landed' : 'not'].find((m) => m === asked);
  if (move === undefined) {
    throw bad(`a ${fill.kind} that ${fill.status === 'landed' ? 'landed' : 'did not land'} does not make the move ${asked}`);
  }
  if (at < stored.openedAt) {
    throw bad('a settlement is booked at or after the time the position opened (max(now, openedAt))');
  }
  if (next.closedAt !== (next.status === 'closed' ? at : null)) {
    throw bad("a closed position's closing time is the settlement's, and only a closed one has one");
  }
  return move;
}

function movePosition(tx: Tx, move: Move, set: readonly string[], at: bigint, id: string): number {
  switch (move) {
    case 'opening>open':
      return tx.run(OPENING_TO_OPEN, ...set, at, id);
    case 'opening>closed':
      return tx.run(OPENING_TO_CLOSED, at, ...set, at, id);
    case 'open>open':
      return tx.run(OPEN_TO_OPEN, ...set, at, id);
    case 'open>exiting':
      return tx.run(OPEN_TO_EXITING, ...set, at, id);
    case 'open>closed':
      return tx.run(OPEN_TO_CLOSED, at, ...set, at, id);
    case 'exiting>exiting':
      return tx.run(EXITING_TO_EXITING, ...set, at, id);
    case 'exiting>closed':
      return tx.run(EXITING_TO_CLOSED, at, ...set, at, id);
  }
}

function finalStatus(tx: Tx, status: FillStatus, at: bigint, id: string): number {
  switch (status) {
    case 'landed':
      return tx.run(LAND, at, id);
    case 'failed':
      return tx.run(FAIL, at, id);
    case 'expired':
      return tx.run(EXPIRE, at, id);
  }
}

/**
 * T3's writes for one submitted paper order (ENGINE_DESIGN s.3 step 5). Refused before any write: an order
 * settled already, one not submitted, live, or of another kind or position; a position that is not the
 * stored one, a move its order kind does not make, a time before the position opened, a closing time that
 * is not the settlement's; cost lines or attempts that do not add up; a paper SOL other than the one read.
 */
export function settleOrder(tx: Tx, s: Settlement): void {
  const { fill, attempts, costLines, position } = s; // each read once
  const orderId = idParam(fill.orderId);
  const positionId = idParam(fill.positionId);
  oneOf(fill.kind, KINDS, 'an order kind (buy, sell or close-account)');
  oneOf(fill.status, SCHEMA_V2_COPIES.fillStatuses, 'a final order status (landed, failed or expired)');
  if (readFill(tx, orderId) !== null) {
    throw new StorageError('row-count', 'this order is settled already (one settlement per order)');
  }
  const order = readOrderRow(tx, orderId);
  if (order.mode !== 'paper') {
    throw bad('only a paper order is settled here (live settlement is Phase 8)');
  }
  if (order.status !== 'submitted') {
    throw new StorageError('row-count', 'only a submitted order is settled');
  }
  if (order.kind !== fill.kind) {
    throw bad("the fill's kind is not its order's");
  }
  if (order.positionId !== positionId || position.id !== positionId) {
    throw bad("the fill's position is not its order's");
  }
  const stored = readPosition(tx, positionId);
  const move = checkMove(s, stored);
  checkLines(fill, attempts, costLines);
  checkRecord(fill, attempts, costLines);
  checkApproved(fill, attempts, order);
  if (readAccount(tx, 'paper').sol !== s.solBefore) {
    throw new StorageError('row-count', 'the paper SOL changed since T3 read it');
  }
  // every parameter converted (and so refused) before the first write
  const at = msParam(s.at);
  const solAfter = amountParam(s.solAfter);
  const solBefore = amountParam(s.solBefore);
  const fillRow: readonly SqlParam[] = [
    orderId,
    positionId,
    fill.kind,
    fill.status,
    amountParam(fill.inAmount),
    amountParam(fill.outAmount),
    amountParam(fill.venueFee),
    amountParam(fill.networkFee),
    amountParam(fill.tip),
    amountParam(fill.rentPaid),
    amountParam(fill.rentRefunded),
    fill.fillSlot === null ? null : slotParam(fill.fillSlot),
    intParam(fill.latencyMs),
    idParam(fill.seed),
    msParam(fill.at),
  ];
  const attemptRows: readonly (readonly SqlParam[])[] = attempts.map((a) => [
    orderId,
    intParam(a.n),
    msParam(a.at),
    a.readSlot === null ? null : slotParam(a.readSlot),
    codeParam(a.outcome),
    amountParam(a.baseFee),
    amountParam(a.priorityFee),
    amountParam(a.quotedOut),
    a.rollBps === null ? null : intParam(a.rollBps),
    intParam(a.pFailBps),
  ]);
  const lineRows: readonly (readonly SqlParam[])[] = costLines.map((l, i) => [orderId, intParam(i + 1), codeParam(l.kind), amountParam(l.lamports)]);
  const money = moneyParams(position);
  // the order's final status first: the fill names its order in that status (migration 2)
  expectChanges(finalStatus(tx, fill.status, at, orderId), 1, "the order's final status");
  expectChanges(tx.run(INSERT_FILL, ...fillRow), 1, 'the fill');
  for (const row of attemptRows) {
    expectChanges(tx.run(INSERT_ATTEMPT, ...row), 1, 'an attempt');
  }
  for (const row of lineRows) {
    expectChanges(tx.run(INSERT_COST_LINE, ...row), 1, 'a cost line');
  }
  expectChanges(movePosition(tx, move, money, at, idParam(stored.id)), 1, 'the position (from the status and the amounts read)');
  expectChanges(tx.run(SET_SOL, solAfter, at, solBefore), 1, 'the paper SOL (from the value read)');
}

function fillOf(r: Row): StoredFill {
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
    fillSlot: r['fill_slot'] === null ? null : slotCell(r, 'fill_slot'),
    latencyMs: intCell(r, 'latency_ms', 0, MAX_LATENCY_MS),
    seed: idCell(r, 'seed'),
    at: msCell(r, 'at'),
    costMultiplier: intCell(r, 'cost_multiplier', 1, 1) as 1,
  });
}

function attemptOf(r: Row): AttemptRecord {
  return Object.freeze({
    n: intCell(r, 'n', 1, MAX_ATTEMPTS),
    at: msCell(r, 'at'),
    readSlot: r['read_slot'] === null ? null : slotCell(r, 'read_slot'),
    outcome: cellOneOf(r, 'outcome', SCHEMA_V2_COPIES.attemptOutcomes),
    baseFee: lamportsCell(r, 'base_fee'),
    priorityFee: lamportsCell(r, 'priority_fee'),
    quotedOut: tokenUnitsCell(r, 'quoted_out'),
    rollBps: r['roll_bps'] === null ? null : intCell(r, 'roll_bps', 0, 9_999),
    pFailBps: intCell(r, 'p_fail_bps', 0, 10_000),
  });
}

/** What T3 and the overlay read of an order (step 8e): the row, and its stored plan's close flag and pool. */
export interface SettleOrder {
  readonly id: string;
  readonly positionId: string;
  readonly mode: 'paper' | 'live';
  readonly kind: FillKind;
  readonly status: 'approved' | 'submitted' | 'landed' | 'failed' | 'expired';
  /** The plan's: a landed sell also closes the token account. */
  readonly closeAccountAfter: boolean;
  /** The plan's pool: our own trades count in the overlay of this pool only (review AH, risk 1). */
  readonly pool: string;
}

/** A settlement record with its order's pool (the plan's), for the overlay. */
export interface PoolFill extends StoredFill {
  readonly pool: string;
}

const SETTLE_ORDER = 'SELECT id, position_id, mode, kind, status, plan_json FROM orders WHERE id = ?';
// the fill columns of FILL_COLUMNS, each named by its table (orders has columns of the same names)
const POOL_FILLS_OF =
  'SELECT f.order_id, f.position_id, f.kind, f.status, f.in_amount, f.out_amount, f.venue_fee, f.network_fee, f.tip, f.rent_paid, f.rent_refunded, f.fill_slot, f.latency_ms, f.seed, f.cost_multiplier, f.at, o.plan_json FROM fills AS f JOIN orders AS o ON o.id = f.order_id WHERE f.position_id = ? ORDER BY f.at, f.order_id';

/** The stored plan's close flag and pool; a plan text without a boolean flag or an id-shaped pool is a bad cell. */
function planFieldsOf(row: Row): { readonly closeAccountAfter: boolean; readonly pool: string } {
  const text = row['plan_json'];
  const plan: unknown = typeof text === 'string' ? parseLossless(text) : null;
  const fields = typeof plan === 'object' && plan !== null && !Array.isArray(plan) ? (plan as Readonly<Record<string, unknown>>) : null;
  const close = fields === null ? undefined : fields['closeAccountAfter'];
  const pool = fields === null ? undefined : fields['pool'];
  if (typeof close !== 'boolean' || !isIdText(pool)) {
    throw new StorageError('bad-cell', "the order's stored plan has no close flag or pool to read");
  }
  return { closeAccountAfter: close, pool };
}

/** The order T3 settles, with its plan's close flag and pool. A missing order is a missing row. */
export function readSettleOrder(r: Reader, orderId: string): SettleOrder {
  const row = required(r.get(SETTLE_ORDER, idParam(orderId)), 'the order');
  return Object.freeze({
    id: idCell(row, 'id'),
    positionId: idCell(row, 'position_id'),
    mode: cellOneOf(row, 'mode', ['paper', 'live'] as const),
    kind: cellOneOf(row, 'kind', KINDS),
    status: cellOneOf(row, 'status', ['approved', 'submitted', 'landed', 'failed', 'expired'] as const),
    ...planFieldsOf(row),
  });
}

/** A position's settlement records, oldest first, each with its own order's pool (the overlay's input, step 8e). */
export function poolFillsOf(r: Reader, positionId: string): readonly PoolFill[] {
  return Object.freeze(r.all(POOL_FILLS_OF, idParam(positionId)).map((row) => Object.freeze({ ...fillOf(row), pool: planFieldsOf(row).pool })));
}

/** An order's settlement record, or null when it is not settled. */
export function readFill(r: Reader, orderId: string): StoredFill | null {
  const row = r.get(FILL_BY_ORDER, idParam(orderId));
  return row === undefined ? null : fillOf(row);
}

/** A position's settlement records, oldest first. */
export function fillsOf(r: Reader, positionId: string): readonly StoredFill[] {
  return Object.freeze(r.all(FILLS_OF, idParam(positionId)).map(fillOf));
}

/** An order's attempts, in order. */
export function attemptsOf(r: Reader, orderId: string): readonly AttemptRecord[] {
  return Object.freeze(r.all(ATTEMPTS_OF, idParam(orderId)).map(attemptOf));
}

/** An order's cost lines, in order. */
export function costLinesOf(r: Reader, orderId: string): readonly CostLine[] {
  return Object.freeze(
    r.all(COST_LINES_OF, idParam(orderId)).map((row) => Object.freeze({ kind: cellOneOf(row, 'kind', SCHEMA_V2_COPIES.costKinds), lamports: lamportsCell(row, 'lamports') })),
  );
}
