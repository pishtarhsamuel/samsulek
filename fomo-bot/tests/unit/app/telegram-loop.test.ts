// The Telegram loop (ENGINE_DESIGN s.7, s.29, s.30, s.31, s.33; step 8h part 3), driven step by step with a fake
// transport, a real database, a test clock and a test monotonic clock:
// - the poller: one getUpdates at a time; the next offset stored before a batch is handled (at most once); a malformed
//   batch or a body too large polls next with limit 1, two malformed in a row open TELEGRAM_DOWN; 409 stops polling
//   (a second reader: fatal alert, down); 401 and 403 stop polling and sending; 429 waits the full wait (none: 60 s;
//   over 600 s: alert and down); other failures back off 1 to 60 s with jitter; busy is a bug alert;
// - pairing: before an owner only /pair CODE is tried; while a code is pending, a not-owner update may be tried as a
//   claim; the old owner is told when a code is issued and when the owner changed; nothing is said to strangers;
// - the dispatcher: the owner's updates go to the handler, each press is answered; 20 commands a minute, beyond them
//   one "slow down" a minute and nothing done; drops counted per code only, reported hourly;
// - the outbox: alerts from the sink (bounded, never throws) are formatted and moved into the outbox, a refused text
//   withheld; one message per 1.2 s to the paired owner, a confirmation with its two buttons, a coalesced alert with its
//   count; 400 drops the message; the prune at most hourly;
// - TELEGRAM_DOWN: 30 minutes without a successful send or poll; closed after 5 minutes reachable.
// No stranger's text, name or id reaches a message, a line or an alert (canaries). Written before src/app/telegram-loop.ts.
// Step 3j (PHASE3_DESIGN s.23.3): the loop hands on the very objects the check made. Reading:
// - R485: the loop's `not-pair` drop for a claim that isPairClaim does not know cannot be reached from outside (pairClaimOf
//   makes every claim it gets), so here only the passing side runs; that the question is asked, of the very object the
//   store gets, is held by a rule in tests/architecture/import-graph.test.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TELEGRAM_LOOP_RULES, createTelegramLoop, type TelegramLoop, type TelegramLoopOptions } from '../../../src/app/telegram-loop.ts';
import type { OwnerHandlerDeps } from '../../../src/app/owner.ts';
import { createFaultSink, type Alert } from '../../../src/app/faults.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { pairCodeHash } from '../../../src/telegram/auth.ts';
import type { BotOutcome, BotTransport, SendRequest } from '../../../src/telegram/transport.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { markSent, nextToSend, queueAlert, readOffset, readOwnerId } from '../../../src/storage/repo-telegram.ts';
import { messageTextProblem } from '../../../src/core/redact.ts';
import { StorageError, type Db } from '../../../src/storage/sqlite.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { T } from './world.ts';

const OWNER = 4_242n;
const STRANGER = 777n;
const CODE = 'abcdefgh2345';
const CODE2 = 'zyxwvuts7654';
const CANARY = 'Canary Stranger Name 0xFEEDFACE';
const R = TELEGRAM_LOOP_RULES;
const nonceOf = (n: number): string => `cf_${n.toString(16).padStart(32, '0')}`;

type Call = { readonly method: 'getUpdates'; readonly offset: number | null; readonly limit: number } | { readonly method: 'sendMessage'; readonly req: SendRequest } | { readonly method: 'answerCallbackQuery'; readonly queryId: string };

interface FakeTransport extends BotTransport {
  readonly calls: Call[];
  readonly polls: BotOutcome[];
  readonly sends: BotOutcome[];
}

const ok = (method: 'getUpdates' | 'sendMessage' | 'answerCallbackQuery', bodyText: string): BotOutcome => ({ kind: 'ok', method, bodyText, bytes: bodyText.length });
const status = (method: 'getUpdates' | 'sendMessage', s: number, retryAfterSec: number | null = null): BotOutcome => ({ kind: 'status', method, status: s, retryAfterSec, bytes: 0 });
const failure = (method: 'getUpdates' | 'sendMessage', kind: 'too-large' | 'timeout' | 'shutdown' | 'transport' | 'content-type' | 'utf8' | 'busy'): BotOutcome => ({ kind, method, bytes: 0 });

function fakeTransport(): FakeTransport {
  const calls: Call[] = [];
  const polls: BotOutcome[] = [];
  const sends: BotOutcome[] = [];
  return {
    calls,
    polls,
    sends,
    getUpdates: async (r) => (calls.push({ method: 'getUpdates', offset: r.offset, limit: r.limit }), polls.shift() ?? ok('getUpdates', '{"ok":true,"result":[]}')),
    sendMessage: async (req) => (calls.push({ method: 'sendMessage', req }), sends.shift() ?? ok('sendMessage', '{"ok":true,"result":{}}')),
    answerCallbackQuery: async (r) => (calls.push({ method: 'answerCallbackQuery', queryId: r.queryId }), ok('answerCallbackQuery', '{"ok":true,"result":true}')),
  };
}

// ---------------------------------------------------------------- updates as Telegram sends them

let nextUpdateId = 100;
const message = (from: bigint, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  update_id: (nextUpdateId += 1),
  message: { message_id: 1, date: 1, chat: { id: Number(from), type: 'private', first_name: CANARY }, from: { id: Number(from), is_bot: false, first_name: CANARY }, text, ...extra },
});
const press = (from: bigint, data: string, queryId = 'query-1'): Record<string, unknown> => ({
  update_id: (nextUpdateId += 1),
  callback_query: { id: queryId, from: { id: Number(from), is_bot: false, first_name: CANARY }, chat_instance: 'ci', data, message: { message_id: 2, date: 1, chat: { id: Number(from), type: 'private' } } },
});
const batch = (...updates: Record<string, unknown>[]): BotOutcome => ok('getUpdates', JSON.stringify({ ok: true, result: updates }));

// ---------------------------------------------------------------- the world

interface LoopWorld extends DayWorld {
  readonly transport: FakeTransport;
  readonly lines: DecisionInput[];
  readonly mono: { now: number };
  readonly shutdown: AbortController;
  readonly loop: TelegramLoop;
  readonly options: TelegramLoopOptions;
}

function loopWorld(paired = true, over: Partial<TelegramLoopOptions> = {}): LoopWorld {
  const w = dayWorld();
  if (paired) {
    w.db.transaction((tx) => newPairingCode(tx, T - 5_000, pairCodeHash(CODE)));
  }
  const transport = fakeTransport();
  const lines: DecisionInput[] = [];
  const mono = { now: 1_000_000 };
  const shutdown = new AbortController();
  let nonces = 0;
  const owner: Omit<OwnerHandlerDeps, 'memory'> = {
    db: w.db,
    clock: w.clock,
    latch: w.latch,
    faults: w.deps.faults,
    alerts: w.alerts,
    anchors: w.anchors,
    ids: { nonceId: () => nonceOf((nonces += 1)) },
    decisions: { write: (ls) => void lines.push(...ls), stubs: () => ({}) },
  };
  const options: TelegramLoopOptions = {
    transport,
    owner,
    mono: { nowMs: () => mono.now },
    timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined },
    jitter: () => 0.5,
    shutdown: shutdown.signal,
    facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 }),
    ...over,
  };
  const loop = createTelegramLoop(options);
  const world = { ...w, transport, lines, mono, shutdown, loop, options };
  if (paired) {
    transport.polls.push(batch(message(OWNER, `/pair ${CODE}`)));
  }
  return world;
}

/** A world whose owner has paired through the loop itself (the first poll), with its replies sent and cleared. */
async function pairedWorld(over: Partial<TelegramLoopOptions> = {}): Promise<LoopWorld> {
  const w = loopWorld(true, over);
  await w.loop.pollOnce();
  assert.equal(readOwnerId(w.db), OWNER);
  while ((await w.loop.sendOnce()) !== R.idleMs) {
    // the "Paired" reply goes out
  }
  w.db.transaction((tx) => tx.run('DELETE FROM outbox WHERE sent_at IS NOT NULL')); // as the prune does, a week later
  w.transport.calls.length = 0;
  return w;
}

interface Row {
  readonly kind: string;
  readonly code: string;
  readonly severity: string | null;
  readonly text: string;
  readonly count: number;
  readonly nonce: string | null;
  readonly sent: boolean;
  readonly dropped: string | null;
}
const outbox = (db: Db): Row[] =>
  db.all('SELECT kind, code, severity, text, count, confirm_nonce, sent_at, drop_reason FROM outbox ORDER BY id').map((r) => ({
    kind: String(r['kind']),
    code: String(r['code']),
    severity: r['severity'] === null ? null : String(r['severity']),
    text: String(r['text']),
    count: Number(r['count']),
    nonce: r['confirm_nonce'] === null ? null : String(r['confirm_nonce']),
    sent: r['sent_at'] !== null,
    dropped: r['drop_reason'] === null ? null : String(r['drop_reason']),
  }));
/** The loop wrote a `telegram` line naming this code. */
const lineHas = (w: LoopWorld, code: string): boolean => w.lines.some((l) => l.kind === 'telegram' && l.codes.includes(code));
/** The loop raised this alert: moved into the outbox with this severity. */
const raisedAs = (w: LoopWorld, code: string, severity: string): boolean => {
  w.loop.housekeep();
  return outbox(w.db).some((r) => r.kind === 'alert' && r.code === code && r.severity === severity);
};
const sentTexts = (w: LoopWorld): string[] => w.transport.calls.flatMap((c) => (c.method === 'sendMessage' ? [c.req.text] : []));
const polls = (w: LoopWorld): Extract<Call, { method: 'getUpdates' }>[] => w.transport.calls.flatMap((c) => (c.method === 'getUpdates' ? [c] : []));

/** No stranger's text, name or id anywhere the bot writes. */
function noStrangerAnywhere(w: LoopWorld): void {
  const everything = [
    ...outbox(w.db).map((r) => r.text),
    ...sentTexts(w),
    ...w.lines.map((l) => JSON.stringify(l, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))),
    ...w.alerts.seen.map((a) => JSON.stringify(a)),
    ...w.db.all('SELECT detail_json FROM audit_log').map((r) => String(r['detail_json'])),
  ].join('\n');
  for (const needle of ['Canary', 'FEEDFACE', String(STRANGER), 'WRONGCODE', 'hello stranger']) {
    assert.ok(!everything.includes(needle), needle);
  }
}

// ---------------------------------------------------------------- the poller

describe('the poller: the offset first, then the batch (s.7, s.29 items 2 to 4)', () => {
  it('stores the next offset before handling the batch, and asks from it next time; limit 20, one in flight', async () => {
    const w = await pairedWorld();
    const before = readOffset(w.db);
    assert.ok(before !== null);
    w.transport.polls.push(batch(message(OWNER, '/help'), message(OWNER, '/status')));
    assert.equal(await w.loop.pollOnce(), 0);
    const offset = readOffset(w.db);
    assert.equal(offset, nextUpdateId + 1);
    assert.equal(outbox(w.db).filter((r) => r.kind === 'reply').length, 2);
    await w.loop.pollOnce();
    assert.deepEqual(polls(w).map((p) => [p.offset, p.limit]), [
      [before, R.pollLimit],
      [offset, R.pollLimit],
    ]);
  });

  it('the offset is stored even when handling fails, so a command is never run twice; a batch whose offset cannot be stored is not handled', async () => {
    const w = await pairedWorld();
    let n = 0;
    const real = w.db;
    const failing = (which: number): Db =>
      ({
        file: real.file,
        readOnly: false,
        get: (sql: string, ...p: never[]) => real.get(sql, ...p),
        all: (sql: string, ...p: never[]) => real.all(sql, ...p),
        close: () => real.close(),
        settings: () => real.settings(),
        quickCheck: () => real.quickCheck(),
        foreignKeyCheck: () => real.foreignKeyCheck(),
        vacuumInto: (f: string) => real.vacuumInto(f),
        transaction: (fn: never) => {
          n += 1;
          if (n === which) {
            throw new StorageError('io', 'injected by the test');
          }
          return real.transaction(fn);
        },
      }) as unknown as Db;
    const first = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db: failing(1) } });
    w.transport.polls.push(batch(message(OWNER, '/help')));
    const before = readOffset(real);
    const wait = await first.pollOnce();
    assert.ok(wait >= R.backoffMinMs, 'backs off');
    assert.equal(readOffset(real), before, 'not stored');
    assert.equal(outbox(real).length, 0, 'not handled');
    n = 0;
    const second = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db: failing(2) } });
    w.transport.polls.push(batch(message(OWNER, '/help')));
    await second.pollOnce();
    assert.equal(readOffset(real), nextUpdateId + 1, 'stored first; the handler\'s reply failed after it');
  });

  it('a malformed batch moves the offset past its highest readable id and polls next with limit 1; two in a row open TELEGRAM_DOWN with an alert', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(ok('getUpdates', '{"ok":true,"result":[{"update_id":900,"message":7}, {"update_id":"x"}]}'));
    await w.loop.pollOnce();
    assert.equal(readOffset(w.db), 901);
    assert.equal(w.loop.down(), false);
    w.transport.polls.push(ok('getUpdates', '{"ok":true,"result":'));
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), true);
    assert.ok(lineHas(w, 'telegram-malformed'));
    await w.loop.pollOnce();
    assert.deepEqual(polls(w).map((p) => p.limit), [R.pollLimit, 1, 1]);
    await w.loop.pollOnce();
    assert.equal(polls(w).at(-1)?.limit, R.pollLimit, 'a good batch: back to 20');
  });

  it('a body too large polls next with limit 1 (one update always fits)', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(failure('getUpdates', 'too-large'));
    await w.loop.pollOnce();
    await w.loop.pollOnce();
    assert.deepEqual(polls(w).map((p) => p.limit), [R.pollLimit, 1]);
  });

  it('409: a second reader or a webhook (a leaked token): polling stops, TELEGRAM_DOWN, a fatal alert and a line; sending goes on', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(status('getUpdates', 409));
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), true);
    assert.ok(raisedAs(w, 'telegram-conflict', 'fatal'));
    assert.ok(w.lines.some((l) => l.kind === 'telegram' && l.codes.includes('telegram-conflict')));
    const calls = w.transport.calls.length;
    await w.loop.pollOnce();
    assert.equal(w.transport.calls.length, calls, 'no further poll');
    w.loop.housekeep();
    await w.loop.sendOnce();
    assert.ok(sentTexts(w).some((t) => t.includes('telegram-conflict')), 'the owner is still told');
    // sends that go through for long after never close it: a second reader is for good, until a restart
    for (let i = 0; i < 12; i += 1) {
      w.loop.sink.alert({ code: `later-${i}`, severity: 'warn' });
      w.loop.housekeep();
      await w.loop.sendOnce();
      w.mono.now += 60_000;
    }
    w.loop.housekeep();
    assert.equal(w.loop.down(), true);
  });

  it('401 or 403: the token is wrong or revoked, or the owner blocked the bot: polling and sending stop, TELEGRAM_DOWN, a line', async () => {
    for (const code of [401, 403]) {
      const w = await pairedWorld();
      w.transport.polls.push(status('getUpdates', code));
      await w.loop.pollOnce();
      assert.equal(w.loop.down(), true);
      assert.ok(w.lines.some((l) => l.kind === 'telegram' && l.codes.includes('telegram-unauthorized')));
      w.loop.housekeep();
      const calls = w.transport.calls.length;
      await w.loop.pollOnce();
      await w.loop.sendOnce();
      assert.equal(w.transport.calls.length, calls, `${code}: nothing more is sent or polled`);
    }
    const w = await pairedWorld();
    w.loop.sink.alert({ code: 'x-test', severity: 'warn' });
    w.loop.housekeep();
    w.transport.sends.push(status('sendMessage', 403));
    await w.loop.sendOnce();
    assert.equal(w.loop.down(), true);
    const calls = w.transport.calls.length;
    await w.loop.pollOnce();
    assert.equal(w.transport.calls.length, calls, 'a 403 on a send stops polling too');
  });

  it('429 waits the full wait: retry_after in seconds, 60 s when none, and over 600 s an alert and TELEGRAM_DOWN', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(status('getUpdates', 429, 7));
    assert.equal(await w.loop.pollOnce(), 7_000);
    w.transport.polls.push(status('getUpdates', 429, null));
    assert.equal(await w.loop.pollOnce(), 60_000);
    assert.equal(w.loop.down(), false);
    w.transport.polls.push(status('getUpdates', 429, 600));
    assert.equal(await w.loop.pollOnce(), 600_000);
    assert.equal(w.loop.down(), false, '600 s is waited without an alert');
    w.transport.polls.push(status('getUpdates', 429, 601));
    assert.equal(await w.loop.pollOnce(), 601_000);
    assert.equal(w.loop.down(), true);
    assert.ok(lineHas(w, 'telegram-rate-limited'));
    w.transport.polls.push(status('getUpdates', 429, 2_147_483));
    assert.equal(await w.loop.pollOnce(), R.maxWaitMs, 'one sleep is at most an hour, then it asks again (review AJ, security 3)');
  });

  it('other failures back off from 1 s up to 60 s, with jitter; a success resets it; busy is a bug alert', async () => {
    const w = await pairedWorld({ jitter: () => 0.999 });
    const waits: number[] = [];
    for (const kind of ['transport', 'timeout', 'content-type', 'utf8', 'transport', 'transport', 'transport', 'transport'] as const) {
      w.transport.polls.push(failure('getUpdates', kind));
      waits.push(await w.loop.pollOnce());
    }
    w.transport.polls.push(status('getUpdates', 502));
    waits.push(await w.loop.pollOnce());
    assert.ok(waits.every((x) => x >= R.backoffMinMs && x <= R.backoffMaxMs && Number.isInteger(x)), String(waits));
    // the top doubles from 1 s with each failure in a row: 1, 2, 4, 8 ... 60 s; the jitter takes nearly all of it
    assert.deepEqual(waits, [1_000, 1_999, 3_997, 7_993, 15_985, 31_969, 59_941, 59_941, 59_941]);
    assert.equal(await w.loop.pollOnce(), 0, 'a success: no wait');
    w.transport.polls.push(failure('getUpdates', 'transport'));
    assert.equal(await w.loop.pollOnce(), 1_000, 'and the backoff starts again');
    for (const bad of [Number.NaN, 1, -0.5, 7]) {
      const odd = await pairedWorld({ jitter: () => bad });
      odd.transport.polls.push(failure('getUpdates', 'transport'), failure('getUpdates', 'transport'));
      await odd.loop.pollOnce();
      assert.equal(await odd.loop.pollOnce(), 2_000, `a jitter of ${bad} waits the longest`);
    }
    w.transport.polls.push(failure('getUpdates', 'busy'));
    await w.loop.pollOnce();
    assert.ok(raisedAs(w, 'telegram-poll-busy', 'bug'));
    const low = await pairedWorld({ jitter: () => 0 });
    low.transport.polls.push(failure('getUpdates', 'transport'));
    assert.equal(await low.loop.pollOnce(), R.backoffMinMs);
  });
});

// ---------------------------------------------------------------- pairing

describe('pairing through the loop (s.7, s.31)', () => {
  it('before an owner, only /pair CODE from a private chat is tried; a match pairs and the new owner is told; nothing is said to anyone else', async () => {
    const w = loopWorld(true);
    w.transport.polls.length = 0;
    w.transport.polls.push(batch(message(STRANGER, '/status'), message(STRANGER, '/pair WRONGCODEAB'), message(STRANGER, 'hello stranger')));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), null);
    assert.equal(outbox(w.db).length, 0, 'nothing for strangers');
    w.loop.housekeep();
    assert.ok(!outbox(w.db).some((r) => r.code === 'pair-code-issued'), 'a pending code before any owner is no one\'s news');
    w.transport.polls.push(batch(message(OWNER, `/pair ${CODE}`)));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), OWNER);
    const reply = outbox(w.db).at(-1);
    assert.ok(reply !== undefined && reply.kind === 'reply' && /Paired/.test(reply.text));
    assert.ok(w.lines.some((l) => l.kind === 'telegram' && l.codes.includes('pair:paired')));
    noStrangerAnywhere(w);
  });

  it('a new code while paired: the owner is told once; a claim from another chat moves the bot, and the old owner is told directly', async () => {
    const w = await pairedWorld();
    w.db.transaction((tx) => newPairingCode(tx, T, pairCodeHash(CODE2)));
    w.loop.housekeep();
    w.loop.housekeep();
    const notices = outbox(w.db).filter((r) => r.code === 'pair-code-issued');
    assert.deepEqual(notices.map((r) => r.count), [1], 'once, not coalesced twice');
    assert.match(notices[0]!.text, /pairing code/);
    w.transport.polls.push(batch(message(STRANGER, `/pair ${CODE2}`)));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), STRANGER);
    const direct = w.transport.calls.flatMap((c) => (c.method === 'sendMessage' && c.req.chatId === OWNER ? [c.req.text] : []));
    assert.equal(direct.length, 1);
    assert.match(direct[0]!, /paired to another/);
    assert.ok(w.lines.some((l) => l.kind === 'telegram' && l.codes.includes('pair:repaired')));
  });

  it('while paired with no code pending, a stranger\'s /pair is a drop, never a try', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(batch(message(STRANGER, `/pair ${CODE}`)));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), OWNER);
    assert.equal(outbox(w.db).length, 0);
    w.mono.now += R.dropReportEveryMs;
    w.loop.housekeep();
    assert.match(outbox(w.db).find((r) => r.code === 'telegram-dropped')!.text, /: not-owner 1$/, 'counted as a stranger, not as a pairing try');
  });
});

describe('the very object the check made (PHASE3_DESIGN s.23.3)', () => {
  it('a text and a press through the loop reach the commands: no fault, no alert, entries not latched', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(batch(message(OWNER, '/set risk.entriesPerDay 4'), message(OWNER, '/help')));
    await w.loop.pollOnce();
    w.transport.polls.push(batch(press(OWNER, `c:${nonceOf(1)}`, 'q-1')));
    await w.loop.pollOnce();
    assert.deepEqual(outbox(w.db).map((r) => r.code), ['set', 'help', 'set']);
    assert.match(outbox(w.db).at(-1)!.text, /8 -> 4/);
    assert.ok(w.transport.calls.some((c) => c.method === 'answerCallbackQuery' && c.queryId === 'q-1'));
    // the handler refuses any other object as a bug (owner.test.ts), so a copy made on the way would show here
    assert.deepEqual([w.alerts.seen, w.latch.blocked()], [[], []]);
  });

  it('a claim through the loop pairs, before an owner and while paired, and none is dropped on the way', async () => {
    const w = await pairedWorld();
    w.db.transaction((tx) => newPairingCode(tx, T, pairCodeHash(CODE2)));
    w.transport.polls.push(batch(message(STRANGER, `/pair ${CODE2}`)));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), STRANGER);
    w.mono.now += R.dropReportEveryMs;
    w.loop.housekeep();
    assert.ok(!outbox(w.db).some((r) => r.code === 'telegram-dropped'), 'nothing was dropped');
    assert.deepEqual([w.alerts.seen, w.latch.blocked()], [[], []]);
  });
});

// ---------------------------------------------------------------- the dispatcher

describe('the dispatcher (s.7)', () => {
  it('the owner\'s commands reach the handler; a press is answered with its query id; a stranger\'s are dropped and counted only', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(batch(message(OWNER, '/set risk.entriesPerDay 4'), message(STRANGER, '/status'), message(OWNER, '/status', { forward_origin: { type: 'hidden_user', sender_user_name: CANARY } })));
    await w.loop.pollOnce();
    const replies = outbox(w.db).filter((r) => r.kind === 'reply');
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.nonce, nonceOf(1));
    w.transport.polls.push(batch(press(OWNER, `c:${nonceOf(1)}`, 'q-77')));
    await w.loop.pollOnce();
    assert.ok(w.transport.calls.some((c) => c.method === 'answerCallbackQuery' && c.queryId === 'q-77'));
    assert.match(outbox(w.db).at(-1)!.text, /8 -> 4/);
    w.mono.now += R.dropReportEveryMs - 1;
    w.loop.housekeep();
    assert.ok(!outbox(w.db).some((r) => r.code === 'telegram-dropped'), 'not before the hour');
    w.mono.now += 1;
    w.loop.housekeep();
    const reports = (): Row[] => outbox(w.db).filter((r) => r.code === 'telegram-dropped');
    assert.equal(reports().length, 1);
    assert.match(reports()[0]!.text, /not-owner 1/);
    assert.match(reports()[0]!.text, /foreign 1/);
    assert.ok(w.lines.some((l) => l.kind === 'telegram' && l.codes.includes('telegram-dropped') && l.nums['dropped'] === 2));
    w.mono.now += R.dropReportEveryMs;
    w.loop.housekeep();
    assert.deepEqual(reports().map((r) => r.count), [1], 'an hour with nothing dropped reports nothing');
    noStrangerAnywhere(w);
  });

  it('20 commands a minute: beyond, nothing is done and one "slow down" goes out a minute; a press beyond is still answered', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(batch(...Array.from({ length: R.commandsPerMinute }, () => message(OWNER, '/help'))));
    await w.loop.pollOnce();
    assert.equal(outbox(w.db).length, R.commandsPerMinute);
    w.transport.polls.push(batch(message(OWNER, '/status'), message(OWNER, '/status'), press(OWNER, `x:${nonceOf(9)}`, 'q-9')));
    await w.loop.pollOnce();
    const after = outbox(w.db).slice(R.commandsPerMinute);
    assert.deepEqual(after.map((r) => r.code), ['slow-down']);
    assert.ok(w.transport.calls.some((c) => c.method === 'answerCallbackQuery' && c.queryId === 'q-9'));
    w.mono.now += R.commandWindowMs;
    w.transport.polls.push(batch(message(OWNER, '/status')));
    await w.loop.pollOnce();
    assert.equal(outbox(w.db).at(-1)?.code, 'status', 'a minute later: handled again');
  });
});

// ---------------------------------------------------------------- the outbox

describe('the alert sink, the mover and the sender (s.7, s.31, s.33)', () => {
  it('the sink only queues in memory and never throws; the mover formats each alert into the outbox; a code that fails the grammar or the text rule is never stored as itself', () => {
    const w = loopWorld(false);
    const sink = w.loop.sink;
    const hostile = {
      get code(): string {
        throw new Error('a getter that throws');
      },
    };
    assert.doesNotThrow(() => sink.alert({ code: 'decision-log-failed', severity: 'warn' }));
    for (const bad of [{ code: `seed-${'a'.repeat(32)}`, severity: 'bug' }, { code: 'Not A Code', severity: 'bug' }, { code: 'a'.repeat(44), severity: 'bug' }, null, { code: 'x', severity: 'loud' }, hostile]) {
      assert.doesNotThrow(() => sink.alert(bad as unknown as Alert));
    }
    assert.equal(outbox(w.db).length, 0, 'nothing is written by the sink');
    w.loop.housekeep();
    const rows = outbox(w.db);
    assert.match(rows[0]!.text, /new buys stop until a restart/);
    assert.deepEqual(rows.slice(1).map((r) => [r.code, r.severity, r.count]), [
      ['bad-alert-code', 'bug', 4], // the 32-hex run, the bad grammar, the address, the null: one row, coalesced
      ['x', 'bug', 1], // an unknown severity is a bug
      ['alert-queue-overflow', 'warn', 1], // the hostile one: counted, never thrown
    ]);
    assert.ok(rows.every((r) => messageTextProblem(r.text) === null && !r.text.includes('Not A Code') && !r.text.includes('aaaa')));
  });

  it('the mover takes one alert at a time: a busy or broken database keeps them all for the next try; an alert the outbox refuses is dropped alone and counted (review AJ, risk 4)', () => {
    const w = loopWorld(false);
    let fail: 'busy' | 'bad-param' | null = 'busy';
    let calls = 0;
    const real = w.db;
    const db = {
      file: real.file,
      readOnly: false,
      get: (sql: string, ...p: never[]) => real.get(sql, ...p),
      all: (sql: string, ...p: never[]) => real.all(sql, ...p),
      close: () => real.close(),
      settings: () => real.settings(),
      quickCheck: () => real.quickCheck(),
      foreignKeyCheck: () => real.foreignKeyCheck(),
      vacuumInto: (f: string) => real.vacuumInto(f),
      transaction: (fn: never) => {
        calls += 1;
        if (fail !== null && calls === 2) {
          throw new StorageError(fail, 'injected by the test');
        }
        return real.transaction(fn);
      },
    } as unknown as Db;
    const loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db } });
    for (const code of ['exit-failed-1', 'exit-failed-2', 'exit-failed-3']) {
      loop.sink.alert({ code, severity: 'bug' });
    }
    loop.housekeep(); // the first is stored, the second meets a busy database: it and the third wait
    assert.deepEqual(outbox(real).map((r) => r.code), ['exit-failed-1']);
    fail = null;
    loop.housekeep();
    assert.deepEqual(outbox(real).map((r) => r.code), ['exit-failed-1', 'exit-failed-2', 'exit-failed-3'], 'none lost');
    fail = 'bad-param';
    calls = 0;
    for (const code of ['a-1', 'a-2', 'a-3']) {
      loop.sink.alert({ code, severity: 'warn' });
    }
    loop.housekeep(); // the outbox refuses the second for itself: it alone is dropped
    fail = null;
    loop.housekeep();
    assert.deepEqual(outbox(real).map((r) => r.code).slice(3), ['a-1', 'a-3', 'alert-move-failed']);
  });

  /** A database whose transactions fail as `fail` says (null: the real one), counting them. */
  const failingDb = (real: Db, fail: () => Error | null): { readonly db: Db; readonly calls: () => number } => {
    let calls = 0;
    const db = {
      file: real.file,
      readOnly: false,
      get: (sql: string, ...p: never[]) => real.get(sql, ...p),
      all: (sql: string, ...p: never[]) => real.all(sql, ...p),
      close: () => real.close(),
      settings: () => real.settings(),
      quickCheck: () => real.quickCheck(),
      foreignKeyCheck: () => real.foreignKeyCheck(),
      vacuumInto: (f: string) => real.vacuumInto(f),
      transaction: (fn: never) => {
        calls += 1;
        const e = fail();
        if (e !== null) {
          throw e;
        }
        return real.transaction(fn);
      },
    } as unknown as Db;
    return { db, calls: () => calls };
  };

  /** The loop with the fault sink's alerts going into the loop's own sink, as the process entry wires them. */
  const wiredLoop = (w: LoopWorld, owner: Partial<TelegramLoopOptions['owner']>): TelegramLoop => {
    const ref: { loop: TelegramLoop | null } = { loop: null };
    const faults = createFaultSink({ latch: w.latch, alerts: { alert: (a: Alert) => ref.loop?.sink.alert(a) }, clock: w.clock, onFatal: () => undefined, onDiskTrouble: () => undefined });
    ref.loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, faults, ...owner } });
    return ref.loop;
  };

  it('the mover reads the clock once a pass: a clock that throws, or that the outbox would refuse, keeps every alert, with the fault sink wired to the loop (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    let mode: 'throw' | 'far' | 'ok' = 'throw';
    const clock = {
      now: (): number => {
        if (mode === 'throw') {
          throw new Error('the clock');
        }
        return mode === 'far' ? 9_000_000_000_000_000 : w.clock.now();
      },
    };
    // a hand-made clock in the guarded clock's place: only its now() is read here
    const loop = wiredLoop(w, { clock: clock as unknown as TelegramLoopOptions['owner']['clock'] });
    for (const code of ['exit-failed-1', 'exit-failed-2', 'exit-failed-3']) {
      loop.sink.alert({ code, severity: 'bug' });
    }
    loop.housekeep(); // returns: the report of the clock's throw waits for the next pass
    loop.housekeep();
    assert.deepEqual(outbox(w.db), [], 'nothing moved while the clock throws');
    mode = 'far';
    loop.housekeep();
    assert.deepEqual(outbox(w.db), [], 'nor while it gives a time the outbox refuses');
    mode = 'ok';
    loop.housekeep();
    const codes = outbox(w.db).map((r) => r.code);
    assert.deepEqual(codes.slice(0, 3), ['exit-failed-1', 'exit-failed-2', 'exit-failed-3'], 'none lost, in order');
    assert.ok(!codes.includes('alert-move-failed'), 'none dropped');
    assert.ok(codes.includes('error:unexpected'), "the clock's fault reached the owner too");
  });

  it('a database that fails with anything but its own refusal of one alert keeps them all, and a pass ends, with the fault sink wired to the loop (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    let broken = true;
    const { db, calls } = failingDb(w.db, () => (broken ? new TypeError('the driver') : null));
    const loop = wiredLoop(w, { db });
    for (const code of ['exit-failed-1', 'exit-failed-2', 'exit-failed-3']) {
      loop.sink.alert({ code, severity: 'bug' });
    }
    for (let i = 0; i < 5; i += 1) {
      loop.housekeep(); // each report pushes an alert into the very queue the pass works on
    }
    assert.ok(calls() <= 5 * 3, `a pass ends: ${calls()} transactions in five passes`);
    broken = false;
    loop.housekeep();
    const codes = outbox(w.db).map((r) => r.code);
    assert.deepEqual(codes.slice(0, 3), ['exit-failed-1', 'exit-failed-2', 'exit-failed-3'], 'none lost');
    assert.ok(!codes.includes('alert-move-failed'));
  });

  it('an outbox that refuses every alert drops at most one a pass: two in a row failing end the pass and keep the rest (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    let refuse = true;
    const { db } = failingDb(w.db, () => (refuse ? new StorageError('bad-param', 'injected by the test') : null));
    const loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db } });
    for (const code of ['a-1', 'a-2', 'a-3']) {
      loop.sink.alert({ code, severity: 'warn' });
    }
    loop.housekeep(); // a-1 dropped alone; a-2 fails the same way: the pass ends
    refuse = false;
    loop.housekeep();
    assert.deepEqual(outbox(w.db).map((r) => r.code), ['a-2', 'a-3', 'alert-move-failed']);
  });

  it('a success between two refused alerts starts the count again: both are dropped alone in one pass (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    let n = 0;
    const { db } = failingDb(w.db, () => ((n += 1) === 1 || n === 3 ? new StorageError('bad-param', 'injected by the test') : null));
    const loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db } });
    for (const code of ['b-1', 'b-2', 'b-3', 'b-4']) {
      loop.sink.alert({ code, severity: 'warn' });
    }
    loop.housekeep();
    assert.deepEqual(outbox(w.db).map((r) => r.code), ['b-2', 'b-4']);
    loop.housekeep();
    assert.deepEqual(outbox(w.db).map((r) => r.code), ['b-2', 'b-4', 'alert-move-failed']);
  });

  it('a pass ends even when each report pushes two alerts and refusals alternate with successes (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    let n = 0;
    const { db } = failingDb(w.db, () => ((n += 1) % 2 === 1 ? new StorageError('bad-param', 'injected by the test') : null));
    const ref: { loop: TelegramLoop | null } = { loop: null };
    let reports = 0;
    const faults = {
      report: (): void => {
        reports += 1;
        if (reports > 1_000) {
          throw new Error('the pass never ended'); // escapes housekeeping: the test fails instead of hanging
        }
        ref.loop?.sink.alert({ code: 'r-1', severity: 'warn' });
        ref.loop?.sink.alert({ code: 'r-2', severity: 'warn' });
      },
    };
    const loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db, faults } });
    ref.loop = loop;
    for (let i = 0; i < 10; i += 1) {
      loop.sink.alert({ code: `c-${i}`, severity: 'warn' });
    }
    loop.housekeep();
    assert.ok(reports <= 10, `one pass, at most one report an alert found: ${reports}`);
  });

  it('a pass handles at most the alerts it found: wired, an outbox refusing everything ends every pass (AJ re-check, risk N1)', () => {
    const w = loopWorld(false);
    const { db, calls } = failingDb(w.db, () => new StorageError('bad-param', 'injected by the test'));
    const loop = wiredLoop(w, { db });
    for (let i = 0; i < 50; i += 1) {
      loop.sink.alert({ code: `a-${i}`, severity: 'warn' });
    }
    const before = calls();
    loop.housekeep();
    assert.ok(calls() - before <= 3, `one pass: ${calls() - before} transactions`);
  });

  it('the memory queue holds at most 500: the oldest info goes first, and the overflow is reported', () => {
    const w = loopWorld(false);
    w.loop.sink.alert({ code: 'first-bug', severity: 'bug' });
    for (let i = 0; i < R.sinkMax; i += 1) {
      w.loop.sink.alert({ code: `info-${i}`, severity: 'info' });
    }
    w.loop.housekeep();
    const codes = outbox(w.db).map((r) => r.code);
    assert.ok(codes.includes('first-bug'), 'the bug is kept');
    assert.ok(!codes.includes('info-0'), 'the oldest info went');
    assert.ok(codes.includes('alert-queue-overflow'));
  });

  it('sends one message at a time to the paired owner, then waits 1.2 s; a confirmation carries its two buttons; a coalesced alert its count; 400 drops it', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(batch(message(OWNER, '/set risk.entriesPerDay 4')));
    await w.loop.pollOnce();
    assert.equal(await w.loop.sendOnce(), R.sendGapMs);
    const send = w.transport.calls.find((c) => c.method === 'sendMessage');
    assert.ok(send !== undefined && send.method === 'sendMessage');
    assert.equal(send.req.chatId, OWNER);
    assert.deepEqual(send.req.buttons, [
      { label: 'Confirm', data: `c:${nonceOf(1)}` },
      { label: 'Cancel', data: `x:${nonceOf(1)}` },
    ]);
    assert.ok(outbox(w.db).every((r) => r.sent));
    w.loop.sink.alert({ code: 'config-clock-behind', severity: 'warn' });
    w.loop.housekeep();
    w.loop.sink.alert({ code: 'config-clock-behind', severity: 'warn' });
    w.loop.housekeep();
    await w.loop.sendOnce();
    assert.match(sentTexts(w).at(-1)!, /\(x2\)$/);
    w.loop.sink.alert({ code: 'other-alert', severity: 'warn' });
    w.loop.housekeep();
    w.transport.sends.push(status('sendMessage', 400));
    assert.equal(await w.loop.sendOnce(), R.sendGapMs, 'a 400 waits the gap like any send');
    assert.equal(outbox(w.db).at(-1)?.dropped, 'rejected');
    assert.equal(await w.loop.sendOnce(), R.idleMs, 'nothing left: it is never retried');
  });

  it('nothing is sent before pairing; 429 on a send waits; a failed send backs off and the message stays queued', async () => {
    const w = loopWorld(false);
    w.loop.sink.alert({ code: 'early', severity: 'warn' });
    w.loop.housekeep();
    assert.equal(await w.loop.sendOnce(), R.idleMs);
    assert.equal(w.transport.calls.length, 0);
    const p = await pairedWorld();
    p.loop.sink.alert({ code: 'later', severity: 'warn' });
    p.loop.housekeep();
    p.transport.sends.push(status('sendMessage', 429, 3));
    assert.equal(await p.loop.sendOnce(), 3_000);
    p.transport.sends.push(failure('sendMessage', 'transport'));
    assert.ok((await p.loop.sendOnce()) >= R.backoffMinMs);
    assert.equal(outbox(p.db).filter((r) => !r.sent && r.dropped === null).length, 1);
    await p.loop.sendOnce();
    assert.equal(outbox(p.db).filter((r) => !r.sent).length, 0);
  });

  it('the prune runs at most once an hour', async () => {
    const w = await pairedWorld();
    /** A message sent long ago (1970), through the store's own writers. */
    const oldSent = (): void =>
      w.db.transaction((tx) => {
        queueAlert(tx, 1, { code: 'old', severity: 'info', text: 'old' });
        const row = nextToSend(tx, 1);
        assert.ok(row !== null);
        markSent(tx, 2, row.id);
      });
    oldSent();
    w.loop.housekeep();
    assert.ok(!outbox(w.db).some((r) => r.code === 'old'), 'pruned at the first housekeeping');
    oldSent();
    w.mono.now += R.pruneEveryMs - 1;
    w.loop.housekeep();
    assert.ok(outbox(w.db).some((r) => r.code === 'old'), 'not again within the hour');
    w.mono.now += 1;
    w.loop.housekeep();
    assert.ok(!outbox(w.db).some((r) => r.code === 'old'));
  });
});

// ---------------------------------------------------------------- TELEGRAM_DOWN

describe('TELEGRAM_DOWN (D4 7; review AJ, risk 1): 30 minutes without a good poll, or 30 minutes a due message could not be sent; closed after 5 minutes of good polls with sends going through', () => {
  it('a success at any time keeps it closed: 30 minutes count from the last one', async () => {
    const w = await pairedWorld();
    w.mono.now += 20 * 60_000;
    await w.loop.pollOnce();
    w.mono.now += 20 * 60_000;
    w.loop.housekeep();
    assert.equal(w.loop.down(), false, '40 minutes since the start, 20 since the last good poll');
  });

  it('polls failing while sends go through: a warning at 10 minutes, once, and DOWN at 30 (the owner\'s commands no longer arrive)', async () => {
    const w = await pairedWorld();
    const warnings = (): number => w.lines.filter((l) => l.codes.includes('telegram-poll-failing')).length;
    for (let minute = 1; minute <= 30; minute += 1) {
      w.mono.now += 60_000;
      w.transport.polls.push(failure('getUpdates', 'transport'));
      await w.loop.pollOnce();
      w.loop.sink.alert({ code: `tick-${minute}`, severity: 'info' });
      w.loop.housekeep();
      await w.loop.sendOnce();
      assert.equal(warnings(), minute < 10 ? 0 : 1, `minute ${minute}`);
      assert.equal(w.loop.down(), minute >= 30, `minute ${minute}: sends went through all along`);
    }
    // good sends never close it: only good polls do
    for (let i = 0; i < 10; i += 1) {
      w.mono.now += 60_000;
      w.loop.sink.alert({ code: `later-${i}`, severity: 'info' });
      w.loop.housekeep();
      await w.loop.sendOnce();
    }
    assert.equal(w.loop.down(), true);
    await w.loop.pollOnce();
    w.mono.now += R.upAfterMs;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
    // a new failing streak warns again
    w.mono.now += 10 * 60_000;
    w.loop.housekeep();
    assert.equal(warnings(), 2);
  });

  it('a poll\'s 429 over 600 s opens DOWN, and sends that go through meanwhile do not close it (review AJ, risk 1, P2)', async () => {
    const w = await pairedWorld();
    w.transport.polls.push(status('getUpdates', 429, 3_600));
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), true);
    for (let i = 0; i < 10; i += 1) {
      w.mono.now += 60_000;
      w.loop.sink.alert({ code: `s-${i}`, severity: 'info' });
      w.loop.housekeep();
      await w.loop.sendOnce();
    }
    assert.equal(w.loop.down(), true, 'ten minutes of good sends while polling waits');
    await w.loop.pollOnce();
    w.mono.now += R.upAfterMs;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
  });

  it('a due message that cannot be sent for 30 minutes opens DOWN even while polls are good; it closes once sends go through again', async () => {
    const w = await pairedWorld();
    w.loop.sink.alert({ code: 'stuck', severity: 'warn' });
    w.loop.housekeep();
    for (let minute = 1; minute <= 31; minute += 1) {
      w.mono.now += 60_000;
      await w.loop.pollOnce();
      w.transport.sends.push(failure('sendMessage', 'transport'));
      await w.loop.sendOnce();
      w.loop.housekeep();
      assert.equal(w.loop.down(), minute >= 31, `minute ${minute}: failing since the first failed send, at minute 1`);
    }
    await w.loop.pollOnce();
    w.mono.now += R.upAfterMs;
    await w.loop.pollOnce();
    w.transport.sends.push(failure('sendMessage', 'transport'));
    await w.loop.sendOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), true, 'five minutes of good polls, but the message still cannot go');
    await w.loop.sendOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false, 'it went, and polls have been good for five minutes');
    // with nothing to send, sending never counts against reachability
    w.mono.now += 29 * 60_000;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
  });

  it('429s of a minute on every send for 30 minutes also count as a due message that cannot be sent; a poll\'s 429 breaks a run of good polls', async () => {
    const w = await pairedWorld();
    w.loop.sink.alert({ code: 'limited', severity: 'warn' });
    w.loop.housekeep();
    for (let minute = 1; minute <= 31; minute += 1) {
      w.mono.now += 60_000;
      await w.loop.pollOnce();
      w.transport.sends.push(status('sendMessage', 429, 60));
      await w.loop.sendOnce();
      w.loop.housekeep();
    }
    assert.equal(w.loop.down(), true);
    await w.loop.sendOnce();
    await w.loop.pollOnce();
    w.mono.now += R.upAfterMs - 60_000;
    w.transport.polls.push(status('getUpdates', 429, 1));
    await w.loop.pollOnce();
    w.mono.now += 60_000;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), true, 'the 429 in between restarted the five minutes');
    w.mono.now += R.upAfterMs;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
  });

  it('a malformed batch between good ones never counts toward two in a row', async () => {
    const w = await pairedWorld();
    for (let i = 0; i < 3; i += 1) {
      w.transport.polls.push(ok('getUpdates', '{"ok":true,"result":'));
      await w.loop.pollOnce();
      await w.loop.pollOnce();
    }
    assert.equal(w.loop.down(), false);
  });

  it('opens at 30 minutes with an alert, and closes only after 5 minutes of good polls', async () => {
    const w = await pairedWorld();
    w.mono.now += R.downAfterMs - 1;
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
    w.mono.now += 1;
    w.loop.housekeep();
    assert.equal(w.loop.down(), true);
    assert.ok(lineHas(w, 'telegram-down'));
    await w.loop.pollOnce();
    w.mono.now += R.upAfterMs - 1;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), true, 'not yet five minutes');
    w.transport.polls.push(failure('getUpdates', 'transport'));
    await w.loop.pollOnce();
    w.mono.now += 1;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), true, 'a failure restarts the five minutes');
    w.mono.now += R.upAfterMs;
    await w.loop.pollOnce();
    w.loop.housekeep();
    assert.equal(w.loop.down(), false);
    assert.ok(lineHas(w, 'telegram-up'));
  });

  it('the handler sees it: /status says Telegram down', async () => {
    const w = await pairedWorld();
    w.mono.now += R.downAfterMs;
    w.loop.housekeep();
    w.transport.polls.push(batch(message(OWNER, '/status')));
    await w.loop.pollOnce();
    assert.match(outbox(w.db).find((r) => r.code === 'status')!.text, /Telegram down: yes/);
  });

  it('the handler asks the option facts at every /status (PHASE3_DESIGN s.24.26); one that throws reads as unknown', async () => {
    let restarts = 2;
    const w = await pairedWorld({
      facts: () => {
        if (restarts > 3) {
          throw new Error('unreadable');
        }
        return { breakers: ['resources'], chainSeen: false, cannotSell: [], records: null, restarts };
      },
    });
    for (const want of [/Buys stopped by: resources\n[^]*Starts in the 30 min before this one: 2$/, /Starts in the 30 min before this one: 3$/, /Buys stopped by: unknown\n[^]*Starts in the 30 min before this one: unknown$/]) {
      w.transport.polls.push(batch(message(OWNER, '/status')));
      await w.loop.pollOnce();
      assert.match(outbox(w.db).filter((r) => r.code === 'status').at(-1)!.text, want);
      restarts += 1;
    }
  });
});

describe('down() is fresh without housekeeping (AJ re-check, risk N2)', () => {
  it('30 minutes without a good poll read as down at once, with no housekeeping', async () => {
    const w = await pairedWorld();
    assert.equal(w.loop.down(), false);
    w.mono.now += R.downAfterMs - 1;
    assert.equal(w.loop.down(), false);
    w.mono.now += 1;
    assert.equal(w.loop.down(), true, 'no housekeeping ran');
    w.transport.polls.push(batch());
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), false, 'a good poll, and housekeeping never opened it');
  });

  it('a due message failing for 30 minutes reads as down at once, with no housekeeping', async () => {
    const w = await pairedWorld();
    w.loop.sink.alert({ code: 'due', severity: 'warn' });
    w.loop.housekeep();
    w.transport.sends.push(failure('sendMessage', 'transport'));
    await w.loop.sendOnce();
    w.mono.now += R.downAfterMs - 1;
    w.transport.polls.push(batch());
    await w.loop.pollOnce();
    assert.equal(w.loop.down(), false);
    w.mono.now += 1;
    assert.equal(w.loop.down(), true);
    w.transport.polls.push(batch(message(OWNER, '/status')));
    await w.loop.pollOnce();
    assert.match(outbox(w.db).find((r) => r.code === 'status')!.text, /Telegram down: yes/, 'the handler reads the same');
  });

  it('a monotonic clock that throws or gives no number reads as down', async () => {
    const w = await pairedWorld();
    let mono: () => number = () => w.mono.now;
    const loop = createTelegramLoop({ ...w.options, mono: { nowMs: () => mono() } });
    assert.equal(loop.down(), false);
    mono = () => Number.NaN;
    assert.equal(loop.down(), true);
    mono = () => {
      throw new Error('mono');
    };
    assert.equal(loop.down(), true);
  });

  it('down once run() has ended, and once it rejected', async () => {
    const w = await pairedWorld();
    w.shutdown.abort();
    await w.loop.run();
    assert.equal(w.loop.down(), true, 'ended');
    const v = await pairedWorld({
      timers: {
        timeoutSignal: () => new AbortController().signal,
        after: () => {
          throw new Error('timers');
        },
      },
    });
    await assert.rejects(v.loop.run());
    assert.equal(v.loop.down(), true, 'rejected');
  });
});

describe('faults never escape the loop', () => {
  /** The real database, with reads of one table throwing while `armed` says so. */
  function readFails(real: Db, table: string, armed: { on: boolean }): Db {
    return {
      file: real.file,
      readOnly: false,
      get: (sql: string, ...p: never[]) => {
        if (armed.on && sql.includes(`FROM ${table}`)) {
          armed.on = false;
          throw new StorageError('io', 'injected by the test');
        }
        return real.get(sql, ...p);
      },
      all: (sql: string, ...p: never[]) => real.all(sql, ...p),
      close: () => real.close(),
      settings: () => real.settings(),
      quickCheck: () => real.quickCheck(),
      foreignKeyCheck: () => real.foreignKeyCheck(),
      vacuumInto: (f: string) => real.vacuumInto(f),
      transaction: (fn: never) => real.transaction(fn),
    } as unknown as Db;
  }

  it('one update that fails is reported and the next ones of the batch still run; a failed read before a poll or a send backs off', async () => {
    const w = await pairedWorld();
    const armed = { on: false };
    const loop = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db: readFails(w.db, 'telegram_auth', armed) } });
    w.transport.polls.push(batch(message(OWNER, '/help'), message(OWNER, '/status')));
    armed.on = true;
    assert.equal(await loop.pollOnce(), 0);
    assert.deepEqual(outbox(w.db).map((r) => r.code), ['status'], 'the first failed, the second ran');
    const offsetFails = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db: readFails(w.db, 'telegram_offset', armed) } });
    armed.on = true;
    assert.ok((await offsetFails.pollOnce()) >= R.backoffMinMs);
    const sendFails = createTelegramLoop({ ...w.options, owner: { ...w.options.owner, db: readFails(w.db, 'outbox', armed) } });
    armed.on = true;
    assert.ok((await sendFails.sendOnce()) >= R.backoffMinMs);
    assert.equal(outbox(w.db).filter((r) => !r.sent).length, 1, 'still queued');
  });

  it('a transport that throws, a decision writer that throws, a closed database: never a throw; shutdown outcomes wait no more', async () => {
    const w = await pairedWorld();
    const throwing: BotTransport = {
      getUpdates: () => Promise.reject(new Error('broken')),
      sendMessage: () => Promise.reject(new Error('broken')),
      answerCallbackQuery: () => Promise.reject(new Error('broken')),
    };
    const loop = createTelegramLoop({ ...w.options, transport: throwing, owner: { ...w.options.owner, decisions: { write: () => { throw new Error('log'); }, stubs: () => ({}) } } });
    assert.ok((await loop.pollOnce()) >= R.backoffMinMs);
    loop.sink.alert({ code: 'x-test', severity: 'warn' });
    loop.housekeep();
    assert.ok((await loop.sendOnce()) >= R.backoffMinMs);
    w.transport.polls.push(failure('getUpdates', 'shutdown'));
    assert.equal(await w.loop.pollOnce(), 0);
    w.loop.sink.alert({ code: 'y-test', severity: 'warn' });
    w.loop.housekeep();
    w.transport.sends.push(failure('sendMessage', 'shutdown'));
    assert.equal(await w.loop.sendOnce(), 0);
    w.db.close();
    assert.doesNotThrow(() => w.loop.housekeep());
    assert.ok((await w.loop.pollOnce()) >= R.backoffMinMs);
  });

  it('a wrong pairing code is counted as such (never answered), and the fifth burns the code', async () => {
    const w = loopWorld(true);
    w.transport.polls.length = 0;
    for (let i = 0; i < 5; i += 1) {
      w.transport.polls.push(batch(message(STRANGER, '/pair wrongcodeabc'.slice(0, 18))));
      await w.loop.pollOnce();
    }
    w.transport.polls.push(batch(message(OWNER, `/pair ${CODE}`)));
    await w.loop.pollOnce();
    assert.equal(readOwnerId(w.db), null, 'burned after five wrong tries');
    w.mono.now += R.dropReportEveryMs;
    w.loop.housekeep();
    const report = outbox(w.db).find((r) => r.code === 'telegram-dropped');
    assert.ok(report !== undefined);
    assert.match(report.text, /pair:wrong 4/);
    assert.match(report.text, /pair:burned 1/);
    assert.match(report.text, /pair:no-code 1/);
    noStrangerAnywhere(w);
  });
});

describe('run: the two loops until the shutdown signal', () => {
  it('a shutdown during a poll ends both loops without waiting (timers that never fire)', async () => {
    const w = await pairedWorld();
    const stop = new AbortController();
    const transport: BotTransport = {
      ...w.transport,
      getUpdates: async () => {
        stop.abort();
        return ok('getUpdates', '{"ok":true,"result":[]}');
      },
    };
    const loop = createTelegramLoop({ ...w.options, transport, shutdown: stop.signal, timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined } });
    await loop.run();
  });

  it('a shutdown while the sender waits ends its wait at once', async () => {
    const w = await pairedWorld();
    const stop = new AbortController();
    const transport: BotTransport = {
      ...w.transport,
      getUpdates: () => new Promise((resolve) => stop.signal.addEventListener('abort', () => resolve(ok('getUpdates', '{"ok":true,"result":[]}')))),
    };
    const loop = createTelegramLoop({ ...w.options, transport, shutdown: stop.signal, timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined } });
    const done = loop.run();
    await new Promise((r) => setImmediate(r));
    stop.abort();
    await done;
  });

  it('a line the writer cannot take is reported, never thrown', async () => {
    const w = await pairedWorld();
    const loop = createTelegramLoop({
      ...w.options,
      owner: {
        ...w.options.owner,
        decisions: {
          write: () => {
            throw new Error('log');
          },
          stubs: () => ({}),
        },
      },
    });
    w.transport.polls.push(status('getUpdates', 409));
    await loop.pollOnce();
    assert.equal(loop.down(), true);
    assert.ok(w.latch.blocked().includes('bug'), 'an unexpected throw is a bug the fault sink latches');
  });

  /** Timers that fire only when a test says so, and some rounds of the running loop. */
  function stepped(): { readonly timers: TelegramLoopOptions['timers']; rounds(n: number): Promise<void> } {
    const pending: (() => void)[] = [];
    return {
      timers: { timeoutSignal: () => new AbortController().signal, after: (_ms, fn) => (pending.push(fn), () => undefined) },
      rounds: async (n) => {
        for (let i = 0; i < n; i += 1) {
          await new Promise((r) => setImmediate(r));
          pending.splice(0).forEach((fn) => fn());
        }
      },
    };
  }
  const LIFE = [['bot-stopped', 'info'], ['bot-stopped-open', 'warn'], ['bot-started', 'info']] as const;
  const old = (w: LoopWorld): void => {
    for (const [code, severity] of [...LIFE, ['uncaught', 'fatal'] as const]) {
      w.db.transaction((tx) => queueAlert(tx, w.clock.now(), { code, severity, text: `earlier: ${code}` }));
    }
  };

  it('what an earlier run left waiting about its start and stop is never sent (P: dropped after the first send), its other alerts are; this run\'s own go out (s.24.28, P289)', async () => {
    const step = stepped();
    const w = await pairedWorld({ timers: step.timers });
    old(w);
    w.loop.sink.alert({ code: 'bot-started', severity: 'info' }); // this run's, before run()
    const done = w.loop.run();
    await step.rounds(20);
    w.loop.sink.alert({ code: 'bot-stopped', severity: 'info' }); // and one while it runs: not dropped
    await step.rounds(20);
    w.shutdown.abort();
    await step.rounds(3);
    await done;
    const earlier = sentTexts(w).filter((t) => t.includes('earlier: '));
    assert.equal(earlier.length, 1, sentTexts(w).join(' | '));
    assert.ok(earlier[0]?.includes('earlier: uncaught'));
    for (const code of ['bot-started', 'bot-stopped']) {
      assert.equal(sentTexts(w).filter((t) => t.includes(`Alert (info): ${code}\n`)).length, 1, code);
    }
    assert.deepEqual(outbox(w.db).filter((r) => r.dropped !== null).map((r) => [r.code, r.dropped]), LIFE.map(([code]) => [code, 'overflow']));
  });

  it('that drop fails (the database, or the clock): reported, and the loop goes on (s.24.28, P289)', async () => {
    for (const how of ['database', 'clock'] as const) {
      const step = stepped();
      const w = await pairedWorld({ timers: step.timers });
      old(w);
      let armed = true;
      const fail = (): void => {
        if (armed) {
          armed = false;
          throw new StorageError('io', 'injected by the test');
        }
      };
      const { owner } = w.options;
      const db = new Proxy(w.db, {
        get: (real, name) => {
          const member: unknown = Reflect.get(real, name, real);
          if (typeof member !== 'function') {
            return member;
          }
          return (...a: unknown[]): unknown => {
            if (name === 'transaction' && how === 'database') {
              fail();
            }
            return Reflect.apply(member, real, a);
          };
        },
      });
      const clock = Object.assign(Object.create(Object.getPrototypeOf(owner.clock) as object) as typeof owner.clock, owner.clock, {
        now: () => {
          if (how === 'clock') {
            fail();
          }
          return owner.clock.now();
        },
      });
      const reported: unknown[] = [];
      const faults: typeof owner.faults = { report: (site, f) => void reported.push([site, f]) };
      const loop = createTelegramLoop({ ...w.options, owner: { ...owner, db, clock, faults } });
      const done = loop.run();
      await step.rounds(20);
      assert.ok(!armed && reported.length === 1, `${how}: ${String(reported.length)}`);
      assert.ok(polls(w).length >= 2 && sentTexts(w).some((t) => t.includes('earlier: uncaught')), how);
      assert.equal(loop.down(), false, how);
      w.shutdown.abort();
      await step.rounds(3);
      await done;
    }
  });

  it('ends at once when the signal has already aborted', async () => {
    const w = await pairedWorld();
    w.shutdown.abort();
    await w.loop.run();
    assert.equal(await w.loop.pollOnce(), R.idleMs);
    assert.equal(await w.loop.sendOnce(), R.idleMs);
  });

  it('housekeeping runs on its own timer: alerts reach the outbox and TELEGRAM_DOWN is checked while the sender waits out a 429 (review AJ, risk 3)', async () => {
    const pending: [number, () => void][] = [];
    const timers = { timeoutSignal: () => new AbortController().signal, after: (ms: number, fn: () => void) => (pending.push([ms, fn]), () => undefined) };
    const w = await pairedWorld({ timers });
    w.loop.sink.alert({ code: 'first', severity: 'warn' });
    w.transport.sends.push(status('sendMessage', 429, 600));
    const done = w.loop.run();
    const fire = async (rounds: number): Promise<void> => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise((r) => setImmediate(r));
        const due = pending.filter(([ms]) => ms === R.housekeepEveryMs);
        pending.splice(0, pending.length, ...pending.filter(([ms]) => ms !== R.housekeepEveryMs));
        due.forEach(([, fn]) => fn());
      }
    };
    await fire(5);
    assert.ok(pending.some(([ms]) => ms === 600_000), 'the sender waits out the 429');
    w.loop.sink.alert({ code: 'while-waiting', severity: 'warn' });
    w.mono.now += R.downAfterMs;
    await fire(3);
    assert.ok(outbox(w.db).some((r) => r.code === 'while-waiting'), 'moved while the sender waits');
    assert.equal(w.loop.down(), true, 'TELEGRAM_DOWN is still checked');
    assert.equal(w.transport.calls.filter((c) => c.method === 'sendMessage').length, 1);
    w.shutdown.abort();
    pending.splice(0).forEach(([, fn]) => fn());
    await done;
  });

  it('polls and sends with real waits through the timers, and ends when the signal aborts', async () => {
    const pending: (() => void)[] = [];
    const timers = { timeoutSignal: () => new AbortController().signal, after: (_ms: number, fn: () => void) => (pending.push(fn), () => undefined) };
    const w = await pairedWorld({ timers });
    const done = w.loop.run();
    for (let i = 0; i < 20 && polls(w).length < 3; i += 1) {
      await new Promise((r) => setImmediate(r));
      pending.splice(0).forEach((fn) => fn());
    }
    assert.ok(polls(w).length >= 3, 'it polls again and again');
    w.shutdown.abort();
    pending.splice(0).forEach((fn) => fn());
    await done;
  });
});
