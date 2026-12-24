// Telegram's records as the bot reads and writes them (docs/ENGINE_DESIGN.md s.1.1, s.7, s.29, s.30; step 8g part 2).
// Only app/telegram-loop.ts and app/owner.ts may import this file at runtime (architecture rule); migration 3 holds a
// tripwire under each rule here.
// - The pairing claim: a claim (telegram/auth.ts pairClaimOf's PairClaim) is compared with the pending code's sha256
//   in constant time; within the code's ten minutes only (a claim outside them burns it); a wrong one counts, and the
//   fifth wrong try in total burns the code; a match writes the owner's `owner:pair` row from Telegram, stores the
//   sender's id and burns the code, in one transaction. The code's hash never leaves this file.
// - The update offset: stored as given (the loop stores it before it handles the batch), lower than before too.
// - The owner's confirmations: one opens for the paired owner's chat and one action with exactly its arguments, and
//   supersedes any open one; a checked tap (telegram/auth.ts checkOwner's OwnerUpdate) closes it once: its nonce is
//   compared in constant time with every open row, so no lookup by the nonce runs; confirmed only within its 60 s,
//   from the chat it was opened for, while that chat is still the paired owner; else expired.
// - The outbox: every text is checked again before it is stored (1 to 1,000 characters of printable ASCII and line
//   feeds, no secret, no address, no run of 32 or more lower-case hex but the body of a whole order or position id:
//   a seed's or a nonce's body never passes, bare or under another prefix); an alert of one code and
//   severity is counted into the one that waits, and after one is sent the next waits 10 minutes from that send; at
//   most 500 wait (beyond: the oldest of the least urgent is dropped as overflow); handed out most urgent first;
//   sent or dropped once. The prune deletes finished messages after 7 days and confirmations after a day.
// Every refusal leaves nothing written: the checks come before the first write.
import { hexOf } from '../core/encode.ts';
import { isOwnId } from '../core/ids.ts';
import { messageTextProblem } from '../core/redact.ts';
import { U64_MAX } from '../core/units.ts';
import type { OwnerUpdate, PairClaim } from '../telegram/auth.ts';
import { appendAuditRow } from './audit-chain.ts';
import { amountParam, codeCell, codeParam, hex64Cell, idCell, intCell, intParam, lamportsCell, msCell, msParam } from './codec.ts';
import { isConfigPath } from './config-tree.ts';
import { cellOneOf, expectChanges, oneOf, required, sameText, tapParts } from './repo-util.ts';
import { SCHEMA_V3_COPIES } from './schema-v3.ts';
import { StorageError, type Reader, type Row, type Tx } from './sqlite.ts';

const V3 = SCHEMA_V3_COPIES;
const DAY_MS = 86_400_000;

export const TELEGRAM_RULES = Object.freeze({
  /** After an alert is sent, the next of its code, severity and text waits this long from that send (s.7). */
  coalesceMs: 600_000,
  /** A run begins or ends: told each time, never held back by the last one (P289). */
  lifeCodes: Object.freeze(['bot-started', 'bot-stopped', 'bot-stopped-open', 'run-lock-lost', 'uncaught'] as const),
  /** Of these, what is no longer true once the next run starts. Why a run died stays: it is told then, before that start. */
  staleCodes: Object.freeze(['bot-started', 'bot-stopped', 'bot-stopped-open'] as const),
  /** At most this many messages wait (s.7). */
  maxQueued: 500,
  /** Sent and dropped messages are kept this long (s.7). */
  keepFinishedMs: 7 * DAY_MS,
  /** Confirmations are kept this long (each lives 60 s). */
  keepConfirmationsMs: DAY_MS,
});

const ID_MAX = Number(V3.idMax);
const bad = (want: string): StorageError => new StorageError('bad-param', `expected ${want}`);

function personParam(v: unknown, what: string): bigint {
  if (typeof v !== 'bigint' || v < 1n || v > V3.idMax) {
    throw bad(`${what}: a person's id, 1 to 2^42 - 1`);
  }
  return v;
}

/** A nullable person id cell (owner_id, chat_id). */
function personCellOrNull(r: Row, col: string): bigint | null {
  return Object.hasOwn(r, col) && r[col] === null ? null : BigInt(intCell(r, col, 1, ID_MAX));
}

// ---------------------------------------------------------------- the paired owner and the pairing claim

export interface PairingView {
  readonly ownerId: bigint | null;
  readonly pairedAt: number | null;
  /** The pending code, without its hash; null when none. */
  readonly code: { readonly issuedAt: number; readonly expiresAt: number; readonly wrongTries: number } | null;
}

const READ_AUTH = 'SELECT owner_id, paired_at, code_hash, code_issued_at, code_expires_at, code_tries FROM telegram_auth WHERE id = 1';

interface AuthRow {
  readonly view: PairingView;
  readonly codeHash: string | null;
}

function authRow(r: Reader): AuthRow {
  const row = required(r.get(READ_AUTH), 'the Telegram owner row');
  const ownerId = personCellOrNull(row, 'owner_id');
  const pairedAt = ownerId === null ? null : msCell(row, 'paired_at');
  const codeHash = row['code_hash'] === null ? null : hex64Cell(row, 'code_hash');
  const code =
    codeHash === null
      ? null
      : Object.freeze({ issuedAt: msCell(row, 'code_issued_at'), expiresAt: msCell(row, 'code_expires_at'), wrongTries: intCell(row, 'code_tries', 0, V3.pairTries - 1) });
  return { view: Object.freeze({ ownerId, pairedAt, code }), codeHash };
}

/** Who is paired, and the pending code's times and tries (never its hash). */
export function readPairing(r: Reader): PairingView {
  return authRow(r).view;
}

/** The paired owner's id, or null before pairing. */
export function readOwnerId(r: Reader): bigint | null {
  return authRow(r).view.ownerId;
}

export type PairOutcome =
  | { readonly kind: 'paired'; readonly repair: boolean; readonly previousOwner: bigint | null }
  | { readonly kind: 'wrong'; readonly triesLeft: number }
  | { readonly kind: 'burned' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'no-code' };

const BURN = 'UPDATE telegram_auth SET code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1';
const COUNT_TRY = 'UPDATE telegram_auth SET code_tries = ?, updated_at = ? WHERE id = 1';
const PAIR =
  'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1';

/** The claim's two parts, each read once: what is checked is what is used. */
function claimParts(claim: unknown): { readonly fromId: bigint; readonly codeHex: string } {
  if (typeof claim !== 'object' || claim === null) {
    throw bad('a pairing claim');
  }
  const c = claim as { readonly kind?: unknown; readonly fromId?: unknown; readonly codeHash?: unknown };
  if (c.kind !== 'pair') {
    throw bad('a pairing claim');
  }
  const fromId = personParam(c.fromId, 'the claim\'s sender');
  const hash = c.codeHash;
  if (!(hash instanceof Uint8Array) || hash.length !== 32) {
    throw bad('the sha256 of a pairing code: 32 bytes');
  }
  return { fromId, codeHex: hexOf(hash) };
}

/** `/pair CODE` before (or, with a new code from the server, instead of) the paired owner (s.7). */
export function claimPairing(tx: Tx, at: number, claim: PairClaim): PairOutcome {
  const atParam = msParam(at);
  const { fromId, codeHex } = claimParts(claim);
  const { view, codeHash } = authRow(tx);
  if (view.code === null || codeHash === null) {
    return Object.freeze({ kind: 'no-code' });
  }
  if (at < view.code.issuedAt || at >= view.code.expiresAt) {
    expectChanges(tx.run(BURN, atParam), 1, 'burning an expired pairing code');
    return Object.freeze({ kind: 'expired' });
  }
  if (!sameText(codeHash, codeHex)) {
    const tries = view.code.wrongTries + 1;
    if (tries >= V3.pairTries) {
      expectChanges(tx.run(BURN, atParam), 1, 'burning the pairing code');
      return Object.freeze({ kind: 'burned' });
    }
    expectChanges(tx.run(COUNT_TRY, intParam(tries), atParam), 1, 'a wrong pairing try');
    return Object.freeze({ kind: 'wrong', triesLeft: V3.pairTries - tries });
  }
  const previousOwner = view.ownerId;
  const repair = previousOwner !== null;
  appendAuditRow(tx, at, 'owner-telegram', 'owner:pair', { repair });
  expectChanges(tx.run(PAIR, fromId, atParam, atParam), 1, 'the paired owner');
  return Object.freeze({ kind: 'paired', repair, previousOwner });
}

// ---------------------------------------------------------------- the update offset

const READ_OFFSET = 'SELECT next_offset FROM telegram_offset WHERE id = 1';
const STORE_OFFSET = 'UPDATE telegram_offset SET next_offset = ?, updated_at = ? WHERE id = 1';

/** The next getUpdates offset, or null before the first batch. */
export function readOffset(r: Reader): number | null {
  const row = required(r.get(READ_OFFSET), 'the Telegram offset row');
  return row['next_offset'] === null ? null : intCell(row, 'next_offset', 0, V3.maxOffset);
}

/** Stores the batch's next offset (s.29 item 3: stored before the batch is handled, lower than before too). */
export function storeOffset(tx: Tx, at: number, next: number): void {
  const atParam = msParam(at);
  if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0 || next > V3.maxOffset) {
    throw bad(`an update offset from 0 to ${V3.maxOffset}`);
  }
  expectChanges(tx.run(STORE_OFFSET, intParam(next), atParam), 1, 'the update offset');
}

// ---------------------------------------------------------------- the owner's confirmations

/** What a confirmation stands for: exactly one action with its arguments (s.7: /set, /rollback, /resume). */
export type ConfirmAction =
  | { readonly kind: 'set'; readonly path: string; readonly value: bigint }
  | { readonly kind: 'rollback' }
  | { readonly kind: 'resume'; readonly which: 'peak' | 'streak' };

export type ConfirmUse =
  | { readonly kind: 'confirmed'; readonly action: ConfirmAction }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'unknown' };

/** The action's columns (path, value, which), each part read once. */
function actionParams(action: unknown): readonly [string, string | null, string | null, string | null] {
  if (typeof action !== 'object' || action === null) {
    throw bad('a confirmed action');
  }
  const a = action as { readonly kind?: unknown; readonly path?: unknown; readonly value?: unknown; readonly which?: unknown };
  const kind = oneOf(a.kind, V3.confirmActions, 'a confirmed action (set, rollback or resume)');
  if (kind === 'set') {
    const path = a.path;
    const value = a.value;
    if (!isConfigPath(path) || typeof value !== 'bigint' || value < 0n || value > U64_MAX) {
      throw bad('a set of a tunable by its name to a whole number of at least 0');
    }
    return [kind, path, amountParam(value), null];
  }
  if (kind === 'resume') {
    return [kind, null, null, oneOf(a.which, V3.resumes, 'peak or streak')];
  }
  return [kind, null, null, null];
}

function actionOf(row: Row): ConfirmAction {
  const kind = cellOneOf(row, 'action', V3.confirmActions);
  if (kind === 'set') {
    const path = row['path'];
    if (!isConfigPath(path)) {
      throw new StorageError('bad-cell', 'column path does not hold a tunable\'s name');
    }
    return Object.freeze({ kind, path, value: lamportsCell(row, 'value') });
  }
  if (kind === 'resume') {
    return Object.freeze({ kind, which: cellOneOf(row, 'which', V3.resumes) });
  }
  return Object.freeze({ kind });
}

const SUPERSEDE = "UPDATE confirmations SET closed_at = ?, outcome = 'superseded' WHERE closed_at IS NULL";
const OPEN =
  'INSERT INTO confirmations (nonce, chat_id, action, path, value, which, created_at, expires_at, closed_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)';
const OPEN_ROWS = 'SELECT nonce, chat_id, action, path, value, which, created_at, expires_at FROM confirmations WHERE closed_at IS NULL';
const OPEN_COUNT = 'SELECT count(*) AS n FROM confirmations WHERE closed_at IS NULL';
const CLOSE = 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = ? AND closed_at IS NULL';
const CONFIRMED_SINCE = "SELECT count(*) AS n FROM confirmations WHERE outcome = 'confirmed' AND closed_at >= ?";

/**
 * Opens a confirmation for the paired owner's chat (`ownerId` must be the paired id) and one action, under its own
 * nonce (core/rng.ts, through the secret filter), and supersedes any open one.
 */
export function openConfirmation(tx: Tx, at: number, ownerId: bigint, nonce: string, action: ConfirmAction): void {
  const atParam = msParam(at);
  const expiresParam = msParam(at + V3.confirmMs);
  const chat = personParam(ownerId, 'the owner');
  if (!isOwnId('nonce', nonce)) {
    throw bad('an own confirmation nonce');
  }
  const [kind, path, value, which] = actionParams(action);
  if (readOwnerId(tx) !== chat) {
    throw bad('the paired owner: a confirmation opens only for them');
  }
  const open = intCell(required(tx.get(OPEN_COUNT), 'the open confirmations'), 'n', 0, Number.MAX_SAFE_INTEGER);
  expectChanges(tx.run(SUPERSEDE, atParam), open, 'superseding the open confirmations');
  expectChanges(tx.run(OPEN, nonce, chat, kind, path, value, which, atParam, expiresParam), 1, 'the confirmation');
}

/** The open confirmation closed, if any: a /resume pause question replaces it (PHASE3_DESIGN s.24.19, P202). How many: 0 or 1. */
export function supersedeConfirmations(tx: Tx, at: number): number {
  return tx.run(SUPERSEDE, msParam(at));
}

/**
 * A press of the owner's button (s.7, s.22.2 8g): closes the open confirmation its nonce names, once. `ownerId` is
 * the paired id the tap was checked against. Unknown (nothing written) when no open confirmation has the nonce.
 */
export function useConfirmation(tx: Tx, at: number, ownerId: bigint, tap: Extract<OwnerUpdate, { kind: 'tap' }>): ConfirmUse {
  const atParam = msParam(at);
  const chat = personParam(ownerId, 'the owner');
  const { nonce, choice } = tapParts(tap);
  let match: Row | null = null;
  for (const row of tx.all(OPEN_ROWS)) {
    const stored = idCell(row, 'nonce');
    if (sameText(stored, nonce)) {
      match = row; // no early exit: every open row is compared
    }
  }
  if (match === null) {
    return Object.freeze({ kind: 'unknown' });
  }
  const rowChat = personCellOrNull(match, 'chat_id');
  const createdAt = msCell(match, 'created_at');
  const expiresAt = msCell(match, 'expires_at');
  const action = actionOf(match);
  const inTime = at >= createdAt && at < expiresAt;
  const forOwner = rowChat === chat && readOwnerId(tx) === chat;
  if (!inTime || !forOwner) {
    expectChanges(tx.run(CLOSE, atParam, 'expired', nonce), 1, 'closing the confirmation');
    return Object.freeze({ kind: 'expired' });
  }
  if (choice === 'cancel') {
    expectChanges(tx.run(CLOSE, atParam, 'cancelled', nonce), 1, 'closing the confirmation');
    return Object.freeze({ kind: 'cancelled' });
  }
  expectChanges(tx.run(CLOSE, atParam, 'confirmed', nonce), 1, 'closing the confirmation');
  return Object.freeze({ kind: 'confirmed', action });
}

/** How many confirmations were confirmed at or after `since` (s.7: 3 confirmed actions per 10 minutes). */
export function confirmedSince(r: Reader, since: number): number {
  return intCell(required(r.get(CONFIRMED_SINCE, msParam(since)), 'the confirmed count'), 'n', 0, Number.MAX_SAFE_INTEGER);
}

// ---------------------------------------------------------------- the outbox

export type Severity = (typeof V3.severities)[number];

export interface AlertText {
  readonly code: string;
  readonly severity: Severity;
  readonly text: string;
}

export interface ReplyText {
  readonly code: string;
  readonly text: string;
  /** The open confirmation whose two buttons the reply carries, or null. */
  readonly confirmNonce: string | null;
}

export interface OutboxRow {
  readonly id: number;
  readonly kind: 'reply' | 'alert';
  readonly severity: Severity | null;
  readonly code: string;
  readonly text: string;
  readonly count: number;
  readonly confirmNonce: string | null;
}

const TEXT = /^[\x20-\x7e\n]+$/;

/** A message's text, checked again here with the shared rule (core/redact.ts; s.7, s.28.2): never repeated in an error. */
function textParam(v: unknown): string {
  if (typeof v !== 'string' || v.length > V3.maxText || !TEXT.test(v)) {
    throw bad(`a message text of 1 to ${V3.maxText} characters of printable ASCII and line feeds`);
  }
  if (messageTextProblem(v) !== null) {
    throw bad('a message text without a secret, an address or a 32-hex run but an order or position id');
  }
  return v;
}

function textCell(r: Row, col: string): string {
  const v = Object.hasOwn(r, col) ? r[col] : undefined;
  if (typeof v !== 'string' || v.length > V3.maxText || !TEXT.test(v)) {
    throw new StorageError('bad-cell', `column ${col} does not hold a message text`);
  }
  return v;
}

function nonceCellOrNull(r: Row, col: string): string | null {
  if (Object.hasOwn(r, col) && r[col] === null) {
    return null;
  }
  const v = idCell(r, col);
  if (!isOwnId('nonce', v)) {
    throw new StorageError('bad-cell', `column ${col} does not hold an own nonce`);
  }
  return v;
}

const QUEUED_COUNT = 'SELECT count(*) AS n FROM outbox WHERE sent_at IS NULL AND dropped_at IS NULL';
// the least urgent first: info, then replies (stale after a long wait), warn, bug, fatal; the oldest of them
const LEAST_URGENT =
  "SELECT id FROM outbox WHERE sent_at IS NULL AND dropped_at IS NULL ORDER BY CASE WHEN severity = 'info' THEN 0 WHEN kind = 'reply' THEN 1 WHEN severity = 'warn' THEN 2 WHEN severity = 'bug' THEN 3 ELSE 4 END, id LIMIT 1";
const DROP = 'UPDATE outbox SET dropped_at = ?, drop_reason = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL';
const WAITING_ALERT =
  "SELECT id, count FROM outbox WHERE kind = 'alert' AND code = ? AND severity = ? AND text = ? AND sent_at IS NULL AND dropped_at IS NULL ORDER BY id DESC LIMIT 1";
const COUNT_UP = 'UPDATE outbox SET count = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL';
const LAST_SENT = "SELECT max(sent_at) AS at FROM outbox WHERE kind = 'alert' AND code = ? AND severity = ? AND text = ? AND sent_at IS NOT NULL";
const INSERT =
  'INSERT INTO outbox (kind, severity, code, text, count, confirm_nonce, created_at, send_after, updated_at, sent_at, dropped_at, drop_reason) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, NULL, NULL)';
const CONFIRMATION_OPEN =
  'SELECT (SELECT count(*) FROM confirmations WHERE nonce = ? AND closed_at IS NULL) + (SELECT count(*) FROM owner_requests WHERE nonce = ? AND confirmed_at IS NULL AND finished_at IS NULL) AS n';

/** Room for one more: at most maxQueued wait, so the oldest of the least urgent is dropped as overflow. */
function makeRoom(tx: Tx, atParam: bigint): void {
  const queued = intCell(required(tx.get(QUEUED_COUNT), 'the queued count'), 'n', 0, Number.MAX_SAFE_INTEGER);
  for (let i = queued; i >= TELEGRAM_RULES.maxQueued; i -= 1) {
    const oldest = intCell(required(tx.get(LEAST_URGENT), 'the least urgent message'), 'id', 1, Number.MAX_SAFE_INTEGER);
    expectChanges(tx.run(DROP, atParam, 'overflow', intParam(oldest)), 1, 'dropping a message as overflow');
  }
}

/** An alert, coalesced into the waiting one with its code, severity and text (so two positions are two messages), or queued (s.7). */
export function queueAlert(tx: Tx, at: number, alert: AlertText): 'queued' | 'coalesced' {
  const atParam = msParam(at);
  if (typeof alert !== 'object' || alert === null) {
    throw bad('an alert');
  }
  const { code: rawCode, severity: rawSeverity, text: rawText } = alert;
  const code = codeParam(rawCode);
  const severity = oneOf(rawSeverity, V3.severities, 'a severity (info, warn, bug or fatal)');
  const text = textParam(rawText);
  const waiting = tx.get(WAITING_ALERT, code, severity, text);
  if (waiting !== undefined) {
    const id = intCell(waiting, 'id', 1, Number.MAX_SAFE_INTEGER);
    const next = Math.min(intCell(waiting, 'count', 1, V3.maxCount) + 1, V3.maxCount);
    expectChanges(tx.run(COUNT_UP, intParam(next), atParam, intParam(id)), 1, 'counting an alert');
    return 'coalesced';
  }
  const last = required(tx.get(LAST_SENT, code, severity, text), 'the last send');
  const lastSent = last['at'] === null ? null : msCell(last, 'at');
  const sendAfter = lastSent === null || TELEGRAM_RULES.lifeCodes.some((c) => c === code) ? at : Math.max(at, lastSent + TELEGRAM_RULES.coalesceMs);
  const sendAfterParam = msParam(sendAfter);
  makeRoom(tx, atParam);
  expectChanges(tx.run(INSERT, 'alert', severity, code, text, null, atParam, sendAfterParam, atParam), 1, 'the alert');
  return 'queued';
}

const DROP_OLD_LIFE =
  "UPDATE outbox SET dropped_at = ?, drop_reason = 'overflow' WHERE kind = 'alert' AND code IN (?, ?, ?) AND sent_at IS NULL AND dropped_at IS NULL";

/** Drops what an earlier run still wanted to say about its own begin and end: it is no longer true (P289). How many. */
export function dropOldLife(tx: Tx, at: number): number {
  return tx.run(DROP_OLD_LIFE, msParam(at), ...TELEGRAM_RULES.staleCodes);
}

/** A reply to the owner's command, due now, never coalesced; it may carry the buttons of an open confirmation or stop request. */
export function queueReply(tx: Tx, at: number, reply: ReplyText): void {
  const atParam = msParam(at);
  if (typeof reply !== 'object' || reply === null) {
    throw bad('a reply');
  }
  const { code: rawCode, text: rawText, confirmNonce } = reply;
  const code = codeParam(rawCode);
  const text = textParam(rawText);
  if (confirmNonce !== null) {
    if (!isOwnId('nonce', confirmNonce)) {
      throw bad('an own confirmation nonce, or null');
    }
    if (intCell(required(tx.get(CONFIRMATION_OPEN, confirmNonce, confirmNonce), 'the confirmation'), 'n', 0, 1) !== 1) {
      throw bad('the nonce of an open confirmation');
    }
  }
  makeRoom(tx, atParam);
  expectChanges(tx.run(INSERT, 'reply', null, code, text, confirmNonce, atParam, atParam, atParam), 1, 'the reply');
}

// fatal first, then replies (the owner waits for them), then bug, warn, info; each in order
const NEXT =
  "SELECT id, kind, severity, code, text, count, confirm_nonce FROM outbox WHERE sent_at IS NULL AND dropped_at IS NULL AND send_after <= ? ORDER BY CASE WHEN severity = 'fatal' THEN 0 WHEN kind = 'reply' THEN 1 WHEN severity = 'bug' THEN 2 WHEN severity = 'warn' THEN 3 ELSE 4 END, id LIMIT 1";

/** The most urgent message due at `at`, or null. */
export function nextToSend(r: Reader, at: number): OutboxRow | null {
  const row = r.get(NEXT, msParam(at));
  if (row === undefined) {
    return null;
  }
  const kind = cellOneOf(row, 'kind', V3.outboxKinds);
  return Object.freeze({
    id: intCell(row, 'id', 1, Number.MAX_SAFE_INTEGER),
    kind,
    severity: kind === 'alert' ? cellOneOf(row, 'severity', V3.severities) : null,
    code: codeCell(row, 'code'),
    text: textCell(row, 'text'),
    count: intCell(row, 'count', 1, V3.maxCount),
    confirmNonce: nonceCellOrNull(row, 'confirm_nonce'),
  });
}

const SENT = 'UPDATE outbox SET sent_at = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL';

function messageId(id: unknown): bigint {
  const n = intParam(id as number); // a safe whole number, or bad-param
  if (n < 1n) {
    throw bad('a message id');
  }
  return n;
}

/** Telegram took the message; refused (row-count) when it is not waiting. */
export function markSent(tx: Tx, at: number, id: number): void {
  const atParam = msParam(at);
  expectChanges(tx.run(SENT, atParam, messageId(id)), 1, 'marking a message sent');
}

/** Telegram refused the message (400): dropped, never retried (s.29 item 6); refused when it is not waiting. */
export function markRejected(tx: Tx, at: number, id: number): void {
  const atParam = msParam(at);
  expectChanges(tx.run(DROP, atParam, 'rejected', messageId(id)), 1, 'dropping a rejected message');
}

/**
 * A question whose confirmation is no longer open is dropped as overflow, and true; an open one stays, and false. Refused
 * (row-count) when the message is not waiting.
 */
export function dropClosedQuestion(tx: Tx, at: number, id: number, nonce: string): boolean {
  const atParam = msParam(at);
  const message = messageId(id);
  if (!isOwnId('nonce', nonce)) {
    throw bad('an own confirmation nonce');
  }
  if (intCell(required(tx.get(CONFIRMATION_OPEN, nonce, nonce), 'the confirmation'), 'n', 0, 1) === 1) {
    return false;
  }
  expectChanges(tx.run(DROP, atParam, 'overflow', message), 1, 'dropping a closed question');
  return true;
}

const COUNTS =
  "SELECT count(*) FILTER (WHERE sent_at IS NULL AND dropped_at IS NULL) AS queued, count(*) FILTER (WHERE drop_reason = 'overflow') AS overflow, count(*) FILTER (WHERE drop_reason = 'rejected') AS rejected FROM outbox";

/** What waits, and what was dropped (among the kept rows): for /status and the report. */
export function readOutboxCounts(r: Reader): { readonly queued: number; readonly overflow: number; readonly rejected: number } {
  const row = required(r.get(COUNTS), 'the outbox counts');
  const n = (col: string): number => intCell(row, col, 0, Number.MAX_SAFE_INTEGER);
  return Object.freeze({ queued: n('queued'), overflow: n('overflow'), rejected: n('rejected') });
}

// ---------------------------------------------------------------- the prune

const PRUNE_SENT = 'DELETE FROM outbox WHERE sent_at < ?';
const PRUNE_DROPPED = 'DELETE FROM outbox WHERE dropped_at < ?';
const PRUNE_CONFIRMATIONS = 'DELETE FROM confirmations WHERE created_at < ?';

/** Finished messages older than 7 days and confirmations older than a day; a queued message is never deleted. */
export function pruneTelegram(tx: Tx, at: number): { readonly outbox: number; readonly confirmations: number } {
  msParam(at);
  const finished = msParam(Math.max(0, at - TELEGRAM_RULES.keepFinishedMs));
  const confirmations = msParam(Math.max(0, at - TELEGRAM_RULES.keepConfirmationsMs));
  const outbox = tx.run(PRUNE_SENT, finished) + tx.run(PRUNE_DROPPED, finished);
  return Object.freeze({ outbox, confirmations: tx.run(PRUNE_CONFIRMATIONS, confirmations) });
}
