// The Telegram transport (ENGINE_DESIGN s.1.2, s.7, s.29; VERIFIED_FACTS s.12), against a real in-process
// HTTP server on 127.0.0.1 (the sandbox cannot reach api.telegram.org, and no test may): the token's form
// checked and the token registered as the bot's own secret before the transport exists; three methods
// only, each with its fixed body, byte cap and timeout; redirects refused; a JSON content type and strict
// UTF-8 on a 200; a body over the cap cancelled mid-stream; error bodies read at most 4 KiB and dropped,
// only a 429's retry_after kept; exactly one getUpdates in flight; and a canary token on every path: no
// outcome and no error ever names it, the URL or the answer's description. The real fetch is used, with
// the URL's origin pointed at the local server, so the path and body are seen as Telegram would see them.
// Written before src/telegram/transport.ts.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { Timers } from '../../../src/core/clock.ts';
import { secretKinds } from '../../../src/core/redact.ts';
import { createConnections } from '../../../src/core/connections.ts';
import {
  ALLOWED_UPDATES,
  BOT_API_BASE,
  botTokenShapeOk,
  BOT_METHODS,
  LONG_POLL_SEC,
  MAX_TEXT_CHARS,
  createBotTransport,
  type BotOutcome,
  type BotTransport,
  type FetchLike,
} from '../../../src/telegram/transport.ts';

// a canary: the shape of a real token (a bot id, a colon, 35 token characters), never a real one
const BOT_ID = '7012345678';
const SECRET = 'AAE-canary_0TOKEN0never0real0x9Zq7w';
const TOKEN = `${BOT_ID}:${SECRET}`;
const NONCE = `cf_${'0123456789abcdef'.repeat(2)}`;

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let handler: Handler = (_req, _body, res) => res.end();
let calls = 0;
let server: Server;
let port = 0;

before(async () => {
  server = createServer((req, res) => {
    calls += 1;
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => handler(req, Buffer.concat(parts).toString('utf8'), res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Timers whose timeout signals fire only when the test says so; each records the ms it was asked for. */
function handTimers(): Timers & { fire(): void; asked: number[] } {
  const controllers: AbortController[] = [];
  const asked: number[] = [];
  return {
    asked,
    timeoutSignal: (ms) => {
      asked.push(ms);
      const c = new AbortController();
      controllers.push(c);
      return c.signal;
    },
    after: () => () => undefined,
    fire: () => controllers.forEach((c) => c.abort()),
  };
}

const connections = createConnections();

/** The real fetch, with Telegram's origin swapped for the local server's (the path is kept as built). */
const local: FetchLike = (url, init) => {
  assert.ok(url.startsWith(`${BOT_API_BASE}/`), 'every URL starts at the one constant base');
  return fetch(`http://127.0.0.1:${port}${url.slice(BOT_API_BASE.length)}`, init);
};

function transport(o: { timers?: Timers; shutdown?: AbortSignal; fetchImpl?: FetchLike; token?: string } = {}): BotTransport {
  return createBotTransport({
    token: o.token ?? TOKEN,
    connections,
    timers: o.timers ?? handTimers(),
    shutdown: o.shutdown ?? new AbortController().signal,
    fetchImpl: o.fetchImpl ?? local,
  });
}

/** An answer with its content-length, as a real server sends one. */
const json = (res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
  res.end(text);
};

/** Nothing that came back names the token, its secret part, the bot id with its colon, the URL or a description. */
function clean(o: unknown, ...also: string[]): void {
  const text = JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  for (const bad of [TOKEN, SECRET, `${BOT_ID}:`, '127.0.0.1', 'api.telegram.org', '/bot', ...also]) {
    assert.ok(!text.includes(bad), `the outcome names ${bad}: ${text.slice(0, 200)}`);
  }
}

const poll = (t: BotTransport, offset: number | null = 7, limit = 20): Promise<BotOutcome> => t.getUpdates({ offset, limit });

describe('the Telegram transport: three methods, each with its fixed form', () => {
  it('getUpdates posts JSON to /bot<token>/getUpdates with the long poll, the limit and allowed_updates on every call', async () => {
    const seen: { url?: string | undefined; method?: string | undefined; type?: string | undefined; accept?: string | undefined; body: unknown }[] = [];
    handler = (req, body, res) => {
      seen.push({ url: req.url, method: req.method, type: req.headers['content-type'], accept: req.headers.accept, body: JSON.parse(body) });
      json(res, 200, '{"ok":true,"result":[]}');
    };
    const timers = handTimers();
    const t = transport({ timers });
    const a = await poll(t, 1_999_999_990, 20);
    const b = await poll(t, null, 1);
    assert.deepEqual(a, { kind: 'ok', method: 'getUpdates', bodyText: '{"ok":true,"result":[]}', bytes: 23 });
    assert.deepEqual(b, a);
    assert.deepEqual(seen, [
      { url: `/bot${TOKEN}/getUpdates`, method: 'POST', type: 'application/json', accept: 'application/json', body: { offset: 1_999_999_990, limit: 20, timeout: 25, allowed_updates: ['message', 'callback_query'] } },
      { url: `/bot${TOKEN}/getUpdates`, method: 'POST', type: 'application/json', accept: 'application/json', body: { limit: 1, timeout: 25, allowed_updates: ['message', 'callback_query'] } },
    ]);
    assert.deepEqual(timers.asked, [35_000, 35_000], "the client's own timeout is 10 s past the long poll");
    assert.equal(LONG_POLL_SEC, 25);
    assert.deepEqual(ALLOWED_UPDATES, ['message', 'callback_query']);
    assert.ok(Object.isFrozen(ALLOWED_UPDATES) && Object.isFrozen(BOT_METHODS) && Object.isFrozen(BOT_METHODS.getUpdates));
    assert.equal(BOT_API_BASE, 'https://api.telegram.org');
    clean([a, b]);
  });

  it('sendMessage sends the chat id as an exact integer, the text with link previews off and no parse_mode, and the buttons as one row', async () => {
    const seen: { url?: string | undefined; body: string }[] = [];
    handler = (req, body, res) => {
      seen.push({ url: req.url, body });
      json(res, 200, '{"ok":true,"result":{"message_id":5}}');
    };
    const timers = handTimers();
    const t = transport({ timers });
    const big = 2n ** 42n - 1n; // the largest id the decoder takes: still an exact JSON integer
    const o = await t.sendMessage({ chatId: big, text: 'Set max_entries to 3?\nTap to confirm.', buttons: [{ label: 'Confirm', data: `c:${NONCE}` }, { label: 'Cancel', data: `x:${NONCE}` }] });
    assert.deepEqual(o, { kind: 'ok', method: 'sendMessage', bodyText: '{"ok":true,"result":{"message_id":5}}', bytes: 37 });
    await t.sendMessage({ chatId: -1_000_000_000_001n, text: 'paper: bought 0.0100 SOL' });
    assert.equal(seen[0]?.url, `/bot${TOKEN}/sendMessage`);
    assert.equal(
      seen[0]?.body,
      `{"chat_id":4398046511103,"text":"Set max_entries to 3?\\nTap to confirm.","link_preview_options":{"is_disabled":true},"reply_markup":{"inline_keyboard":[[{"text":"Confirm","callback_data":"c:${NONCE}"},{"text":"Cancel","callback_data":"x:${NONCE}"}]]}}`,
    );
    assert.equal(seen[1]?.body, '{"chat_id":-1000000000001,"text":"paper: bought 0.0100 SOL","link_preview_options":{"is_disabled":true}}');
    assert.ok(!seen.some((s) => s.body.includes('parse_mode') || s.body.includes('disable_web_page_preview')));
    assert.deepEqual(timers.asked, [10_000, 10_000]);
  });

  it('answerCallbackQuery sends only the query id', async () => {
    let seen: { url?: string | undefined; body: string } = { body: '' };
    handler = (req, body, res) => {
      seen = { url: req.url, body };
      json(res, 200, '{"ok":true,"result":true}');
    };
    const timers = handTimers();
    const o = await transport({ timers }).answerCallbackQuery({ queryId: '4382bfdwdsb323b2d9' });
    assert.deepEqual(o, { kind: 'ok', method: 'answerCallbackQuery', bodyText: '{"ok":true,"result":true}', bytes: 25 });
    assert.deepEqual(seen, { url: `/bot${TOKEN}/answerCallbackQuery`, body: '{"callback_query_id":"4382bfdwdsb323b2d9"}' });
    assert.deepEqual(timers.asked, [10_000]);
  });

  it('the caps: 5 MiB for getUpdates (the server stops near 4 MiB), 1 MiB for the other two; 10 s timeouts', () => {
    assert.deepEqual(BOT_METHODS, {
      getUpdates: { timeoutMs: 35_000, maxBytes: 5 * 1024 * 1024 },
      sendMessage: { timeoutMs: 10_000, maxBytes: 1024 * 1024 },
      answerCallbackQuery: { timeoutMs: 10_000, maxBytes: 1024 * 1024 },
    });
    assert.equal(MAX_TEXT_CHARS, 1_000);
  });

  it('the transport has exactly the three methods, frozen', () => {
    const t = transport();
    assert.deepEqual(Object.keys(t).sort(), ['answerCallbackQuery', 'getUpdates', 'sendMessage']);
    assert.ok(Object.isFrozen(t));
  });
});

describe('the token (s.29 item 8; C21)', () => {
  it('its shape: an id of 1 to 13 digits not starting with 0, a colon, 30 or more of A-Z a-z 0-9 _ -, at most 80 in all', () => {
    for (const ok of [
      TOKEN,
      '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', // the three documented examples (VERIFIED_FACTS s.12)
      '110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
      '4839574812:AAFD39kkdpWt3ywyRZergyOLMaJhac60qc',
      `1:${'c'.repeat(30)}`,
      `1:${'c'.repeat(78)}`, // 80 in all
      `1234567890123:${'b'.repeat(66)}`, // 13 digits, 80 in all
      `9:${'_-'.repeat(15)}`,
    ]) {
      assert.equal(botTokenShapeOk(ok), true, ok);
    }
    for (const bad of [
      '',
      'no-colon-at-all-but-long-enough-0123456789',
      `0123456:${'A'.repeat(35)}`, // an id starting with 0
      `0:${'A'.repeat(35)}`,
      `:${'A'.repeat(35)}`, // no id
      `12345678901234:${'A'.repeat(35)}`, // 14 digits
      `1234567:${'A'.repeat(29)}`, // 29 characters after the colon
      `1:${'c'.repeat(79)}`, // 81 in all: the server refuses over 80
      `1234567:${'A'.repeat(73)}`,
      `1234567:${'A'.repeat(34)}/getMe`, // a slash would change the path
      `1234567:${'A'.repeat(34)}=`, // outside the alphabet
      `1234567:${'A'.repeat(34)}\n`,
      `1234567:${'A'.repeat(34)} `,
      ` 1234567:${'A'.repeat(34)}`,
      `1234567::${'A'.repeat(34)}`,
      `1234567:${'A'.repeat(17)}:${'A'.repeat(17)}`,
      `\uff11234567:${'A'.repeat(34)}`, // a full-width digit
      `1234567:${'A'.repeat(33)}\u00e9`,
      `-1234567:${'A'.repeat(34)}`,
      `1234567:${'A'.repeat(34)}.`,
    ]) {
      assert.equal(botTokenShapeOk(bad), false, JSON.stringify(bad));
    }
    for (const notText of [undefined, null, 7_012_345_678, ['1:' + 'c'.repeat(30)], { toString: () => TOKEN }]) {
      assert.equal(botTokenShapeOk(notText), false);
    }
  });

  it('a token of that shape is registered with its part after the colon as the bot\'s own protected values before the transport exists', () => {
    const part = 'Zz9_-'.repeat(7);
    const fresh = `123456:${part}`;
    assert.equal(secretKinds(`x ${part} y`).includes('own-secret'), false);
    transport({ token: fresh });
    // the part alone, without its id, in any case and in its encodings: refused from now on
    assert.ok(secretKinds(`a ${part} b`).includes('own-secret'));
    assert.ok(secretKinds(part.toUpperCase()).includes('own-secret'));
    assert.ok(secretKinds(Buffer.from(part).toString('base64')).includes('own-secret'));
    assert.ok(secretKinds(Buffer.from(fresh).toString('hex')).includes('own-secret'));
    // the whole token's base64 is not its part's (the part starts at byte 7): only the whole token's registration finds it
    const whole64 = Buffer.from(fresh).toString('base64');
    assert.ok(!whole64.toLowerCase().includes(Buffer.from(part).toString('base64').replace(/=+$/, '').toLowerCase()));
    assert.deepEqual(secretKinds(whole64), ['own-secret']);
  });

  it('any other token is refused with a TypeError that never repeats it, before anything is registered or sent', () => {
    const before = calls;
    for (const token of [`0123456:${'A'.repeat(35)}`, `1234567:${'Q'.repeat(29)}`, `1234567:${'R'.repeat(34)}/getMe`, 'no-colon-at-all-but-long-enough-0123456789']) {
      assert.throws(
        () => transport({ token }),
        (e: unknown) => e instanceof TypeError && !/AAAA|QQQQ|RRRR|1234567|no-colon/.test(e.message),
        JSON.stringify(token),
      );
      assert.deepEqual(secretKinds(`[${token}]`).filter((k) => k === 'own-secret'), [], `nothing of ${JSON.stringify(token)} was registered`);
    }
    for (const notText of [undefined, null, 7_012_345_678, { toString: () => TOKEN }]) {
      assert.throws(() => createBotTransport({ token: notText as unknown as string, connections, timers: handTimers(), shutdown: new AbortController().signal }), TypeError);
    }
    assert.equal(calls, before);
  });
});

describe('what comes back', () => {
  it('a 200 that is not JSON, not UTF-8, or over the cap is refused; the cap counts decoded bytes (a gzip bomb stops)', async () => {
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html>${TOKEN}</html>`);
    };
    assert.deepEqual(await poll(transport()), { kind: 'content-type', method: 'getUpdates', bytes: 0 });
    for (const type of ['application/jsonp', 'application/json-seq', 'application/jsonx; charset=utf-8', 'text/application/json', 'x-application/json', '']) {
      handler = (_req, _body, res) => {
        res.writeHead(200, type === '' ? {} : { 'content-type': type });
        res.end('{"ok":true,"result":[]}');
      };
      assert.deepEqual(await poll(transport()), { kind: 'content-type', method: 'getUpdates', bytes: 0 }, type);
    }
    for (const type of ['application/json; charset=utf-8', 'APPLICATION/JSON', 'application/json ']) {
      handler = (_req, _body, res) => {
        res.writeHead(200, { 'content-type': type });
        res.end('{"ok":true,"result":[]}');
      };
      assert.equal((await poll(transport())).kind, 'ok', type);
    }
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(Buffer.from([0x7b, 0xc3, 0x28, 0x7d]));
    };
    assert.deepEqual(await transport().answerCallbackQuery({ queryId: '1' }), { kind: 'utf8', method: 'answerCallbackQuery', bytes: 4 });
    handler = (_req, _body, res) => json(res, 200, `"${'a'.repeat(1024 * 1024 - 1)}"`);
    assert.deepEqual(await transport().sendMessage({ chatId: 1n, text: 'hi' }), { kind: 'too-large', method: 'sendMessage', bytes: 0 }, 'a content-length over 1 MiB, unread');
    const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20));
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(bomb);
    };
    const o = await poll(transport());
    assert.equal(o.kind, 'too-large');
    assert.ok(o.bytes > 5 * 1024 * 1024 && o.bytes < 6 * 1024 * 1024, `decoded ${o.bytes} bytes before stopping`);
  });

  it('a getUpdates answer of exactly 5 MiB is read; one byte more is too large', async () => {
    const cap = 5 * 1024 * 1024;
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`"${'a'.repeat(cap - 2)}"`);
    };
    const o = await poll(transport());
    assert.equal(o.kind, 'ok');
    assert.equal(o.bytes, cap);
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`"${'a'.repeat(cap - 1)}"`);
    };
    assert.deepEqual(await poll(transport()), { kind: 'too-large', method: 'getUpdates', bytes: cap + 1 });
  });

  it('past the cap the stream is cancelled at once: the socket closes and little more is sent', { timeout: 10_000 }, async () => {
    let sent = 0;
    let onClosed = (): void => undefined;
    const closed = new Promise<void>((r) => {
      onClosed = r;
    });
    handler = (req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const timer = setInterval(() => {
        sent += 65_536;
        res.write('x'.repeat(65_536));
      }, 1);
      req.socket.on('close', () => {
        clearInterval(timer);
        onClosed();
      });
    };
    const o = await transport().answerCallbackQuery({ queryId: '1' });
    const mark = sent;
    assert.equal(o.kind, 'too-large');
    const within = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 1_000);
      void closed.then(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
    assert.ok(within, 'the socket closed once reading stopped');
    assert.ok(sent - mark <= 8 * 65_536, `little was sent after the outcome (${sent - mark} bytes)`);
  });

  it('an error status comes back with the method and status only; its body (a description) is read at most 4 KiB and dropped', async () => {
    for (const [status, description] of [
      [400, 'Bad Request: chat not found'],
      [401, 'Unauthorized'],
      [403, 'Forbidden: bot was blocked by the user'],
      [404, 'Not Found'],
      [409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running'],
      [500, 'Internal Server Error: restart'],
      [502, 'Bad Gateway'],
      [504, 'Gateway Timeout'],
    ] as const) {
      handler = (_req, _body, res) => json(res, status, JSON.stringify({ ok: false, error_code: status, description: `${description} ${TOKEN}` }));
      const o = await poll(transport());
      assert.deepEqual(o, { kind: 'status', method: 'getUpdates', status, retryAfterSec: null, bytes: o.bytes }, String(status));
      clean(o, description);
    }
    // a 421: Node 26.13.0's fetch (undici) answers it by sending the request again on a new connection (the Fetch
    // standard; a 421 means the server did not process it), at most once, and then fails with a TypeError: the
    // transport reports a transport failure. The loop backs off, and the 30-minute rule opens TELEGRAM_DOWN
    // (ENGINE_DESIGN s.30, difference 3)
    for (const send of [(t: BotTransport) => poll(t), (t: BotTransport) => t.sendMessage({ chatId: 1n, text: 'hi' })]) {
      const before = calls;
      handler = (_req, _body, res) => json(res, 421, JSON.stringify({ ok: false, error_code: 421, description: `Misdirected Request: forbidden token specified ${TOKEN}` }));
      const o = await send(transport());
      assert.equal(o.kind, 'transport');
      assert.ok(calls - before >= 1 && calls - before <= 2, `the server saw it ${calls - before} times`);
      clean(o);
    }
    // a body without a content-length stops at the first chunk past 4 KiB
    handler = (_req, _body, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.write('x'.repeat(3_000));
      setTimeout(() => res.end('y'.repeat(3_000)), 20);
    };
    const chunked = await transport().sendMessage({ chatId: 1n, text: 'hi' });
    assert.ok(chunked.kind === 'status' && chunked.status === 500 && chunked.bytes > 4_096 && chunked.bytes <= 6_000, JSON.stringify(chunked));
    // over 4 KiB declared: not read at all
    handler = (_req, _body, res) => json(res, 400, JSON.stringify({ ok: false, error_code: 400, description: 'x'.repeat(5_000) }));
    assert.deepEqual(await transport().sendMessage({ chatId: 1n, text: 'hi' }), { kind: 'status', method: 'sendMessage', status: 400, retryAfterSec: null, bytes: 0 });
  });

  it('a 429 reports retry_after from the body, else from the Retry-After header, else nothing; whole seconds only', async () => {
    const cases: [string, Record<string, string>, number | null][] = [
      ['{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 35","parameters":{"retry_after":35}}', { 'retry-after': '35' }, 35],
      ['{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 7","parameters":{"retry_after":7}}', {}, 7],
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":7}}', { 'retry-after': '99' }, 7], // the body wins
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":3600}}', {}, 3600], // no cap here: the loop decides (s.29 item 6)
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":0}}', {}, 0],
      ['{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 12"}', { 'retry-after': '12' }, 12],
      ['{"ok":false,"error_code":429}', {}, null],
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":7.5}}', { 'retry-after': '8' }, 8], // a float is not whole seconds
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":"7"}}', {}, null],
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":-1}}', {}, null],
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":1e3}}', {}, null],
      ['{"ok":false,"error_code":429,"parameters":{"retry_after":99999999999}}', {}, null], // past any sane wait: unreadable
      ['{"ok":false,"error_code":429,"parameters":7}', {}, null],
      ['not json at all', { 'retry-after': '5' }, 5],
      ['{"ok":false', { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }, null], // a date is not delta-seconds
      ['', { 'retry-after': '1.5' }, null],
      ['', { 'retry-after': '-3' }, null],
    ];
    for (const [body, headers, want] of cases) {
      handler = (_req, _b, res) => json(res, 429, body, headers);
      const o = await poll(transport());
      assert.equal(o.kind === 'status' ? o.retryAfterSec : 'no status', want, `${body} ${JSON.stringify(headers)}`);
      clean(o);
    }
    // the body is read only as JSON: another content type falls back to the header
    handler = (_req, _b, res) => {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '4' });
      res.end('{"parameters":{"retry_after":9}}');
    };
    const o = await poll(transport());
    assert.equal(o.kind === 'status' ? o.retryAfterSec : 'no status', 4);
    // another status never reports a wait, whatever it carries
    handler = (_req, _b, res) => json(res, 500, '{"ok":false,"error_code":500,"parameters":{"retry_after":5}}', { 'retry-after': '5' });
    const other = await poll(transport());
    assert.equal(other.kind === 'status' ? other.retryAfterSec : 'no status', null);
  });

  it('a redirect is refused and its target never reached; the error (which names the URL and the token) is dropped', async () => {
    let reached = false;
    handler = (req, _body, res) => {
      if (req.url === '/elsewhere') {
        reached = true;
        json(res, 200, '{"ok":true,"result":[]}');
        return;
      }
      res.writeHead(307, { location: `http://127.0.0.1:${port}/elsewhere` });
      res.end();
    };
    const o = await poll(transport());
    assert.deepEqual(o, { kind: 'transport', method: 'getUpdates', bytes: 0 });
    assert.equal(reached, false);
  });

  it('an answer with no body is a status with nothing read', async () => {
    handler = (_req, _body, res) => {
      res.writeHead(204);
      res.end();
    };
    assert.deepEqual(await poll(transport()), { kind: 'status', method: 'getUpdates', status: 204, retryAfterSec: null, bytes: 0 });
  });
});

describe('what hangs, what fails, and what is never sent', () => {
  it('a stalled answer ends as a timeout when the timeout fires, or as shutdown when the bot stops', { timeout: 10_000 }, async () => {
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"ok":true,');
    };
    const timers = handTimers();
    const pending = poll(transport({ timers }));
    await new Promise((r) => setTimeout(r, 50));
    timers.fire();
    assert.deepEqual(await pending, { kind: 'timeout', method: 'getUpdates', bytes: 11 });
    const stop = new AbortController();
    const pending2 = transport({ shutdown: stop.signal }).sendMessage({ chatId: 1n, text: 'hi' });
    await new Promise((r) => setTimeout(r, 50));
    stop.abort();
    assert.deepEqual(await pending2, { kind: 'shutdown', method: 'sendMessage', bytes: 11 });
    handler = () => undefined; // never answers
    const timers3 = handTimers();
    const pending3 = poll(transport({ timers: timers3 }));
    await new Promise((r) => setTimeout(r, 50));
    timers3.fire();
    assert.deepEqual(await pending3, { kind: 'timeout', method: 'getUpdates', bytes: 0 });
  });

  it('a stopped bot sends nothing', async () => {
    const before = calls;
    const stop = new AbortController();
    stop.abort();
    const t = transport({ shutdown: stop.signal });
    assert.deepEqual(await poll(t), { kind: 'shutdown', method: 'getUpdates', bytes: 0 });
    assert.deepEqual(await t.answerCallbackQuery({ queryId: '1' }), { kind: 'shutdown', method: 'answerCallbackQuery', bytes: 0 });
    assert.equal(calls, before);
  });

  it('a refused connection, a fetch that throws (its message naming the token), and the real fetch at a closed port are transport failures', async () => {
    const closed = transport({ fetchImpl: (url, init) => fetch(`http://127.0.0.1:1${url.slice(BOT_API_BASE.length)}`, init) });
    assert.deepEqual(await poll(closed), { kind: 'transport', method: 'getUpdates', bytes: 0 });
    const throwing = transport({
      fetchImpl: (url) => {
        throw new TypeError(`fetch failed: ${url}`);
      },
    });
    const o = await throwing.sendMessage({ chatId: 1n, text: 'hi' });
    assert.deepEqual(o, { kind: 'transport', method: 'sendMessage', bytes: 0 });
    const rejecting = transport({ fetchImpl: (url) => Promise.reject(new Error(`ECONNRESET ${url}`)) });
    assert.deepEqual(await rejecting.answerCallbackQuery({ queryId: '1' }), { kind: 'transport', method: 'answerCallbackQuery', bytes: 0 });
    // without a fetchImpl the real fetch goes to api.telegram.org: here it cannot (no network to that host in
    // tests), so this only checks the default is wired and fails as a transport failure, not a throw
    const real = createBotTransport({ token: TOKEN, connections, timers: { timeoutSignal: () => AbortSignal.abort(), after: () => () => undefined }, shutdown: new AbortController().signal });
    assert.deepEqual(await poll(real), { kind: 'timeout', method: 'getUpdates', bytes: 0 }, 'the timeout signal was already aborted');
  });

  it("every call goes over the bot's own connections (PHASE3_DESIGN P302)", async () => {
    const asked: unknown[] = [];
    const over = transport({
      fetchImpl: (_url, init) => {
        asked.push(init.dispatcher);
        return Promise.reject(new Error('not sent'));
      },
    });
    await over.sendMessage({ chatId: 1n, text: 'hi' });
    await over.answerCallbackQuery({ queryId: '1' });
    await poll(over);
    assert.equal(asked.length, 3);
    assert.ok(asked.every((d) => d === connections.requests));
  });

  it('a body whose release fails is still let go, with no throw', async () => {
    const broken = (type: string, status: number): FetchLike => async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (c) => c.enqueue(new Uint8Array(2_048).fill(0x20)),
          cancel: () => {
            throw new Error(`the socket is gone ${TOKEN}`);
          },
        }),
        { status, headers: { 'content-type': type } },
      );
    assert.deepEqual(await poll(transport({ fetchImpl: broken('text/html', 200) })), { kind: 'content-type', method: 'getUpdates', bytes: 0 });
    const big = await transport({ fetchImpl: broken('application/json', 200) }).answerCallbackQuery({ queryId: '1' });
    assert.equal(big.kind, 'too-large');
    const err = await transport({ fetchImpl: broken('application/json', 500) }).answerCallbackQuery({ queryId: '1' });
    assert.ok(err.kind === 'status' && err.status === 500, JSON.stringify(err));
    // a body that fails while being read
    const failing: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => c.error(new Error(`reset ${TOKEN}`)),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const o = await poll(transport({ fetchImpl: failing }));
    assert.deepEqual(o, { kind: 'transport', method: 'getUpdates', bytes: 0 });
  });

  it('exactly one getUpdates in flight: a second one is busy and sends nothing; the slot frees on every ending', { timeout: 10_000 }, async () => {
    const answers: ServerResponse[] = [];
    handler = (_req, _body, res) => {
      answers.push(res);
    };
    const before = calls;
    const t = transport();
    const first = poll(t);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await poll(t), { kind: 'busy', method: 'getUpdates', bytes: 0 });
    assert.equal(calls, before + 1, 'the second poll never reached the server');
    // the other methods are not held back by a waiting poll
    const sending = t.answerCallbackQuery({ queryId: '1' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(answers.length, 2);
    answers[1]?.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true,"result":true}');
    assert.equal((await sending).kind, 'ok');
    answers[0]?.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true,"result":[]}');
    assert.equal((await first).kind, 'ok');
    // free again after an ok, after a failure and after a TypeError
    handler = (_req, _body, res) => json(res, 502, '{}');
    assert.equal((await poll(t)).kind, 'status');
    assert.throws(() => t.getUpdates({ offset: -1, limit: 20 }), TypeError);
    handler = (_req, _body, res) => json(res, 200, '{"ok":true,"result":[]}');
    assert.equal((await poll(t)).kind, 'ok');
    const stop = new AbortController();
    const s = transport({ shutdown: stop.signal, fetchImpl: () => Promise.reject(new Error('x')) });
    assert.equal((await poll(s)).kind, 'transport');
    assert.equal((await poll(s)).kind, 'transport', 'free after a transport failure');
  });

  it('a call that cannot be right is a TypeError at once, never a rejection, and nothing is sent', async () => {
    const before = calls;
    const t = transport();
    const badPolls: unknown[] = [
      { offset: -1, limit: 20 },
      { offset: 1.5, limit: 20 },
      { offset: 2_147_483_648, limit: 20 },
      { offset: '7', limit: 20 },
      { offset: 7, limit: 0 },
      { offset: 7, limit: 101 },
      { offset: 7, limit: 2.5 },
      { offset: 7 },
      null,
    ];
    for (const bad of badPolls) {
      assert.throws(() => t.getUpdates(bad as Parameters<BotTransport['getUpdates']>[0]), TypeError, JSON.stringify(bad));
    }
    handler = (_req, _body, res) => json(res, 200, '{"ok":true,"result":[]}');
    const edge = t.getUpdates({ offset: 2_147_483_647, limit: 100 }); // the edges pass
    const okButtons = [{ label: 'Confirm', data: `c:${NONCE}` }];
    const badSends: unknown[] = [
      { chatId: 1, text: 'hi' }, // a number, not a bigint
      { chatId: 0n, text: 'hi' },
      { chatId: 2n ** 42n, text: 'hi' },
      { chatId: -(2n ** 42n), text: 'hi' },
      { chatId: 1n, text: '' },
      { chatId: 1n, text: 'x'.repeat(1_001) },
      { chatId: 1n, text: 'café' }, // ASCII only
      { chatId: 1n, text: 'a\tb' },
      { chatId: 1n, text: 'a\rb' },
      { chatId: 1n, text: 'a\u0000b' },
      { chatId: 1n, text: 'a\u007fb' },
      { chatId: 1n, text: 7 },
      { chatId: 1n, text: 'hi', buttons: [] },
      { chatId: 1n, text: 'hi', buttons: [...okButtons, ...okButtons, ...okButtons, ...okButtons] },
      { chatId: 1n, text: 'hi', buttons: [{ label: '', data: `c:${NONCE}` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'x'.repeat(33), data: `c:${NONCE}` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok\n', data: `c:${NONCE}` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok', data: `y:${NONCE}` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok', data: `c:${NONCE}0` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok', data: `c:${NONCE.toUpperCase()}` }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok', data: 'c:sd_0123456789abcdef0123456789abcdef' }] },
      { chatId: 1n, text: 'hi', buttons: [{ label: 'Ok', data: `c:${NONCE}`, url: 'https://example.com' }] },
      { chatId: 1n, text: 'hi', buttons: 'yes' },
      null,
    ];
    for (const bad of badSends) {
      assert.throws(() => t.sendMessage(bad as Parameters<BotTransport['sendMessage']>[0]), TypeError, JSON.stringify(bad, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)));
    }
    for (const queryId of ['', 'a b', 'x'.repeat(65), 'a/b', 'a"b', 7, null]) {
      assert.throws(() => t.answerCallbackQuery({ queryId } as unknown as Parameters<BotTransport['answerCallbackQuery']>[0]), TypeError, String(queryId));
    }
    assert.equal((await edge).kind, 'ok');
    assert.equal((await t.getUpdates({ offset: 0, limit: 1 })).kind, 'ok');
    assert.equal(calls, before + 2, 'only the two valid edge polls were sent');
  });

  it('no valid request reaches 8 KiB (each part is checked, so the transport has no size guard of its own)', async () => {
    // the largest valid message: 1,000 characters that JSON escapes to two each, and three buttons
    let size = 0;
    handler = (_req, body, res) => {
      size = Buffer.byteLength(body);
      json(res, 200, '{"ok":true,"result":{}}');
    };
    const buttons = [1, 2, 3].map(() => ({ label: 'x'.repeat(32), data: `c:${NONCE}` }));
    const o = await transport().sendMessage({ chatId: -(2n ** 42n - 1n), text: '"'.repeat(1_000), buttons });
    assert.equal(o.kind, 'ok');
    assert.ok(size > 2_000 && size < 8_192, `the largest valid request is ${size} bytes`);
  });
});

describe('the canary: no path names the token', () => {
  it('every outcome of every path, and every TypeError, is free of the token, its parts and the URL', async () => {
    const outcomes: unknown[] = [];
    const statuses = [200, 301, 400, 401, 403, 404, 409, 421, 429, 500, 502, 504];
    for (const status of statuses) {
      handler = (_req, _body, res) => {
        if (status === 301) {
          res.writeHead(301, { location: `http://127.0.0.1:${port}/bot${TOKEN}/getMe` });
          res.end();
          return;
        }
        json(res, status, JSON.stringify({ ok: status === 200, description: `echo ${TOKEN}`, result: [] }), { 'x-token': SECRET });
      };
      const t = transport();
      outcomes.push(await poll(t), await t.sendMessage({ chatId: 5n, text: 'hi' }), await t.answerCallbackQuery({ queryId: '9' }));
    }
    for (const o of outcomes) {
      if ((o as BotOutcome).kind !== 'ok') {
        clean(o);
      }
    }
    // a 200's text is the answer itself, handed only to the decoder: it may carry what Telegram sent
    for (const bad of [{ offset: -5, limit: 1 }, { offset: 1, limit: 1000 }]) {
      try {
        transport().getUpdates(bad);
        assert.fail('refused');
      } catch (e) {
        assert.ok(e instanceof TypeError);
        clean({ message: e.message, stack: e.stack });
      }
    }
  });
});
