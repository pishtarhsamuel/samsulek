// Shared by the tests of the owner's programs (docs/PHASE3_DESIGN.md s.24.27, part 4; step 3k-8b): a fake terminal with scripted
// answers, a host, a random source that differs at every draw, data folders under the system's temp folder, and a picture of a
// folder tree to show that nothing changed. No network, no real terminal, no owner folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAnchorFile, createKillSentinel, nodeFsProbe } from '../../../src/app/run-files.ts';
import { bootStorage, type BootReport } from '../../../src/app/storage-boot.ts';
import { PLACES, TOKEN_NAME, bootPaths, type Host, type OwnerParts, type Terminal } from '../../../src/cli/terminal.ts';
import { ALLOWED_EXEC_ARGV, NODE_VERSION } from '../../../src/core/runtime-check.ts';
import type { Rng } from '../../../src/core/rng.ts';
import { takeRunLock } from '../../../src/storage/run-lock.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { T, recordingAlerts, setUpDb, testClock, testKeyBytes, testRng } from '../app/world.ts';
import { fileDb, removeDir, tempDir } from '../storage/helpers.ts';

export { T };
export const POSIX = process.platform !== 'win32';
/** Made up; no program may say it or leave it in the environment. */
export const TOKEN = 'made-up-token-of-the-test';

export const host = (env: Host['env'] = {}, more: Partial<Host> = {}): Host => ({
  env: { USERPROFILE: realpathSync(tmpdir()), [TOKEN_NAME]: TOKEN, ...env },
  execArgv: [...ALLOWED_EXEC_ARGV],
  version: NODE_VERSION,
  platform: process.platform,
  uid: process.getuid?.() ?? null,
  ...more,
});

/** An answer, or what makes it: called while the question is open. */
export type Answer = string | null | ((prompt: string) => string | null);
export interface FakeTerminal extends Terminal {
  /** Everything shown, in order: what was said and what was asked. */
  readonly shown: string[];
  readonly asked: string[];
  /** The questions whose answer is not shown while it is typed. */
  readonly hidden: string[];
  /** All of it in one line: whether two sentences come in one `say` or two is free. */
  words(): string;
}
export function terminal(answers: readonly Answer[] = [], more: { readonly interactive?: boolean; readonly onSay?: (text: string) => void } = {}): FakeTerminal {
  const shown: string[] = [];
  const asked: string[] = [];
  const hidden: string[] = [];
  return {
    shown,
    asked,
    hidden,
    words: () => shown.join(' '),
    interactive: more.interactive ?? true,
    say: (text) => {
      shown.push(text);
      more.onSay?.(text);
    },
    ask: (prompt, o) => {
      const a = answers[asked.length] ?? null;
      asked.push(prompt);
      shown.push(prompt);
      if (o.hidden) {
        hidden.push(prompt);
      }
      return Promise.resolve(typeof a === 'function' ? a(prompt) : a);
    },
  };
}

export interface OwnerRng extends Rng {
  /** The keys handed out (to see that they were wiped), a copy of each, and the bodies of the nonces. */
  readonly keys: Uint8Array[];
  readonly copies: Uint8Array[];
  readonly nonces: string[];
}
/** Every draw is another one, so a program that shows a fixed or an old code is seen. */
export function ownerRng(seed = 1): OwnerRng {
  const keys: Uint8Array[] = [];
  const copies: Uint8Array[] = [];
  const nonces: string[] = [];
  return {
    ...testRng(seed),
    keys,
    copies,
    nonces,
    approvalKey: () => {
      const key = testKeyBytes(seed + keys.length);
      keys.push(key);
      copies.push(key.slice());
      return key;
    },
    nonceId: () => {
      const body = createHash('sha256').update(`nonce ${seed} ${nonces.length}`).digest('hex').slice(0, 32);
      nonces.push(body);
      return `cf_${body}`;
    },
  };
}

/** The code of six characters a prompt shows; it must come from the newest nonce. */
export const codeIn = (rng: OwnerRng) => (prompt: string): string => {
  const body = rng.nonces.at(-1) ?? '';
  const code = Array.from({ length: Math.max(0, body.length - 5) }, (_v, i) => body.slice(i, i + 6)).find((c) => new RegExp(`(?<![0-9a-z])${c}(?![0-9a-z])`).test(prompt));
  assert.ok(code !== undefined, `no code of the newest nonce in: ${prompt}`);
  return code;
};

export interface World {
  readonly base: string;
  readonly dir: string;
  readonly run: string;
  readonly kill: string;
  readonly file: string;
  readonly args: readonly string[];
  readonly rng: OwnerRng;
  parts(term: Terminal, h?: Host): OwnerParts;
  /** Runs `fn` on the closed database. */
  db<X>(fn: (db: Db) => X): X;
}
const worldIn = (base: string): World => {
  const dir = path.join(base, 'fomo-bot', 'data');
  const file = path.join(dir, PLACES.dbFile);
  const run = path.join(dir, PLACES.runDir);
  const rng = ownerRng();
  return {
    base,
    dir,
    file,
    run,
    kill: path.join(run, 'KILL'),
    args: ['--data', dir],
    rng,
    parts: (term, h = host()) => ({ term, host: h, now: () => T + 60_000, rng }),
    db: (fn) => {
      const db = fileDb(file, false);
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
  };
};
async function inBase(fn: (base: string) => void | Promise<void>): Promise<void> {
  const base = realpathSync(tempDir('fomo-owner-'));
  try {
    await fn(base);
  } finally {
    removeDir(base);
  }
}
/** A folder where nothing was set up: not even the parent of the data folder is there. */
export const fresh = (fn: (w: World) => void | Promise<void>): Promise<void> => inBase((base) => fn(worldIn(base)));
/** A data folder as a finished setup leaves it; `prepare` writes to its database. */
export const ready = (fn: (w: World) => void | Promise<void>, prepare: (db: Db) => void = () => undefined): Promise<void> =>
  inBase(async (base) => {
    const w = worldIn(base);
    for (const d of [w.dir, w.run, path.join(w.dir, PLACES.copyDir), path.join(w.dir, PLACES.logDir)]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    const db = setUpDb(w.file);
    try {
      prepare(db);
    } finally {
      db.close();
    }
    await fn(w);
  });

/** Every path below, with its mode, time and content; the lock's own file, made by any look at the lock, and its folder's time are left out.
 * `opened`: a program opened the database, which makes and deletes files beside it: the time of that folder is left out too. */
export function tree(dir: string, opened = false): string[] {
  const seen: string[] = [];
  const visit = (at: string): void => {
    const s = lstatSync(at, { bigint: true });
    const name = path.relative(dir, at);
    if (path.basename(at).startsWith(LOCK)) {
      return;
    }
    const own = path.basename(at) === PLACES.runDir || (opened && path.basename(at) === 'data') ? '' : String(s.mtimeNs);
    seen.push([name, s.mode.toString(8), own, s.isFile() ? createHash('sha256').update(readFileSync(at)).digest('hex') : ''].join(' '));
    if (s.isDirectory()) {
      readdirSync(at)
        .sort()
        .forEach((n) => {
          visit(path.join(at, n));
        });
    }
  };
  visit(dir);
  return seen;
}
const LOCK = ['lock', 'sqlite'].join('.');

/** What every program leaves behind, whatever it answered: the token gone and unsaid, the lock free, the database closed. */
export function left(w: World, term: FakeTerminal, h: Host, onlyRead = false): void {
  assert.equal(Object.hasOwn(h.env, TOKEN_NAME), false, 'the token is gone');
  assert.ok(!term.words().includes(TOKEN));
  if (!onlyRead) {
    assert.equal(existsSync(`${w.file}-wal`), false, 'the database is closed'); // a handle that only reads leaves an empty one
  }
  if (existsSync(w.run) && lstatSync(w.run).isDirectory()) {
    const lock = takeRunLock(w.run);
    assert.ok(lock !== null, 'the lock is free');
    lock.release();
  }
}

/** The bot's own boot on the folder, with the real KILL file and anchor. */
export function boot(w: World): BootReport {
  const booted = bootStorage({
    ...bootPaths(host(), w.dir),
    nodeVersion: NODE_VERSION,
    busyTimeoutMs: 100,
    clock: testClock(T + 120_000),
    fs: nodeFsProbe,
    runLock: { held: true },
    sentinel: createKillSentinel(w.run),
    anchors: createAnchorFile(w.run),
    alerts: recordingAlerts(),
  });
  booted.db.close();
  return booted.report;
}
