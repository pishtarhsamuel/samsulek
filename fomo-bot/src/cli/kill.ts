// `fomo kill` (PHASE3_DESIGN s.24.27, P262, P272; step 3k-8b): makes the KILL file, or marks the one that is there as new. It
// is the emergency stop, so it asks nothing and refuses for one reason only: the run folder cannot be found or written.
// No runtime check, no lock, no database, no terminal; words it does not know are ignored.
import path from 'node:path';
import process from 'node:process';
import { askKill } from '../app/run-files.ts';
import { EXIT, PLACES, guarded, realHost, realTerminal, takeToken, type OwnerParts } from './terminal.ts';

export function runKill(p: Pick<OwnerParts, 'term' | 'host'>, args: readonly string[]): number {
  const { term, host } = p;
  takeToken(host.env);
  const at = args.indexOf('--data');
  const dataDir = at < 0 ? undefined : args[at + 1];
  const outcome = dataDir === undefined || dataDir === '' ? 'no-folder' : askKill(path.join(dataDir, PLACES.runDir));
  if (outcome === 'done') {
    term.say('KILL is set. No new buys. A running bot sees it within a second or two, a stopped one at its next start. It sells nothing: /panic sells. To lift it: .\\fomo reset-halt --clear-kill');
    return EXIT.ok;
  }
  if (outcome === 'kept') {
    term.say('KILL was set already and stays set. It could not be marked as new: if a .\\fomo reset-halt is waiting for its code, close that window.');
    return EXIT.ok;
  }
  if (outcome === 'no-folder') {
    term.say('There is no bot here. Nothing was stopped.');
  } else {
    term.say('The KILL file could not be made. Nothing was stopped.');
    term.say("Close the bot's window to end it.");
  }
  return EXIT.refused;
}

if (import.meta.main) {
  const term = realTerminal();
  process.exit(await guarded(term, () => runKill({ term, host: realHost() }, process.argv.slice(2))));
}
