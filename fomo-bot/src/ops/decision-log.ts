// The decision log (docs/ENGINE_DESIGN.md s.2 and s.6; step 8b): one JSON line per decision, written after
// the database commit, into `<dir>/decisions-YYYY-MM-DD.jsonl` by the line's UTC day, so any trade can be
// explained with the database rows (/why, step 8h). What a line may hold (D13 and the secret filter):
// - numbers and codes only: codes `^[a-z0-9:._-]{1,64}$` (at most 16), numbers under keys
//   `^[a-z][A-Za-z0-9]{0,31}$` (at most 32) as safe integers, bigints within +-(2^64 - 1) or booleans; no
//   float, no free text, no message;
// - the only address fields are `mint` and `pool`, each a canonical 32-byte address the caller takes from
//   the plan or the position (app/decisions.ts); every code and number key passes the address scan, and a
//   ref passes it unless it has the bot's own id shape (a lower-case prefix and lower-case hex: ENGINE_DESIGN
//   s.15 item 4), and the whole line passes the secret filter.
// A line that breaks a rule, or is longer than 4,096 bytes with its LF, becomes a stub (its kind, the refs
// that passed, the code `line-refused` or `line-too-long`): write() says 'stub' and app/ alerts. A line with
// no valid time or kind is not written ('failed'). The bounds keep every valid line under 4,096 bytes: the
// size cap is a backstop.
// Files: the folder 0700 and each file 0600 on POSIX; opened for append, never through a link (O_NOFOLLOW
// where it exists, and lstat first on every platform) and never a file with a second name; the size read
// at open. A day stops at 32 MiB ('failed' for the rest of it). The day of the open file never goes back: a
// line stamped earlier (a clock step back) goes into the open file. The first line of a day (and of a
// process) deletes the regular files named exactly `decisions-YYYY-MM-DD.jsonl` dated 14 or more days
// before it, and nothing else. fsync after fill, settle, flag and owner lines. Any failure to open, write
// or sync stops the log for the process ('failed' from then on; app/ latches entries and alerts): a half
// written line is never followed by more. write() never throws. `seq` is the log's own, one per call
// from 1 in each process, so a gap shows; `v` is 1.
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, chmodSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { isDay } from '../core/day.ts';
import { isStrategyId, isIdText, type StrategyId } from '../core/ids.ts';
import { stringifyLossless, type Json } from '../core/json.ts';
import { addressLike, secretKinds } from '../core/redact.ts';
import { address } from '../core/solana.ts';
import { isTimestamp } from '../core/time.ts';

export const DECISION_KINDS = Object.freeze([
  'intent',
  'decision',
  'order',
  'attempt',
  'fill',
  'settle',
  'refusal',
  'flag',
  'reconcile',
  'boot',
  'owner',
  'telegram',
] as const);
export type DecisionKind = (typeof DECISION_KINDS)[number];

export const LOG_RULES = Object.freeze({ lineMaxBytes: 4_096, fileMaxBytes: 33_554_432, keepDays: 14, maxCodes: 16, maxNums: 32 });

export interface DecisionRef {
  readonly intentId?: string;
  readonly positionId?: string;
  readonly orderId?: string;
}

/** What a caller logs; the log adds `seq` and `v`. */
export interface DecisionInput {
  readonly at: number;
  readonly kind: DecisionKind;
  readonly mode: 'paper';
  readonly ref: DecisionRef;
  readonly codes: readonly string[];
  readonly nums: Readonly<Record<string, bigint | number | boolean>>;
  readonly mint?: string;
  readonly pool?: string;
  readonly strategy?: StrategyId;
}

export type WriteOutcome = 'ok' | 'stub' | 'failed';

export interface DecisionLog {
  /** Never throws. */
  write(l: DecisionInput): WriteOutcome;
  close(): void;
}

/** What the log asks of the file system (node:fs in the bot; tests wrap it to fail on purpose). */
export interface LogFs {
  /** Creates the folder (0700) if needed; it must then be a directory, not a link. */
  mkdirOwner(dir: string): void;
  /** null when nothing is there. */
  lstat(p: string): { readonly kind: 'file' | 'dir' | 'link' | 'other'; readonly nlink: number } | null;
  /** Append, create (0600), write-only; never through a link where the platform can refuse one. */
  openAppend(p: string): number;
  fstat(fd: number): { readonly isFile: boolean; readonly nlink: number; readonly size: number };
  /** The number of bytes written. */
  write(fd: number, bytes: Uint8Array): number;
  fsync(fd: number): void;
  close(fd: number): void;
  list(dir: string): readonly string[];
  unlink(p: string): void;
}

const POSIX = process.platform !== 'win32';

export const nodeLogFs: LogFs = Object.freeze({
  mkdirOwner: (dir: string): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const s = lstatSync(dir);
    if (s.isSymbolicLink() || !s.isDirectory()) {
      throw new Error('the log folder is not a directory');
    }
    if (POSIX) {
      chmodSync(dir, 0o700);
    }
  },
  lstat: (p: string): { readonly kind: 'file' | 'dir' | 'link' | 'other'; readonly nlink: number } | null => {
    try {
      const s = lstatSync(p);
      return { kind: s.isSymbolicLink() ? 'link' : s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', nlink: s.nlink };
    } catch (e) {
      if ((Object(e) as { readonly code?: unknown }).code === 'ENOENT') {
        return null;
      }
      throw e;
    }
  },
  openAppend: (p: string): number => {
    // O_NOFOLLOW is undefined on Windows: there the lstat before the open is the check
    const fd = openSync(p, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    if (POSIX) {
      fchmodSync(fd, 0o600);
    }
    return fd;
  },
  fstat: (fd: number) => {
    const s = fstatSync(fd);
    return { isFile: s.isFile(), nlink: s.nlink, size: s.size };
  },
  write: (fd: number, bytes: Uint8Array): number => writeSync(fd, bytes),
  fsync: (fd: number): void => fsyncSync(fd),
  close: (fd: number): void => closeSync(fd),
  list: (dir: string): readonly string[] => readdirSync(dir),
  unlink: (p: string): void => unlinkSync(p),
});

const CODE = /^[a-z0-9:._-]{1,64}$/;
const NUM_KEY = /^[a-z][A-Za-z0-9]{0,31}$/;
/** The bot's own ids: tokens, positions, orders and later seeds and nonces; entry and exit intents. */
const OWN_ID = /^(?:[a-z]{2}[0-9a-f]{32}|e[nx]_[0-9a-f]{40})$/;
const FILE_NAME = /^decisions-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const U64_MAX = (1n << 64n) - 1n;
const DAY_MS = 86_400_000;
const SYNCED: ReadonlySet<DecisionKind> = new Set(['fill', 'settle', 'flag', 'owner']);
const TOP_KEYS = new Set(['at', 'kind', 'mode', 'ref', 'codes', 'nums', 'mint', 'pool', 'strategy']);
const REF_KEYS = ['intentId', 'orderId', 'positionId'] as const; // sorted

class Refused extends Error {}

const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const clean = (text: string): boolean => secretKinds(text).length === 0;

/** The refs that pass, sorted; `bad` is set when any did not. */
function refsOf(ref: unknown): { readonly refs: Record<string, string>; readonly bad: boolean } {
  const refs: Record<string, string> = {};
  if (!plain(ref)) {
    return { refs, bad: true };
  }
  let bad = Object.keys(ref).some((k) => !(REF_KEYS as readonly string[]).includes(k));
  for (const k of REF_KEYS) {
    const v = ref[k];
    if (v === undefined) {
      continue;
    }
    if (isIdText(v) && clean(v) && (OWN_ID.test(v) || !addressLike(v))) {
      refs[k] = v;
    } else {
      bad = true;
    }
  }
  return { refs, bad };
}

function codesOf(codes: unknown): string[] {
  if (!Array.isArray(codes) || codes.length > LOG_RULES.maxCodes) {
    throw new Refused();
  }
  return codes.map((c: unknown) => {
    if (typeof c !== 'string' || !CODE.test(c) || addressLike(c)) {
      throw new Refused();
    }
    return c;
  });
}

function numsOf(nums: unknown): Record<string, Json> {
  if (!plain(nums)) {
    throw new Refused();
  }
  const keys = Object.keys(nums).sort();
  if (keys.length > LOG_RULES.maxNums) {
    throw new Refused();
  }
  const out: Record<string, Json> = {};
  for (const k of keys) {
    const v = nums[k];
    const ok =
      NUM_KEY.test(k) &&
      !addressLike(k) &&
      (typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'bigint' && v >= -U64_MAX && v <= U64_MAX));
    if (!ok) {
      throw new Refused();
    }
    out[k] = v as Json;
  }
  return out;
}

/** The line as JSON text without its LF, keys sorted; Refused when a field breaks a rule. */
function lineText(l: Record<string, unknown>, at: number, kind: DecisionKind, refs: Record<string, string>, seq: number): string {
  if (Object.keys(l).some((k) => !TOP_KEYS.has(k) && l[k] !== undefined) || l['mode'] !== 'paper') {
    throw new Refused();
  }
  const codes = codesOf(l['codes']);
  const nums = numsOf(l['nums']);
  const { mint, pool, strategy } = l;
  const line: Record<string, Json> = { at, codes, kind };
  if (mint !== undefined) {
    line['mint'] = address(mint);
  }
  line['mode'] = 'paper';
  line['nums'] = nums;
  if (pool !== undefined) {
    line['pool'] = address(pool);
  }
  line['ref'] = refs;
  line['seq'] = seq;
  if (strategy !== undefined) {
    if (!isStrategyId(strategy)) {
      throw new Refused();
    }
    line['strategy'] = strategy;
  }
  line['v'] = 1;
  return stringifyLossless(line);
}

const stubText = (at: number, kind: DecisionKind, refs: Record<string, string>, seq: number, code: 'line-refused' | 'line-too-long'): string =>
  stringifyLossless({ at, codes: [code], kind, mode: 'paper', nums: {}, ref: refs, seq, v: 1 });

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

function limitOf(name: string, v: unknown, max: number): number {
  if (v === undefined) {
    return max;
  }
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) {
    throw new TypeError(`${name}: a whole number from 1 to ${max} (only ever tighter than LOG_RULES)`);
  }
  return v;
}

export function createDecisionLog(o: {
  readonly dir: string;
  readonly fs?: LogFs;
  /** Tests only: a tighter cap; never looser (a TypeError when the log is made). */
  readonly tighter?: { readonly lineMaxBytes?: number; readonly fileMaxBytes?: number };
}): DecisionLog {
  const dir = o.dir;
  const fs = o.fs ?? nodeLogFs;
  const lineMax = limitOf('lineMaxBytes', o.tighter?.lineMaxBytes, LOG_RULES.lineMaxBytes);
  const fileMax = limitOf('fileMaxBytes', o.tighter?.fileMaxBytes, LOG_RULES.fileMaxBytes);
  if (typeof dir !== 'string' || dir === '') {
    throw new TypeError('the log folder is a path');
  }
  let seq = 0;
  let stopped = false;
  let open: { day: string; fd: number; size: number } | null = null;
  let fullDay: string | null = null;

  const closeOpen = (): void => {
    if (open !== null) {
      const fd = open.fd;
      open = null;
      fs.close(fd);
    }
  };

  const rotate = (day: string): void => {
    const cutoff = utcDay(Date.parse(`${day}T00:00:00Z`) - (LOG_RULES.keepDays - 1) * DAY_MS);
    for (const name of fs.list(dir)) {
      const m = FILE_NAME.exec(name);
      const date = m?.[1];
      if (date === undefined || !isDay(date) || date >= cutoff) {
        continue;
      }
      const p = path.join(dir, name);
      try {
        if (fs.lstat(p)?.kind === 'file') {
          fs.unlink(p);
        }
      } catch {
        // a file that cannot be deleted only uses disk; the disk check (DISK_DB) still applies
      }
    }
  };

  const fileFor = (day: string): { day: string; fd: number; size: number } => {
    if (open !== null && open.day >= day) {
      return open; // the open file's day never goes back
    }
    closeOpen();
    fs.mkdirOwner(dir);
    rotate(day);
    const p = path.join(dir, `decisions-${day}.jsonl`);
    // a link is refused before the open (where O_NOFOLLOW does not exist, Windows, this is the only check);
    // a second name only after it, on the file actually opened
    if ((fs.lstat(p)?.kind ?? 'file') !== 'file') {
      throw new Error('the day file is not a plain file');
    }
    const fd = fs.openAppend(p);
    try {
      const s = fs.fstat(fd);
      if (!s.isFile || s.nlink !== 1) {
        throw new Error('the day file is not a plain file of one name');
      }
      open = { day, fd, size: s.size };
      return open;
    } catch (e) {
      fs.close(fd);
      throw e;
    }
  };

  const append = (at: number, kind: DecisionKind, text: string): boolean => {
    const f = fileFor(utcDay(at));
    if (fullDay === f.day) {
      return false;
    }
    const bytes = new TextEncoder().encode(`${text}\n`);
    if (f.size + bytes.length > fileMax) {
      fullDay = f.day;
      return false;
    }
    if (fs.write(f.fd, bytes) !== bytes.length) {
      throw new Error('a short write');
    }
    f.size += bytes.length;
    if (SYNCED.has(kind)) {
      fs.fsync(f.fd);
    }
    return true;
  };

  const write = (input: DecisionInput): WriteOutcome => {
    seq += 1;
    if (stopped) {
      return 'failed';
    }
    let at: unknown;
    let kind: unknown;
    let l: Record<string, unknown>;
    try {
      if (!plain(input)) {
        return 'failed';
      }
      l = { ...input };
      ({ at, kind } = l);
    } catch {
      return 'failed';
    }
    if (!isTimestamp(at) || !(DECISION_KINDS as readonly unknown[]).includes(kind)) {
      return 'failed';
    }
    const k = kind as DecisionKind;
    let refs: Record<string, string> = {};
    let text: string;
    let outcome: WriteOutcome = 'ok';
    try {
      const r = refsOf(l['ref']);
      refs = r.refs;
      if (r.bad) {
        throw new Refused();
      }
      text = lineText(l, at, k, refs, seq);
      if (!/^[\x20-\x7e]*$/.test(text) || !clean(text)) {
        throw new Refused();
      }
      if (text.length + 1 > lineMax) {
        text = stubText(at, k, refs, seq, 'line-too-long');
        outcome = 'stub';
      }
    } catch {
      text = stubText(at, k, refs, seq, 'line-refused');
      outcome = 'stub';
    }
    try {
      return append(at, k, text) ? outcome : 'failed';
    } catch {
      stopped = true;
      try {
        closeOpen();
      } catch {
        // the log is stopped either way
      }
      return 'failed';
    }
  };

  return Object.freeze({
    write,
    close: (): void => {
      try {
        closeOpen();
      } catch {
        // nothing more to write
      }
    },
  });
}
