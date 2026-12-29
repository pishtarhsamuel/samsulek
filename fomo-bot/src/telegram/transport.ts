// The Telegram transport (ENGINE_DESIGN s.1.2, s.7, s.29; VERIFIED_FACTS s.12, Bot API 10.5): the Bot API's one
// door, and with chain/http.ts and chain/ws-socket.ts the only files that name a network global (the
// architecture test). Only the process entry (cli/) may import it at runtime: it gets the bot token.
// - The token's shape is checked before anything else (s.29 item 8), then the token and its part after the colon
//   are registered as the bot's own protected values (C21), so the secret filter refuses either in any text,
//   in any encoding, before this transport exists. A refusal never repeats the token.
// - One constant base URL; the token joins the path only when a call is made (`/bot<token>/<method>`); three
//   methods, each with a fixed JSON body built here: getUpdates (long poll 25 s, allowed_updates on every call,
//   because the setting persists at the server), sendMessage (printable ASCII of at most 1,000 characters,
//   link previews off, no parse_mode, buttons `c:` or `x:` and an own nonce), answerCallbackQuery (the id only).
// - One POST (the largest valid one is about 2.3 KiB: every part is checked, so no size guard repeats them),
//   `redirect: 'error'`, no credentials, a timeout from the injected timers (35 s for the long poll,
//   10 s for the others) joined with the shutdown signal; nothing is sent once the bot is stopping; exactly one
//   getUpdates in flight (a second one would end the first with 409 at the server: here it is 'busy', unsent).
// - A 200 must say application/json; its decoded bytes are counted as they arrive and reading stops past the
//   method's cap (5 MiB for getUpdates, s.29 item 2; 1 MiB for the others), the stream cancelled at once; a
//   content-length over the cap is refused unread; the text must be valid UTF-8.
// - Any other status comes back as its method and number only. Its body is read at most 4 KiB and dropped; from
//   a 429 only `parameters.retry_after` is kept (whole seconds; else the Retry-After header; else null). The
//   description is never kept.
// - An abort is `shutdown` when the bot stopped, else `timeout`; any other failure is `transport`. The error
//   object is dropped unread: fetch's messages can name the URL, and with it the token.
// It never rejects for what the network does; a call that cannot be right is a TypeError at once.
// Every call goes over the bot's own connections (core/connections.ts, PHASE3_DESIGN P302): a silent one never makes the bot
// deaf to /panic. Production passes no fetchImpl (the global fetch); the tests point it at a local server.
import type { Timers } from '../core/clock.ts';
import type { Connections } from '../core/connections.ts';
import { isOwnId } from '../core/ids.ts';
import { parseLossless, type Json } from '../core/json.ts';
import { registerOwnSecret } from '../core/redact.ts';

export const BOT_API_BASE = 'https://api.telegram.org';

export type BotMethod = 'getUpdates' | 'sendMessage' | 'answerCallbackQuery';

/** Per method: the client's own timeout and the most decoded bytes its 200 may have. */
export const BOT_METHODS: Readonly<Record<BotMethod, { readonly timeoutMs: number; readonly maxBytes: number }>> = Object.freeze({
  getUpdates: Object.freeze({ timeoutMs: 35_000, maxBytes: 5 * 1024 * 1024 }),
  sendMessage: Object.freeze({ timeoutMs: 10_000, maxBytes: 1024 * 1024 }),
  answerCallbackQuery: Object.freeze({ timeoutMs: 10_000, maxBytes: 1024 * 1024 }),
});

/** The long poll's timeout in seconds (s.29 item 4; the server takes up to 50). */
export const LONG_POLL_SEC = 25;
export const ALLOWED_UPDATES: readonly string[] = Object.freeze(['message', 'callback_query']);
/** The longest text sent (s.7). */
export const MAX_TEXT_CHARS = 1_000;

/** The most of an error body ever read (it is dropped). */
const ERROR_BODY_MAX_BYTES = 4_096;
/** A wait longer than this (in seconds) cannot be a timer: unreadable. */
const MAX_RETRY_AFTER_SEC = 2_147_483;
const MAX_OFFSET = 2_147_483_647;
const MAX_LIMIT = 100;
const MAX_BUTTONS = 3;
const MAX_LABEL_CHARS = 32;
/** A person's or a chat's id, as sendMessage takes it (VERIFIED_FACTS s.12: below 2^42 in size). */
const ID_BOUND = 2n ** 42n;

const TOKEN_SHAPE = /^[1-9][0-9]{0,12}:[A-Za-z0-9_-]{30,}$/;
const MAX_TOKEN_CHARS = 80;
const TEXT = /^[\x20-\x7e\n]+$/;
const LABEL = /^[\x20-\x7e]+$/;
const BUTTON_DATA = /^[cx]:(.*)$/s;
const QUERY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JSON_TYPE = /^application\/json\s*(?:;.*)?$/i;
const LENGTH = /^[0-9]{1,15}$/;
const DIGITS = /^[0-9]{1,9}$/;

export type BotOutcome =
  /** bodyText: the text of a 200 with a JSON type, for the decoder only (it can hold anything Telegram sent). */
  | { readonly kind: 'ok'; readonly method: BotMethod; readonly bodyText: string; readonly bytes: number }
  /** Any other status: its number, and for a 429 the wait it asked for in whole seconds (null when unreadable). */
  | { readonly kind: 'status'; readonly method: BotMethod; readonly status: number; readonly retryAfterSec: number | null; readonly bytes: number }
  | { readonly kind: 'too-large' | 'timeout' | 'shutdown' | 'transport' | 'content-type' | 'utf8' | 'busy'; readonly method: BotMethod; readonly bytes: number };

export interface Button {
  /** Printable ASCII, 1 to 32 characters. */
  readonly label: string;
  /** `c:` or `x:` and an own nonce (isOwnId('nonce')). */
  readonly data: string;
}

export interface SendRequest {
  readonly chatId: bigint;
  /** Printable ASCII and newlines, 1 to 1,000 characters. */
  readonly text: string;
  /** One row of 1 to 3 buttons. */
  readonly buttons?: readonly Button[];
}

export interface BotTransport {
  /** offset: null for none, else 0 to 2^31 - 1; limit 1 to 100. */
  getUpdates(r: { readonly offset: number | null; readonly limit: number }): Promise<BotOutcome>;
  sendMessage(r: SendRequest): Promise<BotOutcome>;
  answerCallbackQuery(r: { readonly queryId: string }): Promise<BotOutcome>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The token's shape (s.29 item 8): an id of 1 to 13 digits not starting with 0, a colon, 30 or more of A-Z a-z 0-9 _ -, 80 at most in all. */
export function botTokenShapeOk(token: unknown): token is string {
  return typeof token === 'string' && token.length <= MAX_TOKEN_CHARS && TOKEN_SHAPE.test(token);
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // the body is already gone: nothing left to release
  }
}

/** retry_after of a 429's JSON body: whole seconds, within a timer's range; else null. */
function retryAfterOf(text: string): number | null {
  let v: Json;
  try {
    v = parseLossless(text);
  } catch {
    return null;
  }
  const isObject = (x: Json | undefined): x is { readonly [key: string]: Json } => x !== null && x !== undefined && typeof x === 'object' && !Array.isArray(x);
  const parameters = isObject(v) && Object.hasOwn(v, 'parameters') ? v['parameters'] : undefined;
  const wait = isObject(parameters) && Object.hasOwn(parameters, 'retry_after') ? parameters['retry_after'] : undefined;
  return typeof wait === 'bigint' && wait >= 0n && wait <= BigInt(MAX_RETRY_AFTER_SEC) ? Number(wait) : null;
}

function headerRetryAfter(h: Headers): number | null {
  const v = h.get('retry-after');
  return v !== null && DIGITS.test(v) && Number(v) <= MAX_RETRY_AFTER_SEC ? Number(v) : null;
}

function checkedSend(r: SendRequest): string {
  if (r === null || typeof r !== 'object') {
    throw new TypeError('a message is an object');
  }
  if (typeof r.chatId !== 'bigint' || r.chatId === 0n || r.chatId >= ID_BOUND || r.chatId <= -ID_BOUND) {
    throw new TypeError('a chat id is a bigint within +-(2^42 - 1), not 0');
  }
  if (typeof r.text !== 'string' || r.text.length > MAX_TEXT_CHARS || !TEXT.test(r.text)) {
    throw new TypeError(`a text is 1 to ${MAX_TEXT_CHARS} characters of printable ASCII and newlines`);
  }
  const body: Record<string, unknown> = { chat_id: Number(r.chatId), text: r.text, link_preview_options: { is_disabled: true } };
  if (r.buttons !== undefined) {
    if (!Array.isArray(r.buttons) || r.buttons.length < 1 || r.buttons.length > MAX_BUTTONS) {
      throw new TypeError(`buttons are one row of 1 to ${MAX_BUTTONS}`);
    }
    const row = r.buttons.map((b: Button) => {
      const keys = b !== null && typeof b === 'object' ? Object.keys(b).sort().join(',') : '';
      if (keys !== 'data,label' || typeof b.label !== 'string' || b.label.length > MAX_LABEL_CHARS || !LABEL.test(b.label)) {
        throw new TypeError(`a button is a label of 1 to ${MAX_LABEL_CHARS} printable ASCII characters and its data`);
      }
      if (typeof b.data !== 'string' || !isOwnId('nonce', BUTTON_DATA.exec(b.data)?.[1])) {
        throw new TypeError("a button's data is c: or x: and a confirmation nonce");
      }
      return { text: b.label, callback_data: b.data };
    });
    body['reply_markup'] = { inline_keyboard: [row] };
  }
  return JSON.stringify(body);
}

export function createBotTransport(o: { readonly token: string; readonly connections: Connections; readonly timers: Timers; readonly shutdown: AbortSignal; readonly fetchImpl?: FetchLike }): BotTransport {
  const token = o.token;
  if (!botTokenShapeOk(token)) {
    throw new TypeError('the bot token is not of the shape BotFather gives (an id, a colon, 30 to 80 token characters)');
  }
  registerOwnSecret(token);
  registerOwnSecret(token.slice(token.indexOf(':') + 1));
  const send: FetchLike = o.fetchImpl ?? ((u, init) => fetch(u, init));
  let polling = false;

  const run = async (method: BotMethod, bodyText: string): Promise<BotOutcome> => {
    const rule = BOT_METHODS[method];
    // no check of the shutdown signal here: fetch refuses an aborted signal before sending anything (D14: a repeat)
    const timeout = o.timers.timeoutSignal(rule.timeoutMs);
    let bytes = 0;
    const failed = (): BotOutcome => Object.freeze({ kind: o.shutdown.aborted ? 'shutdown' : timeout.aborted ? 'timeout' : 'transport', method, bytes });
    let res: Response;
    try {
      res = await send(`${BOT_API_BASE}/bot${token}/${method}`, {
        method: 'POST',
        body: bodyText,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.any([timeout, o.shutdown]),
        dispatcher: o.connections.requests,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      });
    } catch {
      return failed(); // dropped unread: the message can name the URL
    }
    const status = res.status;
    const ok = status === 200;
    const json = JSON_TYPE.test(res.headers.get('content-type') ?? '');
    if (ok && !json) {
      await discard(res);
      return Object.freeze({ kind: 'content-type', method, bytes: 0 });
    }
    const headerWait = status === 429 ? headerRetryAfter(res.headers) : null;
    const limit = ok ? rule.maxBytes : ERROR_BODY_MAX_BYTES;
    const statusOf = (retryAfterSec: number | null): BotOutcome => Object.freeze({ kind: 'status', method, status, retryAfterSec, bytes });
    const declared = res.headers.get('content-length');
    if (declared !== null && LENGTH.test(declared) && Number(declared) > limit) {
      await discard(res);
      return ok ? Object.freeze({ kind: 'too-large', method, bytes: 0 }) : statusOf(headerWait);
    }
    const chunks: Uint8Array[] = [];
    if (res.body !== null) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          bytes += value.byteLength;
          if (bytes > limit) {
            // only the reader can cancel the locked stream; that closes the socket at once (review Y, security 1)
            await reader.cancel().catch(() => undefined);
            return ok ? Object.freeze({ kind: 'too-large', method, bytes }) : statusOf(headerWait);
          }
          chunks.push(value);
        }
      } catch {
        return ok ? failed() : statusOf(headerWait);
      }
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    try {
      for (const c of chunks) {
        text += decoder.decode(c, { stream: true });
      }
      text += decoder.decode();
    } catch {
      return ok ? Object.freeze({ kind: 'utf8', method, bytes }) : statusOf(headerWait);
    }
    if (!ok) {
      // only a 429's wait is read from the body (JSON only); the body itself, its description included, is dropped
      return statusOf(status === 429 && json ? (retryAfterOf(text) ?? headerWait) : headerWait);
    }
    return Object.freeze({ kind: 'ok', method, bodyText: text, bytes });
  };

  const getUpdates = (r: { readonly offset: number | null; readonly limit: number }): Promise<BotOutcome> => {
    if (r === null || typeof r !== 'object') {
      throw new TypeError('a poll is an object');
    }
    if (r.offset !== null && (!Number.isInteger(r.offset) || r.offset < 0 || r.offset > MAX_OFFSET)) {
      throw new TypeError(`an offset is null or a whole number from 0 to ${MAX_OFFSET}`);
    }
    if (!Number.isInteger(r.limit) || r.limit < 1 || r.limit > MAX_LIMIT) {
      throw new TypeError(`a limit is a whole number from 1 to ${MAX_LIMIT}`);
    }
    if (polling) {
      return Promise.resolve(Object.freeze({ kind: 'busy', method: 'getUpdates', bytes: 0 }));
    }
    const body = JSON.stringify({ ...(r.offset === null ? {} : { offset: r.offset }), limit: r.limit, timeout: LONG_POLL_SEC, allowed_updates: ALLOWED_UPDATES });
    polling = true;
    return run('getUpdates', body).finally(() => {
      polling = false;
    });
  };

  const sendMessage = (r: SendRequest): Promise<BotOutcome> => run('sendMessage', checkedSend(r));

  const answerCallbackQuery = (r: { readonly queryId: string }): Promise<BotOutcome> => {
    if (r === null || typeof r !== 'object' || typeof r.queryId !== 'string' || !QUERY_ID.test(r.queryId)) {
      throw new TypeError('a callback query id is 1 to 64 of A-Z a-z 0-9 _ -');
    }
    return run('answerCallbackQuery', JSON.stringify({ callback_query_id: r.queryId }));
  };

  return Object.freeze({ getUpdates, sendMessage, answerCallbackQuery });
}
