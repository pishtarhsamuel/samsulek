// What the five programs share (docs/PHASE3_DESIGN.md s.24.27, P261, P265, P266, P273 and part 3; step 3k-8a, test 6; written
// before src/cli/terminal.ts). A fake host and terminal; the real terminal in a child process whose three streams are pipes:
// raw mode, the echo and the backspace need a real window and are C170's, on the owner's PC. Every token here is made up.
// Readings:
// - R701: a refusal of several lines is said line by line, for `say` shows a line feed as '?'.
// - R702: the tests hold the exact words of the design only (`refusalText`, the LIVE line); a usage line names --data.
// - R703: `takeToken` with several spellings: all are deleted, and a value that is not empty is given.
// - R704: `openReady` never throws for a bad folder: it says one text and gives null (a union with a handle breaks the handle rule), and the design's words for a waiting upgrade.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOOT_REFUSALS, BootError } from '../../../src/app/storage-boot.ts';
import { EXIT, PLACES, TOKEN_NAME, begin, bootCodeOf, bootPaths, bootText, openReady, realHost, takeToken, typedCode, type Host, type Terminal } from '../../../src/cli/terminal.ts';
import { ALLOWED_EXEC_ARGV, NODE_VERSION, refusalText, runtimeRefusals } from '../../../src/core/runtime-check.ts';
import { MIGRATIONS, migrateWith } from '../../../src/storage/migrations.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { TEST_NOW, count, fileDb, migratedDb, removeDir, tempDir } from '../storage/helpers.ts';

const TOKEN = 'made-up-token-of-the-test';
const DATA = path.resolve('/fomo-data');
const LIVE_WORDS = 'LIVE is set. This bot only trades on paper. Remove it: Remove-Item Env:LIVE';

const host = (env: Host['env'] = {}, more: Partial<Host> = {}): Host => ({ env, execArgv: [...ALLOWED_EXEC_ARGV], version: NODE_VERSION, platform: process.platform, uid: process.getuid?.() ?? null, ...more });
function terminal(answers: readonly (string | null)[] = []): Terminal & { readonly said: string[]; readonly asked: { readonly prompt: string; readonly hidden: boolean }[] } {
  const said: string[] = [];
  const asked: { prompt: string; hidden: boolean }[] = [];
  return {
    said, asked,
    interactive: true,
    say: (t) => void said.push(t),
    ask: (prompt, o) => {
      asked.push({ prompt, hidden: o.hidden });
      return Promise.resolve(answers[asked.length - 1] ?? null);
    },
  };
}

describe('cli/terminal.ts: begin', () => {
  it('6: nothing wrong: the folder, the flags and the token, which is gone from the environment; nothing is said', () => {
    assert.deepEqual([{ ...EXIT }, { ...PLACES }, TOKEN_NAME], [{ ok: 0, fault: 1, refused: 2, config: 78 }, { dbFile: 'fomo.sqlite', copyDir: 'db-copies', runDir: 'run', logDir: 'logs' }, 'FOMO_BOT_TOKEN']);
    const h = host({ [TOKEN_NAME]: TOKEN, PATH: 'x' });
    const t = terminal();
    const b = begin(h, t, ['--data', DATA, '--clear-kill'], ['--clear-kill', '--rebase-peak']);
    assert.ok(typeof b === 'object');
    assert.deepEqual([b.dataDir, [...b.flags], b.token], [DATA, ['--clear-kill'], TOKEN]);
    assert.deepEqual([h.env, t.said], [{ PATH: 'x' }, []]);
    const pc = 'C:\\Users\\x\\AppData\\Local\\fomo';
    const onPc = begin(host({}, { platform: 'win32' }), terminal(), ['--data', pc], []);
    assert.ok(typeof onPc === 'object' && onPc.dataDir === pc, 'a Windows folder');
    assert.equal(begin(host({}, { platform: 'win32' }), terminal(), ['--data', 'C:fomo'], []), 78, 'relative to a drive');
    const bare = begin(host(), terminal(), ['--data', DATA], []);
    assert.ok(typeof bare === 'object' && bare.flags.size === 0 && bare.token === null);
  });

  it('6: the runtime first: its text, 78, before the token is touched', () => {
    for (const h of [host({ HTTP_PROXY: 'x', [TOKEN_NAME]: TOKEN }), host({ [TOKEN_NAME]: TOKEN }, { execArgv: [] }), host({ [TOKEN_NAME]: TOKEN }, { version: 'v1.0.0' })]) {
      const t = terminal();
      assert.equal(begin(h, t, ['--data', DATA], []), 78);
      assert.equal(t.said.join('\n'), refusalText(runtimeRefusals(h)));
      assert.ok(t.said.every((l) => !l.includes('\n')), 'line by line (R701)');
      assert.equal(h.env[TOKEN_NAME], TOKEN);
    }
  });

  it('6: arguments: 78 and a line that says how; the token is gone already (P), and nothing of it is said', () => {
    const wrong: readonly (readonly string[])[] = [
      [], ['--data'], ['--data', ''], ['--data', 'fomo-data'], ['--data', './fomo-data'], ['--data', DATA, '--data', DATA], ['--Data', DATA], [`--data=${DATA}`], ['--data=x'], [DATA],
      ['--mode', 'live', '--data', DATA], ['--data', DATA, '--mode', 'live'], ['--data', DATA, '--mode'], ['--data', DATA, '--clear-kill', '--clear-kill'], ['--data', DATA, '--Clear-Kill'],
      ['--data', DATA, 'more'], ['--data', DATA, ''], ['--data', DATA, TOKEN],
    ];
    for (const args of wrong) {
      const h = host({ [TOKEN_NAME]: TOKEN });
      const t = terminal();
      assert.equal(begin(h, t, args, ['--clear-kill']), 78, args.join(' '));
      assert.deepEqual(h.env, {}, args.join(' '));
      assert.ok(t.said.length > 0 && t.said.join('\n').includes('--data') && !t.said.join('\n').includes(TOKEN), t.said.join('\n'));
    }
    assert.equal(begin(host(), terminal(), ['--data', DATA, '--clear-kill'], []), 78, 'a flag this program does not know');
  });

  it('6: a name LIVE in any letter case, whatever its value, empty too: 78 and the design\'s words; the token is gone (P)', () => {
    for (const [name, value] of [['LIVE', 'true'], ['LIVE', ''], ['Live', 'false'], ['live', '0'], ['lIVe', 'no']] as const) {
      const h = host({ [name]: value, [TOKEN_NAME]: TOKEN });
      const t = terminal();
      assert.equal(begin(h, t, ['--data', DATA], []), 78, `${name}=${value}`);
      assert.deepEqual(t.said, [LIVE_WORDS]);
      assert.equal(Object.hasOwn(h.env, TOKEN_NAME), false);
    }
    assert.equal(typeof begin(host({ LIVELY: 'x', NOT_LIVE: 'y' }), terminal(), ['--data', DATA], []), 'object', 'another name is another name');
  });

  it('6: all wrong at once: one refusal at a time, in the order of the design (P)', () => {
    const env = { NODE_OPTIONS: 'x', LIVE: 'true', [TOKEN_NAME]: TOKEN };
    const all = host({ ...env });
    const first = terminal();
    assert.equal(begin(all, first, [], []), 78);
    assert.equal(first.said.join('\n'), refusalText(['NODE_OPTIONS']));
    const two = terminal();
    assert.equal(begin(host({ LIVE: 'true' }), two, [], []), 78);
    assert.ok(!two.said.join('\n').includes('LIVE') && two.said.join('\n').includes('--data'), 'the arguments before LIVE');
  });
});

describe('cli/terminal.ts: the parts', () => {
  it('6: takeToken: deleted in any letter case; null when unset or empty', () => {
    const cases: readonly (readonly [Host['env'], string | null])[] = [
      [{}, null],
      [{ [TOKEN_NAME]: '' }, null],
      [{ [TOKEN_NAME]: TOKEN }, TOKEN],
      [{ fomo_bot_token: TOKEN }, TOKEN],
      [{ Fomo_Bot_Token: '', [TOKEN_NAME]: TOKEN }, TOKEN],
      [{ [TOKEN_NAME]: TOKEN, fomo_bot_token: '' }, TOKEN],
    ];
    for (const [env, want] of cases) {
      const e = { ...env, KEEP: 'k', FOMO_BOT_TOKEN_2: 'other' };
      assert.equal(takeToken(e), want);
      assert.deepEqual(e, { KEEP: 'k', FOMO_BOT_TOKEN_2: 'other' });
    }
  });

  it('realHost: the environment itself, so that a delete is real', () => {
    const h = realHost();
    assert.equal(h.env, process.env);
    assert.deepEqual([h.execArgv, h.version, h.platform, h.uid], [process.execArgv, process.version, process.platform, process.getuid?.() ?? null]);
  });

  it('bootPaths: the four places, and of Windows the profile and the OneDrive folders that are set', () => {
    const h = host({ USERPROFILE: 'C:\\Users\\x', OneDrive: 'C:\\Users\\x\\OneDrive', OneDriveCommercial: 'C:\\Users\\x\\Work', HOME: '/root' }, { platform: 'win32', uid: null });
    assert.deepEqual(bootPaths(h, 'C:\\Users\\x\\fomo'), {
      dataDir: 'C:\\Users\\x\\fomo', dbFile: 'fomo.sqlite', copyDir: 'db-copies', runDir: 'run', platform: 'win32', uid: null,
      windows: { userProfile: 'C:\\Users\\x', oneDriveRoots: ['C:\\Users\\x\\OneDrive', 'C:\\Users\\x\\Work'] },
    });
    assert.deepEqual(bootPaths(host(), DATA).windows, { userProfile: null, oneDriveRoots: [] });
  });

  it('typedCode: the code is shown, and exactly it is wanted, once', async () => {
    for (const [answer, want] of [['K7Q2MX', true], ['k7q2mx', false], [' K7Q2MX', false], ['K7Q2M', false], ['', false], [null, false]] as const) {
      const t = terminal([answer, 'K7Q2MX']);
      assert.equal(await typedCode(t, 'K7Q2MX', 'This lifts the halts.'), want, String(answer));
      assert.equal(t.asked.length, 1, 'no second try');
      assert.equal(t.asked[0]?.hidden, false);
      const shown = [...t.said, t.asked[0]?.prompt].join('\n');
      assert.ok(shown.includes('K7Q2MX') && shown.includes('This lifts the halts.'), shown);
    }
  });

  it('bootText (P288): the rule in words for `boot:path` only; every other code alone, with what not to do; anything else is thrown on', () => {
    assert.equal(bootText(new BootError('path', 'the rule')), 'The data folder cannot be used: the rule (boot:path).');
    const others = BOOT_REFUSALS.filter((r) => r !== 'path');
    assert.ok(others.length > 10);
    for (const r of others) {
      assert.equal(bootText(new BootError(r, 'the words of the error')), `The start is refused (boot:${r}). Delete nothing, move nothing: see the runbook.`);
    }
    const other = new Error('x');
    assert.throws(() => bootText(other), (e) => e === other);
  });

  it('bootCodeOf: the code of a BootError, else null', () => {
    assert.equal(bootCodeOf(new BootError('path', 'why')), 'boot:path');
    for (const e of [new Error('x'), new StorageError('busy', 'x'), { code: 'boot:path' }, null, undefined, 'boot:path']) {
      assert.equal(bootCodeOf(e), null);
    }
  });
});

describe('cli/terminal.ts: openReady (P273)', () => {
  /** A data folder as setup leaves it, its database at `version` (null: none). */
  function withData(version: number | null, fn: (dir: string, file: string) => void): void {
    const dir = realpathSync(tempDir('fomo-ready-'));
    try {
      mkdirSync(path.join(dir, PLACES.runDir), { mode: 0o700 });
      mkdirSync(path.join(dir, PLACES.copyDir), { mode: 0o700 });
      const file = path.join(dir, PLACES.dbFile);
      if (version === MIGRATIONS.length) {
        migratedDb(file).close();
      } else if (version !== null) {
        const db = fileDb(file);
        migrateWith(db, MIGRATIONS.slice(0, version), { now: () => TEST_NOW, backupDir: path.join(dir, PLACES.copyDir), nodeVersion: NODE_VERSION, allowFresh: true });
        db.close();
      }
      fn(dir, file);
    } finally {
      removeDir(dir);
    }
  }
  // the Windows rule wants the data under the user's profile
  const h = host({ USERPROFILE: realpathSync(tmpdir()) });
  const why = (dir: string): string => {
    const t = terminal();
    assert.equal(openReady(h, t, dir, () => TEST_NOW), null);
    assert.equal(t.said.length, 1);
    return t.said[0]!;
  };

  it('a finished database: a handle that can write', () => {
    withData(MIGRATIONS.length, (dir) => {
      const t = terminal();
      const db = openReady(h, t, dir, () => TEST_NOW);
      assert.ok(db !== null, t.said.join());
      assert.deepEqual(t.said, []);
      try {
        assert.equal(db.readOnly, false);
        assert.equal(db.transaction((tx) => tx.run("UPDATE flags SET updated_at = updated_at WHERE id = 1")), 1);
      } finally {
        db.close();
      }
    });
  });

  it('an upgrade waits: "start the bot once first", and neither the database nor the copies change (P: upgraded here)', () => {
    withData(MIGRATIONS.length - 1, (dir, file) => {
      assert.match(why(dir), /start the bot once first/i);
      const db = fileDb(file, false);
      try {
        assert.equal(count(db, 'schema_migrations'), BigInt(MIGRATIONS.length - 1));
      } finally {
        db.close();
      }
      assert.deepEqual(readdirSync(path.join(dir, PLACES.copyDir)), []);
    });
  });

  it('a finished database in a folder the boot would refuse: its run folder is missing, or it is reached by a link: a text (P: the folder not checked)', () => {
    withData(MIGRATIONS.length, (dir) => {
      if (process.platform !== 'win32') {
        const link = `${dir}-link`;
        symlinkSync(dir, link);
        try {
          why(link);
        } finally {
          unlinkSync(link);
        }
      }
      rmdirSync(path.join(dir, PLACES.runDir));
      why(dir);
    });
  });

  it('no database, an empty one, junk, or no folder: a text, never a throw, and nothing is made', () => {
    withData(null, (dir, file) => {
      assert.ok(!/start the bot once first/i.test(why(dir)));
      assert.equal(existsSync(file), false);
      writeFileSync(file, '');
      why(dir);
      writeFileSync(file, 'not a database\n'.repeat(100));
      why(dir);
      why(path.join(dir, 'nowhere'));
      assert.equal(existsSync(path.join(dir, 'nowhere')), false);
    });
  });
});

describe('cli/terminal.ts: the real terminal, on pipes', () => {
  const FILE = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/cli/terminal.ts')).href;
  const NO_SECRETS = pathToFileURL(path.resolve(import.meta.dirname, '../../setup/no-secrets.ts')).href;
  const FLAGS = ['--frozen-intrinsics', '--disallow-code-generation-from-strings', '--no-warnings', '--import', NO_SECRETS];

  /** Runs `body` with `t`, a real terminal; `input` goes to its stdin, which stays open. */
  async function child(body: string, input: string, closeStdout = false): Promise<{ readonly code: number | null; readonly out: string; readonly err: string; readonly note: string | null }> {
    const dir = tempDir('fomo-term-');
    try {
      const script = path.join(dir, 'child.mjs');
      const note = path.join(dir, 'note');
      writeFileSync(script, [`import { realTerminal } from ${JSON.stringify(FILE)};`, "import { writeFileSync } from 'node:fs';", `const note = (v) => writeFileSync(${JSON.stringify(note)}, JSON.stringify(v));`, 'const t = realTerminal();', body].join('\n'));
      const p = spawn(process.execPath, [...FLAGS, script], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (c: Buffer) => void (out += c.toString('latin1')));
      p.stderr.on('data', (c: Buffer) => void (err += c.toString('latin1')));
      p.stdin.on('error', () => undefined);
      p.stdin.write(input);
      if (closeStdout) {
        p.stdout.destroy();
      }
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          p.kill('SIGKILL');
          reject(new Error(`the child did not end: ${err}`));
        }, 20_000);
        p.on('close', (c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });
      return { code, out, err, note: existsSync(note) ? readFileSync(note, 'utf8') : null };
    } finally {
      removeDir(dir);
    }
  }

  it('6: no terminal: ask gives null at once, hidden or not, whatever waits in the pipe, and the process can end', async () => {
    const r = await child("note([t.interactive, await t.ask('Token: ', { hidden: true }), await t.ask('Code: ', { hidden: false })]);", 'typed\nmore\n');
    assert.deepEqual([r.code, r.note, r.err], [0, '[false,null,null]', '']);
    assert.ok(!r.out.includes('typed'));
  });

  it("6: say: one line of printable ASCII; a control character, a line feed or a letter outside ASCII is '?'", async () => {
    const texts = ['plain ~ text', 'red \x1b[31m', 'two\nlines\r', 'tab\tbell\x07 nul\x00 del\x7f', 'caf\u00e9 \u20ac', ''];
    const r = await child(`for (const x of ${JSON.stringify(texts)}) { t.say(x); }`, '');
    assert.deepEqual([r.code, r.err], [0, '']);
    assert.equal(r.out, ['plain ~ text', 'red ?[31m', 'two?lines?', 'tab?bell? nul? del?', 'caf? ?', '', ''].join('\n'));
  });

  it('6: a closed pipe does not end the bot', async () => {
    const r = await child("for (let i = 0; i < 20; i += 1) { t.say('x'.repeat(1000)); await new Promise((d) => setTimeout(d, 10)); }\nnote('alive');", '', true);
    assert.deepEqual([r.code, r.note, r.err], [0, '"alive"', '']);
  });
});
