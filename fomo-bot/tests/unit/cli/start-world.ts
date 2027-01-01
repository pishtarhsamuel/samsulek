// The world of the tests of `fomo start` (docs/PHASE3_DESIGN.md s.24.27, part 5; step 3k-8c): runStart over a set-up data folder, the
// fake provider of tests/unit/app/engine-world.ts behind a fake fetch and a fake WebSocket, a fake Bot API behind another fetch, and
// one hand clock for all of it: a wait of 20 s or a minute costs no real time. No key, no network, no file outside a temp folder;
// the token is made up. The chain has a slot every 214 ms: at 400 ms no paper order would fill (P156).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { START_RULES_8C, runStart, type StartParts } from '../../../src/cli/start.ts';
import type { Host } from '../../../src/cli/terminal.ts';
import type { HttpOutcome } from '../../../src/chain/http.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import { claimPairing } from '../../../src/storage/repo-telegram.ts';
import { takeRunLock } from '../../../src/storage/run-lock.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { pairClaimOf, pairCodeHash } from '../../../src/telegram/auth.ts';
import { provider, type Provider } from '../app/engine-world.ts';
import { startCopy, type StartSpy } from './start-copy.ts';
import { T, host, ready, terminal, type Answer, type FakeTerminal, type World } from './owner-world.ts';

export const RULES = START_RULES_8C;
/** Of the shape BotFather gives, and made up: nobody has it. */
export const BOT_TOKEN = `7000000001:${'MadeUpByTheTests_'.repeat(2)}x`;
export const OWNER = 7_000_000_001n;
const CODE = 'abcdefgh2345';

/** The owner is paired already (as after `fomo pair` and /pair). */
export function paired(db: Db): void {
  db.transaction((tx) => newPairingCode(tx, T, pairCodeHash(CODE)));
  const claim = pairClaimOf({ kind: 'message', updateId: 1, chatId: OWNER, privateChat: true, from: { id: OWNER, isBot: false }, text: `/pair ${CODE}` } as Parameters<typeof pairClaimOf>[0]);
  assert.ok(claim.ok);
  db.transaction((tx) => claimPairing(tx, T, claim.claim));
}

// ---------------------------------------------------------------- the network

const JSON_HEADERS = { 'content-type': 'application/json' };
/** Ends as fetch does when its signal aborts: with an error that names the URL. */
const aborted = (url: string, init: RequestInit): Promise<never> =>
  new Promise((_resolve, reject) => {
    const end = (): void => {
      reject(new Error(`aborted: ${url}`));
    };
    if (init.signal?.aborted === true) {
      end();
    }
    init.signal?.addEventListener('abort', end, { once: true });
  });

export interface FakeBot {
  readonly fetch: NonNullable<StartParts['net']>['bot'];
  /** Every message, in order, with its buttons' data. */
  readonly sent: { readonly text: string; readonly buttons: readonly string[] }[];
  /** The methods asked, in order. */
  readonly asked: string[];
  /** The owner types, or presses a button. */
  says(text: string): void;
  presses(data: string): void;
  /** Every call is answered with this status; null: as usual. */
  status: number | null;
  /** sendMessage is never answered. */
  mute: boolean;
}
export function fakeBot(p: Provider, seen: (what: string) => void = () => undefined): FakeBot {
  let id = 100;
  let polls = 0;
  let waiting: Record<string, unknown>[] = [];
  let wake: () => void = () => undefined;
  const push = (u: Record<string, unknown>): void => {
    id += 1;
    waiting.push({ update_id: id, ...u });
    wake();
  };
  const person = { id: Number(OWNER), is_bot: false, first_name: 'Owner' };
  const chat = { id: Number(OWNER), type: 'private', first_name: 'Owner' };
  const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: JSON_HEADERS });
  const bot: FakeBot = {
    sent: [],
    asked: [],
    status: null,
    mute: false,
    says: (text) => {
      push({ message: { message_id: id, date: 1, chat, from: person, text } });
    },
    presses: (data) => {
      push({ callback_query: { id: `q${String(id)}`, from: person, chat_instance: 'ci', data, message: { message_id: 2, date: 1, chat } } });
    },
    fetch: async (url, init) => {
      const method = url.slice(url.lastIndexOf('/') + 1);
      assert.equal(url, `https://api.telegram.org/bot${BOT_TOKEN}/${method}`);
      bot.asked.push(method);
      seen(`bot ${method}`);
      const end = aborted(url, init);
      end.catch(() => undefined);
      if (bot.status !== null) {
        return new Response('{"ok":false}', { status: bot.status, headers: JSON_HEADERS });
      }
      if (method === 'getUpdates') {
        polls += 1;
        if (polls > 1 && waiting.length === 0) {
          // the long poll: an update, or 25 s
          await Promise.race([
            end,
            new Promise<void>((resolve) => {
              wake = resolve;
              p.net.at(p.net.now() + 25_000, resolve);
            }),
          ]);
        }
        const now = waiting;
        waiting = [];
        return ok(now);
      }
      if (method === 'sendMessage') {
        if (bot.mute) {
          return end;
        }
        const body = JSON.parse(String(init.body)) as { readonly text: string; readonly reply_markup?: { readonly inline_keyboard: readonly (readonly { readonly callback_data: string }[])[] } };
        bot.sent.push({ text: body.text, buttons: (body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data) });
        return ok({ message_id: 9 });
      }
      return ok(true);
    },
  };
  return bot;
}

const methodOf = (text: string): string => String((JSON.parse(text) as { readonly method?: unknown }).method);

/** The two providers of engine-world.ts, behind the two doors start.ts has; `seen` hears what each was asked and told. */
export function chainNet(p: Provider, seen: (what: string) => void = () => undefined): Pick<NonNullable<StartParts['net']>, 'chain' | 'open'> {
  const responseOf = (o: HttpOutcome): Response => {
    assert.equal(o.kind, 'response');
    return o.kind === 'response' ? new Response(o.bodyText, { status: o.status, headers: JSON_HEADERS }) : Response.error();
  };
  return {
    chain: async (url, init) => {
      seen('chain request');
      const end = aborted(url, init);
      end.catch(() => undefined);
      const to = [p.data, p.data.feed].find((x) => x.endpoint.httpUrl === new URL(url).origin) ?? assert.fail('an address of neither provider');
      seen(`asked ${to.endpoint.id} ${methodOf(String(init.body))}`);
      return responseOf(await Promise.race([to.transport.post({ bodyText: String(init.body), timeoutMs: 10_000, maxBytes: 16_777_216 }), end]));
    },
    open: (url) => {
      seen('chain socket');
      const ws = {
        readyState: 0,
        binaryType: 'blob',
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: { readonly data: string }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        send: (text: string): void => {
          seen(`told ${p.data.feed.endpoint.id} ${methodOf(text)}`);
          handle.send(text);
        },
        close: (): void => {
          ws.readyState = 3;
          handle.terminate();
        },
      };
      assert.equal(url, p.data.feed.endpoint.wsUrl);
      const handle = p.data.feed.socket(url, {
        open: () => {
          ws.readyState = 1;
          ws.onopen?.();
        },
        message: (data: unknown) => {
          ws.onmessage?.({ data: data as string });
        },
        closed: () => {
          ws.readyState = 3;
          ws.onclose?.();
        },
        error: () => {
          ws.onerror?.();
        },
      });
      return ws as unknown as WebSocket;
    },
  };
}

// ---------------------------------------------------------------- one run

export interface Run {
  readonly term: FakeTerminal;
  readonly host: Host;
  /** The exit code; null while it runs. */
  code(): number | null;
  signal(): void;
  fault(): void;
}
export interface RunOptions {
  /** Given: by the variable. null: no variable. */
  readonly token?: string | null;
  readonly answers?: readonly Answer[];
  readonly interactive?: boolean;
  readonly host?: Host;
  readonly args?: readonly string[];
  readonly spy?: StartSpy;
  readonly onSay?: (text: string) => void;
}
export interface StartWorld extends World {
  readonly p: Provider;
  readonly bot: FakeBot;
  /** What went out, and what a spy noted, in order. */
  readonly events: string[];
  begin(o?: RunOptions): Promise<Run>;
  /** The clock goes on by `ms`; what is due runs. */
  pass(ms: number): Promise<void>;
  /** Until `done`, looked at every 250 ms; how long it took. */
  until(done: () => boolean, maxMs: number, what?: string): Promise<number>;
  /** Until the run ends: its code, and how long it took. */
  over(r: Run, maxMs?: number): Promise<{ readonly code: number; readonly ms: number }>;
}

/** Drives runs over `w`'s folder; at the end every run that is still there is stopped, and the folder must be free. */
export async function drive(w: World, p: Provider, fn: (s: StartWorld) => Promise<void>): Promise<void> {
  const events: string[] = [];
  const seen = (what: string): void => void events.push(what);
  const bot = fakeBot(p, seen);
  const net = { ...chainNet(p, seen), bot: bot.fetch };
  const runs: Run[] = [];
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((done) => void setImmediate(done));
    }
  };
  const s: StartWorld = {
    ...w,
    p,
    bot,
    events,
    begin: async (o = {}) => {
      const term = terminal(o.answers ?? [], { interactive: o.interactive ?? false, ...(o.onSay === undefined ? {} : { onSay: o.onSay }) });
      const token = o.token === undefined ? BOT_TOKEN : o.token;
      const h = o.host ?? host(token === null ? { FOMO_BOT_TOKEN: undefined } : { FOMO_BOT_TOKEN: token });
      let code: number | null = null;
      let on: Parameters<StartParts['listen']>[0] | null = null;
      const run = o.spy === undefined ? runStart : (await startCopy(o.spy)).runStart;
      const parts: StartParts = {
        term,
        host: h,
        wall: p.net.options.rawWall,
        mono: p.net.options.mono,
        timers: p.data.timers,
        rng: w.rng,
        net,
        listen: (handlers) => {
          assert.equal(on, null, 'one listen a run');
          on = handlers;
        },
      };
      run(parts, o.args ?? w.args).then(
        (c) => {
          code = c;
        },
        (e: unknown) => {
          term.shown.push(`REJECTED ${String(e)}`);
          code = -1;
        },
      );
      const r: Run = {
        term,
        host: h,
        code: () => code,
        signal: () => {
          on?.signal();
        },
        fault: () => {
          on?.fault();
        },
      };
      runs.push(r);
      await flush();
      return r;
    },
    pass: async (ms) => {
      for (let left = ms; left > 0; left -= 250) {
        await p.net.advance(Math.min(left, 250));
        await flush();
      }
    },
    until: async (done, maxMs, what = 'it') => {
      for (let ms = 0; ms <= maxMs; ms += 250) {
        if (done()) {
          return ms;
        }
        await s.pass(250);
      }
      return assert.fail(`${what} did not come in ${String(maxMs)} ms`);
    },
    over: async (r, maxMs = 60_000) => {
      const ms = await s.until(() => r.code() !== null, maxMs, `the end of the run (${r.term.shown.slice(-3).join(' | ')})`);
      return { code: r.code() ?? -1, ms };
    },
  };
  try {
    await fn(s);
  } finally {
    for (const r of runs.filter((x) => x.code() === null)) {
      r.signal();
      r.signal();
      await s.until(() => r.code() !== null, 60_000, 'the end after the test').catch(() => undefined);
    }
  }
  assert.ok(runs.every((r) => r.code() !== null), 'every run ended');
  freed(w);
}
/** What every end leaves: the lock free and the database closed. */
export function freed(w: World): void {
  const lock = takeRunLock(w.run);
  assert.ok(lock !== null, 'the lock is free');
  lock.release();
  assert.equal(existsSync(`${w.file}-wal`), false, 'the database is closed');
}
/** A set-up folder with a paired owner, and a chain that works. */
export const started = (fn: (s: StartWorld) => Promise<void>, prepare: (db: Db) => void = paired): Promise<void> => ready((w) => drive(w, provider({ slotMs: 214 }), fn), prepare);

/** How often the console showed an alert, by the code in its last line. */
export const alerted = (r: Run, code: string): number => r.term.shown.filter((l) => l === `[${code}]` || l.startsWith(`[${code} `)).length;
