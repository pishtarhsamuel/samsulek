// `.\fomo report` (PHASE3_DESIGN s.24.34): what blocked buying in the last run, from the bot's own log, for the owner to paste. It
// opens day files for reading, from the newest back to the one the last run began in, and nothing else: no lock, no
// database, no network, no write, so it may run beside the bot. A tool beside the bot, not a part of it.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { NO_RUN, isStart, reportOf } from './report.ts';

const DAY_FILE = /^decisions-\d{4}-\d{2}-\d{2}\.jsonl$/;

function main(dataDir: string): number {
  let lines: string[] = [];
  try {
    const logs = path.join(dataDir, 'logs');
    const days = readdirSync(logs)
      .filter((f) => DAY_FILE.test(f))
      .sort()
      .reverse();
    for (const f of days) {
      const older = readFileSync(path.join(logs, f), 'utf8').split('\n');
      lines = older.concat(lines);
      if (older.some(isStart)) {
        break;
      }
    }
  } catch (e) {
    const code = String((Object(e) as { readonly code?: unknown }).code ?? 'unknown');
    console.log(code === 'ENOENT' ? NO_RUN : `The log could not be read (${code}). Send Claude this line.`);
    return 1;
  }
  const out = reportOf(lines, Date.now());
  console.log(out.join('\n'));
  return out[0] === NO_RUN ? 1 : 0;
}

const [flag, dir, ...more] = process.argv.slice(2);
if (flag === '--data' && dir !== undefined && more.length === 0 && path.isAbsolute(dir)) {
  process.exitCode = main(dir);
} else {
  console.log('Use: .\\fomo report');
  process.exitCode = 2;
}
