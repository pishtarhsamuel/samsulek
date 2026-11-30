// Migration 2: the paper engine's settlement record and two tripwires (docs/ENGINE_DESIGN.md s.2, step 8a).
// New tables and triggers only, never an ALTER (STORAGE_DESIGN s.13.1 security 3), and its sha256 is pinned
// in a test like migration 1's. The notes (scripts carry no comments):
// - fills: one row per order, its settlement (STORAGE_DESIGN s.12.1): a fill names its own order in the
//   order's final status, so T3 moves the order first and writes the fill in the same transaction; an order
//   that did not land moved nothing but fees, so its swap amounts are zero. Never changed, never deleted.
// - attempts and cost_lines: per order, numbered from 1 in order, under their fill; append-only. The sums
//   of an order's cost lines equal its fill's columns: the code checks that in T3 (s.3 step 6).
// - shadow_fills: the 2x-cost shadow (step 8i), keyed by the order it shadows; no token, no plan.
// - the tripwires (review Q, risk 5): the pause is set only right after an engine `engine:pause-set` or the
//   owner's `owner:pause` row and lifted only right after the owner's `owner:unpause`; a strategy's mode
//   changes only right after the matching row for that strategy (`owner:off`, `owner:paper`, `owner:golive`,
//   or the engine's `engine:demote` from live to paper). "Right after" is the newest audit row of all, as
//   for KILL: every such change writes its row first, so a stale owner row can never stand in for a later
//   change, and no clock takes part.
import { id, int, ms, slot, u64 } from './codec.ts';
import type { Migration } from './migrations.ts';
import { inList, SCHEMA_V1_COPIES } from './schema-v1.ts';

/** The lists this schema copies, for the tests that tie them to their sources. */
export const SCHEMA_V2_COPIES = Object.freeze({
  fillStatuses: Object.freeze(['landed', 'failed', 'expired'] as const),
  attemptOutcomes: Object.freeze(['landed', 'gate-closed', 'window-passed', 'read-failed', 'read-early', 'curve-complete', 'below-min-out', 'rolled-fail', 'restart'] as const),
  costKinds: Object.freeze(['venue-fee', 'base-fee', 'priority-fee', 'tip', 'rent-paid', 'rent-refunded', 'venue-rent'] as const),
  /** At most this many attempts an order (HARD_CAPS.exitAttemptsPerWindow; ENGINE_DESIGN s.4, C59). */
  maxAttempts: 3,
  /** Cost lines an order, at most: three attempts of two fees, and the five swap lines. */
  maxCostLines: 16,
  /** A paper latency, at most (a day: anything longer is a bug, never a fill). */
  maxLatencyMs: 86_400_000,
});

const V2 = SCHEMA_V2_COPIES;
const oneOf = (c: string, values: readonly string[]): string => `(${c} IN ${inList(values)})`;
const raise = (message: string): string => `BEGIN SELECT RAISE(ABORT, '${message}'); END;`;
const never = (table: string, what: 'UPDATE' | 'DELETE', message: string): string =>
  `CREATE TRIGGER ${table}_no_${what.toLowerCase()} BEFORE ${what} ON ${table}\n  ${raise(message)}`;
/** The newest audit row of all matches `condition` (columns of `newest`: id, action, actor, detail_json). */
const newestIs = (condition: string): string =>
  `(SELECT count(*) FROM (SELECT id, action, actor, detail_json FROM audit_log ORDER BY id DESC LIMIT 1) AS newest WHERE ${condition}) = 1`;
const OWNER = "newest.actor IN ('owner-telegram', 'owner-server')";
const ENGINE = "newest.actor = 'engine'";
const FOR_STRATEGY = "json_extract(newest.detail_json, '$.strategy') IS NEW.strategy";
/** The swap columns of a fill; zero unless it landed. */
const SWAP = ['in_amount', 'out_amount', 'venue_fee', 'tip', 'rent_paid', 'rent_refunded'] as const;
const fillColumns = (multiplier: 1 | 2): string =>
  [
    `  kind TEXT NOT NULL CHECK ${oneOf('kind', SCHEMA_V1_COPIES.orderKinds)},`,
    `  status TEXT NOT NULL CHECK ${oneOf('status', V2.fillStatuses)},`,
    ...[...SWAP, 'network_fee'].map((c) => `  ${c} TEXT NOT NULL CHECK ${u64(c)},`),
    `  fill_slot INTEGER CHECK (fill_slot IS NULL OR ${slot('fill_slot')}),`,
    `  latency_ms INTEGER NOT NULL CHECK ${int('latency_ms', 0, V2.maxLatencyMs)},`,
    `  seed TEXT NOT NULL CHECK ${id('seed')},`,
    `  cost_multiplier INTEGER NOT NULL CHECK (cost_multiplier = ${multiplier}),`,
    `  at INTEGER NOT NULL CHECK ${ms('at')},`,
    "  CHECK ((status = 'landed') = (fill_slot IS NOT NULL)),",
    `  CHECK (status = 'landed' OR (${SWAP.map((c) => `${c} = '0'`).join(' AND ')}))`,
  ].join('\n');

const SQL = [
  // ---- the settlement record
  `CREATE TABLE fills (
  order_id TEXT NOT NULL PRIMARY KEY REFERENCES orders (id),
  position_id TEXT NOT NULL REFERENCES positions (id),
${fillColumns(1)}
) STRICT;`,
  `CREATE TRIGGER fills_for_final_order BEFORE INSERT ON fills
  WHEN NOT EXISTS (SELECT 1 FROM orders AS o WHERE o.id = NEW.order_id AND o.position_id = NEW.position_id AND o.kind = NEW.kind AND o.status = NEW.status)
  ${raise('a fill names its own order, in the final status of that order')}`,
  never('fills', 'UPDATE', 'a fill is never changed'),
  never('fills', 'DELETE', 'a fill is never deleted'),
  `CREATE TABLE attempts (
  order_id TEXT NOT NULL REFERENCES fills (order_id),
  n INTEGER NOT NULL CHECK ${int('n', 1, V2.maxAttempts)},
  at INTEGER NOT NULL CHECK ${ms('at')},
  read_slot INTEGER CHECK (read_slot IS NULL OR ${slot('read_slot')}),
  outcome TEXT NOT NULL CHECK ${oneOf('outcome', V2.attemptOutcomes)},
  base_fee TEXT NOT NULL CHECK ${u64('base_fee')},
  priority_fee TEXT NOT NULL CHECK ${u64('priority_fee')},
  quoted_out TEXT NOT NULL CHECK ${u64('quoted_out')},
  roll_bps INTEGER CHECK (roll_bps IS NULL OR ${int('roll_bps', 0, 9_999)}),
  p_fail_bps INTEGER NOT NULL CHECK ${int('p_fail_bps', 0, 10_000)},
  PRIMARY KEY (order_id, n)
) STRICT;`,
  `CREATE TRIGGER attempts_in_order BEFORE INSERT ON attempts
  WHEN NEW.n IS NOT (SELECT coalesce(max(n), 0) + 1 FROM attempts WHERE order_id = NEW.order_id)
  ${raise('attempts are numbered in order from one')}`,
  never('attempts', 'UPDATE', 'an attempt is never changed'),
  never('attempts', 'DELETE', 'an attempt is never deleted'),
  `CREATE TABLE cost_lines (
  order_id TEXT NOT NULL REFERENCES fills (order_id),
  seq INTEGER NOT NULL CHECK ${int('seq', 1, V2.maxCostLines)},
  kind TEXT NOT NULL CHECK ${oneOf('kind', V2.costKinds)},
  lamports TEXT NOT NULL CHECK ${u64('lamports')},
  PRIMARY KEY (order_id, seq)
) STRICT;`,
  `CREATE TRIGGER cost_lines_in_order BEFORE INSERT ON cost_lines
  WHEN NEW.seq IS NOT (SELECT coalesce(max(seq), 0) + 1 FROM cost_lines WHERE order_id = NEW.order_id)
  ${raise('cost lines are numbered in order from one')}`,
  never('cost_lines', 'UPDATE', 'a cost line is never changed'),
  never('cost_lines', 'DELETE', 'a cost line is never deleted'),
  `CREATE TABLE shadow_fills (
  order_id TEXT NOT NULL PRIMARY KEY REFERENCES orders (id),
${fillColumns(2)}
) STRICT;`,
  never('shadow_fills', 'UPDATE', 'a shadow fill is never changed'),
  never('shadow_fills', 'DELETE', 'a shadow fill is never deleted'),
  // ---- the tripwires
  `CREATE TRIGGER flags_pause_set BEFORE UPDATE OF paused ON flags
  WHEN OLD.paused = 0 AND NEW.paused = 1 AND NOT ${newestIs(`(newest.action = 'engine:pause-set' AND ${ENGINE}) OR (newest.action = 'owner:pause' AND ${OWNER})`)}
  ${raise('the pause is set only right after its own audit row')}`,
  `CREATE TRIGGER flags_pause_clear BEFORE UPDATE OF paused ON flags
  WHEN OLD.paused = 1 AND NEW.paused = 0 AND NOT ${newestIs(`newest.action = 'owner:unpause' AND ${OWNER}`)}
  ${raise('the pause is lifted only by the owner')}`,
  `CREATE TRIGGER strategy_modes_audited BEFORE UPDATE OF mode ON strategy_modes
  WHEN NEW.mode IS NOT OLD.mode AND NOT ${newestIs(
    `${FOR_STRATEGY} AND ((NEW.mode = 'off' AND newest.action = 'owner:off' AND ${OWNER}) OR (NEW.mode = 'paper' AND newest.action = 'owner:paper' AND ${OWNER}) OR (NEW.mode = 'paper' AND OLD.mode = 'live' AND newest.action = 'engine:demote' AND ${ENGINE}) OR (NEW.mode = 'live' AND newest.action = 'owner:golive' AND ${OWNER}))`,
  )}
  ${raise('a strategy mode changes only right after its own audit row')}`,
].join('\n');

export const SCHEMA_V2: Migration = Object.freeze({ version: 2, name: 'schema-v2', sql: `${SQL}\n` });
