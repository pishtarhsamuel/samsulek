// `fomo setup` (PHASE3_DESIGN s.24.27, P264; step 3k-8b): once, at the owner's terminal, the data folder, the database,
// config version 1 and the paper account with the amount the owner types twice (D7: it cannot be changed later).
// - Nothing is made before every question is answered and the path rules hold.
// - The database is built as `setup.sqlite` and gets its name at the very end, so `fomo.sqlite` exists exactly when a setup
//   finished; what a cut-off setup left behind never held a trade, and the next one deletes it.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { nodeFsProbe, type FsProbe } from '../app/run-files.ts';
import { HARD_CAPS } from '../config/caps.ts';
import { firstVersion } from '../config/changes.ts';
import { DEFAULT_TUNABLES } from '../config/tunables.ts';
import { systemWall } from '../core/clock.ts';
import { systemRng } from '../core/rng.ts';
import { formatSol, parseSolAmount, type Lamports } from '../core/units.ts';
import { migrate } from '../storage/migrations.ts';
import { setUpConfig, setUpLedger } from '../storage/repo-server.ts';
import { takeRunLock } from '../storage/run-lock.ts';
import { StorageError, openDb, type Db } from '../storage/sqlite.ts';
import { EXIT, PLACES, begin, guarded, pathProblem, realHost, realTerminal, storageText, type Host, type OwnerParts } from './terminal.ts';

const BUILD_FILE = 'setup.sqlite';

/** What is missing reads as the folder setup would make: this user's, on the nearest existing parent's file system. No mode is changed. */
export function plannedProbe(h: Host, dataDir: string): FsProbe {
  const p = h.platform === 'win32' ? path.win32 : path.posix;
  const folders = new Set([dataDir, p.join(dataDir, PLACES.copyDir), p.join(dataDir, PLACES.runDir)]);
  const nearest = (target: string): string => {
    let at = target;
    while (nodeFsProbe.lstat(at) === null && p.dirname(at) !== at) {
      at = p.dirname(at);
    }
    return at;
  };
  return Object.freeze({
    lstat: (target: string) => {
      const s = nodeFsProbe.lstat(target);
      return s === null && folders.has(target) ? Object.freeze({ isSymbolicLink: false, isDirectory: true, mode: 0o700, uid: h.uid ?? 0, nlink: 1 }) : s;
    },
    realpath: (target: string): string => {
      const there = nearest(target);
      return p.join(nodeFsProbe.realpath(there), p.relative(there, target));
    },
    fsType: (target: string): number | null => nodeFsProbe.fsType(nearest(target)),
    chmod: (): void => undefined,
  });
}

function amountOf(text: string | null): Lamports | null {
  if (text === null) {
    return null;
  }
  try {
    const amount = parseSolAmount(text);
    return amount >= 1n && amount <= HARD_CAPS.equitySanityLamports ? amount : null;
  } catch {
    return null; // not a SOL amount
  }
}

/** The database under its working name, complete and closed. */
function build(file: string, copyDir: string, nodeVersion: string, now: () => number, amount: Lamports): void {
  for (const old of [file, `${file}-wal`, `${file}-shm`]) {
    rmSync(old, { force: true });
  }
  const db: Db = openDb(file, { busyTimeoutMs: 5_000, create: true });
  try {
    migrate(db, { now, backupDir: copyDir, nodeVersion, allowFresh: true });
    const at = now();
    db.transaction((tx) => {
      setUpConfig(tx, at, firstVersion(DEFAULT_TUNABLES, at));
      setUpLedger(tx, at, amount);
    });
  } finally {
    db.close();
  }
}

export async function runSetup(p: OwnerParts, args: readonly string[]): Promise<number> {
  const { term, host, now } = p;
  const no = (text: string): number => {
    term.say(text);
    return EXIT.refused;
  };
  const begun = begin(host, term, args, []);
  if (typeof begun === 'number') {
    return begun;
  }
  if (!term.interactive) {
    return no('Run this in a PowerShell window.');
  }
  const { dataDir } = begun;
  const file = path.join(dataDir, PLACES.dbFile);
  const already = (): number => no('The bot is set up already. The paper amount cannot be changed (D7). Nothing was changed.');
  const planned = pathProblem(host, dataDir, plannedProbe(host, dataDir));
  if (planned !== null) {
    return no(planned);
  }
  if (existsSync(file)) {
    return already();
  }
  const amount = amountOf(await term.ask('Paper amount in SOL (recommended: 0.55):', { hidden: false }));
  if (amount === null) {
    return no('That is not an amount above 0 and up to 2 SOL, written like 0.55. Nothing was changed.');
  }
  if (amountOf(await term.ask('Type it again. It cannot be changed later:', { hidden: false })) !== amount) {
    return no('The two amounts are not the same. Nothing was changed.');
  }

  for (const dir of [dataDir, path.join(dataDir, PLACES.copyDir), path.join(dataDir, PLACES.runDir), path.join(dataDir, PLACES.logDir)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const made = pathProblem(host, dataDir, nodeFsProbe);
  if (made !== null) {
    return no(made);
  }
  try {
    const lock = takeRunLock(path.join(dataDir, PLACES.runDir));
    if (lock === null) {
      return no('Another fomo program is running.');
    }
    try {
      if (existsSync(file)) {
        return already();
      }
      const building = path.join(dataDir, BUILD_FILE);
      build(building, path.join(dataDir, PLACES.copyDir), host.version, now, amount);
      if (existsSync(`${building}-wal`)) {
        return no('The new database did not close (setup-not-closed). Run .\\fomo setup again.');
      }
      renameSync(building, file);
    } finally {
      lock.release();
    }
  } catch (e) {
    if (e instanceof StorageError) {
      return no(storageText(e));
    }
    throw e;
  }
  term.say(`Set up. Paper account: ${formatSol(amount)} SOL. No real money is involved. Next: .\\fomo start`);
  return EXIT.ok;
}

if (import.meta.main) {
  const term = realTerminal();
  process.exit(await guarded(term, () => runSetup({ term, host: realHost(), now: () => systemWall.now(), rng: systemRng }, process.argv.slice(2))));
}
