// The live block feed (docs/CHAIN_DESIGN.md s.7 and s.13, step 7f): one WebSocket, slotSubscribe first,
// an ack within 5 s, a slotNotification at least every 5 s while live (our watchdog: the node never
// pings), generations so a close that never fires or comes late changes nothing, resubscription with new
// ids, unknown subscriptions and malformed messages dropped and counted, an oversize message dropped,
// binary data ending the socket, every length charged to the budget, a client message of 4,000 bytes or
// more never sent, backoff from 1 s to at most 60 s with jitter, flapping counted, and stop(). A fake
// socket factory and hand timers drive it. Written before src/chain/ws.ts.
// Step 3k-10 (PHASE3_DESIGN s.24.32, P292), before its code: after 10 s live the next wait is the fast one, 250 ms to
// 1 s; every other failure counts on as before, from the last life that long.
// Step 3k-11 (s.24.33, P300), before its code: a feed the peer ended after 10 s live asks `alone` once, 10 ms later:
// exactly true starts it then; in every other case the whole wait is as long as before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address } from '../../../src/core/solana.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type SocketHandle, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';

const SLOT = 385_000_000n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const ack = (sub: bigint | number = 7, id = 1): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const note = (slot: bigint, sub: bigint | number = 7, parent = slot - 1n, root = slot - 32n): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${parent},"root":${root},"slot":${slot}},"subscription":${sub}}}`;

interface FakeSocket {
  readonly url: string;
  readonly h: SocketHandlers;
  readonly sent: string[];
  terminated: boolean;
  sendResult: boolean;
  sendThrows: boolean;
  terminateThrows: boolean;
}

interface World {
  client: StreamClient;
  sockets: FakeSocket[];
  events: ChainEvent[];
  reports: [string, unknown][];
  charged: number[];
  now: number;
  jitter: number;
  /** How often the jitter was asked. */
  jitterAsked: number;
  overShare: boolean;
  factoryThrows: boolean;
  advance(ms: number): void;
  last(): FakeSocket;
  codes(): string[];
  pending(): number;
}

/** A synthetic address (D13), for the one test here that needs a logs subscription. */
const LOGS_OF = address(base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i === 0 ? 9 : i))));

interface WorldOptions {
  readonly tighten?: { maxClientMessageBytes?: number };
  readonly throwingSink?: boolean;
  readonly logs?: boolean;
  /** Whatever it answers: only exactly true may count (P300). */
  readonly alone?: () => unknown;
}

/** Timers that fire only when the test advances the clock, in time order. */
function world(o: WorldOptions = {}): World {
  const w = { sockets: [], events: [], reports: [], charged: [], now: 1_000_000, jitter: 0, jitterAsked: 0, overShare: false, factoryThrows: false } as unknown as World;
  let timers: { at: number; fn: () => void; live: boolean }[] = [];
  const t: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      // as the real timers (core/clock.ts): whole milliseconds only (review AA, security 1)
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
  w.pending = () => timers.filter((x) => x.live).length;
  w.client = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (url: string, h: SocketHandlers): SocketHandle => {
      if (w.factoryThrows) {
        throw new Error('the factory failed');
      }
      const s: FakeSocket = { url, h, sent: [], terminated: false, sendResult: true, sendThrows: false, terminateThrows: false };
      w.sockets.push(s);
      return {
        send: (text) => {
          if (s.sendThrows) {
            throw new Error('the socket failed');
          }
          s.sent.push(text);
          return s.sendResult;
        },
        terminate: () => {
          s.terminated = true;
          if (s.terminateThrows) {
            throw new Error('already closed');
          }
        },
      };
    },
    timers: t,
    mono: { nowMs: () => w.now },
    jitter: () => {
      w.jitterAsked += 1;
      return w.jitter;
    },
    slots: { report: (channel, slot) => w.reports.push([channel, slot]) },
    budget: {
      chargeStream: (bytes) => {
        w.charged.push(bytes);
        return w.overShare;
      },
    },
    events: {
      event: (e) => {
        w.events.push(e);
        if (o.throwingSink === true) {
          throw new Error('the sink failed');
        }
      },
    },
    ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
    ...(o.logs === true ? { logs: [LOGS_OF] } : {}),
    ...(o.alone === undefined ? {} : { alone: o.alone as () => boolean }),
  });
  w.last = () => w.sockets[w.sockets.length - 1] as FakeSocket;
  w.codes = () => w.events.map((e) => e.code);
  return w;
}

/** Started, opened, subscribed and acknowledged: live. */
function live(o: Parameters<typeof world>[0] = {}): World {
  const w = world(o);
  w.client.start();
  w.last().h.open();
  w.last().h.message(ack());
  assert.equal(w.client.state(), 'live');
  return w;
}

describe('connecting and subscribing', () => {
  it('start connects to the endpoint; on open the first message is slotSubscribe; its ack makes it live', () => {
    const w = world();
    assert.equal(w.client.state(), 'idle');
    w.client.start();
    assert.equal(w.client.state(), 'connecting');
    assert.equal(w.sockets.length, 1);
    assert.equal(w.last().url, 'wss://api.mainnet-beta.solana.com/');
    assert.deepEqual(w.last().sent, []);
    w.last().h.open();
    assert.equal(w.client.state(), 'subscribing');
    assert.deepEqual(w.last().sent, [SUBSCRIBE]);
    w.last().h.message(ack(306_547_577));
    assert.equal(w.client.state(), 'live');
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-ws-up'), [{ code: 'chain-ws-up', provider: 'public-mainnet' }]);
    w.client.start(); // a second start changes nothing
    assert.equal(w.sockets.length, 1);
  });

  it('no open within 10 s, or no ack within 5 s, ends the socket and backs off', () => {
    const w = world();
    w.client.start();
    w.advance(9_999);
    assert.equal(w.client.state(), 'connecting');
    w.advance(1);
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.sockets[0]?.terminated);
    w.advance(1_000); // jitter 0: the shortest backoff, 1 s
    assert.equal(w.sockets.length, 2);
    w.last().h.open();
    w.advance(4_999);
    assert.equal(w.client.state(), 'subscribing');
    w.advance(1);
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.sockets[1]?.terminated);
  });

  it('a refused subscription, an answer to another id, error, close, a failed send or a throwing factory each end the socket and back off', () => {
    const cases: [string, (w: World) => void][] = [
      ['refused', (w) => w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Subscription refused. Node subscription limit reached"},"id":1}')],
      ['error', (w) => w.last().h.error()],
      ['closed', (w) => w.last().h.closed()],
    ];
    for (const [what, act] of cases) {
      const w = world();
      w.client.start();
      w.last().h.open();
      act(w);
      assert.equal(w.client.state(), 'backoff', what);
      assert.ok(w.last().terminated, what);
    }
    const other = world();
    other.client.start();
    other.last().h.open();
    other.last().h.message(ack(7, 2)); // an answer to a request we never made: dropped, still waiting
    assert.equal(other.client.state(), 'subscribing');
    assert.equal(other.client.stats().dropped.malformed, 1);
    const unsent = world();
    unsent.client.start();
    unsent.last().sendResult = false;
    unsent.last().h.open();
    assert.equal(unsent.client.state(), 'backoff', 'a send the socket refused');
    const sendThrows = world();
    sendThrows.client.start();
    sendThrows.last().sendThrows = true;
    sendThrows.last().h.open();
    assert.equal(sendThrows.client.state(), 'backoff', 'a send that threw');
    const endThrows = live();
    endThrows.last().terminateThrows = true;
    endThrows.last().h.closed();
    assert.equal(endThrows.client.state(), 'backoff', 'a terminate that threw changes nothing');
    endThrows.advance(1_000);
    assert.equal(endThrows.sockets.length, 2);
    const thrown = world();
    thrown.factoryThrows = true;
    thrown.client.start();
    assert.equal(thrown.client.state(), 'backoff', 'the factory threw');
    thrown.factoryThrows = false;
    thrown.advance(1_000);
    assert.equal(thrown.sockets.length, 1, 'and the next attempt connects');
  });
});

describe('live: slots, the watchdog and the messages', () => {
  it("each slotNotification of our subscription is reported on 'stream'", () => {
    const w = live();
    w.last().h.message(note(SLOT));
    w.last().h.message(note(SLOT + 1n));
    assert.deepEqual(w.reports, [['stream', SLOT], ['stream', SLOT + 1n]]);
    assert.equal(w.client.stats().lastSlotAtMs, w.now);
    assert.equal(w.client.stats().lastSlot, SLOT + 1n);
  });

  it('lastSlot is the slot told last, a lower one too; none before the first; it stays over an end until the next connection tells its own (P307; P: the highest ever, which hides a new connection that is late)', () => {
    const w = live();
    assert.equal(w.client.stats().lastSlot, null);
    w.last().h.message(note(SLOT));
    w.last().h.message(note(SLOT - 3n));
    assert.equal(w.client.stats().lastSlot, SLOT - 3n);
    w.last().h.message(note(SLOT + 9n, 9)); // another client's
    assert.equal(w.client.stats().lastSlot, SLOT - 3n);
    w.last().h.closed();
    assert.equal(w.client.stats().lastSlot, SLOT - 3n);
    w.advance(1_000);
    w.last().h.open();
    w.last().h.message(ack());
    assert.equal(w.client.state(), 'live');
    assert.equal(w.client.stats().lastSlot, SLOT - 3n, 'live again, nothing told yet: its age is lastSlotAtMs');
    w.last().h.message(note(SLOT - 200n));
    assert.equal(w.client.stats().lastSlot, SLOT - 200n);
  });

  it('5 s without a slotNotification while live is a stall: the socket ends, and a notification in time keeps it', () => {
    const w = live();
    w.advance(4_000);
    w.last().h.message(note(SLOT));
    w.advance(4_900);
    assert.equal(w.client.state(), 'live', 'the notification reset the watchdog');
    w.advance(1_000); // the watchdog's look 5 s after the last notification finds the stall
    assert.equal(w.client.state(), 'backoff');
    assert.ok(w.codes().includes('chain-ws-stall') && w.codes().includes('chain-ws-down'));
    assert.ok(w.sockets[0]?.terminated);
  });

  it('a socket whose close never fires is left behind: its late events change nothing (generations)', () => {
    const w = live();
    const old = w.last();
    w.advance(6_000); // stall: terminated, and its close never came
    w.advance(1_000);
    assert.equal(w.sockets.length, 2);
    old.h.message(note(SLOT)); // late events of the old generation
    old.h.open();
    old.h.closed();
    old.h.error();
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.state(), 'connecting');
    assert.deepEqual(old.sent, [SUBSCRIBE], 'nothing more was sent on it');
    w.last().h.open();
    w.last().h.message(ack(8));
    assert.equal(w.client.state(), 'live');
  });

  it('the new generation subscribes again; a notification for the old id is an unknown subscription', () => {
    const w = live();
    w.last().h.closed();
    w.advance(1_000);
    w.last().h.open();
    assert.deepEqual(w.last().sent, [SUBSCRIBE], 'slotSubscribe first, again');
    w.last().h.message(ack(9));
    w.last().h.message(note(SLOT, 7)); // the old generation's id: not ours any more
    w.last().h.message(note(SLOT, 12345));
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.stats().dropped.unknownSub, 2);
    assert.equal(w.events.filter((e) => e.code === 'chain-ws-unknown-sub').length, 2);
    w.last().h.message(note(SLOT, 9));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
  });

  it('only a notification of our subscription feeds the watchdog: junk, answers and unmapped ones do not (review AA, risk 3)', () => {
    const w = live();
    w.advance(3_000);
    w.last().h.message(note(SLOT)); // the last real beat
    for (let i = 0; i < 6; i += 1) {
      w.advance(900);
      w.last().h.message(note(SLOT + 1n, 12345)); // unmapped
      w.last().h.message(note(SLOT + 1n).replace('"jsonrpc":"2.0"', '"jsonrpc":"1.0"')); // not JSON-RPC 2.0
      w.last().h.message('not json');
      w.last().h.message(ack(8)); // an answer while live
      w.last().h.message(`${note(SLOT + 1n)}${' '.repeat(65_537)}`); // oversize
    }
    assert.equal(w.client.state(), 'backoff', 'a stall 5 s after the last real notification, whatever else came');
    assert.ok(w.codes().includes('chain-ws-stall'));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
  });

  it('"jsonrpc" is checked on a notification: a wrong value or a wrong type is dropped (review AA, risk 3)', () => {
    const w = live();
    for (const bad of ['"1.0"', '"2"', '2.0', '"2.0 "', 'null']) {
      w.last().h.message(note(SLOT).replace('"jsonrpc":"2.0"', `"jsonrpc":${bad}`));
    }
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.stats().dropped.malformed, 5);
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
  });

  it('a message over 65,536 characters is dropped and counted; binary data ends the socket', () => {
    const w = live();
    w.last().h.message(`${note(SLOT)}${' '.repeat(65_537)}`);
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.stats().dropped.oversize, 1);
    assert.ok(w.codes().includes('chain-ws-oversize'));
    assert.equal(w.client.state(), 'live');
    w.last().h.message(new ArrayBuffer(8));
    assert.equal(w.client.state(), 'backoff');
    assert.equal(w.client.stats().dropped.binary, 1);
  });

  it('every message is charged to the budget after receipt, in UTF-8 bytes (an oversize one at three bytes a character); the over-share answer is counted', () => {
    const w = live();
    const n = note(SLOT);
    w.last().h.message(n);
    w.last().h.message('"é"');
    w.overShare = true;
    w.last().h.message('x'.repeat(70_000));
    w.last().h.message(new ArrayBuffer(10));
    assert.deepEqual(w.charged, [ack().length, n.length, 4, 210_000, 10]);
    assert.equal(w.client.stats().overShare, 2);
  });

  it('malformed messages are dropped and counted, never reported', () => {
    const w = live();
    for (const bad of [
      'not json',
      '[]',
      '"text"',
      note(SLOT).replace('"jsonrpc":"2.0",', ''),
      note(SLOT).replace('slotNotification', 'logsNotification'), // 7h-4: the logs envelope holds; its id is no logs id of ours
      note(SLOT, 7, SLOT), // parent must be below slot
      note(SLOT, 7, SLOT - 1n, SLOT + 1n), // root at most slot
      note(1n << 63n, 7, (1n << 63n) - 1n, 0n), // not a slot
      note(SLOT).replace(`"slot":${SLOT}`, `"slot":${SLOT}.0`),
      note(SLOT).replace(`"slot":${SLOT}`, `"slot":"${SLOT}"`),
      note(SLOT).replace('"subscription":7', '"subscription":7,"extra":1'),
      note(SLOT).replace(`,"root":${SLOT - 32n}`, ''),
      note(SLOT).replace('"subscription":7', '"subscription":-7'),
      '{"jsonrpc":"2.0","result":true,"id":5}',
    ]) {
      w.last().h.message(bad);
    }
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.stats().dropped.malformed, 12);
    assert.equal(w.client.stats().dropped.unknownSub, 2, 'a negative id, and the slot id as a logs id, are no subscription of ours');
    assert.equal(w.client.state(), 'live');
  });
});

describe('backoff, flapping and stop', () => {
  /** Until the next socket, in steps of `step` ms: the wait, rounded up to one. */
  const waitOf = (w: World, step = 100): number => {
    const before = w.sockets.length;
    let waited = 0;
    while (w.sockets.length === before) {
      w.advance(step);
      waited += step;
      assert.ok(waited <= 60_000, 'never more than 60 s');
    }
    return waited;
  };
  /** The current socket opened and live for `ms` with a slot every second. */
  const steady = (w: World, ms: number): void => {
    w.last().h.open();
    w.last().h.message(ack());
    for (let at = 0; at < ms; at += 1_000) {
      w.last().h.message(note(SLOT + BigInt(at)));
      w.advance(Math.min(1_000, ms - at));
    }
    assert.equal(w.client.state(), 'live');
  };
  /** The same, then broken. */
  const liveFor = (w: World, ms: number): void => {
    steady(w, ms);
    w.last().h.error();
    assert.equal(w.client.state(), 'backoff');
  };
  /** Started and live for `ms`; the jitter gives 0.5: the fast wait is 625 ms, the first long one 1,500 ms. */
  const lived = (ms: number, o: WorldOptions = { alone: () => true }): World => {
    const w = world(o);
    w.jitter = 0.5;
    w.client.start();
    steady(w, ms);
    return w;
  };
  const PEER_ENDS = [
    ['closed', (w: World) => w.last().h.closed()],
    ['error', (w: World) => w.last().h.error()],
  ] as const;

  it('backoff waits 1 s to min(60 s, 2^n s) with jitter, growing with each failure; after a stable life the fast wait, then from the first step', () => {
    const w = world();
    const waitFor = (): number => waitOf(w);
    w.jitter = 0.999;
    w.client.start();
    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      w.last().h.error();
      waits.push(waitFor());
    }
    // 2^n seconds with jitter just under 1: 2, 4, 8, 16, 32, then 60 (the cap) twice
    assert.deepEqual(waits, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    w.jitter = 0;
    w.last().h.error();
    assert.equal(waitFor(), 1_000, 'jitter 0: the shortest, 1 s');
    w.jitter = 0.999;
    liveFor(w, 60_000);
    assert.equal(waitFor(), 1_000, 'after a stable life: the fast wait, at most 1 s (P292)');
    w.last().h.error(); // and then from the first step
    assert.equal(waitFor(), 2_000);
    const frac = world(); // a fractional jitter, as unitInterval gives almost every time
    frac.jitter = 0.123456789;
    frac.client.start();
    frac.last().h.error();
    frac.advance(1_122);
    assert.equal(frac.sockets.length, 1);
    frac.advance(1);
    assert.equal(frac.sockets.length, 2, '1 s + floor(0.123456789 x 1 s) = 1,123 ms, a whole number');
    for (const bad of [Number.NaN, -0.5, 1, 7]) {
      const v = world();
      v.jitter = bad;
      v.client.start();
      v.last().h.error();
      v.advance(1_999);
      assert.equal(v.sockets.length, 1, `jitter ${bad} is read as the longest wait`);
      v.advance(1);
      assert.equal(v.sockets.length, 2);
    }
  });

  it('live 9.999 s is not stable and counts on; 10 s is, and the fast wait follows (P292; review AA, risk 3) (P)', () => {
    const w = world();
    w.jitter = 0.999;
    w.client.start();
    w.last().h.error();
    assert.equal(waitOf(w), 2_000);
    w.last().h.error();
    assert.equal(waitOf(w), 4_000);
    liveFor(w, 9_999); // not long enough
    assert.equal(waitOf(w), 8_000, 'the third failure in a row, though it was live in between');
    liveFor(w, 10_000); // long enough
    assert.equal(waitOf(w, 1), 999, '250 + floor(0.999 x 750)');
    liveFor(w, 9_999); // the first failure since the stable life
    assert.equal(waitOf(w), 2_000);
  });

  it('a life is counted from the ack, not from the socket: 10 s of connecting and 5 s live is not stable (P292)', () => {
    const w = world();
    w.client.start();
    w.advance(9_000);
    w.last().h.open();
    w.advance(4_000);
    w.last().h.message(ack());
    w.advance(4_000);
    w.last().h.error();
    assert.equal(waitOf(w, 1), 1_000);
  });

  it('the fast wait is 250 ms + floor(jitter x 750 ms), whole milliseconds; a bad jitter waits the longest, 1 s (P292) (P)', () => {
    for (const [jitter, wait] of [
      [0, 250],
      [0.123456789, 342],
      [0.5, 625],
      [0.999, 999],
      [Number.NaN, 1_000],
      [-0.5, 1_000],
      [1, 1_000],
      [7, 1_000],
    ] as const) {
      const w = world();
      w.jitter = jitter;
      w.client.start();
      liveFor(w, 10_000);
      assert.equal(waitOf(w, 1), wait, `jitter ${jitter}`);
    }
  });

  it('however a stable life ends, the fast wait follows: a close, an error, a stall, binary data, a recycle', () => {
    const ends: [string, (w: World) => void][] = [
      ['closed', (w) => w.last().h.closed()],
      ['error', (w) => w.last().h.error()],
      ['binary', (w) => w.last().h.message(new ArrayBuffer(1))],
      ['recycle', (w) => w.client.recycle()],
      ['stall', (w) => w.advance(5_000)],
    ];
    for (const [what, end] of ends) {
      const w = live();
      for (let i = 0; i < 10; i += 1) {
        w.advance(1_000);
        w.last().h.message(note(SLOT + BigInt(i)));
      }
      end(w);
      assert.equal(w.client.state(), 'backoff', what);
      assert.equal(waitOf(w, 1), 250, what);
    }
  });

  it('P300: closed or error after 10 s live, and alone: the next start is 10 ms later; the jitter is asked at the end, as ever (P)', () => {
    assert.equal(STREAM_RULES.aloneMs, 10);
    for (const [what, end] of PEER_ENDS) {
      const w = lived(10_000);
      end(w);
      assert.equal(w.client.state(), 'backoff', what);
      assert.ok(w.last().terminated, what);
      assert.equal(w.pending(), 1, `${what}: one timer`);
      assert.equal(w.jitterAsked, 1, what);
      w.advance(9);
      assert.equal(w.sockets.length, 1, `${what}: nothing before the 10 ms`);
      assert.equal(w.client.state(), 'backoff', what);
      w.advance(1);
      assert.equal(w.sockets.length, 2, what);
      assert.equal(w.client.state(), 'connecting', what);
      w.advance(1_000);
      assert.equal(w.sockets.length, 2, `${what}: the rest of the wait opens no second one`);
      assert.equal(w.jitterAsked, 1, what);
    }
  });

  it('P300, the second condition: live 9,999 ms is the long wait though alone, 10,000 ms the 10 ms (P)', () => {
    for (const [what, end] of PEER_ENDS) {
      for (const [ms, wait] of [
        [9_999, 1_500],
        [10_000, 10],
      ] as const) {
        const w = lived(ms);
        end(w);
        assert.equal(waitOf(w, 1), wait, `${what} after ${ms} ms`);
      }
    }
  });

  it('P300, the third condition: an alone that is absent, throws, or answers anything but exactly true: the whole wait is as long as before (P)', () => {
    const thrower = (): never => {
      throw new Error('alone failed');
    };
    const cases: [string, WorldOptions][] = [
      ['absent', {}],
      ['throws', { alone: thrower }],
      ['false', { alone: () => false }],
      ['1', { alone: () => 1 }],
      ["'true'", { alone: () => 'true' }],
      ['undefined', { alone: () => undefined }],
      ['null', { alone: () => null }],
      ['an object', { alone: () => ({}) }],
      ['a promise of true', { alone: () => Promise.resolve(true) }],
    ];
    for (const [what, o] of cases) {
      for (const [jitter, wait] of [
        [0, 250],
        [0.123456789, 342],
        [0.999, 999],
        [Number.NaN, 1_000],
      ] as const) {
        for (const [how, end] of PEER_ENDS) {
          const w = lived(10_000, o);
          w.jitter = jitter;
          end(w);
          assert.equal(waitOf(w, 1), wait, `${what}, ${how}, jitter ${jitter}`);
          assert.equal(w.jitterAsked, 1, 'asked for the one wait, not again for its rest');
        }
      }
    }
  });

  it('P300: alone is asked once, 10 ms after the end, still in backoff; only that answer counts (P)', () => {
    for (const [answers, wait] of [
      [(ms: number) => ms === 10, 10], // true at that moment only
      [(ms: number) => ms !== 10, 625], // true at any other
    ] as const) {
      let world10: World | null = null;
      let cut = 0;
      const asked: [number, string | undefined][] = [];
      const w = lived(10_000, {
        alone: () => {
          const ms = (world10?.now ?? 0) - cut;
          asked.push([ms, world10?.client.state()]);
          return answers(ms);
        },
      });
      world10 = w;
      cut = w.now;
      w.last().h.closed();
      assert.equal(waitOf(w, 1), wait);
      assert.deepEqual(asked, [[10, 'backoff']]);
    }
  });

  it('P300, the first condition: each of our own endings after a stable life keeps the fast wait though alone, whatever that socket says later (P)', () => {
    const ends: [string, string | null, (w: World) => void][] = [
      ['stall', 'chain-ws-stall', (w) => w.advance(5_000)],
      ['binary', null, (w) => w.last().h.message(new ArrayBuffer(1))],
      ['recycle()', 'chain-ws-recycle', (w) => w.client.recycle()],
      [
        'a refused send', // over the share: the socket does not take the unsubscribe
        'chain-ws-logs-shed',
        (w) => {
          w.last().sendResult = false;
          w.overShare = true;
          w.last().h.message(note(SLOT));
          w.overShare = false;
        },
      ],
      [
        'the share recycle',
        'chain-ws-share-recycle',
        (w) => {
          w.overShare = true;
          for (let i = 0; i < 60; i += 1) {
            w.last().h.message(note(SLOT));
            w.advance(1_000);
          }
          assert.equal(w.client.state(), 'live');
          w.last().h.message(note(SLOT));
          w.overShare = false;
        },
      ],
    ];
    for (const [what, code, end] of ends) {
      const logs = what === 'a refused send';
      const w = lived(10_000, { alone: () => true, logs });
      if (logs) {
        w.last().h.message(ack(70, 2));
      }
      w.last().h.message(note(SLOT));
      end(w);
      assert.equal(w.client.state(), 'backoff', what);
      assert.ok(code === null || w.codes().includes(code), what);
      w.last().h.closed(); // the peer's word after ours: too late to count
      w.last().h.error();
      assert.equal(waitOf(w, 1), 625, what);
    }
  });

  it('P300: a start after 10 ms that fails goes to the long backoff, however it fails, and grows from there (P)', () => {
    const fails: [string, (w: World) => void][] = [
      ['closed before it opened', (w) => w.last().h.closed()],
      ['error before it opened', (w) => w.last().h.error()],
      ['no open', (w) => w.advance(10_000)],
      [
        'closed before the ack',
        (w) => {
          w.last().h.open();
          w.last().h.closed();
        },
      ],
      [
        'no ack',
        (w) => {
          w.last().h.open();
          w.advance(5_000);
        },
      ],
      [
        'refused',
        (w) => {
          w.last().h.open();
          w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Subscription refused. Node subscription limit reached"},"id":1}');
        },
      ],
      [
        'closed as soon as it was live',
        (w) => {
          w.last().h.open();
          w.last().h.message(ack());
          w.last().h.closed();
        },
      ],
    ];
    for (const [what, act] of fails) {
      const w = lived(10_000);
      w.last().h.closed();
      assert.equal(waitOf(w, 1), 10, what);
      act(w);
      assert.equal(waitOf(w, 1), 1_500, `${what}: the first long wait`);
      act(w);
      assert.equal(waitOf(w, 1), 2_500, `${what}: the second`);
    }
    const thrown = lived(10_000); // the factory refuses it, as the cap of P298 does
    thrown.last().h.closed();
    thrown.factoryThrows = true;
    thrown.advance(10);
    assert.equal(thrown.client.state(), 'backoff');
    thrown.factoryThrows = false;
    assert.equal(waitOf(thrown, 1), 1_500);
  });

  it('P300: stop() before the question or in the rest of the wait opens nothing and leaves no timer; recycle() there changes nothing', () => {
    for (const answer of [true, false]) {
      for (const ms of answer ? [0, 9] : [0, 9, 10, 300]) {
        const w = lived(10_000, { alone: () => answer });
        w.last().h.closed();
        w.advance(ms);
        w.client.stop();
        assert.equal(w.pending(), 0, `${ms} ms`);
        w.advance(120_000);
        assert.equal(w.sockets.length, 1);
        assert.equal(w.client.state(), 'stopped');
      }
      const r = lived(10_000, { alone: () => answer });
      r.last().h.closed();
      r.client.recycle();
      assert.equal(r.codes().includes('chain-ws-recycle'), false);
      assert.equal(waitOf(r, 1), answer ? 10 : 625);
    }
  });

  it('P300: a start after 10 ms counts as any reconnect: generation, reconnects, down and up, and flapping at the 7th (P)', () => {
    const w = lived(10_000);
    for (let i = 1; i <= 7; i += 1) {
      const generation = w.client.stats().generation;
      w.last().h.closed();
      assert.equal(waitOf(w, 1), 10, `cut ${i}: one stable life after another`);
      assert.equal(w.client.stats().reconnects, i);
      assert.equal(w.client.stats().generation, generation + 2, 'the old one ended, the new one begun');
      assert.equal(w.codes().filter((c) => c === 'chain-ws-flapping').length, i < 7 ? 0 : 1);
      steady(w, 10_000);
    }
    assert.equal(w.codes().filter((c) => c === 'chain-ws-down').length, 7);
    assert.equal(w.codes().filter((c) => c === 'chain-ws-up').length, 8);
  });

  it('refusals grow as before after a stable life, and one stable life after another is the fast wait each time (P292) (P)', () => {
    const w = world();
    w.jitter = 0.999;
    w.client.start();
    for (let i = 0; i < 4; i += 1) {
      w.last().h.error();
      waitOf(w);
    }
    for (let i = 0; i < 5; i += 1) {
      liveFor(w, 18_000); // the node's usual life, again and again: the waits do not grow
      assert.equal(waitOf(w, 1), 999);
    }
    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      if (i % 2 === 0) {
        w.last().h.closed(); // never opened
      } else {
        w.last().h.open();
        w.last().h.message('{"jsonrpc":"2.0","error":{"code":-32603,"message":"Subscription refused. Node subscription limit reached"},"id":1}');
      }
      waits.push(waitOf(w));
    }
    assert.deepEqual(waits, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000], 'the stable life itself is no failure of the row');
  });

  it('recycle ends the current socket and reconnects after the backoff, as a failure (review AA, risk 1); it does nothing when there is no socket', () => {
    const w = live();
    w.last().h.message(note(SLOT));
    const first = w.last();
    w.client.recycle();
    assert.ok(first.terminated);
    assert.equal(w.client.state(), 'backoff');
    assert.deepEqual(w.codes().slice(-2), ['chain-ws-down', 'chain-ws-recycle']);
    w.advance(1_000);
    assert.equal(w.sockets.length, 2);
    assert.equal(w.client.stats().reconnects, 1);
    first.h.message(note(SLOT + 5n)); // the old socket is dead
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    w.client.recycle(); // while connecting: that socket ends too
    assert.ok(w.last().terminated);
    assert.equal(w.client.state(), 'backoff');
    w.advance(2_000);
    w.last().h.open(); // and while subscribing
    assert.equal(w.client.state(), 'subscribing');
    w.client.recycle();
    assert.ok(w.last().terminated);
    assert.equal(w.client.state(), 'backoff');
    const events = w.events.length;
    w.client.recycle(); // while backing off: nothing
    assert.equal(w.events.length, events);
    const idle = world();
    idle.client.recycle();
    assert.equal(idle.client.state(), 'idle');
    assert.equal(idle.sockets.length, 0);
    const stopped = live();
    stopped.client.stop();
    stopped.client.recycle();
    assert.equal(stopped.client.state(), 'stopped');
    assert.equal(stopped.pending(), 0);
  });

  it('more than 6 reconnects in 10 minutes is flapping (one event each time it crosses)', () => {
    const w = world();
    w.client.start();
    for (let i = 0; i < 7; i += 1) {
      w.last().h.error();
      w.advance(1_000);
    }
    assert.equal(w.events.filter((e) => e.code === 'chain-ws-flapping').length, 1);
    assert.equal(w.client.stats().reconnects, 7);
    w.last().h.error(); // an 8th while still flapping: no second event
    w.advance(1_000);
    assert.equal(w.events.filter((e) => e.code === 'chain-ws-flapping').length, 1);
    w.last().h.open(); // then 10 minutes live, a slot every second
    w.last().h.message(ack());
    for (let i = 0; i < 600; i += 1) {
      w.last().h.message(note(SLOT + BigInt(i)));
      w.advance(1_000);
    }
    w.last().h.error();
    w.advance(1_000);
    assert.equal(w.events.filter((e) => e.code === 'chain-ws-flapping').length, 1, 'the old reconnects aged out');
    for (let i = 0; i < 6; i += 1) {
      w.last().h.error(); // a new burst: 7 in the window again, so it crosses again
      w.advance(60_000);
    }
    assert.equal(w.events.filter((e) => e.code === 'chain-ws-flapping').length, 2);
  });

  it('stop ends the socket, cancels every timer, and nothing after it does anything', () => {
    const w = live();
    const s = w.last();
    w.client.stop();
    assert.equal(w.client.state(), 'stopped');
    assert.ok(s.terminated);
    assert.equal(w.pending(), 0, 'no timer left');
    s.h.message(note(SLOT));
    s.h.closed();
    w.advance(120_000);
    w.client.start();
    assert.equal(w.sockets.length, 1);
    assert.deepEqual(w.reports, []);
    assert.equal(w.client.state(), 'stopped');
    const b = world(); // stopped while backing off
    b.client.start();
    b.last().h.error();
    b.client.stop();
    b.advance(120_000);
    assert.equal(b.sockets.length, 1);
  });

  it('a client message of 4,000 UTF-8 bytes or more is our bug: never sent, the stream stops (s.7)', () => {
    assert.equal(STREAM_RULES.maxClientMessageBytes, 4_000);
    const w = world({ tighten: { maxClientMessageBytes: 40 } });
    w.client.start();
    w.last().h.open();
    assert.deepEqual(w.last().sent, []);
    assert.equal(w.client.state(), 'stopped');
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-our-bug'), [{ code: 'chain-our-bug', provider: 'public-mainnet' }]);
    for (const bad of [0, 4_001, 1.5]) {
      assert.throws(() => world({ tighten: { maxClientMessageBytes: bad } }), TypeError);
    }
    // at the edge: slotSubscribe is 50 bytes, refused at a cap of 50 ("or more"), sent at 51
    const at50 = world({ tighten: { maxClientMessageBytes: SUBSCRIBE.length } });
    at50.client.start();
    at50.last().h.open();
    assert.equal(at50.client.state(), 'stopped');
    const at51 = world({ tighten: { maxClientMessageBytes: SUBSCRIBE.length + 1 } });
    at51.client.start();
    at51.last().h.open();
    assert.deepEqual(at51.last().sent, [SUBSCRIBE]);
  });

  it('a sink that throws never stops the stream; stats are frozen', () => {
    const w = live({ throwingSink: true });
    w.last().h.message(note(SLOT));
    assert.deepEqual(w.reports, [['stream', SLOT]]);
    const st = w.client.stats();
    assert.ok(Object.isFrozen(st) && Object.isFrozen(st.dropped));
    assert.equal(st.state, 'live');
    assert.equal(st.generation, 1);
    assert.ok(Object.isFrozen(w.client));
  });

  it('the rules are as designed', () => {
    assert.deepEqual(STREAM_RULES, {
      openTimeoutMs: 10_000,
      ackTimeoutMs: 5_000,
      stallMs: 5_000,
      watchdogEveryMs: 1_000,
      maxMessageChars: 65_536,
      maxBlockMessageChars: 1_048_576, // P316
      maxClientMessageBytes: 4_000,
      backoffMinMs: 1_000,
      backoffMaxMs: 60_000,
      stableLiveMs: 10_000,
      fastMinMs: 250,
      fastMaxMs: 1_000,
      aloneMs: 10,
      flappingCount: 6,
      flappingWindowMs: 600_000,
      maxLogs: 2,
      logsQueueMax: 5_000,
      logsQueueMaxBytes: 134_217_728,
      logsBytesPerChar: 2,
      logsBytesPerLine: 96,
      logsBytesPerNote: 512,
      logsShedMs: 300_000,
      shareRecycleMs: 60_000,
      shareRecycleEveryMs: 300_000,
    });
    assert.ok(Object.isFrozen(STREAM_RULES));
  });
});
