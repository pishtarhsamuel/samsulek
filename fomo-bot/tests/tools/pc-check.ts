// `.\fomo check`: does this PC do what the bot counts on (PHASE3_DESIGN s.24.30; U50, U51, U53 to U55, C139, C167, C170,
// C173)? Run by the owner before the first `.\fomo setup`. It writes only into a new temp folder, which it deletes at the
// end, looks at the place of the real data folder without touching it, asks three public addresses, and needs no secret.
// It is a tool beside the bot, not a part of it: it may start other processes, which src/ may not.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { askKill, clearKillFile, countStart, createAnchorFile, createKillSentinel, freeBytes, lookKill, nodeFsProbe } from '../../src/app/run-files.ts';
import { PUBLICNODE, PUBLIC_MAINNET } from '../../src/chain/providers.ts';
import { plannedProbe } from '../../src/cli/setup.ts';
import { PLACES, TOKEN_NAME, pathProblem, realHost, realTerminal, takeToken, type Terminal } from '../../src/cli/terminal.ts';
import { runtimeRefusals } from '../../src/core/runtime-check.ts';
import { migrate } from '../../src/storage/migrations.ts';
import { RUN_LOCK_RULES, takeRunLock } from '../../src/storage/run-lock.ts';
import { openDb } from '../../src/storage/sqlite.ts';
import { BOT_API_BASE } from '../../src/telegram/transport.ts';

const ME = fileURLToPath(import.meta.url);
const MIN_FREE = 300 * 1_048_576;
const KILLS = 10;
const NET_MS = 15_000;
const KEY_MS = 60_000;
/** Longer than the 5 s after which some systems end a program that does not stop. */
const STOP_MS = 8_000;

type Result = 'PASS' | 'FAIL' | 'SKIP';
const results: { readonly name: string; readonly result: Result }[] = [];
const term: Terminal = realTerminal();
const wait = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

function note(result: Result, name: string, more = ''): void {
  results.push({ name, result });
  term.say(`${result}  ${name}${more === '' ? '' : `: ${more}`}`);
}

/** One check; what it throws is a FAIL with the error's code only (its text may name folders). */
async function check(name: string, run: () => string | null | Promise<string | null>): Promise<void> {
  try {
    const problem = await run();
    note(problem === null ? 'PASS' : 'FAIL', name, problem ?? '');
  } catch (e) {
    note('FAIL', name, `error ${String((Object(e) as { readonly code?: unknown }).code ?? (e instanceof Error ? e.name : 'unknown'))}`);
  }
}

// ---------------------------------------------------------------- the second process of the lock check

/** Takes the lock of `dir` and holds it until it is killed. */
function hold(dir: string): void {
  process.stdout.write(takeRunLock(dir) === null ? 'no\n' : 'held\n');
  setInterval(() => undefined, 1_000);
}

const FLAGS = process.execArgv;

async function holder(dir: string): Promise<{ readonly held: boolean; kill(): Promise<void> }> {
  const p = spawn(process.execPath, [...FLAGS, ME, 'hold', dir], { stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = new Promise<void>((r) => {
    p.once('exit', () => {
      r();
    });
  });
  const said = await Promise.race([
    new Promise<string>((r) => {
      p.stdout.once('data', (b: Buffer) => {
        r(b.toString('latin1').trim());
      });
    }),
    gone.then(() => 'ended'),
  ]);
  return {
    held: said === 'held',
    kill: async () => {
      p.kill('SIGKILL');
      await gone;
    },
  };
}

// ---------------------------------------------------------------- without the owner

async function machine(dataDir: string, dir: string): Promise<void> {
  const host = realHost();
  await check('Windows, and the Node version the bot needs', () => {
    const wrong = runtimeRefusals(host);
    return host.platform !== 'win32' ? `this is ${host.platform}` : wrong.length > 0 ? `${wrong.length} refusal(s); this is Node ${host.version}` : null;
  });
  const run = path.join(dir, PLACES.runDir);
  for (const made of [run, path.join(dir, PLACES.copyDir)]) {
    mkdirSync(made, { mode: 0o700 });
  }
  await check('the rules for a data folder, on the temp folder', () => pathProblem(host, dir, nodeFsProbe));
  // Only looked at: the same rules on the real place, as setup looks before it makes anything.
  await check('the place of the real data folder', () => pathProblem(host, dataDir, plannedProbe(host, dataDir)));
  const above = path.dirname(path.dirname(dataDir));
  await check('free disk space can be read', () => {
    const free = freeBytes(above);
    if (free !== null) {
      term.say(`      ${Math.floor(free / 1_073_741_824)} GB free: compare it with what Explorer says for this drive.`);
    }
    return free === null ? 'it cannot be read' : free < MIN_FREE ? 'under 300 MB' : null;
  });
  await check('the bot token can be taken out of the environment', () => {
    const env = process.env;
    env[TOKEN_NAME] = 'made-up';
    const taken = takeToken(env);
    const child = spawnSync(process.execPath, ['-e', `process.exit('${TOKEN_NAME}' in process.env ? 1 : 0)`]);
    return taken !== 'made-up' || TOKEN_NAME in env || child.status !== 0 ? 'it is still there' : null;
  });
  await check('the database', () => {
    const file = path.join(dir, PLACES.dbFile);
    const o = { now: () => Date.now(), backupDir: path.join(dir, PLACES.copyDir), nodeVersion: process.version };
    const first = openDb(file, { busyTimeoutMs: 5_000, create: true });
    try {
      migrate(first, { ...o, allowFresh: true });
    } finally {
      first.close();
    }
    const again = openDb(file, { busyTimeoutMs: 5_000, create: false, readOnly: true });
    try {
      migrate(again, { ...o, allowFresh: false });
    } finally {
      again.close();
    }
    return null;
  });
  await check('the small files of the run folder', () => {
    const anchors = createAnchorFile(run);
    const a = { id: 1, hash: 'a'.repeat(64), at: 1_766_000_000_000 };
    anchors.write(a);
    anchors.write({ ...a, id: 2 }); // over the old one
    if (anchors.read()?.id !== 2) {
      return 'a file is not replaced';
    }
    const now = Date.now();
    if (countStart(run, now) !== 0 || countStart(run, now + 1) !== 1) {
      return 'the starts are not counted';
    }
    const bot = createKillSentinel(run); // what the running bot asks
    if (bot.present()) {
      return 'a KILL is seen that is not there';
    }
    const made = askKill(run);
    if (!bot.present()) {
      return 'the bot does not see the KILL file';
    }
    const first = lookKill(run);
    const again = askKill(run);
    const second = lookKill(run);
    if (made !== 'done' || again !== 'done' || !first.there || !second.there || first.mark === null || second.mark === null || first.mark === second.mark) {
      return 'the KILL file is not marked';
    }
    return clearKillFile(run, first.mark) !== 'newer' || clearKillFile(run, second.mark) !== 'gone' || lookKill(run).there || bot.present() ? 'the KILL file is not cleared as it should be' : null;
  });
  await check('one bot per folder', async () => {
    const h = await holder(run);
    try {
      if (!h.held) {
        return 'the first one does not get the lock';
      }
      if (takeRunLock(run) !== null) {
        return 'a second one gets the lock';
      }
      if (process.platform === 'win32') {
        try {
          unlinkSync(path.join(run, RUN_LOCK_RULES.file));
          return 'the held lock file can be deleted';
        } catch {
          // right
        }
      }
      return null;
    } finally {
      await h.kill();
    }
  });
  await check(`the lock is free after a crash, ${KILLS} times`, async () => {
    const waits: number[] = [];
    for (let i = 0; i < KILLS; i += 1) {
      const h = await holder(run);
      await h.kill();
      const t = performance.now();
      const lock = takeRunLock(run);
      waits.push(Math.round(performance.now() - t));
      if (!h.held || lock === null || !lock.same()) {
        lock?.release();
        return `round ${i + 1}; waits in ms: ${waits.join(' ')}`;
      }
      lock.release();
    }
    term.say(`      waits in ms: ${waits.join(' ')}`);
    return null;
  });
}

async function network(): Promise<void> {
  for (const [name, at] of [['the public Solana node answers', PUBLIC_MAINNET], ['the second node, PublicNode, answers', PUBLICNODE]] as const) {
    await check(name, async () => {
      const r = await fetch(at.httpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }),
        signal: AbortSignal.timeout(NET_MS),
      });
      const body = (await r.json()) as { readonly result?: unknown };
      return typeof body.result === 'number' ? null : `status ${r.status}`;
    });
  }
  await check("PublicNode's live stream", async () => {
    const ws = new WebSocket(PUBLICNODE.wsUrl);
    try {
      return await Promise.race([
        new Promise<string | null>((r) => {
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slotSubscribe' }));
          });
          let messages = 0;
          ws.addEventListener('message', () => {
            messages += 1;
            if (messages === 3) {
              r(null);
            }
          });
          ws.addEventListener('error', () => {
            r('no connection');
          });
        }),
        wait(NET_MS).then(() => 'no messages within 15 s'),
      ]);
    } finally {
      ws.close();
    }
  });
  await check('Telegram can be reached', async () => {
    // No token: the address answers "not found" to a made-up name, which is all this needs.
    const r = await fetch(`${BOT_API_BASE}/bot0:made-up/getMe`, { signal: AbortSignal.timeout(NET_MS) });
    const body = (await r.json()) as { readonly ok?: unknown };
    return body.ok === false && (r.status === 401 || r.status === 404) ? null : `status ${r.status}`;
  });
}

// ---------------------------------------------------------------- with the owner

/** y or n, asked up to three times; null when neither came: then nothing is taken as good. */
const yesNo = async (question: string): Promise<boolean | null> => {
  for (let i = 0; i < 3; i += 1) {
    const a = ((await term.ask(`${question} (y or n)`, { hidden: false })) ?? '').trim().toLowerCase();
    if (a === 'y' || a === 'n') {
      return a === 'y';
    }
  }
  return null;
};

/** Three made-up lines at the hidden question: the first is the answer, the rest is thrown away, nothing is shown. Null: good. */
async function paste(): Promise<string | null> {
  let why = '';
  for (let i = 0; i < 3; i += 1) {
    const pasted = await term.ask('Paste:', { hidden: true });
    const seen = await yesNo('Did any pasted line show up after "Paste:"?');
    if (seen !== false) {
      return seen === null ? 'no y or n' : 'a pasted line was shown'; // no second try for this one
    }
    if (pasted === 'echo first-line') {
      return null;
    }
    // Only what kind of thing came, never the text itself.
    why = pasted === null ? 'a key came, not a text' : pasted === '' ? 'only an empty line came' : `another text of ${pasted.length} characters came`;
    if (i < 2) {
      term.say(`   Not yet: ${why}. Copy the three lines again, from the first "echo" on, and paste with a RIGHT CLICK this time.`);
    }
  }
  return `three tries, and at the last one ${why}`;
}

/** Waits for `signal`; then "stops" for 8 s, as the bot does, whatever keys come. */
function keyStops(signal: NodeJS.Signals): Promise<string | null> {
  return new Promise((resolve) => {
    let begun = false;
    const on = (): void => {
      if (begun) {
        return;
      }
      begun = true;
      clearTimeout(late);
      term.say('      Got it. Press the same keys once more, then wait 8 seconds.');
      setTimeout(() => {
        process.removeListener(signal, on);
        resolve(null);
      }, STOP_MS);
    };
    const late = setTimeout(() => {
      process.removeListener(signal, on);
      resolve('no signal within 60 s');
    }, KEY_MS);
    process.on(signal, on);
  });
}

async function keyboard(): Promise<void> {
  if (!term.interactive) {
    note('SKIP', 'the keyboard checks', 'no terminal here; run .\\fomo check in PowerShell');
    return;
  }
  term.say('');
  term.say('Now five checks with you. Never type or paste a real token or password here.');
  term.say('');
  term.say('1. Type the word   river   and press Enter. The letters must NOT show.');
  const word = await term.ask('Word:', { hidden: true });
  const shown = await yesNo('Did you see the letters?');
  note(word === 'river' && shown === false ? 'PASS' : 'FAIL', 'a hidden answer', word !== 'river' ? 'the word did not arrive' : shown === null ? 'no y or n' : '');
  term.say('');
  term.say('2. Copy these three lines with the mouse:');
  term.say('');
  term.say('echo first-line');
  term.say('echo second-line');
  term.say('echo third-line');
  term.say('');
  term.say('   Then paste them at the question below with a right click. You will see nothing: that is right. Press Enter if nothing happens.');
  const bad = await paste();
  note(bad === null ? 'PASS' : 'FAIL', 'a paste of several lines', bad ?? '');
  term.say('');
  term.say('3. Press Ctrl+C at the question below. This program must go on.');
  const none = await term.ask('Ctrl+C now:', { hidden: true });
  note(none === null ? 'PASS' : 'FAIL', 'Ctrl+C in a question means no answer');
  term.say('');
  term.say('4. Press Ctrl+C again, now. You have 60 seconds.');
  await check('Ctrl+C after a question lets the bot stop in its own time', () => keyStops('SIGINT'));
  term.say('');
  if (await yesNo('5. Does your keyboard have a Pause/Break key?')) {
    term.say('   Press Ctrl+Break now. You have 60 seconds.');
    await check('Ctrl+Break does the same', () => keyStops('SIGBREAK'));
  } else {
    note('SKIP', 'Ctrl+Break', 'no such key');
  }
}

async function main(dataDir: string): Promise<number> {
  term.say('This checks your PC for the bot. It takes about 3 minutes, and changes nothing outside a temp folder.');
  term.say('');
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'fomo-check-')));
  try {
    await machine(dataDir, dir);
    await network();
    await keyboard();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      term.say(`      The temp folder is still there (${readdirSync(dir).length} files); Windows clears it some day.`);
    }
  }
  const failed = results.filter((r) => r.result === 'FAIL');
  term.say('');
  if (failed.length > 0) {
    term.say(`${failed.length} of ${results.length} checks FAILED. Do not run .\\fomo setup yet. Send Claude the lines above.`);
  } else if (!term.interactive) {
    term.say('NOT COMPLETE: the keyboard checks did not run. Do not run .\\fomo setup yet.');
  } else {
    term.say(`ALL GOOD: ${results.length} checks, none failed.`);
  }
  if (term.interactive) {
    term.say('Last one, by eye: press the Up arrow a few times now. None of the three pasted lines may come up.');
  }
  return failed.length === 0 && term.interactive ? 0 : 1;
}

const [first, second] = process.argv.slice(2);
if (first === 'hold' && second !== undefined) {
  hold(second);
} else if (first === '--data' && second !== undefined && path.isAbsolute(second)) {
  process.exit(await main(second));
} else {
  term.say('Use: .\\fomo check');
  process.exit(2);
}
