// The owner's stop commands through the owner's handler (app/owner-stop.ts, app/owner.ts; docs/PHASE3_DESIGN.md s.24.6 and
// s.24.19, step 3k-2): every row of the command table with its line, its exact reply and what it wrote; the pause that
// nothing undoes; the buttons and how they end; the limit of 3 changes in 10 minutes in every mix with an unpause; that
// nothing which stops the bot stops a stop command; isStopUpdate. The faults are in owner-stop-faults.test.ts, the taking
// of an update once in telegram/auth.test.ts and owner.test.ts. Written before src/app/owner-stop.ts. Readings:
// - R527: a live position is no active paper position: /panic does not count it, /sell answers no-position. A 'stuck' one is
//   not tried here: today storage refuses to read any list that holds one (repo-book.ts), whoever asks.
// - R528: with KILL set already the button marks KILL seen in the latch too: KILL is stored then as well.
// - R529: at most 3 changes in 10 minutes: the change of exactly 10 minutes ago still counts, as confirmedSince does today.
// - R530: a malformed id or an argument too many is today's refusal (bad-args): only its line and "Usage: /<command>" are held
//   here, the rest of the usage words is free.
// - R531: isStopUpdate is false for /resume pause and its button (s.24.19 names four texts and three kinds), and false once
//   the update is taken.
// - R532: the order of s.24.19 for /resume pause holds: no pause is said before "slow down".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleOwnerUpdate, isStopUpdate } from '../../../src/app/owner.ts';
import { readFlags, readHalts, setHalt, setKill } from '../../../src/storage/repo-flags.ts';
import { unpause } from '../../../src/storage/repo-owner.ts';
import { verifyAuditChain } from '../../../src/storage/repo-audit.ts';
import { StorageError, type Reader } from '../../../src/storage/sqlite.ts';
import type { OwnerUpdate } from '../../../src/telegram/auth.ts';
import { dump } from '../storage/helpers.ts';
import { OTHER, OWNER, move, nonceOf, position, positionOf } from '../storage/requests-world.ts';
import {
  WORDS,
  commands,
  killed,
  lastLine,
  lastNonce,
  lastReply,
  newestAudit,
  openQuestions,
  paused,
  press,
  replies,
  requests,
  running,
  send,
  shortOf,
  stopWorld,
  tapOf,
  textOf,
  type StopWorld,
} from './owner-stop-world.ts';

const MIN = 60_000;
const PAUSE_ROW = 'owner-telegram owner:pause';

/** The command ran with this line, this reply (and its buttons or none), and no fault, alert or latch. */
function ran(w: StopWorld, out: { readonly code: string; readonly answerQuery: string | null }, command: string, code: string, text: string, buttons: boolean): void {
  assert.equal(out.code, code);
  assert.deepEqual(lastLine(w).slice(0, 2), [`cmd:${command}`, code]);
  const reply = lastReply(w);
  assert.equal(reply.text, text);
  assert.equal(reply.code, command);
  assert.equal(reply.nonce !== null, buttons);
  assert.deepEqual([w.alerts.seen, w.latch.blocked()], [[], []]);
}
const anchored = (w: StopWorld): void => assert.equal(w.anchors.written.at(-1)?.id, newestAudit(w.db), 'the anchor is at the newest audit row');
/** Everything but the outbox is as it was. */
function onlyReplied(w: StopWorld, fn: () => void): void {
  const strip = (): string => JSON.stringify((JSON.parse(dump(w.db)) as { rows: [string, unknown][] }).rows.filter(([name]) => name !== 'outbox'));
  const [before, n, anchors] = [strip(), replies(w.db).length, w.anchors.written.length];
  fn();
  assert.equal(strip(), before);
  assert.equal(replies(w.db).length, n + 1, 'one reply');
  assert.equal(w.anchors.written.length, anchors, 'no anchor');
}

describe('/pause: at once, no question', () => {
  it('stores the pause with the owner\'s row, moves the anchor, and says so; again: already paused, nothing written', () => {
    const w = stopWorld();
    ran(w, send(w, '/pause'), 'pause', 'paused', WORDS.paused, false);
    assert.equal(paused(w), true);
    assert.deepEqual(commands(w), [PAUSE_ROW]);
    anchored(w);
    onlyReplied(w, () => ran(w, send(w, '/pause'), 'pause', 'already-paused', WORDS.alreadyPaused, false));
    assert.deepEqual([requests(w), killed(w)], [[], false]);
    assert.equal(verifyAuditChain(w.db).newestId, newestAudit(w.db));
  });
});

describe('/kill: the pause now, KILL by the button', () => {
  it('the message pauses, asks, and sets no KILL; the button sets it, once, in the owner\'s name', () => {
    const w = stopWorld();
    ran(w, send(w, '/kill'), 'kill', 'confirm-open', WORDS.askKill, true);
    assert.deepEqual([paused(w), killed(w), w.latch.killSeen()], [true, false, false]);
    assert.deepEqual(commands(w), [PAUSE_ROW]);
    assert.equal(w.db.get("SELECT detail_json FROM audit_log WHERE action = 'owner:pause'")?.['detail_json'], '{"command":"kill"}');
    anchored(w);
    assert.deepEqual(openQuestions(w).map((r) => [r.kind, r.nonce]), [['kill', lastNonce(w)]]);
    const nonce = lastNonce(w);
    const out = press(w, nonce);
    ran(w, out, 'kill', 'kill-set', WORDS.killSet, false);
    assert.equal(out.answerQuery, 'q-1');
    assert.deepEqual([paused(w), killed(w), w.latch.killSeen()], [true, true, true]);
    assert.equal(readFlags(w.db).kill?.source, 'telegram');
    assert.deepEqual(commands(w), [PAUSE_ROW, 'owner-telegram owner:kill', 'engine engine:kill-set']);
    anchored(w);
    assert.equal(verifyAuditChain(w.db).newestId, newestAudit(w.db));
  });

  it('twice: the second question replaces the first, whose button is expired; the second works', () => {
    const w = stopWorld();
    send(w, '/kill');
    const first = lastNonce(w);
    ran(w, send(w, '/kill'), 'kill', 'confirm-open', WORDS.askKill, true);
    const second = lastNonce(w);
    assert.equal(openQuestions(w).length, 1);
    assert.deepEqual(commands(w), [PAUSE_ROW], 'paused once');
    onlyReplied(w, () => ran(w, press(w, first), 'kill', 'tap:expired', WORDS.expired, false));
    assert.equal(killed(w), false);
    ran(w, press(w, second), 'kill', 'kill-set', WORDS.killSet, false);
  });

  it('KILL set already, at the PC: the question comes all the same, the button says so, its first time and source stay (R528)', () => {
    const w = stopWorld();
    w.db.transaction((tx) => setKill(tx, w.clock.now() - 9_000, 'cli'));
    const was = readFlags(w.db).kill;
    ran(w, send(w, '/kill'), 'kill', 'confirm-open', WORDS.askKill, true);
    ran(w, press(w, lastNonce(w)), 'kill', 'kill-already-set', WORDS.killWasSet, false);
    assert.deepEqual(readFlags(w.db).kill, was);
    assert.equal(w.latch.killSeen(), true);
    assert.equal(commands(w).at(-1), 'owner-telegram owner:kill');
    anchored(w);
  });
});

describe('/panic: the pause now, the sale of everything by the button', () => {
  it('asks with the number of active paper positions, one in its own words; an opening one counts, a closed or live one does not (R527)', () => {
    const w = stopWorld();
    position(w.sql, 1, 'opening');
    position(w.sql, 2, 'closed');
    position(w.sql, 4, 'open', undefined, 'live');
    ran(w, send(w, '/panic'), 'panic', 'confirm-open', WORDS.askPanic(1), true);
    assert.equal(paused(w), true);
    assert.deepEqual(commands(w), [PAUSE_ROW]);
    position(w.sql, 5, 'exiting');
    ran(w, send(w, '/panic'), 'panic', 'confirm-open', WORDS.askPanic(2), true);
    const at = w.clock.now();
    ran(w, press(w, lastNonce(w)), 'panic', 'panic-on', WORDS.panicOn(2), false);
    assert.deepEqual(running(w).map((r) => [r.kind, r.confirmed_at, r.covers_to]), [['panic', at, at]]);
    assert.deepEqual([paused(w), killed(w), w.latch.killSeen()], [true, false, false]);
    assert.equal(commands(w).at(-1), 'owner-telegram owner:panic');
    anchored(w);
  });

  it('with nothing to sell: the pause and a reply, no question; paused already, only the reply', () => {
    const w = stopWorld();
    position(w.sql, 1, 'closed');
    ran(w, send(w, '/panic'), 'panic', 'nothing-to-sell', WORDS.nothingToSell, false);
    assert.deepEqual([paused(w), requests(w)], [true, []]);
    assert.deepEqual(commands(w), [PAUSE_ROW]);
    anchored(w);
    onlyReplied(w, () => ran(w, send(w, '/panic'), 'panic', 'nothing-to-sell', WORDS.nothingToSell, false));
  });

  it('everything sold between the question and the button: nothing left to sell, no order runs', () => {
    const w = stopWorld();
    position(w.sql, 1);
    send(w, '/panic');
    move(w.sql, 1, 'closed');
    ran(w, press(w, lastNonce(w)), 'panic', 'nothing-to-sell', WORDS.panicEmpty, false);
    assert.deepEqual([running(w), requests(w).map((r) => r.outcome)], [[], ['done']]);
    anchored(w);
  });

  it('a second /panic while one runs: its button replaces the first order; there is never more than one', () => {
    const w = stopWorld();
    position(w.sql, 1);
    send(w, '/panic');
    press(w, lastNonce(w));
    ran(w, send(w, '/panic'), 'panic', 'confirm-open', WORDS.askPanic(1), true);
    assert.equal(running(w).length, 1, 'the first runs until the second button');
    press(w, lastNonce(w));
    assert.deepEqual(requests(w).map((r) => r.outcome), ['superseded', null]);
  });
});

describe('/sell: one position, by its id', () => {
  it('an open and an exiting one: the question with its short mint, then the order; neither pauses', () => {
    const w = stopWorld();
    for (const [n, status] of [[1, 'open'], [2, 'exiting']] as const) {
      position(w.sql, n, status);
      ran(w, send(w, `/sell ${positionOf(n)}`), 'sell', 'confirm-open', WORDS.askSell(positionOf(n), shortOf(w, n)), true);
      ran(w, press(w, lastNonce(w)), 'sell', 'sell-on', WORDS.sellOn(positionOf(n)), false);
      anchored(w);
    }
    assert.deepEqual(running(w).map((r) => [r.kind, r.position_id]), [['sell', positionOf(1)], ['sell', positionOf(2)]]);
    assert.deepEqual(commands(w), ['owner-telegram owner:sell', 'owner-telegram owner:sell']);
    assert.deepEqual([paused(w), killed(w)], [false, false]);
  });

  it('an unknown, a closed and a live one: no such open position; one still being bought: try again; nothing is written (R527)', () => {
    const w = stopWorld();
    position(w.sql, 1, 'closed');
    position(w.sql, 3, 'open', undefined, 'live');
    position(w.sql, 4, 'opening');
    for (const n of [9, 1, 3]) {
      onlyReplied(w, () => ran(w, send(w, `/sell ${positionOf(n)}`), 'sell', 'refused:no-position', WORDS.noPosition, false));
    }
    onlyReplied(w, () => ran(w, send(w, `/sell ${positionOf(4)}`), 'sell', 'refused:opening', WORDS.opening, false));
  });

  it('a foreign-looking or malformed id is refused as a command, never looked up, and the reply repeats nothing of it (R530)', () => {
    const w = stopWorld();
    position(w.sql, 1);
    const one = positionOf(1);
    for (const id of ['1', 'all', 'Coin'.repeat(9), one.toUpperCase(), one.slice(0, -1), `${one}0`, one.replace('ps_', 'or_'), one.replace('ps_', 'cf_'), one.slice(3), `${one} ${one}`, `${one}'--`]) {
      onlyReplied(w, () => {
        const out = send(w, `/sell ${id}`);
        assert.equal(out.code, 'refused:bad-args', JSON.stringify(id));
        const { text, nonce } = lastReply(w);
        assert.ok(text.startsWith('Usage: /sell') && nonce === null, text);
        assert.ok(id.length < 4 || !text.includes(id));
      });
    }
  });

  it('closed between the question and the button: nothing to sell, no order runs; beside a running panic, the panic stays', () => {
    const w = stopWorld();
    position(w.sql, 1);
    position(w.sql, 2);
    send(w, '/panic');
    press(w, lastNonce(w));
    send(w, `/sell ${positionOf(1)}`);
    press(w, lastNonce(w));
    send(w, `/sell ${positionOf(2)}`);
    move(w.sql, 2, 'closed');
    ran(w, press(w, lastNonce(w)), 'sell', 'already-closed', WORDS.sellClosed, false);
    assert.deepEqual(running(w).map((r) => [r.kind, r.position_id]), [['panic', null], ['sell', positionOf(1)]]);
  });
});

describe('/resume pause: only its button frees the buys, and only from the pause', () => {
  it('asks, and its button lifts the pause; KILL, a halt, the latch and a running panic are as they were (P)', () => {
    const w = stopWorld();
    position(w.sql, 1);
    send(w, '/panic');
    press(w, lastNonce(w));
    send(w, '/kill');
    press(w, lastNonce(w));
    w.db.transaction((tx) => setHalt(tx, 'peak-halt:paper', w.clock.now()));
    const [kill, halts, order] = [readFlags(w.db).kill, readHalts(w.db), running(w)];
    const rowsBefore = commands(w).length;
    ran(w, send(w, '/resume pause'), 'resume', 'confirm-open', WORDS.askUnpause, true);
    assert.equal(paused(w), true, 'the message alone frees nothing');
    ran(w, press(w, lastNonce(w)), 'resume', 'unpaused', WORDS.unpaused, false);
    assert.equal(paused(w), false);
    assert.deepEqual([readFlags(w.db).kill, readHalts(w.db), running(w), w.latch.killSeen()], [kill, halts, order, true]);
    assert.deepEqual(commands(w).slice(rowsBefore), ['owner-telegram owner:unpause'], 'one row for the request and the flag');
    anchored(w);
  });

  it('no pause: says so, opens nothing; the pause gone before the button: the same words, and nothing is written in the owner\'s name', () => {
    const w = stopWorld();
    onlyReplied(w, () => ran(w, send(w, '/resume pause'), 'resume', 'refused:not-paused', WORDS.notPaused, false));
    send(w, '/pause');
    send(w, '/resume pause');
    const nonce = lastNonce(w);
    assert.equal(w.db.transaction((tx) => unpause(tx, w.clock.now(), 'owner-server')), true);
    const before = commands(w);
    ran(w, press(w, nonce), 'resume', 'refused:not-paused', WORDS.notPaused, false);
    assert.deepEqual([commands(w), openQuestions(w)], [before, []]);
  });
});

describe('the buttons: Cancel, 60 seconds, a second press', () => {
  const OPEN: readonly (readonly ['kill' | 'panic' | 'sell' | 'unpause', string, string])[] = [
    ['kill', '/kill', 'kill'],
    ['panic', '/panic', 'panic'],
    ['sell', `/sell ${positionOf(1)}`, 'sell'],
    ['unpause', '/resume pause', 'resume'],
  ];
  const asked = (text: string): StopWorld => {
    const w = stopWorld();
    position(w.sql, 1);
    if (text === '/resume pause') {
      send(w, '/pause');
    }
    send(w, text);
    return w;
  };

  for (const [kind, text, command] of OPEN) {
    it(`${text.split(' ')[0]} (${kind}): Cancel, and 60 seconds: nothing happens, and a pause that is there stays (P)`, () => {
      for (const how of ['cancel', 'late'] as const) {
        const w = asked(text);
        const [was, audit, anchors] = [paused(w), commands(w), w.anchors.written.length];
        assert.equal(was, kind !== 'sell');
        const nonce = lastNonce(w);
        if (how === 'late') {
          w.clock.advance(MIN);
        }
        ran(w, press(w, nonce, how === 'cancel' ? 'x' : 'c'), command, how === 'cancel' ? 'tap:cancelled' : 'tap:expired', how === 'cancel' ? WORDS.cancelled[kind] : WORDS.expired, false);
        assert.deepEqual([paused(w), killed(w), w.latch.killSeen(), running(w), openQuestions(w)], [was, false, false, [], []]);
        assert.deepEqual([commands(w), w.anchors.written.length], [audit, anchors], 'no owner row, no anchor');
        // and pressed again it is still nothing
        onlyReplied(w, () => ran(w, press(w, nonce), command, 'tap:expired', WORDS.expired, false));
      }
    });

    it(`${text.split(' ')[0]} (${kind}): a used button says it was used, whatever is pressed and however late, and does nothing more (P200, P)`, () => {
      const w = asked(text);
      const nonce = lastNonce(w);
      press(w, nonce);
      for (const [choice, later] of [['c', 0], ['x', 0], ['c', 5 * MIN]] as const) {
        w.clock.advance(later);
        onlyReplied(w, () => ran(w, press(w, nonce, choice), command, 'tap:already', WORDS.already, false));
      }
    });
  }

  it('at 59.999 seconds a button still works', () => {
    const w = asked('/kill');
    w.clock.advance(59_999);
    assert.equal(press(w, lastNonce(w)).code, 'kill-set');
  });

  it('a nonce that names no request goes on to the confirmations, as before: an open /set works, an unknown one is today\'s answer', () => {
    const w = asked('/kill');
    const kill = lastNonce(w);
    send(w, '/set risk.entriesPerDay 5');
    assert.equal(press(w, lastNonce(w)).code, 'done');
    assert.equal(openQuestions(w).length, 1, 'the kill question is still open beside it (P202)');
    assert.equal(press(w, nonceOf(77)).code, 'tap:unknown');
    assert.equal(press(w, kill).code, 'kill-set');
  });

  it('a kill, panic or sell question replaces an open one of its own table, and closes no open confirmation, nor the other way round (P202)', () => {
    const w = asked('/kill');
    send(w, '/set risk.entriesPerDay 5');
    const set = lastNonce(w);
    for (const text of ['/kill', '/panic', `/sell ${positionOf(1)}`]) {
      send(w, text);
      assert.equal(openQuestions(w).length, 1, text);
    }
    const sell = lastNonce(w);
    assert.equal(press(w, set).code, 'done');
    assert.equal(press(w, sell).code, 'sell-on');
  });
});

describe('the limit of 3 changes in 10 minutes counts unpauses and confirmations together (P)', () => {
  let limit = 5;
  /** One change, confirmed: a /set, or a /pause ended again. */
  const change = (w: StopWorld, kind: 'set' | 'unpause'): void => {
    if (kind === 'set') {
      limit = limit === 5 ? 4 : 5;
      assert.equal(send(w, `/set risk.entriesPerDay ${limit}`).code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'done');
    } else {
      send(w, '/pause');
      assert.equal(send(w, '/resume pause').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'unpaused');
    }
  };
  const MIXES = [0, 1, 2, 3, 4, 5, 6, 7].map((bits) => [1, 2, 4].map((b) => ((bits & b) === 0 ? 'set' : 'unpause') as 'set' | 'unpause'));

  for (const mix of MIXES) {
    it(`${mix.join(', ')}: the fourth change of either kind is refused, then every stop command still runs (P)`, () => {
      const w = stopWorld();
      position(w.sql, 1);
      const t = w.clock.now();
      for (const kind of mix) {
        change(w, kind);
        w.clock.advance(MIN);
      }
      ran(w, send(w, '/pause'), 'pause', 'paused', WORDS.paused, false);
      for (const text of ['/resume pause', '/set risk.entriesPerDay 3', '/rollback', '/resume peak', '/resume streak']) {
        onlyReplied(w, () => {
          assert.equal(send(w, text).code, 'slow-down', text);
          assert.deepEqual([lastReply(w).text, lastReply(w).nonce], [WORDS.slowDown, null]);
        });
      }
      assert.equal(paused(w), true);
      assert.equal(send(w, `/sell ${positionOf(1)}`).code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'sell-on');
      assert.equal(send(w, '/panic').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'panic-on');
      assert.equal(send(w, '/kill').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'kill-set');
      // the first change leaves the window one millisecond after 10 minutes (R529); the stops above took no place in it
      w.clock.set(t + 10 * MIN);
      assert.equal(send(w, '/resume pause').code, 'slow-down');
      w.clock.set(t + 10 * MIN + 1);
      assert.equal(send(w, '/resume pause').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'unpaused');
      send(w, '/pause');
      assert.equal(send(w, '/resume pause').code, 'slow-down');
    });
  }

  it('an open unpause question and an open change question close each other, so no two are open at 2 of 3 (P202, P)', () => {
    for (const text of ['/set risk.entriesPerDay 3', '/rollback', '/resume peak', '/resume streak']) {
      const w = stopWorld();
      change(w, 'set');
      change(w, 'unpause');
      send(w, '/pause');
      send(w, '/resume pause');
      const unpauseNonce = lastNonce(w);
      assert.equal(send(w, text).code, 'confirm-open');
      const changeNonce = lastNonce(w);
      assert.equal(press(w, unpauseNonce).code, 'tap:expired', `${text} closed the unpause question`);
      send(w, '/resume pause');
      const again = lastNonce(w);
      assert.equal(press(w, changeNonce).code, 'tap:unknown', `the unpause question closed ${text}`);
      assert.equal(press(w, again).code, 'unpaused');
      send(w, '/pause');
      assert.equal(send(w, '/resume pause').code, 'slow-down', 'three in all');
    }
  });

  it('not paused is said before "slow down", at any count (R532); a cancelled unpause is no change', () => {
    const w = stopWorld();
    for (const _ of [1, 2, 3]) {
      change(w, 'unpause');
    }
    assert.equal(send(w, '/resume pause').code, 'refused:not-paused');
    const v = stopWorld();
    send(v, '/pause');
    for (const _ of [1, 2, 3, 4]) {
      assert.equal(send(v, '/resume pause').code, 'confirm-open');
      assert.equal(press(v, lastNonce(v), 'x').code, 'tap:cancelled');
    }
  });
});

describe('nothing that stops the bot stops a stop command (P)', () => {
  it('with KILL, every halt, a latched entry, Telegram down and a pause already there: each still asks, and each button works', () => {
    const w = stopWorld();
    position(w.sql, 1);
    position(w.sql, 2);
    w.db.transaction((tx) => setKill(tx, w.clock.now(), 'sentinel'));
    w.db.transaction((tx) => setHalt(tx, 'disk-db', w.clock.now()));
    w.db.transaction((tx) => setHalt(tx, 'peak-halt:paper', w.clock.now()));
    w.latch.set('bug');
    w.latch.set('storage');
    w.latch.markKill();
    w.down = true;
    for (const already of [false, true]) {
      assert.equal(send(w, '/pause').code, already ? 'already-paused' : 'paused');
      assert.equal(send(w, `/sell ${positionOf(1)}`).code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'sell-on');
      assert.equal(send(w, '/panic').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'panic-on');
      assert.equal(send(w, '/kill').code, 'confirm-open');
      assert.equal(press(w, lastNonce(w)).code, 'kill-already-set');
    }
  });

  it('an anchor that cannot be written changes nothing of a stop: it is stored and answered, with the anchor\'s own alert', () => {
    const w = stopWorld();
    w.anchors.failing = true;
    assert.equal(send(w, '/kill').code, 'confirm-open');
    assert.equal(press(w, lastNonce(w)).code, 'kill-set');
    assert.deepEqual([paused(w), killed(w), lastReply(w).text], [true, true, WORDS.killSet]);
    assert.ok(w.alerts.codes().includes('anchor-write-failed'));
    assert.deepEqual(w.latch.blocked(), []);
  });
});

describe('one update is one command, for one owner (C132, P)', () => {
  it('the same update again, a message or a press, is refused: nothing runs, no reply, the fatal alert', () => {
    const w = stopWorld();
    const u = textOf('/kill');
    assert.equal(handleOwnerUpdate(w.handler, OWNER, u).code, 'confirm-open');
    const tap = tapOf(lastNonce(w));
    assert.equal(handleOwnerUpdate(w.handler, OWNER, tap).code, 'kill-set');
    const before = dump(w.db);
    for (const again of [u, tap]) {
      w.alerts.seen.length = 0;
      assert.deepEqual(handleOwnerUpdate(w.handler, OWNER, again), { code: 'error:unexpected', answerQuery: null });
      assert.ok(w.alerts.seen.some((a) => a.code === 'owner-update-refused' && a.severity === 'fatal'));
      assert.equal(dump(w.db), before);
    }
  });

  it('checked for one owner and handed over for another: refused; the right id still runs it afterwards', () => {
    const w = stopWorld();
    const before = dump(w.db);
    const u = textOf('/pause');
    assert.equal(handleOwnerUpdate(w.handler, OTHER, u).code, 'error:unexpected');
    assert.equal(handleOwnerUpdate(w.handler, OWNER, textOf('/pause', OTHER)).code, 'error:unexpected');
    assert.equal(dump(w.db), before);
    assert.equal(handleOwnerUpdate(w.handler, OWNER, u).code, 'paused');
  });
});

describe('isStopUpdate: what the loop\'s limit must not hold (R531)', () => {
  const asked = (w: StopWorld, u: OwnerUpdate, owner = OWNER): boolean => w.db.transaction((tx) => isStopUpdate(tx, owner, u));

  it('exactly the four stop texts, well formed', () => {
    const w = stopWorld();
    for (const text of ['/pause', '/kill', '/panic', `/sell ${positionOf(7)}`]) {
      assert.equal(asked(w, textOf(text)), true, text);
    }
    for (const text of ['/resume pause', '/resume peak', '/status', '/help', '/cancel risk.entriesPerDay', '/sell', '/sell 1', '/pause now', 'pause', '', '/killall', '/kil', `/why ${positionOf(1)}`]) {
      assert.equal(asked(w, textOf(text)), false, text);
    }
  });

  it('a press whose nonce names a kept kill, panic or sell row, open, used or closed; no other press', () => {
    const w = stopWorld();
    position(w.sql, 1);
    send(w, '/pause');
    for (const [text, stop] of [['/kill', true], ['/panic', true], [`/sell ${positionOf(1)}`, true], ['/resume pause', false], ['/rollback', false]] as const) {
      for (const choice of ['x', 'c'] as const) {
        assert.equal(send(w, text).code, 'confirm-open');
        const nonce = lastNonce(w);
        assert.deepEqual([asked(w, tapOf(nonce)), asked(w, tapOf(nonce, 'x'))], [stop, stop], `${text}, open`);
        press(w, nonce, choice);
        assert.equal(asked(w, tapOf(nonce)), stop, `${text}, after ${choice}`);
      }
    }
    assert.equal(asked(w, tapOf(nonceOf(99))), false, 'an unknown nonce');
  });

  it('writes nothing and uses nothing up; false for another owner, a value checkOwner did not make, and an update that is taken', () => {
    const w = stopWorld();
    send(w, '/kill');
    const before = dump(w.db);
    const u = tapOf(lastNonce(w));
    for (const _ of [1, 2, 3]) {
      assert.equal(asked(w, u), true);
    }
    assert.equal(asked(w, u, OTHER), false);
    for (const v of [{ ...u }, { kind: 'text', text: '/kill' }, null, undefined, '/kill', 7, new Proxy({}, { get: () => assert.fail('read') })]) {
      assert.equal(asked(w, v as unknown as OwnerUpdate), false);
      assert.equal(asked(w, v as unknown as OwnerUpdate, null as unknown as bigint), false);
      assert.equal(isStopUpdate(w.db, undefined as unknown as bigint, v as unknown as OwnerUpdate), false);
    }
    assert.equal(dump(w.db), before);
    assert.equal(handleOwnerUpdate(w.handler, OWNER, u).code, 'kill-set');
    assert.equal(asked(w, u), false);
  });

  it('a read that throws: true for a press (a stop is never lost), whatever is thrown; never a throw', () => {
    for (const e of [new StorageError('io', 'injected'), new StorageError('bad-cell', 'injected'), new Error('x'), null]) {
      const thrower = (): never => {
        throw e;
      };
      const broken: Reader = { get: thrower, all: thrower };
      assert.equal(isStopUpdate(broken, OWNER, tapOf(nonceOf(1))), true);
      assert.equal(isStopUpdate(broken, OWNER, textOf('/kill')), true);
      assert.equal(isStopUpdate(broken, OWNER, textOf('/status')), false, 'a text needs no read');
      assert.equal(isStopUpdate(broken, OTHER, tapOf(nonceOf(1))), false, 'not that owner\'s');
    }
  });
});
