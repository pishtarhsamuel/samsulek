// The logs subscriptions of the live block feed (docs/CHAIN_DESIGN.md s.30.5 and the 7h-4 row of s.30.6):
// after slotSubscribe's ack, one logsSubscribe per address (at most 2, one address each), acks mapped per
// generation; a refused one (an error answer, or a request of 4,000 bytes or more: review AA, risk 4)
// turns only that one off and the slot stream stays; notifications read exactly into a queue of at most
// 5,000, their lines untrusted text (review AD, security 5); they never feed the watchdog or the slot
// feed; over the shared share every logs subscription is unsubscribed, late notifications of those ids
// dropped silently, until 5 minutes under it (review AA, risk 5); resubscription on reconnect. A fake
// socket factory and hand timers drive it, as ws.test.ts does. Written before the code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, signature, type Address, type Signature } from '../../../src/core/solana.ts';
import { untrustedText, type UntrustedText } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type LogsNote, type SocketHandle, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';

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
  b[63] = n;
  return signature(base58Of(b));
};
const A = key(1);
const B = key(2);
/** The shortest address: 32 zero bytes are 32 characters (the system program). */
const SHORT = address(base58Of(new Uint8Array(32)));

const SLOT = 385_000_000n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const ack = (sub: bigint | number = 7, id: number | bigint = 1): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const refusal = (id: number): string => `{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid Request: Only 1 address supported"},"id":${id}}`;
const note = (slot: bigint, sub: bigint | number = 7): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":${sub}}}`;
const logsSub = (id: number, a: string): string => `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const logsUnsub = (id: number, sub: bigint | number): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;

interface LogsSpec {
  readonly slot?: string;
  readonly signature?: string;
  readonly err?: string;
  readonly logs?: string;
  readonly context?: string;
  readonly value?: string;
}

/** A logsNotification in the recorded shape (VERIFIED_FACTS s.9); each part can be replaced by raw JSON. */
const logsNote = (sub: bigint | number, s: LogsSpec = {}): string => {
  const context = s.context ?? `{"slot":${s.slot ?? String(SLOT)}}`;
  const value = s.value ?? `{"signature":${s.signature ?? `"${sig(1)}"`},"err":${s.err ?? 'null'},"logs":${s.logs ?? '["Program log: one","Program log: two"]'}}`;
  return `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":${context},"value":${value}},"subscription":${sub}}}`;
};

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
  reports: bigint[];
  now: number;
  overShare: boolean;
  advance(ms: number): void;
  last(): FakeSocket;
  codes(): string[];
  count(code: string): number;
}

interface Options {
  readonly logs?: readonly Address[];
  readonly tighten?: { maxClientMessageBytes?: number };
}

function world(o: Options = {}): World {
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
    slots: { report: (_channel, slot) => w.reports.push(slot as bigint) },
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

/** Started, opened and the slot subscription acknowledged (id 7): live, the logs requests sent. */
function live(o: Options = { logs: [A, B] }): World {
  const w = world(o);
  w.client.start();
  w.last().h.open();
  w.last().h.message(ack(7));
  assert.equal(w.client.state(), 'live');
  return w;
}

/** Live, with A's subscription acknowledged as 70 and B's as 80. */
function subscribed(): World {
  const w = live();
  w.last().h.message(ack(70, 2));
  w.last().h.message(ack(80, 3));
  assert.equal(w.client.stats().logs.subscribed, 2);
  return w;
}

describe('subscribing', () => {
  it('sends one logsSubscribe per address, one address each, only after the slot ack (P)', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'slotSubscribe first, alone until its ack');
    w.last().h.message(ack(7));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    assert.equal(w.client.stats().logs.subscribed, 0, 'nothing mapped before the acks');
    w.last().h.message(ack(70, 2));
    w.last().h.message(ack(80, 3));
    assert.equal(w.client.stats().logs.subscribed, 2);
    assert.equal(w.client.stats().dropped.malformed, 0, 'the acks are ours');
    const none = live({});
    assert.deepEqual(none.last().sent, [SUBSCRIBE], 'no logs addresses: only slotSubscribe');
    const empty = live({ logs: [] });
    assert.deepEqual(empty.last().sent, [SUBSCRIBE]);
    const one = live({ logs: [B] });
    assert.deepEqual(one.last().sent, [SUBSCRIBE, logsSub(2, B)]);
  });

  it('refuses more than 2 addresses, a text that is not an address, a repeated one or a list that is not one (P)', () => {
    assert.equal(STREAM_RULES.maxLogsSubscriptions, 2);
    for (const bad of [[A, B, key(3)], ['not an address'], [`${A} `], [A, A], 'x', null, [7]] as unknown[]) {
      assert.throws(() => world({ logs: bad as readonly Address[] }), TypeError, String(bad));
    }
    const list = [A, B];
    const w = world({ logs: list });
    list[0] = key(9); // the caller's array changed later changes nothing
    w.client.start();
    w.last().h.open();
    w.last().h.message(ack(7));
    assert.deepEqual(w.last().sent.slice(1), [logsSub(2, A), logsSub(3, B)]);
  });

  it('a refused logs subscription turns only that one off: the slot stream and the other stay live (P)', () => {
    const w = live();
    w.last().h.message(refusal(2));
    assert.equal(w.client.state(), 'live');
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    assert.equal(w.client.stats().logs.refused, 1);
    w.last().h.message(ack(80, 3));
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [SLOT], 'slots still reported');
    w.last().h.message(logsNote(80));
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.sub), [1], "B's subscription works");
    w.last().h.message(ack(70, 2)); // a late ack of the refused request: no longer ours
    assert.equal(w.client.stats().dropped.malformed, 1);
    assert.equal(w.client.stats().logs.subscribed, 1);
    w.last().h.message(logsNote(70));
    assert.equal(w.client.stats().dropped.unknownSub, 1, 'never mapped');
    assert.deepEqual(w.client.drainLogs(5), []);
  });

  it('an answer that is not a subscription id is a refusal too: no result, a negative, past u64, or an id already in use (P)', () => {
    for (const [what, answer] of [
      ['true', '{"jsonrpc":"2.0","result":true,"id":2}'],
      ['negative', ack(-70, 2)],
      ['past u64', ack((1n << 64n), 2)],
      ['a float', '{"jsonrpc":"2.0","result":70.0,"id":2}'],
      ['the slot subscription', ack(7, 2)],
      ['extra key', '{"jsonrpc":"2.0","result":70,"id":2,"x":1}'],
    ] as const) {
      const w = live();
      w.last().h.message(ack(80, 3));
      w.last().h.message(answer);
      assert.equal(w.client.state(), 'live', what);
      assert.equal(w.client.stats().logs.refused, 1, what);
      assert.equal(w.client.stats().logs.subscribed, 1, what);
    }
    const same = live(); // the second ack names the id the first one got
    same.last().h.message(ack(70, 2));
    same.last().h.message(ack(70, 3));
    assert.equal(same.client.stats().logs.refused, 1);
    same.last().h.message(logsNote(70));
    assert.deepEqual(same.client.drainLogs(5).map((n) => n.sub), [0], 'the id stays with the first');
    const max = live();
    max.last().h.message(ack((1n << 64n) - 1n, 2));
    assert.equal(max.client.stats().logs.subscribed, 1, 'u64 max is an id');
  });

  it('a logs request of 4,000 bytes or more is never sent: only that one is off, slotSubscribe and the stream stay (review AA, risk 4) (P)', () => {
    const long = logsSub(2, A);
    const short = logsSub(2, SHORT);
    assert.ok(short.length < long.length);
    const w = live({ logs: [A, SHORT], tighten: { maxClientMessageBytes: long.length } });
    assert.deepEqual(w.last().sent, [SUBSCRIBE, short], "A's request is refused at the cap ('or more'); the next one takes id 2");
    assert.equal(w.client.state(), 'live');
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    assert.equal(w.count('chain-our-bug'), 0, 'not our-bug: the app reads that as the stream stopped');
    assert.equal(w.client.stats().logs.refused, 1);
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [SLOT]);
    w.last().h.closed(); // it is never sent again, nor reported again
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, short]);
    assert.equal(w.count('chain-ws-sub-refused'), 1);
    const edge = live({ logs: [A], tighten: { maxClientMessageBytes: long.length + 1 } });
    assert.deepEqual(edge.last().sent, [SUBSCRIBE, long], 'one byte under the cap: sent');
    assert.equal(STREAM_RULES.maxClientMessageBytes, 4_000);
  });

  it('a logs request the socket refuses ends the socket, as any failed send', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    w.last().sendResult = false;
    w.last().h.message(ack(7));
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.sockets[0]?.sent, [SUBSCRIBE, logsSub(2, A)], 'nothing more after the refused one');
    w.advance(6_000); // no watchdog of the ended socket is left behind
    assert.equal(w.count('chain-ws-stall'), 0);
    assert.equal(w.count('chain-ws-down'), 1);
  });
});

describe('notifications', () => {
  it('a notification of our subscription is queued exactly: address index, generation, slot, signature, error and untrusted lines (P)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(70));
    w.last().h.message(logsNote(80, { slot: String(SLOT + 1n), signature: `"${sig(2)}"`, err: '{"InstructionError":[2,{"Custom":6001}]}', logs: '[]' }));
    w.last().h.message(logsNote(70, { err: '"InvalidAccountForFee"' }));
    const notes = w.client.drainLogs(10);
    assert.equal(notes.length, 3);
    const [first, second, third] = notes as [LogsNote, LogsNote, LogsNote];
    assert.deepEqual([first.sub, first.generation, first.slot, first.signature, first.err], [0, 1, SLOT, sig(1), null]);
    assert.deepEqual(first.logs.map(untrustedText), ['Program log: one', 'Program log: two']);
    assert.deepEqual([second.sub, second.slot, second.signature, second.err, second.logs], [1, SLOT + 1n, sig(2), { kind: 'instruction', index: 2, custom: 6_001, name: null }, []]);
    assert.deepEqual(third.err, { kind: 'unit', name: 'InvalidAccountForFee' });
    assert.ok(Object.isFrozen(notes) && notes.every((n) => Object.isFrozen(n) && Object.isFrozen(n.logs)));
    assert.equal(JSON.stringify(first.logs), '[{},{}]', 'log lines are untrusted text: they print as nothing (review AD, security 5)');
    // @ts-expect-error: untrusted text is not a string, so no event or log writer takes it by type
    const asText: string = first.logs[0] as UntrustedText;
    assert.equal(typeof asText, 'object');
    assert.equal(w.client.stats().logs.received, 3);
    assert.deepEqual(w.client.drainLogs(10), [], 'drained');
  });

  it('a notification not exactly in the recorded shape is dropped and counted, never queued (P)', () => {
    const w = subscribed();
    const good = logsNote(70);
    const bad = [
      good.replace('"jsonrpc":"2.0",', ''),
      good.replace('"jsonrpc":"2.0"', '"jsonrpc":"1.0"'),
      good.replace('"subscription":70', '"subscription":70,"x":1'),
      good.replace('"subscription":70', '"subscription":"70"'),
      good.replace('{"jsonrpc"', '{"x":1,"jsonrpc"'),
      logsNote(70, { context: `{"slot":${SLOT},"apiVersion":"4.4.2"}` }),
      logsNote(70, { context: '{}' }),
      logsNote(70, { slot: `${SLOT}.0` }),
      logsNote(70, { slot: `"${SLOT}"` }),
      logsNote(70, { slot: '-1' }),
      logsNote(70, { slot: String(1n << 63n) }),
      logsNote(70, { value: `{"signature":"${sig(1)}","err":null,"logs":[],"x":1}` }),
      logsNote(70, { value: `{"signature":"${sig(1)}","err":null}` }),
      logsNote(70, { signature: `"${A}"` }), // 32 bytes: an address, not a signature
      logsNote(70, { signature: 'null' }),
      logsNote(70, { err: '{"InstructionError":[256,"InvalidArgument"]}' }),
      logsNote(70, { err: '7' }),
      logsNote(70, { logs: 'null' }),
      logsNote(70, { logs: '["one",2]' }),
      logsNote(70, { logs: '"one"' }),
      good.replace('"result":{', '"result":{"x":1,'),
      good.replace('"params":{', '"params":[').replace(/}}$/, ']}'),
    ];
    for (const text of bad) {
      w.last().h.message(text);
    }
    assert.equal(w.client.stats().dropped.malformed, bad.length);
    assert.deepEqual(w.client.drainLogs(50), []);
    assert.equal(w.client.stats().logs.received, 0);
    w.last().h.message(good);
    assert.equal(w.client.drainLogs(50).length, 1, 'the good one');
  });

  it('a notification of an id this generation did not map is an unknown subscription', () => {
    const w = subscribed();
    w.last().h.message(logsNote(12_345));
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    assert.equal(w.count('chain-ws-unknown-sub'), 1);
    assert.deepEqual(w.client.drainLogs(5), []);
  });

  it('the queue holds at most 5,000: beyond, notifications are dropped and counted; drained oldest first (P)', () => {
    assert.equal(STREAM_RULES.logsQueueMax, 5_000);
    const w = subscribed();
    for (let i = 0; i < 5_001; i += 1) {
      w.last().h.message(logsNote(70, { slot: String(SLOT + BigInt(i)) }));
    }
    assert.equal(w.client.stats().logs.queued, 5_000);
    assert.equal(w.client.stats().logs.queueFull, 1);
    assert.equal(w.client.stats().logs.received, 5_000);
    const head = w.client.drainLogs(2);
    assert.deepEqual(head.map((n) => n.slot), [SLOT, SLOT + 1n], 'oldest first');
    w.last().h.message(logsNote(70, { slot: '1' }));
    assert.equal(w.client.stats().logs.queued, 4_999, 'room again');
    const rest = w.client.drainLogs(5_000);
    assert.equal(rest.length, 4_999);
    assert.equal(rest.at(-2)?.slot, SLOT + 4_999n, 'the 5,001st was the one dropped');
    assert.equal(rest.at(-1)?.slot, 1n);
    for (const bad of [0, -1, 1.5, 5_001, Number.NaN, '3']) {
      assert.throws(() => w.client.drainLogs(bad as number), TypeError, String(bad));
    }
  });

  it('logs never feed the watchdog or the slot feed: a stream of only logs notifications stalls (P)', () => {
    const w = subscribed();
    w.last().h.message(note(SLOT)); // the last real beat
    for (let i = 0; i < 12; i += 1) {
      w.advance(450);
      w.last().h.message(logsNote(70, { slot: String(SLOT + 10n) }));
    }
    assert.equal(w.client.state(), 'backoff', 'a stall 5 s after the last slotNotification');
    assert.equal(w.count('chain-ws-stall'), 1);
    assert.deepEqual(w.reports, [SLOT], 'no logs slot reported');
    assert.ok(w.client.stats().logs.received >= 10);
    const lastSlot = subscribed();
    lastSlot.last().h.message(note(SLOT));
    const at = lastSlot.client.stats().lastSlotAtMs;
    lastSlot.advance(100);
    lastSlot.last().h.message(logsNote(70));
    assert.equal(lastSlot.client.stats().lastSlotAtMs, at);
  });

  it('a notification names its own kind of subscription: a slot one on a logs id, or a logs one on the slot id, is unknown (P)', () => {
    const w = subscribed();
    w.last().h.message(note(SLOT, 70));
    w.last().h.message(logsNote(7));
    assert.deepEqual(w.reports, []);
    assert.deepEqual(w.client.drainLogs(5), []);
    assert.equal(w.client.stats().dropped.unknownSub, 2);
  });
});

describe('shedding over the shared share (review AA, risk 5)', () => {
  it('over the share: every logs subscription is unsubscribed, once, with one event; late ones are dropped silently (P)', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 70), logsUnsub(5, 80)]);
    assert.equal(w.count('chain-ws-logs-shed'), 1);
    assert.equal(w.client.stats().logs.shedding, true);
    assert.equal(w.client.stats().logs.subscribed, 0);
    assert.deepEqual(w.reports, [SLOT], 'the slot stream goes on');
    w.last().h.message(logsNote(70)); // late notifications of the shed ids
    w.last().h.message(logsNote(80));
    assert.deepEqual(w.client.drainLogs(5), []);
    assert.equal(w.client.stats().logs.late, 2);
    assert.equal(w.client.stats().dropped.unknownSub, 0, 'silently: no unknown-subscription count');
    assert.equal(w.count('chain-ws-unknown-sub'), 0);
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // the unsubscribe answers
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":5}');
    assert.equal(w.client.stats().dropped.malformed, 0, 'ours');
    w.last().h.message(note(SLOT + 1n)); // still over: nothing more
    assert.equal(w.last().sent.length, 5);
    assert.equal(w.count('chain-ws-logs-shed'), 1);
  });

  it('back after 5 minutes under the share: subscribed again with new ids, one event (P)', () => {
    assert.equal(STREAM_RULES.logsResumeAfterMs, 300_000);
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    let s = SLOT;
    const beat = (ms: number): void => {
      // a slot every second keeps it live; each message is charged
      for (let left = ms; left > 0; left -= 1_000) {
        w.advance(Math.min(1_000, left));
        s += 1n;
        w.last().h.message(note(s));
      }
    };
    beat(120_000);
    w.overShare = true; // over again: the 5 minutes start again from here
    w.last().h.message(note(s));
    w.overShare = false;
    beat(299_000);
    assert.equal(w.client.stats().logs.shedding, true, '299 s under');
    assert.equal(w.last().sent.length, 5);
    beat(1_000);
    assert.equal(w.client.stats().logs.shedding, false, '300 s under');
    assert.equal(w.count('chain-ws-logs-resumed'), 1);
    assert.deepEqual(w.last().sent.slice(5), [logsSub(6, A), logsSub(7, B)]);
    w.last().h.message(ack(90, 6));
    w.last().h.message(ack(80, 7)); // a shed id given again: not one we can tell apart, refused
    assert.equal(w.client.stats().logs.refused, 1);
    w.last().h.message(logsNote(90));
    w.last().h.message(logsNote(70)); // a shed id stays shed
    w.last().h.message(logsNote(80));
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.sub), [0]);
    assert.equal(w.client.stats().logs.late, 2);
    assert.equal(w.client.stats().logs.subscribed, 1);
  });

  it('a request still waiting for its ack when the logs come back is not asked for again; a refused one stays off until the next connection (P)', () => {
    const w = live();
    w.last().h.message(ack(80, 3)); // B held; A's ack (id 2) has not come
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.overShare = false;
    for (let i = 1; i <= 300; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + BigInt(i)));
    }
    assert.equal(w.client.stats().logs.shedding, false);
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 80), logsSub(5, B)], 'only B: A is still waiting');
    w.last().h.message(ack(70, 2)); // A's ack at last, after the return: held
    w.last().h.message(refusal(5)); // B refused this time
    assert.equal(w.client.stats().logs.subscribed, 1);
    w.overShare = true; // shed and back again: A once more, B stays off on this connection
    w.last().h.message(note(SLOT + 301n));
    w.overShare = false;
    for (let i = 302; i <= 601; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + BigInt(i)));
    }
    assert.deepEqual(w.last().sent.slice(5), [logsUnsub(6, 70), logsSub(7, A)]);
    w.last().h.closed(); // on the next connection both are asked for again
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
  });

  it('a subscription still waiting for its ack when shedding starts is unsubscribed when the ack comes (P)', () => {
    const w = live();
    w.last().h.message(ack(70, 2));
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.last().sent.slice(3), [logsUnsub(4, 70)]);
    w.last().h.message(ack(80, 3)); // B's ack, late
    assert.deepEqual(w.last().sent.slice(4), [logsUnsub(5, 80)]);
    assert.equal(w.client.stats().logs.subscribed, 0);
    w.last().h.message(logsNote(80));
    assert.equal(w.client.stats().logs.late, 1);
    assert.deepEqual(w.client.drainLogs(5), []);
    w.overShare = false; // back: both asked for again, B too
    for (let i = 1; i <= 300; i += 1) {
      w.advance(1_000);
      w.last().h.message(note(SLOT + BigInt(i)));
    }
    assert.deepEqual(w.last().sent.slice(5), [logsSub(6, A), logsSub(7, B)]);
  });

  it('shedding outlives a reconnect: no logs requests on the new socket until 5 minutes under the share (P)', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    w.overShare = false;
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'still shedding');
    w.last().h.message('{"jsonrpc":"2.0","result":true,"id":4}'); // the old socket's unsubscribe answer: not this one's
    assert.equal(w.client.stats().dropped.malformed, 1);
    let s = SLOT;
    for (let i = 0; i < 300; i += 1) {
      w.advance(1_000);
      s += 1n;
      w.last().h.message(note(s, 8));
    }
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)], 'back on the live socket');
    w.last().h.message(logsNote(70)); // the old socket's shed id is unknown here, not late
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    assert.equal(w.client.stats().logs.late, 0);
  });

  it('over the share before the slot ack: no logs request at all when it goes live', () => {
    const w = world({ logs: [A, B] });
    w.client.start();
    w.last().h.open();
    w.overShare = true;
    w.last().h.message(ack(7));
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    assert.equal(w.count('chain-ws-logs-shed'), 1);
  });

  it('back while not live: the requests wait for the next ack', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(note(SLOT));
    w.last().h.closed();
    w.advance(300_000);
    w.last().h.open(); // the new socket's first message, 5 minutes later and under the share
    w.overShare = false;
    w.last().h.message(note(SLOT, 99)); // before its ack: unknown, but charged under the share
    assert.equal(w.client.stats().logs.shedding, false);
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'not live yet');
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
  });

  it('a failed unsubscribe or resubscribe send ends the socket; an unsubscribe answer that is not true is counted', () => {
    const w = subscribed();
    w.last().sendResult = false;
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.sockets[0]?.sent.slice(3), [logsUnsub(4, 70)], 'nothing after the refused send');
    assert.deepEqual(w.reports, [], 'and the message that brought it is not read: its socket has ended');
    const r = subscribed();
    r.overShare = true;
    r.last().h.message(note(SLOT));
    r.last().h.message('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid subscription id."},"id":4}');
    assert.equal(r.client.stats().dropped.malformed, 1);
    assert.equal(r.client.state(), 'live');
    r.overShare = false;
    for (let i = 1; i < 300; i += 1) {
      r.advance(1_000); // a slot every second keeps the watchdog fed
      r.last().h.message(note(SLOT + BigInt(i)));
    }
    assert.equal(r.client.stats().logs.shedding, true);
    r.last().sendResult = false;
    r.advance(1_000);
    r.last().h.message(note(SLOT + 300n));
    assert.equal(r.client.state(), 'backoff', 'the resubscribe send was refused');
    assert.deepEqual(r.sockets[0]?.sent.slice(5), [logsSub(6, A)]);
  });

  it('no logs addresses: the share is only counted, as before (no shedding, no event)', () => {
    const w = live({});
    w.overShare = true;
    w.last().h.message(note(SLOT));
    assert.equal(w.client.stats().overShare, 1);
    assert.equal(w.client.stats().logs.shedding, false);
    assert.equal(w.count('chain-ws-logs-shed'), 0);
  });

  it('binary data over the share also starts shedding, then ends the socket', () => {
    const w = subscribed();
    w.overShare = true;
    w.last().h.message(new ArrayBuffer(8));
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().logs.shedding, true);
    assert.deepEqual(w.sockets[0]?.sent.slice(3), [logsUnsub(4, 70), logsUnsub(5, 80)]);
  });
});

describe('reconnecting', () => {
  it('a new generation subscribes again with fresh ids; the old ids are unknown; the queue keeps the old notes (P)', () => {
    const w = subscribed();
    w.last().h.message(logsNote(70));
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'slotSubscribe first, again');
    w.last().h.message(ack(8));
    assert.deepEqual(w.last().sent, [SUBSCRIBE, logsSub(2, A), logsSub(3, B)]);
    w.last().h.message(ack(71, 2));
    w.last().h.message(ack(81, 3));
    w.last().h.message(logsNote(70)); // the old generation's id
    assert.equal(w.client.stats().dropped.unknownSub, 1);
    w.last().h.message(logsNote(81));
    const notes = w.client.drainLogs(5);
    assert.deepEqual(notes.map((n) => [n.sub, n.generation]), [[0, 1], [1, 3]], 'generation 2 was the backoff; 3 the new socket');
  });

  it('an old socket is dead for logs too: its acks and notifications change nothing', () => {
    const w = live();
    const old = w.last();
    old.h.closed();
    old.h.message(ack(70, 2));
    old.h.message(logsNote(70));
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack(8));
    old.h.message(ack(70, 2));
    old.h.message(logsNote(70));
    assert.equal(w.client.stats().logs.subscribed, 0);
    assert.deepEqual(w.client.drainLogs(5), []);
  });

  it('stop is final for logs too, and the queue can still be drained', () => {
    const w = subscribed();
    w.last().h.message(logsNote(70));
    const s = w.last();
    w.client.stop();
    s.h.message(logsNote(70));
    assert.equal(w.client.drainLogs(5).length, 1);
    assert.deepEqual(w.client.drainLogs(5), []);
  });

  it('the logs stats are frozen', () => {
    const st = subscribed().client.stats();
    assert.ok(Object.isFrozen(st.logs));
    assert.deepEqual(st.logs, { subscribed: 2, shedding: false, queued: 0, received: 0, queueFull: 0, refused: 0, late: 0 });
  });
});
