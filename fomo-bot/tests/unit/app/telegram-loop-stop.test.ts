// The Telegram loop and the owner's stop commands (docs/PHASE3_DESIGN.md s.24.19, step 3k-2; the rest of the loop is in
// telegram-loop.test.ts): the 20 commands a minute never hold a stop and a stop never uses them up; a stop runs through the
// whole loop with Telegram down, entries latched, KILL and a halt; `ready`; and the position slot of an alert. Real updates,
// a fake transport, a real database. Every id is made up here. Written before that code. Readings:
// - R536: `ready` once true stays true through later failures (a malformed batch, a timeout, TELEGRAM_DOWN): s.24.19 says
//   "from the first good poll of this process on", and only the end of run() ends it. A poll is good when its batch is well
//   formed, an empty one too.
// - R537: a press of a used or closed kill, panic or sell button is a stop too: not counted, and answered as a used one.
// - R538: an alert's `codes` that is no array, or that throws when it is read, leaves the alert without a position; the alert
//   itself goes out as today.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TELEGRAM_LOOP_RULES, createTelegramLoop, type TelegramLoop } from '../../../src/app/telegram-loop.ts';
import type { Alert } from '../../../src/app/faults.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { messageTextProblem } from '../../../src/core/redact.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { readFlags, setHalt, setKill } from '../../../src/storage/repo-flags.ts';
import { readOwnerId } from '../../../src/storage/repo-telegram.ts';
import { pairCodeHash } from '../../../src/telegram/auth.ts';
import type { BotOutcome, BotTransport } from '../../../src/telegram/transport.ts';
import { OWNER, nonceOf, overDb, position, positionOf } from '../storage/requests-world.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { T } from './world.ts';

const R = TELEGRAM_LOOP_RULES;
const CODE = 'abcdefgh2345';
const DUE = R.commandWindowMs;

interface LoopWorld extends DayWorld {
  readonly polls: BotOutcome[];
  readonly answered: string[];
  readonly mono: { now: number };
  readonly shutdown: AbortController;
  readonly loop: TelegramLoop;
}

const ok = (method: 'getUpdates' | 'sendMessage' | 'answerCallbackQuery', bodyText: string): BotOutcome => ({ kind: 'ok', method, bodyText, bytes: bodyText.length });
let nextUpdateId = 100;
const message = (text: string): Record<string, unknown> => ({
  update_id: (nextUpdateId += 1),
  message: { message_id: 1, date: 1, chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER), is_bot: false }, text },
});
const press = (nonce: string, choice: 'c' | 'x' = 'c', queryId = 'query-1'): Record<string, unknown> => ({
  update_id: (nextUpdateId += 1),
  callback_query: { id: queryId, from: { id: Number(OWNER), is_bot: false }, chat_instance: 'ci', data: `${choice}:${nonce}`, message: { message_id: 2, date: 1, chat: { id: Number(OWNER), type: 'private' } } },
});
const batch = (...updates: Record<string, unknown>[]): BotOutcome => ok('getUpdates', JSON.stringify({ ok: true, result: updates }));
const MALFORMED = ok('getUpdates', '{"ok":true,"result":');

function loopWorld(): LoopWorld {
  const w = dayWorld();
  w.db.transaction((tx) => newPairingCode(tx, T - 5_000, pairCodeHash(CODE)));
  const polls: BotOutcome[] = [];
  const answered: string[] = [];
  const transport: BotTransport = {
    getUpdates: async () => polls.shift() ?? batch(),
    sendMessage: async () => ok('sendMessage', '{"ok":true,"result":{}}'),
    answerCallbackQuery: async (r) => (answered.push(r.queryId), ok('answerCallbackQuery', '{"ok":true,"result":true}')),
  };
  const lines: DecisionInput[] = [];
  const mono = { now: 1_000_000 };
  const shutdown = new AbortController();
  let nonces = 0;
  const loop = createTelegramLoop({
    transport,
    owner: {
      db: w.db,
      clock: w.clock,
      latch: w.latch,
      faults: w.deps.faults,
      alerts: w.alerts,
      anchors: w.anchors,
      ids: { nonceId: () => nonceOf((nonces += 1)) },
      decisions: { write: (ls) => void lines.push(...ls), stubs: () => ({}) },
    },
    mono: { nowMs: () => mono.now },
    timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined },
    jitter: () => 0.5,
    shutdown: shutdown.signal,
    facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 }),
  });
  return { ...w, polls, answered, mono, shutdown, loop };
}

/** One poll with these updates. */
async function poll(w: LoopWorld, ...updates: Record<string, unknown>[]): Promise<void> {
  w.polls.push(batch(...updates));
  await w.loop.pollOnce();
}

async function pairedWorld(): Promise<LoopWorld> {
  const w = loopWorld();
  await poll(w, message(`/pair ${CODE}`));
  assert.equal(readOwnerId(w.db), OWNER);
  return w;
}

interface Row {
  readonly kind: string;
  readonly code: string;
  readonly text: string;
  readonly count: number;
  readonly nonce: string | null;
}
const outbox = (w: LoopWorld): Row[] =>
  w.db.all('SELECT kind, code, text, count, confirm_nonce FROM outbox ORDER BY id').map((r) => ({ kind: String(r['kind']), code: String(r['code']), text: String(r['text']), count: Number(r['count']), nonce: r['confirm_nonce'] === null ? null : String(r['confirm_nonce']) }));
const lastNonce = (w: LoopWorld): string => {
  const n = outbox(w).at(-1)?.nonce;
  assert.ok(typeof n === 'string', 'the newest reply has buttons');
  return n;
};
/** The codes of the replies queued by fn. */
async function repliesTo(w: LoopWorld, fn: () => Promise<void>): Promise<string[]> {
  const before = outbox(w).length;
  await fn();
  return outbox(w).slice(before).filter((r) => r.kind === 'reply').map((r) => r.code);
}
const times = (n: number, text: string): Record<string, unknown>[] => Array.from({ length: n }, () => message(text));

describe('the 20 commands a minute and the stops (P)', () => {
  it('after 20: /pause, /kill, /panic, /sell and their buttons run; /status, /resume pause, a malformed /sell and other presses do not', async () => {
    const w = await pairedWorld();
    position(overDb(w.db), 1);
    await poll(w, ...times(R.commandsPerMinute, '/help'));
    assert.deepEqual(await repliesTo(w, () => poll(w, message('/status'), message('/pause'))), ['slow-down', 'pause']);
    assert.ok(readFlags(w.db).pausedAt !== null);
    for (const [text, command] of [['/kill', 'kill'], ['/panic', 'panic'], [`/sell ${positionOf(1)}`, 'sell']] as const) {
      assert.deepEqual(await repliesTo(w, () => poll(w, message(text))), [command], text);
      assert.deepEqual(await repliesTo(w, () => poll(w, press(lastNonce(w), 'c', `q-${command}`))), [command], `${text}, its button`);
      assert.ok(w.answered.includes(`q-${command}`));
    }
    assert.ok(readFlags(w.db).kill !== null);
    assert.equal(w.db.get('SELECT count(*) AS n FROM owner_requests WHERE confirmed_at IS NOT NULL AND finished_at IS NULL')?.['n'], 2n);
    const calm = await repliesTo(w, () => poll(w, message('/status'), message('/resume pause'), message('/sell 1'), press(nonceOf(99), 'c', 'q-99')));
    assert.deepEqual(calm, [], 'nothing done, and one "slow down" a minute');
    assert.ok(w.answered.includes('q-99'), 'a press is answered all the same');
    w.mono.now += DUE;
    assert.deepEqual(await repliesTo(w, () => poll(w, message('/status'))), ['status']);
  });

  it('stops, their buttons and presses of used buttons are not counted: 20 other commands still run after them, the 21st does not (R537)', async () => {
    const w = await pairedWorld();
    w.mono.now += DUE; // the pairing itself is long ago
    position(overDb(w.db), 1);
    for (let i = 0; i < 9; i += 1) {
      await poll(w, message('/pause'), message('/panic'), message('/kill'));
      const nonce = lastNonce(w);
      await poll(w, press(nonce), press(nonce), press(nonce, 'x'));
    }
    assert.deepEqual(await repliesTo(w, () => poll(w, ...times(R.commandsPerMinute, '/help'))), Array.from({ length: R.commandsPerMinute }, () => 'help'));
    assert.deepEqual(await repliesTo(w, () => poll(w, message('/help'))), ['slow-down']);
    assert.deepEqual(await repliesTo(w, () => poll(w, message('/pause'))), ['pause']);
  });

  it('with Telegram down, the entries latched, KILL and a halt: each stop and its button still runs through the loop (P)', async () => {
    const w = await pairedWorld();
    position(overDb(w.db), 1);
    w.polls.push(MALFORMED, MALFORMED);
    await w.loop.pollOnce();
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), true);
    w.latch.set('bug');
    w.db.transaction((tx) => setKill(tx, T, 'sentinel'));
    w.db.transaction((tx) => setHalt(tx, 'disk-db', T));
    assert.deepEqual(await repliesTo(w, () => poll(w, message('/pause'))), ['pause']);
    for (const [text, command] of [['/kill', 'kill'], ['/panic', 'panic'], [`/sell ${positionOf(1)}`, 'sell']] as const) {
      assert.deepEqual(await repliesTo(w, () => poll(w, message(text))), [command]);
      assert.deepEqual(await repliesTo(w, () => poll(w, press(lastNonce(w)))), [command]);
    }
    assert.equal(w.loop.down(), true, 'still down: only time closes it');
    assert.equal(w.db.get("SELECT count(*) AS n FROM audit_log WHERE action IN ('owner:kill', 'owner:panic', 'owner:sell')")?.['n'], 3n);
  });
});

describe('ready: from the first good poll of this process on (P)', () => {
  it('false at first and after polls that failed or were malformed; true from the first well-formed batch, an empty one too', async () => {
    const w = loopWorld();
    assert.equal(w.loop.ready(), false);
    const bad: BotOutcome[] = [
      MALFORMED,
      ok('getUpdates', '{"ok":true,"result":[{"update_id":900,"message":7}, {"update_id":"x"}]}'),
      { kind: 'timeout', method: 'getUpdates', bytes: 0 },
      { kind: 'status', method: 'getUpdates', status: 500, retryAfterSec: null, bytes: 0 },
      { kind: 'too-large', method: 'getUpdates', bytes: 0 },
      { kind: 'status', method: 'getUpdates', status: 429, retryAfterSec: 1, bytes: 0 },
    ];
    for (const out of bad) {
      w.polls.push(out);
      await w.loop.pollOnce();
      assert.equal(w.loop.ready(), false, out.kind);
    }
    w.loop.housekeep();
    await w.loop.sendOnce();
    assert.equal(w.loop.ready(), false, 'a send is no poll');
    await poll(w);
    assert.equal(w.loop.ready(), true);
  });

  it('it stays true through later failures (R536), and ends with run(), whether that ends or rejects', async () => {
    const w = await pairedWorld();
    assert.equal(w.loop.ready(), true);
    w.polls.push(MALFORMED, MALFORMED, { kind: 'timeout', method: 'getUpdates', bytes: 0 });
    for (let i = 0; i < 3; i += 1) {
      await w.loop.pollOnce();
      assert.equal(w.loop.ready(), true);
    }
    w.shutdown.abort();
    await w.loop.run();
    assert.equal(w.loop.ready(), false);
  });
});

describe('the position slot of an alert (P)', () => {
  /** The alerts moved into the outbox by now. */
  const moved = (w: LoopWorld): Row[] => {
    w.loop.housekeep();
    return outbox(w).filter((r) => r.kind === 'alert');
  };
  const line = (n: number): string => `\nPosition: ${positionOf(n)} (/why shows it)`;
  const raise = (w: LoopWorld, codes: unknown, code = 'exit-blocked'): void => w.loop.sink.alert({ code, severity: 'warn', codes } as Alert);

  it('the first position id of `codes` is the last line; other codes are dropped as today; none: the text of before', async () => {
    const w = await pairedWorld();
    raise(w, undefined, 'a-none');
    raise(w, [], 'a-empty');
    raise(w, ['t1-exit', 'rolled-fail'], 'a-words');
    raise(w, ['t1-exit', positionOf(2), positionOf(1)], 'a-first');
    const texts = new Map(moved(w).map((r) => [r.code, r.text]));
    for (const code of ['a-none', 'a-empty', 'a-words']) {
      assert.ok(!texts.get(code)?.includes('Position'), code);
      assert.equal(texts.get(code), texts.get('a-none')?.replace('a-none', code));
    }
    assert.equal(texts.get('a-first'), `${texts.get('a-none')?.replace('a-none', 'a-first')}${line(2)}`);
  });

  it('two positions with one code are two messages, each counted for itself; an alert without one is a third', async () => {
    const w = await pairedWorld();
    for (const codes of [[positionOf(1)], [positionOf(2)], [positionOf(1)], [], [positionOf(1)], [positionOf(2)]]) {
      raise(w, codes);
    }
    assert.deepEqual(moved(w).map((r) => [r.text.includes(line(1)), r.text.includes(line(2)), r.count]), [[true, false, 3], [false, true, 2], [false, false, 1]]);
  });

  it('whatever `codes` holds: the alert goes out, never a throw, and nothing but a sendable position id reaches the text (R538)', async () => {
    const w = await pairedWorld();
    const one = positionOf(1);
    const addressLike = `ps_${'1'.repeat(32)}`;
    const thrower = new Proxy([one], {
      get: () => {
        throw new Error('hostile');
      },
    });
    const hostile: unknown[] = [
      null,
      7,
      one,
      { 0: one, length: 1 },
      thrower,
      [null, undefined, 7, {}, [one], Symbol('x')],
      [one.toUpperCase(), `${one} `, `${one}\n`, ` ${one}`, one.slice(0, -1), `${one}0`, one.replace('ps_', 'or_'), one.replace('ps_', 'cf_'), one.replace('ps_', 'sd_')],
      [addressLike],
      ['CANARY text of a stranger', 'https://t.me/x'],
      [{ toString: () => one }],
    ];
    for (const [i, codes] of hostile.entries()) {
      assert.doesNotThrow(() => raise(w, codes, `h-${i}`));
    }
    raise(w, [addressLike, 'CANARY', 7, one], 'h-last');
    const rows = moved(w);
    assert.deepEqual(rows.map((r) => r.code), [...hostile.map((_h, i) => `h-${i}`), 'h-last']);
    for (const r of rows) {
      assert.equal(messageTextProblem(r.text), null);
      assert.ok(!/CANARY|t\.me|1{32}/.test(r.text), r.text);
      assert.equal(r.text.includes('Position'), r.code === 'h-last', r.code);
    }
    assert.ok(rows.at(-1)?.text.endsWith(line(1)), 'the first one that may be sent');
  });

  it('the caller\'s array changed after the alert changes nothing of it', async () => {
    const w = await pairedWorld();
    const codes = [positionOf(1)];
    raise(w, codes);
    codes[0] = positionOf(2);
    assert.ok(moved(w)[0]?.text.endsWith(line(1)));
  });
});
