// `fomo reset-halt [--clear-kill]` (PHASE3_DESIGN s.24.27, P270 to P272, C147; step 3k-8b): the owner, at the terminal and with
// the bot stopped, sees every halt and KILL, types a code that was just drawn, and lifts them. Only the owner runs it.
// - Halts and KILL go in one transaction: a halt that cannot be lifted keeps KILL too.
// - A KILL that is only a file is stored first, so it has its audit rows and D6's wait like any other.
// - The KILL file goes after the COMMIT, only with the flag, and only the one that was shown: a newer one stays.
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { clearKillFile, lookKill, type KillFile } from '../app/run-files.ts';
import { systemWall } from '../core/clock.ts';
import { systemRng } from '../core/rng.ts';
import { readFlags, readHalts, setKill } from '../storage/repo-flags.ts';
import { clearKill, resetHalts } from '../storage/repo-server.ts';
import { takeRunLock } from '../storage/run-lock.ts';
import { StorageError, type Db } from '../storage/sqlite.ts';
import { EXIT, PLACES, begin, guarded, openReady, realHost, realTerminal, storageText, typedCode, type OwnerParts } from './terminal.ts';

const FLAG = '--clear-kill';

/** After the COMMIT: the file that was shown is deleted; the exit code, and why when it is not 0. */
function clearFile(p: OwnerParts, runDir: string, shown: KillFile): number {
  const { term } = p;
  const outcome = !shown.there ? (lookKill(runDir).there ? 'newer' : 'gone') : shown.mark === null ? 'failed' : clearKillFile(runDir, shown.mark);
  if (outcome === 'gone') {
    return EXIT.ok;
  }
  term.say(
    outcome === 'newer' ? 'A newer KILL was set meanwhile. It stays.' : 'The KILL file could not be deleted, so KILL comes back at the next start. Run this again.',
  );
  return EXIT.fault;
}

async function lift(p: OwnerParts, db: Db, runDir: string, withKill: boolean): Promise<number> {
  const { term, now, rng } = p;
  const no = (text: string): number => {
    term.say(text);
    return EXIT.refused;
  };
  const halts = readHalts(db).map((h) => h.reason);
  const stored = readFlags(db).kill;
  const file = lookKill(runDir);
  const kill = stored !== null || file.there;
  for (const reason of halts) {
    term.say(`Halt: ${reason}`);
  }
  if (kill) {
    term.say(stored === null ? 'KILL (only the file)' : `KILL (set by: ${stored.source})`);
  }
  if (halts.length === 0 && !kill) {
    return no('Nothing is set.');
  }
  if (halts.length === 0 && !withKill) {
    return no('KILL is set. To lift it: .\\fomo reset-halt --clear-kill');
  }
  if (kill && !withKill) {
    term.say('KILL stays set.');
  }
  const clearing = kill && withKill;
  if (!(await typedCode(term, rng.nonceId().slice(3, 9), clearing ? 'This lifts KILL and every halt above.' : 'This lifts every halt above.'))) {
    return no('Nothing was changed.');
  }
  const at = now();
  try {
    db.transaction((tx) => {
      if (halts.length > 0) {
        resetHalts(tx, at);
      }
      if (clearing) {
        if (readFlags(tx).kill === null) {
          setKill(tx, at, 'cli');
        }
        clearKill(tx, at);
      }
    });
  } catch (e) {
    const held = e instanceof StorageError && e.code === 'row-count' ? halts.find((r) => r.startsWith('peak-halt:') && e.detail.includes(` of ${r.slice('peak-halt:'.length)} `)) : undefined;
    if (held === undefined) {
      throw e;
    }
    return no(`One halt cannot be lifted yet: ${held}. Nothing was changed.`);
  }
  const code = withKill ? clearFile(p, runDir, file) : EXIT.ok;
  if (code === EXIT.ok) {
    term.say('Lifted. New buys may start 15 minutes later at the earliest.');
  }
  return code;
}

export async function runResetHalt(p: OwnerParts, args: readonly string[]): Promise<number> {
  const { term, host, now } = p;
  const no = (text: string): number => {
    term.say(text);
    return EXIT.refused;
  };
  const begun = begin(host, term, args, [FLAG]);
  if (typeof begun === 'number') {
    return begun;
  }
  if (!term.interactive) {
    return no('Run this in a PowerShell window.');
  }
  const runDir = path.join(begun.dataDir, PLACES.runDir);
  if (!existsSync(runDir)) {
    return no('The bot is not set up here. Run .\\fomo setup first.');
  }
  try {
    const lock = takeRunLock(runDir);
    if (lock === null) {
      return no('Stop the bot first: Ctrl+C in its window.');
    }
    try {
      const db: Db | null = openReady(host, term, begun.dataDir, now);
      if (db === null) {
        return EXIT.refused;
      }
      try {
        return await lift(p, db, runDir, begun.flags.has(FLAG));
      } finally {
        db.close();
      }
    } finally {
      lock.release();
    }
  } catch (e) {
    if (e instanceof StorageError) {
      return no(storageText(e));
    }
    throw e;
  }
}

if (import.meta.main) {
  const term = realTerminal();
  process.exit(await guarded(term, () => runResetHalt({ term, host: realHost(), now: () => systemWall.now(), rng: systemRng }, process.argv.slice(2))));
}
