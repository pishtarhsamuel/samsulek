// Migration 3: Telegram's records (docs/ENGINE_DESIGN.md s.1.1, s.7, s.29, s.30; step 8g part 2). New tables, one
// index, two rows and triggers only, never an ALTER (STORAGE_DESIGN s.13.1 security 3); its sha256 is pinned in a
// test like the others'. The notes (scripts carry no comments):
// - telegram_auth: one row. The paired owner's numeric id (a person: 1 to 2^42 - 1) and when it was paired; the
//   pending pairing code as its sha256 only (the code itself is shown on the server's terminal and never stored),
//   issued ten minutes before it expires, with its wrong tries (four stand; the fifth burns the code). The code is
//   set only right after the server's own `server:pair-code` row, naming that row's id, a newer row than the last
//   code's (so one server row makes one code, burned or not); a code keeps its issue time (its expiry is tied to it
//   by a CHECK, so the trigger names the issue time only); the owner changes only right after the owner's own
//   `owner:pair` row written from Telegram, in the same write that burns a live code, within its ten minutes. So
//   re-pairing takes a new code from the server, and nothing unpairs. Wrong tries only go up by one.
// - telegram_offset: one row, the next getUpdates offset (0 to the largest update id + 1), stored before a batch is
//   handled; it may move lower (Telegram restarts its ids after a quiet week, s.29 item 3).
// - confirmations: one per command that needs a tap (/set, /rollback, /resume), keyed by its own nonce (`cf_` and
//   32 hex), bound to the paired owner's chat when it opens and to one action with exactly its arguments, open for
//   exactly 60 s; one open per chat (a new one supersedes the old); closed once, with its outcome, and otherwise
//   never changed; confirmed only within its 60 s and while its chat is still the paired owner. The prune deletes
//   old rows.
// - outbox: replies and alerts waiting to be sent: printable ASCII and line feeds, 1 to 1,000 characters; an alert
//   carries its severity and a count (coalesced), a reply neither but may carry a confirmation's nonce for its
//   buttons; queued first, then sent or dropped (with its reason) once, then final; a queued one is never deleted.
import { code, hex64, int, ms, msOrNull, u64 } from './codec.ts';
import type { Migration } from './migrations.ts';
import { inList } from './schema-v1.ts';

/** The values this schema copies, for the tests that tie them to their sources. */
export const SCHEMA_V3_COPIES = Object.freeze({
  /** The largest Telegram user or chat id (telegram/updates.ts ID_BOUND - 1; VERIFIED_FACTS s.12). */
  idMax: 2n ** 42n - 1n,
  /** The largest next offset: the largest update id + 1 (telegram/updates.ts MAX_UPDATE_ID). */
  maxOffset: 2_000_000_000,
  /** The longest text sent (telegram/transport.ts MAX_TEXT_CHARS; s.7). */
  maxText: 1_000,
  /** A pairing code lives ten minutes (s.7). */
  pairCodeMs: 600_000,
  /** Five wrong tries in total burn it (s.7). */
  pairTries: 5,
  /** A confirmation lives sixty seconds (s.7). */
  confirmMs: 60_000,
  /** A coalesced alert's count, at most. */
  maxCount: 1_000_000,
  confirmActions: Object.freeze(['set', 'rollback', 'resume'] as const),
  confirmOutcomes: Object.freeze(['confirmed', 'cancelled', 'expired', 'superseded'] as const),
  resumes: Object.freeze(['peak', 'streak'] as const),
  outboxKinds: Object.freeze(['reply', 'alert'] as const),
  /** app/faults.ts AlertSeverity. */
  severities: Object.freeze(['info', 'warn', 'bug', 'fatal'] as const),
  dropReasons: Object.freeze(['overflow', 'rejected'] as const),
});

const V3 = SCHEMA_V3_COPIES;
const oneOf = (c: string, values: readonly string[]): string => `(${c} IN ${inList(values)})`;
const orNull = (c: string, check: string): string => `(${c} IS NULL OR ${check})`;
const raise = (message: string): string => `BEGIN SELECT RAISE(ABORT, '${message}'); END;`;
const never = (table: string, what: 'UPDATE' | 'DELETE', message: string): string =>
  `CREATE TRIGGER ${table}_no_${what.toLowerCase()} BEFORE ${what} ON ${table}\n  ${raise(message)}`;
/** A person's or a chat's id, as Telegram gives it (positive: a private chat's id is its person's). */
const personId = (c: string): string => `(typeof(${c}) = 'integer' AND ${c} BETWEEN 1 AND ${V3.idMax})`;
/** An own nonce: `cf_` and 32 lower-case hex (core/ids.ts isOwnId('nonce')). */
const nonce = (c: string): string =>
  `(typeof(${c}) = 'text' AND octet_length(${c}) = length(${c}) AND length(${c}) = 35 AND substr(${c}, 1, 3) = 'cf_' AND substr(${c}, 4) NOT GLOB '*[^0-9a-f]*')`;
/** A tunable's name, as pending_changes.path takes it (storage/config-tree.ts isConfigPath checks it exactly). */
const configPath = (c: string): string =>
  `(typeof(${c}) = 'text' AND octet_length(${c}) = length(${c}) AND length(${c}) BETWEEN 3 AND 64 AND ${c} GLOB '[a-z]*.[a-zA-Z]*' AND ${c} NOT GLOB '*.*.*' AND ${c} NOT GLOB '*[^a-zA-Z0-9.]*')`;
/** Printable ASCII and line feeds only, 1 to 1,000 characters (the octet test also refuses NUL and non-ASCII). */
const messageText = (c: string): string =>
  `(typeof(${c}) = 'text' AND octet_length(${c}) = length(${c}) AND length(${c}) BETWEEN 1 AND ${V3.maxText} AND ${c} NOT GLOB ('*[^ -~' || char(10) || ']*'))`;
/** The newest audit row of all is this action by this actor (columns of `newest`: id, action, actor). */
const newestIs = (action: string, actor: string): string =>
  `(SELECT count(*) FROM (SELECT id, action, actor FROM audit_log ORDER BY id DESC LIMIT 1) AS newest WHERE newest.action = '${action}' AND newest.actor = '${actor}') = 1`;
const NEWEST_AUDIT_ID = '(SELECT coalesce(max(id), 0) FROM audit_log)';
const PAIRED_OWNER = '(SELECT owner_id FROM telegram_auth WHERE id = 1)';
const NEW_CODE = 'NEW.code_hash IS NOT NULL AND NEW.code_hash IS NOT OLD.code_hash';
const SAME_CODE = 'NEW.code_hash IS NOT NULL AND NEW.code_hash IS OLD.code_hash';

const SQL = [
  // ---- the paired owner and the pairing code
  `CREATE TABLE telegram_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_id INTEGER CHECK ${orNull('owner_id', personId('owner_id'))},
  paired_at INTEGER CHECK ${msOrNull('paired_at')},
  code_hash TEXT CHECK ${orNull('code_hash', hex64('code_hash'))},
  code_issued_at INTEGER CHECK ${msOrNull('code_issued_at')},
  code_expires_at INTEGER CHECK ${msOrNull('code_expires_at')},
  code_tries INTEGER NOT NULL CHECK ${int('code_tries', 0, V3.pairTries - 1)},
  code_audit_id INTEGER CHECK ${orNull('code_audit_id', int('code_audit_id', 1, Number.MAX_SAFE_INTEGER))},
  updated_at INTEGER NOT NULL CHECK ${ms('updated_at')},
  CHECK ((owner_id IS NULL) = (paired_at IS NULL)),
  CHECK ((code_hash IS NULL) = (code_issued_at IS NULL)),
  CHECK ((code_hash IS NULL) = (code_expires_at IS NULL)),
  CHECK (code_hash IS NULL OR code_expires_at = code_issued_at + ${V3.pairCodeMs}),
  CHECK (code_hash IS NULL OR code_audit_id IS NOT NULL),
  CHECK (code_hash IS NOT NULL OR code_tries = 0)
) STRICT;`,
  'INSERT INTO telegram_auth (id, owner_id, paired_at, code_hash, code_issued_at, code_expires_at, code_tries, code_audit_id, updated_at) VALUES (1, NULL, NULL, NULL, NULL, NULL, 0, NULL, 0);',
  never('telegram_auth', 'DELETE', 'the Telegram owner row is never deleted'),
  `CREATE TRIGGER telegram_auth_code_set BEFORE UPDATE ON telegram_auth
  WHEN ${NEW_CODE} AND NOT (${newestIs('server:pair-code', 'owner-server')} AND NEW.code_audit_id IS ${NEWEST_AUDIT_ID}
    AND (OLD.code_audit_id IS NULL OR NEW.code_audit_id > OLD.code_audit_id) AND NEW.code_tries = 0)
  ${raise('a pairing code is set only right after the server pair-code row, naming it, with no tries')}`,
  `CREATE TRIGGER telegram_auth_code_link BEFORE UPDATE OF code_audit_id ON telegram_auth
  WHEN NEW.code_audit_id IS NOT OLD.code_audit_id AND NOT (${NEW_CODE})
  ${raise('the code audit link changes only with a new code')}`,
  `CREATE TRIGGER telegram_auth_code_kept BEFORE UPDATE ON telegram_auth
  WHEN ${SAME_CODE} AND NEW.code_issued_at IS NOT OLD.code_issued_at
  ${raise('a pairing code keeps its issue and expiry')}`,
  `CREATE TRIGGER telegram_auth_tries BEFORE UPDATE OF code_tries ON telegram_auth
  WHEN ${SAME_CODE} AND NEW.code_tries <> OLD.code_tries AND NEW.code_tries <> OLD.code_tries + 1
  ${raise('wrong tries go up one at a time')}`,
  `CREATE TRIGGER telegram_auth_paired BEFORE UPDATE ON telegram_auth
  WHEN (NEW.owner_id IS NOT OLD.owner_id OR NEW.paired_at IS NOT OLD.paired_at) AND NOT (NEW.owner_id IS NOT NULL
    AND ${newestIs('owner:pair', 'owner-telegram')} AND OLD.code_hash IS NOT NULL AND NEW.code_hash IS NULL
    AND NEW.paired_at >= OLD.code_issued_at AND NEW.paired_at < OLD.code_expires_at)
  ${raise('the owner is paired only right after the owner pair row, burning a live code')}`,
  // ---- the update offset
  `CREATE TABLE telegram_offset (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_offset INTEGER CHECK ${orNull('next_offset', int('next_offset', 0, V3.maxOffset))},
  updated_at INTEGER NOT NULL CHECK ${ms('updated_at')}
) STRICT;`,
  'INSERT INTO telegram_offset (id, next_offset, updated_at) VALUES (1, NULL, 0);',
  never('telegram_offset', 'DELETE', 'the Telegram offset row is never deleted'),
  // ---- the owner's confirmations
  `CREATE TABLE confirmations (
  nonce TEXT NOT NULL PRIMARY KEY CHECK ${nonce('nonce')},
  chat_id INTEGER NOT NULL CHECK ${personId('chat_id')},
  action TEXT NOT NULL CHECK ${oneOf('action', V3.confirmActions)},
  path TEXT CHECK ${orNull('path', configPath('path'))},
  value TEXT CHECK ${orNull('value', u64('value'))},
  which TEXT CHECK ${orNull('which', oneOf('which', V3.resumes))},
  created_at INTEGER NOT NULL CHECK ${ms('created_at')},
  expires_at INTEGER NOT NULL CHECK ${ms('expires_at')},
  closed_at INTEGER CHECK ${msOrNull('closed_at')},
  outcome TEXT CHECK ${orNull('outcome', oneOf('outcome', V3.confirmOutcomes))},
  CHECK ((action = 'set') = (path IS NOT NULL)),
  CHECK ((action = 'set') = (value IS NOT NULL)),
  CHECK ((action = 'resume') = (which IS NOT NULL)),
  CHECK (expires_at = created_at + ${V3.confirmMs}),
  CHECK ((closed_at IS NULL) = (outcome IS NULL))
) STRICT;`,
  'CREATE UNIQUE INDEX confirmations_one_open ON confirmations (chat_id) WHERE closed_at IS NULL;',
  `CREATE TRIGGER confirmations_open BEFORE INSERT ON confirmations
  WHEN NEW.closed_at IS NOT NULL OR NEW.chat_id IS NOT ${PAIRED_OWNER}
  ${raise('a confirmation opens only for the paired owner')}`,
  `CREATE TRIGGER confirmations_closed_once BEFORE UPDATE ON confirmations
  WHEN OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL
    OR NEW.nonce IS NOT OLD.nonce OR NEW.chat_id IS NOT OLD.chat_id OR NEW.action IS NOT OLD.action OR NEW.path IS NOT OLD.path
    OR NEW.value IS NOT OLD.value OR NEW.which IS NOT OLD.which OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
  ${raise('a confirmation is closed once and otherwise never changed')}`,
  `CREATE TRIGGER confirmations_in_time BEFORE UPDATE ON confirmations
  WHEN NEW.outcome = 'confirmed' AND (NEW.closed_at < OLD.created_at OR NEW.closed_at >= OLD.expires_at OR OLD.chat_id IS NOT ${PAIRED_OWNER})
  ${raise('a confirmation is confirmed only within its 60 seconds, by the paired owner')}`,
  // ---- the outbox
  `CREATE TABLE outbox (
  id INTEGER PRIMARY KEY CHECK (id >= 1),
  kind TEXT NOT NULL CHECK ${oneOf('kind', V3.outboxKinds)},
  severity TEXT CHECK ${orNull('severity', oneOf('severity', V3.severities))},
  code TEXT NOT NULL CHECK ${code('code')},
  text TEXT NOT NULL CHECK ${messageText('text')},
  count INTEGER NOT NULL CHECK ${int('count', 1, V3.maxCount)},
  confirm_nonce TEXT CHECK ${orNull('confirm_nonce', nonce('confirm_nonce'))},
  created_at INTEGER NOT NULL CHECK ${ms('created_at')},
  send_after INTEGER NOT NULL CHECK ${ms('send_after')},
  updated_at INTEGER NOT NULL CHECK ${ms('updated_at')},
  sent_at INTEGER CHECK ${msOrNull('sent_at')},
  dropped_at INTEGER CHECK ${msOrNull('dropped_at')},
  drop_reason TEXT CHECK ${orNull('drop_reason', oneOf('drop_reason', V3.dropReasons))},
  CHECK ((kind = 'alert') = (severity IS NOT NULL)),
  CHECK (kind = 'alert' OR count = 1),
  CHECK (confirm_nonce IS NULL OR kind = 'reply'),
  CHECK (sent_at IS NULL OR dropped_at IS NULL),
  CHECK ((dropped_at IS NULL) = (drop_reason IS NULL))
) STRICT;`,
  `CREATE TRIGGER outbox_queued BEFORE INSERT ON outbox
  WHEN NEW.sent_at IS NOT NULL OR NEW.dropped_at IS NOT NULL OR NEW.send_after < NEW.created_at
  ${raise('a message is queued first')}`,
  `CREATE TRIGGER outbox_final BEFORE UPDATE ON outbox
  WHEN OLD.sent_at IS NOT NULL OR OLD.dropped_at IS NOT NULL OR NEW.count < OLD.count
    OR NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.severity IS NOT OLD.severity OR NEW.code IS NOT OLD.code OR NEW.text IS NOT OLD.text
    OR NEW.confirm_nonce IS NOT OLD.confirm_nonce OR NEW.created_at IS NOT OLD.created_at OR NEW.send_after IS NOT OLD.send_after
  ${raise('a message is sent or dropped once, and only its count grows while it waits')}`,
  `CREATE TRIGGER outbox_kept BEFORE DELETE ON outbox
  WHEN OLD.sent_at IS NULL AND OLD.dropped_at IS NULL
  ${raise('a message is never deleted while queued')}`,
].join('\n');

export const SCHEMA_V3: Migration = Object.freeze({ version: 3, name: 'schema-v3', sql: `${SQL}\n` });
