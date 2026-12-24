// The run lock (docs/PHASE3_DESIGN.md s.24.27, P260 and part 3; step 3k-8a, tests 1 and 2; written before src/storage/run-lock.ts):
// one bot per data folder, held by an open exclusive transaction for as long as the process lives. Real child processes, as in
// processes.test.ts; each refusal waits the lock's 2 s, so there are few. Everything is in temp folders. Readings:
// - R694: "about 2 s" is 1.5 to 15 s (a slow machine); the point is that the taker waits, and then gets null.
// - R695: the holder that collects its garbage throws the lock's object away: the handle must live in the module, not in it.
// - R696: which code a StorageError has is free, but for the arguments `openDb` refuses too (`bad-option`).
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { RUN_LOCK_RULES, takeRunLock, type RunLock } from '../../../src/storage/run-lock.ts';
import { StorageError, takeExclusive } from '../../../src/storage/sqlite.ts';
import { removeDir, storageError, tempDir } from './helpers.ts';

const POSIX = process.platform !== 'win32';
const LOCK_TS = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/storage/run-lock.ts')).href;
const NO_SECRETS = pathToFileURL(path.resolve(import.meta.dirname, '../../setup/no-secrets.ts')).href;
const FLAGS = ['--frozen-intrinsics', '--disallow-code-generation-from-strings', '--no-warnings', '--expose-gc', '--import', NO_SECRETS];

const dirs: string[] = [];
const locks: RunLock[] = [];
after(() => {
  locks.forEach((l) => {
    l.release();
  });
  dirs.forEach(removeDir);
});
/** A folder of its own with an empty run folder in it. */
function folder(): { readonly base: string; readonly run: string; readonly file: string } {
  const base = tempDir('fomo-lock-');
  dirs.push(base);
  const run = path.join(base, 'run');
  mkdirSync(run);
  return { base, run, file: path.join(run, RUN_LOCK_RULES.file) };
}
/** The lock, which must be free; it is released at the end of the file at the latest. */
function take(run: string): RunLock {
  const lock = takeRunLock(run);
  assert.ok(lock !== null, 'the lock is free');
  locks.push(lock);
  return lock;
}

/** A child that takes the lock, runs `body` and then sleeps; resolves when it says that it is ready. */
async function holder(base: string, run: string, body: string): Promise<{ readonly child: ChildProcess; readonly gone: Promise<void> }> {
  const script = path.join(base, 'holder.mjs');
  const ready = path.join(base, 'ready');
  writeFileSync(
    script,
    [
      `import { takeRunLock } from ${JSON.stringify(LOCK_TS)};`,
      "import { writeFileSync } from 'node:fs';",
      `const run = ${JSON.stringify(run)};`,
      body,
      `writeFileSync(${JSON.stringify(ready)}, 'ready');`,
      'setInterval(() => undefined, 1000);',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [...FLAGS, script], { stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  const gone = new Promise<void>((resolve) => {
    child.on('close', () => {
      resolve();
    });
  });
  const until = Date.now() + 20_000;
  while (!existsSync(ready)) {
    assert.ok(Date.now() < until && child.exitCode === null, `the holder did not start: ${output}`);
    await delay(10);
  }
  return { child, gone };
}

describe('storage/run-lock.ts: two processes', () => {
  it('1: held through 20 garbage collections, by a holder that kept nothing (P); a second taker gets null after its 2 s (P: a throw), by another spelling of the folder too; kill -9 frees it (P)', async () => {
    assert.deepEqual(RUN_LOCK_RULES, { file: 'lock.sqlite', busyTimeoutMs: 2_000 });
    const { base, run } = folder();
    const body = [
      // the object is garbage once this function is done (R695); the top level of a module would keep it alive
      "const takeOnly = () => { if (takeRunLock(run)?.held !== true) { throw new Error('not taken'); } };",
      'takeOnly();',
      'for (let i = 0; i < 20; i += 1) { globalThis.gc(); await new Promise((r) => setTimeout(r, 5)); }',
    ].join('\n');
    const { child, gone } = await holder(base, run, body);
    try {
      let seen = run;
      if (POSIX) {
        seen = path.join(base, 'other-name');
        symlinkSync(run, seen);
      }
      const started = Date.now();
      assert.equal(takeRunLock(seen), null);
      const waited = Date.now() - started;
      assert.ok(waited >= 1_500 && waited < 15_000, `${waited} ms`);
    } finally {
      child.kill('SIGKILL');
      await gone;
    }
    const lock = take(run);
    assert.equal(lock.held, true);
    assert.equal(lock.same(), true);
    lock.release();
  });

  it('2: a second process is still kept out after many same() (P: the file opened with node:fs)', async () => {
    const { base, run } = folder();
    const body = [
      'const lock = takeRunLock(run);',
      "for (let i = 0; i < 50; i += 1) { if (lock?.same() !== true) { throw new Error('not the same'); } }",
      'globalThis.kept = lock;',
    ].join('\n');
    const { child, gone } = await holder(base, run, body);
    try {
      assert.equal(takeRunLock(run), null);
    } finally {
      child.kill('SIGKILL');
      await gone;
    }
  });
});

describe('storage/run-lock.ts: one process', () => {
  it('2: a second take: null, at once; release() frees it, a second release() does nothing, not even to the next lock', () => {
    const { run } = folder();
    const first = take(run);
    assert.ok(Object.isFrozen(first));
    const started = Date.now();
    assert.equal(takeRunLock(run), null);
    assert.equal(takeRunLock(folder().run), null, 'one lock a process, whatever the folder');
    assert.ok(Date.now() - started < 1_500);
    first.release();
    const second = take(run);
    first.release();
    assert.equal(takeRunLock(run), null, 'the second is still held');
    second.release();
    take(run).release();
  });

  it('2: same(): true untouched; false when the file is gone or is another one (P); any other trouble: a StorageError', { skip: !POSIX }, () => {
    const { base, run, file } = folder();
    const lock = take(run);
    assert.equal(lock.same(), true);
    rmSync(file);
    assert.equal(lock.same(), false, 'gone');
    writeFileSync(file, '');
    assert.equal(lock.same(), false, 'another file under its name');
    renameSync(run, path.join(base, 'moved'));
    assert.equal(lock.same(), false, 'its folder is gone');
    writeFileSync(run, 'a file where the folder was');
    assert.throws(() => lock.same(), StorageError, 'nobody can look: nothing is known (the caller goes on)');
    lock.release();
  });

  it('1: a junk file, a folder in its place, or no run folder: a StorageError, never null (P); the file stays, and a later take works', () => {
    const { base, run, file } = folder();
    const junk = 'this is not a database\n'.repeat(100);
    writeFileSync(file, junk);
    const refused = (dir: string): void => {
      assert.throws(() => takeRunLock(dir), StorageError);
    };
    refused(run);
    assert.equal(readFileSync(file, 'utf8'), junk);
    rmSync(file);
    mkdirSync(file);
    refused(run);
    rmSync(file, { recursive: true });
    refused(path.join(base, 'nowhere'));
    assert.equal(existsSync(path.join(base, 'nowhere')), false, 'no folder is made');
    take(run).release();
  });
});

describe('storage/sqlite.ts: takeExclusive', () => {
  it('null while another handle holds it, free after close(), which may come twice; its arguments are checked as openDb checks them', () => {
    const { base } = folder();
    const file = path.join(base, 'a-lock');
    const held = takeExclusive(file, 0);
    assert.ok(held !== null && existsSync(file));
    assert.equal(takeExclusive(file, 50), null);
    held.close();
    const next = takeExclusive(file, 0);
    assert.ok(next !== null);
    next.close();
    for (const [name, ms] of [['a-lock', 50], ['', 50], [file, -1], [file, 1.5], [file, 60_001], [file, Number.NaN]] as const) {
      storageError(() => takeExclusive(name, ms), 'bad-option');
    }
  });
});
