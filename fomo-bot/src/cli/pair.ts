// `fomo pair` (PHASE3_DESIGN s.24.27; step 3k-8b): a new pairing code, shown on this terminal only and stored as its
// sha256. It works while the bot runs. The code is shown only after its hash is stored; it is good for ten minutes.
import process from 'node:process';
import { systemWall } from '../core/clock.ts';
import { systemRng } from '../core/rng.ts';
import { newPairingCode } from '../storage/repo-pairing.ts';
import { StorageError, type Db } from '../storage/sqlite.ts';
import { pairCodeFrom, pairCodeHash } from '../telegram/auth.ts';
import { EXIT, begin, guarded, openReady, realHost, realTerminal, storageText, type OwnerParts } from './terminal.ts';

export async function runPair(p: OwnerParts, args: readonly string[]): Promise<number> {
  const { term, host, now, rng } = p;
  const begun = begin(host, term, args, []);
  if (typeof begun === 'number') {
    return begun;
  }
  if (!term.interactive) {
    term.say('Run this in a PowerShell window.');
    return EXIT.refused;
  }
  const db: Db | null = openReady(host, term, begun.dataDir, now);
  if (db === null) {
    return EXIT.refused;
  }
  try {
    const random = rng.approvalKey();
    const code = pairCodeFrom(random.slice(0, 8));
    random.fill(0);
    const at = now();
    const made = db.transaction((tx) => newPairingCode(tx, at, pairCodeHash(code)));
    term.say(`Send this to your bot in Telegram within 10 minutes: /pair ${code}`);
    if (made.repair) {
      term.say('The Telegram account paired now stays until the new code is used.');
    }
    return EXIT.ok;
  } catch (e) {
    if (e instanceof StorageError) {
      term.say(storageText(e));
      return EXIT.refused;
    }
    throw e;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const term = realTerminal();
  process.exit(await guarded(term, () => runPair({ term, host: realHost(), now: () => systemWall.now(), rng: systemRng }, process.argv.slice(2))));
}
