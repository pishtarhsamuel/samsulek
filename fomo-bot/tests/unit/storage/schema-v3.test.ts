// Migration 3, Telegram's records (docs/ENGINE_DESIGN.md s.1.1, s.7, s.29, s.30; step 8g part 2): the paired owner
// and the pairing code (as its sha256 only), the update offset, the owner's confirmations and the outbox. New tables,
// an index, two rows and triggers only, never an ALTER, its SQL pinned. The tripwires under the code's own checks:
// the owner changes only right after the owner's own `owner:pair` row, with a live code burned in the same write; a
// code is set only right after the server's `server:pair-code` row; five wrong tries burn it; a confirmation opens
// only for the paired owner, closes once, and is confirmed only within its 60 seconds; a queued message is sent or
// dropped, then final. Raw SQL through the wrapper, as the migration 1 and 2 tests do. Written before
// src/storage/schema-v3.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { MIGRATIONS, migrate, migrateWith } from '../../../src/storage/migrations.ts';
import { SCHEMA_V1 } from '../../../src/storage/schema-v1.ts';
import { SCHEMA_V2 } from '../../../src/storage/schema-v2.ts';
import { SCHEMA_V3, SCHEMA_V3_COPIES } from '../../../src/storage/schema-v3.ts';
import { ID_BOUND, MAX_UPDATE_ID } from '../../../src/telegram/updates.ts';
import { MAX_TEXT_CHARS } from '../../../src/telegram/transport.ts';
import { MESSAGE_MAX_CHARS } from '../../../src/core/redact.ts';
import { PAIR_CODE_CHARS } from '../../../src/telegram/auth.ts';
import type { Db, SqlParam, Tx } from '../../../src/storage/sqlite.ts';
import { count, fileDb, memDb, rawDb, removeDir, storageError, tempDir } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 1, 12);
const T = BigInt(NOW);
const HEX = (n: number): string => n.toString(16).padStart(64, '0');
const NONCE = (n: number): string => `cf_${n.toString(16).padStart(32, '0')}`;
const MAX_ID = ID_BOUND - 1n;
const CODE_MS = 600_000n;
const CONFIRM_MS = 60_000n;

function fresh(): Db {
  const db = memDb();
  migrate(db, { now: () => NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
  return db;
}

function withFresh(fn: (db: Db) => void): void {
  const db = fresh();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const write = (db: Db, sql: string, ...params: SqlParam[]): number => db.transaction((tx) => tx.run(sql, ...params));

function refused(db: Db, message: RegExp | null, sql: string, ...params: SqlParam[]): void {
  const e = storageError(() => write(db, sql, ...params), 'constraint');
  if (message !== null) {
    assert.match(e.detail, message);
  }
}

// ---------------------------------------------------------------- audit rows (as the migration 1 and 2 tests write them)

const GENESIS = '0'.repeat(64);
const INSERT_AUDIT = 'INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)';
const NEXT_AUDIT = 'SELECT coalesce(max(id), 0) + 1 AS id, coalesce((SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1), ?) AS prev FROM audit_log';
const actorOf = (action: string): string => (action.startsWith('server:') ? 'owner-server' : action.startsWith('owner:') ? 'owner-telegram' : action.startsWith('ai:') ? 'ai' : 'engine');
let hashSeq = 0;
function auditTx(tx: Tx, action: string, actor = actorOf(action)): number {
  const next = tx.get(NEXT_AUDIT, GENESIS);
  hashSeq += 1;
  return tx.run(INSERT_AUDIT, next?.['id'] as bigint, T, actor, action, '{}', String(next?.['prev']), HEX(0x30_0000 + hashSeq));
}
const audit = (db: Db, action: string, actor = actorOf(action)): number => db.transaction((tx) => auditTx(tx, action, actor));

// ---------------------------------------------------------------- the owner and the pairing code

const AUTH = (db: Db): Record<string, unknown> => ({ ...db.get('SELECT owner_id, paired_at, code_hash, code_issued_at, code_expires_at, code_tries FROM telegram_auth WHERE id = 1') });
const SET_CODE = 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1';
const newestId = (r: Db | Tx): bigint => r.get('SELECT coalesce(max(id), 0) AS id FROM audit_log')?.['id'] as bigint;
const BURN = 'UPDATE telegram_auth SET code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1';
const TRY = 'UPDATE telegram_auth SET code_tries = ?, updated_at = ? WHERE id = 1';
const PAIR =
  'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1';

/** A code issued as the server does it: its row, then the code (in one transaction). */
function issue(db: Db, hash: string, at = T): void {
  db.transaction((tx) => {
    auditTx(tx, 'server:pair-code');
    return tx.run(SET_CODE, hash, at, at + CODE_MS, newestId(tx), at);
  });
}

/** A pairing as the claim does it: the owner's row, then the owner set and the code burned (in one transaction). */
function pair(db: Db, owner: bigint, at = T + 1_000n): void {
  db.transaction((tx) => {
    auditTx(tx, 'owner:pair');
    return tx.run(PAIR, owner, at, at);
  });
}

// ---------------------------------------------------------------- confirmations and the outbox

const INSERT_CONFIRM =
  'INSERT INTO confirmations (nonce, chat_id, action, path, value, which, created_at, expires_at, closed_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)';
function confirmArgs(nonce: string, chat: bigint, action: 'set' | 'rollback' | 'resume' = 'rollback', at = T): SqlParam[] {
  return [nonce, chat, action, action === 'set' ? 'risk.perTradeBps' : null, action === 'set' ? '150' : null, action === 'resume' ? 'peak' : null, at, at + CONFIRM_MS];
}
const CLOSE = 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = ? AND closed_at IS NULL';

const INSERT_OUT =
  'INSERT INTO outbox (kind, severity, code, text, count, confirm_nonce, created_at, send_after, updated_at, sent_at, dropped_at, drop_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)';
const alertArgs = (o: { kind?: string; severity?: string | null; code?: string; text?: string; count?: bigint; nonce?: string | null; sendAfter?: bigint } = {}): SqlParam[] => [
  o.kind ?? 'alert',
  o.severity === undefined ? 'warn' : o.severity,
  o.code ?? 'exit-blocked',
  o.text ?? 'exit blocked',
  o.count ?? 1n,
  o.nonce ?? null,
  T,
  o.sendAfter ?? T,
  T,
];

// ---------------------------------------------------------------- the migration text (the checks of the migration 1 and 2 tests)

function bareWords(sql: string): string[] {
  const words: string[] = [];
  let quote = '';
  let word = '';
  for (const ch of `${sql} `) {
    if (quote !== '') {
      quote = ch === quote ? '' : quote;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      word += ch;
      continue;
    }
    if (word !== '') {
      words.push(word.toUpperCase());
      word = '';
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return words;
}

const NEW_TABLES = ['confirmations', 'outbox', 'telegram_auth', 'telegram_offset'];

describe('migration 3: what it creates', () => {
  it('follows migration 2, is recorded, and adds only its four tables, each with its one row where it has one', () => {
    assert.deepEqual(MIGRATIONS.slice(0, 3), [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3]); // migration 4 follows (schema-v4.test.ts)
    assert.deepEqual([SCHEMA_V3.version, SCHEMA_V3.name], [3, 'schema-v3']);
    const db = memDb();
    migrateWith(db, [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3], { now: () => NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
    try {
      const rows = db.all('SELECT version, name, sha256 FROM schema_migrations ORDER BY version');
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3].map((m) => ({ version: BigInt(m.version), name: m.name, sha256: createHash('sha256').update(m.sql, 'utf8').digest('hex') })),
      );
      const tables = db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name").map((r) => r['name']);
      for (const t of NEW_TABLES) {
        assert.ok(tables.includes(t), t);
      }
      assert.equal(tables.length, 17 + 4 + 4);
      assert.deepEqual(AUTH(db), { owner_id: null, paired_at: null, code_hash: null, code_issued_at: null, code_expires_at: null, code_tries: 0n });
      assert.deepEqual({ ...db.get('SELECT next_offset FROM telegram_offset WHERE id = 1') }, { next_offset: null });
      assert.equal(count(db, 'telegram_auth'), 1n);
      assert.equal(count(db, 'telegram_offset'), 1n);
      assert.equal(count(db, 'confirmations'), 0n);
      assert.equal(count(db, 'outbox'), 0n);
      assert.deepEqual(db.foreignKeyCheck(), []);
      assert.deepEqual(db.quickCheck(), []);
    } finally {
      db.close();
    }
  });

  it('never changes once released: its SQL is pinned by sha256; new tables, an index, two rows and triggers only', () => {
    assert.equal(createHash('sha256').update(SCHEMA_V3.sql, 'utf8').digest('hex'), PINNED_V3);
    assert.ok(Object.isFrozen(SCHEMA_V3) && Object.isFrozen(SCHEMA_V3_COPIES));
    const words = bareWords(SCHEMA_V3.sql);
    for (const banned of ['ALTER', 'DROP', 'PRAGMA', 'VACUUM', 'ATTACH', 'REPLACE']) {
      assert.ok(!words.includes(banned), banned);
    }
    assert.ok(!SCHEMA_V3.sql.includes('--') && !SCHEMA_V3.sql.includes('/*'));
    const creates = words.filter((w, i) => w === 'CREATE' && (words[i + 1] === 'TABLE' || words[i + 1] === 'TRIGGER' || (words[i + 1] === 'UNIQUE' && words[i + 2] === 'INDEX'))).length;
    assert.equal(creates, words.filter((w) => w === 'CREATE').length, 'every CREATE is a table, a trigger or a unique index');
    // the only writes outside a trigger body are the two rows the migration makes
    const inserts = SCHEMA_V3.sql.match(/^INSERT INTO (\w+)/gm) ?? [];
    assert.deepEqual(inserts, ['INSERT INTO telegram_auth', 'INSERT INTO telegram_offset']);
    const raises = SCHEMA_V3.sql.match(/\bRAISE\s*\(/gi) ?? [];
    const literal = SCHEMA_V3.sql.match(/\bRAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)/gi) ?? [];
    assert.equal(raises.length, literal.length, 'every RAISE carries one quoted message');
    assert.ok(raises.length >= 10);
    assert.ok(!/\)\s*NOT\s+IN\b/i.test(SCHEMA_V3.sql));
  });

  it('copies its limits from their sources', () => {
    assert.equal(SCHEMA_V3_COPIES.idMax, MAX_ID);
    assert.equal(SCHEMA_V3_COPIES.maxOffset, MAX_UPDATE_ID + 1);
    assert.equal(SCHEMA_V3_COPIES.maxText, MAX_TEXT_CHARS);
    assert.equal(SCHEMA_V3_COPIES.maxText, MESSAGE_MAX_CHARS, 'the outbox, the transport and the shared text rule agree (step 8h)');
    assert.equal(SCHEMA_V3_COPIES.pairCodeMs, 600_000); // ten minutes (s.7)
    assert.equal(SCHEMA_V3_COPIES.pairTries, 5); // five wrong tries in total burn the code (s.7)
    assert.equal(SCHEMA_V3_COPIES.confirmMs, 60_000); // sixty seconds (s.7)
    assert.equal(PAIR_CODE_CHARS, 12);
    assert.deepEqual([...SCHEMA_V3_COPIES.confirmActions], ['set', 'rollback', 'resume']); // the three confirmed commands of s.7
    assert.deepEqual([...SCHEMA_V3_COPIES.severities], ['info', 'warn', 'bug', 'fatal']); // app/faults.ts AlertSeverity
  });

  it('every new table is STRICT, every column TEXT or INTEGER', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, 'bot.sqlite');
      const db = fileDb(file);
      migrate(db, { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      db.close();
      const raw = rawDb(file, { readOnly: true });
      try {
        for (const name of NEW_TABLES) {
          const t = raw.prepare("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(name);
          assert.equal(t?.['strict'], 1n, `${name} is STRICT`);
          for (const c of raw.prepare('SELECT name, type FROM pragma_table_xinfo(?)').all(name)) {
            assert.ok(['TEXT', 'INTEGER'].includes(String(c['type'])), `${name}.${String(c['name'])} is ${String(c['type'])}`);
          }
        }
      } finally {
        raw.close();
      }
    } finally {
      removeDir(dir);
    }
  });

  it('upgrades a version 2 file with data, after its pre-migration copy checks out (C16)', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, 'bot.sqlite');
      const db = fileDb(file);
      migrateWith(db, [SCHEMA_V1, SCHEMA_V2], { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      audit(db, 'engine:halt-set'); // data: the upgrade makes a copy first
      const r = migrateWith(db, [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3], { now: () => NOW + 1_000, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: false });
      assert.deepEqual([r.from, r.to], [2, 3]);
      assert.ok(r.backup !== null && r.backup.startsWith(dir) && r.backup.includes('pre-migration-v2-v3-'));
      assert.equal(count(db, 'telegram_auth'), 1n);
      db.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('telegram_auth: the paired owner and the pairing code, one row', () => {
  it('is the migration\'s one row: never added to, never deleted', () => {
    withFresh((db) => {
      refused(db, null, 'INSERT INTO telegram_auth (id, owner_id, paired_at, code_hash, code_issued_at, code_expires_at, code_tries, updated_at) VALUES (2, NULL, NULL, NULL, NULL, NULL, 0, 0)');
      refused(db, /never deleted/, 'DELETE FROM telegram_auth');
      assert.equal(count(db, 'telegram_auth'), 1n);
    });
  });

  it('a code is set only right after the server\'s own pair-code row, naming it, with no tries, expiring ten minutes after it was issued', () => {
    withFresh((db) => {
      const own = /only right after the server pair-code row/;
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, 1n, T); // no audit row at all
      audit(db, 'engine:halt-set');
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, newestId(db), T); // another action is the newest
      audit(db, 'server:reset-halt');
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, newestId(db), T); // another server action
      audit(db, 'owner:pair');
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, newestId(db), T); // the owner's row is not the server's
      audit(db, 'server:pair-code');
      const row = newestId(db);
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, row - 1n, T); // it names the newest row
      refused(db, own, SET_CODE, HEX(1), T, T + CODE_MS, null, T);
      refused(db, null, SET_CODE, HEX(1), T, T + CODE_MS - 1n, row, T); // not exactly ten minutes
      refused(db, null, SET_CODE, HEX(1), T, T + CODE_MS + 1n, row, T);
      refused(db, null, SET_CODE, 'A'.repeat(64), T, T + CODE_MS, row, T); // not a lower-case sha256
      refused(db, null, SET_CODE, HEX(1).slice(1), T, T + CODE_MS, row, T);
      refused(db, own, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 1, code_audit_id = ?, updated_at = ? WHERE id = 1', HEX(1), T, T + CODE_MS, row, T);
      write(db, SET_CODE, HEX(1), T, T + CODE_MS, row, T);
      assert.deepEqual(AUTH(db), { owner_id: null, paired_at: null, code_hash: HEX(1), code_issued_at: T, code_expires_at: T + CODE_MS, code_tries: 0n });
      // a second code needs its own row: the first one's row does not stand in, burned or not
      refused(db, own, SET_CODE, HEX(2), T + 1n, T + 1n + CODE_MS, row, T + 1n);
      write(db, BURN, T + 1n);
      refused(db, own, SET_CODE, HEX(2), T + 1n, T + 1n + CODE_MS, row, T + 1n);
      refused(db, /changes only with a new code/, 'UPDATE telegram_auth SET code_audit_id = NULL, updated_at = ? WHERE id = 1', T); // the link stays after a burn
      issue(db, HEX(2), T + 2n);
      assert.equal(AUTH(db)['code_hash'], HEX(2));
      refused(db, /changes only with a new code/, 'UPDATE telegram_auth SET code_audit_id = ?, updated_at = ? WHERE id = 1', newestId(db) + 1n, T);
    });
  });

  it('a code\'s parts go together, and a code keeps its issue and expiry', () => {
    withFresh((db) => {
      issue(db, HEX(1));
      audit(db, 'server:pair-code');
      refused(db, null, 'UPDATE telegram_auth SET code_hash = NULL, updated_at = ? WHERE id = 1', T); // a hash-less code
      refused(db, null, 'UPDATE telegram_auth SET code_expires_at = NULL, updated_at = ? WHERE id = 1', T);
      refused(db, /keeps its issue and expiry/, 'UPDATE telegram_auth SET code_issued_at = ?, code_expires_at = ?, updated_at = ? WHERE id = 1', T + 5n, T + 5n + CODE_MS, T);
      refused(db, /keeps its issue and expiry|changes only with a new code/, SET_CODE, HEX(1), T + 5n, T + 5n + CODE_MS, newestId(db), T); // the same code again, later, after a new row
      refused(db, null, 'UPDATE telegram_auth SET code_tries = 1, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, updated_at = ? WHERE id = 1', T); // tries without a code
    });
  });

  it('wrong tries only go up, one at a time, and the fifth one burns the code (at most 4 stand)', () => {
    withFresh((db) => {
      issue(db, HEX(1));
      refused(db, /tries go up one at a time/, TRY, 2n, T); // skips one
      for (const n of [1n, 2n, 3n, 4n]) {
        write(db, TRY, n, T);
      }
      write(db, TRY, 4n, T); // unchanged is not a change
      refused(db, null, TRY, 5n, T); // a fifth wrong try cannot stand: the code is burned instead
      refused(db, /tries go up one at a time/, TRY, 3n, T); // never down
      refused(db, /tries go up one at a time/, TRY, 0n, T);
      write(db, BURN, T);
      assert.deepEqual(AUTH(db), { owner_id: null, paired_at: null, code_hash: null, code_issued_at: null, code_expires_at: null, code_tries: 0n });
      write(db, BURN, T); // burning nothing is allowed, and changes nothing
      refused(db, null, TRY, 1n, T); // no code, no tries
    });
  });

  it('the owner changes only right after the owner\'s own pair row, from Telegram, with a live code burned in the same write', () => {
    withFresh((db) => {
      const own = /owner is paired only right after/;
      issue(db, HEX(1));
      const at = T + 1_000n;
      refused(db, own, PAIR, 42n, at, at); // the newest row is the server's code
      audit(db, 'owner:pair', 'owner-server');
      refused(db, own, PAIR, 42n, at, at); // the owner at the server does not pair: Telegram does
      audit(db, 'owner:set');
      refused(db, own, PAIR, 42n, at, at); // another owner action
      audit(db, 'owner:pair');
      refused(db, own, 'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, updated_at = ? WHERE id = 1', 42n, at, at); // the code kept
      refused(db, own, PAIR, 42n, T - 1n, T - 1n); // before the code was issued
      refused(db, own, PAIR, 42n, T + CODE_MS, T + CODE_MS); // at its expiry
      refused(db, null, PAIR, 0n, at, at); // not a person's id
      refused(db, null, PAIR, ID_BOUND, at, at);
      refused(db, null, PAIR, -42n, at, at);
      refused(db, null, 'UPDATE telegram_auth SET owner_id = ?, paired_at = NULL, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1', 42n, at);
      write(db, PAIR, MAX_ID, T + CODE_MS - 1n, at); // the last millisecond, the largest id
      assert.deepEqual(AUTH(db), { owner_id: MAX_ID, paired_at: T + CODE_MS - 1n, code_hash: null, code_issued_at: null, code_expires_at: null, code_tries: 0n });
      issue(db, HEX(2), T + 1n);
      audit(db, 'owner:pair');
      write(db, PAIR, 1n, T + 1n, T + 1n); // the very millisecond it was issued, the smallest id
      assert.equal(AUTH(db)['owner_id'], 1n);
    });
  });

  it('re-pairing needs a new code from the server; nothing unpairs, and the pairing time moves only with a pairing', () => {
    withFresh((db) => {
      issue(db, HEX(1));
      pair(db, 42n);
      const own = /owner is paired only right after/;
      audit(db, 'owner:pair');
      refused(db, own, PAIR, 43n, T + 2_000n, T + 2_000n); // no live code
      refused(db, own, 'UPDATE telegram_auth SET owner_id = NULL, paired_at = NULL, updated_at = ? WHERE id = 1', T); // unpairing
      issue(db, HEX(9), T + 5_000n);
      audit(db, 'owner:pair');
      refused(db, own, 'UPDATE telegram_auth SET owner_id = NULL, paired_at = NULL, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1', T + 6_000n); // unpairing as a pairing would write it
      write(db, BURN, T + 7_000n);
      refused(db, own, 'UPDATE telegram_auth SET paired_at = ?, updated_at = ? WHERE id = 1', T + 5n, T);
      issue(db, HEX(2), T + 10_000n);
      pair(db, 43n, T + 11_000n); // the re-pairing
      assert.equal(AUTH(db)['owner_id'], 43n);
      issue(db, HEX(3), T + 20_000n);
      pair(db, 43n, T + 21_000n); // the same person again: a new pairing time
      assert.equal(AUTH(db)['paired_at'], T + 21_000n);
    });
  });
});

describe('telegram_offset: the next update offset, one row', () => {
  it('takes any offset from 0 to the largest update id + 1, lower than before too; never added to or deleted', () => {
    withFresh((db) => {
      const SET = 'UPDATE telegram_offset SET next_offset = ?, updated_at = ? WHERE id = 1';
      for (const v of [0n, 2_000_000_000n, 17n]) {
        write(db, SET, v, T);
        assert.equal(db.get('SELECT next_offset FROM telegram_offset')?.['next_offset'], v);
      }
      refused(db, null, SET, -1n, T);
      refused(db, null, SET, 2_000_000_001n, T);
      refused(db, null, SET, 'x17', T); // text that is not a number (a STRICT table converts '17' itself)
      refused(db, null, 'INSERT INTO telegram_offset (id, next_offset, updated_at) VALUES (2, 1, 0)');
      refused(db, /never deleted/, 'DELETE FROM telegram_offset');
    });
  });
});

describe('confirmations: bound to the paired owner and one action, closed once, confirmed only within 60 s', () => {
  it('opens only for the paired owner, as an own nonce, open, for one action with exactly its arguments', () => {
    withFresh((db) => {
      const owner = /opens only for the paired owner/;
      refused(db, owner, INSERT_CONFIRM, ...confirmArgs(NONCE(1), 42n)); // nobody is paired
      issue(db, HEX(1));
      pair(db, 42n);
      refused(db, owner, INSERT_CONFIRM, ...confirmArgs(NONCE(1), 43n)); // another chat
      refused(db, owner, 'INSERT INTO confirmations (nonce, chat_id, action, path, value, which, created_at, expires_at, closed_at, outcome) VALUES (?, 42, \'rollback\', NULL, NULL, NULL, ?, ?, ?, \'confirmed\')', NONCE(1), T, T + CONFIRM_MS, T);
      for (const bad of ['cf_' + '0'.repeat(31), 'cf_' + 'A'.repeat(32), 'sd_' + '0'.repeat(32), 'cf-' + '0'.repeat(32), NONCE(1) + '0', 'cf_' + 'g'.repeat(32)]) {
        refused(db, null, INSERT_CONFIRM, ...confirmArgs(bad, 42n));
      }
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'set', null, '150', null, T, T + CONFIRM_MS); // set without its path
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'set', 'risk.perTradeBps', null, null, T, T + CONFIRM_MS); // nor its value
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'set', 'risk.perTradeBps', '0150', null, T, T + CONFIRM_MS); // a value not canonical
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'set', 'risk..x', '150', null, T, T + CONFIRM_MS); // not a tunable's name
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'rollback', 'risk.perTradeBps', null, null, T, T + CONFIRM_MS); // a rollback with a path
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'resume', null, null, null, T, T + CONFIRM_MS); // a resume without which
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'resume', null, null, 'kill', T, T + CONFIRM_MS); // only peak or streak
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'rollback', null, null, 'peak', T, T + CONFIRM_MS);
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'kill', null, null, null, T, T + CONFIRM_MS); // no other action
      refused(db, null, INSERT_CONFIRM, NONCE(1), 42n, 'rollback', null, null, null, T, T + CONFIRM_MS + 1n); // exactly sixty seconds
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(1), 42n, 'set'));
      refused(db, null, INSERT_CONFIRM, ...confirmArgs(NONCE(2), 42n, 'resume')); // one open confirmation per chat
      write(db, CLOSE, T, 'superseded', NONCE(1));
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(2), 42n, 'resume'));
      refused(db, null, INSERT_CONFIRM, ...confirmArgs(NONCE(2), 42n)); // a nonce once
      assert.equal(count(db, 'confirmations'), 2n);
    });
  });

  it('closes once, with one of its outcomes, and is otherwise never changed', () => {
    withFresh((db) => {
      issue(db, HEX(1));
      pair(db, 42n);
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(1), 42n, 'set'));
      const once = /closed once/;
      refused(db, null, CLOSE, T, 'applied', NONCE(1)); // not an outcome
      refused(db, null, 'UPDATE confirmations SET closed_at = ? WHERE nonce = ?', T, NONCE(1)); // a close without an outcome
      refused(db, once, "UPDATE confirmations SET value = '1' WHERE nonce = ?", NONCE(1)); // nothing changes while open
      refused(db, once, "UPDATE confirmations SET closed_at = ?, outcome = 'cancelled', path = 'risk.dailyStopBps' WHERE nonce = ?", T, NONCE(1));
      refused(db, once, "UPDATE confirmations SET closed_at = ?, outcome = 'cancelled', expires_at = ?, created_at = ? WHERE nonce = ?", T + 1n, T + CONFIRM_MS + 1n, T + 1n, NONCE(1));
      write(db, CLOSE, T + 1n, 'cancelled', NONCE(1));
      refused(db, once, "UPDATE confirmations SET closed_at = ?, outcome = 'confirmed' WHERE nonce = ?", T + 2n, NONCE(1)); // never reopened or closed again
      refused(db, once, 'UPDATE confirmations SET closed_at = NULL, outcome = NULL WHERE nonce = ?', NONCE(1));
      write(db, 'DELETE FROM confirmations WHERE created_at < ?', T + 1n); // the prune may delete one
      assert.equal(count(db, 'confirmations'), 0n);
    });
  });

  it('is confirmed only within its sixty seconds, and only while its chat is still the paired owner', () => {
    withFresh((db) => {
      issue(db, HEX(1));
      pair(db, 42n);
      const inTime = /confirmed only within its 60 seconds/;
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(1), 42n));
      refused(db, inTime, CLOSE, T + CONFIRM_MS, 'confirmed', NONCE(1));
      refused(db, inTime, CLOSE, T - 1n, 'confirmed', NONCE(1));
      write(db, CLOSE, T + CONFIRM_MS - 1n, 'confirmed', NONCE(1));
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(5), 42n));
      write(db, CLOSE, T, 'confirmed', NONCE(5)); // the very millisecond it opened
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(2), 42n));
      write(db, CLOSE, T + CONFIRM_MS, 'expired', NONCE(2)); // expiring or cancelling needs no window
      write(db, INSERT_CONFIRM, ...confirmArgs(NONCE(3), 42n));
      issue(db, HEX(2), T + 10n);
      pair(db, 43n, T + 20n); // re-paired: the old chat's confirmation cannot be confirmed
      refused(db, inTime, CLOSE, T + 30n, 'confirmed', NONCE(3));
      write(db, CLOSE, T + 30n, 'expired', NONCE(3));
    });
  });
});

describe('outbox: queued, then sent or dropped, then final', () => {
  it('a message is queued first: an alert with its severity, a reply without, a button nonce only on a reply', () => {
    withFresh((db) => {
      write(db, INSERT_OUT, ...alertArgs());
      write(db, INSERT_OUT, ...alertArgs({ kind: 'reply', severity: null, code: 'reply-status', nonce: NONCE(1) }));
      refused(db, null, INSERT_OUT, ...alertArgs({ severity: null })); // an alert without a severity
      refused(db, null, INSERT_OUT, ...alertArgs({ kind: 'reply' })); // a reply with one
      refused(db, null, INSERT_OUT, ...alertArgs({ severity: 'error' }));
      refused(db, null, INSERT_OUT, ...alertArgs({ kind: 'note', severity: null }));
      refused(db, null, INSERT_OUT, ...alertArgs({ nonce: NONCE(1) })); // a button on an alert
      refused(db, null, INSERT_OUT, ...alertArgs({ kind: 'reply', severity: null, nonce: 'cf_' + 'x'.repeat(32) }));
      refused(db, null, INSERT_OUT, ...alertArgs({ kind: 'reply', severity: null, count: 2n })); // a reply is never coalesced
      refused(db, null, INSERT_OUT, ...alertArgs({ count: 0n }));
      refused(db, null, INSERT_OUT, ...alertArgs({ count: 1_000_001n }));
      refused(db, null, INSERT_OUT, ...alertArgs({ code: 'Exit Blocked' })); // a code
      refused(db, /queued first/, INSERT_OUT, ...alertArgs({ sendAfter: T - 1n })); // never due before it was made
      refused(
        db,
        /queued first/,
        'INSERT INTO outbox (kind, severity, code, text, count, confirm_nonce, created_at, send_after, updated_at, sent_at, dropped_at, drop_reason) VALUES (\'alert\', \'warn\', \'x\', \'x\', 1, NULL, ?, ?, ?, ?, NULL, NULL)',
        T,
        T,
        T,
        T,
      );
      assert.equal(count(db, 'outbox'), 2n);
    });
  });

  it('a text is 1 to 1,000 characters of printable ASCII and line feeds, nothing else', () => {
    withFresh((db) => {
      write(db, INSERT_OUT, ...alertArgs({ text: 'x'.repeat(1_000) }));
      write(db, INSERT_OUT, ...alertArgs({ text: ' ~\nline two' }));
      for (const bad of ['', 'x'.repeat(1_001), 'a\rb', 'a\tb', 'a\u0000b', 'café', 'a‮b', 'a\u0007b']) {
        refused(db, null, INSERT_OUT, ...alertArgs({ text: bad }));
      }
      refused(db, null, INSERT_OUT, ...alertArgs({ text: new TextEncoder().encode('abc') as unknown as string })); // a blob is not text
    });
  });

  it('a queued message is sent or dropped (with its reason), once; then nothing changes it but the prune', () => {
    withFresh((db) => {
      write(db, INSERT_OUT, ...alertArgs());
      write(db, INSERT_OUT, ...alertArgs({ code: 'b' }));
      const id = (code: string): bigint => db.get('SELECT id FROM outbox WHERE code = ?', code)?.['id'] as bigint;
      const final = /sent or dropped once/;
      refused(db, /never deleted while queued/, 'DELETE FROM outbox WHERE id = ?', id('exit-blocked'));
      refused(db, final, "UPDATE outbox SET text = 'other' WHERE id = ?", id('exit-blocked'));
      refused(db, final, "UPDATE outbox SET code = 'other', count = 2 WHERE id = ?", id('exit-blocked'));
      refused(db, final, 'UPDATE outbox SET send_after = ? WHERE id = ?', T + 1n, id('exit-blocked'));
      write(db, 'UPDATE outbox SET count = count + 1, updated_at = ? WHERE id = ?', T + 1n, id('exit-blocked')); // coalesced
      refused(db, final, 'UPDATE outbox SET count = 1 WHERE id = ?', id('exit-blocked')); // a count never goes down
      refused(db, null, 'UPDATE outbox SET sent_at = ?, dropped_at = ?, drop_reason = ? WHERE id = ?', T, T, 'rejected', id('exit-blocked'));
      refused(db, null, 'UPDATE outbox SET dropped_at = ? WHERE id = ?', T, id('exit-blocked')); // a drop needs its reason
      refused(db, null, 'UPDATE outbox SET dropped_at = ?, drop_reason = ? WHERE id = ?', T, 'blocked', id('exit-blocked'));
      write(db, 'UPDATE outbox SET sent_at = ? WHERE id = ?', T + 2n, id('exit-blocked'));
      write(db, 'UPDATE outbox SET dropped_at = ?, drop_reason = ? WHERE id = ?', T + 2n, 'overflow', id('b'));
      refused(db, final, 'UPDATE outbox SET sent_at = ? WHERE id = ?', T + 3n, id('exit-blocked')); // never sent twice
      refused(db, final, 'UPDATE outbox SET count = count + 1 WHERE id = ?', id('exit-blocked')); // nor coalesced after it was sent
      refused(db, final, 'UPDATE outbox SET sent_at = ?, dropped_at = NULL, drop_reason = NULL WHERE id = ?', T + 3n, id('b'));
      write(db, 'DELETE FROM outbox WHERE sent_at < ?', T + 3n);
      write(db, 'DELETE FROM outbox WHERE dropped_at < ?', T + 3n);
      assert.equal(count(db, 'outbox'), 0n);
    });
  });
});

/** The sha256 of migration 3's SQL as released (a change needs migration 4). */
const PINNED_V3 = '0ed0f9b99ef56ff8602d88c118b89ac01408c897ef42b3036313910ee3846102';
