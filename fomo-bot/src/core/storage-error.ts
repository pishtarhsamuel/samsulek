// The storage's one error class, in a file of its own and with no import (C125, PHASE3_DESIGN s.21.23): app/faults.ts sorts
// these errors, and the read-only shadow loads app/faults.ts, so the class may not bring the database with it.
// storage/sqlite.ts re-exports it: one class, whichever file it is taken from.

export type StorageErrorCode =
  | 'busy'
  | 'full'
  | 'io'
  | 'corrupt'
  | 'not-a-database'
  | 'readonly'
  | 'constraint'
  | 'async-in-transaction'
  | 'nested-transaction'
  | 'tx-closed'
  | 'tx-failed'
  | 'poisoned'
  | 'closed'
  | 'bad-param'
  | 'bad-cell'
  | 'bad-sql'
  | 'denied'
  | 'bad-option'
  | 'pragma'
  | 'foreign-file'
  | 'missing'
  | 'schema-edited'
  | 'schema-newer'
  | 'schema-broken'
  | 'row-missing' // a required row is absent: never replaced by a default (repositories, contract 1)
  | 'row-count' // a write changed another number of rows than it must
  | 'audit-broken' // the audit log's ids, links or hashes do not add up
  | 'other';

const MAX_DETAIL = 200;

/** Printable ASCII, at most 200 characters: a detail can travel into a log line or a Telegram reply. */
export function cleanDetail(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0); // a character outside the BMP starts with a surrogate: not printable
    if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else {
      out += code === 0x0a || code === 0x09 ? ' ' : '?';
    }
    if (out.length > MAX_DETAIL) {
      return `${out.slice(0, MAX_DETAIL - 3)}...`;
    }
  }
  return out;
}

/**
 * Every storage failure. `detail` is SQLite's own text (a constraint name, a RAISE message, "database
 * is locked") or a fixed sentence of this module, and `sqliteCode` is SQLite's extended result code.
 * The detail carries no bound or stored value only while two rules hold, because SQLite puts what it
 * evaluates into its text: every trigger's RAISE message is one quoted literal, and JSON paths are
 * written into the SQL, never bound (both to be checked over the migrations in step 6c; review O).
 * It must reach a log or Telegram only through the redactor (core/redact.ts, step 6c).
 */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly detail: string;
  readonly sqliteCode: number | null;

  constructor(code: StorageErrorCode, detail: string, sqliteCode: number | null = null) {
    const clean = cleanDetail(detail);
    super(`storage ${code}: ${clean}`);
    this.name = 'StorageError';
    this.code = code;
    this.detail = clean;
    this.sqliteCode = sqliteCode;
  }
}
