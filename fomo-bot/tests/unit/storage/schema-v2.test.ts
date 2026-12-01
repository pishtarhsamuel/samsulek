// Migration 2, the paper engine's settlement record and two tripwires (docs/ENGINE_DESIGN.md s.2, step 8a):
// new tables and triggers only, never an ALTER, its SQL pinned; a fill names its own order in its final status,
// one per order, never changed; attempts and cost lines numbered in order under their fill; the 2x shadow apart;
// the pause and every strategy mode change only right after their own audit row (review Q, risk 5). The upgrade
// from version 1 checks its pre-migration copy (C16). Raw SQL through the wrapper, as the migration 1 tests do.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readdirSync, writeFileSync } from 'node:fs';
import { MIGRATIONS, migrate, migrateWith } from '../../../src/storage/migrations.ts';
import { SCHEMA_V1 } from '../../../src/storage/schema-v1.ts';
import { SCHEMA_V2, SCHEMA_V2_COPIES } from '../../../src/storage/schema-v2.ts';
import type { Db, SqlParam, Tx } from '../../../src/storage/sqlite.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { count, fileDb, memDb, rawDb, removeDir, storageError, tempDir } from './helpers.ts';

const NOW = Date.UTC(2026, 10, 29, 12);
const T = BigInt(NOW);
const HEX = (n: number): string => n.toString(16).padStart(64, '0');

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

// ---------------------------------------------------------------- the rows a fill stands on (constant SQL)

const VALUES = '{}';
const INSERT_VERSION = "INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', ?, '[]', NULL)";
const INSERT_POSITION =
  "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'crowdflow', 'paper', 'opening', ?, '50000000', '400000', ?)";
const OPEN_POSITION = "UPDATE positions SET status = 'open', max_spend = NULL, token_units = '1000', updated_at = ? WHERE id = ?";
const INSERT_INTENT =
  'INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, created_at, inputs_as_of, reasons_json, inputs_json) VALUES (?, ?, \'paper\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'[]\', \'{}\')';
const INSERT_DECISION =
  "INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES (?, ?, 1, NULL, '[]', '50000000', NULL, NULL, 1000, 1)";
const INSERT_TOKEN =
  "INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at, consumed_at, consumed_slot) VALUES (?, ?, ?, 'paper', ?, ?, ?, ?, '1000', 1000, 1025, ?, ?, 1010)";
const INSERT_ORDER =
  "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES (?, ?, ?, ?, 'paper', ?, 'approved', ?, '{}', '50000000', '1000', ?, 1000, ?, ?)";
const ORDER_STATUS = 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ?';

/** Position p<n> with its buy order o<n> in `status` (moved forward as the executor would). */
function buyOrder(db: Db, n: number, status: 'approved' | 'submitted' | 'landed' | 'failed' | 'expired' = 'landed'): void {
  if (count(db, 'config_versions') === 0n) {
    write(db, INSERT_VERSION, T, VALUES);
  }
  write(db, INSERT_POSITION, `p${n}`, `Mint${n}`, T, T);
  write(db, INSERT_INTENT, `i${n}`, 'entry', 'crowdflow', `Mint${n}`, `p${n}`, 'normal', 7_000n, null, null, null, T, T);
  write(db, INSERT_DECISION, `i${n}`, T);
  write(db, INSERT_TOKEN, `t${n}`, `i${n}`, `p${n}`, 'buy', 0n, HEX(1), '50000000', T, T);
  write(db, INSERT_ORDER, `o${n}`, `i${n}`, `t${n}`, `p${n}`, 'buy', HEX(1), '50000000', T, T);
  if (status !== 'approved') {
    write(db, ORDER_STATUS, status === 'failed' || status === 'expired' ? status : 'submitted', T, `o${n}`);
    if (status === 'landed') {
      write(db, ORDER_STATUS, 'landed', T, `o${n}`);
    }
  }
}

/** An exit order x<n> (a sell) of position p<n>, which is made open first. */
function sellOrder(db: Db, n: number, status: 'submitted' | 'landed' = 'landed'): void {
  write(db, OPEN_POSITION, T, `p${n}`);
  write(db, INSERT_INTENT, `ix${n}`, 'exit', null, `Mint${n}`, `p${n}`, null, null, 0n, 10_000n, 'protective', T, T);
  write(db, INSERT_DECISION, `ix${n}`, T);
  write(db, INSERT_TOKEN, `tx${n}`, `ix${n}`, `p${n}`, 'sell', 1n, HEX(2), '200000', T, T);
  write(db, INSERT_ORDER, `x${n}`, `ix${n}`, `tx${n}`, `p${n}`, 'sell', HEX(2), '200000', T, T);
  write(db, ORDER_STATUS, 'submitted', T, `x${n}`);
  if (status === 'landed') {
    write(db, ORDER_STATUS, 'landed', T, `x${n}`);
  }
}

const INSERT_FILL =
  'INSERT INTO fills (order_id, position_id, kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
type FillOpts = Partial<Record<'kind' | 'status' | 'inAmount' | 'outAmount' | 'venueFee' | 'tip' | 'rentPaid' | 'rentRefunded' | 'networkFee' | 'seed', string>> & {
  fillSlot?: bigint | null;
  latency?: bigint;
  multiplier?: bigint;
  position?: string;
};
const LANDED: FillOpts = { inAmount: '50000000', outAmount: '1000000', venueFee: '625000', tip: '0', rentPaid: '2039280', rentRefunded: '0', networkFee: '65000' };
function fillArgs(orderId: string, positionId: string, o: FillOpts = {}): SqlParam[] {
  const status = o.status ?? 'landed';
  const swap = status === 'landed' ? LANDED : {};
  return [
    orderId,
    o.position ?? positionId,
    o.kind ?? 'buy',
    status,
    o.inAmount ?? swap.inAmount ?? '0',
    o.outAmount ?? swap.outAmount ?? '0',
    o.venueFee ?? swap.venueFee ?? '0',
    o.tip ?? swap.tip ?? '0',
    o.rentPaid ?? swap.rentPaid ?? '0',
    o.rentRefunded ?? swap.rentRefunded ?? '0',
    o.networkFee ?? '65000',
    o.fillSlot === undefined ? (status === 'landed' ? 1_004n : null) : o.fillSlot,
    o.latency ?? 2_400n,
    o.seed ?? 'sd-seed-1',
    o.multiplier ?? 1n,
    T,
  ];
}
const fill = (db: Db, orderId: string, positionId: string, o: FillOpts = {}): number => write(db, INSERT_FILL, ...fillArgs(orderId, positionId, o));

const INSERT_ATTEMPT = 'INSERT INTO attempts (order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const attempt = (db: Db, orderId: string, n: bigint, outcome = 'rolled-fail', roll: bigint | null = 1_234n): number =>
  write(db, INSERT_ATTEMPT, orderId, n, T, 1_004n, outcome, '5000', '60000', '1000000', roll, 2_000n);
const INSERT_COST = 'INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES (?, ?, ?, ?)';
const costLine = (db: Db, orderId: string, seq: bigint, kind = 'base-fee', amount = '5000'): number => write(db, INSERT_COST, orderId, seq, kind, amount);
const INSERT_SHADOW =
  'INSERT INTO shadow_fills (order_id, kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const shadowArgs = (orderId: string, o: FillOpts = {}): SqlParam[] => {
  const all = fillArgs(orderId, 'unused', { multiplier: 2n, ...o });
  return [all[0] as SqlParam, ...all.slice(2)];
};

// ---------------------------------------------------------------- audit rows (as the migration 1 tests write them)

const GENESIS = '0'.repeat(64);
const INSERT_AUDIT = 'INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)';
const NEXT_AUDIT = 'SELECT coalesce(max(id), 0) + 1 AS id, coalesce((SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1), ?) AS prev FROM audit_log';
const actorOf = (action: string): string => (action.startsWith('server:') ? 'owner-server' : action.startsWith('owner:') ? 'owner-telegram' : action.startsWith('ai:') ? 'ai' : 'engine');
let hashSeq = 0;
function auditTx(tx: Tx, action: string, detail = '{}', actor = actorOf(action)): number {
  const next = tx.get(NEXT_AUDIT, GENESIS);
  hashSeq += 1;
  return tx.run(INSERT_AUDIT, next?.['id'] as bigint, T, actor, action, detail, String(next?.['prev']), HEX(0x20_0000 + hashSeq));
}
const audit = (db: Db, action: string, detail = '{}'): number => db.transaction((tx) => auditTx(tx, action, detail));
const forStrategy = (s: string): string => `{"strategy":"${s}"}`;

const SET_PAUSE = 'UPDATE flags SET paused = 1, paused_at = ?, updated_at = ? WHERE id = 1';
const CLEAR_PAUSE = 'UPDATE flags SET paused = 0, paused_at = NULL, updated_at = ? WHERE id = 1';
const SET_MODE = 'UPDATE strategy_modes SET mode = ?, changed_by = ?, changed_at = ? WHERE strategy = ?';
const modeOf = (db: Db, s: string): unknown => db.get('SELECT mode FROM strategy_modes WHERE strategy = ?', s)?.['mode'];

// ---------------------------------------------------------------- the migration text (the checks of the migration 1 tests)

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

describe('migration 2: what it creates', () => {
  it('follows migration 1, is recorded, and adds only its four tables', () => {
    assert.deepEqual(MIGRATIONS.slice(0, 2), [SCHEMA_V1, SCHEMA_V2]); // migration 3 follows (schema-v3.test.ts)
    assert.deepEqual([SCHEMA_V2.version, SCHEMA_V2.name], [2, 'schema-v2']);
    const db = memDb();
    migrateWith(db, [SCHEMA_V1, SCHEMA_V2], { now: () => NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
    try {
      const rows = db.all('SELECT version, name, sha256 FROM schema_migrations ORDER BY version');
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [SCHEMA_V1, SCHEMA_V2].map((m) => ({ version: BigInt(m.version), name: m.name, sha256: createHash('sha256').update(m.sql, 'utf8').digest('hex') })),
      );
      const tables = db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name").map((r) => r['name']);
      for (const t of ['attempts', 'cost_lines', 'fills', 'shadow_fills']) {
        assert.ok(tables.includes(t), t);
      }
      assert.equal(tables.length, 17 + 4);
      assert.deepEqual(db.foreignKeyCheck(), []);
      assert.deepEqual(db.quickCheck(), []);
    } finally {
      db.close();
    }
  });

  it('never changes once released: its SQL is pinned by sha256; new tables and triggers only, no ALTER, DROP or comment', () => {
    assert.equal(createHash('sha256').update(SCHEMA_V2.sql, 'utf8').digest('hex'), PINNED_V2);
    assert.ok(Object.isFrozen(SCHEMA_V2) && Object.isFrozen(SCHEMA_V2_COPIES));
    const words = bareWords(SCHEMA_V2.sql);
    for (const banned of ['ALTER', 'DROP', 'PRAGMA', 'VACUUM', 'ATTACH', 'INSERT', 'UPDATE', 'DELETE']) {
      const outsideTriggers = banned === 'INSERT' || banned === 'UPDATE' || banned === 'DELETE';
      if (!outsideTriggers) {
        assert.ok(!words.includes(banned), banned);
      }
    }
    assert.ok(!SCHEMA_V2.sql.includes('--') && !SCHEMA_V2.sql.includes('/*'));
    const creates = words.filter((w, i) => w === 'CREATE' && (words[i + 1] === 'TABLE' || words[i + 1] === 'TRIGGER')).length;
    assert.equal(creates, words.filter((w) => w === 'CREATE').length, 'every CREATE is a table or a trigger');
    const raises = SCHEMA_V2.sql.match(/\bRAISE\s*\(/gi) ?? [];
    const literal = SCHEMA_V2.sql.match(/\bRAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)/gi) ?? [];
    assert.equal(raises.length, literal.length, 'every RAISE carries one quoted message');
    assert.ok(!/\)\s*NOT\s+IN\b/i.test(SCHEMA_V2.sql));
  });

  it('copies its lists and limits from their sources', () => {
    assert.equal(SCHEMA_V2_COPIES.maxAttempts, HARD_CAPS.exitAttemptsPerWindow);
    assert.deepEqual([...SCHEMA_V2_COPIES.fillStatuses], ['landed', 'failed', 'expired']);
    assert.ok(SCHEMA_V2_COPIES.maxCostLines >= 2 * SCHEMA_V2_COPIES.maxAttempts + 5);
  });

  it('upgrades a version 1 file with data: a pre-migration copy, quick-checked before migration 2 runs (C16)', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, 'bot.sqlite');
      const db = fileDb(file);
      migrateWith(db, [SCHEMA_V1], { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      buyOrder(db, 1, 'landed');
      const r = migrateWith(db, [SCHEMA_V1, SCHEMA_V2], { now: () => NOW + 1, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: false });
      assert.deepEqual([r.from, r.to], [1, 2]);
      assert.ok(r.backup !== null && r.backup.startsWith(dir));
      fill(db, 'o1', 'p1'); // the new tables work on the upgraded file
      assert.equal(count(db, 'fills'), 1n);
      db.close();
      // a copy that does not check out stops the upgrade before migration 2 runs
      const file2 = path.join(dir, 'bot2.sqlite');
      const db2 = fileDb(file2);
      migrateWith(db2, [SCHEMA_V1], { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      // the wrapper's methods use private fields, so every other method is called on the real handle
      const broken = new Proxy(db2, {
        get: (target, k) => {
          if (k === 'vacuumInto') {
            return (to: string): void => {
              writeFileSync(to, 'not a database');
            };
          }
          const v = Reflect.get(target, k, target) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const e = storageError(() => migrate(broken, { now: () => NOW + 2, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: false }), 'corrupt');
      assert.match(e.detail, /pre-migration copy/);
      // the unsound copy is renamed, so a restore never picks it (review AG, security 10)
      const copies = readdirSync(dir).filter((n) => n.startsWith('pre-migration-'));
      assert.ok(copies.some((n) => n.endsWith('.unsound.sqlite')), copies.join());

      assert.equal(db2.get('SELECT max(version) AS v FROM schema_migrations')?.['v'], 1n, 'still at version 1');
      db2.close();
    } finally {
      removeDir(dir);
    }
  });

  it('C16 also refuses a sound copy at another version and a copy with a broken link: no migration runs', () => {
    const dir = tempDir();
    const v1 = (name: string): Db => {
      const db = fileDb(path.join(dir, name));
      migrateWith(db, [SCHEMA_V1], { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      buyOrder(db, 1, 'landed'); // data: the upgrade makes a copy first
      return db;
    };
    // the wrapper's methods use private fields: every method but vacuumInto is called on the real handle
    const copyingWith = (db: Db, vacuumInto: (to: string) => void): Db =>
      new Proxy(db, {
        get: (target, k) => {
          if (k === 'vacuumInto') {
            return vacuumInto;
          }
          const v = Reflect.get(target, k, target) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    // the copy is named by the second it is made: each upgrade here takes its own second
    const upgrade = (db: Db, s: number): unknown => migrateWith(db, [SCHEMA_V1, SCHEMA_V2], { now: () => NOW + s * 1_000, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: false });
    const version = (db: Db): unknown => db.get('SELECT max(version) AS v FROM schema_migrations')?.['v'];
    try {
      // a sound VACUUM INTO copy, but of a database already at version 2: not the one this file could be restored from
      const newer = fileDb(path.join(dir, 'newer.sqlite'));
      migrate(newer, { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      const a = v1('a.sqlite');
      assert.match(storageError(() => upgrade(copyingWith(a, (to) => newer.vacuumInto(to)), 1), 'corrupt').detail, /pre-migration copy/);
      assert.equal(version(a), 1n);
      newer.close();
      a.close();
      // a copy whose decision names an intent and a config version that do not exist (foreign_key_check)
      const b = v1('b.sqlite');
      const broken = (to: string): void => {
        b.vacuumInto(to);
        const raw = rawDb(to);
        raw.exec('PRAGMA foreign_keys = OFF');
        raw
          .prepare("INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES ('ghost', ?, 1, NULL, '[]', NULL, NULL, NULL, 1000, 99)")
          .run(T);
        raw.close();
      };
      assert.match(storageError(() => upgrade(copyingWith(b, broken), 2), 'corrupt').detail, /pre-migration copy/);
      assert.equal(version(b), 1n);
      // the same file upgrades once its copy is sound
      assert.equal((upgrade(b, 3) as { to: number }).to, 2);
      b.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('fills: the settlement record, one per order', () => {
  it('a fill names its own order in that order\'s final status: landed, failed or expired', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'landed');
      buyOrder(db, 2, 'failed');
      buyOrder(db, 3, 'expired');
      fill(db, 'o1', 'p1');
      fill(db, 'o2', 'p2', { status: 'failed' });
      fill(db, 'o3', 'p3', { status: 'expired' });
      assert.equal(count(db, 'fills'), 3n);
    });
  });

  it('refused: an order not yet final, another position, another kind, another status, an unknown order (P)', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'submitted');
      buyOrder(db, 2, 'approved');
      buyOrder(db, 3, 'landed');
      buyOrder(db, 4, 'failed');
      const own = /a fill names its own order, in the final status of that order/;
      refused(db, own, INSERT_FILL, ...fillArgs('o1', 'p1'));
      refused(db, own, INSERT_FILL, ...fillArgs('o1', 'p1', { status: 'failed' }));
      refused(db, own, INSERT_FILL, ...fillArgs('o2', 'p2', { status: 'failed' }));
      refused(db, own, INSERT_FILL, ...fillArgs('o3', 'p2'));
      refused(db, own, INSERT_FILL, ...fillArgs('o3', 'p3', { kind: 'sell' }));
      refused(db, own, INSERT_FILL, ...fillArgs('o3', 'p3', { status: 'failed' }));
      refused(db, own, INSERT_FILL, ...fillArgs('o4', 'p4'));
      refused(db, null, INSERT_FILL, ...fillArgs('nope', 'p3'));
      fill(db, 'o3', 'p3');
      refused(db, null, INSERT_FILL, ...fillArgs('o3', 'p3')); // a second settlement of one order
      assert.equal(count(db, 'fills'), 1n);
    });
  });

  it('a fill is never changed or deleted', () => {
    withFresh((db) => {
      buyOrder(db, 1);
      fill(db, 'o1', 'p1');
      refused(db, /a fill is never changed/, "UPDATE fills SET network_fee = '0' WHERE order_id = 'o1'");
      refused(db, /a fill is never deleted/, "DELETE FROM fills WHERE order_id = 'o1'");
    });
  });

  it('landed exactly when it has a fill slot; a fill that did not land moved no swap amount; the real fill costs 1x (P)', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'landed');
      buyOrder(db, 2, 'failed');
      refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { fillSlot: null }));
      refused(db, null, INSERT_FILL, ...fillArgs('o2', 'p2', { status: 'failed', fillSlot: 1_004n }));
      for (const swap of ['inAmount', 'outAmount', 'venueFee', 'tip', 'rentPaid', 'rentRefunded'] as const) {
        refused(db, null, INSERT_FILL, ...fillArgs('o2', 'p2', { status: 'failed', [swap]: '1' }));
      }
      refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { multiplier: 2n }));
      fill(db, 'o2', 'p2', { status: 'failed', networkFee: '195000' }); // fees only
      for (const bad of ['01', '-1', '1.5', '', '18446744073709551616']) {
        refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { networkFee: bad }));
      }
      refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { latency: -1n }));
      refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { latency: BigInt(SCHEMA_V2_COPIES.maxLatencyMs) + 1n }));
      refused(db, null, INSERT_FILL, ...fillArgs('o1', 'p1', { seed: 'not a seed' }));
      fill(db, 'o1', 'p1', { latency: BigInt(SCHEMA_V2_COPIES.maxLatencyMs) });
    });
  });

  it('an exit order\'s fill names its exit order; the buy\'s and the sell\'s fills both stand', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'landed');
      fill(db, 'o1', 'p1');
      sellOrder(db, 1, 'landed');
      fill(db, 'x1', 'p1', { kind: 'sell', rentPaid: '0' });
      assert.equal(count(db, 'fills'), 2n);
    });
  });
});

describe('attempts and cost lines: numbered in order under their fill, append-only', () => {
  it('attempts from 1 in order, at most 3, only under a fill; never changed or deleted (P)', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'failed');
      refused(db, null, INSERT_ATTEMPT, 'o1', 1n, T, 1_004n, 'rolled-fail', '5000', '60000', '1000000', 1_234n, 2_000n); // no fill yet
      fill(db, 'o1', 'p1', { status: 'failed' });
      refused(db, /attempts are numbered in order from one/, INSERT_ATTEMPT, 'o1', 2n, T, 1_004n, 'rolled-fail', '5000', '60000', '1000000', 1_234n, 2_000n);
      attempt(db, 'o1', 1n);
      attempt(db, 'o1', 2n, 'read-early', null);
      attempt(db, 'o1', 3n, 'below-min-out');
      refused(db, null, INSERT_ATTEMPT, 'o1', 4n, T, 1_004n, 'rolled-fail', '5000', '60000', '1000000', 1_234n, 2_000n);
      refused(db, /an attempt is never changed/, "UPDATE attempts SET base_fee = '0' WHERE order_id = 'o1'");
      refused(db, /an attempt is never deleted/, "DELETE FROM attempts WHERE order_id = 'o1'");
      assert.equal(count(db, 'attempts'), 3n);
    });
  });

  it('an attempt\'s outcome is one of the list; its roll from 0 to 9,999; its p up to 10,000', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'failed');
      fill(db, 'o1', 'p1', { status: 'failed' });
      refused(db, null, INSERT_ATTEMPT, 'o1', 1n, T, 1_004n, 'lucky', '5000', '60000', '1000000', 1n, 2_000n);
      refused(db, null, INSERT_ATTEMPT, 'o1', 1n, T, 1_004n, 'rolled-fail', '5000', '60000', '1000000', 10_000n, 2_000n);
      refused(db, null, INSERT_ATTEMPT, 'o1', 1n, T, 1_004n, 'rolled-fail', '5000', '60000', '1000000', 1n, 10_001n);
      assert.deepEqual([...SCHEMA_V2_COPIES.attemptOutcomes].sort(), ['below-min-out', 'curve-complete', 'gate-closed', 'landed', 'read-early', 'read-failed', 'restart', 'rolled-fail', 'window-passed']);
      write(db, INSERT_ATTEMPT, 'o1', 1n, T, null, 'restart', '5000', '60000', '0', null, 10_000n);
    });
  });

  it('cost lines from 1 in order, of the listed kinds, only under a fill; never changed or deleted (P)', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'landed');
      refused(db, null, INSERT_COST, 'o1', 1n, 'base-fee', '5000');
      fill(db, 'o1', 'p1');
      refused(db, /cost lines are numbered in order from one/, INSERT_COST, 'o1', 2n, 'base-fee', '5000');
      refused(db, null, INSERT_COST, 'o1', 1n, 'bribe', '5000');
      SCHEMA_V2_COPIES.costKinds.forEach((kind, i) => costLine(db, 'o1', BigInt(i + 1), kind));
      refused(db, /a cost line is never changed/, "UPDATE cost_lines SET lamports = '0' WHERE order_id = 'o1'");
      refused(db, /a cost line is never deleted/, "DELETE FROM cost_lines WHERE order_id = 'o1'");
      for (let s = SCHEMA_V2_COPIES.costKinds.length + 1; s <= SCHEMA_V2_COPIES.maxCostLines; s += 1) {
        costLine(db, 'o1', BigInt(s));
      }
      refused(db, null, INSERT_COST, 'o1', BigInt(SCHEMA_V2_COPIES.maxCostLines + 1), 'base-fee', '5000');
    });
  });
});

describe('shadow fills: the 2x-cost shadow, apart from the books', () => {
  it('2x only, one per order it shadows, never changed or deleted', () => {
    withFresh((db) => {
      buyOrder(db, 1, 'landed');
      refused(db, null, INSERT_SHADOW, ...shadowArgs('o1', { multiplier: 1n }));
      refused(db, null, INSERT_SHADOW, ...shadowArgs('nope'));
      write(db, INSERT_SHADOW, ...shadowArgs('o1'));
      refused(db, null, INSERT_SHADOW, ...shadowArgs('o1'));
      refused(db, /a shadow fill is never changed/, "UPDATE shadow_fills SET tip = '0'");
      refused(db, /a shadow fill is never deleted/, 'DELETE FROM shadow_fills');
      assert.equal(count(db, 'fills'), 0n, 'the shadow is no settlement');
    });
  });
});

describe('the tripwires: the pause and the strategy modes change only right after their own audit row (review Q, risk 5)', () => {
  it('the pause is set only right after `engine:pause-set` or the owner\'s `owner:pause` (P)', () => {
    withFresh((db) => {
      const own = /the pause is set only right after its own audit row/;
      refused(db, own, SET_PAUSE, T, T);
      audit(db, 'engine:pause-set');
      audit(db, 'engine:apply-due'); // another row in between: not right after
      refused(db, own, SET_PAUSE, T, T);
      audit(db, 'engine:pause-set');
      write(db, SET_PAUSE, T, T);
      assert.equal(db.get('SELECT paused FROM flags')?.['paused'], 1n);
      audit(db, 'owner:unpause');
      write(db, CLEAR_PAUSE, T);
      audit(db, 'owner:pause');
      write(db, SET_PAUSE, T, T);
    });
  });

  it('the pause is lifted only right after the owner\'s `owner:unpause`; a stale one never stands in for a later pause (P)', () => {
    withFresh((db) => {
      const owner = /the pause is lifted only by the owner/;
      audit(db, 'engine:pause-set');
      write(db, SET_PAUSE, T, T);
      refused(db, owner, CLEAR_PAUSE, T);
      audit(db, 'owner:unpause');
      write(db, CLEAR_PAUSE, T);
      audit(db, 'engine:pause-set'); // the engine pauses again, after the owner's row
      write(db, SET_PAUSE, T, T);
      refused(db, owner, CLEAR_PAUSE, T);
      audit(db, 'server:reset-halt');
      refused(db, owner, CLEAR_PAUSE, T);
      db.transaction((tx) => auditTx(tx, 'owner:unpause', '{}', 'owner-server'));
      write(db, CLEAR_PAUSE, T);
      write(db, 'UPDATE flags SET updated_at = ? WHERE id = 1', T + 1n); // other columns need no row
    });
  });

  it('a mode changes only right after the matching row for that strategy: owner:off, owner:paper, owner:golive, or engine:demote from live (P)', () => {
    withFresh((db) => {
      const own = /a strategy mode changes only right after its own audit row/;
      refused(db, own, SET_MODE, 'paper', 'owner-paper', T, 'crowdflow');
      audit(db, 'owner:paper', forStrategy('momentum'));
      refused(db, own, SET_MODE, 'paper', 'owner-paper', T, 'crowdflow'); // another strategy's row
      audit(db, 'owner:off', forStrategy('crowdflow'));
      refused(db, own, SET_MODE, 'paper', 'owner-paper', T, 'crowdflow'); // another action
      audit(db, 'owner:paper', forStrategy('crowdflow'));
      write(db, SET_MODE, 'paper', 'owner-paper', T, 'crowdflow');
      audit(db, 'engine:demote', forStrategy('crowdflow'));
      refused(db, own, SET_MODE, 'live', 'owner-golive', T, 'crowdflow');
      audit(db, 'owner:golive', forStrategy('crowdflow'));
      write(db, SET_MODE, 'live', 'owner-golive', T, 'crowdflow');
      audit(db, 'engine:demote', forStrategy('crowdflow'));
      write(db, SET_MODE, 'paper', 'auto-demote', T, 'crowdflow');
      audit(db, 'engine:demote', forStrategy('crowdflow'));
      refused(db, own, SET_MODE, 'off', 'owner-off', T, 'crowdflow'); // a demote only from live to paper
      audit(db, 'owner:off', forStrategy('crowdflow'));
      write(db, SET_MODE, 'off', 'owner-off', T, 'crowdflow');
      audit(db, 'engine:demote', forStrategy('crowdflow'));
      refused(db, own, SET_MODE, 'paper', 'owner-paper', T, 'crowdflow'); // off to paper is the owner's
      assert.equal(modeOf(db, 'crowdflow'), 'off');
      write(db, 'UPDATE strategy_modes SET gate_since = ? WHERE strategy = ?', T + 5n, 'crowdflow'); // no mode change: no row
      write(db, SET_MODE, 'off', 'owner-off', T + 6n, 'crowdflow'); // the same mode again: no change
    });
  });
});

/** The sha256 of migration 2's SQL as released (a change needs migration 3). */
const PINNED_V2 = '9d07c7094edd71f84b69454c10ff95fea0fb6ee4da24e36abeeadb57a63c3c23';
