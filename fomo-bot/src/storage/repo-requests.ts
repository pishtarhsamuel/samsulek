// The owner's sell orders as the engine uses them (docs/PHASE3_DESIGN.md s.24.6 and s.24.19; step 3k-2): which confirmed
// /panic and /sell are still open, what each covers, their end, and the prune. Opening and confirming a request is
// repo-owner-requests.ts's, which only the owner's handler may load: nothing here can make an order (P199). Only
// app/approve-tx.ts, app/exit-loop.ts, app/run-loop.ts and app/owner.ts (/status: the two questions, never an end) may
// import this file (architecture rule).
import { isOwnId } from '../core/ids.ts';
import { idCell, intCell, intParam, msCell, msParam } from './codec.ts';
import { MAX_AUDIT_ID, cellOneOf, expectChanges, oneOf, wholeParam } from './repo-util.ts';
import { StorageError, type Reader, type Tx } from './sqlite.ts';

export const REQUEST_RULES = Object.freeze({
  /** Confirmed and finished requests are kept this long. */
  keepFinishedMs: 30 * 86_400_000,
  /** Questions nobody confirmed: a day, as confirmations are (R6). */
  keepUnconfirmedMs: 86_400_000,
});

export interface OwnerOrder {
  readonly id: number;
  readonly kind: 'panic' | 'sell';
  /** The one position of a sell; null for a panic. */
  readonly positionId: string | null;
  readonly confirmedAt: number;
}

const ORDERS = ['panic', 'sell'] as const;
const ENDS = ['done', 'superseded', 'gave-up'] as const;
const ACTIVE = "SELECT id, kind, position_id, confirmed_at FROM owner_requests WHERE kind IN ('panic', 'sell') AND confirmed_at IS NOT NULL AND finished_at IS NULL ORDER BY id";
const ORDER_FOR =
  "SELECT count(*) AS n FROM owner_requests AS q JOIN positions AS p ON p.id = ? WHERE q.id = ? AND q.confirmed_at IS NOT NULL AND ((q.kind = 'sell' AND q.position_id = p.id) OR (q.kind = 'panic' AND p.opened_at <= q.covers_to))";
const COVERS = `${ORDER_FOR} AND q.finished_at IS NULL`;
const OVER = `${ORDER_FOR} AND q.finished_at IS NOT NULL`;
const FINISH = "UPDATE owner_requests SET finished_at = ?, outcome = ? WHERE id = ? AND kind IN ('panic', 'sell') AND confirmed_at IS NOT NULL AND finished_at IS NULL";
const EXPIRE = "UPDATE owner_requests SET finished_at = ?, outcome = 'expired' WHERE confirmed_at IS NULL AND finished_at IS NULL AND expires_at <= ?";
const PRUNE = 'DELETE FROM owner_requests WHERE finished_at IS NOT NULL AND (created_at < ? OR (confirmed_at IS NULL AND created_at < ?))';

/** The owner's confirmed, unfinished orders, oldest first. */
export function activeOrders(r: Reader): readonly OwnerOrder[] {
  return Object.freeze(
    r.all(ACTIVE).map((row) => {
      const kind = cellOneOf(row, 'kind', ORDERS);
      return Object.freeze({ id: intCell(row, 'id', 1, MAX_AUDIT_ID), kind, positionId: kind === 'sell' ? idCell(row, 'position_id') : null, confirmedAt: msCell(row, 'confirmed_at') });
    }),
  );
}

/** The parameters of the two questions about one request and one position. */
function pairOf(requestId: number, positionId: string): readonly [string, bigint] {
  const id = wholeParam(requestId, 1, MAX_AUDIT_ID, 'a request id');
  if (!isOwnId('position', positionId)) {
    throw new StorageError('bad-param', 'expected a position id');
  }
  return [positionId, id];
}

/** Whether this request is a confirmed, unfinished order that covers this position: the proof T1 asks for (P183). */
export function requestCovers(r: Reader, requestId: number, positionId: string): boolean {
  const row = r.get(COVERS, ...pairOf(requestId, positionId));
  return row !== undefined && intCell(row, 'n', 0, 1) === 1;
}

/** Whether it was such an order and ended: one that ended while a sale for it was prepared is no bug (P203). */
export function requestOver(r: Reader, requestId: number, positionId: string): boolean {
  const row = r.get(OVER, ...pairOf(requestId, positionId));
  return row !== undefined && intCell(row, 'n', 0, 1) === 1;
}

/** Ends a confirmed, unfinished /panic or /sell; anything else throws. */
export function finishRequest(tx: Tx, at: number, requestId: number, outcome: (typeof ENDS)[number]): void {
  const atParam = msParam(at);
  const id = wholeParam(requestId, 1, MAX_AUDIT_ID, 'a request id');
  const end = oneOf(outcome, ENDS, 'the end of an order (done, superseded or gave-up)');
  expectChanges(tx.run(FINISH, atParam, end, id), 1, 'finishing the order');
}

/**
 * Closes every question past its 60 seconds as expired, then deletes finished requests asked over 30 days ago, and those
 * nobody confirmed after one day; how many were deleted. An open order is never deleted, however old.
 */
export function pruneRequests(tx: Tx, at: number): number {
  const atParam = msParam(at);
  const before = intParam(Math.max(0, at - REQUEST_RULES.keepFinishedMs));
  const unconfirmed = intParam(Math.max(0, at - REQUEST_RULES.keepUnconfirmedMs));
  tx.run(EXPIRE, atParam, atParam);
  return tx.run(PRUNE, before, unconfirmed);
}
