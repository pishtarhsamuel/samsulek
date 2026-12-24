// `fomo start`: the order of its steps, what each part is given, and every way a start is refused (docs/PHASE3_DESIGN.md s.24.27,
// part 5; step 3k-8c, tests 12, 13 and the throws of 16; written before src/cli/start.ts). Readings:
// - R718: the parts of the design's table are imported by start.ts itself, under the names the table gives them, so a copy with
//   spies in their place (start-copy.ts) sees the order. A helper file between them would hide it, and would need its own rule.
// - R719: "no file but the lock's" is held for the refusals of steps 1 to 4; from step 5 on starts.json is there too.
// - R720: the exact words are held only where the design quotes them. "run .\fomo setup first" may stand in a longer sentence.
// - R721: C168 is held by identity: the very same Set reaches recoverAtBoot, the paper step and the reconciler of the run loop.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PaperEngine, PaperEngineOptions } from '../../../src/app/engine.ts';
import type { ExitLoopDeps } from '../../../src/app/exit-loop.ts';
import type { RunLoopDeps } from '../../../src/app/run-loop.ts';
import type { TelegramLoopOptions } from '../../../src/app/telegram-loop.ts';
import { START_RULES_8C } from '../../../src/cli/start.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import { WSOL } from '../../../src/venues/programs.ts';
import type { StartSpy } from './start-copy.ts';
import { host, tree } from './owner-world.ts';
import { BOT_TOKEN, alerted, started, type Run, type RunOptions, type StartWorld } from './start-world.ts';

type Part = Record<string, unknown>;
/** The same part with some of its functions wrapped. */
const over = (part: unknown, more: Part): unknown => Object.freeze({ ...(part as Part), ...more });
const calls = (part: unknown, name: string): ((...a: unknown[]) => unknown) => (part as Record<string, (...a: unknown[]) => unknown>)[name] as (...a: unknown[]) => unknown;

/** Notes when each part is made and started, and keeps what it was given. */
function recorder(events: string[]): { readonly spy: StartSpy; readonly given: Map<string, unknown[]>; readonly made: Map<string, unknown> } {
  const given = new Map<string, unknown[]>();
  const made = new Map<string, unknown>();
  const noted = (part: unknown, name: string, as: string): Part => ({
    [name]: (...a: unknown[]) => {
      events.push(as);
      return calls(part, name)(...a);
    },
  });
  return {
    given,
    made,
    spy: (maker, real, args) => {
      events.push(maker);
      assert.equal(given.has(maker), false, `${maker}: one of each`);
      given.set(maker, args);
      const part = real(...args);
      made.set(maker, part);
      if (maker === 'startPaperEngine') {
        return over(part, { data: over((part as PaperEngine).data, noted((part as PaperEngine).data, 'start', 'data.start')) });
      }
      const name = maker === 'openLog' ? 'boot' : maker === 'createExitLoop' || maker === 'createRunLoop' ? 'start' : maker === 'createTelegramLoop' ? 'run' : null;
      return name === null ? part : over(part, noted(part, name, `${maker}.${name}`));
    },
  };
}

describe('cli/start.ts: the order (test 12)', () => {
  it('12: lock, count, boot, log line, recovery, then the parts, then the first request, the loops and Telegram (P: a request before the boot; P: the plane before recoverAtBoot)', async () => {
    await started(async (s) => {
      const r = recorder(s.events);
      const run = await s.begin({ spy: r.spy });
      await s.pass(3_000);
      const first = (what: string): number => {
        const at = s.events.indexOf(what);
        assert.ok(at >= 0, `${what}: ${s.events.slice(0, 40).join(', ')}`);
        return at;
      };
      const steps = [
        'takeRunLock', 'countStart', 'createOwnBreakers', 'startPaperEngine', 'openLog', 'openLog.boot', 'recoverAtBoot', 'createShadowRunner', 'createExitLoop', 'createRunLoop', 'createTelegramLoop',
        'data.start', 'createExitLoop.start', 'createRunLoop.start', 'createTelegramLoop.run',
      ];
      assert.deepEqual([...steps].sort((a, b) => first(a) - first(b)), steps);
      assert.ok(first('createMarkBook') < first('startPaperEngine'));
      for (const out of ['chain socket', 'chain request', 'bot getUpdates']) {
        assert.ok(first(out) > first('data.start'), out);
      }
      assert.ok(first('bot getUpdates') > first('createTelegramLoop.run'));
      assert.equal(alerted(run, 'bot-started'), 1);
      assert.equal(run.code(), null);
    });
  });

  it('12: what each part is given: the restarts, the wall of the engine, the breakers of the whole engine, the disk of the data folder', async () => {
    await started(async (s) => {
      writeFileSync(path.join(s.run, 'starts.json'), JSON.stringify([s.p.net.options.rawWall.now() - 1_000]));
      const r = recorder(s.events);
      await s.begin({ spy: r.spy });
      const given = <X>(maker: string, i = 0): X => r.given.get(maker)?.[i] as X;
      const o = given<PaperEngineOptions>('startPaperEngine');
      assert.deepEqual(
        [o.identity.wallet, o.identity.tokenAccountOf('Mint1'), o.identity.wsolMint, o.boot.busyTimeoutMs, o.boot.dbFile, o.boot.dataDir, o.data.endpoint.id],
        ['PaperWallet', 'AtaOfMint1', WSOL, 5_000, PLACES.dbFile, s.dir, 'public-mainnet'],
      );
      assert.equal(o.breakers, r.made.get('createOwnBreakers'));
      assert.equal(o.marks, r.made.get('createMarkBook'));
      assert.equal(given<{ readonly restarts: number | null }>('createOwnBreakers').restarts, 1);
      assert.equal(given<{ readonly dir: string }>('openLog').dir, path.join(s.dir, PLACES.logDir));
      const runLoop = given<RunLoopDeps>('createRunLoop');
      const free = runLoop.freeBytes();
      assert.ok(free !== null && free > 0);
      const exits = given<ExitLoopDeps>('createExitLoop');
      assert.equal(exits.marks, o.marks);
      assert.equal(exits.paper.exec.fees.p75('any'), null, 'P190');
      const facts = given<TelegramLoopOptions>('createTelegramLoop').facts();
      const engine = r.made.get('startPaperEngine') as PaperEngine;
      assert.equal(facts.restarts, 1);
      assert.deepEqual([...(facts.breakers ?? [])].sort(), [...new Set(engine.deps.breakers.breakers().map((b) => b.name.toLowerCase().replaceAll('_', '-')))].sort());
      assert.ok((facts.breakers ?? []).length > 1, 'the plane\'s and the own ones');
    });
  });

  it('13, C168: one Set of running orders for the recovery, the paper step and the reconciler (P: a new Set in any of the three)', async () => {
    await started(async (s) => {
      const r = recorder(s.events);
      await s.begin({ spy: r.spy });
      const running = (r.given.get('recoverAtBoot')?.[0] as { readonly running: unknown }).running;
      assert.ok(running instanceof Set && running.size === 0);
      assert.equal((r.given.get('createExitLoop')?.[0] as ExitLoopDeps).paper.running, running);
      assert.equal((r.given.get('createRunLoop')?.[0] as RunLoopDeps).reconcile.running, running);
      const shadow = r.made.get('createShadowRunner');
      assert.equal((r.given.get('createExitLoop')?.[0] as ExitLoopDeps).paper.shadow, shadow);
    });
  });
});

describe('cli/start.ts: refused before anything is made (test 12)', () => {
  /** Refused with this code: nothing went out, and the folder is as it was but for the lock's file. */
  async function refused(s: StartWorld, code: number, o: RunOptions): Promise<Run> {
    const before = tree(s.base);
    const run = await s.begin(o);
    assert.equal(run.code(), code, run.term.words());
    assert.deepEqual(s.events, [], 'no request');
    assert.deepEqual(tree(s.base), before);
    assert.ok(!run.term.words().includes(BOT_TOKEN));
    return run;
  }

  it('12: the checks of every program: 78', async () => {
    await started(async (s) => {
      for (const o of [{ host: host({}, { execArgv: [] }) }, { host: host({ LIVE: '' }) }, { args: [...s.args, '--clear-kill'] }, { args: ['--data', 'data'] }]) {
        const run = await refused(s, 78, { ...o, interactive: true, answers: [BOT_TOKEN] });
        assert.deepEqual(run.term.asked, []);
      }
    });
  });

  it('12: no run folder, or no database: 2, what to do, and nothing is made', async () => {
    await started(async (s) => {
      const nowhere = await refused(s, 2, { args: ['--data', path.join(s.base, 'nowhere')] });
      assert.match(nowhere.term.words(), /run \.\\fomo setup first/i);
      const kept = readFileSync(s.file);
      unlinkSync(s.file);
      const empty = await refused(s, 2, {});
      assert.equal(empty.term.words(), nowhere.term.words());
      writeFileSync(s.file, kept);
      const away = `${s.run}-away`;
      renameSync(s.run, away);
      const half = await refused(s, 2, {});
      assert.equal(half.term.words(), nowhere.term.words());
      renameSync(away, s.run);
    });
  });

  it('17: a second start while one runs: "The bot is running already.", 2: no request, no count, and the first goes on', async () => {
    await started(async (s) => {
      const first = await s.begin();
      await s.pass(2_000);
      const starts = readFileSync(path.join(s.run, 'starts.json'), 'utf8');
      const lines = first.term.shown.length;
      const asked = s.events.length;
      const second = await s.begin();
      assert.deepEqual([second.code(), second.term.words()], [2, 'The bot is running already.']);
      assert.deepEqual([readFileSync(path.join(s.run, 'starts.json'), 'utf8'), s.events.length, first.term.shown.length], [starts, asked, lines]);
      await s.pass(2_000);
      assert.equal(first.code(), null);
    });
  });

  it('12: a lock file that cannot be used: `run-lock`, 2, never a start without a lock', async () => {
    await started(async (s) => {
      const lock = path.join(s.run, ['lock', 'sqlite'].join('.'));
      writeFileSync(lock, 'junk, not a database\n'.repeat(100));
      const run = await refused(s, 2, {});
      assert.ok(run.term.words().includes('run-lock'), run.term.words());
      rmSync(lock);
    });
  });

  it('12: the books do not hold: the boot\'s code, 2, no request', async () => {
    await started(async (s) => {
      const kept = readFileSync(s.file);
      writeFileSync(s.file, 'junk, not a database\n'.repeat(1_000));
      const run = await s.begin();
      assert.deepEqual([(await s.over(run)).code, s.events], [2, []]);
      // in the start's own words too, not only in the boot's alert
      assert.ok(run.term.shown.includes('The start is refused (boot:open). Delete nothing, move nothing: see the runbook.'), run.term.words());
      assert.ok(!run.term.words().includes('The data folder cannot be used'), run.term.words());
      writeFileSync(s.file, kept);
    });
  });
});

describe('cli/start.ts: a throw in steps 6 to 12 (test 16)', () => {
  const boom = (): never => {
    throw new Error(`boom ${BOT_TOKEN}`);
  };
  const cases: readonly (readonly [string, StartSpy])[] = [
    ...['createMarkBook', 'createOwnBreakers', 'startPaperEngine', 'openLog', 'recoverAtBoot', 'createShadowRunner', 'createExitLoop', 'createRunLoop', 'createTelegramLoop'].map(
      (name): readonly [string, StartSpy] => [name, (maker, real, args) => (maker === name ? boom() : real(...args))],
    ),
    ...([['openLog', 'boot'], ['createExitLoop', 'start'], ['createRunLoop', 'start'], ['createTelegramLoop', 'run']] as const).map(
      ([name, fn]): readonly [string, StartSpy] => [`${name}.${fn}`, (maker, real, args) => (maker === name ? over(real(...args), { [fn]: boom }) : real(...args))],
    ),
    [
      'data.start',
      (maker, real, args) => {
        const part = real(...args);
        return maker === 'startPaperEngine' ? over(part, { data: over((part as PaperEngine).data, { start: boom }) }) : part;
      },
    ],
  ];
  it('16: exit 1, what exists is closed, the lock is free, nothing of the error is said; the next start works (P: a throw that skips the stop)', async () => {
    for (const [name, spy] of cases) {
      await started(async (s) => {
        const run = await s.begin({ spy });
        const end = await s.over(run, 40_000);
        assert.equal(end.code, 1, `${name}: ${run.term.words()}`);
        assert.ok(!run.term.words().includes('boom') && !run.term.words().includes(BOT_TOKEN), name);
        assert.ok(run.term.shown.length > 0, name);
        assert.equal(alerted(run, 'bot-started'), 0, name);
        const out = s.events.length;
        await s.pass(30_000);
        assert.equal(s.events.length, out, `${name}: nothing goes out after the end`);
        const next = await s.begin();
        await s.pass(1_000);
        assert.equal(next.code(), null, name);
      });
    }
  });

  it('16: onFatal inside step 7: the stop is only noted, no request goes out, exit 1 (P)', async () => {
    await started(async (s) => {
      const spy: StartSpy = (maker, real, args) => {
        const part = real(...args);
        if (maker === 'startPaperEngine') {
          (args[0] as PaperEngineOptions).onFatal('storage-broken');
        }
        return part;
      };
      const run = await s.begin({ spy });
      assert.equal((await s.over(run, 40_000)).code, 1, run.term.words());
      assert.deepEqual(s.events, []);
      assert.equal(alerted(run, 'bot-started'), 0);
    });
  });

  it('9: the recovery answers "error": an alert, and the start goes on; "halted" adds nothing', async () => {
    for (const [answer, n] of [[{ kind: 'error', code: 'storage-busy' }, 1], [{ kind: 'halted', codes: ['x'], restarted: 0 }, 0]] as const) {
      await started(async (s) => {
        const run = await s.begin({ spy: (maker, real, args) => (maker === 'recoverAtBoot' ? answer : real(...args)) });
        await s.pass(1_000);
        assert.deepEqual([alerted(run, 'recover-failed'), alerted(run, 'bot-started'), run.code()], [n, 1, null]);
      });
    }
  });
});

describe('cli/start.ts: the numbers', () => {
  it('are the design\'s', () => {
    assert.ok(Object.isFrozen(START_RULES_8C));
    assert.deepEqual({ ...START_RULES_8C }, { saleWaitMs: 20_000, shadowWaitMs: 5_000, sayWaitMs: 5_000, endWaitMs: 5_000, lookMs: 250, lockEveryMs: 60_000 });
  });
});
