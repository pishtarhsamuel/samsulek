// The texts of the process's own alerts, word for word, and through the message rule (docs/PHASE3_DESIGN.md s.24.27, part 5; step
// 3k-8c, test 20; written before the texts). They reach the owner by Telegram and on the console.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { messageTextProblem } from '../../../src/core/redact.ts';
import { alertText } from '../../../src/telegram/format.ts';

const TEXTS: readonly (readonly [string, string, string])[] = [
  ['bot-started', 'info', 'The bot has started (paper, no real money). New buys wait at least 5 minutes. /status shows more.'],
  ['bot-stopped', 'info', 'The bot is stopping. No position is open.'],
  ['bot-stopped-open', 'info', 'The bot is stopping. Positions may be open, and nobody watches them until it runs again. To sell them: start it and send /panic.'],
  ['telegram-off', 'warn', 'No Telegram: the bot runs, but it can never buy and nobody can command it. To stop it: Ctrl+C.'],
  ['telegram-ended', 'fatal', 'The part that talks to Telegram ended. New buys stop until a restart. Selling goes on. To stop buying for good, type .\\fomo kill at the PC.'],
  ['recover-failed', 'warn', 'Orders from before the restart could not be settled yet. The bot tries again within minutes. Nothing is sold twice.'],
  ['run-lock-lost', 'fatal', "The bot's lock file is gone or was replaced. The bot stops, so that two never run at once. Start it again."],
  ['uncaught', 'fatal', 'The bot met an error it does not know. It stops. Start it again.'],
];

describe("the process's alerts, word for word (test 20)", () => {
  it('20: each says what it means under its code, and passes the message rule', () => {
    for (const [code, severity, text] of TEXTS) {
      const got = alertText({ code, severity, count: 1 });
      assert.equal(got, `Alert (${severity}): ${code}\n${text}`);
      assert.equal(messageTextProblem(got), null, code);
      assert.match(text, /^[\x20-\x7e]+$/);
    }
  });
});
