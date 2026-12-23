// The owner's stop commands (PHASE3_DESIGN s.24.6 and s.24.19; step 3k-2): /pause, /kill, /panic, /sell, /resume pause and
// their buttons. Only app/owner.ts may import this file (architecture rule), after it took the checked update.
// - /pause, /kill and /panic store the pause first, in a transaction of its own (P198): a fault in the question that follows
//   cannot undo the stop. Cancel, 60 seconds or a crash leave the pause too.
// - the question (storage/repo-owner-requests.ts) and the reply that carries its two buttons are one transaction; the
//   button and its whole effect are one transaction. Nothing here sells: the exit loop reads the stored orders.
// - no limit of their own (P181); only /resume pause loosens, so it counts among the 3 changes in 10 minutes, and its
//   question and a /set, /rollback or /resume question replace each other (P202).
// - a fault is reported at the 'owner' site and answered with what is not stored and what still holds. A pause or a KILL that
//   could not be stored latches entries until the restart, with a fatal alert.
import { HARD_CAPS } from '../config/caps.ts';
import { readActivePositions } from '../storage/repo-book.ts';
import { readFlags } from '../storage/repo-flags.ts';
import { confirmedUnpauses, openRequest, supersedeUnpause, useRequest, type RequestKind, type RequestUse } from '../storage/repo-owner-requests.ts';
import { pause } from '../storage/repo-owner.ts';
import { confirmedSince, queueReply, supersedeConfirmations } from '../storage/repo-telegram.ts';
import type { Reader } from '../storage/sqlite.ts';
import type { OwnerUpdate } from '../telegram/auth.ts';
import { confirmText, failedText, pauseText, slowDownText, stopFailedText, stopOutcomeText, stopRefusedText, type StopRefusal } from '../telegram/format.ts';
import { alertSafely, anchorAfter } from './approve-tx.ts';
import { classify } from './faults.ts';
import type { OwnerDeps } from './owner-tx.ts';

/** s.7: at most this many confirmed changes in the window; an unpause is one, a stop never. */
export const CHANGE_RULES = Object.freeze({ perWindow: 3, windowMs: 600_000 });

export type StopDeps = OwnerDeps & { readonly ids: { nonceId(): string } };

/** What a command did, and the reply still to queue (built lazily, so a formatter refusal is caught once); null: queued already. */
export interface StopDone {
  readonly code: string;
  readonly reply: (() => string) | null;
}

export type StopCommand = { readonly kind: 'pause' | 'kill' | 'panic' | 'unpause' } | { readonly kind: 'sell'; readonly positionId: string };

type Failing = 'pause' | 'kill' | 'panic' | 'sell' | 'unpause';
const MAX_SLIPPAGE_BPS = HARD_CAPS.emergencySellSlippageBps;

const done = (code: string, reply: StopDone['reply'] = null): StopDone => ({ code, reply });
const refused = (reason: StopRefusal): StopDone => done(reason === 'nothing-to-sell' ? reason : `refused:${reason}`, () => stopRefusedText(reason));

/** How many changes were confirmed in the window: /set, /rollback and /resume, the pause's end among them (P202). */
export function changesSince(r: Reader, now: number): number {
  const since = Math.max(0, now - CHANGE_RULES.windowMs);
  return confirmedSince(r, since) + confirmedUnpauses(r, since);
}

/** A fault of a stop command: reported, and answered with what is not stored and what still holds. */
function failed(deps: StopDeps, e: unknown, command: Failing, paused: boolean): StopDone {
  const f = classify(e);
  deps.faults.report('owner', f);
  return done(f.code, () => (command === 'unpause' ? failedText('resume', f.code) : stopFailedText({ command, code: f.code, paused })));
}

/** A stop that could not be stored: entries stay latched until the restart, and the owner hears of it outside the database. */
export function stopNotStored(deps: StopDeps, code: 'pause-write-failed' | 'kill-write-failed'): void {
  deps.latch.set(code);
  alertSafely(deps.alerts, deps.latch, { code, severity: 'fatal' });
}

/** The pause, in a transaction of its own with the end of an open /resume pause question: 'set', 'already' or, when it could not be stored, the answer. */
function pauseFirst(deps: StopDeps, now: number, command: 'pause' | 'kill' | 'panic'): 'set' | 'already' | StopDone {
  let set: boolean;
  try {
    set = deps.db.transaction((tx) => {
      supersedeUnpause(tx, now); // the newest order wins: an older "End the pause?" button is dead (R6), also when paused already
      return pause(tx, now, 'owner-telegram', command);
    });
  } catch (e) {
    stopNotStored(deps, 'pause-write-failed');
    return failed(deps, e, command, false);
  }
  if (set) {
    anchorAfter(deps);
  }
  return set ? 'set' : 'already';
}

function onPanic(deps: StopDeps, ownerId: bigint, now: number): StopDone {
  const nonce = deps.ids.nonceId();
  const open = deps.db.transaction((tx) => {
    const positions = readActivePositions(tx).filter((p) => p.mode === 'paper').length;
    if (positions === 0) {
      return false;
    }
    openRequest(tx, now, ownerId, nonce, { kind: 'panic', positionId: null });
    queueReply(tx, now, { code: 'panic', text: confirmText({ kind: 'panic', positions, maxSlippageBps: MAX_SLIPPAGE_BPS }), confirmNonce: nonce });
    return true;
  });
  return open ? done('confirm-open') : refused('nothing-to-sell');
}

function onKill(deps: StopDeps, ownerId: bigint, now: number): StopDone {
  const nonce = deps.ids.nonceId();
  const text = confirmText({ kind: 'kill' });
  deps.db.transaction((tx) => {
    openRequest(tx, now, ownerId, nonce, { kind: 'kill', positionId: null });
    queueReply(tx, now, { code: 'kill', text, confirmNonce: nonce });
  });
  return done('confirm-open');
}

function onSell(deps: StopDeps, ownerId: bigint, now: number, positionId: string): StopDone {
  const nonce = deps.ids.nonceId();
  const refusal = deps.db.transaction((tx) => {
    const p = readActivePositions(tx).find((x) => x.id === positionId && x.mode === 'paper');
    if (p === undefined) {
      return 'no-position';
    }
    if (p.status === 'opening') {
      return 'opening';
    }
    openRequest(tx, now, ownerId, nonce, { kind: 'sell', positionId });
    queueReply(tx, now, { code: 'sell', text: confirmText({ kind: 'sell', id: p.id, mint: p.mint, maxSlippageBps: MAX_SLIPPAGE_BPS }), confirmNonce: nonce });
    return null;
  });
  return refusal === null ? done('confirm-open') : refused(refusal);
}

function onUnpause(deps: StopDeps, ownerId: bigint, now: number): StopDone {
  const nonce = deps.ids.nonceId();
  const text = confirmText({ kind: 'unpause' });
  const result = deps.db.transaction((tx) => {
    if (readFlags(tx).pausedAt === null) {
      return 'not-paused';
    }
    if (changesSince(tx, now) >= CHANGE_RULES.perWindow) {
      return 'slow-down';
    }
    supersedeConfirmations(tx, now);
    openRequest(tx, now, ownerId, nonce, { kind: 'unpause', positionId: null });
    queueReply(tx, now, { code: 'resume', text, confirmNonce: nonce });
    return 'open';
  });
  if (result === 'slow-down') {
    return done(result, slowDownText);
  }
  return result === 'open' ? done('confirm-open') : refused(result);
}

/** One stop command of the owner's (paired as `ownerId`). Never throws: a fault is reported and answered. */
export function stopCommand(deps: StopDeps, ownerId: bigint, now: number, c: StopCommand): StopDone {
  let paused = false;
  if (c.kind === 'pause' || c.kind === 'kill' || c.kind === 'panic') {
    const p = pauseFirst(deps, now, c.kind);
    if (typeof p !== 'string') {
      return p;
    }
    if (c.kind === 'pause') {
      return done(p === 'set' ? 'paused' : 'already-paused', () => pauseText(p === 'already'));
    }
    paused = true;
  }
  try {
    switch (c.kind) {
      case 'kill':
        return onKill(deps, ownerId, now);
      case 'panic':
        return onPanic(deps, ownerId, now);
      case 'sell':
        return onSell(deps, ownerId, now, c.positionId);
      case 'unpause':
        return onUnpause(deps, ownerId, now);
    }
  } catch (e) {
    return failed(deps, e, c.kind, paused);
  }
}

function useCode(u: RequestUse): string {
  if (u.kind === 'not-paused') {
    return 'refused:not-paused';
  }
  if (u.kind !== 'confirmed') {
    return `tap:${u.kind}`;
  }
  switch (u.request) {
    case 'kill':
      return u.was === 'set' ? 'kill-set' : 'kill-already-set';
    case 'panic':
      return u.positions === 0 ? 'nothing-to-sell' : 'panic-on';
    case 'sell':
      return u.closed ? 'already-closed' : 'sell-on';
    case 'unpause':
      return 'unpaused';
  }
}

/** Whether the pause is stored now; one that cannot be read is none. */
function stillPaused(deps: StopDeps): boolean {
  try {
    return readFlags(deps.db).pausedAt !== null;
  } catch {
    return false;
  }
}

/** The button of a stop request (`request`: what its nonce names): used with its whole effect in one transaction. */
export function stopTap(deps: StopDeps, ownerId: bigint, now: number, request: RequestKind, tap: Extract<OwnerUpdate, { kind: 'tap' }>): StopDone {
  let use: RequestUse;
  try {
    use = deps.db.transaction((tx) => useRequest(tx, now, ownerId, tap));
  } catch (e) {
    // the pause of the first message was stored before the question, but may have been ended at the PC since
    const paused = stillPaused(deps);
    if (request === 'kill' && tap.choice === 'confirm') {
      stopNotStored(deps, 'kill-write-failed');
    } else if ((request === 'kill' || request === 'panic') && !paused) {
      stopNotStored(deps, 'pause-write-failed'); // the answer says that buys are stopped: they are
    }
    return failed(deps, e, request, paused);
  }
  if (use.kind === 'confirmed') {
    if (use.request === 'kill') {
      deps.latch.markKill();
    }
    anchorAfter(deps);
  }
  const shown = use.kind === 'unknown' ? ({ kind: 'expired', request } as const) : use; // pruned since it was looked up
  return done(useCode(shown), () => stopOutcomeText(shown));
}
