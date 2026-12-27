// The logs subscriptions on the live block feed (docs/CHAIN_DESIGN.md s.30.5 and the 7h-4 row of s.30.6; review
// AA risks 4 and 5): after slotSubscribe's ack, one logsSubscribe per address (at most 2), acks mapped per
// generation; a refused one, or one whose request would be 4,000 bytes or more, turns only that one off and the
// slot stream stays live; notifications read exactly, queued up to 5,000 (and 64 MiB of message text), never
// feeding the watchdog or the slot feed; over the stream's share every logs subscription is unsubscribed until 5
// minutes under it, late notifications of those ids dropped silently; a new generation subscribes again. Log
// lines are untrusted text. A fake socket factory and hand timers drive it; synthetic addresses and signatures
// (the fixture scan). Written before the logs code of src/chain/ws.ts.
// Step 3k-10 (PHASE3_DESIGN s.24.32, P293), before its code: `tighten` also takes the queue's two bounds.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { decodeLogsResult, MAX_LOG_LINES, untrustedText, type UntrustedText } from '../../../src/chain/decode.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type LogsNote, type SocketHandle, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { jsonParam } from '../../../src/storage/codec.ts';

const SLOT = 385_000_000n;
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n & 255;
  return address(base58Of(b));
};
const A = key(1);
const B = key(2);
/** A synthetic signature (never a real one). */
const sigOf = (n: number): string => base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i * 11 + n) & 255));
const SIG = sigOf(5);

const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const logsSub = (id: number, a: string): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const logsUnsub = (id: number, sub: number): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;
const ack = (sub: bigint | number = 7, id = 1): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const note = (slot: bigint, sub: bigint | number = 7): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":${sub}}}`;
interface LogsArgs {
  readonly slot?: bigint;
  readonly sig?: string;
  readonly err?: string;
  readonly logs?: readonly string[];
}
const logsValue = (o: LogsArgs = {}): string =>
  `{"context":{"slot":${o.slot ?? SLOT}},"value":{"signature":"${o.sig ?? SIG}","err":${o.err ?? 'null'},"logs":${JSON.stringify(o.logs ?? ['Program log: one', 'Program log: two'])}}}`;
const logsNote = (sub: number, o: LogsArgs = {}): string =>
  `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":${logsValue(o)},"subscription":${sub}}}`;

interface FakeSocket {
  readonly h: SocketHandlers;
  readonly sent: string[];
  terminated: boolean;
  sendResult: boolean;
}

interface World {
  client: StreamClient;
  sockets: FakeSocket[];
  events: ChainEvent[];
  reports: [string, unknown][];
  charged: number[];
  now: number;
  jitter: number;
  overShare: boolean;
  /** Timer cancels called. */
  cancelled: number;
  advance(ms: number): void;
  last(): FakeSocket;
  codes(): string[];
}

interface WorldOpts {
  readonly logs?: unknown;
  readonly tighten?: { readonly maxClientMessageBytes?: number; readonly logsQueueMax?: number; readonly logsQueueMaxBytes?: number };
}

function world(o: WorldOpts = { logs: [A, B] }): World {
  const w = { sockets: [], events: [], reports: [], charged: [], now: 1_000_000, jitter: 0, overShare: false, cancelled: 0 } as unknown as World;
  let timers: { at: number; fn: () => void; live: boolean }[] = [];
  const t: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      if (!Number.isInteger(ms) || ms < 0) {
        throw new TypeError(`a timer of ${ms} ms`);
      }
      const entry = { at: w.now + ms, fn, live: true };
      timers.push(entry);
      return () => {
        w.cancelled += 1;
        entry.live = false;
      };
    },
  };
  w.advance = (ms) => {
    const end = w.now + ms;
    for (;;) {
      const due = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      w.now = due.at;
      due.live = false;
      due.fn();
    }
    w.now = end;
    timers = timers.filter((x) => x.live);
  };
  w.client = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url: string, h: SocketHandlers): SocketHandle => {
      const s: FakeSocket = { h, sent: [], terminated: false, sendResult: true };
      w.sockets.push(s);
      return {
        send: (text) => {
          s.sent.push(text);
          return s.sendResult;
        },
        terminate: () => {
          s.terminated = true;
        },
      };
    },
    timers: t,
    mono: { nowMs: () => w.now },
    jitter: () => w.jitter,
    slots: { report: (channel, slot) => w.reports.push([channel, slot]) },
    budget: {
      chargeStream: (bytes) => {
        w.charged.push(bytes);
        return w.overShare;
      },
    },
    events: { event: (e) => w.events.push(e) },
    ...(o.logs === undefined ? {} : { logs: o.logs as readonly Address[] }),
    ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
  });
  w.last = () => w.sockets[w.sockets.length - 1] as FakeSocket;
  w.codes = () => w.events.map((e) => e.code);
  return w;
}

/** Live on the slot subscription (id 7), the logs requests sent and not yet answered. */
function slotLive(o?: WorldOpts): World {
  const w = world(o);
  w.client.start();
  w.last().h.open();
  w.last().h.message(ack(7));
  assert.equal(w.client.state(), 'live');
  return w;
}

/** Live, with A's logs subscription mapped as 70 and B's as 71. */
function logsLive(tighten?: WorldOpts['tighten']): World {
  const w = slotLive(tighten === undefined ? undefined : { logs: [A, B], tighten });
  w.last().h.message(ack(70, 2));
  w.last().h.message(ack(71, 3));
  assert.equal(w.client.stats().logs.live, 2);
  return w;
}

/** n seconds, a slotNotification at the end of each (the watchdog stays fed). */
function seconds(w: World, n: number): void {
  for (let i = 0; i < n; i += 1) {
    w.advance(1_000);
    w.last().h.message(note(SLOT + BigInt(i)));
  }
}

const count = (w: World, code: string): number => w.events.filter((e) => e.code === code).length;

describe('logs subscriptions: sent after the slot ack, mapped per generation', () => {
  it('nothing but slotSubscribe before its ack; after it, one logsSubscribe per address, in order, with ids 2 and 3; their acks map them', () => {
    const w = world();
    w.client.start();
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'slotSubscribe first, and alone until its ack');
    w.last().h.message(ack(7));
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.client.stats().logs.live, 0, 'not mapped before their acks');
    w.last().h.message(ack(70, 2));
    assert.equal(w.client.stats().logs.live, 1);
    w.last().h.message(ack(71, 3));
    assert.deepEqual(w.client.stats().logs, { live: 2, queued: 0, dropped: 0, refused: 0, shedding: false, rounds: 1, sheds: 0, malformed: 0, late: 0 });
    assert.equal(w.client.state(), 'live');
    assert.equal(w.client.stats().dropped.malformed, 0, 'the logs acks are ours, never malformed');
    assert.deepEqual(w.codes(), ['chain-ws-up']);
  });

  it('without addresses, or with an empty list, nothing but slotSubscribe is ever sent', () => {
    for (const logs of [undefined, []]) {
      const w = slotLive({ logs });
      assert.deepEqual(w.last().sent, [SUBSCRIBE]);
      assert.deepEqual(w.client.stats().logs, { live: 0, queued: 0, dropped: 0, refused: 0, shedding: false, rounds: 0, sheds: 0, malformed: 0, late: 0 });
      assert.deepEqual(w.client.drainLogs(10), []);
    }
  });

  it('at most 2 addresses, each a canonical address and each once: anything else is a TypeError when the client is made', () => {
    for (const bad of [[A, B, key(3)], [A, A], ['not an address'], [`${A}x`], [7], 'text', null, {}, [A.slice(1)]]) {
      assert.throws(() => world({ logs: bad }), TypeError, JSON.stringify(bad));
    }
    const list = [A];
    const w = slotLive({ logs: list });
    list.push(B); // the caller's array changed later: the client kept its own copy
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A)]);
    let reads = 0;
    const tricky = [A];
    Object.defineProperty(tricky, 0, {
      get: () => {
        reads += 1;
        return reads === 1 ? A : 'not an address';
      },
    });
    const t = slotLive({ logs: tricky });
    assert.deepEqual(t.last().sent, [SUBSCRIBE, logsSub(2, A)], 'each address is read once: the checked value is the one sent');
    // a list of one whose own iterator yields four (review AE, security 3): read by index, its length once
    const many = [A];
    Object.defineProperty(many, Symbol.iterator, { value: () => [A, B, key(3), key(4)][Symbol.iterator]() });
    const m = slotLive({ logs: many });
    assert.deepEqual(m.last().sent, [SUBSCRIBE, logsSub(2, A)]);
    let lengthReads = 0;
    const growing = new Proxy([A], {
      get: (target, k, receiver) => {
        if (k === 'length') {
          lengthReads += 1;
          return lengthReads === 1 ? 1 : 4;
        }
        return k === '1' || k === '2' || k === '3' ? B : Reflect.get(target, k, receiver);
      },
    });
    const g = slotLive({ logs: growing });
    assert.deepEqual(g.last().sent, [SUBSCRIBE, logsSub(2, A)], 'a length that changes after its first read');
    for (const length of [undefined, '1', null]) {
      const odd = new Proxy([A], { get: (target, k, receiver) => (k === 'length' ? length : Reflect.get(target, k, receiver)) });
      assert.throws(() => world({ logs: odd }), TypeError, `a length of ${String(length)}`);
    }
  });

  it('a refused logs subscription turns only that one off: the slot stream and the other stay live (P)', () => {
    const w = slotLive();
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal Error: Subscription refused. Node subscription limit reached"},"id":2}');
    w.last().h.message(ack(71, 3));
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.client.stats().logs, { live: 1, queued: 0, dropped: 0, refused: 1, shedding: false, rounds: 1, sheds: 0, malformed: 0, late: 0 });
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-ws-sub-refused'), [{ code: 'chain-ws-sub-refused', provider: 'public-mainnet' }]);
    w.last().h.message(note(SLOT));
    w.last().h.message(logsNote(71));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    assert.equal(w.client.drainLogs(5).length, 1);
    w.advance(4_999); // no ack timer for logs: the slot watchdog alone decides a stall
    assert.equal(w.client.state(), 'live');
    w.advance(1);
    assert.equal(w.client.state(), 'backoff');
  });

  it('an answer that is no new subscription id is a refusal of that one: true, negative, a string, an extra key, the slot id or the other logs id (P)', () => {
    for (const answer of [
      '{"jsonrpc":"2.0","result":true,"id":2}',
      '{"jsonrpc":"2.0","result":-1,"id":2}',
      '{"jsonrpc":"2.0","result":"70","id":2}',
      '{"jsonrpc":"2.0","result":70,"id":2,"extra":1}',
      '{"jsonrpc":"2.0","result":70.5,"id":2}',
      ack(7, 2), // the slot subscription's id
    ]) {
      const w = slotLive();
      w.last().h.message(answer);
      assert.equal(w.client.stats().logs.refused, 1, answer);
      assert.equal(w.client.stats().logs.live, 0, answer);
      assert.equal(w.client.state(), 'live', answer);
      w.last().h.message(logsNote(70));
      assert.equal(w.client.stats().logs.queued, 0, answer);
    }
    const twice = slotLive();
    twice.last().h.message(ack(70, 2));
    twice.last().h.message(ack(70, 3)); // the other logs subscription's id
    assert.deepEqual([twice.client.stats().logs.live, twice.client.stats().logs.refused], [1, 1]);
    twice.last().h.message(logsNote(70));
    assert.equal(twice.client.drainLogs(5)[0]?.sub, 0, 'the id stays the first one\'s');
  });

  it('a logs request of 4,000 bytes or more is dropped and that one turned off; slotSubscribe and the stream are kept (review AA, risk 4) (P)', () => {
    const w = slotLive({ logs: [A, B], tighten: { maxClientMessageBytes: SUBSCRIBE.length + 1 } });
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'neither logs request was sent');
    assert.equal(count(w, 'chain-ws-sub-refused'), 2);
    assert.equal(count(w, 'chain-our-bug'), 0, 'not the stream\'s bug: the stream is not stopped');
    assert.equal(w.client.state(), 'live');
    assert.equal(w.client.stats().logs.refused, 2);
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    const size = logsSub(2, A).length;
    const at = slotLive({ logs: [A], tighten: { maxClientMessageBytes: size } });
    assert.deepEqual(at.last().sent, [SUBSCRIBE], `${size} bytes refused at a cap of ${size} ("or more")`);
    const over = slotLive({ logs: [A], tighten: { maxClientMessageBytes: size + 1 } });
    assert.deepEqual(over.last().sent, [SUBSCRIBE, logsSub(2, A)]);
    assert.ok(size < 200 && STREAM_RULES.maxClientMessageBytes === 4_000, 'no real logs request comes near the cap');
  });

  it('a logs request the socket refuses ends the socket, which backs off', () => {
    const w = world();
    w.client.start();
    w.last().h.open();
    w.last().sendResult = false; // slotSubscribe went; the socket takes nothing more
    w.last().h.message(ack(7));
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.last().terminated);
    assert.ok(w.codes().includes('chain-ws-down'));
  });

  it('a new generation subscribes again after its own slot ack, with ids 2 and 3 again; the old ids are unknown subscriptions', () => {
    const w = logsLive();
    w.last().h.closed();
    assert.equal(w.client.stats().logs.live, 0, 'no logs subscription while not live');
    w.advance(1_000);
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.client.stats().logs.live, 0, 'nothing mapped from the old generation');
    w.last().h.message(logsNote(70)); // the old generation's id
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    assert.equal(count(w, 'chain-ws-unknown-sub'), 1);
    w.last().h.message(ack(80, 2));
    w.last().h.message(ack(81, 3));
    w.last().h.message(logsNote(81));
    const [n] = w.client.drainLogs(5);
    assert.deepEqual([n?.sub, n?.generation], [1, w.client.stats().generation]);
  });

  it('an answer to a logs request of an older generation, or to an id never used, is dropped as malformed', () => {
    const w = slotLive();
    const old = w.last();
    old.h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8));
    old.h.message(ack(70, 2)); // the old socket: dead
    w.last().h.message(ack(70, 9)); // an id never used
    w.last().h.message(ack(70, 1)); // the slot request's id, answered again while live
    w.last().h.message('{"jsonrpc":"2.0","result":70,"id":"2"}'); // an id that is no number
    w.last().h.message('{"jsonrpc":"2.0","result":70}'); // no id at all
    assert.equal(w.client.stats().dropped.malformed, 4);
    assert.equal(w.client.stats().logs.live, 0);
    w.last().h.message(ack(70, 2));
    w.last().h.message(ack(70, 2)); // the same request answered twice: the second is no answer of ours
    assert.equal(w.client.stats().logs.live, 1);
    assert.equal(w.client.stats().dropped.malformed, 5);
  });
});

describe('logs notifications: exact, queued, never the feed or the watchdog', () => {
  it('a notification of a mapped subscription is queued with its address index, generation, slot, signature, err and logs (untrusted text)', () => {
    const w = logsLive();
    w.last().h.message(logsNote(71, { slot: SLOT + 3n, logs: ['Program log: x'] }));
    w.last().h.message(logsNote(70, { err: '{"InstructionError":[2,{"Custom":6001}]}' }));
    assert.equal(w.client.stats().logs.queued, 2);
    const notes = w.client.drainLogs(10);
    assert.equal(notes.length, 2);
    const [first, second] = notes as [LogsNote, LogsNote];
    assert.deepEqual([first.sub, first.generation, first.slot, first.signature, first.err], [1, 1, SLOT + 3n, SIG, null]);
    assert.deepEqual(first.logs.map(untrustedText), ['Program log: x']);
    assert.equal(JSON.stringify(first.logs), '[{}]', 'log lines print as nothing (review AD, security 5)');
    // nor through inspect, a spread or an assign (review AE, security 2)
    const line = first.logs[0] as UntrustedText;
    assert.ok(!inspect(first).includes('Program log') && !inspect(line, { depth: 5 }).includes('Program log'));
    assert.deepEqual([Object.keys({ ...line }).length, Object.getOwnPropertySymbols({ ...line }).length], [0, 0]);
    assert.equal(Object.getOwnPropertySymbols(Object.assign({}, line)).length, 0);
    // nor with hidden fields shown, nor through its own keys, and one decode.ts did not make is refused
    assert.ok(!inspect(line, { showHidden: true }).includes('Program log') && !inspect(first, { showHidden: true, depth: 9 }).includes('Program log'));
    assert.deepEqual(Reflect.ownKeys(line), []);
    for (const forged of [{}, Object.freeze({}), null, 'Program log: x', structuredClone(line)]) {
      assert.throws(() => untrustedText(forged as unknown as UntrustedText), TypeError);
    }
    // @ts-expect-error: untrusted text is not a string, so no event or log writer takes it by type
    const asText: string = first.logs[0] as UntrustedText;
    assert.equal(typeof asText, 'object');
    assert.deepEqual([second.sub, second.err], [0, { kind: 'instruction', index: 2, custom: 6001, name: null }]);
    assert.ok(Object.isFrozen(notes) && Object.isFrozen(first) && Object.isFrozen(first.logs) && Object.isFrozen(first.logs[0]));
    assert.deepEqual(w.client.drainLogs(10), [], 'drained');
    assert.equal(w.client.stats().logs.queued, 0);
  });

  it('every malformed notification is dropped and counted, never queued (P)', () => {
    const w = logsLive();
    const good = logsNote(70);
    const bad = [
      good.replace('"jsonrpc":"2.0",', ''),
      good.replace('"jsonrpc":"2.0"', '"jsonrpc":"1.0"'),
      good.replace('"jsonrpc":"2.0",', '"jsonrpc":"2.0","id":3,'),
      good.replace('"subscription":70', '"subscription":70,"extra":1'),
      good.replace('"subscription":70', '"subscription":"70"'),
      good.replace(',"subscription":70', ''),
      good.replace('}},"subscription"', '},"extra":1},"subscription"'),
      good.replace('"context":{', '"context":{"apiVersion":"4.4.2",'),
      good.replace(`"slot":${SLOT}`, `"slot":${SLOT}.0`),
      good.replace(`"slot":${SLOT}`, `"slot":"${SLOT}"`),
      good.replace(`"slot":${SLOT}`, '"slot":-1'),
      good.replace(`"slot":${SLOT}`, `"slot":${1n << 63n}`),
      good.replace(`"signature":"${SIG}"`, `"signature":"${base58Of(new Uint8Array(32).fill(3))}"`),
      good.replace(`"signature":"${SIG}"`, '"signature":"0OIl"'),
      good.replace(`"signature":"${SIG}"`, '"signature":7'),
      good.replace('"err":null', '"err":"not a name"'),
      good.replace('"err":null', '"err":{"InstructionError":[2,"Custom"],"Other":1}'),
      good.replace('"err":null', '"err":5'),
      good.replace('"err":null,', ''),
      good.replace(/"logs":\[[^\]]*\]/, '"logs":null'),
      good.replace(/"logs":\[[^\]]*\]/, '"logs":"one"'),
      good.replace(/"logs":\[[^\]]*\]/, '"logs":[1]'),
      good.replace(/,"logs":\[[^\]]*\]/, ''),
      good.replace('"value":{', '"value":{"extra":1,'),
      good.replace('logsNotification', 'logsNotificatio'),
      '{"jsonrpc":"2.0","method":"logsNotification","params":{}}',
    ];
    for (const b of bad) {
      assert.notEqual(b, good);
      w.last().h.message(b);
    }
    assert.equal(w.client.stats().dropped.malformed, bad.length);
    assert.equal(w.client.stats().logs.queued, 0);
    assert.equal(w.client.stats().dropped.unknownSub, 0);
    w.last().h.message(good);
    assert.equal(w.client.stats().logs.queued, 1);
  });

  it('every note says where it stands: seq counts every notification of a mapped id, kept or lost; round changes with each subscribe round (review AE, risk 1) (P)', () => {
    const w = logsLive();
    w.last().h.message(logsNote(70));
    w.last().h.message(logsNote(71));
    w.last().h.message(logsNote(70, { sig: '0OIl' })); // ours, but malformed: its number is used, the gap shows
    w.last().h.message(logsNote(70));
    assert.deepEqual([w.client.stats().logs.malformed, w.client.stats().dropped.malformed], [1, 1]);
    w.last().h.message('{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{},"subscription":"70"}}'); // no id to read
    assert.deepEqual([w.client.stats().logs.malformed, w.client.stats().dropped.malformed], [2, 2]);
    w.last().h.message('not json'); // malformed, but no logs message
    assert.deepEqual([w.client.stats().logs.malformed, w.client.stats().dropped.malformed], [2, 3]);
    w.last().h.message(logsNote(12345)); // not ours: no number
    const first = w.client.drainLogs(10);
    assert.deepEqual(first.map((n) => [n.sub, n.round, n.seq]), [[0, 1, 1], [1, 1, 2], [0, 1, 4]]);
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: round 1 ends
    w.last().h.message(logsNote(70)); // late: no number either
    w.overShare = false;
    seconds(w, 301); // back: round 2
    w.last().h.message(ack(90, 6));
    w.last().h.message(ack(91, 7));
    w.last().h.message(logsNote(91));
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7)); // a new generation: round 3
    w.last().h.message(ack(80, 2));
    w.last().h.message(logsNote(80));
    const later = w.client.drainLogs(10);
    assert.deepEqual(later.map((n) => [n.sub, n.round, n.seq, n.generation]), [[1, 2, 5, 1], [0, 3, 6, 3]]);
    assert.deepEqual([w.client.stats().logs.rounds, w.client.stats().logs.sheds, w.client.stats().logs.late], [3, 1, 1]);
    const full = logsLive(); // a note the full queue drops keeps its number too
    for (let i = 0; i < STREAM_RULES.logsQueueMax + 1; i += 1) {
      full.last().h.message(logsNote(70, { logs: [] }));
    }
    full.last().h.message(logsNote(70, { logs: [] }));
    full.client.drainLogs(STREAM_RULES.logsQueueMax - 1);
    full.last().h.message(logsNote(70, { logs: [] }));
    assert.deepEqual(full.client.drainLogs(5).map((n) => n.seq), [5_000, 5_003], 'the two the full queue dropped are the gap');
  });

  it('the decoder: exactly {context: {slot}, value: {signature, err, logs}}; err null, a unit name, an InstructionError, an unknown name as unknown', () => {
    const value = (o: LogsArgs = {}): Json => parseLossless(logsValue(o));
    const d = decodeLogsResult(value({ err: '"InvalidAccountForFee"', logs: [] }));
    assert.ok(d.ok);
    assert.deepEqual(d.value.err, { kind: 'unit', name: 'InvalidAccountForFee' });
    assert.deepEqual(d.value.logs, []);
    assert.equal(d.context, null, 'no context of the tip: a transaction\'s slot');
    assert.ok(Object.isFrozen(d) && Object.isFrozen(d.value));
    const unknown = decodeLogsResult(value({ err: '"SomethingNew"' }));
    assert.deepEqual(unknown.ok ? unknown.value.err : null, { kind: 'other', name: 'unknown' });
    for (const bad of [null, [], 'text', 7n, parseLossless('{"context":{"slot":1},"value":null}')]) {
      assert.deepEqual(decodeLogsResult(bad), { ok: false, code: 'shape' });
    }
  });

  it('a notification for an id this generation did not map is an unknown subscription; logs and slot ids do not mix (P)', () => {
    const w = logsLive();
    w.last().h.message(logsNote(12345));
    w.last().h.message(logsNote(7)); // the slot subscription's id
    w.last().h.message(note(SLOT, 70)); // a slotNotification on a logs id
    assert.equal(w.client.stats().dropped.unknownSub, 3);
    assert.equal(count(w, 'chain-ws-unknown-sub'), 3);
    assert.equal(w.client.stats().logs.queued, 0);
    assert.deepEqual(w.reports, []);
    const early = world(); // before the slot ack nothing is mapped
    early.client.start();
    early.last().h.open();
    early.last().h.message(logsNote(70));
    assert.equal(early.client.stats().dropped.unknownSub, 1);
  });

  it('logs notifications never feed the watchdog or the slot feed (P)', () => {
    const w = logsLive();
    w.last().h.message(note(SLOT));
    for (let i = 0; i < 10; i += 1) {
      w.advance(500);
      w.last().h.message(logsNote(70, { slot: SLOT + BigInt(i + 1) }));
    }
    assert.equal(w.client.state(), 'backoff', 'a stall 5 s after the last slotNotification, whatever logs came');
    assert.ok(w.codes().includes('chain-ws-stall'));
    assert.deepEqual(w.reports, [['stream', SLOT]], 'a transaction\'s slot is not the tip');
    assert.equal(w.client.stats().lastSlotAtMs, 1_000_000);
    assert.ok(w.client.stats().logs.queued >= 9);
  });

  it('every logs message is charged to the budget after receipt, as every other', () => {
    const w = logsLive();
    const n = logsNote(70);
    w.last().h.message(n);
    assert.deepEqual(w.charged, [ack(7).length, ack(70, 2).length, ack(71, 3).length, n.length]);
  });

  it('the queue holds at most 5,000 notes: beyond, dropped and counted; drainLogs takes the oldest first, at most its max; then there is room (P)', () => {
    const w = logsLive();
    assert.equal(STREAM_RULES.logsQueueMax, 5_000);
    for (let i = 0; i < 5_001; i += 1) {
      w.last().h.message(logsNote(70, { slot: SLOT + BigInt(i), logs: [] }));
    }
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [5_000, 1]);
    assert.equal(count(w, 'chain-ws-unknown-sub') + w.client.stats().dropped.malformed, 0);
    const head = w.client.drainLogs(3);
    assert.deepEqual(head.map((x) => x.slot), [SLOT, SLOT + 1n, SLOT + 2n]);
    assert.equal(w.client.stats().logs.queued, 4_997);
    w.last().h.message(logsNote(70, { slot: SLOT + 9_999n, logs: [] }));
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [4_998, 1]);
    const rest = w.client.drainLogs(10_000);
    assert.equal(rest.length, 4_998);
    assert.deepEqual([rest[0]?.slot, rest[4_996]?.slot, rest[4_997]?.slot], [SLOT + 3n, SLOT + 4_999n, SLOT + 9_999n], 'in arrival order; the 5,001st was the one dropped');
  });

  it('the queue holds at most 128 MiB by its estimate (2 bytes a character, 96 a line, 512 a note): one that would pass it is dropped and counted (P)', () => {
    assert.equal(STREAM_RULES.logsQueueMaxBytes, 128 * 1024 * 1024);
    assert.deepEqual([STREAM_RULES.logsBytesPerChar, STREAM_RULES.logsBytesPerLine, STREAM_RULES.logsBytesPerNote], [2, 96, 512]);
    const cost = (text: string, lines: number): number => 2 * text.length + 96 * lines + 512;
    const w = logsLive();
    const bare = logsNote(70, { logs: [''] });
    const big = logsNote(70, { logs: ['x'.repeat(STREAM_RULES.maxMessageChars - bare.length)] });
    assert.equal(big.length, STREAM_RULES.maxMessageChars, 'the largest message that is not oversize');
    const fit = Math.floor(STREAM_RULES.logsQueueMaxBytes / cost(big, 1)); // 1,019
    for (let i = 0; i < fit; i += 1) {
      w.last().h.message(big);
    }
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit, 0]);
    w.last().h.message(big);
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit, 1], 'one more would pass the bound');
    const room = STREAM_RULES.logsQueueMaxBytes - fit * cost(big, 1);
    const exact = logsNote(70, { logs: ['x'.repeat((room - 96 - 512) / 2 - bare.length)] });
    assert.equal(cost(exact, 1), room);
    w.last().h.message(exact);
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit + 1, 1], 'up to the bound, inclusive');
    w.last().h.message(logsNote(70, { logs: [] }));
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit + 1, 2], 'even a small one past it');
    assert.equal(w.client.drainLogs(1).length, 1);
    w.last().h.message(big);
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit + 1, 2], 'room again after a drain');
    w.last().h.message(logsNote(70, { logs: [] }));
    assert.equal(w.client.stats().logs.dropped, 3);
  });

  it('a note is charged by its lines too: a flood of empty lines fills the bound, and the heap stays under it (review AE, security 1) (P)', () => {
    const w = logsLive();
    const bare = logsNote(70, { logs: [] });
    const most = Math.floor((STREAM_RULES.maxMessageChars - bare.length) / 3); // ',""' per line: the most a message holds
    assert.ok(most > 21_000);
    w.last().h.message(logsNote(70, { logs: new Array<string>(most).fill('') }));
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.malformed], [0, 1], 'over MAX_LOG_LINES: refused before any line is wrapped');
    const lines = MAX_LOG_LINES; // the worst note that passes
    const flood = logsNote(70, { logs: new Array<string>(lines).fill('') });
    const each = 2 * flood.length + 96 * lines + 512;
    const fit = Math.floor(STREAM_RULES.logsQueueMaxBytes / each);
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < fit + 20; i += 1) {
      w.last().h.message(flood);
    }
    const grew = process.memoryUsage().heapUsed - before;
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit, 20]);
    // about 93 bytes a kept empty line (measured), so ~120 MB; without the line charge 5,000 of them were ~950 MB
    assert.ok(grew < STREAM_RULES.logsQueueMaxBytes, `the heap grew ${Math.round(grew / 1_048_576)} MiB`);
    assert.equal(w.client.drainLogs(fit).length, fit);
  });

  it('a queue tightened to 3 notes really stops there: the 4th is dropped and counted, its number taken; room again after a drain (P293) (P)', () => {
    const w = logsLive({ logsQueueMax: 3 });
    for (let i = 0; i < 4; i += 1) {
      w.last().h.message(logsNote(70 + (i % 2), { slot: SLOT + BigInt(i) })); // both subscriptions share the one queue
    }
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [3, 1]);
    assert.deepEqual(w.client.drainLogs(1).map((n) => n.slot), [SLOT]);
    w.last().h.message(logsNote(70, { slot: SLOT + 9n }));
    assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [3, 1]);
    assert.deepEqual(w.client.drainLogs(5).map((n) => [n.slot, n.seq]), [[SLOT + 1n, 2], [SLOT + 2n, 3], [SLOT + 9n, 5]]);
    const one = logsLive({ logsQueueMax: 1 });
    one.last().h.message(logsNote(70));
    one.last().h.message(logsNote(70));
    assert.deepEqual([one.client.stats().logs.queued, one.client.stats().logs.dropped], [1, 1], 'the tightest, 1');
  });

  it('a queue tightened to so many bytes really stops there, up to the bound inclusive (P293) (P)', () => {
    const text = logsNote(70);
    const cost = 2 * text.length + 96 * 2 + 512;
    for (const [bytes, fit] of [
      [3 * cost, 3],
      [3 * cost - 1, 2],
      [cost, 1],
      [cost - 1, 0],
      [1, 0],
    ] as const) {
      const w = logsLive({ logsQueueMaxBytes: bytes });
      for (let i = 0; i < 4; i += 1) {
        w.last().h.message(text);
      }
      assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [fit, 4 - fit], `${bytes} bytes`);
      if (fit > 0) {
        w.client.drainLogs(1);
        w.last().h.message(text);
        assert.equal(w.client.stats().logs.queued, fit, 'the drained note gave its room back');
      }
    }
  });

  it('each bound may only be tightened: a whole number from 1 to its rule, anything else a TypeError when the client is made (P293) (P)', () => {
    for (const [name, most] of [
      ['logsQueueMax', STREAM_RULES.logsQueueMax],
      ['logsQueueMaxBytes', STREAM_RULES.logsQueueMaxBytes],
    ] as const) {
      for (const bad of [0, -1, 1.5, most + 1, most - 0.5, Number.NaN, Number.POSITIVE_INFINITY, '3', 3n, true, {}]) {
        assert.throws(() => world({ tighten: { [name]: bad as number } }), TypeError, `${name} ${String(bad)}`);
      }
      for (const good of [1, most - 1, most]) {
        assert.equal(world({ tighten: { [name]: good } }).client.state(), 'idle', `${name} ${good}`);
      }
    }
  });

  it('one bound tightened leaves the other at its rule, and the client message cap too (P293)', () => {
    const notes = logsLive({ logsQueueMaxBytes: STREAM_RULES.logsQueueMaxBytes });
    for (let i = 0; i < 5_001; i += 1) {
      notes.last().h.message(logsNote(70, { logs: [] }));
    }
    assert.deepEqual([notes.client.stats().logs.queued, notes.client.stats().logs.dropped], [5_000, 1]);
    const both = logsLive({ logsQueueMax: 2, logsQueueMaxBytes: 1_000_000, maxClientMessageBytes: 4_000 });
    for (let i = 0; i < 3; i += 1) {
      both.last().h.message(logsNote(70));
    }
    assert.deepEqual([both.client.stats().logs.queued, both.client.stats().logs.dropped], [2, 1], 'the tighter of the two holds');
    assert.equal(both.last().sent.length, 3);
  });

  it('drainLogs takes a whole number from 1: anything else is a TypeError', () => {
    const w = logsLive();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
      assert.throws(() => w.client.drainLogs(bad as number), TypeError, String(bad));
    }
  });
});

describe('shedding the logs when the stream is over its share (review AA, risk 5)', () => {
  it('over the share: one chain-ws-logs-shed, every logs subscription unsubscribed; late notifications of those ids dropped silently, their answers consumed (P)', () => {
    const w = logsLive();
    w.last().h.message(logsNote(70));
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 70), logsUnsub(5, 71)]);
    assert.equal(count(w, 'chain-ws-logs-shed'), 1);
    assert.deepEqual(w.client.stats().logs, { live: 0, queued: 1, dropped: 0, refused: 0, shedding: true, rounds: 1, sheds: 1, malformed: 0, late: 0 });
    assert.deepEqual(w.reports, [['stream', SLOT]], 'the slot stream goes on');
    const before = w.events.length;
    w.last().h.message(logsNote(70)); // late notifications of the shed ids
    w.last().h.message(logsNote(71));
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // the unsubscribe answers
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid subscription id."},"id":5}');
    w.last().h.message(note(SLOT + 1n)); // still over: no second shed, nothing more sent
    assert.equal(w.events.length, before, 'silently');
    assert.deepEqual(w.client.stats().dropped, { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 });
    assert.equal(w.client.stats().logs.late, 2, 'counted as late, never decoded (review AE, security 5)');
    assert.equal(w.client.stats().logs.queued, 1, 'only the one from before the shed');
    assert.equal(w.last().sent.length, 5);
    assert.equal(w.client.stats().overShare, 6);
    assert.equal(w.client.state(), 'live');
  });

  it('back only after 5 minutes under the share; an over-share in between starts the wait again; then chain-ws-logs-back and new subscriptions (P)', () => {
    assert.equal(STREAM_RULES.logsShedMs, 300_000);
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    seconds(w, 200); // the first under-share message starts the wait
    w.overShare = true;
    seconds(w, 1); // over again: the wait starts again
    w.overShare = false;
    seconds(w, 300); // 299 s after the first under-share message of the new wait
    assert.equal(w.last().sent.length, 5, 'not yet');
    assert.equal(count(w, 'chain-ws-logs-back'), 0);
    seconds(w, 1); // 300 s
    assert.equal(count(w, 'chain-ws-logs-back'), 1);
    assert.deepEqual(w.last().sent.slice(5), [logsSub(6, A), logsSub(7, B)]);
    assert.equal(w.client.stats().logs.shedding, false);
    w.last().h.message(ack(90, 6));
    w.last().h.message(ack(91, 7));
    w.last().h.message(logsNote(91));
    w.last().h.message(logsNote(70)); // an id shed before: still silent
    assert.deepEqual(w.client.drainLogs(5).map((x) => x.sub), [1]);
    assert.equal(w.client.stats().dropped.unknownSub, 0);
    assert.equal(count(w, 'chain-ws-logs-shed'), 1, 'one shed in all');
  });

  it('an ack naming an id shed before in this generation is a refusal; a new generation forgets the shed ids and the old requests (P)', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: 70 and 71 unsubscribed by requests 4 and 5
    w.overShare = false;
    seconds(w, 301); // back: requests 6 and 7
    assert.deepEqual(w.last().sent.slice(5), [logsSub(6, A), logsSub(7, B)]);
    w.last().h.message(ack(70, 6)); // a shed id given again: its late notifications would be read as new
    assert.deepEqual([w.client.stats().logs.refused, w.client.stats().logs.live], [1, 0]);
    const n = logsLive();
    n.overShare = true;
    n.last().h.message(note(SLOT)); // shed; the unsubscribe requests 4 and 5 not answered
    n.overShare = false;
    n.last().h.closed();
    n.advance(1_000);
    n.last().h.open();
    n.last().h.message(ack(7));
    n.last().h.message(logsNote(70)); // a shed id of the old generation: unknown here, and counted
    n.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // the old generation's request, not this one's
    assert.equal(n.client.stats().dropped.unknownSub, 1);
    assert.equal(n.client.stats().dropped.malformed, 1);
  });

  it('a logs ack that comes while shedding is unsubscribed at once, and its notifications dropped silently', () => {
    const w = slotLive(); // requests 2 and 3 sent, not answered
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.last().sent.length, 3, 'nothing mapped yet: nothing to unsubscribe');
    w.last().h.message(ack(70, 2));
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 70)]);
    assert.equal(w.client.stats().logs.live, 0);
    const before = w.events.length;
    w.last().h.message(logsNote(70));
    assert.equal(w.events.length, before);
    assert.equal(w.client.stats().logs.queued, 0);
    assert.equal(w.client.stats().dropped.unknownSub, 0);
  });

  it('while shedding a new generation subscribes slots only; the logs come back when the shed ends, live or at the next ack', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7)); // under the share: the wait starts (the id 7 again, which `seconds` feeds)
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    seconds(w, 300);
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)], 'back while live, on this generation');
    const s = logsLive(); // the shed ends while subscribing: the logs go with the go-live
    s.overShare = true;
    s.last().h.message(note(SLOT));
    s.overShare = false;
    s.last().h.message(note(SLOT + 1n)); // the wait starts
    s.last().h.closed();
    s.advance(301_000); // reconnect attempts time out meanwhile
    while (s.client.state() !== 'connecting') {
      s.advance(100);
    }
    s.last().h.open();
    s.last().h.message(ack(9));
    assert.deepEqual(s.codes().slice(-2), ['chain-ws-logs-back', 'chain-ws-up']);
    assert.deepEqual(s.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
  });

  it('never shed, never back: 5 minutes and more under the share ask for nothing again (P)', () => {
    const w = logsLive();
    seconds(w, 301);
    assert.equal(count(w, 'chain-ws-logs-back'), 0);
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.client.stats().logs.live, 2);
  });

  it('without logs addresses an over-share is only counted: no shed, no event', () => {
    const w = slotLive({ logs: undefined });
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.stats().overShare, 1);
    assert.deepEqual(w.codes(), ['chain-ws-up']);
    assert.equal(w.client.stats().logs.shedding, false);
  });

  it('an unsubscribe the socket refuses ends the socket, which backs off', () => {
    const w = logsLive();
    w.last().sendResult = false;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.last().terminated);
    assert.deepEqual(w.codes().slice(-2), ['chain-ws-logs-shed', 'chain-ws-down']);
    assert.deepEqual(w.reports, [], 'the message that ended the socket is not read on');
  });

  it('binary data over the share sheds too, then ends the socket', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(new ArrayBuffer(8));
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 70), logsUnsub(5, 71)]);
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().logs.shedding, true);
  });
});

describe('the logs and the events', () => {
  it('no event carries an address, a signature or a log line: codes and the provider only', () => {
    const w = logsLive();
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"refused"},"id":9}');
    w.last().h.message(logsNote(12345, { logs: [`Program log: ${A}`] }));
    w.overShare = true;
    w.last().h.message(note(SLOT));
    const r = slotLive();
    r.last().h.message(`{"jsonrpc":"2.0","error":{"code":-32603,"message":"${B}"},"id":2}`);
    const all = [...w.events, ...r.events];
    assert.ok(all.length >= 5);
    for (const e of all) {
      assert.deepEqual(Object.keys(e).sort(), ['code', 'provider']);
    }
    const text = JSON.stringify(all);
    for (const secret of [A, B, SIG]) {
      assert.ok(!text.includes(secret));
    }
  });

  it('stats are frozen, the logs part too', () => {
    const w = logsLive();
    const st = w.client.stats();
    assert.ok(Object.isFrozen(st) && Object.isFrozen(st.logs));
  });

  it('an hour live leaves no pile of spent timers: stopping cancels only the live ones (from 7f)', () => {
    const w = slotLive();
    seconds(w, 3_600);
    w.cancelled = 0;
    w.client.stop();
    assert.ok(w.cancelled <= 2, `${w.cancelled} cancels`);
  });
});

describe('the node shares one subscription id per address (VERIFIED_FACTS s.10)', () => {
  it('after the return, an id we ended, its end confirmed, is taken again by its own address; never by the other, never before the confirmation', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: 70 and 71 unsubscribed by requests 4 and 5
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    seconds(w, 301); // back: requests 6 (A) and 7 (B)
    assert.deepEqual(w.last().sent.slice(5), [logsSub(6, A), logsSub(7, B)]);
    w.last().h.message(ack(70, 7)); // A's ended id for B: not B's
    w.last().h.message(ack(70, 6)); // A's own id again: A's
    assert.deepEqual([w.client.stats().logs.live, w.client.stats().logs.refused], [1, 1]);
    w.last().h.message(logsNote(70));
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.sub), [0], "A's notes again");
    const v = logsLive();
    v.overShare = true;
    v.last().h.message(note(SLOT));
    v.overShare = false;
    v.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}'); // only 71's end confirmed
    v.last().h.message('{"jsonrpc":"2.0","result":false,"id":4}'); // not `true`: no confirmation
    seconds(v, 301);
    v.last().h.message(ack(70, 6)); // 70's end was never confirmed: refused
    v.last().h.message(ack(71, 7)); // B's own, confirmed: B's
    assert.deepEqual([v.client.stats().logs.live, v.client.stats().logs.refused], [1, 1]);
    v.last().h.message(logsNote(71));
    assert.deepEqual(v.client.drainLogs(5).map((n) => n.sub), [1]);
  });

  it("a late ack we no longer want that gives its own address's ended id again is ended again (the node made a new subscription); one still ending is not ended twice", () => {
    const w = logsLive(); // A 70, B 71
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: 70 and 71 unsubscribed by requests 4 and 5
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // 70's end confirmed, 71's not answered
    seconds(w, 301); // back: requests 6 (A) and 7 (B)
    w.overShare = true;
    w.last().h.message(note(SLOT + 400n)); // shed again before their acks: both no longer wanted
    w.overShare = false;
    const n = w.last().sent.length;
    w.last().h.message(ack(70, 6)); // A's id again, after its confirmed end: a live subscription to end
    w.last().h.message(ack(71, 7)); // B's id, its end not yet confirmed: not ended a second time
    assert.deepEqual(w.last().sent.slice(n), [logsUnsub(8, 70)]);
    assert.equal(w.client.stats().logs.live, 0);
  });

  it('an id ended through a late ack is taken again by its own address after the return', () => {
    const w = slotLive(); // requests 2 (A) and 3 (B) not answered
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: neither wanted any more
    w.overShare = false;
    w.last().h.message(ack(71, 3)); // B's, late: unsubscribed at once (request 4)
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    seconds(w, 301); // back: requests 5 (A) and 6 (B)
    w.last().h.message(ack(71, 6));
    w.last().h.message(ack(70, 5));
    assert.deepEqual([w.client.stats().logs.live, w.client.stats().logs.refused], [2, 0]);
    w.last().h.message(logsNote(71));
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.sub), [1], "B's id is B's again");
  });

  it('a decoded log line is no plain data: the storage codec and the lossless JSON writer refuse it, while JSON and String() print nothing (review AF)', () => {
    const w = logsLive();
    w.last().h.message(logsNote(70, { logs: [`Program log: ${A}`] }));
    const [n] = w.client.drainLogs(1);
    const line = n?.logs[0] as UntrustedText;
    assert.throws(() => jsonParam({ logs: [line] }));
    assert.throws(() => jsonParam(line));
    assert.throws(() => stringifyLossless([line] as unknown as Json));
    assert.equal(JSON.stringify([line]), '[{}]');
    assert.equal(String(line), '[object Object]');
    assert.ok(!inspect(line, { showHidden: true, depth: 9 }).includes(A));
    assert.ok(Object.isFrozen(Object.getPrototypeOf(line)), 'its prototype cannot be given a toString or a toJSON that prints every line');
    assert.equal(untrustedText(line), `Program log: ${A}`);
  });

  it('a note of more than 2,048 log lines is malformed; 2,048 pass', () => {
    assert.equal(MAX_LOG_LINES, 2_048);
    const w = logsLive();
    w.last().h.message(logsNote(70, { logs: new Array<string>(2_048).fill('') }));
    w.last().h.message(logsNote(70, { logs: new Array<string>(2_049).fill('') }));
    assert.equal(w.client.stats().logs.malformed, 1);
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.logs.length), [2_048]);
  });
});

// Step 3b (PHASE3_DESIGN s.11; C23, C24): review AE risk 3 and its re-check, review AF risk 4 and security 5.
// A subscription live at the node but not mapped here (an ack that never came, a refused id, an end never
// confirmed) keeps sending after a shed: when the stream is still over its share a minute after the run of
// over-share messages began (the shed's unsubscribes; without logs, the first over-share message), the socket
// is recycled, at most once in 5 minutes. Written before the code.
describe('the share recycle (C23) and an address left off by an unconfirmed end (C24, review AF)', () => {
  /** n seconds of slotNotifications, each charged over the share (the stream's own flood). */
  const over = (w: World, n: number): void => {
    w.overShare = true;
    seconds(w, n);
  };

  it('with logs: still over the share 60 s after the shed recycles the socket, once; 59 s does not (P)', () => {
    assert.equal(STREAM_RULES.shareRecycleMs, 60_000);
    assert.equal(STREAM_RULES.shareRecycleEveryMs, 300_000);
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT)); // the shed: its unsubscribes go out now
    const socket = w.last();
    over(w, 59);
    assert.equal(w.client.state(), 'live', '59 s over the share: not yet');
    assert.equal(count(w, 'chain-ws-share-recycle'), 0);
    over(w, 1);
    assert.equal(w.client.state(), 'backoff');
    assert.ok(socket.terminated);
    assert.deepEqual(w.codes().slice(-2), ['chain-ws-down', 'chain-ws-share-recycle']);
    assert.equal(w.client.stats().shareRecycles, 1);
    assert.equal(count(w, 'chain-ws-logs-shed'), 1, 'one shed: the recycle is no second shed');
    assert.equal(w.client.stats().logs.shedding, true, 'the logs stay off until 5 minutes under the share');
  });

  it('without logs a flood is not only counted: 60 s over the share recycles too (review AE re-check) (P)', () => {
    const w = slotLive({ logs: undefined });
    w.overShare = true;
    w.last().h.message(note(SLOT)); // the run begins
    over(w, 59);
    assert.equal(w.client.state(), 'live');
    over(w, 1);
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.codes(), ['chain-ws-up', 'chain-ws-down', 'chain-ws-share-recycle']);
    assert.equal(w.client.stats().shareRecycles, 1);
    assert.equal(w.client.stats().logs.shedding, false, 'nothing to shed');
  });

  it('under the share never: ten minutes under, or a run broken by one under-share message, recycles nothing (P)', () => {
    const w = logsLive();
    seconds(w, 600);
    assert.equal(w.client.state(), 'live');
    const r = logsLive();
    r.overShare = true;
    r.last().h.message(note(SLOT)); // the shed and the run begin
    over(r, 30);
    r.overShare = false;
    seconds(r, 1); // under the share at t0 + 31 s: the run ends
    over(r, 60); // a new run from its first message at t0 + 32 s: 59 s old at its last, t0 + 91 s
    assert.equal(r.client.state(), 'live');
    assert.equal(count(r, 'chain-ws-share-recycle'), 0);
    over(r, 1); // 60 s since the new run's first over-share message
    assert.equal(r.client.state(), 'backoff');
    assert.equal(r.client.stats().shareRecycles, 1);
  });

  it("a run is one socket's: a socket that ends mid-run leaves the next one no run to inherit (P)", () => {
    const w = slotLive({ logs: undefined });
    w.overShare = true;
    w.last().h.message(note(SLOT)); // a run begins at t0
    over(w, 40);
    w.last().h.closed(); // the socket ends 40 s into the run: no share recycle
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().shareRecycles, 0);
    w.advance(1_000); // the backoff (jitter 0: 1 s)
    w.last().h.open();
    w.last().h.message(ack(7)); // over the share: this socket's run begins here, at t0 + 41 s
    over(w, 59);
    assert.equal(w.client.state(), 'live', "59 s of this socket's run, 100 s since the first socket's run began");
    assert.equal(w.client.stats().shareRecycles, 0);
    over(w, 1);
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().shareRecycles, 1);
  });

  it('at most once in 5 minutes: a new run on the next socket recycles only when 5 minutes have passed since the last (P)', () => {
    const w = slotLive({ logs: undefined });
    w.overShare = true;
    w.last().h.message(note(SLOT));
    over(w, 60); // the first recycle, at t
    const t = w.now;
    assert.equal(w.client.stats().shareRecycles, 1);
    w.advance(1_000); // the backoff (jitter 0: 1 s)
    w.last().h.open();
    w.last().h.message(ack(7)); // over the share: a new run begins
    while (w.now - t < 299_000) {
      over(w, 1);
    }
    assert.equal(w.client.state(), 'live', 'over 60 s and more, but within 5 minutes of the last recycle');
    assert.equal(w.client.stats().shareRecycles, 1);
    over(w, 1); // 300 s since the last recycle, the run older than 60 s
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().shareRecycles, 2);
    assert.equal(count(w, 'chain-ws-share-recycle'), 2);
    // a recycle ends its run: the next one is timed from its own first over-share message
    const r = slotLive({ logs: undefined });
    r.overShare = true;
    r.last().h.message(note(SLOT));
    over(r, 60);
    const u = r.now;
    r.overShare = false;
    r.advance(1_000);
    r.last().h.open();
    r.last().h.message(ack(7));
    while (r.now - u < 250_000) {
      seconds(r, 1);
    }
    over(r, 59); // the new run is 58 s old at u + 309 s: 5 minutes have passed, 60 s of the run have not
    assert.equal(r.client.state(), 'live');
    over(r, 2);
    assert.equal(r.client.state(), 'backoff');
    assert.equal(r.client.stats().shareRecycles, 2);
  });

  it('an address left off by an ack whose end the node never confirmed: live stays below the addresses asked, its notes are late, and a recycle maps both again (C24, review AF) (P)', () => {
    const w = logsLive(); // A 70, B 71
    w.overShare = true;
    w.last().h.message(note(SLOT)); // shed: 70 and 71 unsubscribed by requests 4 and 5
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // 70's end confirmed, 71's never answered
    seconds(w, 301); // back: requests 6 (A) and 7 (B)
    w.overShare = true;
    w.last().h.message(note(SLOT + 400n)); // shed again before their acks: both unwanted
    w.overShare = false;
    w.last().h.message(ack(70, 6)); // A's id again after its confirmed end: ended again (request 8)
    w.last().h.message(ack(71, 7)); // B's, its end still unconfirmed: refused, not ended twice
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":8}');
    seconds(w, 301); // back again: requests 9 (A) and 10 (B)
    assert.deepEqual(w.last().sent.slice(-2), [logsSub(9, A), logsSub(10, B)]);
    w.last().h.message(ack(70, 9)); // A's, confirmed ended: A's again
    w.last().h.message(ack(71, 10)); // the node's live id for B, never confirmed ended: refused again
    const st = w.client.stats();
    assert.deepEqual([st.state, st.logs.shedding, st.logs.live], ['live', false, 1], 'one live of the two asked: what the logs-missing rule reads (3h)');
    w.last().h.message(logsNote(71)); // B's subscription still sends: late, never queued
    w.last().h.message(logsNote(70));
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.sub), [0]);
    assert.ok(w.client.stats().logs.late >= 1);
    seconds(w, 60);
    assert.equal(w.client.stats().logs.live, 1, 'it stays so while nothing recycles');
    // the recycle (3h's on logs-missing, or the share recycle) starts a generation that maps both
    w.client.recycle();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    w.last().h.message(ack(70, 2));
    w.last().h.message(ack(71, 3));
    assert.equal(w.client.stats().logs.live, 2);
  });

  it('the share recycle covers that case too: B left off and its notes pushing the stream over the share for 60 s recycles, and the logs return on the next socket (P)', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    seconds(w, 301);
    w.last().h.message(ack(70, 6));
    w.last().h.message(ack(71, 7)); // refused: 71's end unconfirmed
    assert.equal(w.client.stats().logs.live, 1);
    w.overShare = true; // B's unmapped subscription floods: a shed, then 60 s over
    w.last().h.message(logsNote(71));
    over(w, 60);
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().shareRecycles, 1);
    w.overShare = false;
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7));
    seconds(w, 300); // 5 minutes under: the logs come back on this socket
    assert.deepEqual(w.last().sent.slice(1), [logsSub(2, A), logsSub(3, B)]);
    w.last().h.message(ack(70, 2));
    w.last().h.message(ack(71, 3));
    assert.equal(w.client.stats().logs.live, 2);
  });
});
