// `fomo start`: the token and what the console shows (docs/PHASE3_DESIGN.md s.24.27, P266 and part 5; step 3k-8c, tests 14 and 15;
// written before src/cli/start.ts). The token is made up. Readings:
// - R722: "in no output, line, database, log, file" is a scan of everything shown and of every byte below the temp folder, for the
//   token and for its secret half, while the bot runs and after it stopped.
// - R723: the last line of an alert on the console is `[code codes...]`, with one blank between them, and `[hidden]` in place of a code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { PaperEngine, PaperEngineOptions } from '../../../src/app/engine.ts';
import { alertText } from '../../../src/telegram/format.ts';
import type { StartSpy } from './start-copy.ts';
import { host } from './owner-world.ts';
import { BOT_TOKEN, alerted, started, type Run, type StartWorld } from './start-world.ts';

const PROMPT = 'Telegram bot token (paste only the token; it is not shown; Enter alone: no Telegram, no buying):'; // the terminal adds the blank
const HALF = BOT_TOKEN.slice(BOT_TOKEN.indexOf(':') + 1);
/** The token is nowhere: not on the screen, not in the environment, not in a file. */
function nowhere(s: StartWorld, r: Run): void {
  assert.ok(!r.term.words().includes(HALF), 'on the screen');
  assert.ok(!JSON.stringify(r.host.env).includes(HALF), 'in the environment');
  const files = readdirSync(s.base, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  assert.ok(files.length > 3);
  for (const f of files) {
    assert.ok(!readFileSync(path.join(f.parentPath, f.name)).toString('latin1').includes(HALF), f.name);
  }
}
/** Keeps the engine and its options. */
function kept(): { readonly spy: StartSpy; engine(): PaperEngine; options(): PaperEngineOptions } {
  let engine: PaperEngine | null = null;
  let options: PaperEngineOptions | null = null;
  return {
    spy: (maker, real, args) => {
      const part = real(...args);
      if (maker === 'startPaperEngine') {
        engine = part as PaperEngine;
        options = args[0] as PaperEngineOptions;
      }
      return part;
    },
    engine: () => engine ?? assert.fail('no engine'),
    options: () => options ?? assert.fail('no engine'),
  };
}
const down = (e: PaperEngine): boolean => e.deps.breakers.breakers().some((b) => b.name === 'TELEGRAM_DOWN' && b.until === null);

describe('cli/start.ts: the token (test 14)', () => {
  it('14: by the variable, in two spellings of its name, and typed: Telegram is asked with it, and it is nowhere else (P each)', async () => {
    const ways = [
      { host: host({ FOMO_BOT_TOKEN: BOT_TOKEN, fomo_bot_token: BOT_TOKEN }) },
      { token: null, interactive: true, answers: [BOT_TOKEN] },
    ];
    for (const way of ways) {
      await started(async (s) => {
        const r = await s.begin(way);
        await s.until(() => s.bot.sent.length > 0, 20_000, 'a message');
        assert.deepEqual([r.term.asked, r.term.hidden], way.answers === undefined ? [[], []] : [[PROMPT], [PROMPT]]);
        nowhere(s, r);
        s.bot.says('/status');
        const before = s.bot.sent.length;
        await s.until(() => s.bot.sent.length > before, 20_000, 'the answer');
        s.bot.status = 500; // failures from here on: their errors name the URL
        await s.pass(20_000);
        r.signal();
        assert.equal((await s.over(r)).code, 0);
        nowhere(s, r);
      });
    }
  });

  it('14: a wrong shape, typed or by the variable: refused, 2, never repeated, no second try, no request', async () => {
    const bad = 'not-a-token-SECRETLOOKING';
    await started(async (s) => {
      for (const o of [{ token: bad, interactive: true, answers: [BOT_TOKEN] }, { token: null, interactive: true, answers: [bad, BOT_TOKEN] }, { token: null, interactive: true, answers: [` ${BOT_TOKEN}`] }]) {
        const r = await s.begin(o);
        assert.equal(r.code(), 2, r.term.words());
        assert.ok(r.term.words().endsWith('That is not a bot token. Nothing was started.'), r.term.words());
        assert.ok(!r.term.words().includes('SECRETLOOKING') && !r.term.words().includes(HALF));
        assert.ok(r.term.asked.length <= 1);
      }
      assert.deepEqual([s.events, readdirSync(s.run)], [[], []]);
    });
  });

  it('14: Ctrl+C at the question: 2, nothing started; with the variable there is no question', async () => {
    await started(async (s) => {
      const r = await s.begin({ token: null, interactive: true, answers: [null] });
      assert.deepEqual([r.code(), r.term.asked, s.events, readdirSync(s.run)], [2, [PROMPT], [], []]);
      const given = await s.begin({ interactive: true, answers: [null] });
      assert.deepEqual([given.code(), given.term.asked], [null, []]);
    });
  });

  it('14: an uncaught error: `uncaught` and nothing of the error, the latch, exit 1', async () => {
    await started(async (s) => {
      const k = kept();
      const r = await s.begin({ spy: k.spy });
      await s.pass(2_000);
      r.fault();
      assert.ok(k.engine().deps.latch.blocked().includes('bug'));
      assert.equal(alerted(r, 'uncaught'), 1);
      r.signal(); // the first call decided the code
      assert.equal((await s.over(r)).code, 1);
      nowhere(s, r);
    });
  });
});

describe('cli/start.ts: without Telegram, and with a dead one (test 15)', () => {
  it('15: Enter alone, or no terminal: `telegram-off`, no call to Telegram, TELEGRAM_DOWN for ever, and the rest runs', async () => {
    for (const o of [{ token: null, interactive: true, answers: [''] }, { token: null }, { token: '' }]) {
      await started(async (s) => {
        const k = kept();
        const r = await s.begin({ ...o, spy: k.spy });
        assert.equal(alerted(r, 'telegram-off'), 1);
        for (const ms of [0, 60_000, 420_000]) {
          await s.pass(ms);
          assert.ok(down(k.engine()));
        }
        assert.deepEqual(s.bot.asked, []);
        assert.ok(s.events.includes('chain request') && s.events.includes('chain socket'));
        assert.equal(r.code(), null);
        r.signal();
        assert.equal((await s.over(r)).code, 0);
      });
    }
  });

  it('15: the console shows every alert: the lines of alertText, then the code with its codes; the boot\'s own audit hash stays', async () => {
    await started(async (s) => {
      const k = kept();
      const r = await s.begin({ token: null, spy: k.spy });
      const lines = (code: string, severity: string): string[] => alertText({ code, severity, count: 1 }).split('\n');
      const block = [...lines('telegram-off', 'warn'), '[telegram-off]'];
      const at = r.term.shown.indexOf('[telegram-off]') - block.length + 1;
      assert.deepEqual(r.term.shown.slice(at, at + block.length), block);
      assert.deepEqual(r.term.shown.slice(-3), [...lines('bot-started', 'info'), '[bot-started]']);
      const { auditNewestHash } = k.engine().report;
      assert.ok(r.term.shown.some((l) => l.startsWith('[boot-ok audit:') && l.endsWith(` ${auditNewestHash}]`)), r.term.words());
    });
  });

  it('15: a code that looks like an address or a secret is [hidden]; an alert without a text shows its code; one that cannot be formatted too (P)', async () => {
    await started(async (s) => {
      const k = kept();
      const r = await s.begin({ token: null, spy: k.spy });
      const { alerts } = k.options();
      const address = 'Abcdefgh'.repeat(5); // the shape of one, and made up
      const from = r.term.shown.length;
      alerts.alert({ code: 'some-code', severity: 'warn', codes: ['orders:1', address, 'x-2'] });
      alerts.alert({ code: 'some-code', severity: 'warn', codes: ['ab'.repeat(32)] });
      alerts.alert({ code: 'some-code', severity: 'warn', codes: [BOT_TOKEN] });
      const shown = r.term.shown.slice(from);
      assert.deepEqual(shown.filter((l) => l.startsWith('[')), ['[some-code orders:1 [hidden] x-2]', '[some-code [hidden]]'].concat(shown.filter((l) => l.startsWith('[')).slice(2)));
      assert.ok(!shown.join(' ').includes(address) && !shown.join(' ').includes(HALF) && !shown.join(' ').includes('abab'), shown.join(' '));
      const before = r.term.shown.length;
      alerts.alert({ code: 'Not A Code', severity: 'warn' });
      assert.deepEqual(r.term.shown.slice(before), ['[Not A Code]']);
    });
  });

  it('15: 401: its text reaches the owner on the console; the bot goes on', async () => {
    await started(async (s) => {
      s.bot.status = 401;
      const r = await s.begin();
      await s.until(() => alerted(r, 'telegram-unauthorized') > 0, 60_000, 'the alert');
      assert.ok(r.term.words().includes("Telegram refuses the bot's token: it can read and send nothing"), r.term.words());
      await s.pass(5_000);
      assert.equal(r.code(), null);
    });
  });

  it('11: the Telegram loop ends or rejects by itself: `telegram-ended` once, and the bot goes on; at a stop it is not said', async () => {
    for (const run of [(): Promise<void> => Promise.resolve(), (): Promise<void> => Promise.reject(new Error(`gone ${BOT_TOKEN}`))]) {
      await started(async (s) => {
        const r = await s.begin({ spy: (maker, real, args) => (maker === 'createTelegramLoop' ? Object.freeze({ ...(real(...args) as object), run }) : real(...args)) });
        await s.pass(3_000);
        assert.deepEqual([alerted(r, 'telegram-ended'), r.code()], [1, null]);
        nowhere(s, r);
      });
    }
    await started(async (s) => {
      const r = await s.begin();
      await s.pass(3_000);
      r.signal();
      await s.over(r);
      assert.equal(alerted(r, 'telegram-ended'), 0);
    });
  });
});
