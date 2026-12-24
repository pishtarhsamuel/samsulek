// The bot's run folder (STORAGE_DESIGN.md s.16.3 and s.16.6; review T's conditions for 6d-3). Two
// small files, and the real file-system probe of the boot:
// - the KILL file: the owner creates `<run>/KILL` at the server, and its mere presence stops new
//   entries (C25). Any doubt reads as present: every error but "no such file" (fail closed);
// - the audit anchor `<run>/audit-anchor.json`: the newest audit row's id, hash and time, written
//   after the boot and after each KILL and halt the engine sets, so the next boot finds a log that was
//   cut short or an older copy of the database (C36). It is written 0600 to a temp file and renamed
//   over the old one (atomic on Linux: VERIFIED_FACTS V5; Windows UNVERIFIED), and read back strictly:
//   anything malformed throws, never a guess. It is a tripwire, not a lock: someone who can edit both
//   files can make them agree (s.16.11 D10);
// - nodeFsProbe: lstat (with the link count, for the hard-link check), realpath, the file-system
//   type (statfsSync on Linux; VERIFIED_FACTS V1) and chmod, for the boot's path checks.
// Step 3k-8a (PHASE3_DESIGN s.24.27) adds, for the owner's programs: the start counter `<run>/starts.json`, the free disk
// space, and the KILL file's making, look and delete. None of them throws, but clearKillFile for a mark that is no text.
import { appendFileSync, chmodSync, lstatSync, readFileSync, realpathSync, renameSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isTimestamp } from '../core/time.ts';
import type { KillSentinel } from './faults.ts';

export const KILL_FILE = 'KILL';
export const ANCHOR_FILE = 'audit-anchor.json';
export const STARTS_FILE = 'starts.json';
/** RISK_POLICY s.8; 20 is far above the 3 that count. */
export const START_RULES = Object.freeze({ windowMs: 1_800_000, keep: 20 });

export interface AuditAnchor {
  readonly id: number;
  readonly hash: string;
  /** The row's own time (UTC ms). */
  readonly at: number;
}

export interface AnchorStore {
  /** null when there is no anchor file; a malformed one throws. */
  read(): AuditAnchor | null;
  write(a: AuditAnchor): void;
}

/** What the boot asks of the file system (node:fs in the bot; fakes in tests, for the Windows cases on Linux). */
export interface FsProbe {
  /** null when the path does not exist; any other error throws. */
  lstat(p: string): { readonly isSymbolicLink: boolean; readonly isDirectory: boolean; readonly mode: number; readonly uid: number; readonly nlink: number } | null;
  realpath(p: string): string;
  /** statfsSync(p).type on Linux; null elsewhere. */
  fsType(p: string): number | null;
  chmod(p: string, mode: number): void;
}

const MAX_ANCHOR_ID = Number.MAX_SAFE_INTEGER;
const HASH = /^[0-9a-f]{64}$/;
const MAX_TIME_MS = 7_258_118_400_000; // core/time.ts MAX_TIMESTAMP_MS: the year 2200

/** The errno name of a thrown error ("ENOENT"); undefined for anything else (Object() boxes a thrown primitive, and null). */
const errnoOf = (e: unknown): unknown => (Object(e) as { readonly code?: unknown }).code;

function checked(v: unknown): AuditAnchor {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new TypeError('the audit anchor is an object of id, hash and at');
  }
  const keys = Object.keys(v).sort();
  const { id, hash, at } = v as { readonly id?: unknown; readonly hash?: unknown; readonly at?: unknown };
  if (keys.join(',') !== 'at,hash,id' || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > MAX_ANCHOR_ID) {
    throw new TypeError('the audit anchor has exactly an id (a whole number of at least 1), a hash and a time');
  }
  if (typeof hash !== 'string' || !HASH.test(hash) || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > MAX_TIME_MS) {
    throw new TypeError('the audit anchor has a 64-character lower-case hex hash and a UTC millisecond time');
  }
  return Object.freeze({ id, hash, at });
}

export function createKillSentinel(runDir: string): KillSentinel {
  const file = path.join(runDir, KILL_FILE);
  return Object.freeze({
    present(): boolean {
      try {
        lstatSync(file);
        return true;
      } catch (e) {
        return errnoOf(e) !== 'ENOENT';
      }
    },
  });
}

// ---------------------------------------------------------------- the KILL file, for the owner's programs

const killThere = (file: string): boolean => {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

/** Makes the KILL file, or marks the one that is there as new (P272: a reset-halt that waits then leaves it). 'kept': it is there, unmarked (P290). */
export function askKill(runDir: string): 'done' | 'kept' | 'no-folder' | 'failed' {
  try {
    const file = path.join(runDir, KILL_FILE);
    try {
      appendFileSync(file, 'KILL\n', { mode: 0o600 });
      return 'done';
    } catch (e) {
      return killThere(file) ? 'kept' : errnoOf(e) === 'ENOENT' ? 'no-folder' : 'failed'; // its presence stops the bot
    }
  } catch {
    return 'failed'; // no path at all
  }
}

/** `mark` names this very file as it is now; null: something is there, or may be, and cannot be looked at. */
export type KillFile = { readonly there: false } | { readonly there: true; readonly mark: string | null };

export function lookKill(runDir: string): KillFile {
  try {
    const s = lstatSync(path.join(runDir, KILL_FILE), { bigint: true });
    return Object.freeze({ there: true, mark: [s.dev, s.ino, s.size, s.mtimeNs, s.birthtimeNs].join(':') });
  } catch (e) {
    return errnoOf(e) === 'ENOENT' ? Object.freeze({ there: false }) : Object.freeze({ there: true, mark: null });
  }
}

/** Deletes it only when it is still the one of `mark`. */
export function clearKillFile(runDir: string, mark: string): 'gone' | 'newer' | 'failed' {
  if (typeof mark !== 'string' || mark === '') {
    throw new TypeError('the KILL file is deleted by the mark of the one that was shown');
  }
  const now = lookKill(runDir);
  if (!now.there) {
    return 'gone';
  }
  if (now.mark !== mark) {
    return now.mark === null ? 'failed' : 'newer';
  }
  try {
    unlinkSync(path.join(runDir, KILL_FILE));
    return 'gone';
  } catch (e) {
    return errnoOf(e) === 'ENOENT' ? 'gone' : 'failed';
  }
}

// ---------------------------------------------------------------- the start counter and the disk

/** The stored starts; [] without a file, null when they cannot be read or are malformed. */
function readStarts(file: string): readonly number[] | null {
  try {
    const list: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(list) && list.length <= START_RULES.keep && list.every(isTimestamp) ? list : null;
  } catch (e) {
    return errnoOf(e) === 'ENOENT' ? [] : null;
  }
}

/**
 * Notes this start; how many others are within 30 minutes of it, in either direction (P267: a clock that stepped back
 * forgets none). null: unreadable, malformed (then begun afresh), not written, or no usable time.
 */
export function countStart(runDir: string, now: number): number | null {
  if (!isTimestamp(now)) {
    return null;
  }
  try {
    const file = path.join(runDir, STARTS_FILE);
    const temp = `${file}.tmp`;
    const before = readStarts(file);
    writeFileSync(temp, JSON.stringify([...(before ?? []), now].slice(-START_RULES.keep)), { mode: 0o600 });
    renameSync(temp, file);
    return before === null ? null : before.filter((t) => Math.abs(now - t) <= START_RULES.windowMs).length;
  } catch {
    return null;
  }
}

/** Free bytes for this user where the folder is; null on any error or a number that makes no sense. */
export function freeBytes(dir: string): number | null {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return Number.isFinite(bavail) && Number.isFinite(bsize) && bsize > 0 && bavail >= 0 ? bavail * bsize : null;
  } catch {
    return null;
  }
}

export function createAnchorFile(runDir: string): AnchorStore {
  const file = path.join(runDir, ANCHOR_FILE);
  const temp = `${file}.tmp`;
  return Object.freeze({
    read(): AuditAnchor | null {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (e) {
        if (errnoOf(e) === 'ENOENT') {
          return null;
        }
        throw e;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new TypeError('the audit anchor file is not JSON');
      }
      return checked(parsed);
    },
    write(a: AuditAnchor): void {
      const { id, hash, at } = checked(a);
      writeFileSync(temp, JSON.stringify({ id, hash, at }), { mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(temp, 0o600); // a temp file a crash left behind keeps its old mode otherwise
      }
      renameSync(temp, file);
    },
  });
}

export const nodeFsProbe: FsProbe = Object.freeze({
  lstat(p: string) {
    try {
      const s = lstatSync(p);
      return Object.freeze({ isSymbolicLink: s.isSymbolicLink(), isDirectory: s.isDirectory(), mode: s.mode & 0o777, uid: s.uid, nlink: s.nlink });
    } catch (e) {
      if (errnoOf(e) === 'ENOENT') {
        return null;
      }
      throw e;
    }
  },
  realpath: (p: string): string => realpathSync(p),
  fsType: (p: string): number | null => (process.platform === 'linux' ? statfsSync(p).type : null),
  chmod: (p: string, mode: number): void => chmodSync(p, mode),
});
