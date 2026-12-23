// Migration 5: the owner's stop requests (docs/PHASE3_DESIGN.md s.24.6 and s.24.19; step 3k-2). One table, two unique
// indexes and four triggers, never an ALTER, no row; its sha256 is pinned in a test like the others'. The notes (scripts
// carry no comments):
// - owner_requests: a question asked by /kill, /panic, /sell or /resume pause, and, once its button was pressed, the order.
//   A kill or an unpause is done in the same write; a panic or a sell stays open until the engine finishes it.
// - it opens only for the paired owner, as a question. It is confirmed once, within its 60 s, by that owner, and only right
//   after the owner's own audit row for that kind, which audit_id names: so the engine cannot confirm one for itself.
//   Nothing else of a row ever changes, and an unfinished one is never deleted.
// - covers_to: a panic covers the positions opened up to then (the later of the button's time and the newest opened_at, so a
//   clock that stepped back leaves none out).
// - one open question per chat, one open order per kind and position.
import { int, ms, msOrNull } from './codec.ts';
import type { Migration } from './migrations.ts';
import { inList } from './schema-v1.ts';

/** The values this schema copies, for the tests that tie them to their sources. */
export const SCHEMA_V5_COPIES = Object.freeze({
  kinds: Object.freeze(['kill', 'panic', 'sell', 'unpause'] as const),
  outcomes: Object.freeze(['expired', 'cancelled', 'superseded', 'done', 'gave-up'] as const),
  /** The largest Telegram user or chat id (schema-v3's idMax). */
  idMax: 2n ** 42n - 1n,
  /** A question lives sixty seconds (s.7). */
  confirmMs: 60_000,
});

const V5 = SCHEMA_V5_COPIES;
const oneOf = (c: string, values: readonly string[]): string => `(${c} IN ${inList(values)})`;
const orNull = (c: string, check: string): string => `(${c} IS NULL OR ${check})`;
const raise = (message: string): string => `BEGIN SELECT RAISE(ABORT, '${message}'); END;`;
/** An own nonce: `cf_` and 32 lower-case hex (core/ids.ts isOwnId('nonce')). */
const nonce = (c: string): string =>
  `(typeof(${c}) = 'text' AND octet_length(${c}) = length(${c}) AND length(${c}) = 35 AND substr(${c}, 1, 3) = 'cf_' AND substr(${c}, 4) NOT GLOB '*[^0-9a-f]*')`;
const rowId = (c: string): string => int(c, 1, Number.MAX_SAFE_INTEGER);
const PAIRED_OWNER = '(SELECT owner_id FROM telegram_auth WHERE id = 1)';
const NEWEST_AUDIT_ID = '(SELECT coalesce(max(id), 0) FROM audit_log)';
/** The newest audit row of all is the owner's, from Telegram, for this kind of request. */
const OWNER_ROW =
  "(SELECT count(*) FROM (SELECT id, action, actor FROM audit_log ORDER BY id DESC LIMIT 1) AS newest WHERE newest.action = 'owner:' || NEW.kind AND newest.actor = 'owner-telegram') = 1";
const changed = (...columns: readonly string[]): string => columns.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');

const SQL = [
  `CREATE TABLE owner_requests (
  id INTEGER PRIMARY KEY CHECK (id >= 1),
  kind TEXT NOT NULL CHECK ${oneOf('kind', V5.kinds)},
  position_id TEXT REFERENCES positions (id),
  nonce TEXT NOT NULL UNIQUE CHECK ${nonce('nonce')},
  chat_id INTEGER NOT NULL CHECK (typeof(chat_id) = 'integer' AND chat_id BETWEEN 1 AND ${V5.idMax}),
  created_at INTEGER NOT NULL CHECK ${ms('created_at')},
  expires_at INTEGER NOT NULL CHECK ${ms('expires_at')},
  confirmed_at INTEGER CHECK ${msOrNull('confirmed_at')},
  covers_to INTEGER CHECK ${msOrNull('covers_to')},
  audit_id INTEGER UNIQUE CHECK ${orNull('audit_id', rowId('audit_id'))},
  finished_at INTEGER CHECK ${msOrNull('finished_at')},
  outcome TEXT CHECK ${orNull('outcome', oneOf('outcome', V5.outcomes))},
  CHECK ((kind = 'sell') = (position_id IS NOT NULL)),
  CHECK (expires_at = created_at + ${V5.confirmMs}),
  CHECK ((confirmed_at IS NULL) = (audit_id IS NULL)),
  CHECK ((finished_at IS NULL) = (outcome IS NULL)),
  CHECK ((covers_to IS NOT NULL) = (kind = 'panic' AND confirmed_at IS NOT NULL)),
  CHECK (covers_to IS NULL OR covers_to >= confirmed_at),
  CHECK (outcome IS NULL OR outcome NOT IN ('expired', 'cancelled') OR confirmed_at IS NULL),
  CHECK (outcome IS NULL OR outcome NOT IN ('done', 'gave-up') OR confirmed_at IS NOT NULL),
  CHECK (outcome IS NULL OR outcome <> 'gave-up' OR kind IN ('panic', 'sell')),
  CHECK (kind IN ('panic', 'sell') OR confirmed_at IS NULL OR outcome IS 'done')
) STRICT;`,
  'CREATE UNIQUE INDEX owner_requests_one_question ON owner_requests (chat_id) WHERE confirmed_at IS NULL AND finished_at IS NULL;',
  "CREATE UNIQUE INDEX owner_requests_one_order ON owner_requests (kind, coalesce(position_id, '')) WHERE confirmed_at IS NOT NULL AND finished_at IS NULL;",
  `CREATE TRIGGER owner_requests_open BEFORE INSERT ON owner_requests
  WHEN NEW.confirmed_at IS NOT NULL OR NEW.covers_to IS NOT NULL OR NEW.audit_id IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.outcome IS NOT NULL
    OR NEW.chat_id IS NOT ${PAIRED_OWNER}
  ${raise('a request opens as a question, only for the paired owner')}`,
  `CREATE TRIGGER owner_requests_fixed BEFORE UPDATE ON owner_requests
  WHEN OLD.finished_at IS NOT NULL
    OR ${changed('id', 'kind', 'position_id', 'nonce', 'chat_id', 'created_at', 'expires_at')}
    OR (OLD.confirmed_at IS NOT NULL AND (${changed('confirmed_at', 'covers_to', 'audit_id')}))
    OR ((OLD.confirmed_at IS NOT NULL OR NEW.confirmed_at IS NULL) AND NEW.finished_at IS NULL)
  ${raise('a request is confirmed once and finished once, and otherwise never changed')}`,
  `CREATE TRIGGER owner_requests_confirmed BEFORE UPDATE ON owner_requests
  WHEN OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL AND NOT (NEW.confirmed_at >= OLD.created_at AND NEW.confirmed_at < OLD.expires_at
    AND OLD.chat_id IS ${PAIRED_OWNER} AND NEW.audit_id IS ${NEWEST_AUDIT_ID} AND ${OWNER_ROW})
  ${raise('a request is confirmed only within its 60 seconds, by the paired owner, right after the owner row it names')}`,
  `CREATE TRIGGER owner_requests_kept BEFORE DELETE ON owner_requests
  WHEN OLD.finished_at IS NULL
  ${raise('an unfinished request is never deleted')}`,
].join('\n');

export const SCHEMA_V5: Migration = Object.freeze({ version: 5, name: 'schema-v5', sql: `${SQL}\n` });
