// A question that a newer one closed before it was sent (docs/PHASE3_DESIGN.md s.24.26, P259 and 4.3; step 3k-7b, test 25; written
// before that code): the sender drops it, the newer one goes out with working buttons. Real updates, a fake transport, a real
// database. Every id is made up here. Readings:
// - R692: a question past its 60 s that nobody closed is still "open" to the existing check, and is sent as today.
// - R693: a database that is busy at the check ends that send as any fault of the sender does: nothing is sent or dropped,
//   and the next one asks again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TELEGRAM_LOOP_RULES, createTelegramLoop, type TelegramLoop } from '../../../src/app/telegram-loop.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { dropClosedQuestion, markSent, nextToSend, openConfirmation, queueReply, readOutboxCounts, readOwnerId, supersedeConfirmations } from '../../../src/storage/repo-telegram.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { pairCodeHash } from '../../../src/telegram/auth.ts';
import type { BotOutcome, SendRequest } from '../../../src/telegram/transport.ts';
import { dump, storageError } from '../storage/helpers.ts';
import { OWNER, nonceOf, overDb, position, positionOf } from '../storage/requests-world.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { T } from './world.ts';

const R = TELEGRAM_LOOP_RULES;
const CODE = 'abcdefgh2345';

interface LoopWorld extends DayWorld {
  readonly loop: TelegramLoop;
  readonly polls: BotOutcome[];
  readonly sent: SendRequest[];
  readonly lines: DecisionInput[];
  readonly sw: {
    /** Set: a send waits until the returned promise gives its answer. */
    hold: Promise<BotOutcome> | null;
    /** Set: every transaction is refused. */
    busy: boolean;
  };
}
const ok = (method: 'getUpdates' | 'sendMessage' | 'answerCallbackQuery', bodyText: string): BotOutcome => ({ kind: 'ok', method, bodyText, bytes: bodyText.length });
const SENT = ok('sendMessage', '{"ok":true,"result":{}}');
let updates = 500;
const message = (text: string): Record<string, unknown> => ({
  update_id: (updates += 1),
  message: { message_id: 1, date: 1, chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER), is_bot: false }, text },
});
const press = (data: string): Record<string, unknown> => ({
  update_id: (updates += 1),
  callback_query: { id: 'query-1', from: { id: Number(OWNER), is_bot: false }, chat_instance: 'ci', data, message: { message_id: 2, date: 1, chat: { id: Number(OWNER), type: 'private' } } },
});

async function poll(w: LoopWorld, ...list: Record<string, unknown>[]): Promise<void> {
  w.polls.push(ok('getUpdates', JSON.stringify({ ok: true, result: list })));
  await w.loop.pollOnce();
}
/** A paired owner with one open position, and nothing waiting to be sent. */
async function pairedWorld(): Promise<LoopWorld> {
  const w = dayWorld();
  w.db.transaction((tx) => newPairingCode(tx, T - 5_000, pairCodeHash(CODE)));
  position(overDb(w.db), 1);
  const polls: BotOutcome[] = [];
  const sent: SendRequest[] = [];
  const lines: DecisionInput[] = [];
  const sw: LoopWorld['sw'] = { hold: null, busy: false };
  let nonces = 0;
  const db = {
    file: w.db.file,
    readOnly: false,
    get: (sql: string, ...p: never[]) => w.db.get(sql, ...p),
    all: (sql: string, ...p: never[]) => w.db.all(sql, ...p),
    close: () => w.db.close(),
    transaction: (fn: (tx: Tx) => unknown) => {
      if (sw.busy) {
        throw new StorageError('busy', 'injected by the test');
      }
      return w.db.transaction(fn as (tx: Tx) => never);
    },
  } as unknown as Db;
  const loop = createTelegramLoop({
    transport: {
      getUpdates: async () => polls.shift() ?? ok('getUpdates', '{"ok":true,"result":[]}'),
      sendMessage: async (req) => {
        sent.push(req);
        return sw.hold ?? SENT;
      },
      answerCallbackQuery: async () => ok('answerCallbackQuery', '{"ok":true,"result":true}'),
    },
    owner: {
      db,
      clock: w.clock,
      latch: w.latch,
      faults: w.deps.faults,
      alerts: w.alerts,
      anchors: w.anchors,
      ids: { nonceId: () => nonceOf((nonces += 1)) },
      decisions: { write: (ls) => void lines.push(...ls), stubs: () => ({}) },
    },
    mono: { nowMs: () => 1_000_000 },
    timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined },
    jitter: () => 0.5,
    shutdown: new AbortController().signal,
    facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: null, restarts: 0 }),
  });
  const world: LoopWorld = { ...w, loop, polls, sent, lines, sw };
  await poll(world, message(`/pair ${CODE}`));
  assert.equal(readOwnerId(w.db), OWNER);
  while ((await loop.sendOnce()) !== R.idleMs) {
    // the "Paired" reply goes out
  }
  sent.length = 0;
  lines.length = 0;
  return world;
}

interface Row {
  readonly nonce: string | null;
  readonly sent: boolean;
  readonly dropped: string | null;
}
const questions = (w: LoopWorld): Row[] =>
  w.db.all('SELECT confirm_nonce, sent_at, drop_reason FROM outbox WHERE confirm_nonce IS NOT NULL ORDER BY id').map((r) => ({ nonce: String(r['confirm_nonce']), sent: r['sent_at'] !== null, dropped: r['drop_reason'] === null ? null : String(r['drop_reason']) }));
const buttonsOf = (s: SendRequest | undefined): string[] => (s?.buttons ?? []).map((b) => b.data);
const dropLines = (w: LoopWorld): number => w.lines.filter((l) => l.kind === 'telegram' && l.codes.includes('question-superseded')).length;

/** The questions of the two tables: how each is asked, and how one sees that its button worked. */
const CASES: readonly (readonly [name: string, first: string, second: string, worked: (w: LoopWorld) => boolean])[] = [
  ['/set', '/set risk.entriesPerDay 4', '/set risk.entriesPerDay 3', (w) => w.db.get("SELECT count(*) AS n FROM confirmations WHERE outcome = 'confirmed'")?.['n'] === 1n],
  ['/panic', '/panic', '/panic', (w) => w.db.get("SELECT count(*) AS n FROM owner_requests WHERE kind = 'panic' AND confirmed_at IS NOT NULL")?.['n'] === 1n],
  ['/sell after /panic', '/panic', `/sell ${positionOf(1)}`, (w) => w.db.get("SELECT count(*) AS n FROM owner_requests WHERE kind = 'sell' AND confirmed_at IS NOT NULL")?.['n'] === 1n],
];

describe('the sender and a superseded question (4.3)', () => {
  for (const [name, first, second, worked] of CASES) {
    it(`25: ${name}: two waiting: only the second is sent, its buttons work, one dropped as overflow (P: both sent)`, async () => {
      const w = await pairedWorld();
      await poll(w, message(first), message(second));
      assert.deepEqual(questions(w).map((q) => q.nonce), [nonceOf(1), nonceOf(2)]);
      assert.equal(await w.loop.sendOnce(), 0, 'the next one at once: nothing was sent');
      assert.equal(w.sent.length, 0);
      assert.deepEqual(questions(w)[0], { nonce: nonceOf(1), sent: false, dropped: 'overflow' });
      assert.equal(dropLines(w), 1);
      assert.equal(await w.loop.sendOnce(), R.sendGapMs);
      assert.deepEqual(w.sent.map(buttonsOf), [[`c:${nonceOf(2)}`, `x:${nonceOf(2)}`]]);
      assert.equal(await w.loop.sendOnce(), R.idleMs);
      assert.deepEqual(readOutboxCounts(w.db), { queued: 0, overflow: 1, rejected: 0 });
      assert.equal(worked(w), false);
      await poll(w, press(`c:${nonceOf(2)}`));
      assert.ok(worked(w));
      assert.deepEqual([w.latch.blocked(), w.alerts.codes()], [[], []]);
    });

    it(`25: ${name}: one superseded while it is on its way ends as sent, without a fault`, async () => {
      const w = await pairedWorld();
      await poll(w, message(first));
      let answer: (o: BotOutcome) => void = () => undefined;
      w.sw.hold = new Promise<BotOutcome>((resolve) => {
        answer = resolve;
      });
      const sending = w.loop.sendOnce();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(w.sent.length, 1);
      w.sw.hold = null;
      await poll(w, message(second));
      answer(SENT);
      assert.equal(await sending, R.sendGapMs);
      assert.deepEqual(questions(w), [{ nonce: nonceOf(1), sent: true, dropped: null }, { nonce: nonceOf(2), sent: false, dropped: null }]);
      assert.equal(await w.loop.sendOnce(), R.sendGapMs);
      assert.deepEqual(w.sent.map((s) => buttonsOf(s)[0]), [`c:${nonceOf(1)}`, `c:${nonceOf(2)}`]);
      assert.deepEqual([readOutboxCounts(w.db).overflow, dropLines(w), w.latch.blocked(), w.alerts.codes()], [0, 0, [], []]);
    });
  }

  it('25: an open one is sent, also past its 60 s (R692); a reply without buttons is never asked about', async () => {
    const w = await pairedWorld();
    await poll(w, message('/set risk.entriesPerDay 4'), message('/help'));
    w.clock.advance(61_000);
    assert.equal(await w.loop.sendOnce(), R.sendGapMs);
    assert.equal(await w.loop.sendOnce(), R.sendGapMs);
    assert.deepEqual(w.sent.map((s) => buttonsOf(s).length), [2, 0]);
    assert.deepEqual([readOutboxCounts(w.db).overflow, dropLines(w)], [0, 0]);
  });

  it('25: three in a row: two dropped one by one, and what waits between them is sent', async () => {
    const w = await pairedWorld();
    await poll(w, message('/panic'), message('/help'), message('/panic'), message('/kill'));
    for (let i = 0; i < 4; i += 1) {
      await w.loop.sendOnce();
    }
    assert.deepEqual(w.sent.map((s) => buttonsOf(s)[0] ?? 'none'), ['none', `c:${nonceOf(3)}`]);
    assert.deepEqual([readOutboxCounts(w.db), dropLines(w)], [{ queued: 0, overflow: 2, rejected: 0 }, 2]);
  });

  it('a busy database at the check: nothing sent or dropped, asked again the next time (R693)', async () => {
    const w = await pairedWorld();
    await poll(w, message('/panic'), message('/panic'));
    w.sw.busy = true;
    assert.ok((await w.loop.sendOnce()) > 0, 'it backs off');
    assert.deepEqual([w.sent.length, readOutboxCounts(w.db)], [0, { queued: 2, overflow: 0, rejected: 0 }]);
    w.sw.busy = false;
    assert.equal(await w.loop.sendOnce(), 0);
    assert.equal(await w.loop.sendOnce(), R.sendGapMs);
    assert.deepEqual(w.sent.map((s) => buttonsOf(s)[0]), [`c:${nonceOf(2)}`]);
  });
});

describe('storage/repo-telegram.ts: dropClosedQuestion', () => {
  const asked = async (): Promise<{ db: Db; id: number }> => {
    const w = await pairedWorld();
    w.db.transaction((tx) => {
      openConfirmation(tx, T, OWNER, nonceOf(9), { kind: 'rollback' });
      queueReply(tx, T, { code: 'rollback', text: 'Undo it?', confirmNonce: nonceOf(9) });
    });
    const row = nextToSend(w.db, T);
    assert.ok(row !== null);
    return { db: w.db, id: row.id };
  };

  it('an open question: false, and nothing written', async () => {
    const { db, id } = await asked();
    const before = dump(db);
    assert.equal(db.transaction((tx) => dropClosedQuestion(tx, T + 1, id, nonceOf(9))), false);
    assert.equal(dump(db), before);
  });

  it('a closed one: true, dropped as overflow at that time, once; the second time, or when it was sent: row-count', async () => {
    const { db, id } = await asked();
    db.transaction((tx) => supersedeConfirmations(tx, T + 1));
    assert.equal(db.transaction((tx) => dropClosedQuestion(tx, T + 2, id, nonceOf(9))), true);
    assert.deepEqual({ ...db.get('SELECT sent_at, dropped_at, drop_reason FROM outbox WHERE id = ?', BigInt(id)) }, { sent_at: null, dropped_at: BigInt(T + 2), drop_reason: 'overflow' });
    assert.equal(nextToSend(db, T + 2), null);
    storageError(() => db.transaction((tx) => dropClosedQuestion(tx, T + 3, id, nonceOf(9))), 'row-count');
    const other = await asked();
    other.db.transaction((tx) => {
      markSent(tx, T + 1, other.id);
      supersedeConfirmations(tx, T + 1);
    });
    storageError(() => other.db.transaction((tx) => dropClosedQuestion(tx, T + 2, other.id, nonceOf(9))), 'row-count');
  });
});
