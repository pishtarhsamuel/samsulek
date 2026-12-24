// The words of the stop commands (telegram/format.ts; docs/PHASE3_DESIGN.md s.24.19, step 3k-2): each text exactly, each
// through the outbox's own rule, and a canary in each slot: what is no id, mint, count, percent or code of its own grammar is a
// refusal of the formatter, never a text. The words themselves are in tests/unit/app/owner-stop-world.ts (WORDS), copied from
// the design. The text for a lost answer has its tests elsewhere. Written before these functions. Readings:
// - R539: "2 positions" of a running /panic is free to be "1 position" or "1 positions" for one: the design does not say.
// - R540: the percent slot: hundredths of a percent, a whole percent from 1 to 100; 0 and above 100 are not tried.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { MESSAGE_MAX_CHARS, messageTextProblem } from '../../../src/core/redact.ts';
import { FormatError, alertText, confirmText, helpText, pauseText, stopFailedText, stopOutcomeText, stopRefusedText, type ConfirmView } from '../../../src/telegram/format.ts';
import { WORDS } from '../app/owner-stop-world.ts';

const ID = `ps_${'a7'.padStart(32, '0')}`;
const MINT = `${'Coin'.repeat(9)}Rest`;
const SHORT = 'Coin..Rest';
const KINDS = ['kill', 'panic', 'sell', 'unpause'] as const;
const CODE = 'error:storage-full';

function is(text: string, words: string): void {
  assert.equal(text, words);
  assert.ok(text.length >= 1 && text.length < MESSAGE_MAX_CHARS, `length ${text.length}`);
  assert.equal(messageTextProblem(text), null, text);
  assert.ok(!text.includes('cf_') && !text.includes(MINT));
}
function refused(what: string, fn: () => string): void {
  assert.throws(fn, (e: unknown) => e instanceof FormatError && !/CANARY|[0-9a-f]{32}/.test(e.message), what);
}
const BAD_IDS: readonly unknown[] = ['CANARY', '', ID.toUpperCase(), ID.replace('ps_', 'or_'), ID.replace('ps_', 'cf_'), ID.replace('ps_', 'sd_'), `${ID}0`, ` ${ID}`, `${ID}\n`, `ps_${'1'.repeat(32)}`, MINT, null, undefined, 7, { toString: () => ID }];
const BAD_CODES: readonly unknown[] = ['CANARY code', 'Not A Code', '', `x${'c'.repeat(32)}`, 'a\nb', null, undefined, 7];
const BAD_COUNTS: readonly unknown[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', 'CANARY', null, undefined];
const BAD_BPS: readonly unknown[] = [1_050, 999, 50, 0.5, -100, Number.NaN, '1000', 'CANARY', null, undefined];

describe('the words of the stop commands, exactly', () => {
  it('/pause: now, or already', () => {
    is(pauseText(false), WORDS.paused);
    is(pauseText(true), WORDS.alreadyPaused);
  });

  it('the four questions, each with what its button does', () => {
    is(confirmText({ kind: 'kill' }), WORDS.askKill);
    is(confirmText({ kind: 'panic', positions: 2, maxSlippageBps: 1_000 }), WORDS.askPanic(2));
    is(confirmText({ kind: 'panic', positions: 1, maxSlippageBps: 1_000 }), WORDS.askPanic(1));
    is(confirmText({ kind: 'panic', positions: 4, maxSlippageBps: 2_500 }), WORDS.askPanic(4).replace('10%', '25%'));
    is(confirmText({ kind: 'sell', id: ID, mint: MINT, maxSlippageBps: 1_000 }), WORDS.askSell(ID, SHORT));
    is(confirmText({ kind: 'sell', id: ID, mint: MINT, maxSlippageBps: 100 }), WORDS.askSell(ID, SHORT).replace('10%', '1%'));
    is(confirmText({ kind: 'unpause' }), WORDS.askUnpause);
    assert.equal(HARD_CAPS.emergencySellSlippageBps, 1_000, 'the words say 10% because the emergency cap is 10%');
  });

  it('the refusals: only the one after a pause does not say that nothing changed', () => {
    is(stopRefusedText('nothing-to-sell'), WORDS.nothingToSell);
    is(stopRefusedText('no-position'), WORDS.noPosition);
    is(stopRefusedText('opening'), WORDS.opening);
    is(stopRefusedText('not-paused'), WORDS.notPaused);
    assert.ok(!stopRefusedText('nothing-to-sell').includes('Nothing changed'));
  });

  it('what a button did', () => {
    is(stopOutcomeText({ kind: 'confirmed', request: 'kill', was: 'set' }), WORDS.killSet);
    is(stopOutcomeText({ kind: 'confirmed', request: 'kill', was: 'already-set' }), WORDS.killWasSet);
    is(stopOutcomeText({ kind: 'confirmed', request: 'panic', positions: 2 }), WORDS.panicOn(2));
    is(stopOutcomeText({ kind: 'confirmed', request: 'panic', positions: 0 }), WORDS.panicEmpty);
    assert.match(stopOutcomeText({ kind: 'confirmed', request: 'panic', positions: 1 }), /^Selling everything that is open now: 1 positions?\. /);
    is(stopOutcomeText({ kind: 'confirmed', request: 'sell', positionId: ID, closed: false }), WORDS.sellOn(ID));
    is(stopOutcomeText({ kind: 'confirmed', request: 'sell', positionId: ID, closed: true }), WORDS.sellClosed);
    is(stopOutcomeText({ kind: 'confirmed', request: 'unpause' }), WORDS.unpaused);
  });

  it('a button that did nothing: cancelled in its own words, expired, used; none says that the pause is gone', () => {
    for (const request of KINDS) {
      is(stopOutcomeText({ kind: 'cancelled', request }), WORDS.cancelled[request]);
      is(stopOutcomeText({ kind: 'expired', request }), WORDS.expired);
      is(stopOutcomeText({ kind: 'already', request }), WORDS.already);
    }
  });

  it('a failure: what is not stored, whether buys are paused, and what to do; never "Nothing changed"', () => {
    for (const paused of [true, false]) {
      is(stopFailedText({ command: 'pause', code: CODE, paused }), WORDS.failed.pause(CODE));
      is(stopFailedText({ command: 'kill', code: CODE, paused }), WORDS.failed.kill(CODE, paused));
      is(stopFailedText({ command: 'panic', code: CODE, paused }), WORDS.failed.panic(CODE, paused));
      is(stopFailedText({ command: 'sell', code: CODE, paused }), WORDS.failed.sell(CODE));
      for (const command of ['pause', 'kill', 'panic', 'sell'] as const) {
        assert.ok(!stopFailedText({ command, code: CODE, paused }).includes('Nothing changed'));
      }
    }
  });

  it('/help: the five new lines, still one message under 1,000 characters', () => {
    const lines = helpText().split('\n');
    for (const start of ['/pause', '/kill', '/panic', '/sell <position id>', '/resume pause']) {
      assert.equal(lines.filter((l) => l.startsWith(start)).length, 1, start);
    }
    assert.ok(helpText().length < 1_000, `${helpText().length} characters`);
    assert.equal(messageTextProblem(helpText()), null);
  });
});

describe('the alerts of the stop commands, and the position of an alert', () => {
  it('each of the three says what is not stored, for how long buys are stopped, and what to do; severity, code and count as before', () => {
    const words = {
      'owner-update-refused': 'A message was refused. Nothing ran: no stop, no sale. To stop the bot, type .\\fomo kill at the PC.',
      'pause-write-failed': 'A pause could not be stored: new buys are stopped only until a restart. Send /pause again, or type .\\fomo kill at the PC.',
      'kill-write-failed': 'KILL could not be stored: new buys are stopped only until a restart. Type .\\fomo kill at the PC.',
    };
    for (const [code, line] of Object.entries(words)) {
      const text = alertText({ code, severity: 'fatal', count: 1 });
      assert.equal(text.split('\n').at(-1), line);
      assert.ok(text.split('\n')[0]?.includes(code) && text.includes('fatal'));
      assert.equal(messageTextProblem(text), null);
      assert.match(alertText({ code, severity: 'fatal', count: 3 }), /x3/);
    }
  });

  it('with a position: the text of before and one last line; without: the text of before', () => {
    for (const code of ['owner-update-refused', 'exit-blocked']) {
      const bare = alertText({ code, severity: 'warn', count: 2 });
      assert.ok(!bare.includes('Position'));
      is(alertText({ code, severity: 'warn', count: 2, position: ID }), `${bare}\nPosition: ${ID} (/why shows it)`);
    }
  });
});

describe('a canary in each slot is a refusal, never a text', () => {
  it('an id: /sell\'s question, its outcome, an alert\'s position', () => {
    for (const id of BAD_IDS) {
      const what = String(JSON.stringify(id));
      refused(what, () => confirmText({ kind: 'sell', id: id as string, mint: MINT, maxSlippageBps: 1_000 }));
      refused(what, () => stopOutcomeText({ kind: 'confirmed', request: 'sell', positionId: id as string, closed: false }));
      if (id !== undefined && id !== null) {
        refused(what, () => alertText({ code: 'exit-blocked', severity: 'warn', count: 1, position: id as string }));
      }
    }
  });

  it('a mint, a count, a percent, a code', () => {
    for (const mint of ['CANARY', '', `${MINT}\n`, 'Coin'.repeat(12), MINT.replace('R', '0'), null, undefined, 7]) {
      refused(String(mint), () => confirmText({ kind: 'sell', id: ID, mint: mint as string, maxSlippageBps: 1_000 }));
    }
    for (const n of BAD_COUNTS) {
      refused(String(n), () => confirmText({ kind: 'panic', positions: n as number, maxSlippageBps: 1_000 }));
      refused(String(n), () => stopOutcomeText({ kind: 'confirmed', request: 'panic', positions: n as number }));
    }
    refused('a question about no position', () => confirmText({ kind: 'panic', positions: 0, maxSlippageBps: 1_000 }));
    for (const bps of BAD_BPS) {
      refused(String(bps), () => confirmText({ kind: 'panic', positions: 2, maxSlippageBps: bps as number }));
      refused(String(bps), () => confirmText({ kind: 'sell', id: ID, mint: MINT, maxSlippageBps: bps as number }));
    }
    for (const code of BAD_CODES) {
      for (const command of ['pause', 'kill', 'panic', 'sell'] as const) {
        refused(String(code), () => stopFailedText({ command, code: code as string, paused: true }));
      }
    }
  });

  it('a kind, a command or a reason of no list never says that something was stopped, sold or freed', () => {
    const quiet = (fn: () => string): void => {
      let text: string;
      try {
        text = fn();
      } catch {
        return;
      }
      assert.ok(!/KILL is set|Selling|is lifted|Paused/.test(text) && !text.includes('CANARY') && !text.includes('undefined'), text);
    };
    quiet(() => confirmText({ kind: 'CANARY' } as unknown as ConfirmView));
    for (const reason of ['CANARY', 'toString', '', undefined]) {
      refused(`the reason ${String(reason)}`, () => stopRefusedText(reason as 'opening'));
    }
    quiet(() => stopRefusedText('CANARY' as 'opening'));
    quiet(() => stopRefusedText('toString' as 'opening'));
    quiet(() => stopFailedText({ command: 'CANARY' as 'kill', code: CODE, paused: true }));
  });
});
