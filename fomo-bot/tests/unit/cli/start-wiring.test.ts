// `fomo start`: what connects its parts (docs/PHASE3_DESIGN.md s.24.27 part 11; step 3k-8c, written after its first planted bugs:
// each of these connections could be cut without a test failing).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { PaperEngine } from '../../../src/app/engine.ts';
import type { ExitLoopDeps } from '../../../src/app/exit-loop.ts';
import type { TelegramLoop, TelegramLoopOptions } from '../../../src/app/telegram-loop.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import type { AlertSink } from '../../../src/app/faults.ts';
import type { StartSpy } from './start-copy.ts';
import { alerted, started } from './start-world.ts';

describe('cli/start.ts: the connections between its parts', () => {
  it('two providers: PublicNode is asked its chain and its slot and told to send slots and blocks, and nothing else ever; every other read goes to the public Solana node, which gets no socket (s.24.39; P: one transport for both, the two swapped, the old feed)', async () => {
    await started(async (s) => {
      const r = await s.begin({ token: null });
      await s.pass(150_000);
      const all = (start: string): readonly string[] => [...new Set(s.events.filter((e) => e.startsWith(start)))].map((e) => e.slice(start.length)).sort();
      assert.deepEqual(all('asked publicnode '), ['getGenesisHash', 'getSlot']);
      assert.deepEqual(all('told '), ['publicnode blockSubscribe', 'publicnode slotSubscribe']);
      const reads = all('asked public-mainnet ');
      for (const method of ['getBlockTime', 'getGenesisHash', 'getMinimumBalanceForRentExemption', 'getSignaturesForAddress', 'getSlot']) {
        assert.ok(reads.includes(method), `${method}: ${reads.join(', ')}`);
      }
      r.signal();
      assert.equal((await s.over(r)).code, 0);
    });
  });

  it('how the live feed and the reads did is in the log at the start, every 10 minutes and once more at the stop (C188; P: nothing at the stop; written after the parts are closed)', async () => {
    await started(async (s) => {
      const r = await s.begin({ token: null });
      await s.pass(650_000);
      r.signal();
      assert.equal((await s.over(r)).code, 0);
      const dir = path.join(s.dir, PLACES.logDir);
      const fed = readdirSync(dir).sort().flatMap((f) => readFileSync(path.join(dir, f), 'utf8').split('\n')).filter((l) => l.includes('"kind":"feed"'));
      const all = fed.map((l) => JSON.parse(l) as { readonly at: number; readonly codes: readonly string[]; readonly nums: Readonly<Record<string, number>> });
      const of = (...codes: readonly string[]) => all.filter((l) => codes.every((c) => l.codes.includes(c)));
      const [first, second, last, ...more] = of('feed:stream');
      assert.ok(first !== undefined && second !== undefined && last !== undefined && more.length === 0, `${String(all.length)} lines`);
      assert.ok(Math.abs(second.at - first.at - 600_000) <= 2_000 && last.at - second.at >= 40_000, [first.at, second.at, last.at].join());
      assert.ok((second.nums['live'] ?? 0) > 500 && (last.nums['live'] ?? 0) >= (second.nums['live'] ?? 0) + 40 && last.nums['down'] === second.nums['down'], 'totals, and the last one of a feed that still runs');
      for (const node of ['node:first', 'node:second']) {
        assert.ok(of('feed:reads', node).length === 3 && (of('feed:reads', node)[2]?.nums['answered'] ?? 0) > 300, node);
      }
    });
  });

  it('the exit loop asks the engine itself for the test sale, for why it is blind and for the slot lead', async () => {
    await started(async (s) => {
      const asked: unknown[] = [];
      let exits: ExitLoopDeps | null = null;
      const spy: StartSpy = (maker, real, args) => {
        const part = real(...args);
        if (maker === 'createExitLoop') {
          exits = args[0] as ExitLoopDeps;
        }
        if (maker !== 'startPaperEngine') {
          return part;
        }
        const e = part as PaperEngine;
        const held = (r: unknown): Promise<string> => {
          asked.push(r);
          return Promise.resolve('answer');
        };
        return Object.freeze({ ...e, slotLead: () => 77n, data: Object.freeze({ ...e.data, held, why: () => 'a reason' }) });
      };
      await s.begin({ spy, token: null });
      const d = exits as unknown as { held(r: unknown): Promise<unknown>; why(): unknown; slotLead(): unknown };
      const request = Object.freeze({ mint: 'x' });
      assert.deepEqual([await d.held(request), d.why(), d.slotLead()], ['answer', 'a reason', 77n]);
      assert.ok(asked.includes(request), 'the request itself');
    });
  });

  it('Telegram answers: TELEGRAM_DOWN closes after its quiet time, and each change is in the log file', async () => {
    await started(async (s) => {
      let engine: PaperEngine | null = null;
      const r = await s.begin({
        spy: (maker, real, args) => {
          const part = real(...args);
          engine = maker === 'startPaperEngine' ? (part as PaperEngine) : engine;
          return part;
        },
      });
      const down = (): boolean => (engine as unknown as PaperEngine).deps.breakers.breakers().some((b) => b.name === 'TELEGRAM_DOWN');
      const after = await s.until(() => !down(), 400_000, 'the end of TELEGRAM_DOWN');
      assert.ok(after >= 300_000, `after ${String(after)} ms`);
      r.signal();
      assert.equal((await s.over(r)).code, 0);
      const dir = path.join(s.dir, PLACES.logDir);
      const lines = readdirSync(dir).flatMap((f) => readFileSync(path.join(dir, f), 'utf8').split('\n'));
      for (const to of ['quiet', 'closed']) {
        assert.ok(lines.some((l) => l.includes(`"breaker:telegram-down","to:${to}"`)), `${to}: ${String(lines.length)} lines`);
      }
    });
  });

  it('a block that comes on again is told on the phone, and its end too; a second one within 10 minutes later', async () => {
    await started(async (s) => {
      let engine: PaperEngine | null = null;
      await s.begin({
        spy: (maker, real, args) => {
          const part = real(...args);
          engine = maker === 'startPaperEngine' ? (part as PaperEngine) : engine;
          return part;
        },
      });
      const stale = (): boolean => (engine as unknown as PaperEngine).deps.breakers.breakers().some((b) => b.name === 'DATA_STALE');
      const told = (code: string): number => s.bot.sent.filter((m) => m.text.includes(code)).length;
      await s.until(() => !stale(), 900_000, 'the first end of DATA_STALE');
      assert.deepEqual([told('breaker-open:data-stale'), told('breaker-clear:data-stale')], [0, 0], 'the start is no news');
      for (const n of [1, 2]) {
        s.p.net.drop();
        await s.until(stale, 60_000, 'DATA_STALE');
        await s.until(() => told('breaker-open:data-stale') === n, 700_000, `message ${String(n)}`);
        await s.until(() => !stale(), 900_000, 'its end');
        await s.until(() => told('breaker-clear:data-stale') === n, 700_000, `its end's message ${String(n)}`);
      }
    });
  });

  it('what the Telegram loop tells the console does not come back into its own queue', async () => {
    await started(async (s) => {
      let also: AlertSink | undefined;
      const queued: string[] = [];
      const r = await s.begin({
        spy: (maker, real, args) => {
          const part = real(...args);
          if (maker !== 'createTelegramLoop') {
            return part;
          }
          also = (args[0] as TelegramLoopOptions).also;
          return Object.freeze({ ...(part as TelegramLoop), sink: Object.freeze({ alert: (x: { readonly code: string }) => void queued.push(x.code) }) });
        },
      });
      assert.ok(queued.includes('bot-started'), 'the start\'s own alerts do go there');
      also?.alert({ code: 'telegram-down', severity: 'warn' });
      assert.deepEqual([alerted(r, 'telegram-down'), queued.includes('telegram-down')], [1, false]);
    });
  });

  it('the open positions cannot be counted at the stop: the message says that some may be open', async () => {
    await started(async (s) => {
      const r = await s.begin({
        token: null,
        spy: (maker, real, args) => {
          const part = real(...args);
          const broken = (): never => {
            throw new Error('no book');
          };
          return maker === 'startPaperEngine' ? Object.freeze({ ...(part as PaperEngine), openPositions: broken }) : part;
        },
      });
      r.signal();
      assert.equal((await s.over(r)).code, 0);
      assert.deepEqual([alerted(r, 'bot-stopped-open'), alerted(r, 'bot-stopped')], [1, 0]);
    });
  });

  it('an uncaught error shows its fixed text and its code, and nothing beside them', async () => {
    await started(async (s) => {
      const r = await s.begin({ token: null });
      r.fault();
      assert.equal((await s.over(r)).code, 1);
      assert.equal(r.term.shown.filter((l) => l === '[uncaught]').length, 1, r.term.words());
      assert.equal(alerted(r, 'uncaught'), 1);
    });
  });
});
