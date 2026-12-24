// `fomo pair` and `fomo kill` (docs/PHASE3_DESIGN.md s.24.27, P262, P272, P273 and part 4; step 3k-8b, tests 8 and 9; written
// before src/cli/pair.ts and kill.ts), and one real process for each of four programs. Readings:
// - R709: "another process holds the write lock" is a second connection in this process: to SQLite it is the same.
// - R710: the real processes get exactly the flags of fomo.cmd (`--import` would be refused), so they are not marked by
//   tests/setup/no-secrets.ts. They get a made environment and temp folders, and no program of 3k-8b loads secrets.
// - R711: a `--data` that is missing, or has no word after it, is "no bot here".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createKillSentinel } from '../../../src/app/run-files.ts';
import { runKill } from '../../../src/cli/kill.ts';
import { runPair } from '../../../src/cli/pair.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import { ALLOWED_EXEC_ARGV } from '../../../src/core/runtime-check.ts';
import { hexOf } from '../../../src/core/encode.ts';
import { MIGRATIONS, migrateWith } from '../../../src/storage/migrations.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { claimPairing, readOwnerId } from '../../../src/storage/repo-telegram.ts';
import { takeRunLock } from '../../../src/storage/run-lock.ts';
import { pairClaimOf, pairCodeFrom, pairCodeHash } from '../../../src/telegram/auth.ts';
import { count, fileDb, rawDb } from '../storage/helpers.ts';
import { T, TOKEN, boot, fresh, host, left, ready, terminal, tree, type World } from './owner-world.ts';

const SEND = 'Send this to your bot in Telegram within 10 minutes: /pair ';
const OWNER = 7_000_000_001n; // made up
const pairOwner = (w: World, code: string, from: bigint, at: number): unknown => {
  const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: from, privateChat: true, from: { id: from, isBot: false }, text: `/pair ${code}` } as Parameters<typeof pairClaimOf>[0]);
  assert.ok(claim.ok, 'the command is one');
  return w.db((db) => db.transaction((tx) => claimPairing(tx, at, claim.claim)));
};
const storedHash = (w: World): unknown => w.db((db) => db.get('SELECT code_hash FROM telegram_auth WHERE id = 1')?.['code_hash']);

describe('cli/pair.ts', () => {
  it('8: a code from the first 8 bytes of a fresh key, wiped after; shown only once it is stored (P), its hash stored and the code nowhere (P); it pairs', async () => {
    await ready(async (w) => {
      let hashWhenShown: unknown = null;
      const term = terminal([], {
        onSay: (text) => {
          hashWhenShown = text.includes('/pair ') ? storedHash(w) : hashWhenShown;
        },
      });
      const h = host();
      assert.equal(await runPair(w.parts(term, h), w.args), 0, term.words());
      left(w, term, h);
      const code = pairCodeFrom((w.rng.copies[0] ?? new Uint8Array()).slice(0, 8));
      assert.deepEqual([term.words(), term.asked], [SEND + code, []]);
      assert.equal(hashWhenShown, hexOf(pairCodeHash(code)));
      assert.ok(w.rng.keys.length === 1 && w.rng.keys.every((k) => k.every((b) => b === 0)), 'the key is wiped');
      for (const f of readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
        assert.ok(!readFileSync(path.join(f.parentPath, f.name)).toString('latin1').toLowerCase().includes(code.toLowerCase()), f.name);
      }
      pairOwner(w, code, OWNER, T + 120_000);
      assert.equal(w.db(readOwnerId), OWNER);
      boot(w);
    });
  });

  it('8: again, while an owner is paired: its words, a new code, and the owner stays until it is used; beside a running bot', async () => {
    await ready(async (w) => {
      const first = pairCodeFrom(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
      w.db((db) => db.transaction((tx) => newPairingCode(tx, T, pairCodeHash(first))));
      pairOwner(w, first, OWNER, T + 1_000);
      const lock = takeRunLock(w.run);
      assert.ok(lock !== null);
      const bot = fileDb(w.file, false);
      const term = terminal();
      try {
        assert.equal(await runPair(w.parts(term), w.args), 0, term.words());
      } finally {
        bot.close();
        lock.release();
      }
      assert.ok(term.words().includes('The Telegram account paired now stays until the new code is used.'), term.words());
      assert.equal(w.db(readOwnerId), OWNER);
      const code = /\/pair ([a-z2-7]+)/.exec(term.words())?.[1] ?? '';
      pairOwner(w, code, OWNER + 1n, T + 120_000);
      assert.equal(w.db(readOwnerId), OWNER + 1n);
    });
  });

  it('8: the write lock held: busy, and no code is shown (P: shown first)', async () => {
    await ready(async (w) => {
      const other = rawDb(w.file);
      const term = terminal();
      try {
        other.exec('BEGIN IMMEDIATE');
        assert.equal(await runPair(w.parts(term), w.args), 2);
      } finally {
        other.close();
      }
      assert.equal(term.words(), 'The database is busy. Try again in a minute.');
      assert.equal(storedHash(w), null);
    });
  });

  it('8: a database of the version before, no database, no terminal, a wrong folder: refused, nothing changed (P: upgraded here)', async () => {
    await ready(async (w) => {
      const term = terminal([], { interactive: false });
      const before = tree(w.base);
      assert.equal(await runPair(w.parts(term), w.args), 2);
      assert.equal(term.words(), 'Run this in a PowerShell window.');
      const wrong = terminal();
      assert.equal(await runPair(w.parts(wrong), [...w.args, '--clear-kill']), 78);
      assert.deepEqual(tree(w.base), before);
    });
    await fresh(async (w) => {
      const none = terminal();
      assert.equal(await runPair(w.parts(none), w.args), 2);
      assert.ok(!none.words().includes('/pair '));
      assert.deepEqual(readdirSync(w.base), []);
      for (const d of [w.run, path.join(w.dir, PLACES.copyDir)]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      const old = MIGRATIONS.length - 1;
      const db = fileDb(w.file);
      migrateWith(db, MIGRATIONS.slice(0, old), { now: () => T, backupDir: path.join(w.dir, PLACES.copyDir), nodeVersion: 'v26.13.0', allowFresh: true });
      db.close();
      const term = terminal();
      assert.equal(await runPair(w.parts(term), w.args), 2);
      assert.match(term.words(), /start the bot once first/i);
      assert.equal(w.db((d) => count(d, 'schema_migrations')), BigInt(old));
      assert.deepEqual(readdirSync(path.join(w.dir, PLACES.copyDir)), []);
      assert.equal(w.rng.keys.length, 0, 'no code was drawn');
    });
  });
});

describe('cli/kill.ts (P262)', () => {
  const DONE = 'KILL is set. No new buys. A running bot sees it within a second or two, a stopped one at its next start. It sells nothing: /panic sells. To lift it: .\\fomo reset-halt --clear-kill';

  it('9: it works whatever else is wrong (P each): a LIVE variable, NODE_OPTIONS, a proxy, other flags, another Node, no terminal, extra words, a held lock, no database', async () => {
    const cases: readonly (readonly [string, Parameters<typeof host>, (dir: string) => readonly string[]])[] = [
      ['plain', [], (d) => ['--data', d]],
      ['live', [{ LIVE: 'true' }], (d) => ['--data', d]],
      ['options', [{ NODE_OPTIONS: 'x', HTTP_PROXY: 'x' }], (d) => ['--data', d]],
      ['runtime', [{}, { execArgv: ['--inspect'], version: 'v1.0.0', uid: null }], (d) => ['--data', d]],
      ['words', [], (d) => ['--data', d, 'now', '--please']],
      ['words before', [], (d) => ['now', '--data', d]],
    ];
    await fresh((w) => {
      mkdirSync(w.run, { recursive: true });
      const lock = takeRunLock(w.run);
      let size = 0;
      for (const [name, [env, more], args] of cases) {
        const term = terminal([], { interactive: false });
        const h = host(env, more);
        assert.equal(runKill({ term, host: h }, args(w.dir)), 0, name);
        assert.deepEqual([term.words(), term.asked], [DONE, []], name);
        assert.ok(createKillSentinel(w.run).present(), name);
        assert.ok(readFileSync(w.kill).length > size, `${name}: a KILL that is there is marked as new (P272)`);
        size = readFileSync(w.kill).length;
        assert.ok(!JSON.stringify(h.env).includes(TOKEN), name);
      }
      lock?.release();
    });
  });

  it('9: no folder, or none named: exit 2, its words, and none is made; one it cannot write to says how to end the bot', async () => {
    await fresh((w) => {
      for (const args of [w.args, [], ['--data'], [w.dir]]) {
        const term = terminal();
        const h = host();
        assert.equal(runKill({ term, host: h }, args), 2, args.join(' '));
        assert.equal(term.words(), 'There is no bot here. Nothing was stopped.');
        left(w, term, h);
      }
      assert.deepEqual(readdirSync(w.base), []);
      mkdirSync(w.dir, { recursive: true });
      const half = terminal();
      assert.equal(runKill({ term: half, host: host() }, w.args), 2);
      assert.deepEqual([half.words(), readdirSync(w.dir)], ['There is no bot here. Nothing was stopped.', []]);
      writeFileSync(w.run, 'a file where the folder should be');
      const term = terminal();
      assert.equal(runKill({ term, host: host() }, w.args), 2);
      assert.ok(term.words().includes('Nothing was stopped.') && term.words().includes("Close the bot's window to end it."), term.words());
      assert.ok(!term.words().includes('KILL is set'));
    });
  });

  it('P290: a KILL that is there and cannot be written (a folder of that name): it stays set, exit 0, and what to do about a program that waits (P)', async () => {
    await fresh((w) => {
      mkdirSync(w.kill, { recursive: true });
      const term = terminal();
      assert.equal(runKill({ term, host: host() }, w.args), 0);
      assert.equal(term.words(), 'KILL was set already and stays set. It could not be marked as new: if a .\\fomo reset-halt is waiting for its code, close that window.');
      assert.ok(createKillSentinel(w.run).present());
      assert.deepEqual(readdirSync(w.kill), []);
    });
  });

  it('9: a set-up folder: the next start of the bot has KILL on', async () => {
    await ready((w) => {
      assert.equal(boot(w).killOn, false);
      assert.equal(runKill({ term: terminal(), host: host() }, w.args), 0);
      assert.equal(boot(w).killOn, true);
    });
  });
});

describe('the real programs, one process each (P261)', () => {
  const CLI = path.resolve(import.meta.dirname, '../../../src/cli');
  const run = (name: string, args: readonly string[], flags: readonly string[], env: Record<string, string> = {}): Promise<{ readonly code: unknown; readonly out: string; readonly err: string }> =>
    new Promise((resolve) => {
      const system = Object.fromEntries(['SystemRoot', 'TEMP', 'USERPROFILE'].flatMap((n) => (process.env[n] === undefined ? [] : [[n, process.env[n]]])));
      const child = execFile(process.execPath, [...flags, path.join(CLI, `${name}.ts`), ...args], { env: { ...system, ...env }, timeout: 20_000 }, (e, out, err) => {
        resolve({ code: e === null ? 0 : e.code, out, err: err.replace(/^\(.*Warning.*\)?.*\n|^\(Use `node.*\n/gm, '') });
      });
      child.stdin?.end('0.55\n0.55\n');
    });

  it('7, 8, 10: no terminal (pipes): the exit code and the words, whatever waits in the pipe; kill needs neither flags nor a terminal; a wrong runtime is 78', async () => {
    await ready(async (w) => {
      const before = tree(w.base);
      const [setup, pair, reset] = await Promise.all([
        run('setup', w.args, []), // Node's flags are missing
        run('pair', w.args, ALLOWED_EXEC_ARGV),
        run('reset-halt', [...w.args, '--clear-kill'], ALLOWED_EXEC_ARGV),
      ]);
      assert.equal(setup.code, 78, setup.out + setup.err);
      assert.ok(setup.out.length > 0 && !setup.out.includes('PowerShell window'), setup.out);
      for (const r of [pair, reset]) {
        assert.deepEqual([r.code, r.out.trim(), r.err], [2, 'Run this in a PowerShell window.', '']);
      }
      assert.deepEqual(tree(w.base), before);
      const [kill, nowhere] = await Promise.all([run('kill', w.args, [], { LIVE: 'no' }), run('kill', ['--data', path.join(w.base, 'nowhere')], [])]);
      assert.deepEqual([kill.code, kill.out.trim()], [0, DONE_LINE]);
      assert.deepEqual([nowhere.code, nowhere.out.trim()], [2, 'There is no bot here. Nothing was stopped.'], 'its exit code is the answer (P)');
      assert.ok(existsSync(w.kill));
    });
  });
});
const DONE_LINE = 'KILL is set. No new buys. A running bot sees it within a second or two, a stopped one at its next start. It sells nothing: /panic sells. To lift it: .\\fomo reset-halt --clear-kill';
