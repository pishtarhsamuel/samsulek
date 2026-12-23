// Shared by the tests of migration 5 and of its two repositories (docs/PHASE3_DESIGN.md s.24.19; step 3k-2): a migrated
// database with its raw connection beside the bot's own handle, the paired owner, audit rows, positions of any status, and
// owner_requests rows, all by plain SQL. Every id is made up here. Written before src/storage/schema-v5.ts.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../../src/storage/migrations.ts';
import { wrapConnection, type Db } from '../../../src/storage/sqlite.ts';
import { RAW_OPTIONS, TEST_NOW } from './helpers.ts';

export const T = TEST_NOW;
export const OWNER = 4_242n;
export const OTHER = 4_243n;
const hex32 = (n: number): string => n.toString(16).padStart(32, '0');
export const nonceOf = (n: number): string => `cf_${hex32(n)}`;
export const positionOf = (n: number): string => `ps_${hex32(n)}`;
export type Kind = 'kill' | 'panic' | 'sell' | 'unpause';
export const KINDS: readonly Kind[] = ['kill', 'panic', 'sell', 'unpause'];

/** What SQLite says a refusal is: a trigger's RAISE, a CHECK, a unique index, a foreign key. */
export const BY = Object.freeze({ trigger: 1_811, check: 275, unique: 2_067, foreign: 787 });

type Param = string | number | bigint | null;

/** A database whose rows the test writes and reads by plain SQL. */
export interface SqlWorld {
  /** The bot's own handle. */
  readonly db: Db;
  readonly run: (text: string, ...p: Param[]) => number;
}
export interface RawWorld extends SqlWorld {
  /** The connection under it, without an authorizer: it may also DROP. */
  readonly raw: DatabaseSync;
}

/** Runs fn on a fresh database at the last version, in memory, its plain SQL on the raw connection. */
export function withRaw<R>(fn: (w: RawWorld) => R): R {
  const raw = new DatabaseSync(':memory:', { ...RAW_OPTIONS });
  const db = wrapConnection(raw as unknown as Parameters<typeof wrapConnection>[0], ':memory:', false);
  try {
    migrate(db, { now: () => TEST_NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
    raw.setAuthorizer(null);
    return fn({ raw, db, run: (text, ...p) => Number(raw.prepare(text).run(...p).changes) });
  } finally {
    db.close();
  }
}

/** The same rows by plain SQL through the bot's own handle, one transaction each: for the repositories' tests. */
export const overDb = (db: Db): SqlWorld => ({ db, run: (text, ...p) => db.transaction((tx) => tx.run(text, ...p.map((v) => (typeof v === 'number' ? BigInt(v) : v)))) });

export const sql = (w: SqlWorld, text: string, ...p: Param[]): number => w.run(text, ...p);
export const one = (w: SqlWorld, text: string, ...p: (string | bigint)[]): Record<string, unknown> => ({ ...w.db.get(text, ...p) });

/** Runs fn and gives it back undone: what a statement does alone, without what it leaves behind. */
export function undone<R>(w: RawWorld, fn: () => R): R {
  w.raw.exec('SAVEPOINT try');
  try {
    return fn();
  } finally {
    w.raw.exec('ROLLBACK TO try');
    w.raw.exec('RELEASE try');
  }
}

/** The refusal fn meets, by SQLite's own extended code, or null when it passes. */
export function refusalOf(fn: () => unknown): { readonly by: number; readonly message: string } | null {
  try {
    fn();
    return null;
  } catch (e) {
    const { errcode } = e as { readonly errcode?: unknown };
    if (typeof errcode !== 'number') {
      throw e;
    }
    return { by: errcode, message: (e as Error).message };
  }
}

// ---------------------------------------------------------------- audit rows and the paired owner

let hashSeq = 0x50_0000;

/** One audit row by plain SQL, linked to the last one; its id. */
export function audit(w: SqlWorld, action: string, actor = action.startsWith('owner:') ? 'owner-telegram' : action.startsWith('server:') ? 'owner-server' : 'engine', at = T): bigint {
  const last = one(w, 'SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const id = ((last['id'] as bigint | undefined) ?? 0n) + 1n;
  hashSeq += 1;
  sql(w, "INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, '{}', ?, ?)", id, at, actor, action, String(last['hash'] ?? '0'.repeat(64)), hashSeq.toString(16).padStart(64, '0'));
  return id;
}

export function pair(w: SqlWorld, owner = OWNER, at = T - 10_000): void {
  const id = audit(w, 'server:pair-code');
  sql(w, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1', 'c'.repeat(64), at, at + 600_000, id, at);
  audit(w, 'owner:pair');
  sql(w, 'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1', owner, at + 1, at + 1);
}

// ---------------------------------------------------------------- positions

export type Status = 'opening' | 'open' | 'exiting' | 'closed' | 'stuck';

/** A paper position (or a live one), moved to its status by plain SQL; its mint is as made up as its id. */
export function position(w: SqlWorld, n: number, status: Status = 'open', openedAt = T - 5_000, mode: 'paper' | 'live' = 'paper'): string {
  const id = positionOf(n);
  sql(
    w,
    "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'momentum', ?, 'opening', ?, '50000000', '400000', ?)",
    id,
    `${'Coin'.repeat(8)}${String(n).padStart(4, '1')}`,
    mode,
    openedAt,
    openedAt,
  );
  if (status !== 'opening') {
    move(w, n, status);
  }
  return id;
}

export function move(w: SqlWorld, n: number, status: Status, at = T): void {
  const changed =
    status === 'closed'
      ? sql(w, "UPDATE positions SET status = 'closed', closed_at = ?, max_spend = NULL, updated_at = ? WHERE id = ?", at, at, positionOf(n))
      : sql(w, 'UPDATE positions SET status = ?, max_spend = NULL, updated_at = ? WHERE id = ?', status, at, positionOf(n));
  assert.equal(changed, 1);
}

// ---------------------------------------------------------------- owner_requests rows

export interface RequestRow {
  readonly id: bigint | number | null;
  readonly kind: string;
  readonly position_id: string | null;
  readonly nonce: string;
  readonly chat_id: bigint | number;
  readonly created_at: number;
  readonly expires_at: number;
  readonly confirmed_at: number | null;
  readonly covers_to: number | null;
  readonly audit_id: bigint | number | null;
  readonly finished_at: number | null;
  readonly outcome: string | null;
}
export const COLUMNS = ['id', 'kind', 'position_id', 'nonce', 'chat_id', 'created_at', 'expires_at', 'confirmed_at', 'covers_to', 'audit_id', 'finished_at', 'outcome'] as const;

/** An open question of this kind (a sell: of position 1), with whatever fields the test sets otherwise. */
export function question(n: number, kind: Kind = 'kill', more: Partial<RequestRow> = {}): RequestRow {
  const created = more.created_at ?? T;
  return {
    id: n,
    kind,
    position_id: kind === 'sell' ? positionOf(1) : null,
    nonce: nonceOf(n),
    chat_id: OWNER,
    created_at: created,
    expires_at: created + 60_000,
    confirmed_at: null,
    covers_to: null,
    audit_id: null,
    finished_at: null,
    outcome: null,
    ...more,
  };
}

export const insert = (w: SqlWorld, r: RequestRow): number => sql(w, `INSERT INTO owner_requests (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`, ...COLUMNS.map((c) => r[c]));

export type Sets = Partial<Record<(typeof COLUMNS)[number], string | number | bigint | null>>;
export function update(w: SqlWorld, n: number, sets: Sets): number {
  const names = Object.keys(sets) as (keyof Sets)[];
  return sql(w, `UPDATE owner_requests SET ${names.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...names.map((c) => sets[c] ?? null), n);
}

/** What a confirm writes for a kind, by the audit row it names: a kill or an unpause is done at once. */
export function confirmSets(kind: Kind, auditId: bigint | number, at = T + 1_000, more: Sets = {}): Sets {
  return {
    confirmed_at: at,
    audit_id: auditId,
    ...(kind === 'panic' ? { covers_to: at } : {}),
    ...(kind === 'kill' || kind === 'unpause' ? { finished_at: at, outcome: 'done' } : {}),
    ...more,
  };
}

/** Opens a question and confirms it, right after its own owner row. */
export function confirmed(w: SqlWorld, n: number, kind: Kind, more: Partial<RequestRow> = {}, sets: Sets = {}): void {
  const row = question(n, kind, more);
  insert(w, row);
  assert.equal(update(w, n, confirmSets(kind, audit(w, `owner:${kind}`), row.created_at + 1_000, sets)), 1);
}

export const rowOf = (w: SqlWorld, n: number): RequestRow => {
  const r = one(w, `SELECT ${COLUMNS.join(', ')} FROM owner_requests WHERE id = ?`, BigInt(n));
  const plain = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' && k !== 'chat_id' ? Number(v) : v]));
  return plain as unknown as RequestRow;
};
export const rows = (w: SqlWorld): RequestRow[] => w.db.all('SELECT id FROM owner_requests ORDER BY id').map((r) => rowOf(w, Number(r['id'])));
