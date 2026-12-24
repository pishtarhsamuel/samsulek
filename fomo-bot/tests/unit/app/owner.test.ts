// The owner's handler (ENGINE_DESIGN s.7, s.17 8h, s.22.2, s.22.4, s.28.2, s.31; step 8h part 2): a checked update from the
// paired owner in, one reply queued in the outbox (the formatter's text, or the withheld text), and for a press the query
// id to answer. Read-only commands read and reply; /set, /rollback and /resume open a confirmation (a nonce from the Rng,
// bound to the owner's chat and one action, 60 s) whose reply carries the two buttons; a press uses it in its own
// transaction first, then runs exactly the stored action through app/owner-tx.ts as 'owner-telegram'; /cancel runs at
// once; 3 confirmed actions per 10 minutes, beyond: slow down, nothing done. Nothing here can clear KILL, lift another
// halt, confirm a held jump, change a mode or move money: those commands do not exist (unknown). Every command leaves an
// `owner` decision line. Never throws. Written before src/app/owner.ts.
// Step 3j (PHASE3_DESIGN s.23.3): the handler takes only the very objects checkOwner made; anything else is refused before
// it is read, as a bug. Written before that code. Readings:
// - R482: s.23.3 does not say whether a refused value leaves an `owner` decision line. Either passes here; a line, if any,
//   holds nothing of the value and names no command.
// - R483: "nothing of `u` is read" includes `in`, its keys and its prototype: no trap of a proxy runs, not only no getter.
// - R484: refused also means no nonce is drawn; two refusals are two faults (the fault sink's own rules say how often the
//   owner hears of them).
// Step 3k-2 (s.24.19): the stop commands exist now (tests/unit/app/owner-stop.test.ts); a refused update also raises the
// alert `owner-update-refused` (fatal); an update checked for another owner is refused before it is read. Reading:
// - R514: the two alerts of a refusal ("as today, and the alert") may come in either order.
// Step 3k-5a (s.24.23, C144): /status names the owner's orders that still run. Written before that code. Readings:
// - R604: /status counts a position as given up from its ten tries alone; the exit loop (3k-5b) also waits for an order in
//   flight. T1 lets no eleventh one start, so the two can differ only between a sale's T2 and its T3.
// - R605: the orders stand oldest first, as activeOrders gives them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { OWNER_RULES, handleOwnerUpdate, type OwnerHandlerDeps } from '../../../src/app/owner.ts';
import { createEntryLatch, type Fault, type FaultSite } from '../../../src/app/faults.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { checkOwner, pairClaimOf, pairCodeHash, type OwnerUpdate } from '../../../src/telegram/auth.ts';
import type { DecodedUpdate } from '../../../src/telegram/updates.ts';
import { claimPairing } from '../../../src/storage/repo-telegram.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { readConfigHistory } from '../../../src/storage/repo-config.ts';
import { addBan, readFlags, readHalts, setHalt } from '../../../src/storage/repo-flags.ts';
import { setStrategyMode } from '../../../src/storage/repo-owner.ts';
import { messageTextProblem } from '../../../src/core/redact.ts';
import { StorageError, type Db } from '../../../src/storage/sqlite.ts';
import { dump } from '../storage/helpers.ts';
import { exitOrder, landBuy } from '../storage/landed-buy.ts';
import { confirmed, insert, move, overDb, position, positionOf, question, type SqlWorld } from '../storage/requests-world.ts';
import { finishRequest } from '../../../src/storage/repo-requests.ts';
import { OR as EOR, PS as EPS, buy, mintOf, sell, write as ewrite } from '../storage/explain-world.ts';
import { dayWorld, type DayWorld } from './day-world.ts';
import { openPosition } from './tx-world.ts';
import { T } from './world.ts';

const OWNER = 4_242n;
const CODE = 'abcdefgh2345';
const MINT = 'So11111111111111111111111111111111111111112';
const POSITION = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
const ORDER = (n: number): string => `or_${n.toString(16).padStart(32, '0')}`;
const nonceOf = (n: number): string => `cf_${n.toString(16).padStart(32, '0')}`;

interface OwnerWorld extends DayWorld {
  readonly lines: DecisionInput[];
  readonly handler: OwnerHandlerDeps;
  down: boolean;
  nonces: number;
}

function ownerWorld(): OwnerWorld {
  const w = dayWorld();
  w.db.transaction((tx) => newPairingCode(tx, T - 2_000, pairCodeHash(CODE)));
  const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: `/pair ${CODE}`, foreign: false });
  assert.ok(claim.ok);
  assert.equal(w.db.transaction((tx) => claimPairing(tx, T - 1_000, claim.claim)).kind, 'paired');
  const lines: DecisionInput[] = [];
  const o = { ...w, lines, down: false, nonces: 0 } as OwnerWorld;
  const handler: OwnerHandlerDeps = Object.freeze({
    db: w.db,
    clock: w.clock,
    latch: w.latch,
    faults: w.deps.faults,
    alerts: w.alerts,
    anchors: w.anchors,
    ids: { nonceId: () => nonceOf((o.nonces += 1)) },
    decisions: { write: (ls: readonly DecisionInput[]) => void lines.push(...ls), stubs: () => Object.freeze({ fill: 2 }) },
    memory: { telegramDown: () => o.down, facts: () => ({ breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 }) },
  });
  return Object.assign(o, { handler });
}

const textOf = (text: string): OwnerUpdate => {
  const u: DecodedUpdate = { kind: 'message', updateId: 5, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text, foreign: false };
  const c = checkOwner(u, OWNER);
  assert.ok(c.ok);
  return c.update;
};

const tapOf = (nonce: string, choice: 'c' | 'x' = 'c', queryId = 'q-1'): OwnerUpdate => {
  const u: DecodedUpdate = { kind: 'callback', updateId: 6, queryId, from: { id: OWNER, isBot: false }, chatId: OWNER, data: `${choice}:${nonce}` };
  const c = checkOwner(u, OWNER);
  assert.ok(c.ok);
  return c.update;
};

interface Sent {
  readonly kind: string;
  readonly code: string;
  readonly text: string;
  readonly nonce: string | null;
}

const outbox = (db: Db): Sent[] =>
  db.all('SELECT kind, code, text, confirm_nonce FROM outbox ORDER BY id').map((r) => ({ kind: String(r['kind']), code: String(r['code']), text: String(r['text']), nonce: r['confirm_nonce'] === null ? null : String(r['confirm_nonce']) }));
const lastReply = (db: Db): Sent => {
  const all = outbox(db);
  const last = all.at(-1);
  assert.ok(last !== undefined && last.kind === 'reply');
  assert.equal(messageTextProblem(last.text), null);
  return last;
};
const openConfirmations = (db: Db): number => Number(db.get('SELECT count(*) AS n FROM confirmations WHERE closed_at IS NULL')?.['n']);
const versions = (db: Db): number => readConfigHistory(db).length;
const audits = (db: Db): string[] => db.all('SELECT actor, action FROM audit_log ORDER BY id').map((r) => `${String(r['actor'])} ${String(r['action'])}`);

/** Everything but the outbox and the confirmations is as before. */
function onlyTelegramRows(db: Db, before: string): void {
  const strip = (s: string): string =>
    s
      .split('\n')
      .filter((l) => !/outbox|confirmations/.test(l))
      .join('\n');
  assert.equal(strip(dump(db)), strip(before));
}

const run = (w: OwnerWorld, u: OwnerUpdate): ReturnType<typeof handleOwnerUpdate> => handleOwnerUpdate(w.handler, OWNER, u);

describe('the read-only commands: read, reply, nothing else written', () => {
  it('each queues exactly one reply with the formatter\'s text, writes nothing else, leaves an owner line, and answers no query', () => {
    const w = ownerWorld();
    openPosition(w.db, POSITION(1), MINT);
    const cases: [string, RegExp][] = [
      ['/help', /Commands/],
      ['/start', /Commands/],
      ['/status', /Status \(paper\)/],
      ['/positions', new RegExp(POSITION(1))],
      ['/pnl', /PnL/],
      ['/limits', /risk\.entriesPerDay 8/],
      ['/strategies', /crowdflow: off/],
      ['/trades', /No trades yet/],
      ['/trades 10', /No trades yet/],
    ];
    for (const [text, expected] of cases) {
      const before = dump(w.db);
      const out = run(w, textOf(text));
      assert.deepEqual(out, { code: 'ok', answerQuery: null }, text);
      onlyTelegramRows(w.db, before);
      const reply = lastReply(w.db);
      assert.match(reply.text, expected, text);
      assert.equal(reply.nonce, null);
    }
    assert.equal(outbox(w.db).length, cases.length);
    assert.equal(w.lines.length, cases.length);
    assert.ok(w.lines.every((l) => l.kind === 'owner' && l.codes[1] === 'ok'));
    assert.deepEqual(w.lines[0]?.codes, ['cmd:help', 'ok']);
  });

  it('/strategies shows a strategy pause or off in force by its own kind; /limits shows the risk, exit and paper values only; /pnl the book\'s sums', () => {
    const w = ownerWorld();
    w.db.transaction((tx) => {
      addBan(tx, { kind: 'strategy-pause', key: 'momentum', until: T + 3_600_000, reason: 'owner', at: T });
      addBan(tx, { kind: 'strategy-off', key: 'launch', until: T + 3_600_000, reason: 'owner', at: T });
    });
    run(w, textOf('/strategies'));
    const s = lastReply(w.db).text;
    assert.match(s, /momentum: off \(paused\)\n/);
    assert.match(s, /launch: off \(switched off\)$/);
    assert.match(s, /crowdflow: off\n/);
    run(w, textOf('/limits'));
    const l = lastReply(w.db).text;
    assert.ok(l.includes('risk.entriesPerDay 8') && l.includes('exits.trailBps') && l.includes('paper.pFailBps') && !l.includes('crowdflow.') && !l.includes('momentum.'));
    buy(w.db, 1);
    buy(w.db, 2);
    // position 2 closed with a basis left (rent that never came back, say): realized, not held
    ewrite(w.db, "UPDATE positions SET status = 'closed', closed_at = ?, token_units = '0', updated_at = ? WHERE id = ?", BigInt(T), BigInt(T), EPS(2));
    run(w, textOf('/pnl'));
    const p = lastReply(w.db).text;
    for (const part of ['Paper SOL: 0.55', 'held at cost 0.050625\n', 'venue 0.00125', 'network 0.00013', 'Realized: 0 ']) {
      assert.ok(p.includes(part), part);
    }
    // a live position is not paper's (none can exist before Phase 8; the count is paper's all the same)
    ewrite(w.db, "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'crowdflow', 'live', 'opening', ?, '50000000', '400000', ?)", EPS(7), mintOf(7), BigInt(T), BigInt(T));
    run(w, textOf('/status'));
    assert.match(lastReply(w.db).text, /Positions: 1 active/);
  });

  it('/status shows the flags, the latch, Telegram down and the stub counts per kind from the writer (S13)', () => {
    const w = ownerWorld();
    w.db.transaction((tx) => setHalt(tx, 'peak-halt:paper', T));
    w.latch.set('decision-log');
    w.down = true;
    run(w, textOf('/status'));
    const t = lastReply(w.db).text;
    for (const part of ['peak-halt:paper', 'decision-log', 'Telegram down: yes', 'fill 2', 'Paper SOL: 0.55', 'of 8']) {
      assert.ok(t.includes(part), part);
    }
  });

  describe("/status: the owner's orders that still run (C144, step 3k-5a, PHASE3_DESIGN s.24.23)", () => {
    const orderWorld = (): { readonly w: OwnerWorld; readonly rows: SqlWorld } => {
      const w = ownerWorld();
      return { w, rows: overDb(w.db) };
    };
    const bought = (w: OwnerWorld, n: number, openedAt = T - 60_000): string => {
      const id = positionOf(n);
      landBuy(w.db, { id, mint: mintOf(n), pool: 'PoolA', openedAt });
      return id;
    };
    const lost = (w: OwnerWorld, id: string, n: number, request: number, status: 'failed' | 'landed' = 'failed'): void => {
      for (let i = 0; i < n; i += 1) {
        exitOrder(w.db, { positionId: id, pool: 'PoolA', venue: 'pumpswap', status, units: 1_000n, at: T - 30_000, inputs: { ownerRequest: request } });
      }
    };
    /** The line under KILL, or null when there is none. */
    const line = (w: OwnerWorld): string | null => {
      assert.equal(run(w, textOf('/status')).code, 'ok');
      const lines = lastReply(w.db).text.split('\n');
      const at = lines.findIndex((l) => l.startsWith('Selling by your order'));
      assert.ok(at === -1 || (at === 2 && lines[1]?.startsWith('KILL: ')), lines.join(' / '));
      return at === -1 ? null : (lines[at] ?? null);
    };

    it('no line without one: no request at all, a question, a kill, an order that ended (P: every request)', () => {
      const { w, rows } = orderWorld();
      bought(w, 1);
      assert.equal(line(w), null);
      confirmed(rows, 1, 'kill');
      confirmed(rows, 2, 'panic');
      w.db.transaction((tx) => finishRequest(tx, T + 2_000, 2, 'done'));
      insert(rows, question(3, 'panic'));
      assert.equal(line(w), null);
    });

    it('a /panic: how many it covers are left, one still being bought among them; not one bought after it, closed, or live (P: every position; P: open ones only)', () => {
      const { w, rows } = orderWorld();
      bought(w, 1);
      position(rows, 3, 'opening');
      position(rows, 4, 'open', T + 1_001); // one millisecond after the button
      position(rows, 5, 'closed');
      position(rows, 6, 'opening', T - 5_000, 'live');
      confirmed(rows, 1, 'panic');
      assert.equal(line(w), 'Selling by your order: /panic (2 left)');
      move(rows, 1, 'closed');
      assert.equal(line(w), 'Selling by your order: /panic (1 left)');
    });

    it('one that had its ten orders gave up, at ten and not at nine; a landing since gives it back (P: at nine; P: another request\'s orders counted)', () => {
      const { w, rows } = orderWorld();
      const [a, b] = [bought(w, 1), bought(w, 2)];
      bought(w, 3);
      confirmed(rows, 1, 'panic');
      lost(w, a, 9, 1);
      lost(w, b, 10, 2);
      assert.equal(line(w), 'Selling by your order: /panic (3 left)');
      lost(w, a, 1, 1);
      assert.equal(line(w), 'Selling by your order: /panic (2 left, 1 gave up)');
      lost(w, a, 1, 1, 'landed');
      assert.equal(line(w), 'Selling by your order: /panic (3 left)');
    });

    it('a /panic and three /sell, one of which gave up: each by its own request, oldest first (R605; P: the count of the position)', () => {
      const { w, rows } = orderWorld();
      const ids = [1, 2, 3].map((n) => bought(w, n));
      confirmed(rows, 1, 'panic');
      ids.forEach((id, i) => confirmed(rows, i + 2, 'sell', { position_id: id }));
      lost(w, ids[1] ?? '', 10, 3); // the /sell of position 2; the /panic of the same position goes on
      const got = line(w) ?? '';
      const rest = got.replace(/ \([^()]*gave up\)(?=, \/sell ps_0*3$)/, '');
      assert.notEqual(rest, got, got);
      assert.equal(rest, `Selling by your order: /panic (3 left), /sell ${ids[0]}, /sell ${ids[1]}, /sell ${ids[2]}`);
    });

    it('all of it is read in the one transaction of /status (P: a second read beside it)', () => {
      const { w, rows } = orderWorld();
      bought(w, 1);
      confirmed(rows, 1, 'panic');
      let transactions = 0;
      const beside = (): never => {
        throw new Error('read outside the transaction');
      };
      const db = { ...w.db, get: beside, all: beside, transaction: (fn: Parameters<Db['transaction']>[0]) => ((transactions += 1), w.db.transaction(fn)) } as unknown as Db;
      assert.deepEqual(handleOwnerUpdate({ ...w.handler, db }, OWNER, textOf('/status')), { code: 'ok', answerQuery: null });
      assert.match(lastReply(w.db).text, /\/panic \(1 left\)/);
      assert.equal(transactions, 2, 'the view, then the reply');
    });
  });

  it('/why: an unknown order or position says so; a position shows its summary', () => {
    const w = ownerWorld();
    assert.deepEqual(run(w, textOf(`/why ${ORDER(1)}`)), { code: 'not-found', answerQuery: null });
    assert.match(lastReply(w.db).text, /No such order/);
    run(w, textOf(`/why ${POSITION(9)}`));
    assert.match(lastReply(w.db).text, /No such position/);
    openPosition(w.db, POSITION(2), MINT);
    assert.equal(run(w, textOf(`/why ${POSITION(2)}`)).code, 'ok');
    assert.match(lastReply(w.db).text, new RegExp(`Position ${POSITION(2)} So11\\.\\.1112 momentum open`));
  });

  it('/why of an order: the whole trade in one message, never its seed; of a position: its orders, newest first; past 60 orders the rest are counted', () => {
    const w = ownerWorld();
    buy(w.db, 1);
    const exit = sell(w.db, 1);
    assert.equal(run(w, textOf(`/why ${EOR(1)}`)).code, 'ok');
    const t = lastReply(w.db).text;
    for (const part of [EOR(1), EPS(1), 'buy landed', 'rolled-fail', 'flow-up', 'buyers=12', 'per-trade', `${mintOf(1).slice(0, 4)}..`]) {
      assert.ok(t.includes(part), part);
    }
    assert.ok(!t.includes('sd_') && !t.includes(mintOf(1)), 'never the seed, never the whole mint');
    assert.equal(run(w, textOf(`/why ${EPS(1)}`)).code, 'ok');
    const p = lastReply(w.db).text;
    assert.ok(p.indexOf(exit) > 0 && p.indexOf(exit) < p.indexOf(EOR(1)), 'newest first');
    let last = exit;
    for (let k = 1; k <= 62; k += 1) {
      // one order in flight per position: the one before ends failed
      ewrite(w.db, "UPDATE orders SET status = 'submitted' WHERE id = ?", last);
      ewrite(w.db, "UPDATE orders SET status = 'failed' WHERE id = ?", last);
      last = sell(w.db, 1, k);
    }
    run(w, textOf(`/why ${EPS(1)}`));
    const many = lastReply(w.db).text;
    assert.match(many, /Orders \(64,/);
    const shown = (many.match(/or_/g) ?? []).length;
    assert.equal(Number(/\((\d+) earlier\)/.exec(many)?.[1]) + shown, 64, 'every order is shown or counted');
  });

  it('a text the formatter withholds (a stored mint that is no address) queues the withheld text and a bug alert; nothing latches', () => {
    const w = ownerWorld();
    openPosition(w.db, POSITION(3), 'MintA');
    assert.deepEqual(run(w, textOf('/positions')), { code: 'withheld', answerQuery: null });
    assert.equal(lastReply(w.db).text, 'reply positions (text withheld)');
    assert.deepEqual(w.alerts.codes(), ['telegram-text-withheld']);
    assert.equal(w.alerts.seen[0]?.severity, 'bug');
    assert.deepEqual(w.latch.blocked(), []);
  });
});

describe('refused and unknown commands: a usage reply, nothing done', () => {
  it('s.7\'s never-possible commands do not exist: /golive, /paper, /off, /withdraw, /pair, /unpause and the clearing of KILL are unknown and change nothing', () => {
    const w = ownerWorld();
    for (const text of ['/golive momentum', '/paper momentum', '/off momentum', '/withdraw all', `/pair ${CODE}`, '/clearkill', '/unkill', '/unpause', '/resetHalt', 'hello']) {
      const before = dump(w.db);
      const out = run(w, textOf(text));
      assert.ok(out.code === 'refused:unknown' || out.code === 'refused:not-a-command', text);
      onlyTelegramRows(w.db, before);
      assert.match(lastReply(w.db).text, /Unknown command/);
    }
    assert.equal(readFlags(w.db).kill, null);
    assert.equal(readFlags(w.db).pausedAt, null);
  });

  it('bad arguments: the command\'s usage; an unknown tunable is refused before any confirmation', () => {
    const w = ownerWorld();
    assert.equal(run(w, textOf('/trades 11')).code, 'refused:bad-args');
    assert.match(lastReply(w.db).text, /Usage: \/trades/);
    assert.equal(run(w, textOf('/set risk.noSuchThing 5')).code, 'refused:unknown-parameter');
    assert.match(lastReply(w.db).text, /unknown-parameter/);
    assert.equal(openConfirmations(w.db), 0);
    assert.equal(w.nonces, 0, 'no nonce is drawn for a refused command');
  });
});

describe('/set, /rollback and /resume through a confirmation (s.7, s.31)', () => {
  it('/set opens one confirmation for the owner and this action, and its reply carries the nonce for the buttons; nothing applies yet', () => {
    const w = ownerWorld();
    const before = versions(w.db);
    assert.deepEqual(run(w, textOf('/set risk.entriesPerDay 4')), { code: 'confirm-open', answerQuery: null });
    const reply = lastReply(w.db);
    assert.equal(reply.nonce, nonceOf(1));
    assert.match(reply.text, /Set risk\.entriesPerDay from 8 to 4\?/);
    assert.ok(!reply.text.includes('cf_'), 'the nonce is in the buttons only, never the text');
    const row = w.db.get('SELECT nonce, chat_id, action, path, value FROM confirmations');
    assert.deepEqual({ ...row }, { nonce: nonceOf(1), chat_id: OWNER, action: 'set', path: 'risk.entriesPerDay', value: '4' });
    assert.equal(versions(w.db), before);
    assert.deepEqual(w.lines.at(-1)?.codes, ['cmd:set', 'confirm-open', 'path:risk.entriesperday']);
  });

  it('Confirm runs exactly the stored action as owner-telegram, once; the reply says what applied; the press is answered', () => {
    const w = ownerWorld();
    run(w, textOf('/set risk.entriesPerDay 4'));
    w.clock.advance(10_000);
    const out = run(w, tapOf(nonceOf(1), 'c', 'query-7'));
    assert.deepEqual(out, { code: 'done', answerQuery: 'query-7' });
    assert.equal(versions(w.db), 2);
    assert.equal(audits(w.db).at(-1), 'owner-telegram owner:set');
    assert.match(lastReply(w.db).text, /risk\.entriesPerDay 8 -> 4/);
    assert.equal(outbox(w.db).at(-1)?.code, 'set', 'the reply is the action\'s');
    assert.deepEqual(w.lines.at(-1)?.codes, ['cmd:set', 'done', 'path:risk.entriesperday']);
    assert.deepEqual(w.lines.at(-1)?.nums, { value: 4n });
    // the same press again: the confirmation is used; nothing applies twice
    const again = run(w, tapOf(nonceOf(1), 'c', 'query-8'));
    assert.deepEqual(again, { code: 'tap:unknown', answerQuery: 'query-8' });
    assert.equal(versions(w.db), 2);
    assert.match(lastReply(w.db).text, /send the command again/);
  });

  it('Cancel closes it and changes nothing; a press after 60 s is expired and changes nothing', () => {
    const w = ownerWorld();
    run(w, textOf('/set risk.entriesPerDay 4'));
    assert.deepEqual(run(w, tapOf(nonceOf(1), 'x')), { code: 'tap:cancelled', answerQuery: 'q-1' });
    assert.match(lastReply(w.db).text, /Cancelled/);
    run(w, textOf('/set risk.entriesPerDay 5'));
    w.clock.advance(60_000);
    assert.deepEqual(run(w, tapOf(nonceOf(2))), { code: 'tap:expired', answerQuery: 'q-1' });
    assert.equal(versions(w.db), 1);
    assert.match(lastReply(w.db).text, /send the command again/);
  });

  it('a new command that needs a press supersedes the open one: the old button no longer works', () => {
    const w = ownerWorld();
    run(w, textOf('/set risk.entriesPerDay 4'));
    run(w, textOf('/set risk.entriesPerDay 5'));
    assert.equal(openConfirmations(w.db), 1);
    assert.equal(run(w, tapOf(nonceOf(1))).code, 'tap:unknown');
    assert.equal(run(w, tapOf(nonceOf(2))).code, 'done');
    assert.match(lastReply(w.db).text, /8 -> 5/);
  });

  it('/rollback after a /set: confirm, then the version before; /resume peak without the halt: refused, nothing changed', () => {
    const w = ownerWorld();
    run(w, textOf('/set risk.entriesPerDay 4'));
    run(w, tapOf(nonceOf(1)));
    assert.equal(run(w, textOf('/rollback')).code, 'confirm-open');
    assert.match(lastReply(w.db).text, /Roll back/);
    assert.equal(run(w, tapOf(nonceOf(2))).code, 'done');
    assert.equal(audits(w.db).at(-1), 'owner-telegram owner:rollback');
    assert.match(lastReply(w.db).text, /risk\.entriesPerDay 4 -> 8/);
    assert.equal(run(w, textOf('/resume peak')).code, 'confirm-open');
    assert.equal(run(w, tapOf(nonceOf(3))).code, 'refused:not-halted');
    assert.match(lastReply(w.db).text, /not set/);
  });

  it('/resume streak lifts the two-daily-stops halt as owner-telegram; the peak halt with no fresh money check is refused', () => {
    const w = ownerWorld();
    w.db.transaction((tx) => {
      setHalt(tx, 'daily-stop-twice:paper', T);
      setHalt(tx, 'peak-halt:paper', T);
    });
    run(w, textOf('/resume streak'));
    assert.equal(run(w, tapOf(nonceOf(1))).code, 'resumed');
    assert.deepEqual(readHalts(w.db).map((h) => h.reason), ['peak-halt:paper']);
    assert.equal(audits(w.db).at(-1), 'owner-telegram owner:resume-streak');
    run(w, textOf('/resume peak'));
    assert.equal(run(w, tapOf(nonceOf(2))).code, 'refused:equity-unknown');
    assert.deepEqual(readHalts(w.db).map((h) => h.reason), ['peak-halt:paper']);
  });

  it('/cancel runs at once (no confirmation): with nothing waiting it is refused', () => {
    const w = ownerWorld();
    assert.equal(run(w, textOf('/cancel risk.entriesPerDay')).code, 'refused:nothing-to-cancel');
    assert.equal(openConfirmations(w.db), 0);
    assert.match(lastReply(w.db).text, /\/cancel refused/);
  });

  it('/cancel drops a waiting loosening (one waits while a strategy is live)', () => {
    const w = ownerWorld();
    w.db.transaction((tx) => {
      setStrategyMode(tx, T, 'owner-telegram', 'momentum', 'paper');
      setStrategyMode(tx, T, 'owner-telegram', 'momentum', 'live');
    });
    run(w, textOf('/set risk.entriesPerDay 12'));
    assert.equal(run(w, tapOf(nonceOf(1))).code, 'done');
    assert.match(lastReply(w.db).text, /Waits: risk\.entriesPerDay -> 12 in 24h/);
    assert.equal(run(w, textOf('/cancel risk.entriesPerDay')).code, 'done');
    assert.match(lastReply(w.db).text, /Cancelled: risk\.entriesPerDay/);
  });
});

describe('the rate of confirmed actions (s.7: 3 per 10 minutes)', () => {
  it('after 3 confirmed in 10 minutes, a 4th command is slowed down before any confirmation; the window then passes', () => {
    const w = ownerWorld();
    assert.equal(OWNER_RULES.confirmedPerWindow, 3);
    assert.equal(OWNER_RULES.confirmedWindowMs, 600_000);
    for (const v of [4, 5, 6]) {
      run(w, textOf(`/set risk.entriesPerDay ${v}`));
      assert.equal(run(w, tapOf(nonceOf(w.nonces))).code, 'done');
      w.clock.advance(1_000);
    }
    assert.equal(run(w, textOf('/set risk.entriesPerDay 7')).code, 'slow-down');
    assert.match(lastReply(w.db).text, /Slow down/);
    assert.equal(openConfirmations(w.db), 0);
    w.clock.advance(600_000);
    assert.equal(run(w, textOf('/set risk.entriesPerDay 7')).code, 'confirm-open', 'the window has passed');
  });

  it('the check at the command is enough: one confirmation is open at a time, so the count cannot grow before its press', () => {
    const w = ownerWorld();
    for (const v of [4, 5]) {
      run(w, textOf(`/set risk.entriesPerDay ${v}`));
      run(w, tapOf(nonceOf(w.nonces)));
    }
    run(w, textOf('/set risk.entriesPerDay 6')); // opened with 2 confirmed
    run(w, textOf('/rollback')); // supersedes it
    assert.equal(openConfirmations(w.db), 1);
    assert.equal(run(w, tapOf(nonceOf(3))).code, 'tap:unknown');
    assert.equal(run(w, tapOf(nonceOf(4))).code, 'done', 'the 3rd confirmed');
    assert.equal(run(w, textOf('/set risk.entriesPerDay 6')).code, 'slow-down');
  });
});

describe('never throws; faults are reported, never escalated past the owner\'s site', () => {
  it('a broken nonce source: an error reply, no confirmation; a closed database: an error code, no throw', () => {
    const w = ownerWorld();
    const broken: OwnerHandlerDeps = {
      ...w.handler,
      ids: {
        nonceId: () => {
          throw new Error('rng broken');
        },
      },
    };
    const out = handleOwnerUpdate(broken, OWNER, textOf('/set risk.entriesPerDay 4'));
    assert.equal(out.answerQuery, null);
    assert.match(out.code, /^error:/);
    assert.equal(openConfirmations(w.db), 0);
    assert.match(lastReply(w.db).text, /failed/);
    w.db.close();
    assert.doesNotThrow(() => {
      const closed = handleOwnerUpdate(w.handler, OWNER, textOf('/status'));
      assert.match(closed.code, /^error:/);
      const tap = handleOwnerUpdate(w.handler, OWNER, tapOf(nonceOf(1), 'c', 'q-9'));
      assert.deepEqual([tap.answerQuery, /^error:/.test(tap.code)], ['q-9', true], 'a press is answered whatever happened');
    });
    assert.ok(w.latch.blocked().includes('storage'), 'the faults are reported: a closed database is a storage fault, which the fault sink latches');
  });

  it('a withheld text that cannot be queued is reported as a fault, never thrown', () => {
    const w = ownerWorld();
    openPosition(w.db, POSITION(3), 'MintA');
    let n = 0;
    const real = w.db;
    const db: Db = {
      file: real.file,
      readOnly: false,
      get: (sql, ...p) => real.get(sql, ...p),
      all: (sql, ...p) => real.all(sql, ...p),
      close: () => real.close(),
      settings: () => real.settings(),
      quickCheck: () => real.quickCheck(),
      foreignKeyCheck: () => real.foreignKeyCheck(),
      vacuumInto: (f) => real.vacuumInto(f),
      transaction: (fn) => {
        n += 1;
        if (n === 2) {
          throw new StorageError('io', 'injected by the test');
        }
        return real.transaction(fn);
      },
    } as Db;
    const out = handleOwnerUpdate({ ...w.handler, db }, OWNER, textOf('/positions'));
    assert.equal(out.code, 'error:storage-io');
    assert.ok(w.alerts.codes().includes('telegram-text-withheld'));
    assert.match(lastReply(real).text, /\/positions failed/);
  });

  it('a decision writer that throws does not stop the reply', () => {
    const w = ownerWorld();
    const deps: OwnerHandlerDeps = {
      ...w.handler,
      decisions: {
        write: () => {
          throw new Error('log');
        },
        stubs: () => ({}),
      },
    };
    assert.equal(handleOwnerUpdate(deps, OWNER, textOf('/help')).code, 'ok');
    assert.match(lastReply(w.db).text, /Commands/);
  });

  it('an update checked against another id than the paired one opens nothing (the store binds the confirmation to the paired owner)', () => {
    const w = ownerWorld();
    const other = 999n;
    const u = checkOwner({ kind: 'message', updateId: 5, chatId: other, privateChat: true, from: { id: other, isBot: false }, text: '/set risk.entriesPerDay 4', foreign: false }, other);
    assert.ok(u.ok);
    const out = handleOwnerUpdate(w.handler, other, u.update);
    assert.match(out.code, /^error:/);
    assert.equal(openConfirmations(w.db), 0);
  });

  it('the latch is the engine\'s: the handler never sets it for a refused, slowed or withheld command', () => {
    const w = ownerWorld();
    run(w, textOf('/nope'));
    run(w, textOf('/trades 99'));
    assert.deepEqual(w.latch.blocked(), []);
    assert.deepEqual(createEntryLatch().blocked(), []);
  });
});

describe('only an update the owner check made (PHASE3_DESIGN s.23.3): anything else is refused unread, as a bug', () => {
  const REFUSED = Object.freeze({ code: 'error:unexpected', answerQuery: null });
  const SET = '/set risk.entriesPerDay 4';

  interface ForgeWorld extends OwnerWorld {
    /** What reached the fault sink, in order. */
    readonly reports: { readonly site: FaultSite; readonly fault: Fault }[];
  }

  /** The world with its fault reports kept, and an open confirmation (nonce 1) that the forged taps go for. */
  function forgeWorld(): ForgeWorld {
    const w = ownerWorld();
    const sink = w.handler.faults;
    const reports: ForgeWorld['reports'] = [];
    const faults = {
      report: (site: FaultSite, fault: Fault): void => {
        reports.push({ site, fault });
        sink.report(site, fault);
      },
    };
    const world = Object.assign(w, { handler: Object.freeze({ ...w.handler, faults }), reports });
    assert.equal(run(world, textOf(SET)).code, 'confirm-open');
    world.lines.length = 0;
    return world;
  }

  /** Handed over past the types, as a bug or a cast would. */
  const forge = (w: OwnerWorld, v: unknown): ReturnType<typeof handleOwnerUpdate> => handleOwnerUpdate(w.handler, OWNER, v as OwnerUpdate);

  /** The value is refused: one fault at the owner's site, one alert, the latch, and not one row, nonce or word of it. */
  function refused(what: string, v: unknown): void {
    const w = forgeWorld();
    const before = dump(w.db);
    const out = forge(w, v);
    assert.deepEqual(out, REFUSED, what);
    assert.ok(Object.isFrozen(out), what);
    assert.equal(dump(w.db), before, `${what}: no row of any table, no reply`);
    assert.equal(w.nonces, 1, `${what}: no nonce drawn`);
    assert.deepEqual(w.reports.map((r) => [r.site, r.fault.code, r.fault.scope, r.fault.bug]), [['owner', 'error:unexpected', 'latch', true]], what);
    const raised = [...w.alerts.seen].sort((a, b) => (a.code < b.code ? -1 : 1));
    assert.deepEqual(raised, [{ code: 'error:unexpected', severity: 'bug', codes: ['owner'] }, { code: 'owner-update-refused', severity: 'fatal' }], `${what}: the bug, and what it means for the owner (R514)`);
    assert.deepEqual(w.latch.blocked(), ['bug'], `${what}: entries latched`);
    const said = JSON.stringify(w.lines, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
    assert.ok(!/entriesperday|q-forged|cf_|cmd:(?:set|tap|help)/i.test(said), `${what}: ${said}`);
    // the open confirmation is untouched: the owner's real press still works
    assert.equal(openConfirmations(w.db), 1, what);
    assert.deepEqual(run(w, tapOf(nonceOf(1), 'c', 'q-real')), { code: 'done', answerQuery: 'q-real' }, what);
    w.db.close();
  }

  const text = (): OwnerUpdate => textOf('/set risk.entriesPerDay 5');
  const tap = (): OwnerUpdate => tapOf(nonceOf(1), 'c', 'q-forged');

  it('a made text and a made tap, copied in any way: refused', () => {
    for (const [what, make] of [
      ['a text', text],
      ['a tap', tap],
    ] as const) {
      refused(`${what}, spread`, { ...make() });
      refused(`${what}, spread and frozen`, Object.freeze({ ...make() }));
      refused(`${what}, cloned`, structuredClone(make()));
      refused(`${what}, as a prototype`, Object.create(make()));
      refused(`${what}, behind a proxy`, new Proxy(make(), {}));
    }
  });

  it('the same shapes made by hand, a claim, the result of the check, a decoded update, a primitive, nothing: refused', () => {
    const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: `/pair ${CODE}`, foreign: false });
    assert.ok(claim.ok);
    const decoded: DecodedUpdate = { kind: 'message', updateId: 5, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: '/set risk.entriesPerDay 5', foreign: false };
    const cases: readonly (readonly [string, unknown])[] = [
      ['a text by hand', Object.freeze({ kind: 'text', text: '/set risk.entriesPerDay 5' })],
      ['a harmless text by hand', { kind: 'text', text: '/help' }],
      ['a tap by hand', Object.freeze({ kind: 'tap', queryId: 'q-forged', choice: 'confirm', nonce: nonceOf(1) })],
      ['a cancel by hand', { kind: 'tap', queryId: 'q-forged', choice: 'cancel', nonce: nonceOf(1) }],
      ['a pairing claim', claim.claim],
      ['the result of the check', checkOwner(decoded, OWNER)],
      ['a drop', checkOwner(decoded, 999n)],
      ['a decoded update', decoded],
      ['an object with nothing', {}],
      ['null', null],
      ['undefined', undefined],
      ['a string', '/help'],
      ['a number', 7],
      ['a symbol', Symbol('u')],
    ];
    for (const [what, v] of cases) {
      refused(what, v);
    }
  });

  it('nothing of it is read: no getter and no trap of a proxy runs, around a look-alike or a made one (R483)', () => {
    for (const make of [text, tap]) {
      let reads = 0;
      const watched = {};
      for (const [key, value] of Object.entries(make())) {
        Object.defineProperty(watched, key, {
          enumerable: true,
          get: (): unknown => {
            reads += 1;
            return value;
          },
        });
      }
      refused('a look-alike of getters', watched);
      assert.equal(reads, 0);
      assert.equal(Object.keys({ ...watched }).length, reads, 'the control: a read is counted');
      assert.ok(reads > 0);

      let traps = 0;
      const hostile: ProxyHandler<object> = {};
      for (const trap of ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'isExtensible'] as const) {
        hostile[trap] = (): never => {
          traps += 1;
          throw new Error(`the ${trap} trap ran`);
        };
      }
      refused('a proxy whose every trap throws', new Proxy(make(), hostile));
      const gone = Proxy.revocable(make(), {});
      gone.revoke();
      refused('a revoked proxy', gone.proxy);
      assert.equal(traps, 0);
    }
  });

  it('it is the first thing asked: with the clock, the ids and the database broken the refusal is the same, and nothing throws', () => {
    const w = forgeWorld();
    const broken = (): never => {
      throw new Error('used before the update was known');
    };
    const handler: OwnerHandlerDeps = { ...w.handler, clock: { now: broken } as unknown as OwnerHandlerDeps['clock'], ids: { nonceId: broken } };
    w.db.close();
    for (const v of [{ ...text() }, { ...tap() }, null]) {
      assert.deepEqual(handleOwnerUpdate(handler, OWNER, v as unknown as OwnerUpdate), REFUSED);
    }
    assert.deepEqual(w.reports.map((r) => r.fault.code), ['error:unexpected', 'error:unexpected', 'error:unexpected'], 'one fault each and never a storage one: no transaction was tried');
  });

  it('whatever is handed over: refused, no throw, not one row changed (property)', () => {
    const w = forgeWorld();
    const before = dump(w.db);
    const shapes = fc.oneof(
      fc.anything(),
      fc.record({ kind: fc.constant('text'), text: fc.constantFrom('/help', '/rollback', SET, '/cancel risk.entriesPerDay') }),
      fc.record({ kind: fc.constant('tap'), queryId: fc.string(), choice: fc.constantFrom('confirm', 'cancel'), nonce: fc.constantFrom(nonceOf(1), nonceOf(2)) }),
    );
    fc.assert(
      fc.property(shapes, (v) => {
        assert.deepEqual(forge(w, v), REFUSED);
      }),
      { numRuns: 200 },
    );
    assert.equal(dump(w.db), before);
    assert.deepEqual([w.nonces, openConfirmations(w.db), versions(w.db)], [1, 1, 1]);
  });

  it('the made one beside it works as before: the text opens its confirmation, the tap runs it, and nothing is reported', () => {
    const w = forgeWorld();
    assert.deepEqual(run(w, text()), { code: 'confirm-open', answerQuery: null });
    assert.deepEqual(run(w, tapOf(nonceOf(2), 'c', 'q-2')), { code: 'done', answerQuery: 'q-2' });
    assert.match(lastReply(w.db).text, /risk\.entriesPerDay 8 -> 5/);
    assert.deepEqual([w.reports, w.alerts.seen, w.latch.blocked()], [[], [], []]);
  });
});
