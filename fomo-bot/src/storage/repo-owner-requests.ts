// The owner's stop requests as the owner makes them (docs/PHASE3_DESIGN.md s.24.6 and s.24.19; step 3k-2): the question
// behind a /kill, /panic, /sell or /resume pause, and its button. The button and its effect are one write: the owner's audit
// row, the request confirmed, then KILL or the end of the pause (P180); migration 5 holds a tripwire under each rule here.
// Only app/owner.ts and app/owner-stop.ts may import this file (architecture rule): the engine reads the orders through
// repo-requests.ts and cannot load the code that confirms one (P199).
// - one open question per chat: a new one supersedes it. The nonce of a tap is compared in constant time with every kept
//   row, so no lookup by it runs, and a second tap on a used button is told apart from an unknown one (P200).
// - confirmed only within 60 s, from the chat it was opened for, while that chat is still the paired owner; else expired.
// - a panic replaces every open order and covers the positions opened up to covers_to (P201); a sell replaces an older sell
//   of its position. With nothing left to sell the order is done in the same write.
// - an unpause lifts the pause and nothing else: no KILL, no halt, no order.
import { isOwnId } from '../core/ids.ts';
import type { OwnerUpdate } from '../telegram/auth.ts';
import { idCell, idParam, intCell, intParam, msCell, msCellOrNull, msParam } from './codec.ts';
import { newestAuditId } from './repo-audit.ts';
import { setKill } from './repo-flags.ts';
import { appendOwnerAudit, unpause } from './repo-owner.ts';
import { readOwnerId } from './repo-telegram.ts';
import { MAX_AUDIT_ID, cellOneOf, expectChanges, oneOf, required, sameText, tapParts } from './repo-util.ts';
import { SCHEMA_V5_COPIES } from './schema-v5.ts';
import { StorageError, type Reader, type Row, type Tx } from './sqlite.ts';

const V5 = SCHEMA_V5_COPIES;
export type RequestKind = (typeof V5.kinds)[number];

export type RequestUse =
  | { readonly kind: 'confirmed'; readonly request: 'kill'; readonly was: 'set' | 'already-set' }
  | { readonly kind: 'confirmed'; readonly request: 'panic'; readonly positions: number }
  | { readonly kind: 'confirmed'; readonly request: 'sell'; readonly positionId: string; readonly closed: boolean }
  | { readonly kind: 'confirmed'; readonly request: 'unpause' }
  | { readonly kind: 'cancelled' | 'expired' | 'already'; readonly request: RequestKind }
  | { readonly kind: 'not-paused' }
  | { readonly kind: 'unknown' };

const bad = (want: string): StorageError => new StorageError('bad-param', `expected ${want}`);
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

const SUPERSEDE_QUESTION = "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE confirmed_at IS NULL AND finished_at IS NULL";
const SUPERSEDE_UNPAUSE = "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE kind = 'unpause' AND confirmed_at IS NULL AND finished_at IS NULL";
const OPEN =
  'INSERT INTO owner_requests (kind, position_id, nonce, chat_id, created_at, expires_at, confirmed_at, covers_to, audit_id, finished_at, outcome) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)';
const ROWS = 'SELECT id, kind, position_id, nonce, chat_id, created_at, expires_at, confirmed_at, finished_at FROM owner_requests ORDER BY id DESC LIMIT 200';
const CLOSE = 'UPDATE owner_requests SET finished_at = ?, outcome = ? WHERE id = ? AND confirmed_at IS NULL AND finished_at IS NULL';
const CONFIRM = 'UPDATE owner_requests SET confirmed_at = ?, covers_to = ?, audit_id = ?, finished_at = ?, outcome = ? WHERE id = ? AND confirmed_at IS NULL AND finished_at IS NULL';
const SUPERSEDE_ORDERS = "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE confirmed_at IS NOT NULL AND finished_at IS NULL";
const SUPERSEDE_SELL = "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE kind = 'sell' AND position_id = ? AND confirmed_at IS NOT NULL AND finished_at IS NULL";
const HELD = "SELECT count(*) AS n, max(opened_at) AS newest FROM positions WHERE mode = 'paper' AND status <> 'closed'";
const STILL_HELD = "SELECT count(*) AS n FROM positions WHERE id = ? AND status <> 'closed'";
const UNPAUSES = "SELECT count(*) AS n FROM owner_requests WHERE kind = 'unpause' AND confirmed_at >= ?";

/**
 * Opens a question for the paired owner's chat (`ownerId` must be the paired id) under its own nonce, and supersedes any
 * open one of this table. The checks come before the first write.
 */
export function openRequest(tx: Tx, at: number, ownerId: bigint, nonce: string, r: { readonly kind: RequestKind; readonly positionId: string | null }): void {
  const atParam = msParam(at);
  const expiresParam = msParam(at + V5.confirmMs);
  if (typeof r !== 'object' || r === null) {
    throw bad('a stop request');
  }
  const { kind: rawKind, positionId } = r;
  const kind = oneOf(rawKind, V5.kinds, 'a stop request (kill, panic, sell or unpause)');
  if (!isOwnId('nonce', nonce)) {
    throw bad('an own confirmation nonce');
  }
  if ((kind === 'sell') !== (positionId !== null)) {
    throw bad('a position for a sell, and only for a sell');
  }
  const position = positionId === null ? null : idParam(positionId);
  if (typeof ownerId !== 'bigint' || readOwnerId(tx) !== ownerId) {
    throw bad('the paired owner: a request opens only for them');
  }
  tx.run(SUPERSEDE_QUESTION, atParam); // none or one: the index allows one a chat
  expectChanges(tx.run(OPEN, kind, position, nonce, ownerId, atParam, expiresParam), 1, 'the request');
}

/**
 * The row a nonce names among the newest 200, or null: each of them is compared, without an early exit. An older question was
 * superseded long ago, and a tap is read before any limit, so its cost must not grow with the table (R6).
 */
function rowOf(r: Reader, nonce: string): Row | null {
  let match: Row | null = null;
  for (const row of r.all(ROWS)) {
    if (sameText(idCell(row, 'nonce'), nonce)) {
      match = row;
    }
  }
  return match;
}

const isOpen = (row: Row): boolean => msCellOrNull(row, 'confirmed_at') === null && msCellOrNull(row, 'finished_at') === null;

/** Which request a tap's nonce names, open or not (the loop's limit and the handler ask first); null: none. */
export function requestByNonce(r: Reader, nonce: string): { readonly kind: RequestKind; readonly open: boolean } | null {
  if (!isOwnId('nonce', nonce)) {
    throw bad('an own confirmation nonce');
  }
  const row = rowOf(r, nonce);
  return row === null ? null : Object.freeze({ kind: cellOneOf(row, 'kind', V5.kinds), open: isOpen(row) });
}

/** A request confirmed: its owner's row was written right before, and is the newest of all. */
function confirm(tx: Tx, atParam: bigint, id: number, auditId: number, coversTo: number | null, done: boolean): void {
  const covers = coversTo === null ? null : msParam(coversTo);
  const changes = tx.run(CONFIRM, atParam, covers, intParam(auditId), done ? atParam : null, done ? 'done' : null, intParam(id));
  expectChanges(changes, 1, 'confirming the request');
}

function confirmKill(tx: Tx, at: number, id: number): RequestUse {
  const auditId = appendOwnerAudit(tx, at, 'owner-telegram', 'owner:kill', { request: id });
  confirm(tx, msParam(at), id, auditId, null, true);
  const was = setKill(tx, at, 'telegram') ? 'set' : 'already-set';
  return Object.freeze({ kind: 'confirmed', request: 'kill', was });
}

function confirmPanic(tx: Tx, at: number, id: number): RequestUse {
  const held = required(tx.get(HELD), 'the held positions');
  const positions = intCell(held, 'n', 0, MAX_COUNT);
  const coversTo = Math.max(at, msCellOrNull(held, 'newest') ?? at);
  const auditId = appendOwnerAudit(tx, at, 'owner-telegram', 'owner:panic', { request: id });
  tx.run(SUPERSEDE_ORDERS, msParam(at)); // it covers every position an older order names
  confirm(tx, msParam(at), id, auditId, coversTo, positions === 0);
  return Object.freeze({ kind: 'confirmed', request: 'panic', positions });
}

function confirmSell(tx: Tx, at: number, id: number, positionId: string): RequestUse {
  const closed = intCell(required(tx.get(STILL_HELD, positionId), 'the position'), 'n', 0, 1) === 0;
  const auditId = appendOwnerAudit(tx, at, 'owner-telegram', 'owner:sell', { request: id });
  tx.run(SUPERSEDE_SELL, msParam(at), positionId); // a running /panic stays: it sells more, and faster
  confirm(tx, msParam(at), id, auditId, null, closed);
  return Object.freeze({ kind: 'confirmed', request: 'sell', positionId, closed });
}

function confirmUnpause(tx: Tx, at: number, id: number): RequestUse {
  if (!unpause(tx, at, 'owner-telegram')) {
    expectChanges(tx.run(CLOSE, msParam(at), 'cancelled', intParam(id)), 1, 'closing the request');
    return Object.freeze({ kind: 'not-paused' });
  }
  confirm(tx, msParam(at), id, newestAuditId(tx), null, true); // the one `owner:unpause` row stands for both
  return Object.freeze({ kind: 'confirmed', request: 'unpause' });
}

/**
 * A press of a stop request's button, with its whole effect, in the caller's one transaction. `ownerId` is the paired id the
 * tap was checked against. Unknown and already write nothing.
 */
export function useRequest(tx: Tx, at: number, ownerId: bigint, tap: Extract<OwnerUpdate, { kind: 'tap' }>): RequestUse {
  const atParam = msParam(at);
  const { nonce, choice } = tapParts(tap);
  const row = rowOf(tx, nonce);
  if (row === null) {
    return Object.freeze({ kind: 'unknown' });
  }
  const id = intCell(row, 'id', 1, MAX_AUDIT_ID);
  const request = cellOneOf(row, 'kind', V5.kinds);
  if (msCellOrNull(row, 'confirmed_at') !== null) {
    return Object.freeze({ kind: 'already', request });
  }
  if (msCellOrNull(row, 'finished_at') !== null) {
    return Object.freeze({ kind: 'expired', request });
  }
  const chat = BigInt(intCell(row, 'chat_id', 1, Number(V5.idMax)));
  const inTime = at >= msCell(row, 'created_at') && at < msCell(row, 'expires_at');
  if (!inTime || chat !== ownerId || readOwnerId(tx) !== chat) {
    expectChanges(tx.run(CLOSE, atParam, 'expired', intParam(id)), 1, 'closing the request');
    return Object.freeze({ kind: 'expired', request });
  }
  if (choice === 'cancel') {
    expectChanges(tx.run(CLOSE, atParam, 'cancelled', intParam(id)), 1, 'closing the request');
    return Object.freeze({ kind: 'cancelled', request });
  }
  switch (request) {
    case 'kill':
      return confirmKill(tx, at, id);
    case 'panic':
      return confirmPanic(tx, at, id);
    case 'sell':
      return confirmSell(tx, at, id, idCell(row, 'position_id'));
    case 'unpause':
      return confirmUnpause(tx, at, id);
  }
}

/** An open /resume pause question closed: a /set, /rollback or /resume question (P202) or a newer stop (R6) replaces it. How many: 0 or 1. */
export function supersedeUnpause(tx: Tx, at: number): number {
  return tx.run(SUPERSEDE_UNPAUSE, msParam(at));
}

/** How many /resume pause were confirmed at or after `since`: they count among the 3 changes in 10 minutes. */
export function confirmedUnpauses(r: Reader, since: number): number {
  return intCell(required(r.get(UNPAUSES, msParam(since)), 'the confirmed count'), 'n', 0, MAX_COUNT);
}
