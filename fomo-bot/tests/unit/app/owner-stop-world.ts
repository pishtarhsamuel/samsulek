// Shared by the tests of the owner's stop commands (docs/PHASE3_DESIGN.md s.24.19, step 3k-2): a paired owner over the day
// world, the real handler on a database whose n-th transaction the test can make fail at any statement, and the exact words
// of every reply, copied from the design (never built from src/). Every id is made up here.
import assert from 'node:assert/strict';
import { handleOwnerUpdate, type OwnerHandled, type OwnerHandlerDeps } from '../../../src/app/owner.ts';
import { messageTextProblem } from '../../../src/core/redact.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { readFlags } from '../../../src/storage/repo-flags.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { claimPairing } from '../../../src/storage/repo-telegram.ts';
import { StorageError, type Db, type StorageErrorCode, type Tx } from '../../../src/storage/sqlite.ts';
import { checkOwner, pairClaimOf, pairCodeHash, type OwnerUpdate } from '../../../src/telegram/auth.ts';
import { OWNER, nonceOf, overDb, positionOf, rows, type RequestRow, type SqlWorld } from '../storage/requests-world.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { T } from './world.ts';

// ---------------------------------------------------------------- the words of the design

const TAP = 'Tap Confirm within 60 s, or Cancel.';
const PAUSE_STAYS = 'New buys stay paused; /resume pause ends that.';
const AT_PC = 'Send it again, or type .\\fomo kill at the PC.';
const UNTIL_RESTART = 'New buys are stopped only until a restart. ';
const SOLD_NOTHING = 'Nothing was sold: the exit rules go on, and /panic sells. The pause stays too.';

export const WORDS = Object.freeze({
  paused: 'Paused: no new buys. Selling goes on. /resume pause ends it.',
  alreadyPaused: 'Already paused: no new buys. Selling goes on. /resume pause ends it.',
  askKill: `New buys are stopped now (paused). Set KILL too? Only the PC can lift it. It sells nothing; /panic sells.\n${TAP}`,
  askPanic: (n: number): string => `New buys are stopped now (paused). Sell ${n === 1 ? 'the 1 open position' : `all ${n} open positions`} now, at up to 10% below the price seen?\n${TAP}`,
  askSell: (id: string, short: string): string => `Sell all of ${id} ${short} now, at up to 10% below the price seen?\n${TAP}`,
  askUnpause: `End the pause? New buys may start again, unless something else stops them (/status).\n${TAP}`,
  nothingToSell: 'New buys are stopped (paused). There is nothing to sell.',
  noPosition: 'No such open position. /positions shows the ids. Nothing changed.',
  opening: 'That position is still being bought. Try again in a minute. Nothing changed.',
  notPaused: 'There is no pause to end. Nothing changed.',
  killSet: `KILL is set: no new buys until it is lifted at the PC. ${SOLD_NOTHING}`,
  killWasSet: `KILL was set already. ${SOLD_NOTHING}`,
  panicOn: (n: number): string => `Selling everything that is open now: ${n} positions. /positions shows what is left. ${PAUSE_STAYS}`,
  panicEmpty: `There is nothing left to sell. ${PAUSE_STAYS}`,
  sellOn: (id: string): string => `Selling ${id} now. /positions shows it until it is sold.`,
  sellClosed: 'That position is closed already: nothing to sell.',
  unpaused: 'The pause is lifted. /status shows what else stops new buys.',
  cancelled: Object.freeze({
    kill: `Cancelled: no KILL is set by it. ${PAUSE_STAYS}`,
    panic: `Cancelled: nothing is sold by it. ${PAUSE_STAYS}`,
    sell: 'Cancelled: nothing is sold by it.',
    unpause: 'Cancelled: the pause stays.',
  }),
  expired: 'This button has expired: send the command again. /status shows what is stopped.',
  already: 'This button was used already. /status shows what is stopped.',
  failed: Object.freeze({
    pause: (code: string): string => `/pause failed (${code}): it is NOT stored. ${UNTIL_RESTART}${AT_PC}`,
    kill: (code: string, paused: boolean): string => `/kill failed (${code}): KILL is NOT stored. ${paused ? 'New buys are paused. ' : UNTIL_RESTART}${AT_PC}`,
    panic: (code: string, paused: boolean): string => `/panic failed (${code}): nothing is sold by it. ${paused ? 'New buys are paused. ' : UNTIL_RESTART}Send it again.`,
    sell: (code: string): string => `/sell failed (${code}): nothing is sold by it. Send it again.`,
  }),
  resumeFailed: (code: string): string => `/resume failed (${code}). Nothing changed.`,
  /** Decided beside the design: the command or its button ran, and only its answer could not be queued. */
  lost: (command: string, code: string): string => `The answer to /${command} was lost (${code}). /status shows what is stopped.`,
  slowDown: 'Slow down: too many commands or confirmed changes. Nothing was done; try again in a few minutes.',
});

// ---------------------------------------------------------------- a database whose transactions the test can fail

export interface Hit {
  /** The n-th transaction from arm() on (1 is the first). */
  readonly tx: number;
  /** That one and every later one: a database that is gone from there on. */
  readonly later?: true;
  /** Its k-th get, all or run fails before it runs; one more than it has: after its last statement, before the commit. */
  readonly statement: number;
  readonly code: StorageErrorCode;
}

export interface Gate {
  readonly db: Db;
  /** Counts from here on, and fails as told (null: only counts). */
  arm(hit: Hit | null): void;
  /** The statements of each transaction since arm(). */
  readonly seen: readonly number[];
}

export function gated(real: Db): Gate {
  let hit: Hit | null = null;
  let seen: number[] = [];
  const db = {
    file: real.file,
    readOnly: real.readOnly,
    get: (s: string, ...p: never[]) => real.get(s, ...p),
    all: (s: string, ...p: never[]) => real.all(s, ...p),
    close: () => real.close(),
    settings: () => real.settings(),
    quickCheck: () => real.quickCheck(),
    foreignKeyCheck: () => real.foreignKeyCheck(),
    vacuumInto: (f: string) => real.vacuumInto(f),
    transaction: (fn: (tx: Tx) => unknown) =>
      real.transaction((tx) => {
        const n = seen.push(0);
        const armed = hit !== null && (hit.tx === n || (hit.later === true && n > hit.tx)) ? hit : null;
        const step = (): void => {
          const k = ((seen[n - 1] as number) += 1);
          if (armed?.statement === k) {
            throw new StorageError(armed.code, 'injected by the test');
          }
        };
        const out = fn({
          get: (s, ...p) => (step(), tx.get(s, ...p)),
          all: (s, ...p) => (step(), tx.all(s, ...p)),
          run: (s, ...p) => (step(), tx.run(s, ...p)),
          script: (s) => tx.script(s),
        });
        if (armed !== null && armed.statement === (seen[n - 1] as number) + 1) {
          throw new StorageError(armed.code, 'injected by the test');
        }
        return out as never;
      }),
  } as unknown as Db;
  return {
    db,
    arm: (h) => {
      hit = h;
      seen = [];
    },
    get seen() {
      return seen;
    },
  };
}

// ---------------------------------------------------------------- the world

export interface StopWorld extends DayWorld {
  readonly sql: SqlWorld;
  readonly gate: Gate;
  readonly lines: DecisionInput[];
  readonly handler: OwnerHandlerDeps;
  /** Set to make /status and the handler see Telegram as down. */
  down: boolean;
  /** Thrown by the next nonce, when set. */
  nonceError: Error | null;
}

const CODE = 'abcdefgh2345';

export function stopWorld(): StopWorld {
  const w = dayWorld();
  w.db.transaction((tx) => newPairingCode(tx, T - 2_000, pairCodeHash(CODE)));
  const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: `/pair ${CODE}`, foreign: false });
  assert.ok(claim.ok);
  assert.equal(w.db.transaction((tx) => claimPairing(tx, T - 1_000, claim.claim)).kind, 'paired');
  const gate = gated(w.db);
  const lines: DecisionInput[] = [];
  let nonces = 0;
  const o = { ...w, sql: overDb(w.db), gate, lines, down: false, nonceError: null } as unknown as StopWorld;
  const handler: OwnerHandlerDeps = Object.freeze({
    db: gate.db,
    clock: w.clock,
    latch: w.latch,
    faults: w.deps.faults,
    alerts: w.alerts,
    anchors: w.anchors,
    ids: {
      nonceId: (): string => {
        if (o.nonceError !== null) {
          throw o.nonceError;
        }
        return nonceOf((nonces += 1));
      },
    },
    decisions: { write: (ls: readonly DecisionInput[]) => void lines.push(...ls), stubs: () => Object.freeze({}) },
    memory: { telegramDown: () => o.down, facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 }) },
  });
  return Object.assign(o, { handler });
}

// ---------------------------------------------------------------- updates, through the real owner check

export function textOf(text: string, owner = OWNER): OwnerUpdate {
  const c = checkOwner({ kind: 'message', updateId: 5, chatId: owner, privateChat: true, from: { id: owner, isBot: false }, text, foreign: false }, owner);
  assert.ok(c.ok);
  return c.update;
}
export function tapOf(nonce: string, choice: 'c' | 'x' = 'c', owner = OWNER, queryId = 'q-1'): OwnerUpdate {
  const c = checkOwner({ kind: 'callback', updateId: 6, queryId, from: { id: owner, isBot: false }, chatId: owner, data: `${choice}:${nonce}` }, owner);
  assert.ok(c.ok);
  return c.update;
}

export const send = (w: StopWorld, text: string): OwnerHandled => handleOwnerUpdate(w.handler, OWNER, textOf(text));
export const press = (w: StopWorld, nonce: string, choice: 'c' | 'x' = 'c'): OwnerHandled => handleOwnerUpdate(w.handler, OWNER, tapOf(nonce, choice));

// ---------------------------------------------------------------- what is there

export interface Reply {
  readonly code: string;
  readonly text: string;
  readonly nonce: string | null;
}
export const replies = (db: Db): Reply[] =>
  db.all("SELECT code, text, confirm_nonce FROM outbox WHERE kind = 'reply' ORDER BY id").map((r) => ({ code: String(r['code']), text: String(r['text']), nonce: r['confirm_nonce'] === null ? null : String(r['confirm_nonce']) }));

/** The newest reply, which passes the outbox's own rule. */
export function lastReply(w: StopWorld): Reply {
  const last = replies(w.db).at(-1);
  assert.ok(last !== undefined);
  assert.equal(messageTextProblem(last.text), null);
  return last;
}
/** The nonce on the newest reply's buttons. */
export function lastNonce(w: StopWorld): string {
  const { nonce } = lastReply(w);
  assert.ok(nonce !== null, 'the reply carries its buttons');
  return nonce;
}
/** One line of what the command line said: its command and its outcome. */
export const lastLine = (w: StopWorld): readonly string[] => w.lines.at(-1)?.codes ?? [];
export const requests = (w: StopWorld): RequestRow[] => rows(w.sql);
export const openQuestions = (w: StopWorld): RequestRow[] => requests(w).filter((r) => r.confirmed_at === null && r.finished_at === null);
export const running = (w: StopWorld): RequestRow[] => requests(w).filter((r) => r.confirmed_at !== null && r.finished_at === null);
export const paused = (w: StopWorld): boolean => readFlags(w.db).pausedAt !== null;
export const killed = (w: StopWorld): boolean => readFlags(w.db).kill !== null;
export const audits = (db: Db): string[] => db.all('SELECT actor, action FROM audit_log ORDER BY id').map((r) => `${String(r['actor'])} ${String(r['action'])}`);
/** The audit rows after the pairing: what the test's own commands and engine calls wrote. */
export const commands = (w: StopWorld): string[] => {
  const all = audits(w.db);
  return all.slice(all.indexOf('owner-telegram owner:pair') + 1);
};
export const newestAudit = (db: Db): number => Number(db.get('SELECT max(id) AS id FROM audit_log')?.['id']);
/** A position's short mint as a reply shows it. */
export const shortOf = (w: StopWorld, n: number): string => {
  const mint = String(w.db.get('SELECT mint FROM positions WHERE id = ?', positionOf(n))?.['mint']);
  return `${mint.slice(0, 4)}..${mint.slice(-4)}`;
};
