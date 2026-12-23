// Migration 4, the data plane's records (docs/PHASE3_DESIGN.md s.22.2, step 3i-1): what each vet said, the flow of the
// busiest coins once a minute, and one reading an hour. Three STRICT tables and three triggers, nothing else, its SQL
// pinned. Every list and range is tied to its source; every column is tried at its edges by direct SQL, every CHECK
// between columns both ways, and no column can hold a tag, a signature or a person's address (D13). A row is never
// changed and may be deleted. Raw SQL through the wrapper, as the tests of migrations 1 to 3 do. The upgrade is in
// schema-v4-upgrade.test.ts. Written before src/storage/schema-v4.ts.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ruleVersionOf } from '../../../src/app/data-plane.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import { base58Of, base64UrlOf } from '../../../src/core/encode.ts';
import { MAX_TIMESTAMP_MS } from '../../../src/core/time.ts';
import { U64_MAX } from '../../../src/core/units.ts';
import { createBaselines, type HourReading } from '../../../src/fomo/anchors.ts';
import type { CompletenessWhy } from '../../../src/fomo/audit.ts';
import { FLOW_RULES, type FlowWindow } from '../../../src/fomo/flow.ts';
import { VENUES } from '../../../src/risk/plan.ts';
import { HOLDER_RULES } from '../../../src/safety/holders.ts';
import type { RejectCode } from '../../../src/safety/policy.ts';
import { VET_CHECKS, type ProbeOutcome, type VetVerdict } from '../../../src/safety/vet.ts';
import { MIGRATIONS, migrate, migrateWith } from '../../../src/storage/migrations.ts';
import { SCHEMA_V1 } from '../../../src/storage/schema-v1.ts';
import { SCHEMA_V2 } from '../../../src/storage/schema-v2.ts';
import { SCHEMA_V3 } from '../../../src/storage/schema-v3.ts';
import { SCHEMA_V4, SCHEMA_V4_COPIES } from '../../../src/storage/schema-v4.ts';
import type { Db, SqlCell, StorageErrorCode } from '../../../src/storage/sqlite.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { mintOf } from '../ingest/pool-fixtures.ts';
import { count, fileDb, memDb, rawDb, removeDir, storageError, tempDir } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 23, 12);
const T = BigInt(NOW);
const HOUR = 3_600_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_MS = BigInt(MAX_TIMESTAMP_MS);
const I64_MAX = 2n ** 63n - 1n;
const C = SCHEMA_V4_COPIES;

const db: Db = memDb();
migrate(db, { now: () => NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
after(() => db.close());

// ---------------------------------------------------------------- the lists, from their sources (a new member does not compile)

const members = <K extends string>(all: Record<K, 1>): K[] => Object.keys(all) as K[];
const REASONS = members<Exclude<RejectCode, 'busy'>>({
  'venue-unsupported': 1, 'venue-changed': 1, 'layout-newer': 1, 'quote-not-sol': 1, 'fee-unexpected': 1, 'curve-complete': 1, 'curve-progress': 1,
  'token-program-unknown': 1, 'mint-malformed': 1, 'tlv-malformed': 1, 'extension-unknown': 1, 'extension-rejected': 1, 'mint-authority': 1,
  'freeze-authority': 1, 'metadata-mutable': 1, 'metadata-unreadable': 1, mayhem: 1, 'too-young': 1, 'liquidity-low': 1, 'holders-sum-mismatch': 1,
  'holders-too-many': 1, 'top10-high': 1, 'creator-high': 1, 'creator-unreadable': 1, 'cost-rule': 1, 'probe-honeypot': 1, 'probe-mismatch': 1,
  'probe-loss-high': 1, 'probe-no-holder': 1, 'probe-inconclusive': 1, 'probe-log-flood': 1, 'probe-venue-disabled': 1, 'read-failed': 1,
  'stale-read': 1, internal: 1, 'venue-disabled': 1,
});
const OUTCOMES = members<ProbeOutcome>({
  pass: 1, honeypot: 1, mismatch: 1, 'loss-high': 1, inconclusive: 1, 'no-holder': 1, 'log-flood': 1, 'venue-disabled': 1, 'curve-complete': 1, 'build-failed': 1, 'read-failed': 1,
});
const WHYS = members<CompletenessWhy>({ 'gap-free': 1, audited: 1, pending: 1, 'hard-gap': 1, 'open-gap': 1, 'slot-unknown': 1, unaudited: 1, 'too-few': 1, 'coverage-low': 1 });
const VERDICTS = members<VetVerdict['verdict']>({ pass: 1, reject: 1 });
const TOKEN_PROGRAMS = members<TokenProgram>({ spl: 1, 'token-2022': 1 });
const MINUTES = members<`${FlowWindow['minutes']}`>({ 1: 1, 5: 1, 15: 1 }).map(Number);

// ---------------------------------------------------------------- rows

type Cells = Readonly<Record<string, SqlCell>>;
type Table = 'safety_verdicts' | 'flow_minutes' | 'flow_baselines';

/** A reject with every column set. */
const FULL: Cells = {
  at: T, mint: mintOf(0), venue: 'pumpswap', verdict: 'reject', reason: 'top10-high', failed_check: 'holders', rule_version: 'r1-0123456789abcdef', slot: 390_000_000n,
  token_program: 'spl', liquidity: '85000000000', pool_min_trade: '55000000', cost_min_bps: 310n, cost_max_bps: 290n, holder_accounts: 900n, holder_owners: 850n,
  top10_bps: 3_100n, largest_bps: 900n, venue_held_bps: 4_000n, creator_bps: 120n, probe_outcome: 'loss-high', probe_attempts: 2n, probe_loss_bps: 410n,
};
/** The least a verdict holds: an internal error before anything was read. */
const BARE: Cells = { ...Object.fromEntries(Object.keys(FULL).map((c) => [c, null])), at: T, mint: mintOf(0), venue: 'pump-curve', verdict: 'reject', reason: 'internal' };
const PASS: Cells = { ...FULL, verdict: 'pass', reason: null, failed_check: null, probe_outcome: 'pass' };
const FLOW: Cells = {
  at: T, mint: mintOf(0), minutes: 1n, coins: 250n, why: 'gap-free', legs: 20_000n, buys: 30n, no_user_legs: 2n, sol_legs: 38n, distinct_buyers: 21n, distinct_sellers: 9n,
  left_out_legs: 3n, buy_lamports: '900000000', sell_lamports: '300000000', median_buy: '20000000', top_buyer_bps: 1_500n, same_slot_bps: 200n, same_size_bps: 0n, acceleration_bps: 18_000n,
};
const HOUR_ROW: Cells = { hour: (T / HOUR) * HOUR, marker_per_min: 146n, decode_bps: 9_900n, signer_ratio_bps: 11_000n, fee_ratio_bps: 9_000n };
const BASE: Readonly<Record<Table, Cells>> = { safety_verdicts: FULL, flow_minutes: FLOW, flow_baselines: HOUR_ROW };
const TABLES = Object.keys(BASE) as Table[];

const insertOf = (table: Table, cells: Cells): string => `INSERT INTO ${table} (${Object.keys(cells).join(', ')}) VALUES (${Object.keys(cells).map(() => '?').join(', ')})`;
const add = (table: Table, over: Cells = {}, base = BASE[table]): number => db.transaction((tx) => tx.run(insertOf(table, { ...base, ...over }), ...Object.values({ ...base, ...over })));
const shown = (over: Cells): string => JSON.stringify(over, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
const clear = (table: Table): number => db.transaction((tx) => tx.run(`DELETE FROM ${table}`));

/** The row goes in, reads back as it was given, and is taken out again. */
function takes(table: Table, over: Cells, base = BASE[table]): void {
  try {
    assert.equal(add(table, over, base), 1);
  } catch (e) {
    assert.fail(`${table} refuses ${shown(over)}: ${String(e)}`);
  }
  const { id: _id, ...row } = { id: null, ...db.get(`SELECT * FROM ${table}`) };
  const { id: _given, ...want } = { id: null, ...base, ...over };
  assert.deepEqual(row, want);
  assert.equal(clear(table), 1, 'a delete is allowed');
}

/** A constraint refuses the row, and nothing of it is there. */
function refuses(table: Table, over: Cells, base = BASE[table], code: StorageErrorCode = 'constraint'): void {
  try {
    storageError(() => add(table, over, base), code);
  } catch (e) {
    clear(table);
    assert.fail(`${table} must refuse ${shown(over)}: ${String(e)}`);
  }
  assert.equal(count(db, table), 0n);
}

// ---------------------------------------------------------------- the columns: what is in range, what is just outside

interface Column {
  readonly name: string;
  readonly type: 'TEXT' | 'INTEGER';
  readonly nullable: boolean;
  readonly good: readonly SqlCell[];
  readonly bad: readonly SqlCell[];
  /** The row it is tried in, where the table's own would let another rule decide. */
  readonly base?: Cells;
}
type Opts = { readonly nullable?: boolean; readonly base?: Cells };

const int = (name: string, lo: bigint, hi: bigint, o: Opts = {}): Column => ({
  name, type: 'INTEGER', nullable: o.nullable ?? false, good: [lo, hi], bad: hi === I64_MAX ? [lo - 1n] : [lo - 1n, hi + 1n], ...(o.base === undefined ? {} : { base: o.base }),
});
const intOrNull = (name: string, lo: bigint, hi: bigint): Column => int(name, lo, hi, { nullable: true });
const text = (name: string, good: readonly string[], bad: readonly string[], o: Opts = {}): Column => ({ name, type: 'TEXT', nullable: o.nullable ?? false, good, bad, ...(o.base === undefined ? {} : { base: o.base }) });
const WORDS = [...new Set([...VENUES, ...VERDICTS, ...REASONS, ...VET_CHECKS, ...TOKEN_PROGRAMS, ...OUTCOMES, ...WHYS, 'busy', 'voided', 'queue-full', 'token2022', 'unknown'])];
/** One of the list, exactly: every word of the other lists and every near miss is refused. */
const oneOf = (name: string, list: readonly string[], o: Opts = {}): Column =>
  text(name, list, [...WORDS.filter((w) => !list.includes(w)), ...list.flatMap((w) => [w.toUpperCase(), `${w} `, `${w}\u0000`]), '', ...list.map((w) => w.slice(0, -1)).filter((w) => !list.includes(w))], o);
const amount = (name: string, nullable: boolean): Column => text(name, ['0', '1', U64_MAX.toString()], ['', '-1', '01', '1.5', '1e3', ' 1', '1\u0000', (U64_MAX + 1n).toString(), '100000000000000000000'], { nullable });
const bpsOrNull = (name: string): Column => intOrNull(name, 0n, 10_000n);

const LONGEST = base58Of(new Uint8Array(32).fill(255));
const MINT = text('mint', [mintOf(1), '1'.repeat(32), LONGEST], ['', '2'.repeat(31), '2'.repeat(45), `${mintOf(1).slice(0, 42)}0`, `${mintOf(1).slice(0, 42)}l`, `${mintOf(1).slice(0, 42)} `, `${mintOf(1)}\u0000`]);
const RULE = 'r1-0123456789abcdef';

const COLUMNS: Readonly<Record<Table, readonly Column[]>> = {
  safety_verdicts: [
    int('id', 1n, I64_MAX, { nullable: true }),
    int('at', 0n, MAX_MS),
    MINT,
    oneOf('venue', VENUES),
    // a pass that also names a reason: only the list of verdicts can refuse a third word there
    { ...oneOf('verdict', ['reject'], { base: { ...BARE, rule_version: RULE, pool_min_trade: '1', probe_outcome: 'pass', probe_attempts: 1n } }) },
    oneOf('reason', REASONS, { nullable: true }),
    oneOf('failed_check', VET_CHECKS, { nullable: true }),
    text('rule_version', [RULE, 'r1-ffffffffffffffff', ruleVersionOf(DEFAULT_TUNABLES)], [
      RULE.slice(0, -1), `${RULE}0`, RULE.toUpperCase(), 'r1-0123456789ABCDEF', 'r2-0123456789abcdef', 'R1-0123456789abcdef', 'r1_0123456789abcdef', 'r1-0123456789abcdeg', '0123456789abcdef', `${RULE.slice(0, -1)} `, `${RULE.slice(0, -1)}\u0000`, `${RULE}\u0000`, `${RULE}\u0000abc`, '',
    ], { nullable: true }),
    int('slot', 0n, I64_MAX, { nullable: true }),
    oneOf('token_program', TOKEN_PROGRAMS, { nullable: true }),
    amount('liquidity', true),
    amount('pool_min_trade', true),
    intOrNull('cost_min_bps', 0n, MAX_SAFE),
    intOrNull('cost_max_bps', 0n, MAX_SAFE),
    intOrNull('holder_accounts', 0n, BigInt(HOLDER_RULES.maxAccounts)),
    intOrNull('holder_owners', 0n, BigInt(HOLDER_RULES.maxAccounts)),
    ...['top10_bps', 'largest_bps', 'venue_held_bps', 'creator_bps'].map(bpsOrNull),
    oneOf('probe_outcome', OUTCOMES, { nullable: true }),
    intOrNull('probe_attempts', 0n, 3n),
    intOrNull('probe_loss_bps', -MAX_SAFE, MAX_SAFE),
  ],
  flow_minutes: [
    int('at', 0n, MAX_MS),
    MINT,
    { ...int('minutes', 1n, 15n, { base: { ...FLOW, acceleration_bps: null } }), good: [1n, 5n, 15n], bad: [-1n, 0n, 2n, 4n, 6n, 10n, 14n, 16n, 30n, 60n] },
    int('coins', 1n, BigInt(FLOW_RULES.maxMints)),
    oneOf('why', WHYS),
    int('legs', 0n, BigInt(FLOW_RULES.maxLegs), { base: { ...FLOW, buys: 0n, no_user_legs: 0n, sol_legs: 0n } }),
    ...['buys', 'no_user_legs', 'sol_legs', 'distinct_buyers', 'distinct_sellers', 'left_out_legs'].map((c) => int(c, 0n, BigInt(FLOW_RULES.maxLegs))),
    amount('buy_lamports', false),
    amount('sell_lamports', false),
    amount('median_buy', true),
    ...['top_buyer_bps', 'same_slot_bps', 'same_size_bps'].map(bpsOrNull),
    intOrNull('acceleration_bps', 0n, MAX_SAFE),
  ],
  flow_baselines: [
    { ...int('hour', 0n, (MAX_MS / HOUR) * HOUR), bad: [-HOUR, -1n, 1n, HOUR / 2n, HOUR - 1n, HOUR + 1n, T + 1n, (MAX_MS / HOUR + 1n) * HOUR] },
    intOrNull('marker_per_min', 1n, 1_000_000n),
    intOrNull('decode_bps', 9_000n, 10_000n),
    intOrNull('signer_ratio_bps', 0n, 1_000_000n),
    intOrNull('fee_ratio_bps', 0n, 1_000_000n),
  ],
};

// ---------------------------------------------------------------- the migration text (as the tests of migrations 1 to 3)

function bareWords(sql: string): string[] {
  return sql.replace(/'[^']*'|"[^"]*"/g, ' ').match(/\w+/g)?.map((w) => w.toUpperCase()) ?? [];
}

describe('migration 4: what it creates', () => {
  it('follows migration 3 and is recorded; three tables and three triggers, no index, no row', () => {
    assert.deepEqual(MIGRATIONS.slice(0, 4), [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4]);
    assert.deepEqual([SCHEMA_V4.version, SCHEMA_V4.name], [4, 'schema-v4']);
    const rows = db.all('SELECT version, name, sha256 FROM schema_migrations ORDER BY version').map((r) => ({ ...r }));
    assert.deepEqual(rows, MIGRATIONS.map((m) => ({ version: BigInt(m.version), name: m.name, sha256: createHash('sha256').update(m.sql, 'utf8').digest('hex') })));
    // an index would show here, an automatic one (a rowid table's own primary key) included
    const added = db.all("SELECT type, name, tbl_name FROM sqlite_schema WHERE tbl_name IN ('safety_verdicts', 'flow_minutes', 'flow_baselines') ORDER BY type, name").map((r) => `${String(r['type'])} ${String(r['name'])}`);
    assert.deepEqual(added, ['table flow_baselines', 'table flow_minutes', 'table safety_verdicts', 'trigger flow_baselines_no_update', 'trigger flow_minutes_no_update', 'trigger safety_verdicts_no_update']);
    assert.equal(db.get("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'")?.['n'], 25n + 3n + 1n); // the last one is migration 5's
    for (const t of TABLES) {
      assert.equal(count(db, t), 0n, t);
    }
    assert.deepEqual([...db.quickCheck(), ...db.foreignKeyCheck()], []);
  });

  it('never changes once released: its SQL is pinned by sha256', () => {
    assert.equal(createHash('sha256').update(SCHEMA_V4.sql, 'utf8').digest('hex'), PINNED_V4);
  });

  it('the text: only CREATE TABLE and CREATE TRIGGER, no comment, each RAISE one quoted message; the schema and its copies are frozen', () => {
    const words = bareWords(SCHEMA_V4.sql);
    for (const banned of ['ALTER', 'DROP', 'PRAGMA', 'VACUUM', 'ATTACH', 'REPLACE', 'INDEX', 'INSERT', 'DELETE', 'REFERENCES', 'DEFAULT', 'UNIQUE']) {
      assert.ok(!words.includes(banned), banned);
    }
    assert.ok(!SCHEMA_V4.sql.includes('--') && !SCHEMA_V4.sql.includes('/*'));
    assert.deepEqual(words.flatMap((w, i) => (w === 'CREATE' ? [words[i + 1]] : [])).sort(), ['TABLE', 'TABLE', 'TABLE', 'TRIGGER', 'TRIGGER', 'TRIGGER']);
    const raises = SCHEMA_V4.sql.match(/\bRAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)/g) ?? [];
    assert.deepEqual([raises.length, words.filter((w) => w === 'RAISE').length], [3, 3]);
    assert.ok(Object.isFrozen(SCHEMA_V4) && Object.isFrozen(C));
    for (const [name, v] of Object.entries(C)) {
      assert.ok(Object.isFrozen(v), name); // a number is
    }
  });

  it('every table is STRICT, flow_minutes alone without a rowid; the columns are exactly the design\'s, with no default and no foreign key', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, 'bot.sqlite');
      const made = fileDb(file);
      migrate(made, { now: () => NOW, backupDir: dir, nodeVersion: 'v26.13.0', allowFresh: true });
      made.close();
      const raw = rawDb(file, { readOnly: true });
      try {
        const keys: Record<Table, readonly string[]> = { safety_verdicts: ['id'], flow_minutes: ['at', 'mint', 'minutes'], flow_baselines: ['hour'] };
        for (const t of TABLES) {
          const list = raw.prepare("SELECT strict, wr FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(t);
          assert.deepEqual({ ...list }, { strict: 1n, wr: t === 'flow_minutes' ? 1n : 0n }, t);
          const columns = raw.prepare('SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)').all(t);
          const want = COLUMNS[t].map((c) => ({ name: c.name, type: c.type, notnull: c.nullable ? 0n : 1n, dflt_value: null, pk: BigInt(keys[t].indexOf(c.name) + 1), hidden: 0n }));
          assert.deepEqual(columns.map((c) => ({ ...c })), want, t);
          assert.deepEqual(raw.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(t), [], t);
        }
      } finally {
        raw.close();
      }
    } finally {
      removeDir(dir);
    }
  });
});

describe('the copies: each equal to its source', () => {
  it('every list is its source\'s, without busy among the reasons; none has a word long enough to be a tag', () => {
    const lists: [readonly (string | number)[], readonly (string | number)[], number][] = [
      [C.venues, VENUES, 3],
      [C.verdicts, VERDICTS, 2],
      [C.reasons, REASONS, 36],
      [C.checks, VET_CHECKS, 13],
      [C.tokenPrograms, TOKEN_PROGRAMS, 2],
      [C.probeOutcomes, OUTCOMES, 11],
      [C.whys, WHYS, 9],
      [C.minutes, MINUTES, 3],
    ];
    for (const [copy, source, n] of lists) {
      assert.deepEqual([...copy].sort(), [...source].sort());
      assert.equal(copy.length, n, String(copy[0]));
      assert.ok(copy.every((w) => String(w).length <= 21), 'a tag has 22 characters');
    }
    assert.ok(!(C.reasons as readonly string[]).includes('busy'));
    assert.deepEqual([C.maxCoins, C.maxLegs, C.maxAccounts], [FLOW_RULES.maxMints, FLOW_RULES.maxLegs, HOLDER_RULES.maxAccounts]);
    assert.deepEqual([C.maxCoins, C.maxLegs, C.maxAccounts], [2_000, 20_000, 20_000]);
  });

  it('flow_baselines takes a reading exactly when fomo/anchors.ts takes it back, at every edge of every number', () => {
    const fields = { marker_per_min: 'markerPerMin', decode_bps: 'decodeShareBps', signer_ratio_bps: 'signerRatioBps', fee_ratio_bps: 'feeRatioBps' } as const;
    const hour = Number(HOUR_ROW['hour']);
    const reading = { hourUtcMs: hour, markerPerMin: 146, decodeShareBps: 9_900, signerRatioBps: 11_000, feeRatioBps: 9_000 };
    const seen = { taken: 0, refused: 0 };
    for (const [column, field] of Object.entries(fields)) {
      for (const v of [null, -1, 0, 1, 2, 8_999, 9_000, 9_001, 9_999, 10_000, 10_001, 999_999, 1_000_000, 1_000_001]) {
        const loads = createBaselines().load([{ ...reading, [field]: v } as HourReading], NOW + 3_600_000) === 0;
        (loads ? takes : refuses)('flow_baselines', { [column]: v === null ? null : BigInt(v) });
        seen[loads ? 'taken' : 'refused'] += 1;
      }
    }
    assert.ok(seen.taken >= 30 && seen.refused >= 10, JSON.stringify(seen));
  });
});

describe('every column at its edges, by direct SQL', () => {
  for (const table of TABLES) {
    it(`${table}: each value in range is stored as given; one outside, a wrong type, and a null where none may be are refused`, () => {
      takes(table, {});
      if (table === 'safety_verdicts') {
        takes(table, {}, BARE); // so every other column may be null
        takes(table, {}, PASS);
      }
      for (const c of COLUMNS[table]) {
        const base = c.base ?? BASE[table];
        for (const v of c.good) {
          takes(table, { [c.name]: v }, base);
        }
        const blob = Uint8Array.from(String(c.good[0]), (ch) => ch.charCodeAt(0));
        for (const v of [...c.bad, ...(c.nullable ? [] : [null])]) {
          refuses(table, { [c.name]: v }, base);
        }
        // a rowid's wrong type is SQLite's "datatype mismatch", every other column's a constraint
        for (const v of [blob, ...(c.type === 'INTEGER' ? ['x', '', '1.5'] : [])]) {
          refuses(table, { [c.name]: v }, base, c.name === 'id' || c.name === 'hour' ? 'other' : 'constraint');
        }
      }
    });
  }

  it('where a flow row or an hour may be null it is, one column at a time; the hour never, on an empty table and beside a row', () => {
    for (const [table, columns] of [['flow_minutes', COLUMNS.flow_minutes], ['flow_baselines', COLUMNS.flow_baselines]] as const) {
      for (const c of columns.filter((x) => x.nullable)) {
        takes(table, { [c.name]: null });
      }
    }
    // SQLite puts the next number where an INTEGER PRIMARY KEY is null, NOT NULL or not: only the whole-hour rule refuses it
    add('flow_baselines');
    storageError(() => add('flow_baselines', { hour: null }), 'constraint');
    assert.equal(clear('flow_baselines'), 1);
  });

  it('verdict rows are numbered from 1 when no id is given; the same coin may be vetted again at the same time', () => {
    for (const _n of [1, 2, 3]) {
      add('safety_verdicts');
    }
    assert.deepEqual(db.all('SELECT id FROM safety_verdicts ORDER BY id').map((r) => r['id']), [1n, 2n, 3n]);
    assert.equal(clear('safety_verdicts'), 3);
  });

  it('one flow row per time, coin and window; one row per hour', () => {
    add('flow_minutes');
    add('flow_baselines');
    storageError(() => add('flow_minutes', { legs: 40n }), 'constraint');
    storageError(() => add('flow_baselines', { marker_per_min: 1n }), 'constraint');
    add('flow_minutes', { at: T + 1n });
    add('flow_minutes', { mint: mintOf(1) });
    add('flow_minutes', { minutes: 5n, acceleration_bps: null });
    add('flow_baselines', { hour: (HOUR_ROW['hour'] as bigint) + HOUR });
    assert.deepEqual([clear('flow_minutes'), clear('flow_baselines')], [4, 2]);
  });
});

describe('the CHECKs between columns, both ways', () => {
  const V = 'safety_verdicts';

  it('a pass has no reason and a reject has one', () => {
    refuses(V, { reason: 'internal' }, PASS);
    refuses(V, { reason: null });
    refuses(V, { reason: null }, BARE);
  });

  it('a reject names the check that failed, except an internal error, which may', () => {
    takes(V, { reason: 'internal', failed_check: null });
    takes(V, { reason: 'internal' });
    for (const reason of REASONS.filter((r) => r !== 'internal')) {
      refuses(V, { reason, failed_check: null });
      refuses(V, { reason }, BARE);
    }
  });

  it('a pass has no failed check, and has its rule version, its least trade and a passed probe; a reject needs none of them', () => {
    refuses(V, { failed_check: 'age' }, PASS);
    refuses(V, { rule_version: null }, PASS);
    refuses(V, { pool_min_trade: null }, PASS);
    refuses(V, { probe_outcome: null, probe_attempts: null, probe_loss_bps: null }, PASS);
    for (const outcome of OUTCOMES.filter((o) => o !== 'pass')) {
      refuses(V, { probe_outcome: outcome }, PASS);
    }
    // what it does not ask of a pass
    const free = ['slot', 'token_program', 'liquidity', 'cost_min_bps', 'cost_max_bps', 'holder_accounts', 'holder_owners', 'top10_bps', 'largest_bps', 'venue_held_bps', 'creator_bps', 'probe_loss_bps'];
    takes(V, Object.fromEntries(free.map((c) => [c, null])), PASS);
    takes(V, { rule_version: null });
    takes(V, { pool_min_trade: null });
    takes(V, { probe_outcome: 'pass' });
  });

  it('the five holder numbers are there together or not at all (all 32 ways); the creator\'s share only with them', () => {
    const five = ['holder_accounts', 'holder_owners', 'top10_bps', 'largest_bps', 'venue_held_bps'];
    for (let mask = 0; mask < 32; mask += 1) {
      const over = { ...Object.fromEntries(five.map((c, i) => [c, (mask >> i) & 1 ? 7n : null])), creator_bps: null };
      (mask === 0 || mask === 31 ? takes : refuses)(V, over);
    }
    refuses(V, Object.fromEntries(five.map((c) => [c, null]))); // FULL's creator share stands alone
    refuses(V, { creator_bps: 0n }, BARE);
  });

  it('a probe outcome and its attempts are there together; a loss only with an outcome', () => {
    refuses(V, { probe_outcome: null, probe_loss_bps: null });
    refuses(V, { probe_attempts: null });
    refuses(V, { probe_outcome: null, probe_attempts: null });
    takes(V, { probe_outcome: null, probe_attempts: null, probe_loss_bps: null });
    takes(V, { probe_loss_bps: null });
  });

  it('buys, legs without a user and legs paid in SOL are at most the legs, each by itself', () => {
    const zero = { legs: 40n, buys: 0n, no_user_legs: 0n, sol_legs: 0n };
    for (const c of ['buys', 'no_user_legs', 'sol_legs']) {
      takes('flow_minutes', { ...zero, [c]: 40n });
      refuses('flow_minutes', { ...zero, [c]: 41n });
    }
    takes('flow_minutes', { legs: 40n, buys: 40n, no_user_legs: 40n, sol_legs: 40n }); // not summed
  });

  it('an acceleration stands on the 1 minute row only', () => {
    for (const minutes of [5n, 15n]) {
      takes('flow_minutes', { minutes, acceleration_bps: null });
      refuses('flow_minutes', { minutes });
      refuses('flow_minutes', { minutes, acceleration_bps: 0n });
    }
  });
});

describe('no person\'s mark fits any column (D13)', () => {
  it('a 22-character tag, a signature, and in every column but the coin\'s own an address, are refused in each text column', () => {
    const tag = (fill: number): string => base64UrlOf(Uint8Array.from({ length: 16 }, (_v, i) => (fill * 37 + i * 91) & 255));
    // tags are random: one may be digits only, or look like a rule version or the start of an address
    const tags = [tag(1), tag(2), '1234567890123456789012', '1111111111111111111111', 'r1-0123456789abcdef012', 'reject-reject-reject-x'];
    const signature = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => 255 - i));
    for (const table of TABLES) {
      for (const c of COLUMNS[table].filter((x) => x.type === 'TEXT')) {
        for (const v of [...tags, signature, ...(c.name === 'mint' ? [] : [mintOf(9), LONGEST])]) {
          assert.ok(v.length !== 22 || tags.includes(v));
          refuses(table, { [c.name]: v }, c.base);
        }
      }
    }
    assert.ok(tags.every((t) => t.length === 22));
  });
});

describe('a stored verdict is a record, never a permission (s.22.14, security 3)', () => {
  /** Everything of a database but the table itself whose name, table or SQL has `safety_verdicts` in it, in any case. */
  const naming = (of: Db): readonly string[] =>
    of
      .all('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name')
      .filter((r) => `${String(r['name'])} ${String(r['tbl_name'])} ${String(r['sql'])}`.toLowerCase().includes('safety_verdicts'))
      .map((r) => `${String(r['type'])} ${String(r['name'])}`)
      .filter((x) => x !== 'table safety_verdicts');

  it('over the whole migrated database, whatever its last migration: only its own trigger names it', () => {
    assert.equal(db.get('SELECT max(version) AS v FROM schema_migrations')?.['v'], BigInt(MIGRATIONS.length), 'every migration there is');
    assert.deepEqual(naming(db), ['trigger safety_verdicts_no_update']);
  });

  it('the search sees each kind of thing a later migration could add (P: a foreign key, an index, a trigger on it or on another table that asks it, in any case); a view the wrapper refuses, in a migration too', () => {
    const later = (sql: string): Db => {
      const other = memDb();
      const next = MIGRATIONS.length + 1;
      try {
        migrateWith(other, [...MIGRATIONS, { version: next, name: `schema-v${String(next)}`, sql: `${sql};` }], { now: () => NOW, backupDir: null, nodeVersion: 'v26.13.0', allowFresh: true });
        return other;
      } catch (e) {
        other.close();
        throw e;
      }
    };
    storageError(() => later('CREATE VIEW later AS SELECT mint FROM safety_verdicts'), 'denied');
    for (const [sql, want] of [
      ['CREATE TABLE later (v INTEGER REFERENCES safety_verdicts (id)) STRICT', 'table later'],
      ['CREATE INDEX later ON safety_verdicts (mint)', 'index later'],
      ['CREATE TRIGGER later BEFORE INSERT ON intents WHEN NOT EXISTS (SELECT 1 FROM SAFETY_VERDICTS) BEGIN SELECT RAISE(ABORT, \'no\'); END', 'trigger later'],
      ['CREATE TRIGGER later AFTER DELETE ON safety_verdicts BEGIN SELECT 1; END', 'trigger later'],
    ] as const) {
      const other = later(sql);
      try {
        assert.deepEqual(naming(other), [want, 'trigger safety_verdicts_no_update'].sort(), sql);
      } finally {
        other.close();
      }
    }
  });
});

describe('a row is never changed, and may be deleted', () => {
  const MESSAGE: Readonly<Record<Table, string>> = {
    safety_verdicts: 'a safety verdict is never changed',
    flow_minutes: 'a flow row is never changed',
    flow_baselines: 'a baseline hour is never changed',
  };
  for (const table of TABLES) {
    it(`${table}: an UPDATE of any column is refused with its message, one that changes nothing and an upsert too; a DELETE works`, () => {
      add(table);
      const before = db.get(`SELECT * FROM ${table}`);
      const refused = (sql: string, ...params: SqlCell[]): void => {
        assert.equal(storageError(() => db.transaction((tx) => tx.run(sql, ...params)), 'constraint').detail, MESSAGE[table], sql);
      };
      for (const c of COLUMNS[table]) {
        refused(`UPDATE ${table} SET ${c.name} = ${c.name}`);
      }
      refused(`UPDATE ${table} SET ${table === 'flow_baselines' ? 'marker_per_min' : 'at'} = 1`);
      if (table === 'flow_baselines') {
        const cells = { ...HOUR_ROW, marker_per_min: 1n };
        refused(`${insertOf(table, cells)} ON CONFLICT (hour) DO UPDATE SET marker_per_min = 1`, ...Object.values(cells));
        assert.equal(db.transaction((tx) => tx.run(`${insertOf(table, cells)} ON CONFLICT (hour) DO NOTHING`, ...Object.values(cells))), 0, 'the first reading stays');
      }
      assert.deepEqual(db.get(`SELECT * FROM ${table}`), before);
      assert.equal(clear(table), 1);
    });
  }
});

/**
 * The sha256 of migration 4's SQL as released (a change needs migration 5); tests/architecture/fixture-scan.test.ts holds it too.
 */
const PINNED_V4 = 'fa0493311253f42f2406b78ac379b9079beb42392c791c67af1fb8358fc878f2';
