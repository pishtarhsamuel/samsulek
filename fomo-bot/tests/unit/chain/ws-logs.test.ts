// The logs subscriptions of the live block feed (docs/CHAIN_DESIGN.md s.30.5 and s.30.6, step 7h-4): at
// most 2 addresses, one logsSubscribe each, sent only after slotSubscribe's ack, the acks mapped per
// generation; a refused one (an error, a bad ack, no ack in 5 s, or a request of 4,000 bytes or more,
// review AA risk 4) turns only that one off and the slot stream stays live; notifications read exactly
// into a queue of at most 5,000 (beyond: dropped and counted); when the budget says the shared part is over
// its share, every logs subscription is unsubscribed until 5 minutes under it (review AA risk 5), late
// notifications of those ids dropped silently; logs never feed the watchdog or the slot feed; all of it
// again on every new socket. A note's generation changes whenever notes may be missing. Log lines are
// UntrustedText (review AD, security 5). A fake socket factory and hand timers drive it, as in
// ws.test.ts. Written before the logs code in src/chain/ws.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, signature, type Address, type Signature } from '../../../src/core/solana.ts';
import { untrustedText } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type LogsNote, type SocketHandle, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';

const SLOT = 385_000_000n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';

// synthetic keys and signatures from bytes (the fixture scan allows no literal addresses)
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 5;
  b[62] = n >> 8;
  b[63] = n & 255;
  return signature(base58Of(b));
};
const A = key(1);
const B = key(2);

const logsReq = (id: number, a: Address): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const unsubReq = (id: number, sub: number): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;
const ack = (sub: bigint | number | string, id: number): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const note = (slot: bigint, sub: number = 7): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":${sub}}}`;
const logsNote = (sub: number, n: number, o: { slot?: bigint; err?: string; logs?: readonly string[] } = {}): string =>
  `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${o.slot ?? SLOT}},"value":{"signature":"${sig(n)}","err":${o.err ?? 'null'},"logs":${JSON.stringify(o.logs ?? [`Program log: note ${n}`])}}},"subscription":${sub}}}`;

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
  cancelled: number;
  advance(ms: number): void;
  last(): FakeSocket;
  codes(): string[];
  count(code: string): number;
}

function world(o: { logs?: readonly Address[]; tighten?: { maxClientMessageBytes?: number } } = {}): World {
  const w = { sockets: [], events: [], reports: [], now: 1_000_000, overShare: false, cancelled: 0 } as unknown as World;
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
  return w;
}

/** Opened and slot-acknowledged (sub 7): live, with the logs requests sent. */
function live(o: Parameters<typeof world>[0] = { logs: [A, B] }): World {
  const w = world(o);
  w.client.start();
  w.last().h.open();
  w.last().h.message(ack(7, 1));
  assert.equal(w.client.state(), 'live');
  return w;
}

/** Live with both logs subscriptions acknowledged: A as sub 21 (id 2), B as sub 22 (id 3). */
function subscribed(): World {
  const w = live();
  w.last().h.message(ack(21, 2));
  w.last().h.message(ack(22, 3));
  assert.deepEqual(w.client.stats().logs.subs, ['on', 'on']);
  return w;
}

describe('the logs subscriptions: what is sent, and when (s.30.5)', () => {
  it('after the slot ack, one logsSubscribe per address, each naming one address, in order; nothing before the ack (P)', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'only slotSubscribe before its ack');
    assert.deepEqual(w.client.stats().logs.subs, ['idle', 'idle']);
    w.last().h.message(ack(7, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsReq(2, A), logsReq(3, B)]);
    assert.deepEqual(w.client.stats().logs.subs, ['pending', 'pending']);
    w.last().h.message(ack(21, 2));
    w.last().h.message(ack(22, 3));
    assert.deepEqual(w.client.stats().logs.subs, ['on', 'on']);
    assert.equal(w.count('chain-ws-sub-refused'), 0);
  });

  it('no logs, or an empty list: only slotSubscribe, as in step 7f', () => {
    for (const logs of [undefined, []]) {
      const w = live(logs === undefined ? {} : { logs });
      assert.deepEqual(w.last().sent, [SUBSCRIBE]);
      assert.deepEqual(w.client.stats().logs.subs, []);
      assert.deepEqual(w.client.drainLogs(10), []);
    }
  });

  it('at most 2 addresses, each a canonical address, no repeats: anything else is a TypeError at construction (P)', () => {
    const bad: unknown[] = [[A, B, key(3)], [A, A], ['not an address'], [`${A}x`], [7], 'one', null, {}];
    for (const logs of bad) {
      assert.throws(() => world({ logs: logs as readonly Address[] }), TypeError, JSON.stringify(logs));
    }
    assert.equal(STREAM_RULES.maxLogsSubscriptions, 2);
  });

  it('the addresses are copied once at construction: a later change of the caller\'s array changes nothing', () => {
    const list: Address[] = [A];
    const w = world({ logs: list });
    list.push(B);
    list[0] = key(9);
    w.client.start();
    w.last().h.open();
    w.last().h.message(ack(7, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsReq(2, A)]);
  });

  it('a list that grows between two reads is read once: 3 addresses are refused, however they come', () => {
    let reads = 0;
    const growing = new Proxy([A, B, key(3)], {
      get: (target, p, receiver) => (p === 'length' ? (reads++ === 0 ? 2 : 3) : Reflect.get(target, p, receiver)),
    });
    assert.throws(() => world({ logs: growing }), TypeError);
    assert.throws(() => world({ logs: new Set([A]) as unknown as readonly Address[] }), TypeError, 'a Set is not a list');
  });
});

describe('a refused logs subscription leaves the slot stream live (s.30.5)', () => {
  it('an error answer turns only that one off, with chain-ws-sub-refused; the slots keep coming (P)', () => {
    const w = live();
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal Error: Subscription refused. Node subscription limit reached"},"id":2}');
    w.last().h.message(ack(22, 3));
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.client.stats().logs.subs, ['refused', 'on']);
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    w.last().h.message(note(SLOT));
    w.last().h.message(logsNote(22, 1));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    assert.equal(w.client.drainLogs(10).length, 1);
    assert.equal(w.client.stats().dropped.malformed, 0, 'the refusal is an answer we waited for, not junk');
  });

  it('an ack without a u64 subscription id is a refusal too', () => {
    for (const bad of ['true', '-1', '"21"', '21.0', 'null', '18446744073709551616']) {
      const w = live({ logs: [A] });
      w.last().h.message(`{"jsonrpc":"2.0","result":${bad},"id":2}`);
      assert.deepEqual(w.client.stats().logs.subs, ['refused'], bad);
      assert.equal(w.client.state(), 'live');
    }
    const extra = live({ logs: [A] });
    extra.last().h.message('{"jsonrpc":"2.0","result":21,"id":2,"extra":1}');
    assert.deepEqual(extra.client.stats().logs.subs, ['refused'], 'an extra key');
    const otherId = live({ logs: [A] });
    for (const id of ['"2"', '2.0', 'null', '4']) {
      otherId.last().h.message(`{"jsonrpc":"2.0","result":21,"id":${id}}`);
    }
    assert.equal(otherId.client.stats().dropped.malformed, 4, 'an answer to an id we did not ask with is junk');
    assert.deepEqual(otherId.client.stats().logs.subs, ['pending'], 'and answers nothing');
  });

  it('an ack naming an id already mapped in this generation is refused (the slot one, or the other logs one)', () => {
    const w = live();
    w.last().h.message(ack(7, 2)); // the slot subscription's id
    w.last().h.message(ack(22, 3));
    assert.deepEqual(w.client.stats().logs.subs, ['refused', 'on']);
    const v = live();
    v.last().h.message(ack(21, 2));
    v.last().h.message(ack(21, 3));
    assert.deepEqual(v.client.stats().logs.subs, ['on', 'refused']);
    v.last().h.message(logsNote(21, 1));
    assert.deepEqual(v.client.drainLogs(10).map((n) => n.sub), [0], 'the id stays the first one\'s');
  });

  it('no ack within 5 s is a refusal; a late ack is unsubscribed at once and its notifications dropped silently', () => {
    const w = live();
    w.last().h.message(ack(22, 3));
    for (let i = 0; i < 4; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + BigInt(i)));
    }
    w.advance(999);
    assert.deepEqual(w.client.stats().logs.subs, ['pending', 'on']);
    w.advance(1);
    assert.deepEqual(w.client.stats().logs.subs, ['refused', 'on']);
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    assert.equal(w.client.state(), 'live');
    w.last().h.message(ack(21, 2)); // late
    assert.equal(w.last().sent.at(-1), unsubReq(4, 21));
    assert.deepEqual(w.client.stats().logs.subs, ['refused', 'on']);
    w.last().h.message(logsNote(21, 1));
    assert.equal(w.count('chain-ws-unknown-sub'), 0, 'silently');
    assert.equal(w.client.stats().dropped.late, 1);
    assert.deepEqual(w.client.drainLogs(10), []);
    w.last().h.message(ack('true', 4)); // the unsubscribe's answer
    assert.equal(w.client.stats().dropped.malformed, 0);
  });

  it('a late ack naming an id this generation already maps is not unsubscribed: that would end the other one', () => {
    const w = live();
    w.last().h.message(ack(22, 3));
    w.last().h.message(note(SLOT));
    w.advance(1_000);
    w.last().h.message(note(SLOT + 1n));
    w.advance(4_000);
    assert.deepEqual(w.client.stats().logs.subs, ['refused', 'on']);
    const sent = w.last().sent.length;
    w.last().h.message(ack(22, 2)); // A's late ack names B's id
    assert.equal(w.last().sent.length, sent, 'no logsUnsubscribe for B');
    w.last().h.message(logsNote(22, 1));
    assert.deepEqual(w.client.drainLogs(10).map((n) => n.sub), [1]);
  });

  it('a logs request of 4,000 bytes or more is never sent: only that one is off, slotSubscribe and the stream stay (review AA, risk 4) (P)', () => {
    assert.equal(STREAM_RULES.maxClientMessageBytes, 4_000);
    const size = new TextEncoder().encode(logsReq(2, A)).byteLength;
    assert.equal(size, new TextEncoder().encode(logsReq(3, B)).byteLength);
    const at = live({ logs: [A, B], tighten: { maxClientMessageBytes: size } });
    assert.deepEqual(at.last().sent, [SUBSCRIBE], 'refused at the cap ("or more")');
    assert.deepEqual(at.client.stats().logs.subs, ['refused', 'refused']);
    assert.equal(at.count('chain-ws-sub-refused'), 2);
    assert.equal(at.count('chain-our-bug'), 0, 'not the stream\'s bug: the stream stays');
    assert.equal(at.client.state(), 'live');
    at.last().h.message(note(SLOT));
    assert.deepEqual(at.reports, [['stream', SLOT]]);
    const over = live({ logs: [A], tighten: { maxClientMessageBytes: size + 1 } });
    assert.deepEqual(over.last().sent, [SUBSCRIBE, logsReq(2, A)], 'sent one byte under the cap');
  });

  it('a logs request the socket refuses ends the socket, as any failed send does', () => {
    const w = world({ logs: [A] });
    w.client.start();
    w.last().h.open();
    w.last().sendResult = false;
    w.last().h.message(ack(7, 1));
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.last().terminated);
  });
});

describe('notifications into the queue (s.30.5)', () => {
  it('a notification of a mapped subscription is queued: the address index, the generation, slot, signature, err and log lines as untrusted text (P)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(22, 1, { slot: SLOT - 3n, err: '{"InstructionError":[1,{"Custom":6001}]}', logs: ['Program log: one', 'Program log: two'] }));
    w.last().h.message(logsNote(21, 2));
    assert.equal(w.client.stats().logs.queued, 2);
    const got = w.client.drainLogs(10);
    assert.equal(got.length, 2);
    const [first, second] = got as [LogsNote, LogsNote];
    assert.equal(first.sub, 1);
    assert.equal(first.slot, SLOT - 3n);
    assert.equal(first.signature, sig(1));
    assert.deepEqual(first.err, { kind: 'instruction', index: 1, custom: 6001, name: null });
    assert.deepEqual(first.logs.map(untrustedText), ['Program log: one', 'Program log: two']);
    assert.equal(JSON.stringify(first.logs), '[{},{}]', 'no line text when printed');
    assert.equal(second.sub, 0);
    assert.equal(second.err, null);
    assert.equal(first.generation, second.generation);
    assert.ok(Object.isFrozen(got) && Object.isFrozen(first) && Object.isFrozen(first.logs));
    assert.equal(w.client.stats().logs.queued, 0);
  });

  it('an inexact notification is dropped as malformed; one of an unmapped id as an unknown subscription (P)', () => {
    const w = subscribed();
    const good = logsNote(21, 1);
    for (const bad of [
      good.replace('"jsonrpc":"2.0",', ''),
      good.replace('"subscription":21', '"subscription":21,"extra":1'),
      good.replace('"subscription":21', '"subscription":"21"'),
      good.replace('{"slot":', '{"apiVersion":"4.4.2","slot":'),
      good.replace(`"slot":${SLOT}`, `"slot":${SLOT}.0`),
      good.replace(`"signature":"${sig(1)}"`, `"signature":"${key(1)}"`),
      good.replace('"err":null', '"err":7'),
      good.replace('"logs":[', '"logs":[7,'),
      good.replace(',"logs":["Program log: note 1"]', ''),
      good.replace('"method":"logsNotification",', '"method":"logsNotification","id":2,'),
    ]) {
      w.last().h.message(bad);
    }
    assert.equal(w.client.stats().dropped.malformed, 10);
    w.last().h.message(logsNote(99, 1));
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    assert.equal(w.count('chain-ws-unknown-sub'), 1);
    w.last().h.message(logsNote(7, 1)); // the slot subscription's id on a logs notification
    assert.equal(w.client.stats().dropped.unknownSub, 2);
    w.last().h.message(note(SLOT, 21)); // a logs id on a slot notification
    assert.equal(w.client.stats().dropped.unknownSub, 3);
    w.last().h.message(note(SLOT).replace('slotNotification', 'rootNotification')); // a method we never asked for
    w.last().h.message(note(SLOT).replace('"jsonrpc":"2.0",', '"jsonrpc":"2.0","id":1,')); // a slot notification with an extra key
    assert.equal(w.client.stats().dropped.malformed, 12);
    assert.deepEqual(w.client.drainLogs(100), []);
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.state(), 'live');
  });

  it('the queue holds at most 5,000: beyond, each is dropped and counted; drained oldest first, in order (P)', () => {
    assert.equal(STREAM_RULES.logsQueueMax, 5_000);
    const w = subscribed();
    for (let i = 0; i < 5_003; i += 1) {
      w.last().h.message(logsNote(21, i));
    }
    const st = w.client.stats();
    assert.equal(st.logs.queued, 5_000);
    assert.equal(st.dropped.queueFull, 3);
    const head = w.client.drainLogs(3);
    assert.deepEqual(head.map((n) => n.signature), [sig(0), sig(1), sig(2)]);
    const rest = w.client.drainLogs(5_000);
    assert.equal(rest.length, 4_997);
    assert.equal(rest.at(-1)?.signature, sig(4_999), 'the newest ones were the dropped ones');
    assert.deepEqual(w.client.drainLogs(1), []);
  });

  it('the queue holds at most 16 MiB of notes, as charged: beyond, dropped and counted with a new generation; draining makes room (review AE) (P)', () => {
    assert.equal(STREAM_RULES.logsQueueMaxBytes, 16_777_216);
    const w = subscribed();
    // notes of exactly 16,384 bytes: 1,024 of them are exactly the budget
    const pad = 16_384 - new TextEncoder().encode(logsNote(21, 0, { logs: [''] })).byteLength;
    const big = (n: number): string => logsNote(21, n, { logs: ['x'.repeat(pad)] });
    const size = new TextEncoder().encode(big(0)).byteLength;
    assert.equal(size, 16_384);
    const fits = STREAM_RULES.logsQueueMaxBytes / size;
    assert.equal(fits, 1_024, 'the last one fills the budget exactly, and fits');
    for (let i = 0; i <= fits; i += 1) {
      w.last().h.message(big(i));
    }
    const st = w.client.stats();
    assert.equal(st.logs.queued, fits, 'the byte budget binds long before 5,000 notes');
    assert.equal(st.logs.queuedBytes, fits * size);
    assert.ok(st.logs.queuedBytes <= STREAM_RULES.logsQueueMaxBytes);
    assert.equal(st.dropped.queueFull, 1);
    const first = w.client.drainLogs(1)[0] as LogsNote;
    assert.equal(w.client.stats().logs.queuedBytes, (fits - 1) * size, 'a drained note gives its bytes back');
    w.last().h.message(big(9_999));
    assert.equal(w.client.stats().logs.queued, fits);
    const last = w.client.drainLogs(5_000).at(-1) as LogsNote;
    assert.equal(last.signature, sig(9_999));
    assert.ok(last.generation > first.generation, 'after the drop: a new generation');
    assert.deepEqual([w.client.stats().logs.queuedBytes, w.client.stats().logs.queuedLines], [0, 0]);
  });

  it('the queue holds at most 200,000 lines: notes of 1,000 lines each, 200 fit exactly and the 201st is dropped (review AE) (P)', () => {
    assert.equal(STREAM_RULES.logsQueueMaxLines, 200_000);
    const w = subscribed();
    const many = (n: number): string => logsNote(21, n, { logs: new Array<string>(1_000).fill('a') });
    for (let i = 0; i < 201; i += 1) {
      w.last().h.message(many(i));
    }
    const st = w.client.stats();
    assert.equal(st.logs.queued, 200);
    assert.equal(st.logs.queuedLines, 200_000);
    assert.ok(st.logs.queuedBytes < STREAM_RULES.logsQueueMaxBytes, 'the line budget bound first');
    assert.equal(st.dropped.queueFull, 1);
    const g = st.logs.generation;
    w.client.drainLogs(1);
    w.last().h.message(many(500));
    const notes = w.client.drainLogs(5_000);
    assert.equal(notes.at(-1)?.signature, sig(500));
    assert.equal(notes.at(-1)?.generation, g, 'the drop already moved the generation; the next note carries it');
    assert.ok((notes[0] as LogsNote).generation < g);
  });

  it('drainLogs takes a whole number from 1 to 5,000', () => {
    const w = subscribed();
    for (const bad of [0, -1, 1.5, 5_001, Number.NaN, '3']) {
      assert.throws(() => w.client.drainLogs(bad as number), TypeError, String(bad));
    }
  });

  it('a note\'s generation changes whenever notes may be missing: a drop at a full queue, an oversize or malformed message, a new socket (P)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(21, 1));
    const g0 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    w.last().h.message(logsNote(22, 2));
    assert.equal((w.client.drainLogs(1)[0] as LogsNote).generation, g0, 'nothing missed: the same');
    for (let i = 0; i < 5_001; i += 1) {
      w.last().h.message(logsNote(21, i));
    }
    const full = w.client.drainLogs(5_000);
    assert.ok(full.every((n) => n.generation === g0), 'the ones queued before the drop keep theirs');
    w.last().h.message(logsNote(21, 9));
    const g1 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    assert.ok(g1 > g0, 'after a drop at a full queue');
    w.last().h.message(`${logsNote(21, 10)}${' '.repeat(65_537)}`);
    w.last().h.message(logsNote(21, 11));
    const g2 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    assert.ok(g2 > g1, 'after an oversize message');
    w.last().h.message('not json');
    w.last().h.message(logsNote(21, 12));
    const g3 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    assert.ok(g3 > g2, 'after a malformed one');
    w.last().h.message(logsNote(99, 13)); // not ours: nothing of ours is missing
    w.last().h.message(logsNote(21, 14));
    assert.equal((w.client.drainLogs(1)[0] as LogsNote).generation, g3);
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    w.last().h.message(ack(31, 2));
    w.last().h.message(logsNote(31, 15));
    const g4 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    assert.ok(g4 > g3, 'a new socket');
    assert.equal(w.client.stats().logs.generation, g4, 'the stats show the current one');
  });
});

describe('logs never feed the watchdog or the slot feed (s.30.5)', () => {
  it('only logs notifications for 5 s is a stall; none of them is reported as a slot (P)', () => {
    const w = subscribed();
    w.last().h.message(note(SLOT));
    for (let i = 0; i < 10; i += 1) {
      w.advance(500);
      w.last().h.message(logsNote(21, i, { slot: SLOT + 10n + BigInt(i) }));
    }
    assert.equal(w.client.state(), 'backoff', 'the watchdog saw no slotNotification for 5 s');
    assert.ok(w.codes().includes('chain-ws-stall'));
    assert.deepEqual(w.reports, [['stream', SLOT]], 'a transaction\'s slot is not the tip');
    assert.equal(w.client.stats().lastSlotAtMs, 1_000_000);
  });
});

describe('shedding the logs when the stream is over its share (review AA, risk 5)', () => {
  it('over its share: one chain-ws-logs-shed, every logs subscription unsubscribed, late ones dropped silently; the slots stay (P)', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    assert.deepEqual(w.last().sent.slice(-2), [unsubReq(4, 21), unsubReq(5, 22)]);
    assert.deepEqual(w.client.stats().logs.subs, ['shed', 'shed']);
    assert.equal(w.client.stats().logs.shedding, true);
    assert.deepEqual(w.reports, [['stream', SLOT]], 'the message that tipped it over still counts');
    w.last().h.message(logsNote(21, 1));
    w.last().h.message(logsNote(22, 2));
    assert.equal(w.count('chain-ws-unknown-sub'), 0);
    assert.equal(w.client.stats().dropped.late, 2);
    assert.deepEqual(w.client.drainLogs(10), []);
    const sent = w.last().sent.length;
    w.last().h.message(ack('true', 4));
    w.last().h.message(ack(23, 5)); // an unsubscribe answered with an id: read as nothing, not as an ack
    assert.equal(w.client.stats().dropped.malformed, 0, 'the unsubscribe answers are ours');
    assert.equal(w.last().sent.length, sent, 'and nothing is sent for them');
    w.last().h.message(note(SLOT + 1n));
    assert.equal(w.count('chain-ws-logs-shed'), 1, 'one event per shedding');
    assert.equal(w.client.state(), 'live');
  });

  it('back only after 5 minutes under the share: each over-share message starts the 5 minutes again; then subscribed anew (P)', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    const tick = (seconds: number, start: bigint): void => {
      for (let i = 0; i < seconds; i += 1) {
        w.advance(1_000);
        w.last().h.message(note(start + BigInt(i)));
      }
    };
    tick(200, SLOT + 1n);
    w.overShare = true;
    w.last().h.message(note(SLOT + 300n)); // over again at 200 s: the 5 minutes start again
    w.overShare = false;
    tick(299, SLOT + 301n);
    assert.equal(w.client.stats().logs.shedding, true, '299 s under the share is not enough');
    assert.equal(w.last().sent.length, 5, 'nothing sent since the two unsubscribes');
    tick(1, SLOT + 700n);
    assert.equal(w.client.stats().logs.shedding, false);
    assert.deepEqual(w.last().sent.slice(-2), [logsReq(6, A), logsReq(7, B)], 'subscribed anew, with new request ids');
    assert.deepEqual(w.client.stats().logs.subs, ['pending', 'pending']);
    w.last().h.message(ack(41, 6));
    w.last().h.message(ack(42, 7));
    w.last().h.message(logsNote(21, 1)); // an old id: still late, still silent
    assert.equal(w.count('chain-ws-unknown-sub'), 0);
    w.last().h.message(logsNote(41, 2));
    const got = w.client.drainLogs(10);
    assert.deepEqual(got.map((n) => n.signature), [sig(2)]);
    assert.equal(w.count('chain-ws-logs-shed'), 1, 'the second over-share message came while shedding');
  });

  it('a note after the return has a new generation (the gap shows)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(21, 1));
    const g0 = (w.client.drainLogs(1)[0] as LogsNote).generation;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    for (let i = 0; i < 300; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + 1n + BigInt(i)));
    }
    w.last().h.message(ack(41, 6));
    w.last().h.message(logsNote(41, 2));
    assert.ok((w.client.drainLogs(1)[0] as LogsNote).generation > g0);
  });

  it('shed while an ack is pending: the late ack is unsubscribed, never mapped', () => {
    const w = live();
    w.last().h.message(ack(21, 2));
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    assert.deepEqual(w.last().sent.slice(-1), [unsubReq(4, 21)]);
    w.last().h.message(ack(22, 3)); // B's ack, after the shedding began
    assert.deepEqual(w.last().sent.slice(-1), [unsubReq(5, 22)]);
    assert.deepEqual(w.client.stats().logs.subs, ['shed', 'shed']);
    w.last().h.message(logsNote(22, 1));
    assert.deepEqual(w.client.drainLogs(10), []);
    assert.equal(w.client.stats().dropped.late, 1);
    w.advance(5_000);
    assert.equal(w.count('chain-ws-sub-refused'), 0, 'no ack timeout for a request the shedding already answered');
  });

  it('a new socket while shedding subscribes no logs until the 5 minutes are up; then it does', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'no logs while shedding');
    assert.deepEqual(w.client.stats().logs.subs, ['shed', 'shed']);
    for (let i = 0; i < 299; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + 1n + BigInt(i), 8));
    }
    assert.deepEqual(w.last().sent.slice(-2), [logsReq(2, A), logsReq(3, B)], 'back 5 minutes after the last over-share message');
    w.last().h.message(logsNote(21, 1)); // the id shed on the old socket means nothing on this one
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    assert.equal(w.client.stats().dropped.late, 0);
    w.last().h.message(ack('true', 4)); // the old socket's unsubscribe ids mean nothing either
    w.last().h.message(ack('true', 5));
    assert.equal(w.client.stats().dropped.malformed, 2);
  });

  it('a socket that comes up after the 5 minutes subscribes at once', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    w.last().h.closed();
    w.advance(300_000); // backing off and reconnecting the whole time, never live
    while (w.client.state() !== 'connecting') {
      w.advance(100);
    }
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsReq(2, A), logsReq(3, B)]);
    assert.equal(w.client.stats().logs.shedding, false);
  });

  it('an unsubscribe the socket refuses ends the socket; the message that tipped it over is not used; the shedding stands', () => {
    const w = subscribed();
    w.last().sendResult = false;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.last().terminated);
    assert.deepEqual(w.reports, [], 'the socket is gone: its message is not reported');
    assert.equal(w.client.stats().logs.shedding, true);
    assert.deepEqual(w.client.stats().logs.subs, ['shed', 'shed']);
    w.overShare = false;
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'the next socket waits out the 5 minutes');
  });

  it('no logs configured: over the share only counts, as in step 7f', () => {
    const w = live({});
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.count('chain-ws-logs-shed'), 0);
    assert.equal(w.client.stats().overShare, 1);
    assert.equal(w.client.stats().logs.shedding, false);
  });
});

describe('every new socket subscribes again (s.30.5)', () => {
  it('after a close: slotSubscribe, its ack, then both logs requests with this generation\'s ids; the old ids are unknown (P)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(21, 1));
    w.last().h.closed();
    assert.deepEqual(w.client.stats().logs.subs, ['idle', 'idle'], 'no socket asks for logs while backing off');
    w.advance(1_000);
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    assert.deepEqual(w.client.stats().logs.subs, ['idle', 'idle']);
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsReq(2, A), logsReq(3, B)]);
    w.last().h.message(ack(31, 2));
    w.last().h.message(ack(32, 3));
    w.last().h.message(logsNote(21, 2)); // the old generation's id
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    w.last().h.message(logsNote(32, 3));
    const got = w.client.drainLogs(10);
    assert.deepEqual(got.map((n) => [n.sub, n.signature]), [[0, sig(1)], [1, sig(3)]], 'the note queued before the close is kept');
  });

  it('a refused one is asked again on the next socket', () => {
    const w = live({ logs: [A] });
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid Request"},"id":2}');
    assert.deepEqual(w.client.stats().logs.subs, ['refused']);
    w.last().h.error();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsReq(2, A)]);
  });

  it('a late answer of an older socket changes nothing on the new one', () => {
    const w = live();
    const old = w.last();
    old.h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8, 1));
    old.h.message(ack(21, 2));
    old.h.message(logsNote(21, 1));
    assert.deepEqual(w.client.stats().logs.subs, ['pending', 'pending']);
    assert.deepEqual(w.client.drainLogs(10), []);
  });
});

describe('events, timers and stop', () => {
  it('events carry codes only: no address, signature or line', () => {
    const w = subscribed();
    w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"x"},"id":9}');
    w.overShare = true;
    w.last().h.message(logsNote(21, 1));
    w.last().h.message(logsNote(99, 2));
    for (const e of w.events) {
      assert.deepEqual(Object.keys(e).sort(), ['code', 'provider']);
      assert.ok(Object.isFrozen(e));
    }
    const text = JSON.stringify(w.events);
    assert.ok(!text.includes(A) && !text.includes(B) && !text.includes(sig(1)) && !text.includes('Program log'));
  });

  it('a long live run keeps only the timers it needs: the fired ones are forgotten', () => {
    const w = subscribed();
    for (let i = 0; i < 3_600; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + BigInt(i)));
    }
    const before = w.cancelled;
    w.client.stop();
    assert.ok(w.cancelled - before <= 3, `stop cancelled ${w.cancelled - before} timers: only the live ones, not every watchdog tick`);
  });

  it('after stop nothing is sent or queued; what was queued can still be drained', () => {
    const w = subscribed();
    w.last().h.message(logsNote(21, 1));
    const s = w.last();
    const sent = s.sent.length;
    w.client.stop();
    s.h.message(logsNote(21, 2));
    w.overShare = true;
    s.h.message(note(SLOT));
    w.advance(600_000);
    assert.equal(s.sent.length, sent);
    assert.deepEqual(w.client.drainLogs(10).map((n) => n.signature), [sig(1)]);
    assert.deepEqual(w.client.stats().logs.subs, ['idle', 'idle'], 'nothing asks for logs any more');
  });

  it('the stats are frozen, the subs list too', () => {
    const w = subscribed();
    const st = w.client.stats();
    assert.ok(Object.isFrozen(st.logs) && Object.isFrozen(st.logs.subs) && Object.isFrozen(st.dropped));
    assert.deepEqual(Object.keys(st.logs).sort(), ['generation', 'queued', 'queuedBytes', 'queuedLines', 'shedding', 'subs']);
  });

  it('the rules are as designed', () => {
    assert.equal(STREAM_RULES.logsShedMs, 300_000);
    assert.equal(STREAM_RULES.logsQueueMax, 5_000);
    assert.equal(STREAM_RULES.logsQueueMaxBytes, 16_777_216);
    assert.equal(STREAM_RULES.logsQueueMaxLines, 200_000);
    assert.equal(STREAM_RULES.maxLogsSubscriptions, 2);
  });
});
