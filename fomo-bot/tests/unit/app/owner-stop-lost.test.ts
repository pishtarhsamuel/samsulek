// What a stop command says and does when something around it fails (PHASE3_DESIGN s.24.19, "As built"): an answer that is lost
// after the stop was stored never claims that nothing changed, and a clock that gives no time still stops new buys.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleOwnerUpdate, type OwnerHandlerDeps } from '../../../src/app/owner.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { checkOwner, pairClaimOf, pairCodeHash, type OwnerUpdate } from '../../../src/telegram/auth.ts';
import { claimPairing } from '../../../src/storage/repo-telegram.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { readFlags } from '../../../src/storage/repo-flags.ts';
import { unpause } from '../../../src/storage/repo-owner.ts';
import { activeOrders, requestCovers } from '../../../src/storage/repo-requests.ts';
import { StorageError, type Db, type NotPromise, type Tx } from '../../../src/storage/sqlite.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { openPosition } from './tx-world.ts';
import { T } from './world.ts';

const OWNER = 4_242n;
const CODE = 'abcdefgh2345';
const MINT = 'So11111111111111111111111111111111111111112';
const P1 = `ps_${'1'.padStart(32, '0')}`;
const nonceOf = (n: number): string => `cf_${n.toString(16).padStart(32, '0')}`;

interface World extends DayWorld {
  readonly lines: DecisionInput[];
  readonly handler: OwnerHandlerDeps;
}

/** `wrap` may put a failing database or clock in front of the handler's. */
function world(wrap: (d: OwnerHandlerDeps) => OwnerHandlerDeps = (d) => d): World {
  const w = dayWorld();
  w.db.transaction((tx) => newPairingCode(tx, T - 2_000, pairCodeHash(CODE)));
  const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: `/pair ${CODE}`, foreign: false });
  assert.ok(claim.ok);
  assert.equal(w.db.transaction((tx) => claimPairing(tx, T - 1_000, claim.claim)).kind, 'paired');
  const lines: DecisionInput[] = [];
  let nonces = 0;
  const handler: OwnerHandlerDeps = {
    db: w.db,
    clock: w.clock,
    latch: w.latch,
    faults: w.deps.faults,
    alerts: w.alerts,
    anchors: w.anchors,
    ids: { nonceId: () => nonceOf((nonces += 1)) },
    decisions: { write: (ls: readonly DecisionInput[]) => void lines.push(...ls), stubs: () => Object.freeze({}) },
    memory: { telegramDown: () => false, facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 }) },
  };
  return Object.assign(w, { lines, handler: wrap(handler) });
}

const text = (t: string): OwnerUpdate => {
  const c = checkOwner({ kind: 'message', updateId: 5, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: t, foreign: false }, OWNER);
  assert.ok(c.ok);
  return c.update;
};
const tap = (n: number, choice: 'c' | 'x' = 'c'): OwnerUpdate => {
  const c = checkOwner({ kind: 'callback', updateId: 6, queryId: 'q-1', from: { id: OWNER, isBot: false }, chatId: OWNER, data: `${choice}:${nonceOf(n)}` }, OWNER);
  assert.ok(c.ok);
  return c.update;
};
const replies = (db: Db): string[] => db.all("SELECT text FROM outbox WHERE kind = 'reply' ORDER BY id").map((r) => String(r['text']));
const run = (w: World, u: OwnerUpdate): string => handleOwnerUpdate(w.handler, OWNER, u).code;

/** A database whose `n`th transaction from now on fails before its body runs. */
function failing(db: Db, n: () => number): Db {
  let seen = 0;
  return new Proxy(db, {
    get(target, key) {
      if (key === 'transaction') {
        return <R>(fn: (tx: Tx) => NotPromise<R>): NotPromise<R> => {
          seen += 1;
          if (seen === n()) {
            throw new StorageError('busy', 'planted');
          }
          return target.transaction(fn);
        };
      }
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe('the stop commands, end to end', () => {
  it('/kill pauses at once and sets KILL with its button; /panic then covers the open position; /resume pause lifts the pause only', () => {
    const w = world();
    openPosition(w.db, P1, MINT);
    assert.equal(run(w, text('/kill')), 'confirm-open');
    assert.equal(readFlags(w.db).pausedAt !== null, true);
    assert.equal(readFlags(w.db).kill, null);
    assert.equal(run(w, tap(1)), 'kill-set');
    assert.equal(readFlags(w.db).kill !== null, true);
    assert.equal(run(w, tap(1)), 'tap:already');
    assert.equal(run(w, text('/panic')), 'confirm-open');
    assert.equal(run(w, tap(2)), 'panic-on');
    const orders = activeOrders(w.db);
    assert.equal(orders.length, 1);
    assert.equal(requestCovers(w.db, orders[0]?.id ?? 0, P1), true);
    assert.equal(run(w, text('/resume pause')), 'confirm-open');
    assert.equal(run(w, tap(3)), 'unpaused');
    assert.equal(readFlags(w.db).pausedAt, null);
    assert.equal(readFlags(w.db).kill !== null, true);
    assert.equal(activeOrders(w.db).length, 1);
    assert.equal(run(w, text(`/sell ${P1}`)), 'confirm-open');
    assert.equal(run(w, tap(4, 'x')), 'tap:cancelled');
  });
});

describe('the newest order wins (R6)', () => {
  it('any stop kills an older "End the pause?" button, also while paused already and with nothing to sell (P: the old button frees buying)', () => {
    for (const [stop, held] of [['/pause', false], ['/panic', false], ['/panic', true], ['/kill', false]] as const) {
      const w = world();
      if (held) {
        openPosition(w.db, P1, MINT);
      }
      assert.equal(run(w, text('/pause')), 'paused');
      assert.equal(run(w, text('/resume pause')), 'confirm-open');
      run(w, text(stop));
      assert.equal(run(w, tap(1)), 'tap:expired', stop);
      assert.equal(readFlags(w.db).pausedAt !== null, true, stop);
      assert.equal(run(w, text('/resume pause')), 'confirm-open', 'a new question works');
    }
  });

  it('a pause whose old question cannot be closed is not stored, and latches (P: the failure swallowed)', () => {
    const w = world((d) => ({ ...d, db: failing(d.db, () => 1) }));
    assert.equal(run(w, text('/pause')) === 'paused', false);
    assert.equal(readFlags(w.db).pausedAt, null);
    assert.deepEqual(w.latch.blocked().includes('pause-write-failed'), true);
  });
});

describe('something around a stop fails', () => {
  it('the answer is lost after the stop was stored: the text claims nothing about what is stored', () => {
    let at = 0;
    const w = world((d) => ({ ...d, db: failing(d.db, () => at) }));
    at = 2; // 1: the pause; 2: its answer; 3: the text about the lost answer
    run(w, text('/pause'));
    assert.equal(readFlags(w.db).pausedAt !== null, true);
    assert.deepEqual(replies(w.db), ['The answer to /pause was lost (error:storage-busy). /status shows what is stopped.']);
  });

  it('the answer to the KILL button is lost: KILL is stored, and the text does not say otherwise', () => {
    let at = 0;
    const w = world((d) => ({ ...d, db: failing(d.db, () => at) }));
    run(w, text('/kill')); // 1: the pause; 2: the question
    at = 4; // 3: the button; 4: its answer
    run(w, tap(1));
    assert.equal(readFlags(w.db).kill !== null, true);
    assert.equal(replies(w.db).at(-1), 'The answer to /kill was lost (error:storage-busy). /status shows what is stopped.');
  });

  it('the KILL button that cannot be stored latches entries with a fatal alert; its Cancel, failing the same way, does not', () => {
    for (const choice of ['c', 'x'] as const) {
      let at = 0;
      const w = world((d) => ({ ...d, db: failing(d.db, () => at) }));
      run(w, text('/kill')); // 1: the pause; 2: the question
      at = 3; // the button
      run(w, tap(1, choice));
      assert.equal(readFlags(w.db).kill, null);
      assert.equal(w.latch.blocked().includes('kill-write-failed'), choice === 'c');
      assert.equal(w.alerts.codes().includes('kill-write-failed'), choice === 'c');
      assert.equal(replies(w.db).at(-1), '/kill failed (error:storage-busy): KILL is NOT stored. New buys are paused. Send it again, or type .\\fomo kill at the PC.');
    }
  });

  it('a KILL or panic button fails after the pause was ended at the PC: the answer says that buys are stopped, so they are; a sale of one position latches nothing', () => {
    for (const [command, choice, latched] of [['/kill', 'c', 'kill-write-failed'], ['/kill', 'x', 'pause-write-failed'], ['/panic', 'c', 'pause-write-failed'], ['/panic', 'x', 'pause-write-failed'], [`/sell ${P1}`, 'c', null]] as const) {
      let at = 0;
      const w = world((d) => ({ ...d, db: failing(d.db, () => at) }));
      openPosition(w.db, P1, MINT);
      run(w, text(command));
      if (latched !== null) {
        w.db.transaction((tx) => unpause(tx, w.clock.now(), 'owner-server'));
      }
      at = latched === null ? 2 : 3; // the button
      run(w, tap(1, choice));
      assert.deepEqual([...w.latch.blocked()], latched === null ? [] : [latched], `${command} ${choice}`);
      assert.equal(w.alerts.seen.filter((a) => a.severity === 'fatal').length, latched === null ? 0 : 1);
      assert.equal(String(replies(w.db).at(-1)).includes('New buys are stopped only until a restart.'), latched !== null, `${command} ${choice}`);
      assert.equal(String(replies(w.db).at(-1)).includes('New buys are paused.'), false);
    }
  });

  it('a panic button fails while the pause holds: no latch; were the pause unreadable, entries latch', () => {
    for (const unreadable of [false, true]) {
      let at = 0;
      let deaf = false;
      const w = world((d) => {
        const db = failing(d.db, () => at);
        return {
          ...d,
          db: new Proxy(db, {
            get(target, key) {
              if (key === 'transaction') {
                return <R>(fn: (tx: Tx) => NotPromise<R>): NotPromise<R> => {
                  try {
                    return target.transaction(fn);
                  } catch (e) {
                    deaf = unreadable; // from the failure on, the next read outside a transaction fails too
                    throw e;
                  }
                };
              }
              if (key === 'get' && deaf) {
                deaf = false;
                throw new StorageError('busy', 'planted');
              }
              return Reflect.get(target, key, target) as unknown;
            },
          }),
        };
      });
      openPosition(w.db, P1, MINT);
      run(w, text('/panic'));
      at = 3;
      run(w, tap(1));
      assert.deepEqual([...w.latch.blocked()], unreadable ? ['pause-write-failed'] : []);
      assert.equal(String(replies(w.db).at(-1)).includes(unreadable ? 'only until a restart' : 'New buys are paused.'), true);
    }
  });

  it('a clock that gives no time: /pause, /kill and /panic store nothing, so new buys stop until the restart, with a fatal alert; /status does not', () => {
    for (const [t, latched] of [['/pause', true], ['/kill', true], ['/panic', true], ['/status', false], ['/resume pause', false]] as const) {
      const w = world((d) => ({
        ...d,
        clock: Object.assign(Object.create(d.clock) as OwnerHandlerDeps['clock'], {
          now: (): number => {
            throw new Error('planted');
          },
        }),
      }));
      run(w, text(t));
      assert.equal(w.latch.blocked().includes('pause-write-failed'), latched, t);
      assert.equal(w.alerts.seen.some((a) => a.code === 'pause-write-failed' && a.severity === 'fatal'), latched, t);
      assert.equal(readFlags(w.db).pausedAt, null);
    }
  });
});
