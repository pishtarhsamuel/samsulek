// The child process of start-process.test.ts: the real last block of src/cli/start.ts (its own terminal, clocks and signal
// handlers) over a network that is not there. fetch and WebSocket are replaced before the file is loaded, so no request can leave
// this machine. It gets exactly the flags of fomo.cmd and `--data <folder>`; what the test wants comes in FOMO_TEST_CHILD:
// a folder for its notes, and a mode (`plain`, `busy`: a sale that never ends, `throw`: an uncaught error that holds the token).
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startCopy } from './start-copy.ts';

const [mode = 'plain', notes = ''] = (process.env['FOMO_TEST_CHILD'] ?? '').split('|');
const token = process.env['FOMO_BOT_TOKEN'] ?? '';

const until = (signal: AbortSignal | null | undefined): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
  });
let polls = 0;
const fetchHere = async (url: string, init: RequestInit): Promise<Response> => {
  const answer = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.endsWith('/getUpdates')) {
    polls += 1;
    return polls === 1 && mode === 'plain' ? answer([]) : until(init.signal); // never ready: the stop has nobody to tell
  }
  if (url.endsWith('/sendMessage')) {
    appendFileSync(path.join(notes, 'sent'), `${JSON.stringify((JSON.parse(String(init.body)) as { readonly text: string }).text)}\n`);
    return answer({ message_id: 1 });
  }
  return until(init.signal); // the chain says nothing
};
class NoSocket {
  static readonly OPEN = 1;
  readonly readyState = 0;
  close(): void {
    // it never opened
  }
}
Object.defineProperty(globalThis, 'fetch', { value: fetchHere, configurable: true, writable: true });
Object.defineProperty(globalThis, 'WebSocket', { value: NoSocket, configurable: true, writable: true });

setTimeout(() => {
  // the token is in no environment any more, this process's or a child's
  const child = spawnSync(process.execPath, ['-p', 'JSON.stringify(Object.values(process.env))'], { encoding: 'utf8' });
  writeFileSync(path.join(notes, 'env'), JSON.stringify([Object.values(process.env).includes(token), child.status === 0 && child.stdout.includes('['), child.stdout.includes(token)]));
  if (mode === 'throw') {
    throw new Error(`an error that holds ${token}`);
  }
}, 700);

void startCopy((maker, real, args) => {
  const part = real(...args);
  return maker === 'createExitLoop' && mode === 'busy' ? Object.freeze({ ...(part as object), running: () => 1 }) : part;
}, true);
