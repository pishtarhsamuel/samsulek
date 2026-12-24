// The Telegram loop (ENGINE_DESIGN s.7, s.29, s.30, s.31, s.33; step 8h part 3). Only cli/ (the process entry, which holds
// the token and makes the transport) may import this file, and it is the one importer of app/owner.ts, telegram/updates.ts
// and telegram/auth.ts (architecture rules).
// - The poller: one getUpdates at a time (the transport refuses a second, 'busy': a bug alert); the next offset is stored
//   before a batch is handled, so a crash can drop a command and never run one twice; a malformed batch or a body too
//   large polls next with limit 1 (one update always fits), and two malformed batches in a row open TELEGRAM_DOWN.
//   409 (a second reader or a webhook: a leaked token, A4) stops polling for good with a fatal alert and opens
//   TELEGRAM_DOWN, but never stops the process (until the exit loop exists, s.17 8g); 401 and 403 (a wrong or revoked
//   token, or the owner blocked the bot) stop polling and sending; 429 waits the full wait (none readable: 60 s; over
//   600 s: an alert and TELEGRAM_DOWN); every other failure (a 421 among them, s.30 item 3) backs off 1 to 60 s with
//   jitter.
// - Pairing: before an owner, every update is tried as `/pair CODE` (telegram/auth.ts pairClaimOf, then the store's
//   claimPairing); once paired, through checkOwner, and while a code is pending an update dropped as not-owner may be
//   tried as a claim, and nothing else. The owner is told when a code is issued while paired; when a claim moves the bot,
//   the old owner is told directly; nothing is ever said to anyone else.
// - The dispatcher: the owner's checked updates go to app/owner.ts with the paired id they were checked against; every
//   press is answered; 20 commands a minute, beyond them nothing is done and one "slow down" goes out a minute; a stop
//   (/pause, /kill, /panic, /sell and their buttons) is never held back and never counted (P181). Drops
//   are counted per code only and reported hourly (never an id, a name or a text).
// - The outbox: the alert sink only pushes onto a bounded memory queue (500; the oldest of the least urgent goes first)
//   and never throws; the mover formats each alert (an alert code that fails the code grammar or the text rule is
//   stored under 'bad-alert-code', never as itself, so the rest of its text is the formatter's) and queues it in one transaction; the
//   sender sends one message per 1.2 s to the paired owner (a confirmation with its two buttons, a coalesced alert with
//   its count), marks it sent, and drops it on a 400 (never retried); a question closed while it waited is dropped, not
//   sent (PHASE3_DESIGN s.24.26); the prune runs at most once an hour.
// - TELEGRAM_DOWN (D4 7; review AJ, risk 1): 30 minutes without a good poll, or 30 minutes a due message could not be
//   sent; closed after 5 minutes of good polls (a failure restarts the five). Conflict and unauthorized are for good (until
//   a restart). down() also reads the times itself, so it never waits for housekeeping, and reads true once run() has
//   ended or rejected, or when the monotonic clock fails (AJ re-check, risk N2). The engine reads down() to stop new
//   buys (the run loop wires it).
// The loop's own alerts go into its own queue (so they reach the owner when Telegram does) and its events into
// `telegram` decision lines (codes and counts only).
import type { MonoClock, Timers } from '../core/clock.ts';
import { isOwnId } from '../core/ids.ts';
import { MESSAGE_MAX_CHARS, messageTextProblem } from '../core/redact.ts';
import { isTimestamp } from '../core/time.ts';
import { StorageError } from '../storage/sqlite.ts';
import { claimPairing, dropClosedQuestion, dropOldLife, markRejected, markSent, nextToSend, pruneTelegram, queueAlert, queueReply, readOffset, readOwnerId, readPairing, storeOffset } from '../storage/repo-telegram.ts';
import { checkOwner, isPairClaim, pairClaimOf } from '../telegram/auth.ts';
import { alertText, droppedText, pairCodeNoticeText, pairedText, repairedText, slowDownText, type StatusFacts } from '../telegram/format.ts';
import type { BotOutcome, BotTransport, Button } from '../telegram/transport.ts';
import { decodeUpdates, type DecodedUpdate } from '../telegram/updates.ts';
import { telegramLine } from './decisions.ts';
import { classify, type Alert, type AlertSeverity, type AlertSink } from './faults.ts';
import { handleOwnerUpdate, isStopUpdate, type OwnerHandlerDeps } from './owner.ts';

export const TELEGRAM_LOOP_RULES = Object.freeze({
  /** getUpdates asks for at most this many (s.7); 1 after a malformed batch or a body too large (s.29 item 2). */
  pollLimit: 20,
  /** s.7: 20 commands a minute; beyond, one "slow down" a minute and nothing done. */
  commandsPerMinute: 20,
  commandWindowMs: 60_000,
  slowDownEveryMs: 60_000,
  /** One message per 1.2 s (s.7). */
  sendGapMs: 1_200,
  /** The wait when there is nothing to send, or when sending or polling has stopped. */
  idleMs: 1_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 60_000,
  /** s.29 item 6: a 429 without a readable wait waits 60 s; over 600 s alerts and opens TELEGRAM_DOWN. */
  retryAfterDefaultSec: 60,
  retryAfterMaxSec: 600,
  /** One sleep is at most an hour; a longer 429 is asked again then (review AJ, security 3). */
  maxWaitMs: 3_600_000,
  /**
   * D4 7, by direction (review AJ, risk 1): 30 minutes without a good poll (the owner's commands no longer arrive), or
   * 30 minutes in which a due message could not be sent; closed after 5 minutes of good polls while sends go through.
   * A warning at 10 minutes without a good poll.
   */
  downAfterMs: 1_800_000,
  upAfterMs: 300_000,
  pollWarnAfterMs: 600_000,
  /** Housekeeping has its own timer, so a long wait of the sender never freezes it (review AJ, risk 3). */
  housekeepEveryMs: 1_000,
  /** The alert sink's memory queue (s.7). */
  sinkMax: 500,
  pruneEveryMs: 3_600_000,
  dropReportEveryMs: 3_600_000,
});

export interface TelegramLoopOptions {
  /** Made by the process entry from the token (only cli/ may). */
  readonly transport: BotTransport;
  /** The owner's handler's needs (its memory is this loop's): the database, the guarded clock, the Rng's nonces, the decision writer. */
  readonly owner: Omit<OwnerHandlerDeps, 'memory'>;
  /** Hears the loop's own alerts too, at once: after a 401 or a 409 nothing can be sent, so the console is the only place left (s.24.27). */
  readonly also?: AlertSink;
  /** What /status shows of the running parts (app/status-facts.ts, wired by cli/). */
  readonly facts: () => StatusFacts;
  readonly mono: MonoClock;
  readonly timers: Timers;
  /** A number in [0, 1) for the backoff's jitter (cli/ hands in the Rng's). */
  readonly jitter: () => number;
  readonly shutdown: AbortSignal;
}

export interface TelegramLoop {
  /** The engine's alert sink: a bounded memory queue; never throws (s.16.14 risk 9). */
  readonly sink: AlertSink;
  /** TELEGRAM_DOWN: new buys stop while it is open (D4 7); fresh without housekeeping, true once run() ended. */
  down(): boolean;
  /** From the first good poll of this process on, until run() ended: the owner's commands arrive (PHASE3_DESIGN s.24.19). */
  ready(): boolean;
  /** One poll and its batch; the wait before the next. */
  pollOnce(): Promise<number>;
  /** One message sent, if one is due; the wait before the next. */
  sendOnce(): Promise<number>;
  /** The alerts moved into the outbox, the pairing-code notice, the hourly drop report, the prune and TELEGRAM_DOWN. */
  housekeep(): void;
  /** Polls and sends until the shutdown signal aborts. */
  run(): Promise<void>;
}

type DownReason = 'unreachable' | 'malformed' | 'rate-limited' | 'conflict' | 'unauthorized';
/** Until a restart: a second reader, or a token Telegram refuses. */
const FOR_GOOD: ReadonlySet<DownReason> = new Set<DownReason>(['conflict', 'unauthorized']);
const SEVERITIES: readonly AlertSeverity[] = Object.freeze(['info', 'warn', 'bug', 'fatal']);
const CODE = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
/** Node's timers take at most 2^31 - 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Queued {
  readonly code: string;
  readonly severity: AlertSeverity;
  /** The one position it is about, or null. */
  readonly position: string | null;
}

/** At most this many of an alert's codes are looked at for a position. */
const MAX_CODES = 64;

/** The first own position id among an alert's codes; null for none. */
function positionIn(codes: unknown): string | null {
  if (!Array.isArray(codes)) {
    return null;
  }
  for (const c of codes.slice(0, MAX_CODES) as readonly unknown[]) {
    if (typeof c === 'string' && isOwnId('position', c) && messageTextProblem(c) === null) {
      return c;
    }
  }
  return null;
}

export function createTelegramLoop(o: TelegramLoopOptions): TelegramLoop {
  const R = TELEGRAM_LOOP_RULES;
  const { transport, mono, timers, jitter, shutdown } = o;
  const { db, clock } = o.owner;

  let pollStopped = false;
  let sendStopped = false;
  let downReason: DownReason | null = null;
  /** The last good poll; the start of the current run of good polls (null after a failure); a due message failing since. */
  let lastPollOk = mono.nowMs();
  let everPolled = false;
  let pollUpSince: number | null = null;
  let sendFailingSince: number | null = null;
  let pollWarned = false;
  let lostOnMove = 0;
  let pollFailures = 0;
  let sendFailures = 0;
  let limit: number = R.pollLimit;
  let malformedRow = 0;
  let commands: readonly number[] = [];
  let lastSlowDown: number | null = null;
  const drops = new Map<string, number>();
  let lastDropReport = mono.nowMs();
  let lastPrune: number | null = null;
  let noticedCode: number | null = null;
  const queue: Queued[] = [];
  let overflowed = 0;
  let runEnded = false;

  /**
   * TELEGRAM_DOWN as of now (AJ re-check, risk N2): open, or due to open by the times themselves (housekeeping may not
   * have run), or run() ended or rejected, or the monotonic clock failed: fail closed.
   */
  const isDown = (): boolean => {
    if (downReason !== null || runEnded) {
      return true;
    }
    try {
      const now = mono.nowMs();
      if (typeof now !== 'number' || !Number.isFinite(now)) {
        return true;
      }
      return now - lastPollOk >= R.downAfterMs || (sendFailingSince !== null && now - sendFailingSince >= R.downAfterMs);
    } catch {
      return true;
    }
  };

  const owner: OwnerHandlerDeps = Object.freeze({ ...o.owner, memory: Object.freeze({ telegramDown: isDown, facts: () => o.facts() }) });

  // ---------------------------------------------------------------- alerts, lines and faults

  /** The sink: reads the alert once, never throws; at most sinkMax wait, the oldest of the least urgent goes first. */
  const push = (a: unknown): void => {
    try {
      const raw = typeof a === 'object' && a !== null ? (a as { readonly code?: unknown; readonly severity?: unknown }) : {};
      const code = raw.code;
      const severity = raw.severity;
      let position: string | null = null;
      try {
        position = positionIn((raw as { readonly codes?: unknown }).codes);
      } catch {
        // hostile codes: the alert goes out without its position, never lost for it
      }
      const item: Queued = Object.freeze({
        code: typeof code === 'string' ? code : '',
        severity: SEVERITIES.includes(severity as AlertSeverity) ? (severity as AlertSeverity) : 'bug',
        position,
      });
      if (queue.length >= R.sinkMax) {
        let at = 0;
        for (let i = 1; i < queue.length; i += 1) {
          if (SEVERITIES.indexOf(queue[i]?.severity ?? 'fatal') < SEVERITIES.indexOf(queue[at]?.severity ?? 'fatal')) {
            at = i;
          }
        }
        queue.splice(at, 1);
        overflowed += 1;
      }
      queue.push(item);
    } catch {
      overflowed += 1; // a hostile alert object: counted, never thrown
    }
  };
  const sink: AlertSink = Object.freeze({ alert: push });

  const report = (e: unknown): void => {
    o.owner.faults.report('telegram', classify(e));
  };

  const line = (codes: readonly string[], counts: Readonly<Record<string, number>> = {}): void => {
    try {
      o.owner.decisions.write([telegramLine(codes, counts, clock.now())]);
    } catch (e) {
      report(e); // the writer never throws; the guarded clock can
    }
  };

  const raise = (code: string, severity: AlertSeverity): void => {
    push({ code, severity });
    try {
      o.also?.alert(Object.freeze({ code, severity }));
    } catch {
      // the other sink's failure is its own
    }
    line([code]);
  };

  const drop = (code: string): void => {
    drops.set(code, (drops.get(code) ?? 0) + 1);
  };

  // ---------------------------------------------------------------- reachability and TELEGRAM_DOWN

  const openDown = (reason: DownReason, code: string, severity: AlertSeverity): void => {
    raise(code, severity);
    if (downReason === null || !FOR_GOOD.has(downReason)) {
      downReason = reason;
    }
    pollUpSince = null;
  };

  /** By direction (review AJ, risk 1): a good poll is the heartbeat; a send only counts while a due message waits. */
  const success = (kind: 'poll' | 'send'): void => {
    const now = mono.nowMs();
    if (kind === 'poll') {
      pollFailures = 0;
      lastPollOk = now;
      everPolled = true;
      pollWarned = false;
      if (pollUpSince === null) {
        pollUpSince = now;
      }
    } else {
      sendFailures = 0;
      sendFailingSince = null;
    }
  };

  const failure = (kind: 'poll' | 'send'): void => {
    if (kind === 'poll') {
      pollFailures += 1;
      pollUpSince = null;
    } else {
      sendFailures += 1;
      sendFailingSince ??= mono.nowMs();
    }
  };

  /** 1 s, then up to 60 s, doubling with each failure in a row; jitter within (a bad jitter waits the longest). */
  const backoff = (kind: 'poll' | 'send'): number => {
    const n = kind === 'poll' ? pollFailures : sendFailures;
    const j = jitter();
    const f = typeof j === 'number' && j >= 0 && j < 1 ? j : 1;
    const top = Math.min(R.backoffMaxMs, R.backoffMinMs * 2 ** Math.min(Math.max(n - 1, 0), 30));
    return R.backoffMinMs + Math.floor(f * (top - R.backoffMinMs));
  };

  /**
   * A 429: the full wait, whole seconds (none readable: 60 s), at most an hour a sleep (then it asks again: review AJ,
   * security 3); over 600 s an alert and TELEGRAM_DOWN. Neither a good poll nor a send that went through.
   */
  const waitFor = (kind: 'poll' | 'send', sec: number | null): number => {
    const s = sec ?? R.retryAfterDefaultSec;
    if (kind === 'poll') {
      pollUpSince = null;
    } else {
      sendFailingSince ??= mono.nowMs();
    }
    if (s > R.retryAfterMaxSec) {
      openDown('rate-limited', 'telegram-rate-limited', 'warn');
    }
    return Math.min(s * 1_000, R.maxWaitMs);
  };

  const unauthorized = (): void => {
    pollStopped = true;
    sendStopped = true;
    openDown('unauthorized', 'telegram-unauthorized', 'fatal');
  };

  // ---------------------------------------------------------------- the dispatcher and pairing

  const allowCommand = (): boolean => {
    const now = mono.nowMs();
    commands = commands.filter((t) => now - t < R.commandWindowMs);
    if (commands.length >= R.commandsPerMinute) {
      return false;
    }
    commands = [...commands, now];
    return true;
  };

  const slowDown = (at: number): void => {
    const now = mono.nowMs();
    if (lastSlowDown !== null && now - lastSlowDown < R.slowDownEveryMs) {
      return;
    }
    lastSlowDown = now;
    const text = slowDownText();
    db.transaction((tx) => queueReply(tx, at, { code: 'slow-down', text, confirmNonce: null }));
  };

  const answer = async (queryId: string): Promise<void> => {
    await transport.answerCallbackQuery({ queryId }); // its outcome changes nothing: the reply is in the outbox
  };

  const tryClaim = async (u: DecodedUpdate, at: number): Promise<void> => {
    const c = pairClaimOf(u);
    if (!c.ok) {
      drop(c.reason);
      return;
    }
    const claim = c.claim;
    if (!isPairClaim(claim)) {
      drop('not-pair'); // the store may not ask telegram/ itself (PHASE3_DESIGN s.23.3)
      return;
    }
    const r = db.transaction((tx) => claimPairing(tx, at, claim));
    if (r.kind !== 'paired') {
      drop(`pair:${r.kind}`);
      return;
    }
    line([r.repair ? 'pair:repaired' : 'pair:paired']);
    const text = pairedText();
    db.transaction((tx) => queueReply(tx, at, { code: 'pair', text, confirmNonce: null }));
    if (r.previousOwner !== null) {
      await transport.sendMessage({ chatId: r.previousOwner, text: repairedText() }); // the old owner, directly, once
    }
  };

  const onUpdate = async (u: DecodedUpdate, at: number): Promise<void> => {
    const p = readPairing(db);
    if (p.ownerId === null) {
      await tryClaim(u, at);
      return;
    }
    const c = checkOwner(u, p.ownerId);
    if (!c.ok) {
      if (c.reason === 'not-owner' && p.code !== null) {
        await tryClaim(u, at);
      } else {
        drop(c.reason);
      }
      return;
    }
    if (!isStopUpdate(db, p.ownerId, c.update) && !allowCommand()) {
      slowDown(at);
      if (c.update.kind === 'tap') {
        await answer(c.update.queryId);
      }
      return;
    }
    const out = handleOwnerUpdate(owner, p.ownerId, c.update);
    if (out.answerQuery !== null) {
      await answer(out.answerQuery);
    }
  };

  // ---------------------------------------------------------------- the poller

  const onBody = async (bodyText: string): Promise<number> => {
    const b = decodeUpdates(bodyText);
    const at = clock.now();
    const next = b.nextOffset;
    if (next !== null) {
      db.transaction((tx) => storeOffset(tx, at, next)); // before the batch is handled: at most once
    }
    if (b.kind === 'malformed') {
      malformedRow += 1;
      limit = 1;
      drop('malformed');
      if (malformedRow >= 2) {
        openDown('malformed', 'telegram-malformed', 'warn');
        failure('poll');
        return backoff('poll');
      }
      return 0;
    }
    malformedRow = 0;
    limit = R.pollLimit;
    success('poll');
    for (const u of b.updates) {
      try {
        await onUpdate(u, at);
      } catch (e) {
        report(e); // this update only: the batch's offset is stored, the next ones still run
      }
    }
    return 0;
  };

  const afterPoll = async (out: BotOutcome): Promise<number> => {
    if (out.kind === 'ok') {
      return onBody(out.bodyText);
    }
    if (out.kind === 'status') {
      if (out.status === 409) {
        pollStopped = true;
        openDown('conflict', 'telegram-conflict', 'fatal');
        return R.idleMs;
      }
      if (out.status === 401 || out.status === 403) {
        unauthorized();
        return R.idleMs;
      }
      if (out.status === 429) {
        return waitFor('poll', out.retryAfterSec);
      }
    } else if (out.kind === 'too-large') {
      limit = 1;
      return 0;
    } else if (out.kind === 'shutdown') {
      return 0;
    } else if (out.kind === 'busy') {
      raise('telegram-poll-busy', 'bug');
    }
    failure('poll');
    return backoff('poll');
  };

  const pollOnce = async (): Promise<number> => {
    if (pollStopped || shutdown.aborted) {
      return R.idleMs;
    }
    try {
      const offset = readOffset(db);
      const out = await transport.getUpdates({ offset, limit });
      return await afterPoll(out);
    } catch (e) {
      report(e);
      failure('poll');
      return backoff('poll');
    }
  };

  // ---------------------------------------------------------------- the sender

  const afterSend = (out: BotOutcome, id: number): number => {
    if (out.kind === 'ok') {
      db.transaction((tx) => markSent(tx, clock.now(), id));
      success('send');
      return R.sendGapMs;
    }
    if (out.kind === 'status') {
      if (out.status === 400) {
        db.transaction((tx) => markRejected(tx, clock.now(), id)); // never retried (s.29 item 6)
        success('send');
        line(['send-rejected']);
        return R.sendGapMs;
      }
      if (out.status === 401 || out.status === 403) {
        unauthorized();
        return R.idleMs;
      }
      if (out.status === 429) {
        return waitFor('send', out.retryAfterSec);
      }
    } else if (out.kind === 'shutdown') {
      return 0;
    }
    failure('send');
    return backoff('send');
  };

  const sendOnce = async (): Promise<number> => {
    if (sendStopped || shutdown.aborted) {
      return R.idleMs;
    }
    try {
      const ownerId = readOwnerId(db);
      const row = ownerId === null ? null : nextToSend(db, clock.now());
      if (ownerId === null || row === null) {
        return R.idleMs;
      }
      const suffix = `\n(x${row.count})`;
      const text = row.kind === 'alert' && row.count > 1 && row.text.length + suffix.length <= MESSAGE_MAX_CHARS ? row.text + suffix : row.text;
      const nonce = row.confirmNonce;
      if (nonce !== null) {
        const at = clock.now();
        if (db.transaction((tx) => dropClosedQuestion(tx, at, row.id, nonce))) {
          line(['question-superseded']); // its buttons would do nothing
          return 0;
        }
      }
      const buttons: readonly Button[] | null =
        nonce === null
          ? null
          : [
              { label: 'Confirm', data: `c:${nonce}` },
              { label: 'Cancel', data: `x:${nonce}` },
            ];
      const out = await transport.sendMessage(buttons === null ? { chatId: ownerId, text } : { chatId: ownerId, text, buttons });
      return afterSend(out, row.id);
    } catch (e) {
      report(e);
      failure('send');
      return backoff('send');
    }
  };

  // ---------------------------------------------------------------- housekeeping

  /**
   * One alert at a time, oldest first (review AJ, risk 4; AJ re-check, risk N1):
   * - the clock is read once a pass, before any alert: a clock that throws or gives a time the outbox refuses keeps every
   *   alert for the next pass;
   * - a pass handles at most the alerts it found: alerts pushed meanwhile (a report of this pass's own faults, when the
   *   fault sink's alerts come here) wait for the next one, so a pass always ends;
   * - an alert is dropped alone, and counted ('alert-move-failed'), only for its own text (the formatter refused it) or
   *   its own values (the outbox's bad-param, the time being checked already); two in a row failing end the pass and keep
   *   the second, so a fault common to all drops at most one a pass;
   * - anything else (busy, a broken database, a throw that is no StorageError) ends the pass and keeps the queue.
   * The code is checked first, so the outbox's code column never holds a refused one; the rest of the text is the
   * formatter's constants and that code.
   */
  const moveAlerts = (): void => {
    if (overflowed > 0) {
      queue.push({ code: 'alert-queue-overflow', severity: 'warn', position: null });
      overflowed = 0;
    }
    if (lostOnMove > 0) {
      queue.push({ code: 'alert-move-failed', severity: 'warn', position: null });
      lostOnMove = 0;
    }
    let at: number;
    try {
      at = clock.now();
    } catch (e) {
      report(e);
      return;
    }
    if (!isTimestamp(at)) {
      report(new TypeError('the guarded clock gave a time the outbox cannot store'));
      return;
    }
    let droppedLast = false;
    for (let left = queue.length; left > 0; left -= 1) {
      const a = queue[0];
      if (a === undefined) {
        return;
      }
      const code = CODE.test(a.code) && messageTextProblem(a.code) === null ? a.code : 'bad-alert-code';
      const severity = a.severity;
      let own: boolean;
      try {
        const text = alertText({ code, severity, count: 1, position: a.position });
        try {
          db.transaction((tx) => queueAlert(tx, at, { code, severity, text }));
          own = false;
        } catch (e) {
          report(e);
          if (!(e instanceof StorageError) || e.code !== 'bad-param') {
            return; // not this alert's own: everything waits for the next pass
          }
          own = true;
        }
      } catch (e) {
        report(e); // the formatter refused this alert's own text
        own = true;
      }
      if (own) {
        if (droppedLast) {
          return; // two in a row: likely not their own; this one waits
        }
        droppedLast = true;
        queue.shift(); // this alert alone: dropped and counted
        lostOnMove += 1;
        continue;
      }
      droppedLast = false;
      queue.shift();
    }
  };

  const pairNotice = (): void => {
    const p = readPairing(db);
    const issued = p.code === null ? null : p.code.issuedAt;
    if (p.ownerId === null || issued === null || issued === noticedCode) {
      return;
    }
    noticedCode = issued;
    const text = pairCodeNoticeText();
    const at = clock.now();
    db.transaction((tx) => queueAlert(tx, at, { code: 'pair-code-issued', severity: 'warn', text }));
    line(['pair-code-issued']);
  };

  const dropReport = (): void => {
    const now = mono.nowMs();
    if (now - lastDropReport < R.dropReportEveryMs) {
      return;
    }
    lastDropReport = now;
    if (drops.size === 0) {
      return;
    }
    const counts = Object.freeze(Object.fromEntries(drops));
    drops.clear();
    const text = droppedText(counts);
    const at = clock.now();
    db.transaction((tx) => queueAlert(tx, at, { code: 'telegram-dropped', severity: 'info', text }));
    line(['telegram-dropped'], { dropped: Object.values(counts).reduce((s, n) => s + n, 0) });
  };

  const prune = (): void => {
    const now = mono.nowMs();
    if (lastPrune !== null && now - lastPrune < R.pruneEveryMs) {
      return;
    }
    lastPrune = now;
    const at = clock.now();
    db.transaction((tx) => pruneTelegram(tx, at));
  };

  /**
   * TELEGRAM_DOWN by direction (review AJ, risk 1): opens after 30 minutes without a good poll, or 30 minutes in which a
   * due message could not be sent, with a warning at 10 minutes without a good poll (once a run); closes after 5 minutes
   * of good polls while no due message is failing, never for a conflict or unauthorized.
   */
  const downCheck = (): void => {
    const now = mono.nowMs();
    if (downReason === null) {
      if (now - lastPollOk >= R.downAfterMs || (sendFailingSince !== null && now - sendFailingSince >= R.downAfterMs)) {
        openDown('unreachable', 'telegram-down', 'warn');
      } else if (!pollWarned && now - lastPollOk >= R.pollWarnAfterMs) {
        pollWarned = true;
        raise('telegram-poll-failing', 'warn');
      }
      return;
    }
    if (!FOR_GOOD.has(downReason) && pollUpSince !== null && now - pollUpSince >= R.upAfterMs && sendFailingSince === null) {
      downReason = null;
      raise('telegram-up', 'info');
    }
  };

  const housekeep = (): void => {
    for (const step of [downCheck, moveAlerts, pairNotice, dropReport, prune]) {
      try {
        step();
      } catch (e) {
        report(e);
      }
    }
  };

  // ---------------------------------------------------------------- the three loops

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (shutdown.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        cancel();
        resolve();
      };
      const cancel = timers.after(Math.min(Math.max(0, Math.floor(ms)), MAX_TIMER_MS), () => {
        shutdown.removeEventListener('abort', onAbort);
        resolve();
      });
      shutdown.addEventListener('abort', onAbort, { once: true });
    });

  const run = async (): Promise<void> => {
    const polling = async (): Promise<void> => {
      while (!shutdown.aborted && !pollStopped) {
        await sleep(await pollOnce());
      }
    };
    const sending = async (): Promise<void> => {
      while (!shutdown.aborted) {
        await sleep(await sendOnce());
      }
    };
    // its own timer, so a long wait of the sender or the poller never freezes it (review AJ, risk 3)
    const housekeeping = async (): Promise<void> => {
      while (!shutdown.aborted) {
        housekeep();
        await sleep(R.housekeepEveryMs);
      }
    };
    try {
      const at = clock.now();
      db.transaction((tx) => dropOldLife(tx, at)); // before anything is sent: what waits is of an earlier run (P289)
    } catch (e) {
      report(e);
    }
    try {
      await Promise.all([polling(), sending(), housekeeping()]);
    } finally {
      runEnded = true; // ended or rejected: nothing watches Telegram any more (AJ re-check, risk N2)
    }
  };

  return Object.freeze({ sink, down: isDown, ready: () => everPolled && !runEnded, pollOnce, sendOnce, housekeep, run });
}
