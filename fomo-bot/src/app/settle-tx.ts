// T3, the settlement transaction (docs/ENGINE_DESIGN.md s.3 "T3, exactly", s.9, s.17, s.22.2; step 8e). One paper
// fill (execution/paper-exec.ts) is booked in one synchronous BEGIN IMMEDIATE transaction, written in place, with no
// await and no catch inside it (C32):
// 1. a fill already stored is a duplicate: nothing is written (one settlement per order, s.12.1);
// 2. the order (repo-settle.ts readSettleOrder) must be a submitted paper order of this fill's position and kind;
//    the book is read with readBook inside the transaction, never a valuation-only ledger (review AG, risk 2);
// 3. it is booked at max(guarded now, the position's opening) (C29), the same time for the ledger and the
//    settlement;
// 4. the next ledger is built from that book and the very fill written: applyBuy, applySell (the plan's close flag
//    from the stored order) or applyClose; a buy that never landed is abandoned in the same transaction (review S,
//    risk 2; C48);
// 5. repo-settle.ts settleOrder writes it (the order's final status, the fill, its attempts and cost lines, the
//    position by a pinned pair, the paper SOL by compare-and-set), refusing what risk did not approve (review AG,
//    risk 1);
// 6. the book is read again inside the transaction, checked for conservation and compared field by field with the
//    next ledger, and the stored fill and its cost lines with what was written (review AG, risk 2).
// Before the transaction the fill is read once into a checked copy: own-id order, position and seed (never a seed of
// another kind), whole amounts, the real costs only (costMultiplier 1: the 2x shadow never touches the main
// ledger, review AH), and no rent paid by a sell or a close (venue rent is booked only on the buy: review AG second
// re-check, risk). Outcomes: settled; duplicate; a busy database is an error the caller retries (the fill stays in
// memory); a full disk, an I/O error or a database that cannot be trusted is an error for the fault sink (its halts and
// latches); every other refusal (a ledger rule, a malformed fill, a fill risk did not approve, an order not submitted,
// any difference on the re-read) rolls everything back and sets the paper-ledger:paper halt, lifted only at the server
// (RISK_POLICY s.8, PAPER_LEDGER), with a bug alert and the entry latch: new buys stop, exits go on. Only
// app/paper-step.ts and app/reconcile-tx.ts (step 8f) may import this file (the architecture test).
import { isOwnId } from '../core/ids.ts';
import { isMillis } from '../core/time.ts';
import type { Lamports, SignedLamports } from '../core/units.ts';
import { overlayOf, type Overlay, type PaperFill } from '../execution/paper-model.ts';
import { abandonOpening, applyBuy, applyClose, applySell, checkConservation, type Ledger, type Position, type PositionStatus } from '../portfolio/ledger.ts';
import { readBook } from '../storage/repo-book.ts';
import {
  costLinesOf,
  markSubmitted,
  poolFillsOf,
  readFill,
  readSettleOrder,
  settleOrder,
  type AttemptRecord,
  type CostLine,
  type FillRecord,
  type SettleOrder,
} from '../storage/repo-settle.ts';
import type { Tx } from '../storage/sqlite.ts';
import { alertSafely, persistHaltTx, type StoreDeps } from './approve-tx.ts';
import { AppError, classify, type Fault, type FaultScope } from './faults.ts';
import { ledgerOf } from './snapshot.ts';

/** The halt a broken settlement sets; only the owner lifts it, at the server (RISK_POLICY s.8, PAPER_LEDGER). */
const PAPER_LEDGER_HALT = 'paper-ledger:paper';

export type SettleOutcome =
  | {
      readonly kind: 'settled';
      readonly orderId: string;
      readonly fill: 'landed' | 'failed' | 'expired';
      /** The position after the settlement. */
      readonly status: PositionStatus;
      readonly realized: SignedLamports;
      /** The paper SOL after it. */
      readonly sol: Lamports;
    }
  /** A fill row exists already: nothing written. */
  | { readonly kind: 'duplicate'; readonly orderId: string }
  /** Rolled back; the paper-ledger:paper halt set (or tried), a bug alert, entries latched. */
  | { readonly kind: 'halted'; readonly code: string; readonly halt: 'set' | 'already' | 'failed' }
  /** Nothing written: busy (retry with the same fill), or the fault sink's (a full disk, an untrusted handle). */
  | { readonly kind: 'error'; readonly code: string; readonly scope: FaultScope; readonly busy: boolean };

/** The fill, each field read once and checked: what T3 books and writes. */
interface CheckedFill {
  readonly record: FillRecord;
  readonly attempts: readonly AttemptRecord[];
  readonly costLines: readonly CostLine[];
}

const KINDS: readonly string[] = ['buy', 'sell', 'close-account'];
const STATUSES: readonly string[] = ['landed', 'failed', 'expired'];
const U64_MAX = (1n << 64n) - 1n;

const badFill = (rule: string): AppError => new AppError('bad-fill', `a paper fill for T3: ${rule}`);

function amount(v: unknown): bigint {
  if (typeof v !== 'bigint' || v < 0n || v > U64_MAX) {
    throw badFill('its amounts are bigints from 0 to 2^64 - 1');
  }
  return v;
}

const lamportsOf = (v: unknown): Lamports => amount(v) as Lamports;

function whole(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw badFill('its counts and times are whole numbers');
  }
  return v;
}

function attemptOf(a: unknown): AttemptRecord {
  if (typeof a !== 'object' || a === null) {
    throw badFill('each attempt is an object');
  }
  const { n, at, readSlot, outcome, baseFee, priorityFee, quotedOut, rollBps, pFailBps } = a as Readonly<Record<string, unknown>>; // each read once
  return Object.freeze({
    n: whole(n),
    at: whole(at),
    readSlot: readSlot === null ? null : amount(readSlot),
    outcome: outcome as AttemptRecord['outcome'], // repo-settle.ts checks it against migration 2's list
    baseFee: lamportsOf(baseFee),
    priorityFee: lamportsOf(priorityFee),
    quotedOut: amount(quotedOut),
    rollBps: rollBps === null ? null : whole(rollBps),
    pFailBps: whole(pFailBps),
  });
}

/** The cost lines of the fill: one per kind that is not zero (repo-settle.ts checks they add up to the fill). */
function linesOf(record: FillRecord, attempts: readonly AttemptRecord[]): readonly CostLine[] {
  const lines: CostLine[] = [];
  const add = (kind: CostLine['kind'], v: bigint): void => {
    if (v > 0n) {
      lines.push(Object.freeze({ kind, lamports: v as Lamports }));
    }
  };
  add('venue-fee', record.venueFee);
  add('base-fee', attempts.reduce((s, a) => s + a.baseFee, 0n));
  add('priority-fee', attempts.reduce((s, a) => s + a.priorityFee, 0n));
  add('tip', record.tip);
  add('rent-paid', record.rentPaid);
  add('rent-refunded', record.rentRefunded);
  return Object.freeze(lines);
}

function checkedFill(fill: PaperFill): CheckedFill {
  if (typeof fill !== 'object' || (fill as unknown) === null) {
    throw badFill('it is an object');
  }
  const { orderId, positionId, kind, status, attempts, inAmount, outAmount, venueFee, networkFee, tip, rentPaid, rentRefunded, fillSlot, latencyMs, seed, costMultiplier, at } =
    fill; // each read once
  if (!isOwnId('order', orderId) || !isOwnId('position', positionId) || !isOwnId('seed', seed)) {
    throw badFill("its order, position and seed are the bot's own ids");
  }
  if (!KINDS.includes(kind) || !STATUSES.includes(status)) {
    throw badFill('a buy, a sell or an account close, landed, failed or expired');
  }
  if (costMultiplier !== 1) {
    throw badFill('the main ledger takes fills at the real costs only (the 2x shadow has its own table)');
  }
  if (!Array.isArray(attempts as unknown)) {
    throw badFill('its attempts are a list');
  }
  if (!isMillis(at)) {
    throw badFill('its time is a UTC millisecond timestamp');
  }
  const list = Object.freeze([...attempts].map(attemptOf));
  const record: FillRecord = Object.freeze({
    orderId,
    positionId,
    kind,
    status,
    inAmount: amount(inAmount),
    outAmount: amount(outAmount),
    venueFee: lamportsOf(venueFee),
    networkFee: lamportsOf(networkFee),
    tip: lamportsOf(tip),
    rentPaid: lamportsOf(rentPaid),
    rentRefunded: lamportsOf(rentRefunded),
    fillSlot: fillSlot === null ? null : amount(fillSlot),
    latencyMs: whole(latencyMs),
    seed,
    at,
  });
  if (kind !== 'buy' && record.rentPaid !== 0n) {
    throw badFill('rent is paid only by a buy (a venue rent is booked on the buy, never on an exit)');
  }
  if (kind === 'close-account' && record.tip !== 0n) {
    // portfolio/ledger.ts applyClose books no tip: a tip here would leave the books without ever being charged
    throw badFill('an account close pays no tip');
  }
  return Object.freeze({ record, attempts: list, costLines: linesOf(record, list) });
}

/** The next ledger: the fill applied to the book read inside the transaction, at `at`. */
function nextLedger(ledger: Ledger, f: FillRecord, order: SettleOrder, at: number): Ledger {
  const landed = f.status === 'landed';
  const base = { orderId: f.orderId, positionId: f.positionId, landed, networkFee: f.networkFee, at };
  switch (f.kind) {
    case 'buy': {
      const next = applyBuy(ledger, { ...base, quoteIn: f.inAmount as Lamports, venueFee: f.venueFee, tokensOut: f.outAmount as Position['tokenUnits'], tip: f.tip, rentPaid: f.rentPaid });
      // a buy that never landed: its position is abandoned in the same transaction (review S, risk 2)
      return landed ? next : abandonOpening(next, f.positionId, at);
    }
    case 'sell':
      return applySell(ledger, {
        ...base,
        tokensIn: f.inAmount as Position['tokenUnits'],
        quoteOut: f.outAmount as Lamports,
        venueFee: f.venueFee,
        tip: f.tip,
        closeAccount: landed && order.closeAccountAfter,
        rentRefunded: f.rentRefunded,
      });
    case 'close-account':
      return applyClose(ledger, { ...base, rentRefunded: f.rentRefunded });
  }
}

/** Every field of a ledger Position (portfolio/ledger.ts), compared one by one on the re-read. */
const POSITION_FIELDS: readonly (keyof Position)[] = Object.freeze([
  'id',
  'mint',
  'strategy',
  'status',
  'openedAt',
  'closedAt',
  'tokenUnits',
  'costBasis',
  'rentLocked',
  'realized',
  'bought',
  'sold',
  'venueFees',
  'networkFees',
  'failedFees',
  'tips',
  'rentPaid',
  'rentRefunded',
  'tokensBought',
  'tokensSold',
  'exitFees',
  'basisReleased',
] as const);
const FILL_FIELDS: readonly (keyof FillRecord)[] = Object.freeze([
  'orderId',
  'positionId',
  'kind',
  'status',
  'inAmount',
  'outAmount',
  'venueFee',
  'networkFee',
  'tip',
  'rentPaid',
  'rentRefunded',
  'fillSlot',
  'latencyMs',
  'seed',
  'at',
] as const);

const mismatch = (what: string): AppError => new AppError('settle-mismatch', `the stored book differs from the next ledger: ${what}`);

/** The stored book, read again inside the transaction, against the next ledger: per field, per position, per kind. */
function compareStored(tx: Tx, next: Ledger, f: CheckedFill, at: number): void {
  const book = readBook(tx, 'paper');
  const stored = ledgerOf(book);
  checkConservation(stored); // a LedgerError: the halt
  if (stored.sol !== next.sol || stored.totalDeposits !== next.totalDeposits || stored.totalWithdrawals !== next.totalWithdrawals || stored.updatedAt !== at) {
    throw mismatch('the account');
  }
  if (stored.settledOrders.size !== next.settledOrders.size || [...next.settledOrders].some((id) => !stored.settledOrders.has(id))) {
    throw mismatch('the settled orders');
  }
  if (stored.positions.size !== next.positions.size) {
    throw mismatch('the positions');
  }
  for (const [id, want] of next.positions) {
    const got = stored.positions.get(id);
    if (got === undefined || POSITION_FIELDS.some((k) => got[k] !== want[k])) {
      throw mismatch('a position');
    }
  }
  const row = book.positions.find((p) => p.id === f.record.positionId);
  if (row === undefined || (f.record.kind === 'buy' && row.maxSpend !== null)) {
    throw mismatch("the buy's held-back spend");
  }
  const fill = readFill(tx, f.record.orderId);
  if (fill === null || fill.costMultiplier !== 1 || FILL_FIELDS.some((k) => fill[k] !== f.record[k])) {
    throw mismatch('the fill');
  }
  const lines = costLinesOf(tx, f.record.orderId);
  if (lines.length !== f.costLines.length || lines.some((l, i) => l.kind !== f.costLines[i]?.kind || l.lamports !== f.costLines[i]?.lamports)) {
    throw mismatch('the cost lines');
  }
}

type Booked = { readonly kind: 'duplicate' } | { readonly kind: 'settled'; readonly position: Position; readonly sol: Lamports };

function book(deps: StoreDeps, f: CheckedFill): Booked {
  const { record } = f;
  return deps.db.transaction((tx): Booked => {
    if (readFill(tx, record.orderId) !== null) {
      return { kind: 'duplicate' };
    }
    // the plan's close flag; settleOrder refuses an order that is not a submitted paper order of this position and kind
    const order = readSettleOrder(tx, record.orderId);
    const ledger = ledgerOf(readBook(tx, 'paper'));
    const before = ledger.positions.get(record.positionId);
    if (before === undefined) {
      throw badFill('its position is in the paper book'); // the ledger refuses it too; this narrows the type
    }
    const at = Math.max(deps.clock.now(), before.openedAt);
    const next = nextLedger(ledger, record, order, at);
    const position = next.positions.get(record.positionId);
    if (position === undefined) {
      throw badFill('its position is in the next ledger'); // every apply keeps it; this narrows the type
    }
    settleOrder(tx, { fill: record, attempts: f.attempts, costLines: f.costLines, position, solBefore: ledger.sol, solAfter: next.sol, at });
    compareStored(tx, next, f, at);
    return { kind: 'settled', position, sol: next.sol };
  });
}

/**
 * The refusals that halt: a ledger rule or an amount, and every bug (a malformed fill, a refused write, a mismatch,
 * an untrusted handle too: the halt is tried, fail closed). Busy and the environment's faults (a full disk, an I/O
 * error, a closed database) are never bugs: the fault sink's own halts and latches cover them.
 */
const haltsLedger = (f: Fault): boolean => f.bug || f.code === 'error:ledger' || f.code === 'error:amount';

/** T3 for one paper fill; never throws. */
export function settleTx(deps: StoreDeps, fill: PaperFill): SettleOutcome {
  try {
    const f = checkedFill(fill);
    const orderId = f.record.orderId;
    const done = book(deps, f);
    if (done.kind === 'duplicate') {
      return Object.freeze({ kind: 'duplicate', orderId });
    }
    const p = done.position;
    return Object.freeze({ kind: 'settled', orderId, fill: f.record.status, status: p.status, realized: p.realized, sol: done.sol });
  } catch (e) {
    const fault = classify(e);
    deps.faults.report('settle', fault);
    if (!haltsLedger(fault)) {
      return Object.freeze({ kind: 'error', code: fault.code, scope: fault.scope, busy: fault.busy });
    }
    const halt = persistHaltTx(deps, PAPER_LEDGER_HALT);
    deps.latch.set('bug');
    alertSafely(deps.alerts, deps.latch, { code: 'paper-ledger', severity: 'bug', codes: [fault.code] });
    // the order stays submitted: the reconciler (8f) fails it; the halt holds until the owner lifts it
    return Object.freeze({ kind: 'halted', code: fault.code, halt });
  }
}

/** The executor's run starts: an approved paper order becomes submitted, once. Never throws. */
export function markSubmittedTx(deps: StoreDeps, orderId: string): 'ok' | 'not-approved' | 'error' {
  try {
    return deps.db.transaction((tx) => markSubmitted(tx, orderId, deps.clock.now())) ? 'ok' : 'not-approved';
  } catch (e) {
    deps.faults.report('settle', classify(e));
    return 'error';
  }
}

/**
 * Our own landed paper trades of a position in one pool (s.4, Own impact): its fills, each counted in its own
 * order's pool (the plan's), through paper-model's overlayOf (review AH, risk 1 and its re-check). Throws on a
 * fill or a pool it cannot read (the exit step's overlay-error).
 */
export function overlayFor(deps: Pick<StoreDeps, 'db'>, positionId: string, pool: string): Overlay {
  const fills = poolFillsOf(deps.db, positionId).map((f) =>
    Object.freeze({ pool: f.pool, kind: f.kind, status: f.status, inAmount: f.inAmount, outAmount: f.outAmount, venueFee: f.venueFee }),
  );
  return overlayOf(fills, pool);
}
