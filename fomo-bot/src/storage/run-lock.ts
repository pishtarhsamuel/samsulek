// The run lock (PHASE3_DESIGN s.24.27, P260, P268; step 3k-8a): one bot per data folder. It is a small SQLite file of its
// own, held by an open exclusive transaction, so the operating system frees it when the process ends in any way.
// - The handle is in a module-level variable: a handle that only a local variable names can be garbage collected, and the
//   lock would go with it (s.24.18).
// - The file is only ever looked at with lstat while it is held: on Linux, opening and closing it by other means in this
//   process would drop SQLite's lock (s.24.18).
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { StorageError, takeExclusive } from './sqlite.ts';

/** P194. */
export const RUN_LOCK_RULES = Object.freeze({ file: 'lock.sqlite', busyTimeoutMs: 2_000 });

export interface RunLock {
  readonly held: true;
  /** False when the file is gone or another one. A StorageError when it cannot be looked at, which proves nothing. */
  same(): boolean;
  /** A second call does nothing. */
  release(): void;
}

let hold: { close(): void } | null = null;

const errnoOf = (e: unknown): string => String((Object(e) as { readonly code?: unknown }).code);

/** null: no such file. */
function identityOf(file: string): string | null {
  try {
    const s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return s === undefined ? null : `${s.dev}:${s.ino}`;
  } catch (e) {
    throw new StorageError('io', `the lock file cannot be looked at (${errnoOf(e)})`);
  }
}

/** null: held, by another process or by this one. Throws a StorageError when the file cannot be used. */
export function takeRunLock(runDir: string): RunLock | null {
  if (hold !== null) {
    return null;
  }
  const file = path.join(runDir, RUN_LOCK_RULES.file);
  const taken = takeExclusive(file, RUN_LOCK_RULES.busyTimeoutMs);
  if (taken === null) {
    return null;
  }
  let identity: string | null;
  try {
    identity = identityOf(file);
  } catch (e) {
    taken.close();
    throw e;
  }
  hold = taken;
  return Object.freeze({
    held: true as const,
    same: (): boolean => identity !== null && identityOf(file) === identity,
    release: (): void => {
      if (hold === taken) {
        hold = null;
        taken.close();
      }
    },
  });
}
