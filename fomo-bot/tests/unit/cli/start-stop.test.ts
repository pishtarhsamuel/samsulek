// `fomo start`: the stop (docs/PHASE3_DESIGN.md s.24.27, P268, P269 and part 5; step 3k-8c, tests 16 to 18; written before
// src/cli/start.ts). The clock is a hand clock; the real signals are in start-process.test.ts. Readings:
// - R724: a "hanging sale" is an exit loop whose running() says 1, or an order in the shared Set: the wait asks for nothing else.
// - R725: the times are held with a second of room (the look every 250 ms, and the turns of the promises).
// - R733: in the first test of P289 each run is stopped after its first long poll (25 s), in the second one within it: the stop
//   waits for its message whenever the loop runs and Telegram is not known to be down.
// - R726: in test 18 the button is pressed as soon as the console says `bot-stopped-open`, that is within step 4.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startPaperEngine, type PaperEngineOptions } from '../../../src/app/engine.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { LANDS, POSIX, engineWorld, healthy, paper, positionOf } from '../app/engine-world.ts';
import { removeDir } from '../storage/helpers.ts';
import type { StartSpy } from './start-copy.ts';
import { ownerRng, type World } from './owner-world.ts';
import { T, host } from './owner-world.ts';
import { alerted, drive, paired, started, type Run, type StartWorld } from './start-world.ts';
import { fileDb } from '../storage/helpers.ts';

type Part = Record<string, unknown>;
const over = (part: unknown, more: Part): unknown => Object.freeze({ ...(part as Part), ...more });
/** A start whose parts can be bent: `sales` is what the exit loop says is running. */
function bent(): { readonly spy: StartSpy; sales: number; idle: boolean; readonly running: () => Set<string>; readonly fatal: () => void; readonly stops: string[] } {
  let running: Set<string> | null = null;
  let options: PaperEngineOptions | null = null;
  const b = {
    sales: 0,
    idle: true,
    stops: [] as string[],
    running: () => running ?? assert.fail('no recovery'),
    fatal: () => {
      (options ?? assert.fail('no engine')).onFatal('storage-broken');
    },
    spy: ((maker, real, args) => {
      const part = real(...args) as Record<string, (...a: unknown[]) => unknown>;
      const noted = (name: string): Part => ({
        [name]: (...a: unknown[]) => {
          b.stops.push(`${maker}.${name}`);
          return part[name]?.(...a);
        },
      });
      switch (maker) {
        case 'recoverAtBoot':
          running = (args[0] as { readonly running: Set<string> }).running;
          return part;
        case 'startPaperEngine':
          options = args[0] as PaperEngineOptions;
          return over(part, noted('close'));
        case 'createExitLoop':
          return over(part, { ...noted('stop'), running: () => b.sales });
        case 'createRunLoop':
          return over(part, noted('stop'));
        case 'createShadowRunner':
          return over(part, { idle: () => (b.idle ? Promise.resolve() : new Promise(() => undefined)) });
        case 'openLog':
          return over(part, noted('close'));
        case 'takeRunLock':
          return over(part, noted('release'));
        default:
          return part;
      }
    }) as StartSpy,
  };
  return b;
}
const texts = (s: StartWorld, start: string): number => s.bot.sent.filter((m) => m.text.includes(start)).length;

describe('cli/start.ts: the stop (test 16)', () => {
  it('16: a signal: the loops first, then the message, sent once by the running loop (P: a second sender), then the database, the log, the lock; exit 0', async () => {
    await started(async (s) => {
      const b = bent();
      const r = await s.begin({ spy: b.spy });
      await s.until(() => texts(s, 'bot-started') === 1, 30_000, 'the first message');
      r.signal();
      await new Promise((next) => setImmediate(next)); // no timer of the bot can have run
      assert.deepEqual([...b.stops].sort(), ['createExitLoop.stop', 'createRunLoop.stop'], 'at once');
      const end = await s.over(r);
      assert.equal(end.code, 0);
      assert.ok(end.ms <= 12_000, `${String(end.ms)} ms`);
      assert.deepEqual([alerted(r, 'bot-stopped'), alerted(r, 'bot-stopped-open'), texts(s, 'bot-stopped')], [1, 0, 1]);
      assert.deepEqual(b.stops.slice(2), ['startPaperEngine.close', 'openLog.close', 'takeRunLock.release']);
      const out = s.events.length;
      await s.pass(60_000);
      assert.equal(s.events.length, out, 'nothing goes out after the end');
    });
  });

  it('P289: runs one minute apart: each start and each stop is told; a stop that could not be told is not told by the next run (P)', async () => {
    await started(async (s) => {
      const told = (): number[] => ['bot-started', 'bot-stopped'].map((code) => texts(s, `Alert (info): ${code}\n`));
      for (const n of [1, 2]) {
        const r = await s.begin();
        await s.until(() => told()[0] === n, 30_000, `start ${String(n)}`);
        await s.pass(30_000);
        r.signal();
        assert.equal((await s.over(r)).code, 0);
        assert.deepEqual(told(), [n, n]);
        await s.pass(60_000);
      }
      const third = await s.begin();
      await s.until(() => told()[0] === 3, 30_000, 'the third start');
      await s.pass(30_000);
      s.bot.mute = true;
      third.signal();
      assert.equal((await s.over(third)).code, 0);
      s.bot.mute = false;
      const waits = (): unknown => s.db((db) => db.get("SELECT count(*) AS n FROM outbox WHERE code = 'bot-stopped' AND sent_at IS NULL AND dropped_at IS NULL")?.['n']);
      assert.equal(Number(waits()), 1, 'its message is still there');
      await s.pass(60_000);
      const fourth = await s.begin();
      await s.pass(12 * 60_000); // longer than an alert is held back
      assert.deepEqual([told(), fourth.code()], [[4, 2], null]);
    });
  });

  it('P289: a stop within the first long poll is told too, and a crash that could not be told is told by the next start, before it says that it started (P)', async () => {
    await started(async (s) => {
      const r = await s.begin();
      await s.pass(3_000);
      r.signal();
      assert.equal((await s.over(r)).code, 0);
      assert.equal(texts(s, 'Alert (info): bot-stopped\n'), 1);
      const second = await s.begin();
      await s.pass(3_000);
      s.bot.mute = true;
      second.fault();
      assert.equal((await s.over(second)).code, 1);
      s.bot.mute = false;
      assert.equal(texts(s, 'uncaught'), 0);
      await s.begin();
      await s.pass(10_000);
      const last = s.bot.sent.slice(-2).map((m) => m.text);
      assert.deepEqual([last[0]?.includes('uncaught'), last[1]?.includes('bot-started')], [true, true], last.join(' | '));
    });
  });

  it('16: a hanging sale is waited for, 20 s at most, with the network open; an order in the shared Set too; it ends sooner when they do', async () => {
    for (const how of ['sale', 'order', 'both end'] as const) {
      await started(async (s) => {
        const b = bent();
        const r = await s.begin({ token: null, spy: b.spy });
        await s.pass(2_000);
        if (how !== 'order') {
          b.sales = 1;
        }
        if (how !== 'sale') {
          b.running().add('or_test');
        }
        r.signal();
        await s.pass(how === 'both end' ? 5_000 : 19_000);
        assert.deepEqual([r.code(), alerted(r, 'bot-stopped')], [null, 0], how);
        assert.ok(!b.stops.includes('startPaperEngine.close'), how);
        if (how === 'both end') {
          b.sales = 0;
          b.running().clear();
        }
        const end = await s.over(r, 3_000);
        assert.deepEqual([end.code, alerted(r, 'bot-stopped')], [0, 1], how);
      });
    }
  });

  it('16: a second signal, or a fault, ends that wait at once and leaves the exit code; so does one for a shadow that hangs (5 s else)', async () => {
    for (const second of ['signal', 'fault'] as const) {
      await started(async (s) => {
        const b = bent();
        b.sales = 1;
        b.idle = false;
        const r = await s.begin({ token: null, spy: b.spy });
        r.signal();
        await s.pass(1_000);
        assert.equal(r.code(), null);
        r[second]();
        const end = await s.over(r);
        assert.equal(end.code, 0);
        assert.ok(end.ms <= 1_500, `${second}: ${String(end.ms)} ms`);
      });
    }
    await started(async (s) => {
      const b = bent();
      b.idle = false;
      const r = await s.begin({ token: null, spy: b.spy });
      r.signal();
      const end = await s.over(r);
      assert.ok(end.ms >= 4_500 && end.ms <= 6_500, `${String(end.ms)} ms`);
    });
  });

  it('16: the database is gone (onFatal while it runs): no wait for sales, exit 1; a fault waits, exit 1', async () => {
    await started(async (s) => {
      const b = bent();
      b.sales = 1;
      const r = await s.begin({ token: null, spy: b.spy });
      b.fatal();
      const end = await s.over(r);
      assert.deepEqual([end.code, end.ms <= 1_500], [1, true], `${String(end.ms)} ms`);
    });
    await started(async (s) => {
      const b = bent();
      b.sales = 1;
      const r = await s.begin({ token: null, spy: b.spy });
      r.fault();
      const end = await s.over(r);
      assert.deepEqual([end.code, end.ms >= 19_000], [1, true], `${String(end.ms)} ms`);
    });
  });

  it('16: a Telegram that does not answer: the stop still ends, within its 35 s; one that is refused is not waited for', async () => {
    await started(async (s) => {
      const r = await s.begin();
      await s.until(() => texts(s, 'bot-started') === 1, 30_000, 'the first message');
      s.bot.mute = true;
      r.signal();
      const end = await s.over(r, 35_000);
      assert.deepEqual([end.code, end.ms >= 4_500], [0, true]);
    });
    await started(async (s) => {
      const r = await s.begin();
      await s.until(() => texts(s, 'bot-started') === 1, 30_000, 'the first message');
      s.bot.status = 401; // from now on: the token was revoked
      s.bot.says('/status');
      await s.pass(3_000);
      r.signal();
      const end = await s.over(r);
      assert.ok(end.ms <= 2_000, `${String(end.ms)} ms`);
    });
  });

  it('16: a part that throws while it stops: the others are stopped all the same, and the lock is released (P)', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    for (const [name, fn] of [['openLog', 'close'], ['startPaperEngine', 'close'], ['createRunLoop', 'stop'], ['createExitLoop', 'stop'], ['createShadowRunner', 'idle']] as const) {
      await started(async (s) => {
        const b = bent();
        let released = false;
        const spy: StartSpy = (maker, real, args) => {
          const part = b.spy(maker, real, args) as Record<string, (...a: unknown[]) => unknown>;
          if (maker === 'takeRunLock') {
            return over(part, {
              release: () => {
                released = true;
                part['release']?.();
              },
            });
          }
          // it does its work first, so that the folder is free after the test
          return maker === name
            ? over(part, {
                [fn]: () => {
                  part[fn]?.();
                  return fn === 'idle' ? Promise.reject(new Error('boom')) : boom();
                },
              })
            : part;
        };
        const r = await s.begin({ token: null, spy });
        r.signal();
        const end = await s.over(r);
        assert.deepEqual([end.code, released], [0, true], `${name}.${fn}: ${r.term.words()}`);
        for (const all of ['createRunLoop.stop', 'createExitLoop.stop', 'startPaperEngine.close', 'openLog.close', 'takeRunLock.release']) {
          assert.ok(b.stops.includes(all), `${name}.${fn}: ${all}`);
        }
      });
    }
  });
});

describe('cli/start.ts: the lock file (test 17)', () => {
  it('17: deleted: within a minute `run-lock-lost`, the orderly stop, exit 1 (P)', { skip: !POSIX }, async () => {
    await started(async (s) => {
      const r = await s.begin({ token: null });
      await s.pass(130_000);
      assert.equal(r.code(), null, 'untouched it runs on');
      rmSync(path.join(s.run, ['lock', 'sqlite'].join('.')));
      const ms = await s.until(() => alerted(r, 'run-lock-lost') === 1, 61_000, 'the alert');
      assert.ok(ms <= 60_500, String(ms));
      assert.equal((await s.over(r)).code, 1);
      assert.equal(alerted(r, 'bot-stopped'), 1);
    });
  });

  it('17: nobody can look: that changes nothing, and it is looked at again', async () => {
    await started(async (s) => {
      let looks = 0;
      let same: () => boolean = () => {
        throw new StorageError('io', 'no look');
      };
      const spy: StartSpy = (maker, real, args) =>
        maker === 'takeRunLock'
          ? over(real(...args), {
              same: () => {
                looks += 1;
                return same();
              },
            })
          : real(...args);
      const r = await s.begin({ token: null, spy });
      await s.pass(190_000);
      assert.deepEqual([r.code(), looks, alerted(r, 'run-lock-lost')], [null, 3, 0]);
      same = () => false;
      await s.pass(60_000);
      assert.equal(alerted(r, 'run-lock-lost'), 1);
      assert.equal((await s.over(r)).code, 1);
    });
  });
});

// ---------------------------------------------------------------- an open position

/** A data folder where one paper coin was bought by the engine itself; the provider goes on from there. */
async function holding(fn: (s: StartWorld, id: string) => Promise<void>): Promise<void> {
  const w = engineWorld(paired, 1, { slotMs: 214 });
  try {
    const e = startPaperEngine(w.options);
    let id = '';
    try {
      await healthy(w, e);
      const p = paper(w, e, LANDS);
      const bought = await p.buy();
      assert.equal((await p.run(bought)).status, 'open');
      id = positionOf(bought);
    } finally {
      e.close();
    }
    const file = path.join(w.dir, PLACES.dbFile);
    renameSync(w.file, file);
    mkdirSync(path.join(w.dir, PLACES.logDir), { mode: 0o700 });
    const run = path.join(w.dir, PLACES.runDir);
    const world: World = {
      base: w.dir,
      dir: w.dir,
      run,
      kill: path.join(run, 'KILL'),
      file,
      args: ['--data', w.dir],
      rng: ownerRng(7),
      parts: (term, h = host()) => ({ term, host: h, now: () => T, rng: ownerRng(7) }),
      db: (read) => {
        const db = fileDb(file, false);
        try {
          return read(db);
        } finally {
          db.close();
        }
      },
    };
    await drive(world, w, (s) => fn(s, id));
  } finally {
    removeDir(w.dir);
  }
}

describe('cli/start.ts: an open position through a stop and a start (test 18)', () => {
  it('18: `bot-stopped-open`; /panic confirmed during step 4 sells nothing then, and is carried out once after the next start (P)', async () => {
    await holding(async (s, id) => {
      // read while the bot runs: a second reader is allowed (WAL)
      const position = (): unknown => s.db((db) => db.get('SELECT status FROM positions WHERE id = ?', id)?.['status']);
      const sales = (): unknown[] => s.db((db) => db.all("SELECT status FROM orders WHERE position_id = ? AND kind = 'sell'", id).map((o) => o['status']));
      let run: Run | null = null;
      let pressed = false;
      const button = (): string => s.bot.sent.flatMap((m) => m.buttons).find((b) => b.startsWith('c:')) ?? '';
      run = await s.begin({
        onSay: (line) => {
          if (line === '[bot-stopped-open]') {
            pressed = true;
            s.bot.presses(button());
          }
        },
      });
      await s.pass(30_000);
      s.bot.says('/panic');
      await s.until(() => button() !== '', 20_000, 'the question');
      run.signal();
      assert.equal((await s.over(run)).code, 0, run.term.words());
      assert.deepEqual([pressed, alerted(run, 'bot-stopped-open'), alerted(run, 'bot-stopped')], [true, 1, 0]);
      assert.deepEqual([position(), sales()], ['open', []]);

      const next = await s.begin();
      await s.until(() => position() === 'closed', 300_000, 'the sale');
      await s.pass(60_000);
      assert.deepEqual([position(), sales().filter((x) => x === 'landed').length], ['closed', 1]);
      next.signal();
      assert.equal((await s.over(next)).code, 0);
      assert.equal(alerted(next, 'bot-stopped'), 1);
    });
  });
});
