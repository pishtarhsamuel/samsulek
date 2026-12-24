// `fomo start` as a real process: signals, kill -9, an uncaught error, and what loading a file of src/ does (docs/PHASE3_DESIGN.md
// s.24.27, P261 and part 5; step 3k-8c, tests 14, 16, 17 and 19; written before src/cli/start.ts). Readings:
// - R727: the child runs the file's real last block with its real signal handlers over a replaced fetch and WebSocket
//   (start-child.ts). It gets exactly the bot's flags, so it is not marked by tests/setup/no-secrets.ts (R710).
// - R728: Windows has no SIGINT to send to a child: these tests are for POSIX, and C170's part is the owner's PC.
// - R729: "opens no file" leaves out the source files themselves, which loading reads.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { ALLOWED_EXEC_ARGV } from '../../../src/core/runtime-check.ts';
import { provider } from '../app/engine-world.ts';
import { POSIX, ready, type World } from './owner-world.ts';
import { BOT_TOKEN, alerted, drive, freed, paired } from './start-world.ts';

const HALF = BOT_TOKEN.slice(BOT_TOKEN.indexOf(':') + 1);
interface Child {
  out(): string;
  kill(signal: NodeJS.Signals): void;
  /** Its exit code (a signal's name when that ended it), and how long it took from this call. */
  end(): Promise<{ readonly code: number | string; readonly ms: number }>;
  /** Waits until its output has this. */
  says(text: string): Promise<void>;
  sent(): readonly string[];
}
function child(w: World, mode: 'plain' | 'busy' | 'throw'): Child {
  const p = spawn(process.execPath, [...ALLOWED_EXEC_ARGV, path.join(import.meta.dirname, 'start-child.ts'), ...w.args], {
    env: { USERPROFILE: realpathSync(tmpdir()), FOMO_BOT_TOKEN: BOT_TOKEN, FOMO_TEST_CHILD: `${mode}|${w.base}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  for (const s of [p.stdout, p.stderr]) {
    s.on('data', (c: Buffer) => {
      out += c.toString('latin1');
    });
  }
  const ended = new Promise<number | string>((resolve) => {
    p.on('close', (code, signal) => {
      resolve(code ?? signal ?? 'none');
    });
  });
  return {
    out: () => out,
    kill: (signal) => void p.kill(signal),
    end: async () => {
      const from = Date.now();
      const timer = setTimeout(() => p.kill('SIGKILL'), 30_000);
      const code = await ended;
      clearTimeout(timer);
      return { code, ms: Date.now() - from };
    },
    says: async (text) => {
      for (const until = Date.now() + 20_000; !out.includes(text); await delay(20)) {
        assert.ok(Date.now() < until && p.exitCode === null, `no ${text} in: ${out}`);
      }
    },
    sent: () => (existsSync(path.join(w.base, 'sent')) ? readFileSync(path.join(w.base, 'sent'), 'utf8').trim().split('\n') : []),
  };
}

describe('cli/start.ts as a process', { skip: !POSIX }, () => {
  it('14, 16, 17: another start is refused beside it; SIGINT: `bot-stopped` once, exit 0, the lock free; the token in no environment (P)', async () => {
    await ready(async (w) => {
      const c = child(w, 'plain');
      try {
        await c.says('[bot-started]');
        await drive2(w, async (s) => {
          const second = await s.begin();
          assert.deepEqual([second.code(), second.term.words(), s.events], [2, 'The bot is running already.', []]);
        });
        for (const until = Date.now() + 10_000; c.sent().length === 0 || !existsSync(path.join(w.base, 'env')); await delay(50)) {
          assert.ok(Date.now() < until, c.out());
        }
        assert.deepEqual(JSON.parse(readFileSync(path.join(w.base, 'env'), 'utf8')), [false, true, false]);
        c.kill('SIGINT');
        assert.equal((await c.end()).code, 0, c.out());
      } finally {
        c.kill('SIGKILL');
      }
      freed(w);
      assert.equal(c.sent().filter((t) => t.includes('bot-stopped')).length, 1, c.sent().join());
      assert.ok(!c.out().includes(HALF) && !/\n\s+at /.test(c.out()), c.out());
    }, paired);
  });

  it('16: SIGTERM waits for a sale; the second signal ends the wait at once, and it is exit 0, not a killed process (P: `once`)', async () => {
    await ready(async (w) => {
      const c = child(w, 'busy');
      try {
        await c.says('[bot-started]');
        c.kill('SIGTERM');
        await delay(1_500);
        assert.ok(!c.out().includes('[bot-stopped'), 'it waits');
        c.kill('SIGTERM');
        const end = await c.end();
        assert.equal(end.code, 0, c.out());
        assert.ok(end.ms < 10_000, `${String(end.ms)} ms, never the 20 s`);
      } finally {
        c.kill('SIGKILL');
      }
      freed(w);
    }, paired);
  });

  it('14: an uncaught error whose message holds the token: `uncaught`, exit 1, nothing of the error (P)', async () => {
    await ready(async (w) => {
      const c = child(w, 'throw');
      try {
        assert.equal((await c.end()).code, 1, c.out());
      } finally {
        c.kill('SIGKILL');
      }
      assert.ok(c.out().includes('[uncaught]') && !c.out().includes(HALF) && !c.out().includes('an error that holds'), c.out());
      freed(w);
    }, paired);
  });

  it('17: kill -9, and a start: it works, and it counts the one before (P)', async () => {
    await ready(async (w) => {
      const c = child(w, 'plain');
      await c.says('[bot-started]');
      c.kill('SIGKILL');
      assert.equal((await c.end()).code, 'SIGKILL');
      const starts = JSON.parse(readFileSync(path.join(w.run, 'starts.json'), 'utf8')) as number[];
      assert.equal(starts.length, 1);
      await drive(w, provider({ slotMs: 214, wall: Date.now() }), async (s) => {
        const r = await s.begin({ token: null });
        await s.pass(1_000);
        assert.deepEqual([r.code(), alerted(r, 'bot-started')], [null, 1], r.term.words());
        assert.equal((JSON.parse(readFileSync(path.join(w.run, 'starts.json'), 'utf8')) as number[]).length, 2);
      });
    }, paired);
  });
});
/** As drive, for a folder another process holds: nothing is free at its end. */
async function drive2(w: World, fn: Parameters<typeof drive>[2]): Promise<void> {
  await assert.rejects(drive(w, provider({ slotMs: 214 }), fn), /the lock is free/);
}

describe('src/ (test 19)', () => {
  const SRC = path.resolve(import.meta.dirname, '../../../src');
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).sort();

  it('19: loading every file opens no file, timer, socket, database or listener, and the process ends by itself (P)', async () => {
    await ready(async (w) => {
      const script = path.join(w.base, 'load.mjs');
      writeFileSync(
        script,
        [
          "import fs from 'node:fs';",
          "import sqlite from 'node:sqlite';",
          "import 'node:process';", // Node opens the standard streams for whoever imports this: not our files' doing
          "import { syncBuiltinESMExports } from 'node:module';",
          'const seen = [];',
          "const isSource = (p) => /\\.(ts|mjs|json)$/.test(String(p)) || p instanceof URL;",
          "for (const name of ['openSync', 'readFileSync', 'writeFileSync', 'writeSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'renameSync', 'unlinkSync', 'rmSync', 'open', 'readFile', 'writeFile', 'createReadStream', 'createWriteStream', 'watch', 'watchFile']) {",
          '  const real = fs[name];',
          "  fs[name] = (...a) => { if (!isSource(a[0])) { seen.push(`fs.${name}`); } return real(...a); };",
          '}',
          "sqlite.DatabaseSync = class { constructor() { seen.push('database'); } };",
          "for (const name of ['setTimeout', 'setInterval', 'setImmediate', 'fetch']) {",
          '  const real = globalThis[name];',
          '  Object.defineProperty(globalThis, name, { value: (...a) => { seen.push(name); return real(...a); }, configurable: true, writable: true });',
          '}',
          "Object.defineProperty(globalThis, 'WebSocket', { value: class { constructor() { seen.push('WebSocket'); } }, configurable: true, writable: true });",
          'syncBuiltinESMExports();',
          'const listeners = () => JSON.stringify(process.eventNames().map((e) => [String(e), process.listenerCount(e)]).sort());',
          'const before = [listeners(), JSON.stringify(process.getActiveResourcesInfo())];',
          `for (const f of ${JSON.stringify(files.map((f) => pathToFileURL(path.join(SRC, f)).href))}) { await import(f); }`,
          'const after = [listeners(), JSON.stringify(process.getActiveResourcesInfo())];',
          "process.stdout.write(JSON.stringify({ seen, same: before[0] === after[0] && before[1] === after[1], after }));",
        ].join('\n'),
      );
      const p = spawn(process.execPath, ['--no-warnings', script], { env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000 });
      let out = '';
      p.stdout.on('data', (c: Buffer) => void (out += c.toString('utf8')));
      p.stderr.on('data', (c: Buffer) => void (out += c.toString('utf8')));
      const code = await new Promise((resolve) => {
        p.on('close', resolve);
      });
      assert.equal(code, 0, out);
      const got = JSON.parse(out) as { readonly seen: readonly string[]; readonly same: boolean };
      assert.deepEqual([got.seen, got.same], [[], true], out);
      assert.ok(files.length > 50 && files.includes(path.join('cli', 'start.ts')));
    });
  });

  it('19: no text of src/cli/ names a live mode but the refusal; process.exit stands only inside `if (import.meta.main)`', () => {
    const allowed = new Set(['LIVE', 'LIVE is set. This bot only trades on paper. Remove it: Remove-Item Env:LIVE']);
    let exits = 0;
    for (const f of files.filter((x) => x.startsWith(`cli${path.sep}`))) {
      const sf = ts.createSourceFile(f, readFileSync(path.join(SRC, f), 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node, main: boolean): void => {
        if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) && !allowed.has(n.text)) {
          assert.doesNotMatch(n.text, /\blive\b|--mode/i, f);
        }
        if (ts.isPropertyAccessExpression(n) && ['exit', 'exitCode', 'reallyExit', 'abort'].includes(n.name.text) && n.expression.getText() === 'process') {
          assert.ok(main && n.name.text === 'exit', `${f}: ${n.getText()}`);
          exits += 1;
        }
        ts.forEachChild(n, (c) => {
          visit(c, main || (ts.isIfStatement(n) && n.expression.getText() === 'import.meta.main' && c === n.thenStatement));
        });
      };
      visit(sf, false);
    }
    assert.equal(exits, 5, 'one for each program');
  });
});
