// The logs subscriptions of the live block feed (docs/CHAIN_DESIGN.md s.30.5 and the 7h-4 row of s.30.6;
// review AA risks 4 and 5; review AD security 5): after slotSubscribe's ack, one logsSubscribe per address
// (at most 2), each acknowledged into this generation's map; a refusal (an error answer, no answer in 5 s, a
// request of 4,000 bytes or more) turns only that one off, the slot stream stays; notifications read
// exactly, their log lines untrusted text, into a queue of 5,000 (beyond it: dropped and counted); logs never
// feed the watchdog or the slot feed; the first over-share reading sheds every logs subscription
// (logsUnsubscribe, late notes dropped silently) until 5 minutes without one; an unsubscribe the node does
// not confirm ends the socket; every new generation subscribes again. A fake socket factory and hand timers
// drive it, as in ws.test.ts. Written before the logs code in src/chain/ws.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { address, signature, type Address, type Signature } from '../../../src/core/solana.ts';
import { decodeLogsValue, untrustedText, type TxError } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type LogsNote, type SocketHandle, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';

const SLOT = 385_000_000n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';

// synthetic keys and signatures from bytes (the fixture scan allows no literal addresses)
const keyOf = (n: number, fill = 0): Address => {
  const b = new Uint8Array(32).fill(fill);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const A = keyOf(1);
const B = keyOf(2);
const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 5;
  b[63] = n;
  return signature(base58Of(b));
};

const ack = (sub: bigint | number, id: number): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const refusal = (id: number): string => `{"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal Error: Subscription refused. Node subscription limit reached"},"id":${id}}`;
const note = (slot: bigint, sub: bigint | number = 7): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":${sub}}}`;
const logsSub = (id: number, a: string): string => `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const logsUnsub = (id: number, sub: bigint | number): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;
const logsNote = (sub: bigint | number, slot: bigint = SLOT, o: { sig?: string; err?: string; logs?: string } = {}): string =>
  `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${slot}},"value":{"signature":"${o.sig ?? sig(1)}","err":${o.err ?? 'null'},"logs":${o.logs ?? '["Program log: Instruction: Buy"]'}}},"subscription":${sub}}}`;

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
  now: number;
  overShare: boolean;
  advance(ms: number): void;
  last(): FakeSocket;
  codes(): string[];
  count(code: string): number;
  /** The messages sent on the current socket after the given number of them. */
  sentAfter(n: number): string[];
}

interface Opts {
  readonly logs?: readonly Address[];
  readonly tighten?: { readonly maxClientMessageBytes?: number };
}

function world(o: Opts = {}): World {
  const w = { sockets: [], events: [], reports: [], now: 1_000_000, overShare: false } as unknown as World;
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
    jitter: () => 0,
    slots: { report: (channel, slot) => w.reports.push([channel, slot]) },
    budget: { chargeStream: () => w.overShare },
    events: { event: (e) => w.events.push(e) },
    ...(o.logs === undefined ? {} : { logs: o.logs }),
    ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
  });
  w.last = () => w.sockets[w.sockets.length - 1] as FakeSocket;
  w.codes = () => w.events.map((e) => e.code);
  w.count = (code) => w.events.filter((e) => e.code === code).length;
  w.sentAfter = (n) => w.last().sent.slice(n);
  return w;
}

/** Started, opened and the slot subscription acknowledged (id 7): live, the logs requests sent. */
function slotLive(o: Opts = { logs: [A, B] }): World {
  const w = world(o);
  w.client.start();
  w.last().h.open();
  w.last().h.message(ack(7, 1));
  assert.equal(w.client.state(), 'live');
  return w;
}

/** Live with both logs subscriptions mapped: A as 101 (request 2), B as 102 (request 3). */
function logsLive(): World {
  const w = slotLive();
  w.last().h.message(ack(101, 2));
  w.last().h.message(ack(102, 3));
  assert.equal(w.client.stats().logs.active, 2);
  return w;
}

/** n seconds, a slot notification after each watchdog look, so the stream stays live. */
function beat(w: World, seconds: number, from = SLOT): void {
  for (let i = 0; i < seconds; i += 1) {
    w.advance(1_000);
    w.last().h.message(note(from + BigInt(i)));
  }
}

const txt = (n: LogsNote): string[] => n.logs.map((l) => untrustedText(l));

describe('the logs subscriptions are sent after the slot ack', () => {
  it('only slotSubscribe before its ack; then one logsSubscribe per address, in order, one address each; the acks map them', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    w.last().h.message(ack(7, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.client.stats().logs.active, 0, 'not yet acknowledged');
    w.last().h.message(ack(101, 2));
    w.last().h.message(ack(102, 3));
    assert.equal(w.client.stats().logs.active, 2);
    assert.equal(w.client.state(), 'live');
    assert.equal(w.client.stats().dropped.malformed, 0);
    w.last().h.message(logsNote(101, SLOT, { sig: sig(1) }));
    w.last().h.message(logsNote(102, SLOT + 1n, { sig: sig(2) }));
    assert.deepEqual(
      w.client.drainLogs(10).map((n) => [n.sub, n.signature]),
      [
        [0, sig(1)],
        [1, sig(2)],
      ],
      'the index of the address in the list',
    );
  });

  it('no addresses, or none given: no logs request, and an over-share reading sheds nothing', () => {
    for (const o of [{}, { logs: [] }] as Opts[]) {
      const w = slotLive(o);
      assert.deepEqual(w.last().sent, [SUBSCRIBE]);
      w.overShare = true;
      w.last().h.message(note(SLOT));
      beat(w, 3);
      assert.deepEqual(w.last().sent, [SUBSCRIBE]);
      assert.equal(w.count('chain-ws-logs-shed'), 0);
      assert.equal(w.client.stats().logs.shedding, false);
      assert.equal(w.client.stats().overShare, 4, 'still counted');
      assert.deepEqual(w.client.drainLogs(5), []);
    }
  });

  it('at most 2 distinct addresses, each one; the list is copied, and a refusal never names the address', () => {
    const bad: unknown[] = [[A, B, keyOf(3)], [A, A], ['not an address'], [`${A} `], A, null, [7]];
    for (const logs of bad) {
      assert.throws(
        () => world({ logs: logs as readonly Address[] }),
        (e: unknown) => e instanceof TypeError && !e.message.includes(A),
        String(logs),
      );
    }
    const mine: Address[] = [A];
    const w = world({ logs: mine });
    mine[0] = B;
    mine.push(keyOf(3));
    w.client.start();
    w.last().h.open();
    w.last().h.message(ack(7, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A)], 'the list as it was given');
    let reads = 0; // a list whose length grows after its first read is read once
    const shifty = new Proxy([A, B, keyOf(3)], { get: (t, k, r) => (k === 'length' ? (reads++ === 0 ? 2 : 3) : Reflect.get(t, k, r)) });
    assert.throws(() => world({ logs: shifty as unknown as readonly Address[] }), TypeError);
  });

  it('a logs request is far under the 4,000-byte cap, even for the longest address and a long id', () => {
    const longest = address(base58Of(new Uint8Array(32).fill(255)));
    assert.equal(longest.length, 44);
    assert.ok(logsSub(999_999_999, longest).length < 200);
    assert.ok(logsUnsub(999_999_999, (1n << 64n) - 1n).length < 200);
    assert.equal(STREAM_RULES.maxLogsAddresses, 2);
  });
});

describe('a refused subscription turns only that one off; the slot stream stays', () => {
  it('an error answer: that one off with chain-ws-sub-refused, the other mapped, slots reported; not asked again in this generation, asked again in the next', () => {
    const w = slotLive();
    w.last().h.message(refusal(2));
    w.last().h.message(ack(102, 3));
    assert.equal(w.client.state(), 'live');
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    assert.deepEqual(w.client.stats().logs, { ...w.client.stats().logs, active: 1, refused: 1 });
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    const n = w.last().sent.length;
    beat(w, 10, SLOT + 1n);
    assert.deepEqual(w.sentAfter(n), [], 'not asked again on this socket');
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)], 'a new generation asks for both again');
  });

  it('an answer that is no subscription id, or an id already mapped, is a refusal', () => {
    const answers = [
      '{"jsonrpc":"2.0","result":true,"id":2}',
      '{"jsonrpc":"2.0","result":-1,"id":2}',
      `{"jsonrpc":"2.0","result":${1n << 64n},"id":2}`,
      '{"jsonrpc":"2.0","result":"101","id":2}',
      '{"jsonrpc":"2.0","result":101.5,"id":2}',
      '{"jsonrpc":"2.0","result":101,"id":2,"extra":1}',
      '{"jsonrpc":"2.0","result":102,"id":2}', // the id the other one already has
    ];
    for (const a of answers) {
      const w = slotLive();
      w.last().h.message(ack(102, 3));
      w.last().h.message(a);
      assert.equal(w.client.state(), 'live', a);
      assert.equal(w.count('chain-ws-sub-refused'), 1, a);
      assert.equal(w.client.stats().logs.active, 1, a);
      w.last().h.message(logsNote(102));
      assert.deepEqual(w.client.drainLogs(5).map((x) => x.sub), [1], `${a}: the mapped one is B's`);
    }
    const top = slotLive();
    top.last().h.message(ack((1n << 64n) - 1n, 2)); // the largest u64 is an id
    assert.equal(top.client.stats().logs.active, 1);
  });

  it('no answer in 5 s is a refusal; its late ack is unsubscribed at once and its notes are dropped silently', () => {
    const w = slotLive();
    w.last().h.message(ack(102, 3));
    beat(w, 4);
    assert.equal(w.count('chain-ws-sub-refused'), 0);
    beat(w, 1, SLOT + 4n);
    assert.equal(w.count('chain-ws-sub-refused'), 1, '5 s after it was sent');
    assert.equal(w.client.state(), 'live');
    const n = w.last().sent.length;
    w.last().h.message(ack(101, 2));
    assert.deepEqual(w.sentAfter(n), [logsUnsub(4, 101)]);
    w.last().h.message(logsNote(101));
    assert.equal(w.client.stats().logs.late, 1);
    assert.equal(w.count('chain-ws-unknown-sub'), 0);
    assert.deepEqual(w.client.drainLogs(5), []);
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    beat(w, 10, SLOT + 5n);
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.sentAfter(n), [logsUnsub(4, 101)], 'and not asked again in this generation');
  });

  it('a logs request of 4,000 bytes or more is never sent: that one off, slotSubscribe and the stream kept (review AA, risk 4)', () => {
    const size = logsSub(2, A).length;
    assert.equal(logsSub(3, B).length, size);
    const w = slotLive({ logs: [A, B], tighten: { maxClientMessageBytes: size } });
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    assert.equal(w.client.state(), 'live');
    assert.equal(w.count('chain-ws-sub-refused'), 2);
    assert.equal(w.count('chain-our-bug'), 0, 'not the stream stopping');
    assert.equal(w.client.stats().logs.refused, 2);
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    beat(w, 10, SLOT + 1n);
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'not tried again in this generation');
    const edge = slotLive({ logs: [A], tighten: { maxClientMessageBytes: size + 1 } });
    assert.deepEqual(edge.last().sent, [SUBSCRIBE, logsSub(2, A)], 'one byte under the cap: sent');
  });

  it('a logs request the socket refuses to take ends the socket', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    w.last().sendResult = false;
    w.last().h.message(ack(7, 1));
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.sockets[0]?.sent, [SUBSCRIBE, logsSub(2, A)], 'the second request is never tried');
  });
});

describe('the logs notifications', () => {
  it('a notification of a mapped subscription is queued exactly: index, generation, slot, signature, error, log lines as untrusted text', () => {
    const w = logsLive();
    w.last().h.message(logsNote(101, SLOT + 5n, { sig: sig(3), logs: '["Program log: a","Program log: b"]' }));
    w.last().h.message(logsNote(102, SLOT + 6n, { sig: sig(4), err: '"InvalidAccountForFee"', logs: '[]' }));
    w.last().h.message(logsNote(101, SLOT + 7n, { sig: sig(5), err: '{"InstructionError":[2,{"Custom":6001}]}' }));
    w.last().h.message(logsNote(101, SLOT + 8n, { sig: sig(6), err: '"NotAnErrorWeKnow"' }));
    const notes = w.client.drainLogs(5);
    assert.equal(notes.length, 4);
    const [a, b, c, d] = notes as [LogsNote, LogsNote, LogsNote, LogsNote];
    assert.deepEqual([a.sub, a.generation, a.slot, a.signature, a.err], [0, 1, SLOT + 5n, sig(3), null]);
    assert.deepEqual(txt(a), ['Program log: a', 'Program log: b']);
    assert.deepEqual([b.sub, b.err, txt(b)], [1, { kind: 'unit', name: 'InvalidAccountForFee' } satisfies TxError, []]);
    assert.deepEqual(c.err, { kind: 'instruction', index: 2, custom: 6001, name: null });
    assert.deepEqual(d.err, { kind: 'other', name: 'unknown' });
    assert.deepEqual(Object.keys(a).sort(), ['err', 'generation', 'logs', 'signature', 'slot', 'sub']);
    assert.ok(notes.every((x) => Object.isFrozen(x) && Object.isFrozen(x.logs)) && Object.isFrozen(notes));
    assert.equal(JSON.stringify(a.logs), '[{},{}]', 'a log line is no string: it prints as {}');
    const line = a.logs[0];
    assert.ok(line !== undefined);
    // @ts-expect-error a log line is untrusted text, not a string
    const s: string = line;
    assert.equal(typeof s, 'object');
    assert.deepEqual(w.reports, [], 'never the slot feed');
  });

  it("the value decoder on its own: exactly {signature, err, logs}, frozen, no context", () => {
    const r = decodeLogsValue(parseLossless(`{"signature":"${sig(1)}","err":null,"logs":["a"]}`));
    assert.ok(r.ok);
    assert.equal(r.context, null);
    assert.ok(Object.isFrozen(r.value) && Object.isFrozen(r.value.logs));
    assert.deepEqual([r.value.signature, r.value.err, r.value.logs.map((l) => untrustedText(l))], [sig(1), null, ['a']]);
    for (const bad of [`{"signature":"${sig(1)}","err":null}`, `{"signature":"${sig(1)}","err":null,"logs":[],"x":1}`, 'null', '[]']) {
      assert.deepEqual(decodeLogsValue(parseLossless(bad)), { ok: false, code: 'shape' }, bad);
    }
  });

  it('anything but the exact shape is dropped as malformed and never queued', () => {
    const w = logsLive();
    const good = logsNote(101);
    const bad = [
      good.replace('"jsonrpc":"2.0",', ''),
      good.replace('"subscription":101', '"subscription":101,"extra":1'),
      good.replace('"subscription":101', '"subscription":"101"'),
      good.replace('"subscription":101', '"subscription":101.0'),
      good.replace(`"context":{"slot":${SLOT}}`, `"context":{"slot":${SLOT}},"extra":1`),
      good.replace(`"context":{"slot":${SLOT}}`, `"context":{"apiVersion":"4.4.2","slot":${SLOT}}`),
      good.replace(`"context":{"slot":${SLOT}}`, '"context":{}'),
      good.replace(`"slot":${SLOT}`, `"slot":"${SLOT}"`),
      good.replace(`"slot":${SLOT}`, `"slot":${SLOT}.0`),
      good.replace(`"slot":${SLOT}`, `"slot":${1n << 63n}`),
      good.replace(`"slot":${SLOT}`, '"slot":-1'),
      good.replace(`"signature":"${sig(1)}"`, `"signature":"${A}"`), // 32 bytes: an address, no signature
      good.replace(`"signature":"${sig(1)}"`, '"signature":"0OIl"'),
      good.replace(`"signature":"${sig(1)}"`, '"signature":null'),
      good.replace('"err":null', '"err":{"A":1,"B":2}'),
      good.replace('"err":null', '"err":7'),
      good.replace('"err":null', '"err":"not a name"'),
      good.replace('"err":null,', ''),
      good.replace('"logs":["Program log: Instruction: Buy"]', '"logs":"Program log: Instruction: Buy"'),
      good.replace('"logs":["Program log: Instruction: Buy"]', '"logs":null'),
      good.replace('"logs":["Program log: Instruction: Buy"]', '"logs":["a",1]'),
      good.replace('"logs":["Program log: Instruction: Buy"]', '"logs":["a"],"extra":1'),
      good.replace('"logsNotification"', '"logsnotification"'),
      good.replace('"params":{', '"params":{"extra":1,'),
      '{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":1},"value":null},"subscription":101}}',
    ];
    for (const m of bad) {
      w.last().h.message(m);
    }
    assert.equal(w.client.stats().dropped.malformed, bad.length);
    assert.deepEqual(w.client.drainLogs(100), []);
    assert.equal(w.client.stats().logs.received, 0);
    w.last().h.message(good);
    assert.equal(w.client.drainLogs(100).length, 1, 'the good one still goes through');
  });

  it("a note for an id this generation did not map is an unknown subscription, each with an event; the slot id is no logs id, nor a logs id a slot id", () => {
    const w = logsLive();
    w.last().h.message(logsNote(999));
    w.last().h.message(logsNote(7)); // the slot subscription's id
    w.last().h.message(note(SLOT, 101)); // a slot notification on a logs id
    assert.equal(w.client.stats().dropped.unknownSub, 3);
    assert.equal(w.count('chain-ws-unknown-sub'), 3);
    assert.deepEqual(w.client.drainLogs(5), []);
    assert.deepEqual(w.reports, []);
  });

  it('logs never feed the watchdog or the slot feed: notes alone, and the stream stalls 5 s after the last slot', () => {
    const w = logsLive();
    for (let i = 0; i < 9; i += 1) {
      w.advance(500);
      w.last().h.message(logsNote(101, SLOT + BigInt(i)));
    }
    assert.equal(w.client.state(), 'live', '4.5 s');
    w.advance(500);
    assert.equal(w.client.state(), 'backoff', 'the watchdog at 5 s: a stall, whatever the logs did');
    assert.ok(w.codes().includes('chain-ws-stall'));
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.stats().lastSlotAtMs, null);
    assert.equal(w.client.drainLogs(100).length, 9, 'the notes themselves were kept');
  });

  it('the queue holds 5,000: beyond it each note is dropped and counted, one chain-ws-logs-full until a drain makes room; the oldest come out first', () => {
    assert.equal(STREAM_RULES.logsQueueMax, 5_000);
    const w = logsLive();
    for (let i = 0; i < 5_002; i += 1) {
      w.last().h.message(logsNote(101, SLOT + BigInt(i)));
    }
    const st = w.client.stats().logs;
    assert.deepEqual([st.queued, st.received, st.queueFull], [5_000, 5_000, 2]);
    assert.equal(w.count('chain-ws-logs-full'), 1, 'once when it fills');
    assert.deepEqual(w.client.drainLogs(3).map((n) => n.slot), [SLOT, SLOT + 1n, SLOT + 2n]);
    for (let i = 0; i < 3; i += 1) {
      w.last().h.message(logsNote(102, SLOT + 10_000n + BigInt(i)));
    }
    assert.equal(w.client.stats().logs.queued, 5_000);
    assert.equal(w.count('chain-ws-logs-full'), 1, 'the room was taken, nothing dropped');
    w.last().h.message(logsNote(102, SLOT + 20_000n));
    assert.equal(w.count('chain-ws-logs-full'), 2, 'full again after a drain: a second event');
    assert.equal(w.client.stats().logs.queueFull, 3);
    const rest = w.client.drainLogs(5_000);
    assert.equal(rest.length, 5_000);
    assert.equal(rest[0]?.slot, SLOT + 3n);
    assert.deepEqual(rest.slice(-3).map((n) => [n.sub, n.slot]), [
      [1, SLOT + 10_000n],
      [1, SLOT + 10_001n],
      [1, SLOT + 10_002n],
    ]);
    assert.deepEqual(w.client.drainLogs(1), []);
    for (const bad of [0, -1, 1.5, 5_001, Number.NaN, '3', null]) {
      assert.throws(() => w.client.drainLogs(bad as number), TypeError, String(bad));
    }
  });

  it('every new generation subscribes again (ids from 2), the old ids are unknown, and each note carries its generation; queued notes stay', () => {
    const w = logsLive();
    w.last().h.message(logsNote(101, SLOT));
    const first = w.client.stats().generation;
    w.last().h.closed();
    assert.equal(w.client.stats().logs.active, 0, 'nothing mapped while backing off');
    w.advance(1_000);
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'logs only after the slot ack, again');
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    w.last().h.message(ack(201, 2));
    w.last().h.message(ack(202, 3));
    w.last().h.message(logsNote(101, SLOT + 1n)); // the old generation's id
    assert.equal(w.count('chain-ws-unknown-sub'), 1);
    w.last().h.message(logsNote(202, SLOT + 2n));
    const second = w.client.stats().generation;
    assert.ok(second > first);
    assert.deepEqual(
      w.client.drainLogs(10).map((n) => [n.sub, n.generation, n.slot]),
      [
        [0, first, SLOT],
        [1, second, SLOT + 2n],
      ],
    );
  });

  it('an answer to a request this generation did not make is malformed, as before', () => {
    const w = logsLive();
    w.last().h.message(ack(55, 9));
    w.last().h.message(ack(56, 2)); // request 2 was answered already
    assert.equal(w.client.stats().dropped.malformed, 2);
    assert.equal(w.client.stats().logs.active, 2);
  });
});

describe('shedding the logs when the stream is over its share (review AA, risk 5)', () => {
  it('the first over-share reading sheds: one event, logsUnsubscribe for each mapped id, late notes dropped silently, nothing more sent', () => {
    const w = logsLive();
    w.last().h.message(logsNote(101));
    const n = w.last().sent.length;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]], 'the message that showed it is still read');
    assert.deepEqual(w.sentAfter(n), [logsUnsub(4, 101), logsUnsub(5, 102)]);
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    const st = w.client.stats().logs;
    assert.deepEqual([st.shedding, st.sheds, st.active], [true, 1, 0]);
    w.last().h.message(logsNote(101, SLOT + 1n));
    w.last().h.message(logsNote(102, SLOT + 2n));
    assert.equal(w.client.stats().logs.late, 2);
    assert.equal(w.count('chain-ws-unknown-sub'), 0, 'silently');
    assert.deepEqual(w.client.drainLogs(10).map((x) => x.slot), [SLOT], 'only the one before the shed');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    beat(w, 30, SLOT + 6n);
    assert.equal(w.count('chain-ws-logs-shed'), 1, 'one event while it lasts');
    assert.deepEqual(w.sentAfter(n), [logsUnsub(4, 101), logsUnsub(5, 102)], 'nothing more');
    assert.equal(w.client.state(), 'live');
  });

  it('the logs return 5 minutes after the last over-share reading, and any reading in between starts the 5 minutes again', () => {
    assert.equal(STREAM_RULES.logsShedMs, 300_000);
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    w.overShare = false;
    const n = w.last().sent.length;
    beat(w, 200);
    w.overShare = true;
    w.last().h.message(note(SLOT + 200n)); // the last over-share reading
    w.overShare = false;
    beat(w, 299, SLOT + 201n);
    assert.deepEqual(w.sentAfter(n), [], '299 s after it: still shed');
    assert.equal(w.count('chain-ws-logs-back'), 0);
    beat(w, 1, SLOT + 500n);
    assert.equal(w.count('chain-ws-logs-back'), 1, '300 s after it');
    assert.deepEqual(w.sentAfter(n), [logsSub(6, A), logsSub(7, B)]);
    assert.equal(w.client.stats().logs.shedding, false);
    w.last().h.message(ack(301, 6));
    w.last().h.message(ack(302, 7));
    w.last().h.message(logsNote(302, SLOT + 600n));
    assert.deepEqual(w.client.drainLogs(5).map((x) => [x.sub, x.slot]), [[1, SLOT + 600n]]);
    assert.equal(w.client.stats().logs.sheds, 1);
  });

  it('a subscription in flight when the shedding starts and never answered is no refusal, and is asked for again when the logs come back', () => {
    const w = slotLive(); // requests 2 and 3 sent, never answered
    const n = w.last().sent.length;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    beat(w, 299);
    assert.equal(w.count('chain-ws-sub-refused'), 0, 'we no longer wanted them: their silence is no refusal');
    assert.deepEqual(w.sentAfter(n), []);
    beat(w, 1, SLOT + 299n);
    assert.deepEqual(w.sentAfter(n), [logsSub(4, A), logsSub(5, B)], 'both asked for again');
  });

  it('after the return, an ack that gives an id we unsubscribed in this generation is a refusal', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    beat(w, 300);
    assert.equal(w.last().sent.at(-1), logsSub(7, B));
    w.last().h.message(ack(101, 6)); // A's old id, ended by us
    w.last().h.message(ack(302, 7));
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    assert.equal(w.client.stats().logs.active, 1);
    w.last().h.message(logsNote(101));
    assert.deepEqual(w.client.drainLogs(5), [], 'its notes stay silent');
    assert.equal(w.client.stats().logs.late, 1);
  });

  it('a subscription in flight when the shedding starts is unsubscribed when its ack comes', () => {
    const w = slotLive();
    const n = w.last().sent.length;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    assert.deepEqual(w.sentAfter(n), [], 'nothing mapped yet, nothing to unsubscribe');
    w.last().h.message(ack(101, 2));
    w.last().h.message(refusal(3)); // and a refused one needs nothing
    assert.deepEqual(w.sentAfter(n), [logsUnsub(4, 101)]);
    assert.equal(w.count('chain-ws-sub-refused'), 0, 'not a refusal: we no longer wanted it');
    w.last().h.message(logsNote(101));
    assert.equal(w.client.stats().logs.late, 1);
    assert.equal(w.client.stats().logs.active, 0);
  });

  it('an unsubscribe the node does not confirm ends the socket: an error, any answer but true, or none in 5 s', () => {
    const answers = [refusal(4), '{"jsonrpc":"2.0","result":false,"id":4}', '{"jsonrpc":"2.0","result":1,"id":4}', null];
    for (const a of answers) {
      const w = logsLive();
      w.overShare = true;
      w.last().h.message(note(SLOT));
      w.overShare = false;
      w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
      if (a !== null) {
        w.last().h.message(a);
        assert.equal(w.client.state(), 'backoff', a);
      } else {
        beat(w, 4);
        assert.equal(w.client.state(), 'live');
        w.advance(1_000);
        assert.equal(w.client.state(), 'backoff', 'no answer within 5 s');
      }
      assert.ok(w.codes().includes('chain-ws-down'));
      assert.equal(w.client.stats().logs.shedding, true, 'the shedding goes on across the reconnect');
    }
  });

  it('a reconnect while shedding: the new socket asks for no logs until the 5 minutes are over', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7, 1)); // the same slot id again, so beat()'s notes are this socket's
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    beat(w, 297, SLOT + 1n);
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    beat(w, 2, SLOT + 400n);
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.count('chain-ws-logs-back'), 1);
  });

  it('an over-share reading before the slot ack sheds too: the ack brings no logs requests until 5 minutes have passed', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    w.overShare = true;
    w.last().h.message(ack(7, 1)); // the ack itself is charged first
    w.overShare = false;
    assert.equal(w.client.state(), 'live');
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    beat(w, 299);
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    beat(w, 1, SLOT + 299n);
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
  });

  it('a stream that comes live once the 5 minutes are over asks for its logs at the ack, not a second later', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT)); // the last over-share reading
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    beat(w, 299, SLOT + 1n);
    w.last().h.closed(); // 299 s after it
    w.advance(1_000);
    w.last().h.open();
    assert.equal(w.count('chain-ws-logs-back'), 0);
    w.last().h.message(ack(8, 1)); // 300 s after it
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.count('chain-ws-logs-back'), 1);
  });

  it('an over-share reading while connecting sheds too (a message before the open is still charged)', () => {
    const w = world({ logs: [A] });
    w.client.start();
    w.overShare = true;
    w.last().h.message(note(SLOT, 99));
    w.overShare = false;
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    assert.equal(w.client.stats().logs.shedding, true);
    w.last().h.open();
    w.last().h.message(ack(7, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
  });

  it('binary data over the share sheds as well, and ends the socket', () => {
    const w = logsLive();
    w.overShare = true;
    const n = w.last().sent.length;
    w.last().h.message(new ArrayBuffer(16));
    assert.equal(w.client.stats().logs.sheds, 1);
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.sockets[0]?.sent.slice(n), [logsUnsub(4, 101), logsUnsub(5, 102)], 'sent before the socket ended');
  });

  it('an unsubscribe the socket refuses to take ends the socket', () => {
    const w = logsLive();
    w.last().sendResult = false;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.sockets[0]?.sent.at(-1), logsUnsub(4, 101), 'the second is never tried');
    assert.deepEqual(w.reports, [], 'and the message is not read on a dead socket');
    assert.deepEqual(w.client.stats().dropped, { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 }, 'not read at all');
  });

  it('a logs request that fails on a watchdog look ends the socket, and nothing of the old socket runs after it', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    beat(w, 299);
    w.last().sendResult = false; // the logs come back at the next look, and the socket takes nothing
    w.advance(1_000);
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.sockets[0]?.sent.at(-1), logsSub(6, A));
    const stalls = w.count('chain-ws-stall');
    w.advance(1_000); // the new socket is connecting
    assert.equal(w.sockets.length, 2);
    assert.deepEqual(w.last().sent, [], 'nothing sent before its open, by any old timer');
    w.advance(5_000);
    assert.equal(w.count('chain-ws-stall'), stalls, 'no old watchdog left');
  });

  it('what a generation asked for is forgotten with it: an old unsubscribe never ends the next socket, an old id is unknown there', () => {
    const w = logsLive();
    w.overShare = true;
    w.last().h.message(note(SLOT)); // unsubscribes 4 and 5 sent, never answered
    w.overShare = false;
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(7, 1));
    beat(w, 10, SLOT + 1n);
    assert.equal(w.client.state(), 'live', 'the old unsubscribes are not of this socket');
    w.last().h.message(logsNote(101));
    assert.equal(w.client.stats().logs.late, 0);
    assert.equal(w.count('chain-ws-unknown-sub'), 1, 'an id unsubscribed on the old socket is unknown on this one');
  });
});

describe('the logs and the events', () => {
  it('no address or signature reaches an event, and every event is a code and the provider only', () => {
    const w = slotLive();
    w.last().h.message(ack(101, 2));
    w.last().h.message(refusal(3));
    w.last().h.message(logsNote(101, SLOT, { sig: sig(9), logs: `["Program log: ${A}","${B}"]` }));
    w.last().h.message(logsNote(999, SLOT, { sig: sig(9) }));
    for (let i = 0; i < 5_001; i += 1) {
      w.last().h.message(logsNote(101, SLOT + BigInt(i), { sig: sig(9) }));
    }
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}');
    beat(w, 301, SLOT + 1n);
    assert.equal(w.last().sent.at(-1), logsSub(5, A), 'back, without the one refused in this generation');
    const text = JSON.stringify(w.events);
    for (const secret of [A, B, sig(9)]) {
      assert.ok(!text.includes(secret));
    }
    assert.ok(w.events.every((e) => Object.keys(e).sort().join() === 'code,provider'));
    for (const code of ['chain-ws-sub-refused', 'chain-ws-logs-full', 'chain-ws-logs-shed', 'chain-ws-logs-back', 'chain-ws-unknown-sub']) {
      assert.ok(w.codes().includes(code), code);
    }
  });

  it('the stats are frozen, the logs part too', () => {
    const w = logsLive();
    const st = w.client.stats();
    assert.ok(Object.isFrozen(st) && Object.isFrozen(st.logs));
    assert.deepEqual(st.logs, { active: 2, queued: 0, received: 0, queueFull: 0, late: 0, refused: 0, sheds: 0, shedding: false });
  });
});
