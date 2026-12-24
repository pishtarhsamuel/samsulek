// `fomo setup` (docs/PHASE3_DESIGN.md s.24.27, P261, P264, P265 and part 4; step 3k-8b, test 7; written before src/cli/setup.ts).
// Readings:
// - R705: "nothing changed" is every path below the temp folder with its mode, its time and its content, before and after.
// - R706: "a kill after each of steps 6, 7 and 8" is shown on pictures of the folder: one is taken at every reading of the clock
//   and of every line said, which is what a power cut at that moment leaves; the state right before the rename is made by hand.
// - R707: the words for a wrong amount are free; the two questions and the last sentence are the design's.
// - R708: `setup-not-closed` has no test: only another process that opens setup.sqlite in the middle could cause it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runSetup } from '../../../src/cli/setup.ts';
import { PLACES } from '../../../src/cli/terminal.ts';
import { readConfigHistory } from '../../../src/storage/repo-config.ts';
import { takeRunLock } from '../../../src/storage/run-lock.ts';
import { count } from '../storage/helpers.ts';
import { POSIX, boot, fresh, host, left, ready, terminal, tree, type Answer, type World } from './owner-world.ts';

const FIRST = 'Paper amount in SOL (recommended: 0.55):';
const AGAIN = 'Type it again. It cannot be changed later:';
const THERE = 'The bot is set up already. The paper amount cannot be changed (D7). Nothing was changed.';
const WORK = 'setup.sqlite';

async function set(w: World, answers: readonly Answer[] = ['0.55', '0.55']): Promise<{ readonly code: number; readonly words: string; readonly asked: readonly string[] }> {
  const term = terminal(answers);
  const h = host();
  const code = await runSetup(w.parts(term, h), w.args);
  left(w, term, h);
  return { code, words: term.words(), asked: term.asked };
}
/** One deposit, one version, and a database the bot starts on. */
function whole(w: World, amount = '550000000'): void {
  w.db((db) => {
    assert.deepEqual(
      db.all('SELECT mode, sol, total_deposits, total_withdrawals FROM ledger_accounts ORDER BY mode').map((r) => ({ ...r })),
      [
        { mode: 'live', sol: '0', total_deposits: '0', total_withdrawals: '0' },
        { mode: 'paper', sol: amount, total_deposits: amount, total_withdrawals: '0' },
      ],
    );
    assert.equal(readConfigHistory(db).length, 1);
    assert.equal(count(db, 'audit_log'), 2n, 'the two rows of one setup');
  });
  assert.deepEqual(readdirSync(w.dir).filter((n) => n.startsWith('setup')), []);
  const report = boot(w);
  assert.deepEqual([report.killOn, report.halts], [false, []]);
}

describe('cli/setup.ts: what it makes', () => {
  it('7: the four folders (0700), the database, and the design\'s words; the result starts', async () => {
    await fresh(async (w) => {
      const r = await set(w);
      assert.equal(r.code, 0, r.words);
      assert.deepEqual(r.asked, [FIRST, AGAIN]);
      assert.equal(r.words, `${FIRST} ${AGAIN} Set up. Paper account: 0.55 SOL. No real money is involved. Next: .\\fomo start`);
      for (const d of [w.dir, ...[PLACES.runDir, PLACES.copyDir, PLACES.logDir].map((n) => path.join(w.dir, n))]) {
        assert.ok(statSync(d).isDirectory());
        if (POSIX) {
          assert.equal(statSync(d).mode & 0o777, 0o700, d);
        }
      }
      whole(w);
    });
  });

  it('7: from 1 lamport to 2 SOL', async () => {
    for (const [text, amount] of [['0.000000001', '1'], ['2', '2000000000']] as const) {
      await fresh(async (w) => {
        const r = await set(w, [text, text]);
        assert.equal(r.code, 0, r.words);
        assert.ok(r.words.includes(`Paper account: ${text} SOL.`), r.words);
        whole(w, amount);
      });
    }
  });

  it('7: twice: refused, one deposit, not a byte changed (P); with the lock held by a running bot too', async () => {
    await fresh(async (w) => {
      assert.equal((await set(w)).code, 0);
      const before = tree(w.base);
      const again = await set(w, ['1', '1']);
      assert.deepEqual([again.code, again.words, again.asked], [2, THERE, []]);
      assert.deepEqual(tree(w.base), before);
      const lock = takeRunLock(w.run);
      const term = terminal(['1', '1']);
      assert.equal(await runSetup(w.parts(term), w.args), 2);
      assert.equal(term.words(), THERE);
      lock?.release();
      whole(w);
    });
  });
});

describe('cli/setup.ts: refused, and the folder tree as it was', () => {
  const refused = async (w: World, answers: readonly Answer[], asked: number): Promise<string> => {
    const before = tree(w.base);
    const r = await set(w, answers);
    assert.equal(r.code, 2, r.words);
    assert.equal(r.asked.length, asked, r.words);
    assert.deepEqual(tree(w.base), before, r.words);
    assert.ok(!r.words.includes('Set up.'), r.words);
    return r.words;
  };

  it('7: a wrong amount, Enter alone, none, or another one the second time (P: folders made before the questions)', async () => {
    await fresh(async (w) => {
      for (const bad of ['0', '0.0', '2.000000001', '3', '0,55', '.5', '5.', '-1', '1e0', ' 1', '0.0000000001', 'half', '', null]) {
        await refused(w, [bad, bad], 1);
      }
      for (const second of ['0.56', '0,55', '', null, 'yes']) {
        await refused(w, ['0.55', second], 2);
      }
      assert.deepEqual(readdirSync(w.base), []);
    });
  });

  it('7: no terminal comes first: its words, and nothing is asked', async () => {
    await fresh(async (w) => {
      const term = terminal(['0.55', '0.55'], { interactive: false });
      const h = host();
      assert.equal(await runSetup(w.parts(term, h), ['--data', path.join(w.base, 'OneDrive', 'x')]), 2);
      assert.deepEqual([term.words(), term.asked], ['Run this in a PowerShell window.', []]);
      left(w, term, h);
      assert.deepEqual(readdirSync(w.base), []);
    });
  });

  it('7: the checks of every program: a runtime that is wrong, extra words, a LIVE variable: 78, nothing asked or made', async () => {
    await fresh(async (w) => {
      for (const [h, args] of [
        [host({}, { execArgv: [] }), w.args],
        [host({ LIVE: '' }), w.args],
        [host(), [...w.args, '--clear-kill']],
        [host(), []],
      ] as const) {
        const term = terminal(['0.55', '0.55']);
        assert.equal(await runSetup(w.parts(term, h), args), 78);
        assert.deepEqual(term.asked, []);
      }
      assert.deepEqual(readdirSync(w.base), []);
    });
  });

  it('7: a Windows path that OneDrive copies, on a network share, or outside the profile: the path rule, before any question and with nothing made', async () => {
    await fresh(async (w) => {
      const env = { USERPROFILE: 'C:\\Users\\x', OneDrive: 'C:\\Users\\x\\Cloud' };
      const cwd = readdirSync('.').length;
      for (const dir of ['C:\\Users\\x\\Cloud\\fomo\\data', 'C:\\Users\\x\\OneDrive - Work\\data', '\\\\server\\share\\data', '//server/share/data', 'C:\\fomo\\data', 'D:\\Users\\x\\data', 'C:\\Users\\xy\\data']) {
        const term = terminal(['0.55', '0.55']);
        assert.equal(await runSetup(w.parts(term, host(env, { platform: 'win32', uid: null })), ['--data', dir]), 2, dir);
        assert.ok(term.words().includes('boot:path') && term.asked.length === 0, `${dir}: ${term.words()}`);
      }
      assert.deepEqual([readdirSync(w.base), readdirSync('.').length], [[], cwd]);
    });
  });

  it('7: a link on the way, a file in the way: the path rule before "set up already"; no mode is changed by the look (P)', { skip: !POSIX }, async () => {
    await ready(async (w) => {
      const link = path.join(w.base, 'link');
      symlinkSync(path.dirname(w.dir), link);
      const before = tree(w.base);
      const term = terminal(['0.55', '0.55']);
      assert.equal(await runSetup(w.parts(term), ['--data', path.join(link, 'data')]), 2);
      assert.ok(term.words().includes('boot:path') && term.asked.length === 0, term.words());
      assert.deepEqual(tree(w.base), before);
    });
    await fresh(async (w) => {
      // the parent of the missing folder is behind a link
      mkdirSync(path.join(w.base, 'real'));
      symlinkSync(path.join(w.base, 'real'), path.dirname(w.dir));
      assert.ok((await refused(w, ['0.55', '0.55'], 0)).includes('boot:path'));
    });
    await fresh(async (w) => {
      mkdirSync(w.dir, { recursive: true });
      chmodSync(w.dir, 0o755);
      writeFileSync(w.run, 'a file');
      assert.ok((await refused(w, ['0.55', '0.55'], 0)).includes('boot:path'));
    });
    await fresh(async (w) => {
      mkdirSync(w.dir, { recursive: true });
      chmodSync(w.dir, 0o755);
      await refused(w, ['0', '0'], 1);
    });
  });

  it('7: another fomo program holds the lock: its words, and no database', async () => {
    await fresh(async (w) => {
      mkdirSync(w.run, { recursive: true, mode: 0o700 });
      const lock = takeRunLock(w.run);
      const term = terminal(['0.55', '0.55']);
      try {
        assert.equal(await runSetup(w.parts(term), w.args), 2);
      } finally {
        lock?.release();
      }
      assert.ok(term.words().endsWith('Another fomo program is running.'), term.words());
      assert.deepEqual(readdirSync(w.dir).filter((n) => n.includes('.sqlite')), []);
    });
  });

  it('7: set up by another window during the questions: seen under the lock, and left alone (P)', async () => {
    await fresh(async (w) => {
      const r = await set(w, [
        '1',
        () => {
          mkdirSync(w.dir, { recursive: true, mode: 0o700 });
          writeFileSync(w.file, 'the other setup');
          return '1';
        },
      ]);
      assert.equal(r.code, 2);
      assert.ok(r.words.endsWith(THERE), r.words);
      assert.equal(statSync(w.file).size, 15);
      assert.deepEqual(readdirSync(w.dir).filter((n) => n.startsWith('setup')), []);
    });
  });
});

describe('cli/setup.ts: cut off in the middle (P264)', () => {
  it('7: whatever a cut leaves, the next setup works or says that it is done: one deposit, and never a half database under the final name (P)', async () => {
    await fresh(async (first) => {
      const pictures: string[] = [];
      const picture = (): void => {
        if (existsSync(first.dir)) {
          const at = path.join(first.base, `cut-${pictures.length}`);
          cpSync(first.dir, at, { recursive: true });
          pictures.push(at);
        }
      };
      const term = terminal(['0.55', '0.55'], { onSay: picture });
      const parts = first.parts(term);
      const code = await runSetup(
        {
          ...parts,
          now: () => {
            picture();
            return parts.now();
          },
        },
        first.args,
      );
      assert.equal(code, 0, term.words());
      assert.ok(pictures.some((p) => existsSync(path.join(p, WORK))), 'one was taken while the database was being built');
      let done = 0;
      for (const p of pictures) {
        await fresh(async (w) => {
          mkdirSync(path.dirname(w.dir));
          renameSync(p, w.dir);
          const finished = existsSync(w.file);
          done += finished ? 1 : 0;
          const r = await set(w);
          assert.equal(r.code, finished ? 2 : 0, r.words);
          whole(w);
        });
      }
      assert.ok(done >= 1 && done < pictures.length, `${done} of ${pictures.length}`);
    });
  });

  it('7: an old setup.sqlite is deleted with its -wal and -shm, finished or junk; another amount counts (P)', async () => {
    await fresh(async (w) => {
      assert.equal((await set(w)).code, 0);
      renameSync(w.file, path.join(w.dir, WORK)); // the cut right before the rename
      const r = await set(w, ['1.5', '1.5']);
      assert.equal(r.code, 0, r.words);
      whole(w, '1500000000');
    });
    await fresh(async (w) => {
      mkdirSync(w.dir, { recursive: true, mode: 0o700 });
      for (const end of ['', '-wal', '-shm']) {
        writeFileSync(path.join(w.dir, WORK + end), 'junk'.repeat(2_000));
      }
      const r = await set(w);
      assert.equal(r.code, 0, r.words);
      whole(w);
    });
  });
});
