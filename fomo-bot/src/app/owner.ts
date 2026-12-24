// The owner's handler (ENGINE_DESIGN s.7, s.17 8h, s.22.2, s.22.4, s.28.2, s.31; step 8h part 2). Only its one wiring file,
// app/telegram-loop.ts, may import it (the architecture rule): handleOwnerUpdate, and isStopUpdate for the loop's limit.
// What reaches it was made by the owner check (telegram/auth.ts, the only maker of an OwnerUpdate) for the paired id the
// loop passes, and it takes each update once, before anything else (C132).
// - A text is parsed (telegram/commands.ts: the known commands only; /golive, /withdraw and the like are unknown here).
//   The read-only commands read in one transaction and reply. /pause, /kill, /panic, /sell and /resume pause, and their
//   buttons, are app/owner-stop.ts's (PHASE3_DESIGN s.24.19).
// - /set, /rollback and /resume open a confirmation (a nonce from the Rng, bound by the store to the paired owner's chat
//   and exactly this action, 60 s by the guarded clock) in the same transaction as the reply that carries its two
//   buttons; at most 3 confirmed changes per 10 minutes, an unpause among them: beyond, "slow down" and nothing is opened. One confirmation is
//   open at a time (a new one supersedes it), so the count cannot grow before its press: the check at the command is the
//   one that matters.
// - A press uses its confirmation in its own transaction first (the store compares the nonce in constant time, once),
//   then runs exactly the stored action through app/owner-tx.ts with the literal 'owner-telegram' (an architecture rule
//   holds every call in this file to it); /cancel runs at once (it only drops a waiting change).
// - Every reply is the formatter's text from the outcome (s.17.15), or the withheld text with a bug alert when the
//   formatter refuses it; every command leaves an `owner` decision line (codes and a number only). The handler never
//   throws and never sets the entry latch for a command it refused: a fault is reported at the 'owner' site.
import { athensDay } from '../core/day.ts';
import { STRATEGY_IDS } from '../core/ids.ts';
import { TUNABLE_PATHS, groupOf, isTunablePath, valueAt } from '../config/tunables.ts';
import { readActivePositions, readBook, readPosition, readAccount } from '../storage/repo-book.ts';
import { readDayState } from '../storage/repo-day.ts';
import { readOrderExplanation, readPositionOrders, readTrades } from '../storage/repo-explain.ts';
import { activeBans, entriesOn, readFlags, readHalts, readModes } from '../storage/repo-flags.ts';
import { ownerTriesOf } from '../storage/repo-orders.ts';
import { requestByNonce, supersedeUnpause } from '../storage/repo-owner-requests.ts';
import { activeOrders, requestCovers } from '../storage/repo-requests.ts';
import { openConfirmation, queueReply, readOutboxCounts, useConfirmation, type ConfirmAction } from '../storage/repo-telegram.ts';
import type { Reader } from '../storage/sqlite.ts';
import { isOwnerUpdate, takeOwnerUpdate, type OwnerUpdate } from '../telegram/auth.ts';
import { looksLikeStop, parseCommand, type Command } from '../telegram/commands.ts';
import {
  FormatError,
  configOutcomeText,
  confirmText,
  failedText,
  helpText,
  limitsText,
  notFoundText,
  pnlText,
  positionsText,
  refusalText,
  resumeOutcomeText,
  slowDownText,
  statusText,
  stopReplyLostText,
  strategiesText,
  tapText,
  tradesText,
  whyOrderText,
  whyPositionText,
  withheldText,
  type ConfirmView,
  type LimitsView,
  type PnlView,
  type StatusFacts,
  type StatusView,
  type StrategyView,
  type WhyPositionView,
} from '../telegram/format.ts';
import { alertSafely } from './approve-tx.ts';
import { OWNER_EXIT_ORDERS } from './caps.ts';
import { readConfigState } from './config-tx.ts';
import { ownerLine, type CountingDecisionWriter } from './decisions.ts';
import { classify } from './faults.ts';
import { CHANGE_RULES, changesSince, stopCommand, stopNotStored, stopTap, type StopCommand, type StopDone } from './owner-stop.ts';
import { cancelPendingTx, resumeTx, rollbackTx, setTx, type OwnerConfigOutcome, type OwnerDeps, type ResumeOutcome } from './owner-tx.ts';

export const OWNER_RULES = Object.freeze({
  /** s.7: at most this many confirmed changes in the window. */
  confirmedPerWindow: CHANGE_RULES.perWindow,
  confirmedWindowMs: CHANGE_RULES.windowMs,
  /** /why of a position reads at most this many of its newest orders. */
  whyOrders: 60,
});

/** What the engine knows that the database does not. */
export interface OwnerMemory {
  telegramDown(): boolean;
  /** What the running parts say of themselves; may throw (/status then says "unknown"). */
  facts(): StatusFacts;
}

export type OwnerHandlerDeps = OwnerDeps & {
  readonly ids: { nonceId(): string };
  /** The process's decision writer: the owner lines, and its stub counts for /status (S13). */
  readonly decisions: CountingDecisionWriter;
  readonly memory: OwnerMemory;
};

export interface OwnerHandled {
  /** The outcome's code (for the loop's counts and line). */
  readonly code: string;
  /** A press's query id: the loop answers it whatever happened (s.29 item 7); null for a text. */
  readonly answerQuery: string | null;
}

/** The groups /limits shows: the risk engine's values, the exits and the paper model. */
const LIMIT_GROUPS: ReadonlySet<string> = new Set(['risk', 'exits', 'paper']);

/** What a step did: the reply still to queue (text built lazily, so a formatter refusal is caught once), or none. */
interface Done extends StopDone {
  readonly set?: { readonly path: string; readonly value: bigint };
}

/** The command's name while it is handled: the reply's code, the line's and the failed text's. */
interface Ctx {
  command: string;
  /** A stop command or its button ran: what it stored stays, so a reply that fails afterwards never says "nothing changed". */
  stopRan: boolean;
}

const queued = (code: string, set?: Done['set']): Done => (set === undefined ? { code, reply: null } : { code, reply: null, set });
const replied = (code: string, reply: () => string, set?: Done['set']): Done => (set === undefined ? { code, reply } : { code, reply, set });

/** Read before the transaction: nothing a transaction calls may catch (C32). */
function factsOf(memory: OwnerMemory): StatusFacts | null {
  try {
    return memory.facts();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the read-only views (no try: they run inside transactions, C32)

function statusView(r: Reader, deps: OwnerHandlerDeps, now: number, facts: StatusFacts | null): StatusView {
  const flags = readFlags(r);
  const config = readConfigState(r);
  const active = readActivePositions(r).filter((p) => p.mode === 'paper');
  return {
    kill: flags.kill !== null,
    paused: flags.pausedAt !== null,
    orders: activeOrders(r).map(({ id, kind, positionId }) => {
      const covered = active.filter((p) => requestCovers(r, id, p.id));
      const gaveUp = covered.filter((p) => ownerTriesOf(r, p.id, id) >= OWNER_EXIT_ORDERS).length;
      return { kind, positionId, left: covered.length - gaveUp, gaveUp };
    }),
    halts: readHalts(r).map((h) => h.reason),
    latched: deps.latch.blocked(),
    telegramDown: deps.memory.telegramDown(),
    paperSol: readAccount(r, 'paper').sol,
    positions: active.length,
    entriesToday: entriesOn(r, athensDay(now)),
    entriesPerDay: config.active.values.risk.entriesPerDay,
    configVersion: config.active.id,
    pending: config.pending.length,
    outbox: readOutboxCounts(r),
    stubs: deps.decisions.stubs(),
    facts,
  };
}

function pnlView(r: Reader): PnlView {
  const book = readBook(r, 'paper');
  const day = readDayState(r, 'paper');
  let realized = 0n;
  let openCost = 0n;
  const fees = { venue: 0n, network: 0n, failed: 0n, tips: 0n };
  for (const p of book.positions) {
    realized += p.realized;
    openCost += p.status === 'closed' ? 0n : p.costBasis;
    fees.venue += p.venueFees;
    fees.network += p.networkFees;
    fees.failed += p.failedFees;
    fees.tips += p.tips;
  }
  return {
    sol: book.account.sol,
    deposits: book.account.totalDeposits,
    withdrawals: book.account.totalWithdrawals,
    realized,
    openCost,
    fees,
    dayStart: day.dayStart,
    lastEquity: day.lastEquity,
    peak: day.peak,
    dailyStopStreak: day.dailyStopStreak,
  };
}

function limitsView(r: Reader, now: number): LimitsView {
  const config = readConfigState(r);
  return {
    values: TUNABLE_PATHS.filter((p) => LIMIT_GROUPS.has(groupOf(p))).map((path) => ({ path, value: valueAt(config.active.values, path) })),
    pending: config.pending.map((p) => ({ path: p.path, to: p.to, applyAt: p.applyAt })),
    now,
  };
}

function strategiesView(r: Reader, now: number): readonly StrategyView[] {
  const modes = readModes(r);
  const bans = activeBans(r, now);
  return STRATEGY_IDS.map((id) => ({
    id,
    mode: modes[id].mode,
    paused: bans.some((b) => b.kind === 'strategy-pause' && b.key === id),
    off: bans.some((b) => b.kind === 'strategy-off' && b.key === id),
  }));
}

function positionView(r: Reader, id: string): WhyPositionView | null {
  const ids = readPositionOrders(r, id);
  if (ids === null) {
    return null;
  }
  const newest = ids.slice(-OWNER_RULES.whyOrders);
  const orders = newest.flatMap((orderId) => {
    const e = readOrderExplanation(r, orderId);
    return e === null ? [] : [{ id: e.order.id, kind: e.order.kind, status: e.order.status }];
  });
  return { position: readPosition(r, id), orders, earlier: ids.length - newest.length };
}

// ---------------------------------------------------------------- the commands

/** A confirmation and its reply in one transaction, unless 3 were confirmed in the window; it closes an open unpause question (P202). */
function confirm(deps: OwnerHandlerDeps, ownerId: bigint, now: number, ctx: Ctx, action: ConfirmAction, view: ConfirmView, set?: Done['set']): Done {
  const text = confirmText(view); // a refusal (FormatError) leaves before anything is opened
  const nonce = deps.ids.nonceId();
  const opened = deps.db.transaction((tx) => {
    if (changesSince(tx, now) >= OWNER_RULES.confirmedPerWindow) {
      return false;
    }
    supersedeUnpause(tx, now);
    openConfirmation(tx, now, ownerId, nonce, action);
    queueReply(tx, now, { code: ctx.command, text, confirmNonce: nonce });
    return true;
  });
  return opened ? queued('confirm-open', set) : replied('slow-down', slowDownText, set);
}

const configCode = (o: OwnerConfigOutcome): string => (o.kind === 'done' ? 'done' : o.kind === 'refused' ? `refused:${o.reason}` : o.code);
const resumeCode = (o: ResumeOutcome): string => (o.kind === 'resumed' ? 'resumed' : o.kind === 'refused' ? `refused:${o.reason}` : o.code);

/** A stop command: app/owner-stop.ts does and answers it. */
function stop(deps: OwnerHandlerDeps, ownerId: bigint, now: number, ctx: Ctx, c: StopCommand): Done {
  const d = stopCommand(deps, ownerId, now, c);
  ctx.stopRan = true;
  return d;
}

function onCommand(deps: OwnerHandlerDeps, ownerId: bigint, now: number, ctx: Ctx, c: Command): Done {
  ctx.command = c.kind;
  switch (c.kind) {
    case 'help':
      return replied('ok', helpText);
    case 'status': {
      const facts = factsOf(deps.memory);
      const v = deps.db.transaction((tx) => statusView(tx, deps, now, facts));
      return replied('ok', () => statusText(v));
    }
    case 'positions': {
      const list = deps.db.transaction((tx) => readActivePositions(tx).filter((p) => p.mode === 'paper'));
      return replied('ok', () => positionsText(list, now));
    }
    case 'pnl': {
      const v = deps.db.transaction((tx) => pnlView(tx));
      return replied('ok', () => pnlText(v));
    }
    case 'limits': {
      const v = deps.db.transaction((tx) => limitsView(tx, now));
      return replied('ok', () => limitsText(v));
    }
    case 'strategies': {
      const v = deps.db.transaction((tx) => strategiesView(tx, now));
      return replied('ok', () => strategiesText(v));
    }
    case 'trades': {
      const list = deps.db.transaction((tx) => readTrades(tx, c.count));
      return replied('ok', () => tradesText(list, now));
    }
    case 'why': {
      const { kind, id } = c.ref;
      if (kind === 'order') {
        const e = deps.db.transaction((tx) => readOrderExplanation(tx, id));
        return e === null ? replied('not-found', () => notFoundText('order')) : replied('ok', () => whyOrderText(e, now));
      }
      const v = deps.db.transaction((tx) => positionView(tx, id));
      return v === null ? replied('not-found', () => notFoundText('position')) : replied('ok', () => whyPositionText(v, now));
    }
    case 'set': {
      const set = { path: c.path, value: c.value };
      const path = c.path;
      if (!isTunablePath(path)) {
        return replied('refused:unknown-parameter', () => configOutcomeText('set', { kind: 'refused', reason: 'unknown-parameter' }, now), set);
      }
      const from = deps.db.transaction((tx) => valueAt(readConfigState(tx).active.values, path));
      return confirm(deps, ownerId, now, ctx, { kind: 'set', path, value: c.value }, { kind: 'set', path, from, to: c.value }, set);
    }
    case 'rollback':
      return confirm(deps, ownerId, now, ctx, { kind: 'rollback' }, { kind: 'rollback' });
    case 'pause':
    case 'kill':
    case 'panic':
      return stop(deps, ownerId, now, ctx, { kind: c.kind });
    case 'sell':
      return stop(deps, ownerId, now, ctx, { kind: 'sell', positionId: c.id });
    case 'resume':
      if (c.which === 'pause') {
        return stop(deps, ownerId, now, ctx, { kind: 'unpause' });
      }
      return confirm(deps, ownerId, now, ctx, { kind: 'resume', which: c.which }, { kind: 'resume', which: c.which });
    case 'cancel': {
      const o = cancelPendingTx(deps, 'owner-telegram', c.path);
      return replied(configCode(o), () => configOutcomeText('cancel', o, now));
    }
  }
}

/** A press: a stop request's button first; else its confirmation used, in its own transaction, then exactly the stored action. */
function onTap(deps: OwnerHandlerDeps, ownerId: bigint, now: number, ctx: Ctx, tap: Extract<OwnerUpdate, { kind: 'tap' }>): Done {
  ctx.command = 'tap';
  const request = requestByNonce(deps.db, tap.nonce);
  if (request !== null) {
    ctx.command = request.kind === 'unpause' ? 'resume' : request.kind;
    const d = stopTap(deps, ownerId, now, request.kind, tap);
    ctx.stopRan = true;
    return d;
  }
  const use = deps.db.transaction((tx) => useConfirmation(tx, now, ownerId, tap));
  if (use.kind !== 'confirmed') {
    const kind = use.kind;
    return replied(`tap:${kind}`, () => tapText(kind));
  }
  const a = use.action;
  ctx.command = a.kind;
  if (a.kind === 'set') {
    const o = setTx(deps, 'owner-telegram', a.path, a.value.toString());
    return replied(configCode(o), () => configOutcomeText('set', o, now), { path: a.path, value: a.value });
  }
  if (a.kind === 'rollback') {
    const o = rollbackTx(deps, 'owner-telegram');
    return replied(configCode(o), () => configOutcomeText('rollback', o, now));
  }
  const o = resumeTx(deps, 'owner-telegram', a.which);
  return replied(resumeCode(o), () => resumeOutcomeText(o));
}

function onText(deps: OwnerHandlerDeps, ownerId: bigint, now: number, ctx: Ctx, text: string): Done {
  const parsed = parseCommand(text);
  if (!parsed.ok) {
    const { reason, name } = parsed;
    ctx.command = name ?? 'command';
    return replied(`refused:${reason}`, () => refusalText(reason, name, looksLikeStop(text)));
  }
  return onCommand(deps, ownerId, now, ctx, parsed.command);
}

/** A fault: reported at the owner's site, and a "failed" reply when one can still be queued. */
function failed(deps: OwnerHandlerDeps, now: number | null, ctx: Ctx, e: unknown): string {
  const f = classify(e);
  deps.faults.report('owner', f);
  if (now !== null) {
    try {
      const text = ctx.stopRan ? stopReplyLostText(ctx.command, f.code) : failedText(ctx.command, f.code);
      deps.db.transaction((tx) => queueReply(tx, now, { code: ctx.command, text, confirmNonce: null }));
    } catch {
      // the database itself failed: the fault above is the report; the loop goes on
    }
  }
  return f.code;
}

/** A throw: a text the formatter refused becomes the withheld text and a bug alert (s.7); anything else a fault. */
function afterThrow(deps: OwnerHandlerDeps, now: number | null, ctx: Ctx, e: unknown): string {
  if (!(e instanceof FormatError) || now === null) {
    return failed(deps, now, ctx, e);
  }
  alertSafely(deps.alerts, deps.latch, { code: 'telegram-text-withheld', severity: 'bug' });
  try {
    const text = withheldText('reply', ctx.command);
    deps.db.transaction((tx) => queueReply(tx, now, { code: ctx.command, text, confirmNonce: null }));
    return 'withheld';
  } catch (again) {
    return failed(deps, now, ctx, again);
  }
}

/** Whether this text is one of the three commands that pause first. */
function isPausing(u: OwnerUpdate): boolean {
  const p = u.kind === 'text' ? parseCommand(u.text) : null;
  return p !== null && p.ok && (p.command.kind === 'pause' || p.command.kind === 'kill' || p.command.kind === 'panic');
}

/**
 * Whether this update is a stop of the owner's (/pause, /kill, /panic, /sell or the button of one of the last three, used
 * or not): the loop's 20 a minute never holds it back (P181). It writes nothing and uses nothing up; a read that throws
 * counts as a stop, so none is lost.
 */
export function isStopUpdate(r: Reader, ownerId: bigint, u: OwnerUpdate): boolean {
  if (!isOwnerUpdate(u, ownerId)) {
    return false;
  }
  if (u.kind === 'text') {
    const p = parseCommand(u.text);
    return isPausing(u) || (p.ok && p.command.kind === 'sell');
  }
  try {
    const request = requestByNonce(r, u.nonce);
    return request !== null && request.kind !== 'unpause';
  } catch {
    return true;
  }
}

/**
 * One checked update from the owner (paired as `ownerId`): one reply queued, never a throw. An update the owner check did
 * not make for this owner, or one handled before, is a bug and runs nothing: no field of it is read, nothing is written, no
 * reply (PHASE3_DESIGN s.23.3); the owner hears of it by a fatal alert, for it may have been a stop (C131).
 */
export function handleOwnerUpdate(deps: OwnerHandlerDeps, ownerId: bigint, u: OwnerUpdate): OwnerHandled {
  if (!takeOwnerUpdate(u, ownerId)) {
    const f = classify(new TypeError('an update the owner check did not make'));
    deps.faults.report('owner', f);
    alertSafely(deps.alerts, deps.latch, { code: 'owner-update-refused', severity: 'fatal' });
    return Object.freeze({ code: f.code, answerQuery: null });
  }
  const answerQuery = u.kind === 'tap' ? u.queryId : null;
  const ctx: Ctx = { command: 'command', stopRan: false };
  let now: number | null = null;
  let code: string;
  let set: Done['set'];
  try {
    const at = deps.clock.now();
    now = at;
    const done = u.kind === 'tap' ? onTap(deps, ownerId, at, ctx, u) : onText(deps, ownerId, at, ctx, u.text);
    set = done.set;
    if (done.reply !== null) {
      const text = done.reply(); // the formatter's text, or a FormatError
      deps.db.transaction((tx) => queueReply(tx, at, { code: ctx.command, text, confirmNonce: null }));
    }
    code = done.code;
  } catch (e) {
    if (now === null && isPausing(u)) {
      stopNotStored(deps, 'pause-write-failed'); // no time, so no pause could be stored: entries stop until the restart
    }
    code = afterThrow(deps, now, ctx, e);
  }
  if (now !== null) {
    try {
      deps.decisions.write([ownerLine(ctx.command, code, now, set)]);
    } catch {
      deps.latch.set('bug'); // the writer never throws (its contract); if it does, a bug
    }
  }
  return Object.freeze({ code, answerQuery });
}
