// The 2x-cost shadow's record (docs/ENGINE_DESIGN.md s.2 `shadow_fills`, s.22.2, s.36; step 8i): one row per order,
// added once and never changed or deleted (migration 2's triggers), by this file only (the architecture test's write
// rule), and only app/shadow-step.ts may import it (RESTRICTED_FILES). The row names its order and nothing else of it:
// no position, no plan, no token, so nothing can be built from it (invariant 23), and it never touches the books.
// addShadowFill checks, in the caller's transaction and before its one write, what migration 2 cannot:
// - the order is settled: its real fill is stored, of the shadow's kind, and the shadow names the same seed;
// - the shadow is never better than that stored fill in any field (s.22.2; portfolio/shadow.ts clampShadow makes it so,
//   this holds the stored row to it whoever calls): it lands only if the real fill landed; a landed pair moves the same
//   input, with its output and rent refund no higher and its venue fee, tip and rent paid no lower; its network fee and
//   latency are never lower;
// and migration 2's own rules (a fill slot exactly when landed, nothing moved unless landed, a latency of at most a
// day). A second shadow of an order is refused (one per order). The record is read once into a checked copy, so a getter
// cannot pass the checks with one value and write another.
import type { Lamports } from '../core/units.ts';
import { amountParam, idCell, idParam, intCell, intParam, lamportsCell, msCell, msParam, slotCell, slotParam, tokenUnitsCell } from './codec.ts';
import { cellOneOf, expectChanges, oneOf, required } from './repo-util.ts';
import { SCHEMA_V2_COPIES } from './schema-v2.ts';
import { StorageError, type Reader, type Row, type Tx } from './sqlite.ts';

export type ShadowKind = 'buy' | 'sell' | 'close-account';
export type ShadowStatus = (typeof SCHEMA_V2_COPIES.fillStatuses)[number];

/** A 2x shadow fill as app/shadow-step.ts hands it in: clamped to its real fill (portfolio/shadow.ts). */
export interface ShadowRecord {
  readonly orderId: string;
  readonly kind: ShadowKind;
  readonly status: ShadowStatus;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly venueFee: Lamports;
  readonly networkFee: Lamports;
  readonly tip: Lamports;
  readonly rentPaid: Lamports;
  readonly rentRefunded: Lamports;
  /** Set exactly when landed. */
  readonly fillSlot: bigint | null;
  readonly latencyMs: number;
  /** The order's seed: the real fill's. */
  readonly seed: string;
  readonly at: number;
}

/** A stored shadow: always at twice the costs. */
export interface StoredShadow extends ShadowRecord {
  readonly costMultiplier: 2;
}

const KINDS = Object.freeze(['buy', 'sell', 'close-account'] as const);
const MAX_LATENCY_MS = SCHEMA_V2_COPIES.maxLatencyMs;
const COLUMNS = 'order_id, kind, status, in_amount, out_amount, venue_fee, network_fee, tip, rent_paid, rent_refunded, fill_slot, latency_ms, seed, cost_multiplier, at';
const INSERT = `INSERT INTO shadow_fills (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, ?)`;
const BY_ORDER = `SELECT ${COLUMNS} FROM shadow_fills WHERE order_id = ?`;
const ORDER = 'SELECT id FROM orders WHERE id = ?';
const REAL_FILL =
  'SELECT kind, status, in_amount, out_amount, venue_fee, network_fee, tip, rent_paid, rent_refunded, latency_ms, seed FROM fills WHERE order_id = ? AND cost_multiplier = 1';

const bad = (message: string): StorageError => new StorageError('bad-param', message);

/** The record, each field read once; anything malformed is refused (bad-param) before a cell is compared. */
function checkedRecord(s: ShadowRecord): ShadowRecord {
  if (typeof s !== 'object' || (s as unknown) === null) {
    throw bad('a shadow fill is an object');
  }
  const { orderId, kind, status, inAmount, outAmount, venueFee, networkFee, tip, rentPaid, rentRefunded, fillSlot, latencyMs, seed, at } = s; // each read once
  const r: ShadowRecord = Object.freeze({
    orderId: idParam(orderId),
    kind: oneOf(kind, KINDS, 'an order kind (buy, sell or close-account)'),
    status: oneOf(status, SCHEMA_V2_COPIES.fillStatuses, 'a final status (landed, failed or expired)'),
    inAmount: BigInt(amountParam(inAmount)),
    outAmount: BigInt(amountParam(outAmount)),
    venueFee: BigInt(amountParam(venueFee)) as Lamports,
    networkFee: BigInt(amountParam(networkFee)) as Lamports,
    tip: BigInt(amountParam(tip)) as Lamports,
    rentPaid: BigInt(amountParam(rentPaid)) as Lamports,
    rentRefunded: BigInt(amountParam(rentRefunded)) as Lamports,
    fillSlot: fillSlot === null ? null : slotParam(fillSlot),
    latencyMs,
    seed: idParam(seed),
    at: Number(msParam(at)),
  });
  intParam(latencyMs);
  const landed = r.status === 'landed';
  if (landed !== (r.fillSlot !== null)) {
    throw bad('a shadow fill has a fill slot exactly when it landed');
  }
  if (!landed && [r.inAmount, r.outAmount, r.venueFee, r.tip, r.rentPaid, r.rentRefunded].some((v) => v !== 0n)) {
    throw bad('a shadow fill that did not land moved nothing: only its network fee');
  }
  if (latencyMs > MAX_LATENCY_MS) {
    // a negative one is shorter than any stored real latency: checkNoBetter refuses it (bad-param)
    throw bad('a paper latency is a whole number of milliseconds up to a day');
  }
  return r;
}

/** Never better than the stored real fill, field by field (s.22.2). */
function checkNoBetter(s: ShadowRecord, real: Row): void {
  if (cellOneOf(real, 'kind', KINDS) !== s.kind) {
    throw bad("a shadow fill is of its order's kind");
  }
  if (idCell(real, 'seed') !== s.seed) {
    throw bad("a shadow fill runs its order's seed");
  }
  const realLanded = cellOneOf(real, 'status', SCHEMA_V2_COPIES.fillStatuses) === 'landed';
  if (s.networkFee < lamportsCell(real, 'network_fee') || s.latencyMs < intCell(real, 'latency_ms', 0, MAX_LATENCY_MS)) {
    throw bad('a shadow fill pays no lower network fee and takes no shorter latency than its real fill');
  }
  if (s.status !== 'landed') {
    return;
  }
  if (!realLanded) {
    throw bad('a shadow fill lands only where its real fill landed');
  }
  if (
    s.inAmount !== tokenUnitsCell(real, 'in_amount') ||
    s.outAmount > tokenUnitsCell(real, 'out_amount') ||
    s.rentRefunded > lamportsCell(real, 'rent_refunded') ||
    s.venueFee < lamportsCell(real, 'venue_fee') ||
    s.tip < lamportsCell(real, 'tip') ||
    s.rentPaid < lamportsCell(real, 'rent_paid')
  ) {
    throw bad('a landed shadow fill moves its real input, gets no more out or back, and pays no lower fee, tip or rent');
  }
}

/**
 * Stores one order's 2x shadow fill, in the caller's transaction. Refused before the write: an unknown order
 * (row-missing), one not settled or already shadowed (row-count), a malformed record or one better than the order's real
 * fill in any field (bad-param).
 */
export function addShadowFill(tx: Tx, shadow: ShadowRecord): void {
  const s = checkedRecord(shadow);
  required(tx.get(ORDER, s.orderId), 'the order');
  const real = tx.get(REAL_FILL, s.orderId);
  if (real === undefined) {
    throw new StorageError('row-count', 'a shadow fill follows its real fill (the order is settled first)');
  }
  if (tx.get(BY_ORDER, s.orderId) !== undefined) {
    throw new StorageError('row-count', 'one shadow fill an order');
  }
  checkNoBetter(s, real);
  const params = [
    s.orderId,
    s.kind,
    s.status,
    amountParam(s.inAmount),
    amountParam(s.outAmount),
    amountParam(s.venueFee),
    amountParam(s.networkFee),
    amountParam(s.tip),
    amountParam(s.rentPaid),
    amountParam(s.rentRefunded),
    s.fillSlot === null ? null : slotParam(s.fillSlot),
    intParam(s.latencyMs),
    s.seed,
    msParam(s.at),
  ];
  expectChanges(tx.run(INSERT, ...params), 1, 'the shadow fill');
}

function shadowOf(r: Row): StoredShadow {
  return Object.freeze({
    orderId: idCell(r, 'order_id'),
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
    costMultiplier: intCell(r, 'cost_multiplier', 2, 2) as 2,
  });
}

/** One order's stored shadow fill, or null. */
export function readShadowFill(r: Reader, orderId: string): StoredShadow | null {
  const row = r.get(BY_ORDER, idParam(orderId));
  return row === undefined ? null : shadowOf(row);
}
