// A database file as an older build left it, with at least one row in every table of migrations 1 to 4, for the upgrade
// tests of migration 4 (PHASE3_DESIGN s.22.2) and of migration 5 (s.24.19). Raw SQL through the wrapper, so each row passed its own CHECKs and
// triggers. Every id is synthetic.
import assert from 'node:assert/strict';
import path from 'node:path';
import { MIGRATIONS, migrateWith, type MigrateOptions, type Migration } from '../../../src/storage/migrations.ts';
import { SCHEMA_V1 } from '../../../src/storage/schema-v1.ts';
import { SCHEMA_V2 } from '../../../src/storage/schema-v2.ts';
import { SCHEMA_V3 } from '../../../src/storage/schema-v3.ts';
import { SCHEMA_V4 } from '../../../src/storage/schema-v4.ts';
import { wrapConnection, type Db, type Statement, type Tx } from '../../../src/storage/sqlite.ts';
import { count, dump, fileDb, rawDb } from './helpers.ts';

export const OLD_NOW = Date.UTC(2026, 11, 1, 12);
const T = BigInt(OLD_NOW);
export type OldVersion = 1 | 2 | 3 | 4;
/** The list an old build of each version knew. */
export const OLD_LISTS: Readonly<Record<OldVersion, readonly Migration[]>> = Object.freeze({ 1: [SCHEMA_V1], 2: [SCHEMA_V1, SCHEMA_V2], 3: [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3], 4: [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4] });
const TABLE_COUNT: Readonly<Record<OldVersion, number>> = Object.freeze({ 1: 17, 2: 21, 3: 25, 4: 28 });

export const upgradeOptions = (dir: string, afterMs = 0, allowFresh = false): MigrateOptions => ({ now: () => OLD_NOW + afterMs, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh });

const hash = (n: number): string => n.toString(16).padStart(64, '0');

function audit(tx: Tx, id: number, actor: string, action: string): void {
  tx.run('INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)', BigInt(id), T, actor, action, '{}', hash(id - 1), hash(id));
}

function rowsOfV1(tx: Tx): void {
  audit(tx, 1, 'engine', 'engine:halt-set');
  tx.run("INSERT INTO halt_reasons (reason, set_at, set_audit_id) VALUES ('disk-db', ?, 1)", T);
  tx.run("INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', '{\"a\":\"1\"}', '[]', NULL)", T);
  tx.run("INSERT INTO pending_changes (path, from_value, to_value, source, requested_at, apply_at) VALUES ('risk.perTradeBps', '100', '18446744073709551615', 'owner', ?, ?)", T, T + 864_000_000n);
  tx.run('UPDATE flags SET halt_cleared_at = ?, updated_at = ? WHERE id = 1', T, T);
  tx.run("INSERT INTO entry_bans (kind, key, until, reason, set_at) VALUES ('mint-ban', 'MintB', NULL, 'rug', ?)", T);
  tx.run("INSERT INTO entry_counts (day, count) VALUES ('2026-12-01', 1)");
  tx.run("UPDATE day_state SET day = '2026-12-01', day_start = '550000000', last_equity = '540000000', peak = '560000000', updated_at = ? WHERE mode = 'paper'", T);
  tx.run("INSERT INTO equity_snapshots (mode, at, equity, stop_equity) VALUES ('paper', ?, '540000000', NULL)", T);
  tx.run("INSERT INTO ledger_accounts (mode, sol, total_deposits, total_withdrawals, updated_at) VALUES ('paper', '500000000', '550000000', '0', ?)", T);
  tx.run("INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES ('p1', 'MintA', 'crowdflow', 'paper', 'opening', ?, '50000000', '400000', ?)", T, T);
  tx.run(
    "INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, created_at, inputs_as_of, reasons_json, inputs_json) VALUES ('i1', 'entry', 'paper', 'crowdflow', 'MintA', 'p1', 'normal', 7000, NULL, NULL, NULL, ?, ?, '[]', '{}')",
    T,
    T,
  );
  tx.run("INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES ('i1', ?, 1, NULL, '[]', '50000000', NULL, NULL, 1000, 1)", T);
  tx.run(
    "INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at, consumed_at, consumed_slot) VALUES ('t1', 'i1', 'p1', 'paper', 'buy', 0, ?, '50000000', '1000', 1000, 1025, ?, ?, 1010)",
    hash(7),
    T,
    T,
  );
  tx.run(
    "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES ('o1', 'i1', 't1', 'p1', 'paper', 'buy', 'approved', ?, '{}', '50000000', '1000', '50000000', 1000, ?, ?)",
    hash(7),
    T,
    T,
  );
  tx.run("UPDATE orders SET status = 'submitted' WHERE id = 'o1'");
  tx.run("UPDATE orders SET status = 'landed' WHERE id = 'o1'");
}

const FILL_COLUMNS = 'kind, status, in_amount, out_amount, venue_fee, tip, rent_paid, rent_refunded, network_fee, fill_slot, latency_ms, seed, cost_multiplier, at';
const FILL_VALUES = "'buy', 'landed', '50000000', '1000000', '625000', '0', '2039280', '0', '65000', 1004, 2400, 'sd-1'";

function rowsOfV2(tx: Tx): void {
  tx.run(`INSERT INTO fills (order_id, position_id, ${FILL_COLUMNS}) VALUES ('o1', 'p1', ${FILL_VALUES}, 1, ?)`, T);
  tx.run(`INSERT INTO shadow_fills (order_id, ${FILL_COLUMNS}) VALUES ('o1', ${FILL_VALUES}, 2, ?)`, T);
  tx.run("INSERT INTO attempts (order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps) VALUES ('o1', 1, ?, 1004, 'landed', '5000', '60000', '1000000', 1234, 2000)", T);
  tx.run("INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES ('o1', 1, 'base-fee', '5000')");
}

function rowsOfV3(tx: Tx): void {
  audit(tx, 2, 'owner-server', 'server:pair-code');
  tx.run('UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_audit_id = 2, updated_at = ? WHERE id = 1', hash(9), T, T + 600_000n, T);
  audit(tx, 3, 'owner-telegram', 'owner:pair');
  tx.run('UPDATE telegram_auth SET owner_id = 4242, paired_at = ?, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, updated_at = ? WHERE id = 1', T + 1n, T);
  tx.run('UPDATE telegram_offset SET next_offset = 17, updated_at = ? WHERE id = 1', T);
  tx.run(
    "INSERT INTO confirmations (nonce, chat_id, action, path, value, which, created_at, expires_at, closed_at, outcome) VALUES (?, 4242, 'rollback', NULL, NULL, NULL, ?, ?, NULL, NULL)",
    `cf_${hash(1).slice(32)}`,
    T,
    T + 60_000n,
  );
  tx.run(
    "INSERT INTO outbox (kind, severity, code, text, count, confirm_nonce, created_at, send_after, updated_at, sent_at, dropped_at, drop_reason) VALUES ('alert', 'warn', 'exit-blocked', 'exit blocked', 1, NULL, ?, ?, ?, NULL, NULL, NULL)",
    T,
    T,
    T,
  );
}

/** One coin's address, built here: 32 characters of base58 that name nothing. */
const COIN = 'Mint'.repeat(10);

function rowsOfV4(tx: Tx): void {
  tx.run("INSERT INTO safety_verdicts (at, mint, venue, verdict, reason, failed_check) VALUES (?, ?, 'pumpswap', 'reject', 'top10-high', 'holders')", T, COIN);
  tx.run(
    "INSERT INTO flow_minutes (at, mint, minutes, coins, why, legs, buys, no_user_legs, sol_legs, distinct_buyers, distinct_sellers, left_out_legs, buy_lamports, sell_lamports) VALUES (?, ?, 1, 3, 'gap-free', 5, 4, 0, 5, 3, 1, 0, '900000000', '100000000')",
    T,
    COIN,
  );
  tx.run('INSERT INTO flow_baselines (hour, marker_per_min) VALUES (?, 12)', T - (T % 3_600_000n));
}

export const tablesOf = (db: Db): string[] => db.all("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map((r) => String(r['name']));
export const versionOf = (db: Db): unknown => db.get('SELECT max(version) AS v FROM schema_migrations')?.['v'];

/** `bot.sqlite` in `dir` at an old version, with a row in every table it has (checked here), closed again. */
export function oldFile(dir: string, version: OldVersion, more: (tx: Tx) => void = () => undefined): string {
  const file = path.join(dir, 'bot.sqlite');
  const db = fileDb(file);
  try {
    migrateWith(db, OLD_LISTS[version], upgradeOptions(dir, 0, true));
    db.transaction((tx) => {
      [rowsOfV1, rowsOfV2, rowsOfV3, rowsOfV4].slice(0, version).forEach((fill) => fill(tx));
      more(tx);
    });
    const tables = tablesOf(db);
    assert.equal(tables.length, TABLE_COUNT[version]);
    for (const t of tables) {
      assert.ok(count(db, t) > 0n, `the fixture has a row in ${t}`);
    }
  } finally {
    db.close();
  }
  return file;
}

interface Dump {
  readonly schema: readonly { readonly name: string }[];
  readonly rows: readonly (readonly [string, readonly { readonly version?: string }[]])[];
}

/**
 * The part of a dump that was there before: every object and row of `before` as `after` holds it now (a later
 * migration's version row is left out). Equal texts mean that an upgrade touched nothing old.
 */
export function oldPart(before: string, after: string): string {
  const was = JSON.parse(before) as Dump;
  const is = JSON.parse(after) as Dump;
  const names = new Set(was.schema.map((o) => o.name));
  const versions = was.rows.find(([t]) => t === 'schema_migrations')?.[1].length ?? 0;
  return JSON.stringify({
    schema: is.schema.filter((o) => names.has(o.name)),
    rows: is.rows.filter(([t]) => names.has(t)).map(([t, rows]) => [t, t === 'schema_migrations' ? rows.slice(0, versions) : rows]),
  });
}

/** What the dump of a file is now: opened as the bot does, never created. */
export function dumpOf(file: string): string {
  const db = fileDb(file, false);
  try {
    return dump(db);
  } finally {
    db.close();
  }
}

/** The statements of a migration's script, each as SQLite would run it: every one starts a line with CREATE or INSERT. */
const statementsOf = (sql: string): string[] => sql.split(/(?<=;)\n(?=CREATE |INSERT )/);

/**
 * The bot's own handle on `file`, but every write of a migration first calls `hook` with its number (from 1) and what it
 * is: BEGIN, each statement of the script by itself, the version row, COMMIT. A hook that throws an SQLite error or
 * kills the process stops the upgrade at exactly that write. `maxPages`: the disk is full after that many more pages.
 */
export function hookedDb(file: string, hook: (n: number, what: string) => void, maxPages: number | null = null): Db {
  const raw = rawDb(file);
  if (maxPages !== null) {
    const pages = raw.prepare('PRAGMA page_count').get()?.['page_count'] as bigint;
    raw.exec(`PRAGMA max_page_count = ${pages + BigInt(maxPages)}`);
  }
  let n = 0;
  const write = (what: string): void => {
    n += 1;
    hook(n, what);
  };
  return wrapConnection(
    {
      exec: (sql) => {
        const own = MIGRATIONS.some((m) => m.sql === sql);
        for (const one of own ? statementsOf(sql) : [sql]) {
          if (sql !== 'ROLLBACK') {
            write(one.split(/\s+/).slice(0, 3).join(' '));
          }
          raw.exec(one);
        }
      },
      prepare: (sql) => {
        const real = raw.prepare(sql) as unknown as Statement;
        if (!sql.startsWith('INSERT INTO schema_migrations')) {
          return real;
        }
        return {
          run: (...p) => {
            write('the version row');
            return real.run(...p);
          },
          get: (...p) => real.get(...p),
          all: (...p) => real.all(...p),
          columns: () => real.columns(),
        };
      },
      get isTransaction() {
        return raw.isTransaction;
      },
      setAuthorizer: (callback) => raw.setAuthorizer(callback),
      close: () => raw.close(),
    },
    file,
    false,
  );
}

/** An error as node:sqlite throws it, with SQLite's own result code. */
export const sqliteFault = (errcode: number): Error => Object.assign(new Error('injected by the test'), { code: 'ERR_SQLITE_ERROR', errcode });
