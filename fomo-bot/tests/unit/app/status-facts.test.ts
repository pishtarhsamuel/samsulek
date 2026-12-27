// The facts of /status, /help's last sentence and "Nothing was stopped." (docs/PHASE3_DESIGN.md s.24.26, P257 and 4.2; step
// 3k-7b, tests 23 and 24; written before src/app/status-facts.ts). The longest view is in tests/unit/telegram/format.test.ts.
// Readings:
// - R689: the lines after today's, in the design's order and words: a list that is empty says `none`, as today's lists do.
// - R690: "each part throwing" is the part's one function; the fifth fact is a number handed in, so it can be null only.
// - R691: the word of a stop ends at a space or at the end of the text; `kill!` or `/kill@bot` are nobody's question here.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ExitLoopReport } from '../../../src/app/exit-loop.ts';
import { handleOwnerUpdate, type OwnerHandlerDeps } from '../../../src/app/owner.ts';
import type { RecordCounts } from '../../../src/app/records.ts';
import { statusFacts } from '../../../src/app/status-facts.ts';
import { MESSAGE_MAX_CHARS, messageTextProblem } from '../../../src/core/redact.ts';
import type { BreakerState } from '../../../src/risk/blocks.ts';
import { looksLikeStop, parseCommand } from '../../../src/telegram/commands.ts';
import { alertText, helpText, refusalText, statusText, type StatusFacts, type StatusView } from '../../../src/telegram/format.ts';
import { OWNER } from '../storage/requests-world.ts';
import { lastReply, paused, replies, requests, send, stopWorld, textOf, type StopWorld } from './owner-stop-world.ts';

const POSITION = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
type Parts = Parameters<typeof statusFacts>[0];
const open = (name: BreakerState['name'], venue: string | null = null): BreakerState => ({ name, scope: venue === null ? { kind: 'all' } : { kind: 'venue', venue }, until: null });
const parts = (more: Partial<Parts> = {}): Parts => ({
  breakers: { breakers: () => [open('RESOURCES'), open('VENUE_CHANGED', 'pumpswap'), open('VENUE_CHANGED', 'pump-curve'), open('TELEGRAM_DOWN')] },
  exits: { report: () => ({ cannotSell: [POSITION(1)] }) as unknown as ExitLoopReport },
  slots: { currentSlot: () => 1_000n },
  records: { counts: () => ({ verdicts: 90, paused: 1, slow: 2, impossible: 3, notLater: 4, failed: 70, noClock: 80 }) as unknown as RecordCounts },
  restarts: 5,
  ...more,
});
const FACTS: StatusFacts = {
  breakers: ['resources', 'venue-changed', 'telegram-down'],
  chainSeen: true,
  cannotSell: [POSITION(1)],
  records: { paused: 1, slow: 2, impossible: 3, notLater: 4 },
  restarts: 5,
};
const LINES = [
  'Buys stopped by: resources, venue-changed, telegram-down',
  'Chain seen: yes',
  `Cannot be sold now: ${POSITION(1)}`,
  'Records: paused 1, slow 2, impossible 3, late 4',
  'Starts in the 30 min before this one: 5',
];
const UNKNOWN = ['Buys stopped by: unknown', 'Chain seen: unknown', 'Cannot be sold now: unknown', 'Records: unknown', 'Starts in the 30 min before this one: unknown'];
const VIEW: StatusView = {
  kill: false, paused: false, orders: [], halts: [], latched: [], telegramDown: false, paperSol: 1n, positions: 0, entriesToday: 0, entriesPerDay: 8, configVersion: 1, pending: 0,
  outbox: { queued: 0, overflow: 0, rejected: 0 }, stubs: {}, facts: FACTS,
};
/** The last five lines of a /status, and how many stand before them. */
const tail = (text: string): readonly string[] => {
  assert.equal(messageTextProblem(text), null);
  return text.split('\n').slice(-5);
};

describe('app/status-facts.ts', () => {
  it('23: the five facts; a breaker open for two venues is named once', () => {
    assert.deepEqual(statusFacts(parts()), FACTS);
    assert.deepEqual(statusFacts(parts({ breakers: { breakers: () => [] }, slots: { currentSlot: () => null }, restarts: null })), { ...FACTS, breakers: [], chainSeen: false, restarts: null });
  });

  it('23: each part throwing alone: null, the rest right (P: one try for all)', () => {
    const boom = (): never => {
      throw new Error('gone');
    };
    const broken: readonly (readonly [Partial<Parts>, keyof StatusFacts])[] = [
      [{ breakers: { breakers: boom } }, 'breakers'],
      [{ slots: { currentSlot: boom } }, 'chainSeen'],
      [{ exits: { report: boom } }, 'cannotSell'],
      [{ records: { counts: boom } }, 'records'],
    ];
    for (const [part, fact] of broken) {
      assert.deepEqual(statusFacts(parts(part)), { ...FACTS, [fact]: null }, fact);
    }
    assert.deepEqual(statusFacts(parts(Object.assign({}, ...broken.map(([p]) => p)) as Partial<Parts>)), { breakers: null, chainSeen: null, cannotSell: null, records: null, restarts: 5 });
  });
});

describe('/status with the facts (telegram/format.ts)', () => {
  it("23: five lines after today's, word for word (R689)", () => {
    const text = statusText(VIEW);
    assert.deepEqual(tail(text), LINES);
    assert.equal(text.split('\n').at(-6), 'Log stubs: none', "today's lines stay first");
    assert.deepEqual(tail(statusText({ ...VIEW, facts: { breakers: [], chainSeen: false, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 } })), [
      'Buys stopped by: none', 'Chain seen: no', 'Cannot be sold now: none', 'Records: paused 0, slow 0, impossible 0, late 0', 'Starts in the 30 min before this one: 0',
    ]);
  });

  it('23: a fact nobody knows: unknown on its line, the rest right; all of them: five times unknown', () => {
    for (const [i, name] of (['breakers', 'chainSeen', 'cannotSell', 'records', 'restarts'] as const).entries()) {
      assert.deepEqual(tail(statusText({ ...VIEW, facts: { ...FACTS, [name]: null } })), LINES.map((l, k) => (k === i ? UNKNOWN[i] : l)), name);
    }
    assert.deepEqual(tail(statusText({ ...VIEW, facts: null })), UNKNOWN);
  });

  it('23: the positions that cannot be sold: at most 160 characters, then how many more', () => {
    const line = tail(statusText({ ...VIEW, facts: { ...FACTS, cannotSell: [1, 2, 3, 4, 5, 6].map(POSITION) } }))[2] ?? '';
    const shown = line.match(/ps_/g)?.length ?? 0;
    assert.ok(line.length <= 160 && shown >= 2 && line.endsWith(` +${6 - shown} more`), line);
  });

  it('23: through the handler: the facts of the memory; `facts` throwing: /status still answers, unknown five times', () => {
    const asked = (facts: () => StatusFacts): string => {
      const w = stopWorld();
      const handler: OwnerHandlerDeps = { ...w.handler, memory: { telegramDown: () => false, facts } };
      assert.equal(handleOwnerUpdate(handler, OWNER, textOf('/status')).code, 'ok');
      return lastReply(w).text;
    };
    assert.deepEqual(tail(asked(() => FACTS)), LINES);
    const broken = asked(() => {
      throw new Error('gone');
    });
    assert.deepEqual(tail(broken), UNKNOWN);
    assert.ok(broken.startsWith('Status (paper)\nKILL: off'));
  });
});

describe('what the owner reads when a stop did not run (4.2)', () => {
  const NOT_STOPPED = 'Nothing was stopped.';
  const STOPS = ['/Kill', 'kill', '/stop', ' STOP now', '/kill now', '/sell x', '/halt', 'PANIC', '/pause please', '  /Sell', 'halt the bot', '/kill '];
  const OTHERS = ['/status now', '/foo', 'stopwatch', '/stopwatch', 'please stop', '/set kill 1', 'killed', '/', 'x', '/why stop', '12'];

  it("24: /help's last line, and the text fits", () => {
    const text = helpText();
    assert.equal(messageTextProblem(text), null);
    assert.ok(text.length <= MESSAGE_MAX_CHARS, `${text.length}`);
    assert.equal(text.split('\n').at(-1), 'No answer means it was NOT done: send it again, or type .\\fomo kill at the PC.');
  });

  it('24: looksLikeStop: the first word, in any case, with its slash or without (P: without the slash)', () => {
    for (const t of STOPS) {
      assert.equal(looksLikeStop(t), true, t);
    }
    for (const t of [...OTHERS, '']) {
      assert.equal(looksLikeStop(t), false, t);
    }
    assert.deepEqual(parseCommand('/kill now'), { ok: false, reason: 'bad-args', name: 'kill' }, 'the parser answers as before');
  });

  it("24: the refusal has one line more, after today's words; without it nothing changes", () => {
    for (const [reason, name] of [['unknown', null], ['not-a-command', null], ['bad-args', 'sell'], ['bad-args', 'kill']] as const) {
      const before = refusalText(reason, name);
      assert.equal(refusalText(reason, name, false), before);
      assert.ok(!before.includes(NOT_STOPPED));
      assert.equal(refusalText(reason, name, true), `${before}\n${NOT_STOPPED}`);
      assert.equal(messageTextProblem(refusalText(reason, name, true)), null);
    }
  });

  it('24: through the handler: said for each word of a stop that ran nothing, and for no other text', () => {
    const w: StopWorld = stopWorld();
    for (const t of STOPS) {
      const before = replies(w.db).length;
      const { code } = send(w, t);
      assert.ok(code.startsWith('refused:'), `${t}: ${code}`);
      assert.equal(replies(w.db).length, before + 1);
      assert.ok(lastReply(w).text.endsWith(`\n${NOT_STOPPED}`), t);
    }
    assert.deepEqual([paused(w), requests(w).length], [false, 0], 'and it is true');
    for (const t of OTHERS) {
      send(w, t);
      assert.ok(!lastReply(w).text.includes(NOT_STOPPED), t);
    }
    send(w, '/pause');
    assert.ok(paused(w) && !lastReply(w).text.includes(NOT_STOPPED), 'nor for a stop that ran');
  });

  it('the words of the three alerts of this step', () => {
    const words = (code: string, severity: string): string => {
      const text = alertText({ code, severity, count: 1 });
      assert.equal(messageTextProblem(text), null, code);
      return text.split('\n')[1] ?? '';
    };
    assert.equal(words('telegram-unauthorized', 'fatal'), "Telegram refuses the bot's token: it can read and send nothing, and new buys stop. Selling goes on. To stop the bot, type .\\fomo kill at the PC.");
    assert.equal(words('log-rotation-stopped', 'warn'), 'A log file has a date in the future, so old logs are not deleted. Delete the file with the wrong date in the log folder.');
    const conflict = words('telegram-conflict', 'fatal');
    assert.ok(conflict.startsWith("Another program is reading this bot's messages") && conflict.endsWith(' To stop the bot, type .\\fomo kill at the PC.'), conflict);
  });
});
