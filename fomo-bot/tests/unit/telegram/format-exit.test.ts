// The words of the exit loop's alerts (docs/PHASE3_DESIGN.md s.24.23, "What the owner hears"; step 3k-5b), copied from its
// table: telegram/format.ts's alertText adds them under the code, as it does for every alert it knows, and names the position
// where the alert has one (app/telegram-loop.ts takes it from the codes). Written before the words. Readings:
// - R630: the second code of `exits-blind-pool` (`why:...`) is not in the message: the Telegram loop hands on the alert's own
//   code and its position only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE_MAX_CHARS, messageTextProblem } from '../../../src/core/redact.ts';
import { alertText } from '../../../src/telegram/format.ts';

const ID = `ps_${'a7'.padStart(32, '0')}`;
const TEXTS: readonly (readonly [code: string, severity: string, position: boolean, text: string])[] = [
  ['exits-blind-provider', 'warn', false, 'The data server blocks the bot for about 15 minutes. It cannot sell until then. Restarting makes it worse.'],
  ['exits-blind-cluster', 'warn', false, 'The data server did not prove which chain it is on. The bot cannot sell. If this stays for 10 minutes, restart it.'],
  ['exits-blind-slot', 'warn', false, "The chain's clock is not visible. Paper sales stop until it is."],
  ['exits-blind-pool', 'warn', true, 'This coin cannot be priced now, so it cannot be sold. The bot keeps trying.'],
  ['exits-see-again', 'info', false, 'Every open position can be priced again.'],
  ['exit-honeypot', 'warn', true, 'A test sale of this coin fails. Automatic sales of it wait until one works. /sell still tries.'],
  ['owner-order-gave-up', 'warn', true, 'Ten sales in a row failed, so your order for this position stopped. Its automatic sales may be off until the next day (Athens). /sell tries again at once.'],
  ['exit-rest-locked', 'warn', true, 'Sold, but its account could not be closed yet: the rent stays locked. The bot keeps trying.'],
  ['exit-no-pool', 'bug', true, 'The bot does not know where it bought this coin, so it cannot sell it.'],
  ['exit-loop-failed', 'bug', false, 'The part that sells failed five times in a row. New buys are off until a restart. It keeps trying.'],
  // review R7 (s.24.25, P281)
  ['approvals-stuck', 'bug', false, 'The data server gave a false time of the chain for a while. Nothing can be bought or sold until you restart the bot.'],
  ['exit-blocked', 'warn', true, 'Five tries to sell this position failed in a row. The bot keeps trying. /status shows more.'],
];

describe("the exit loop's alerts, word for word", () => {
  it('each says what it means under its code, with its position where it has one, and passes the message rule', () => {
    for (const [code, severity, position, words] of TEXTS) {
      const text = alertText({ code, severity, count: 1, position: position ? ID : null });
      assert.equal(text, [`Alert (${severity}): ${code}`, words, ...(position ? [`Position: ${ID} (/why shows it)`] : [])].join('\n'));
      assert.equal(messageTextProblem(text), null, code);
      assert.ok(text.length < MESSAGE_MAX_CHARS);
    }
  });
});
