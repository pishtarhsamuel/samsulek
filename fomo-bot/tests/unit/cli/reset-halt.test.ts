// `fomo reset-halt [--clear-kill]` (docs/PHASE3_DESIGN.md s.24.27, P270, P271, P273 and part 4; step 3k-8b, test 10; written before
// src/cli/reset-halt.ts). Readings:
// - R712: whether "Nothing is set." and KILL without its flag are exit 0 or 2 is open in the design: the test takes both.
// - R713: "a throw after the COMMIT" is a KILL file that cannot be deleted (a folder of that name): what is on the disk then is
//   what a death between steps 5 and 6 leaves, KILL lifted in the database and its file still there.
// - R714: the code in "One halt cannot be lifted yet: <code>" is not held to a value: the design does not say which code it is.
// - R715: the source of KILL is shown by its stored word (cli, telegram, sentinel), in one line with "KILL".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runKill } from '../../../src/cli/kill.ts';
import { runResetHalt } from '../../../src/cli/reset-halt.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import { MIGRATIONS, migrateWith } from '../../../src/storage/migrations.ts';
import { readFlags, readHalts, setHalt, setKill, type KillSource } from '../../../src/storage/repo-flags.ts';
import { takeRunLock } from '../../../src/storage/run-lock.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { count, dump, fileDb, rawDb, tamper } from '../storage/helpers.ts';
import { T, boot, codeIn, fresh, host, left, ready, terminal, tree, type Answer, type FakeTerminal, type World } from './owner-world.ts';

const AT = T + 60_000; // the time the fake clock gives
const LIFTED = 'Lifted. New buys may start 15 minutes later at the earliest.';
const NOTHING = 'Nothing was changed.';
const FILE_ONLY = 'KILL (only the file)';

const halted = (...reasons: string[]) => (db: Db): void => {
  db.transaction((tx) => {
    for (const r of reasons) {
      setHalt(tx, r, T);
    }
  });
};
const killed = (source: KillSource) => (db: Db): void => {
  db.transaction((tx) => setKill(tx, T, source));
};
const both = (...fns: ((db: Db) => void)[]) => (db: Db): void => {
  fns.forEach((f) => {
    f(db);
  });
};
async function reset(w: World, flag: boolean, answer: Answer = codeIn(w.rng), onlyRead = false): Promise<{ readonly code: number; readonly words: string; readonly term: FakeTerminal }> {
  const term = terminal([answer, codeIn(w.rng)]);
  const h = host();
  const code = await runResetHalt(w.parts(term, h), flag ? [...w.args, '--clear-kill'] : w.args);
  left(w, term, h, onlyRead);
  assert.ok(term.asked.length <= 1, 'one question, once');
  return { code, words: term.words(), term };
}
const flags = (w: World): { readonly kill: string | null; readonly halts: readonly string[]; readonly cleared: number | null } =>
  w.db((db) => ({ kill: readFlags(db).kill?.source ?? null, halts: readHalts(db).map((h) => h.reason), cleared: readFlags(db).haltClearedAt }));
const actions = (w: World): unknown[] => w.db((db) => db.all('SELECT action FROM audit_log ORDER BY id').map((r) => r['action'])).slice(2);

describe('cli/reset-halt.ts: before the question', () => {
  it('10: no terminal; wrong arguments; no run folder: each with its words, and nothing changed', async () => {
    await ready(async (w) => {
      const before = tree(w.base);
      const silent = terminal([], { interactive: false });
      assert.equal(await runResetHalt(w.parts(silent), w.args), 2);
      assert.equal(silent.words(), 'Run this in a PowerShell window.');
      for (const args of [[...w.args, '--clear-kill', '--clear-kill'], [...w.args, '--force'], ['--clear-kill']]) {
        assert.equal(await runResetHalt(w.parts(terminal()), args), 78);
      }
      assert.deepEqual(tree(w.base), before);
    }, halted('a-halt'));
    await fresh(async (w) => {
      mkdirSync(w.dir, { recursive: true, mode: 0o700 });
      const before = tree(w.base);
      const term = terminal();
      assert.equal(await runResetHalt(w.parts(term), w.args), 2);
      assert.match(term.words(), /run \.\\fomo setup first/i);
      assert.deepEqual(tree(w.base), before);
    });
  });

  it('10: the bot runs: its words, and nothing read, asked or changed (P)', async () => {
    await ready(async (w) => {
      writeFileSync(w.kill, 'KILL\n');
      const before = tree(w.base);
      const lock = takeRunLock(w.run);
      const term = terminal([codeIn(w.rng)]);
      try {
        assert.equal(await runResetHalt(w.parts(term), [...w.args, '--clear-kill']), 2);
      } finally {
        lock?.release();
      }
      assert.deepEqual([term.words(), term.asked], ['Stop the bot first: Ctrl+C in its window.', []]);
      assert.deepEqual(tree(w.base), before);
    }, halted('a-halt'));
  });

  it('10: a database that waits for an upgrade: "start the bot once first", still the old version, the KILL file kept', async () => {
    await fresh(async (w) => {
      for (const d of [w.run, path.join(w.dir, PLACES.copyDir)]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      const old = MIGRATIONS.length - 1;
      const db = fileDb(w.file);
      migrateWith(db, MIGRATIONS.slice(0, old), { now: () => T, backupDir: path.join(w.dir, PLACES.copyDir), nodeVersion: 'v26.13.0', allowFresh: true });
      db.close();
      writeFileSync(w.kill, 'KILL\n');
      const r = await reset(w, true, codeIn(w.rng), true);
      assert.equal(r.code, 2);
      assert.match(r.words, /start the bot once first/i);
      assert.deepEqual([r.term.asked.length, w.db((d) => count(d, 'schema_migrations')), existsSync(w.kill)], [0, BigInt(old), true]);
    });
  });

  it('10: nothing set: "Nothing is set.", with and without the flag, no question, not a byte changed', async () => {
    await ready(async (w) => {
      const before = tree(w.base, true);
      for (const flag of [false, true]) {
        const r = await reset(w, flag);
        assert.deepEqual([r.words, r.term.asked], ['Nothing is set.', []]);
        assert.ok([0, 2].includes(r.code), String(r.code));
      }
      assert.deepEqual(tree(w.base, true), before);
    });
  });

  it('10: KILL alone without the flag: how to lift it, no question, nothing changed; from the database, the file, or both', async () => {
    const HOW = 'KILL is set. To lift it: .\\fomo reset-halt --clear-kill';
    for (const [stored, file] of [['telegram', false], [null, true], ['sentinel', true]] as const) {
      await ready(async (w) => {
        if (file) {
          writeFileSync(w.kill, 'KILL\n');
        }
        const before = tree(w.base, true);
        const r = await reset(w, false);
        assert.ok(r.words.endsWith(HOW) && r.term.asked.length === 0 && [0, 2].includes(r.code), r.words);
        assert.ok(stored === null ? r.words.includes(FILE_ONLY) : r.term.shown.some((l) => l.includes('KILL') && l.includes(stored)), r.words);
        assert.deepEqual(tree(w.base, true), before);
      }, stored === null ? undefined : killed(stored));
    }
  });
});

describe('cli/reset-halt.ts: the code', () => {
  it('10: each reason on a line of its own before the question; a wrong code or none: "Nothing was changed.", and that is true (P)', async () => {
    const wrong: readonly ((right: string) => string | null)[] = [() => null, () => '', () => 'zzzzzz', (c) => c.toUpperCase() + 'x', (c) => `${c} `, (c) => c.slice(0, 5), () => '--clear-kill'];
    await ready(async (w) => {
      writeFileSync(w.kill, 'KILL\n');
      const before = tree(w.base, true);
      for (const make of wrong) {
        const r = await reset(w, true, (prompt) => make(codeIn(w.rng)(prompt)));
        assert.equal(r.code, 2, r.words);
        assert.ok(r.words.endsWith(NOTHING), r.words);
        const at = r.term.shown.indexOf(r.term.asked[0] ?? '');
        for (const reason of ['daily-stop-twice:paper', 'some-halt']) {
          assert.equal(r.term.shown.slice(0, at).filter((l) => l.includes(reason)).length, 1, r.words);
        }
        assert.ok(!r.term.shown.slice(0, at).some((l) => l.includes('daily-stop-twice:paper') && l.includes('some-halt')));
      }
      assert.deepEqual(tree(w.base, true), before);
      assert.equal(new Set(w.rng.nonces).size, wrong.length, 'a fresh code each time');
    }, both(halted('some-halt', 'daily-stop-twice:paper'), killed('cli')));
  });
});

describe('cli/reset-halt.ts: what is lifted', () => {
  it('10: halts alone: lifted, the wait set, one owner row (P: the wait not set)', async () => {
    await ready(async (w) => {
      const r = await reset(w, false);
      assert.deepEqual([r.code, r.words.endsWith(LIFTED)], [0, true], r.words);
      assert.ok(!r.words.includes('KILL'), r.words);
      assert.deepEqual(flags(w), { kill: null, halts: [], cleared: AT });
      assert.deepEqual(actions(w).slice(-1), ['server:reset-halt']);
      boot(w);
    }, halted('some-halt', 'another-halt'));
  });

  it('10: halts and KILL without the flag: the halts go, "KILL stays set.", the flag and the file stay to the byte (P)', async () => {
    for (const stored of [true, false]) {
      await ready(async (w) => {
        writeFileSync(w.kill, 'KILL\nKILL\n');
        const r = await reset(w, false);
        assert.deepEqual([r.code, r.words.includes('KILL stays set.'), r.words.endsWith(LIFTED)], [0, true, true], r.words);
        assert.deepEqual(flags(w), { kill: stored ? 'telegram' : null, halts: [], cleared: AT });
        assert.equal(readFileSync(w.kill, 'utf8'), 'KILL\nKILL\n');
        assert.equal(boot(w).killOn, true);
      }, both(halted('some-halt'), stored ? killed('telegram') : () => undefined));
    }
  });

  it('10: KILL with the flag: from the database, with or without halts and the file: all gone, the wait set, and the bot starts without KILL', async () => {
    for (const [file, halts] of [[false, false], [true, false], [true, true]] as const) {
      await ready(async (w) => {
        if (file) {
          writeFileSync(w.kill, 'KILL\n');
        }
        const r = await reset(w, true);
        assert.deepEqual([r.code, r.words.endsWith(LIFTED), r.words.includes('KILL stays set.')], [0, true, false], r.words);
        assert.deepEqual([flags(w), existsSync(w.kill)], [{ kill: null, halts: [], cleared: AT }, false]);
        assert.deepEqual(actions(w).slice(halts ? -2 : -1), halts ? ['server:reset-halt', 'server:clear-kill'] : ['server:clear-kill']);
        assert.equal(boot(w).killOn, false);
      }, both(killed('sentinel'), halts ? halted('some-halt') : () => undefined));
    }
  });

  it('10: the file alone: "only the file", stored first and then cleared, so it has its rows and the wait of D6 (P)', async () => {
    await ready(async (w) => {
      writeFileSync(w.kill, '');
      const r = await reset(w, true);
      assert.deepEqual([r.code, r.words.includes(FILE_ONLY), r.words.endsWith(LIFTED)], [0, true, true], r.words);
      assert.deepEqual(actions(w), ['engine:kill-set', 'server:clear-kill']);
      assert.deepEqual([flags(w), existsSync(w.kill)], [{ kill: null, halts: [], cleared: AT }, false]);
    });
  });

  it('10: a held jump: no halt can be lifted, so KILL, its file and every halt stay (P271; P: two transactions, or the file first)', async () => {
    await ready(async (w) => {
      tamper(w.file, `UPDATE day_state SET jump_pending = 1, jump_held_equity = '5', jump_held_at = ${T}, last_equity = '7', peak = '9' WHERE mode = 'paper';`);
      writeFileSync(w.kill, 'KILL\n');
      const before = w.db(dump);
      const r = await reset(w, true);
      assert.equal(r.code, 2, r.words);
      assert.match(r.words, /One halt cannot be lifted yet: [a-z0-9:_-]+\. Nothing was changed\.$/);
      assert.equal(w.db(dump), before);
      assert.equal(readFileSync(w.kill, 'utf8'), 'KILL\n');
    }, both(halted('peak-halt:paper', 'some-halt'), killed('cli')));
  });

  it('10: another program writes meanwhile: busy, exit 2, everything as before', async () => {
    await ready(async (w) => {
      writeFileSync(w.kill, 'KILL\n');
      const before = w.db(dump);
      const other = rawDb(w.file);
      const term = terminal([
        (prompt) => {
          other.exec('BEGIN IMMEDIATE');
          return codeIn(w.rng)(prompt);
        },
      ]);
      try {
        assert.equal(await runResetHalt(w.parts(term), [...w.args, '--clear-kill']), 2);
      } finally {
        other.close();
      }
      assert.ok(term.words().endsWith('The database is busy. Try again in a minute.'), term.words());
      assert.deepEqual([w.db(dump), existsSync(w.kill)], [before, true]);
    }, both(halted('some-halt'), killed('cli')));
  });
});

describe('cli/reset-halt.ts: the KILL file after the commit', () => {
  it('10: .\\fomo kill during the question: the new file stays, its words, exit 1, and the next start has KILL (P)', async () => {
    await ready(async (w) => {
      writeFileSync(w.kill, 'KILL\n');
      const r = await reset(w, true, (prompt) => {
        assert.equal(runKill({ term: terminal(), host: host() }, w.args), 0);
        return codeIn(w.rng)(prompt);
      });
      assert.equal(r.code, 1, r.words);
      assert.ok(r.words.endsWith('A newer KILL was set meanwhile. It stays.'), r.words);
      assert.ok(!r.words.includes('Lifted.'), r.words);
      assert.equal(readFileSync(w.kill, 'utf8'), 'KILL\nKILL\n');
      assert.deepEqual(flags(w), { kill: null, halts: [], cleared: AT });
      assert.equal(boot(w).killOn, true);
    }, both(halted('some-halt'), killed('cli')));
  });

  it('10: a first KILL file made during the question is not deleted either: its words, exit 1, and the next start has KILL', async () => {
    await ready(async (w) => {
      const r = await reset(w, true, (prompt) => {
        assert.equal(runKill({ term: terminal(), host: host() }, w.args), 0);
        return codeIn(w.rng)(prompt);
      });
      assert.equal(r.code, 1, r.words);
      assert.ok(r.words.endsWith('A newer KILL was set meanwhile. It stays.') && !r.words.includes('Lifted.'), r.words);
      assert.ok(existsSync(w.kill));
      assert.equal(boot(w).killOn, true);
    }, killed('telegram'));
  });

  it('10: a file that cannot be deleted: its words, exit 1; the next start sets KILL again (R713, P: deleted before the commit, or not said)', async () => {
    await ready(async (w) => {
      mkdirSync(w.kill);
      const r = await reset(w, true);
      assert.equal(r.code, 1, r.words);
      assert.ok(r.words.endsWith('The KILL file could not be deleted, so KILL comes back at the next start. Run this again.'), r.words);
      assert.ok(!r.words.includes('Lifted.'), r.words);
      assert.deepEqual(flags(w), { kill: null, halts: [], cleared: AT });
      assert.equal(boot(w).killOn, true);
      assert.equal(flags(w).kill, 'sentinel');
    }, killed('cli'));
  });
});
