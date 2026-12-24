// What the owner's programs share (PHASE3_DESIGN s.24.27; step 3k-8a): the terminal, the checks every program but `kill`
// begins with, the places in the data folder, and the way to a database that is ready. Nothing here runs on import.
// - The token's name leaves the environment in every program, before anything can refuse for another reason than the
//   runtime; its value is never said.
// - A question is read in raw mode, so that Ctrl+C is an answer ("none") and nothing hidden is ever echoed; the mode is
//   off again before anything else happens, so that Ctrl+C is a signal again (C170). A hidden question first throws away
//   what still comes after its answer: else the rest of a paste, a token too, would be shown and read by the shell (P286).
import { existsSync, writeSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { REFUSAL_EXIT_CODE, refusalText, runtimeRefusals } from '../core/runtime-check.ts';
import { systemTimers, type Timers } from '../core/clock.ts';
import type { Rng } from '../core/rng.ts';
import { nodeFsProbe, type FsProbe } from '../app/run-files.ts';
import { BootError, checkDataPath, type BootOptions } from '../app/storage-boot.ts';
import { migrate } from '../storage/migrations.ts';
import { StorageError, openDb, type Db } from '../storage/sqlite.ts';

export const PLACES = Object.freeze({ dbFile: 'fomo.sqlite', copyDir: 'db-copies', runDir: 'run', logDir: 'logs' });
/** 0: done, or stopped by Ctrl+C. 1: a fault. 2: refused or cancelled, nothing changed. 78: runtime, arguments or LIVE. */
export const EXIT = Object.freeze({ ok: 0, fault: 1, refused: 2, config: REFUSAL_EXIT_CODE });
export const TOKEN_NAME = 'FOMO_BOT_TOKEN';
const BUSY_TIMEOUT_MS = 5_000;
const MAX_ANSWER = 200;
/** After its answer a hidden question keeps the keyboard until nothing came for `quietMs`, at most `maxMs` (P286). */
export const HIDDEN_END = Object.freeze({ quietMs: 300, maxMs: 2_000 });

export interface Terminal {
  /** Both stdin and stdout are a terminal. */
  readonly interactive: boolean;
  /** One line to stdout: printable ASCII, anything else as '?'. Never throws. */
  say(text: string): void;
  /** One line; null for Ctrl+C, the end of input, over 200 characters, a character that is not printable ASCII, or no terminal. */
  ask(prompt: string, o: { readonly hidden: boolean }): Promise<string | null>;
}

export interface Host {
  readonly env: Record<string, string | undefined>;
  readonly execArgv: readonly string[];
  readonly version: string;
  readonly platform: string;
  readonly uid: number | null;
}

/** What each program is given; only the last block of its file makes the real ones. */
export interface OwnerParts {
  readonly term: Terminal;
  readonly host: Host;
  readonly now: () => number;
  readonly rng: Rng;
}

const plain = (text: string): string => String(text).replace(/[^\x20-\x7e]/g, '?');

/** Straight to the file descriptor: written when it returns, also right before an exit; a closed pipe loses the text. */
const put = (text: string): void => {
  try {
    writeSync(1, text);
  } catch {
    // nobody reads any more
  }
};

/** What one read adds to an answer: still open, given, or none. */
function typed(answer: string, chunk: string): { readonly answer: string; readonly echo: string; readonly end: 'open' | 'given' | 'none' } {
  let text = answer;
  let echo = '';
  for (const c of chunk) {
    if (c === '\r' || c === '\n') {
      return { answer: text, echo, end: 'given' }; // what was pasted after it is dropped
    }
    if (c === '\b' || c === '\x7f') {
      if (text !== '') {
        text = text.slice(0, -1);
        echo += '\b \b';
      }
    } else if (c < ' ' || c > '~' || text.length >= MAX_ANSWER) {
      return { answer: '', echo, end: 'none' }; // Ctrl+C, Ctrl+D, an arrow key, another alphabet, too long
    } else {
      text += c;
      echo += c;
    }
  }
  return { answer: text, echo, end: 'open' };
}

function askOn(stdin: NodeJS.ReadStream, prompt: string, hidden: boolean, timers: Timers): Promise<string | null> {
  return new Promise((resolve) => {
    let answer = '';
    /** Set once the answer is known; from then on the input is thrown away. */
    let ending: { result: string | null } | null = null;
    let endQuiet = (): void => undefined;
    let endMax = (): void => undefined;
    const done = (result: string | null): void => {
      endQuiet();
      endMax();
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onEnd);
      try {
        stdin.setRawMode(false);
      } catch {
        // the terminal is gone
      }
      stdin.pause();
      put('\n');
      resolve(result);
    };
    const onEnd = (): void => {
      done(ending === null ? null : ending.result);
    };
    const waitQuiet = (e: { readonly result: string | null }): void => {
      endQuiet();
      endQuiet = timers.after(HIDDEN_END.quietMs, () => {
        done(e.result);
      });
    };
    const onData = (chunk: Buffer | string): void => {
      if (ending !== null) {
        if (chunk.toString('latin1').includes('\x03')) {
          ending.result = null; // Ctrl+C still counts
        }
        waitQuiet(ending);
        return;
      }
      const t = typed(answer, chunk.toString('latin1'));
      answer = t.answer;
      if (!hidden) {
        put(t.echo);
      }
      if (t.end === 'open') {
        return;
      }
      const result = t.end === 'given' ? answer : null;
      if (!hidden) {
        done(result);
        return;
      }
      const e = { result };
      ending = e;
      endMax = timers.after(HIDDEN_END.maxMs, () => {
        done(e.result);
      });
      waitQuiet(e);
    };
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
    try {
      stdin.setRawMode(true);
    } catch {
      done(null); // without raw mode a hidden answer would be shown
      return;
    }
    put(`${plain(prompt)} `); // only now: an answer typed at once would be shown before raw mode
    stdin.on('data', onData);
    stdin.resume();
  });
}

export function realTerminal(timers: Timers = systemTimers): Terminal {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  return Object.freeze({
    interactive,
    say: (text: string): void => {
      put(`${plain(text)}\n`);
    },
    ask: async (prompt: string, o: { readonly hidden: boolean }): Promise<string | null> => (interactive ? askOn(process.stdin, prompt, o.hidden, timers) : null),
  });
}

/** `env` is process.env itself, so a delete is real. */
export function realHost(): Host {
  return Object.freeze({ env: process.env, execArgv: process.execArgv, version: process.version, platform: process.platform, uid: process.getuid?.() ?? null });
}

/** Deletes the token's name, in any letter case, and gives its value; null when unset or empty. */
export function takeToken(env: Host['env']): string | null {
  let token: string | null = null;
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === TOKEN_NAME) {
      const value = env[name];
      delete env[name];
      if (value !== undefined && value !== '' && (token === null || name === TOKEN_NAME)) {
        token = value;
      }
    }
  }
  return token;
}

export type Begun = { readonly dataDir: string; readonly flags: ReadonlySet<string>; readonly token: string | null };

/** `--data <absolute path>`, then each of `allowed` at most once; null for anything else. */
function argumentsOf(platform: string, args: readonly string[], allowed: readonly string[]): { readonly dataDir: string; readonly flags: ReadonlySet<string> } | null {
  const [name, dataDir, ...rest] = args;
  const flags = new Set(rest);
  if (name !== '--data' || dataDir === undefined || !(platform === 'win32' ? path.win32 : path.posix).isAbsolute(dataDir)) {
    return null;
  }
  return flags.size === rest.length && rest.every((a) => allowed.includes(a)) ? { dataDir, flags } : null;
}

/** Steps 1 to 4 of every program but kill; a number is the exit code, and its reason is said. */
export function begin(h: Host, t: Terminal, args: readonly string[], allowed: readonly string[]): Begun | number {
  const refusals = runtimeRefusals(h);
  if (refusals.length > 0) {
    for (const line of refusalText(refusals).split('\n')) {
      t.say(line);
    }
    return EXIT.config;
  }
  const token = takeToken(h.env);
  const given = argumentsOf(h.platform, args, allowed);
  if (given === null) {
    t.say(`Wrong arguments. Use: .\\fomo and one of setup, start, pair, kill, reset-halt${allowed.map((a) => ` [${a}]`).join('')}. fomo.cmd adds --data <folder> itself.`);
    return EXIT.config;
  }
  if (Object.keys(h.env).some((name) => name.toUpperCase() === 'LIVE' && h.env[name] !== undefined)) {
    t.say('LIVE is set. This bot only trades on paper. Remove it: Remove-Item Env:LIVE');
    return EXIT.config;
  }
  return Object.freeze({ ...given, token });
}

const setOf = (env: Host['env'], ...names: string[]): string[] => names.map((n) => env[n] ?? '').filter((v) => v !== '');

export function bootPaths(h: Host, dataDir: string): Pick<BootOptions, 'dataDir' | 'dbFile' | 'copyDir' | 'runDir' | 'platform' | 'uid' | 'windows'> {
  return Object.freeze({
    dataDir,
    dbFile: PLACES.dbFile,
    copyDir: PLACES.copyDir,
    runDir: PLACES.runDir,
    platform: h.platform,
    uid: h.uid,
    windows: Object.freeze({
      userProfile: setOf(h.env, 'USERPROFILE')[0] ?? null,
      oneDriveRoots: Object.freeze(setOf(h.env, 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial')),
    }),
  });
}

/** What a StorageError means for the owner: its fixed code, never its text. */
export function storageText(e: StorageError): string {
  return e.code === 'busy' ? 'The database is busy. Try again in a minute.' : `The database cannot be used (${e.code}).`;
}

/**
 * For pair and reset-halt: the path rules, a read-only look that throws when an upgrade waits (P273: only the bot's own
 * start upgrades), then the writable handle. null: refused, and the reason is said.
 */
export function openReady(h: Host, t: Terminal, dataDir: string, now: () => number): Db | null {
  const no = (text: string): null => {
    t.say(text);
    return null;
  };
  const paths = bootPaths(h, dataDir);
  const file = path.join(dataDir, PLACES.dbFile);
  if (!existsSync(file)) {
    return no('The bot is not set up here. Run .\\fomo setup first.');
  }
  try {
    checkDataPath({ ...paths, fs: nodeFsProbe });
    const look: Db = openDb(file, { busyTimeoutMs: BUSY_TIMEOUT_MS, create: false, readOnly: true });
    try {
      migrate(look, { now, backupDir: path.join(dataDir, PLACES.copyDir), nodeVersion: h.version, allowFresh: false });
    } finally {
      look.close();
    }
    return openDb(file, { busyTimeoutMs: BUSY_TIMEOUT_MS, create: false });
  } catch (e) {
    if (e instanceof StorageError) {
      return no(e.code === 'readonly' ? 'The database waits for an upgrade. Start the bot once first: .\\fomo start' : storageText(e));
    }
    return no(bootText(e));
  }
}

/** Shows a code it was given and wants exactly it, once. */
export async function typedCode(t: Terminal, code: string, what: string): Promise<boolean> {
  return (await t.ask(`${what} Type ${code} to go on:`, { hidden: false })) === code;
}

/** null: the data folder keeps the boot's path rules, as `fs` sees it. Else why not. The only door to that check for setup. */
export function pathProblem(h: Host, dataDir: string, fs: FsProbe): string | null {
  try {
    checkDataPath({ ...bootPaths(h, dataDir), fs });
    return null;
  } catch (e) {
    return bootText(e);
  }
}

/** Why the folder, or the start, is refused: a path rule in our own fixed words, else the code alone (P288); never a path. Anything but a BootError is thrown on. */
export function bootText(e: unknown): string {
  if (e instanceof BootError) {
    return e.code === 'boot:path' ? `The data folder cannot be used: ${e.message} (${e.code}).` : `The start is refused (${e.code}). Delete nothing, move nothing: see the runbook.`;
  }
  throw e;
}

/** Runs a program; an error it does not know ends it with 1 and a fixed text, never the error's own (it may name paths). */
export async function guarded(t: Terminal, program: () => number | Promise<number>): Promise<number> {
  try {
    return await program();
  } catch {
    t.say('The program met an error it does not know, and stopped. Try again.');
    return EXIT.fault;
  }
}

/** 'boot:...' for a BootError, else null. */
export function bootCodeOf(e: unknown): string | null {
  return e instanceof BootError ? e.code : null;
}
