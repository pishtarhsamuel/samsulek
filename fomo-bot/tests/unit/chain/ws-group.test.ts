// Several connections to the same feed behind one StreamClient (chain/ws-group.ts; PHASE3_DESIGN s.24.32, P293 to P297,
// step 3k-10): 1, 2 and 3 feeds over fake sockets, hand timers and a hand clock. Its state, its newest slot, its sums, its
// best logs; when one feed takes over from another without a gap and when the group's `generation` goes up; drainLogs'
// turns, numbers and labels; flapping by breaks; recycle and stop for all. Written from the design before the code (D14).
// Synthetic addresses and signatures only (D13). No test asks the group anything between two looks it counts on: every
// state(), stats() and drainLogs() is a look, so the helpers below never call one.
//
// Readings (the design left a choice): R734 a live feed that never had a slot makes lastSlotAtMs null
// though a dead one had one. R735 before start() the group's generation is 1. R736 at the look that finds a break, a feed
// that covers becomes the anchor in that same look. R737 so also when that look's clock is bad: only a take-over is refused;
// else that feed's own end would show in no gap. R738 a look with a bad clock is not a 'last look that saw the anchor'.
// R739 a note of a feed that is live but does not cover (a refused logs subscription, shed) is labelled one less.
// R740 a refused `max` is no look either. R741 a break exactly 10 minutes old is left open (ws.ts: aged out).
// Step 3k-11 (s.24.33, P300), before its code: with no feed left, the first healthy one the peer cut starts again after
// 10 ms. R789 the group's answer to a feed's `alone` is no look: breaks are found, and told, when the group itself is
// asked, as before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamGroup, GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { createStreamClient, STREAM_RULES, type LogsNote, type SocketHandle, type SocketHandlers, type StreamClient, type StreamClientOptions } from '../../../src/chain/ws.ts';
import { GAP_RULES } from '../../../src/ingest/gaps.ts';

const SLOT = 385_000_000n;
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const A = key(1);
const B = key(2);
const sigOf = (n: number): string => base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i * 11 + n) & 255));
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const REFUSED = (id: number): string => `{"jsonrpc":"2.0","error":{"code":-32603,"message":"Subscription refused"},"id":${id}}`;
const ack = (sub: number, id: number): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const slotNote = (slot: bigint, sub = 7): string =>
  `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":${sub}}}`;
const logsNote = (slot: bigint, sub = 70, lines: readonly string[] = ['Program log: one']): string =>
  `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${slot}},"value":{"signature":"${sigOf(Number(slot % 251n))}","err":null,"logs":${JSON.stringify(lines)}}},"subscription":${sub}}}`;
/** A notification on a mapped id whose result cannot be read: its number is taken and it is lost. */
const badLogsNote = (sub = 70): string => `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{},"subscription":${sub}}}`;

interface FakeSocket {
  readonly url: string;
  readonly h: SocketHandlers;
  /** When it was asked for. */
  readonly at: number;
  readonly sent: string[];
  terminated: boolean;
  /** Its slotSubscribe was answered: `run` sends it slots. */
  fed: boolean;
  /** Its messages are charged over the share. */
  over: boolean;
  /** Of `sent`, those read by `answer`. */
  read: number;
}
interface Timer {
  readonly at: number;
  readonly fn: () => void;
  live: boolean;
  /** What its cancel throws. */
  error: Error | null;
}

class World {
  readonly sockets: FakeSocket[] = [];
  readonly events: ChainEvent[] = [];
  readonly reports: [string, unknown][] = [];
  readonly charged: number[] = [];
  now = 1_000_000;
  /** What the injected clock gives: the hand clock unless a test spoils it. */
  clock: () => unknown = () => this.now;
  sinkThrows = false;
  /** What the feeds' waits ask. */
  jitter: () => number = () => 0;
  timers: Timer[] = [];
  readonly client: StreamClient;
  readonly #logs: readonly Address[];
  #over = false;

  /** `feeds` null: the plain client of ws.ts over the same world. */
  constructor(feeds: unknown = undefined, o: { readonly logs?: readonly Address[] | undefined; readonly tighten?: StreamClientOptions['tighten']; readonly alone?: () => boolean } = { logs: [A, B] }) {
    this.#logs = [...(o.logs ?? [])];
    const timers: Timers = {
      timeoutSignal: () => new AbortController().signal,
      after: (ms, fn) => {
        assert.ok(Number.isInteger(ms) && ms >= 0, `a timer of ${ms} ms`);
        const t: Timer = { at: this.now + ms, fn, live: true, error: null };
        this.timers.push(t);
        return () => {
          t.live = false;
          if (t.error !== null) {
            throw t.error;
          }
        };
      },
    };
    const options: StreamClientOptions = {
      endpoint: PUBLIC_MAINNET,
      socket: (url, h): SocketHandle => {
        const s: FakeSocket = { url, h, at: this.now, sent: [], terminated: false, fed: false, over: false, read: 0 };
        this.sockets.push(s);
        return {
          send: (text) => {
            s.sent.push(text);
            return true;
          },
          terminate: () => {
            s.terminated = true;
          },
        };
      },
      timers,
      mono: { nowMs: () => this.clock() as number },
      jitter: () => this.jitter(),
      slots: { report: (channel, slot) => this.reports.push([channel, slot]) },
      budget: {
        chargeStream: (bytes) => {
          this.charged.push(bytes);
          return this.#over;
        },
      },
      events: {
        event: (e) => {
          this.events.push(e);
          if (this.sinkThrows) {
            throw new Error('the sink failed');
          }
        },
      },
      ...(o.logs === undefined ? {} : { logs: o.logs }),
      ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
      ...(o.alone === undefined ? {} : { alone: o.alone }),
    };
    this.client = feeds === null ? createStreamClient(options) : feeds === undefined ? createStreamGroup(options) : createStreamGroup(options, feeds as number);
  }

  /** Time only: timers fire in order, nothing is sent. */
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      this.now = due.at;
      due.live = false;
      due.fn();
    }
    this.now = end;
    this.timers = this.timers.filter((x) => x.live);
  }
  pending(): readonly Timer[] {
    return this.timers.filter((x) => x.live);
  }

  sock(i: number): FakeSocket {
    const s = this.sockets.at(i);
    assert.ok(s !== undefined, `socket ${i}`);
    return s;
  }
  say(s: FakeSocket, ...texts: readonly unknown[]): void {
    for (const text of texts) {
      this.#over = s.over;
      s.h.message(text);
      this.#over = false;
    }
  }
  /** `ms` pass, with a slot to every subscribed socket at least every second. */
  run(ms: number): void {
    for (let left = ms; left > 0; left -= 1_000) {
      this.advance(Math.min(1_000, left));
      for (const s of this.sockets) {
        if (s.fed && !s.terminated) {
          this.say(s, slotNote(SLOT));
        }
      }
    }
  }

  /** Opened and its slots subscribed; its logs requests wait. */
  slotsUp(s: FakeSocket): void {
    s.h.open();
    this.say(s, ack(7, 1));
    s.fed = true;
  }
  /** Answers what it asked since: a logsSubscribe with `base` + its address's index, a logsUnsubscribe with true. */
  answer(s: FakeSocket, base = 70): void {
    for (const text of s.sent.slice(s.read)) {
      const id = Number(/"id":(\d+)/.exec(text)?.[1]);
      const at = this.#logs.findIndex((a) => text.includes(a));
      if (text.includes('"logsSubscribe"')) {
        this.say(s, ack(base + at, id));
      } else if (text.includes('"logsUnsubscribe"')) {
        this.say(s, `{"jsonrpc":"2.0","result":true,"id":${id}}`);
      }
    }
    s.read = s.sent.length;
  }
  /** Opened, slots and every logs subscription: the feed covers from the next look on. */
  up(s: FakeSocket): FakeSocket {
    this.slotsUp(s);
    this.answer(s);
    return s;
  }
  /** The next connection of a feed whose socket ended, after its wait (jitter 0: 250 ms or 1 s), not opened; the others stay fed. */
  next(): FakeSocket {
    const before = this.sockets.length;
    for (let waited = 0; this.sockets.length === before; waited += 50) {
      assert.ok(waited <= 1_000, 'a next connection after at most 1 s');
      this.run(50);
    }
    return this.sock(-1);
  }
  /** Over the share for one message of this feed: its logs are shed, the node confirms. */
  shed(s: FakeSocket): void {
    s.over = true;
    this.say(s, slotNote(SLOT));
    s.over = false;
    this.answer(s);
  }

  generation(): number {
    return this.client.stats().generation;
  }
  count(code: string): number {
    return this.events.filter((e) => e.code === code).length;
  }
}

const COUNTS = [1, 2, 3, 4] as const;
/** A started group of `n` feeds; the first covers and a look saw it, so it is the anchor. */
function anchored(n: number, o?: ConstructorParameters<typeof World>[1]): { readonly w: World; readonly a: FakeSocket } {
  const w = o === undefined ? new World(n) : new World(n, o);
  w.client.start();
  const a = w.up(w.sock(0));
  w.client.state();
  return { w, a };
}
/** Any one way to look, without what it gives. */
const LOOKS: readonly (readonly [string, (w: World) => void])[] = [
  ['state()', (w) => void w.client.state()],
  ['stats()', (w) => void w.client.stats()],
  ['drainLogs()', (w) => void w.client.drainLogs(1)],
];

describe('the group: what it is made of', () => {
  it('the rules are as designed; a cover is as long as the gap ledger looks back before an end (P)', () => {
    assert.deepEqual(GROUP_RULES, { feeds: 1, maxFeeds: 4, coverMs: 50_000, flappingCount: 6, flappingWindowMs: 600_000 });
    assert.ok(Object.isFrozen(GROUP_RULES));
    assert.equal(GAP_RULES.preCloseMs, GROUP_RULES.coverMs, 'the notes lost before an end: one number in both');
  });

  it('one feed unless told otherwise (P313), each its own socket to the one endpoint, at start and not before; a second start changes nothing', () => {
    for (const [feeds, n] of [
      [undefined, 1],
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ] as const) {
      const w = new World(feeds);
      assert.equal(w.sockets.length, 0);
      assert.equal(w.pending().length, 0);
      w.client.start();
      assert.deepEqual(w.sockets.map((s) => s.url), new Array(n).fill('wss://api.mainnet-beta.solana.com/'));
      w.client.start();
      assert.equal(w.sockets.length, n);
      for (const s of w.sockets) {
        s.h.open();
        assert.deepEqual(s.sent, [SUBSCRIBE]);
      }
      assert.ok(Object.isFrozen(w.client));
    }
  });

  it('feeds is a whole number from 1 to 4, else a TypeError, and nothing is opened', () => {
    for (const bad of [0, 5, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, 2n, {}]) {
      let w: World | null = null;
      assert.throws(() => {
        w = new World(bad === null ? Object.create(null) : bad);
      }, TypeError, String(typeof bad === 'object' ? 'an object' : bad));
      assert.equal(w, null);
    }
    assert.throws(() => new World(2, { logs: [A, A] }), TypeError, 'a bad option is refused as ws.ts refuses it');
  });

  it('it has no timer of its own: three live feeds hold their three watchdogs, and looks add none', () => {
    const w = new World(3);
    w.client.start();
    w.sockets.forEach((s) => w.up(s));
    assert.equal(w.pending().length, 3);
    for (const [, look] of LOOKS) {
      look(w);
    }
    assert.equal(w.pending().length, 3);
  });

  it('before the start: idle, generation 1, nothing counted, frozen through', () => {
    for (const n of COUNTS) {
      const w = new World(n);
      assert.equal(w.client.state(), 'idle');
      const st = w.client.stats();
      assert.deepEqual(st, {
        state: 'idle',
        generation: 1,
        reconnects: 0,
        lastSlotAtMs: null,
        lastSlot: null,
        overShare: 0,
        shareRecycles: 0,
        dropped: { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 },
        logs: { live: 0, queued: 0, dropped: 0, refused: 0, shedding: false, rounds: 0, sheds: 0, malformed: 0, late: 0 },
      });
      assert.ok(Object.isFrozen(st) && Object.isFrozen(st.dropped) && Object.isFrozen(st.logs));
      const none = w.client.drainLogs(5);
      assert.deepEqual(none, []);
      assert.ok(Object.isFrozen(none));
    }
  });

  it('one feed reads as the plain client does, but for generation, round and the numbers of its notes', () => {
    const plain = new World(null);
    const one = new World(1);
    const both = (act: (w: World) => void): void => {
      for (const w of [plain, one]) {
        act(w);
      }
      assert.equal(one.client.state(), plain.client.state());
      assert.deepEqual({ ...one.client.stats(), generation: 0 }, { ...plain.client.stats(), generation: 0 });
    };
    both((w) => w.client.start());
    both((w) => w.sock(-1).h.open());
    both((w) => w.up(w.sock(-1)));
    both((w) => w.say(w.sock(-1), slotNote(SLOT), logsNote(SLOT, 70), logsNote(SLOT + 1n, 71, ['a', 'b']), 'not json', badLogsNote(), slotNote(SLOT, 99)));
    both((w) => w.run(3_000));
    const [p, g] = [plain, one].map((w) => w.client.drainLogs(10).map((n) => ({ ...n, generation: 0, round: 0 })));
    assert.equal(p?.length, 2);
    assert.deepEqual(g, p, 'sub, seq, slot, signature, err and lines as they came');
    both((w) => w.sock(-1).h.closed());
    both((w) => w.next());
    both((w) => w.advance(10_000));
    both((w) => w.client.stop());
    assert.deepEqual(one.events, plain.events);
    assert.deepEqual(one.charged, plain.charged);
    assert.deepEqual(one.reports, plain.reports);
  });

  it('every feed reports its slots, charges the budget and tells its events to the same sinks', () => {
    const w = new World(3);
    w.client.start();
    w.sockets.forEach((s, i) => {
      w.up(s);
      w.say(s, slotNote(SLOT + BigInt(i)));
    });
    assert.deepEqual(w.reports, [['stream', SLOT], ['stream', SLOT + 1n], ['stream', SLOT + 2n]]);
    assert.equal(w.charged.length, 3 * 4, 'three acks and a slot from each');
    assert.deepEqual(w.events, new Array(3).fill({ code: 'chain-ws-up', provider: 'public-mainnet' }));
    w.sock(1).h.closed();
    assert.deepEqual(w.events.slice(3), [{ code: 'chain-ws-down', provider: 'public-mainnet' }]);
    w.client.recycle();
    assert.equal(w.count('chain-ws-recycle'), 2);
  });

  it('the other options reach every feed: a client message cap of 40 bytes stops each at its first word', () => {
    const w = new World(3, { logs: [A], tighten: { maxClientMessageBytes: 40 } });
    w.client.start();
    w.sockets.forEach((s) => s.h.open());
    assert.deepEqual(w.sockets.map((s) => s.sent), [[], [], []]);
    assert.equal(w.count('chain-our-bug'), 3);
    assert.equal(w.client.state(), 'stopped');
  });
});

describe('the group: state, the newest slot and the sums', () => {
  it("live when any feed is; else the first of subscribing, connecting, backoff, idle that any shows; 'stopped' only when all are (P)", () => {
    const w = new World(3);
    const is = (want: string): void => {
      assert.equal(w.client.state(), want);
      assert.equal(w.client.stats().state, want, 'stats() says the same');
    };
    w.client.start();
    is('connecting');
    w.sock(0).h.closed();
    is('connecting'); // backoff, connecting, connecting
    w.sock(2).h.open();
    is('subscribing'); // backoff, connecting, subscribing
    w.slotsUp(w.sock(1));
    is('live'); // backoff, live, subscribing: live without its logs too
    w.sock(1).h.closed();
    is('subscribing');
    w.sock(2).h.closed();
    is('backoff');
    w.next();
    is('connecting');
    w.client.stop();
    is('stopped');
    const some = new World(2, { logs: [A], tighten: { maxClientMessageBytes: 40 } });
    some.client.start();
    some.sock(1).h.open(); // our bug: this feed stopped for good
    assert.equal(some.client.state(), 'connecting', 'one stopped is not all stopped');
    some.sock(0).h.closed();
    assert.equal(some.client.state(), 'backoff');
  });

  it('the newest slot is that of the live feeds: a dead one\'s fresher word never speaks for a silent live one; with none live, of all (P)', () => {
    for (const [dead, silent] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const w = new World(2);
      w.client.start();
      w.sockets.forEach((s) => w.up(s));
      const t = w.now;
      assert.equal(w.client.stats().lastSlotAtMs, null, 'live, and no slot yet');
      assert.equal(w.client.stats().lastSlot, null);
      w.advance(100);
      w.say(w.sock(silent), slotNote(SLOT));
      w.advance(100);
      w.say(w.sock(dead), slotNote(SLOT + 5n));
      assert.equal(w.client.stats().lastSlotAtMs, t + 200, 'both live: the newest');
      assert.equal(w.client.stats().lastSlot, SLOT + 5n);
      w.advance(100);
      assert.equal(w.client.stats().lastSlotAtMs, t + 200, 'the slot\'s time, not the look\'s');
      w.sock(dead).h.closed();
      assert.equal(w.client.stats().lastSlotAtMs, t + 100, 'the live one\'s own');
      assert.equal(w.client.stats().lastSlot, SLOT, 'a dead feed\'s newer slot never hides that the live one is late');
      w.sock(silent).h.closed();
      assert.equal(w.client.stats().lastSlotAtMs, t + 200, 'none live: the newest of all');
      assert.equal(w.client.stats().lastSlot, SLOT + 5n);
    }
  });

  it('a live feed that never had a slot gives none, whatever a dead one had (R734)', () => {
    const w = new World(2);
    w.client.start();
    w.up(w.sock(0));
    w.say(w.sock(0), slotNote(SLOT));
    w.sock(0).h.closed();
    w.up(w.sock(1));
    assert.equal(w.client.state(), 'live');
    assert.equal(w.client.stats().lastSlotAtMs, null);
    assert.equal(w.client.stats().lastSlot, null);
  });

  it('every counter but the share recycles is the sum of the feeds\'; shedding is any feed\'s; the live logs are the best live feed\'s (P)', () => {
    const w = new World(3);
    w.client.start();
    const [a, b, c] = [w.sock(0), w.sock(1), w.sock(2)];
    // a: both logs; one message that is no JSON, one logs note that cannot be read, one oversize, one queued
    w.up(a);
    w.say(a, 'not json', badLogsNote(), 'x'.repeat(65_537), logsNote(SLOT));
    // b: one logs subscription refused; two unknown subscriptions, two notes queued
    w.slotsUp(b);
    w.say(b, ack(70, 2), REFUSED(3), slotNote(SLOT, 99), slotNote(SLOT, 98), logsNote(SLOT), logsNote(SLOT));
    assert.equal(w.client.stats().logs.live, 2, 'the best of 2, 1 and none, not their sum');
    // c: shed by one message over the share, three late notes, one more message over
    w.up(c);
    w.shed(c);
    w.say(c, logsNote(SLOT), logsNote(SLOT), logsNote(SLOT));
    c.over = true;
    w.say(c, slotNote(SLOT));
    const at = w.now;
    const want = {
      state: 'live',
      generation: 1,
      reconnects: 0,
      lastSlotAtMs: at,
      lastSlot: SLOT,
      overShare: 2,
      shareRecycles: 0,
      dropped: { oversize: 1, binary: 0, malformed: 2, unknownSub: 2 },
      logs: { live: 2, queued: 3, dropped: 0, refused: 1, shedding: true, rounds: 3, sheds: 1, malformed: 1, late: 3 },
    };
    assert.deepEqual(w.client.stats(), want);
    w.say(a, new ArrayBuffer(4)); // binary data ends a: the counts stay, b is the best live one
    w.say(b, new ArrayBuffer(4));
    assert.deepEqual(w.client.stats().logs, { ...want.logs, live: 0 }, 'c alone is live, its logs shed');
    assert.deepEqual(w.client.stats().dropped, { ...want.dropped, binary: 2 });
    const [d, e] = [w.next(), w.sock(-1)];
    assert.equal(w.client.stats().reconnects, 2);
    assert.ok(d === e);
    w.sockets.slice(3).forEach((s) => w.up(s));
    assert.equal(w.client.stats().logs.rounds, 5);
    assert.equal(w.client.stats().logs.live, 2);
  });

  it('the live logs count live feeds only: 0 with none live, though notes still wait', () => {
    const { w, a } = anchored(2);
    w.say(a, logsNote(SLOT));
    a.h.closed();
    const st = w.client.stats();
    assert.deepEqual([st.logs.live, st.logs.queued], [0, 1]);
  });

  it('a feed over the share for 60 s ends its own socket alone; the group counts the recycle', () => {
    const w = new World(3);
    w.client.start();
    w.sockets.forEach((s) => w.up(s));
    w.sock(1).over = true;
    w.run(61_000);
    assert.deepEqual(w.sockets.slice(0, 3).map((s) => s.terminated), [false, true, false]);
    assert.equal(w.client.stats().shareRecycles, 1);
    assert.equal(w.client.state(), 'live');
  });

  it('one flood that ends every feed is one share recycle, not three: the alert speaks at the second (P)', () => {
    const w = new World(3);
    w.client.start();
    w.sockets.forEach((s) => {
      w.up(s);
      s.over = true;
    });
    w.run(61_000);
    assert.deepEqual(w.sockets.slice(0, 3).map((s) => s.terminated), [true, true, true]);
    assert.equal(w.client.stats().shareRecycles, 1);
  });
});

describe('the group: cover, take-over and break (P294)', () => {
  it('another feed that covers since exactly 50,000 ms before the last look that saw the anchor takes over in silence; since 49,999 is a break (P)', () => {
    for (const n of [2, 3] as const) {
      for (const [name, look] of LOOKS) {
        for (const [ms, generation] of [
          [50_000, 1],
          [49_999, 2],
        ] as const) {
          const { w, a } = anchored(n);
          w.run(1_000);
          w.up(w.sock(1));
          look(w); // the other's cover begins here
          w.run(ms);
          look(w); // the last that sees the anchor
          a.h.closed();
          w.run(250);
          look(w);
          assert.equal(w.generation(), generation, `${n} feeds, ${name}, ${ms} ms`);
          assert.equal(w.client.state(), 'live');
        }
      }
    }
  });

  it('a cover counts from the first look that saw it, not from its ack (P)', () => {
    const { w, a } = anchored(2);
    w.up(w.sock(1));
    w.run(1_000); // covers, and nobody looked
    w.client.state();
    w.run(49_999);
    w.client.state();
    a.h.closed();
    assert.equal(w.generation(), 2);
  });

  it('it counts to the last look that still saw the anchor, not to the look that finds it over (P)', () => {
    const { w, a } = anchored(2);
    w.up(w.sock(1));
    w.client.state();
    w.run(49_000);
    w.client.state(); // the anchor may have ended right after this
    w.run(5_000);
    a.h.closed();
    assert.equal(w.generation(), 2);
  });

  it('one feed: each end of a cover some look saw is a break; one no look saw is none (P)', () => {
    const { w, a } = anchored(1);
    w.run(60_000);
    a.h.closed();
    assert.equal(w.generation(), 2);
    w.run(200);
    assert.equal(w.generation(), 2, 'one break for one end, however often asked');
    assert.equal(w.sockets.length, 2, 'the only feed started again after 10 ms (P300)');
    const second = w.up(w.sock(1));
    second.h.closed(); // up and gone between two looks: never a cover
    assert.equal(w.generation(), 2);
    const third = w.up(w.next());
    assert.equal(w.generation(), 2, 'a new cover is no break');
    third.h.closed();
    assert.equal(w.generation(), 3);
  });

  it('an anchor that ended and covers again by the next look is a new cover: a break (P)', () => {
    const { w, a } = anchored(1);
    w.run(55_000);
    w.client.state();
    a.h.closed();
    w.up(w.next()); // nobody looked meanwhile
    assert.equal(w.client.state(), 'live');
    assert.equal(w.generation(), 2);
  });

  it('the anchor and its only stand-in end between the same two looks: a break; with a third that covers long enough, none (P)', () => {
    for (const third of ['none', 'young', 'long'] as const) {
      const { w, a } = anchored(3);
      const b = w.up(w.sock(1));
      if (third === 'long') {
        w.up(w.sock(2));
      }
      w.client.state();
      w.run(30_000);
      if (third === 'young') {
        w.up(w.sock(2));
      }
      w.client.state();
      w.run(30_000);
      w.client.state();
      a.h.closed();
      b.h.closed();
      assert.equal(w.generation(), third === 'long' ? 1 : 2, third);
    }
  });

  it('a stand-in that ended and came back between the same two looks covers anew: a break (P)', () => {
    const { w, a } = anchored(2);
    const b = w.up(w.sock(1));
    w.client.state();
    w.run(55_000);
    w.client.state();
    b.h.closed();
    w.up(w.next());
    a.h.closed();
    assert.equal(w.client.state(), 'live');
    assert.equal(w.generation(), 2);
  });

  it('the feed that took over is the anchor now: its own end is judged the same way (P)', () => {
    for (const [ms, generation] of [
      [50_000, 1],
      [49_999, 2],
    ] as const) {
      const { w, a } = anchored(2);
      const b = w.up(w.sock(1));
      w.client.state();
      w.run(55_000);
      w.client.state();
      a.h.closed();
      assert.equal(w.generation(), 1);
      w.up(w.next()); // the first one again
      w.client.state();
      w.run(ms);
      w.client.state();
      b.h.closed();
      assert.equal(w.generation(), generation, `${ms} ms`);
    }
  });

  it('the end of a feed that is not the anchor is never a break, however often (P)', () => {
    const { w } = anchored(3);
    let b = w.up(w.sock(1));
    for (let i = 0; i < 10; i += 1) {
      w.client.state();
      b.h.closed();
      w.client.state();
      b = w.up(w.next());
    }
    assert.equal(w.generation(), 1);
    assert.equal(w.count('chain-ws-flapping'), 0);
  });

  it('no anchor, no break: feeds that never covered come and go (P)', () => {
    const w = new World(2);
    w.client.start();
    w.slotsUp(w.sock(0)); // live, its logs never answered
    w.client.state();
    w.run(55_000);
    w.sock(0).h.closed();
    assert.equal(w.generation(), 1);
    const half = w.next();
    w.slotsUp(half);
    w.say(half, ack(70, 2), REFUSED(3)); // one of two
    assert.equal(w.client.stats().logs.live, 1);
    w.run(55_000);
    half.h.closed();
    assert.equal(w.generation(), 1);
  });

  it('a feed with one of its two logs subscriptions covers nothing, however long: the anchor\'s end is a break (P)', () => {
    const { w, a } = anchored(2);
    const b = w.sock(1);
    w.slotsUp(b);
    w.say(b, ack(70, 2), REFUSED(3));
    w.client.state();
    w.run(55_000);
    w.client.state();
    a.h.closed();
    assert.equal(w.generation(), 2);
  });

  it('at a break, a young feed that covers is the anchor from that same look on: its own end is the next break (R736) (P)', () => {
    const { w, a } = anchored(2);
    const b = w.up(w.sock(1));
    w.client.state();
    w.run(5_000);
    w.client.state();
    a.h.closed();
    assert.equal(w.generation(), 2);
    b.h.closed(); // no look since
    assert.equal(w.generation(), 3);
  });

  it('with none, the longest covering feed becomes the anchor, whatever its place (P)', () => {
    for (const [long, short] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const { w, a } = anchored(3);
      const first = w.up(w.sock(long));
      w.client.state();
      w.run(4_000);
      w.up(w.sock(short));
      w.client.state();
      w.run(1_000);
      w.client.state();
      a.h.closed();
      assert.equal(w.generation(), 2, 'both young: a break, and the longer one is the anchor');
      w.run(12_000); // 17 s and 13 s
      w.client.state();
      first.h.closed();
      assert.equal(w.generation(), 3, 'the anchor ended, and the other covers 13 s only');
    }
  });

  it('two feeds that drop in turn every 55 s: twenty drops and not one break', () => {
    const w = new World(2);
    w.client.start();
    let [next, now] = [w.up(w.sock(0)), w.up(w.sock(1))];
    for (let i = 0; i < 20; i += 1) {
      for (let k = 0; k < 55; k += 1) {
        w.client.state();
        w.run(1_000);
      }
      w.client.state();
      next.h.closed();
      w.client.state();
      [next, now] = [now, w.up(w.next())];
    }
    const st = w.client.stats();
    assert.deepEqual([st.generation, st.reconnects, w.count('chain-ws-flapping')], [1, 20, 0]);
  });

  it('a shed anchor covers no more, live as it is: a break, or a take-over (P)', () => {
    const one = anchored(1);
    one.w.run(55_000);
    one.w.client.state();
    one.w.shed(one.a);
    assert.equal(one.w.client.state(), 'live');
    assert.equal(one.w.generation(), 2);
    const two = anchored(2);
    two.w.up(two.w.sock(1));
    two.w.client.state();
    two.w.run(55_000);
    two.w.client.state();
    two.w.shed(two.a);
    assert.equal(two.w.generation(), 1);
  });

  it('a new round without a new generation is a new cover: the anchor\'s is a break, a stand-in\'s begins again (P)', () => {
    /** Shed, five minutes under the share, the logs back with new ids; nobody looked. */
    const again = (w: World, s: FakeSocket): void => {
      w.shed(s);
      w.run(302_000);
      w.answer(s, 80);
      assert.equal(s.sent.filter((x) => x.includes('"logsSubscribe"')).length, 4, 'asked for again on the same socket');
      assert.equal(s.terminated, false);
    };
    const one = anchored(1);
    again(one.w, one.a);
    assert.equal(one.w.client.stats().logs.live, 2);
    assert.equal(one.w.generation(), 2);
    const two = anchored(2);
    const b = two.w.up(two.w.sock(1));
    two.w.client.state();
    again(two.w, b);
    two.w.client.state(); // the stand-in's second cover begins
    two.w.run(1_000);
    two.w.client.state();
    two.a.h.closed();
    assert.equal(two.w.generation(), 2);
  });

  it('with no logs asked for, live alone covers (P)', () => {
    for (const logs of [undefined, []]) {
      const { w, a } = anchored(2, { logs });
      const b = w.up(w.sock(1));
      w.client.state();
      w.run(50_000);
      w.client.state();
      a.h.closed();
      assert.equal(w.generation(), 1);
      b.h.closed();
      assert.equal(w.generation(), 2);
      // no logs, no rounds: only the feed's own generation tells a new cover from the old one
      const one = anchored(1, { logs });
      one.w.run(55_000);
      one.w.client.state();
      one.a.h.closed();
      one.w.up(one.w.next());
      assert.equal(one.w.client.state(), 'live');
      assert.equal(one.w.generation(), 2);
    }
  });

  it('the number asked is read once: a list changed later changes nothing', () => {
    const logs = [A];
    const { w, a } = anchored(1, { logs });
    logs.push(B);
    w.client.state();
    a.h.closed();
    assert.equal(w.generation(), 2, 'its one subscription was all that was asked');
    w.up(w.next());
    w.client.state();
    w.sock(-1).h.closed();
    assert.equal(w.generation(), 3);
  });
});

describe('the group: a clock that throws or gives no number (P294)', () => {
  const BAD: readonly (readonly [string, () => unknown])[] = [
    [
      'throws',
      () => {
        throw new Error('no clock');
      },
    ],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['-Infinity', () => Number.NEGATIVE_INFINITY],
    ['undefined', () => undefined],
    ['a string', () => '5'],
  ];
  /** One look of each kind with this clock; it must not throw. */
  const badLook = (w: World, clock: () => unknown): void => {
    const good = w.clock;
    w.clock = clock;
    for (const [, look] of LOOKS) {
      look(w);
    }
    w.clock = good;
  };

  it('a cover such a look begins may be the anchor, whose end is a break, but its beginning is never early enough to take over (P)', () => {
    for (const [what, clock] of BAD) {
      const w = new World(1);
      w.client.start();
      w.up(w.sock(0));
      badLook(w, clock);
      w.sock(0).h.closed();
      assert.equal(w.generation(), 2, `${what}: what it lost lies in a gap`);
      const two = anchored(2);
      two.w.up(two.w.sock(1));
      badLook(two.w, clock);
      two.w.run(1_000);
      two.w.client.state();
      two.w.run(55_000);
      two.w.client.state();
      two.a.h.closed();
      assert.equal(two.w.generation(), 2, `${what}: nobody knows since when`);
    }
  });

  it('it gives none away: with a stand-in of 55 s the anchor\'s end is still a break; the stand-in is the anchor then (R737) (P)', () => {
    for (const [what, clock] of BAD) {
      const { w, a } = anchored(2);
      const b = w.up(w.sock(1));
      w.client.state();
      w.run(55_000);
      w.client.state();
      a.h.closed();
      badLook(w, clock);
      assert.equal(w.generation(), 2, `${what}: one break`);
      b.h.closed();
      assert.equal(w.generation(), 3, `${what}: the end of the one feed left is seen`);
    }
  });

  it('it ends no cover that goes on, and it is no look that saw the anchor (R738) (P)', () => {
    for (const [what, clock] of BAD) {
      for (const [ms, generation] of [
        [50_000, 1],
        [49_000, 2],
      ] as const) {
        const { w, a } = anchored(2);
        w.up(w.sock(1));
        w.client.state();
        w.run(5_000);
        badLook(w, clock);
        w.run(ms - 5_000);
        w.client.state();
        w.run(2_000);
        badLook(w, clock);
        a.h.closed();
        assert.equal(w.generation(), generation, `${what}, ${ms} ms to the last good look`);
      }
    }
  });
});

describe('the group: drainLogs (P295)', () => {
  /** Note k of feed i, told apart by its slot. */
  const slotOf = (i: number, k: number): bigint => SLOT + BigInt(i * 10_000 + k);
  const feedOf = (n: LogsNote): number => Number(n.slot - SLOT) / 10_000 | 0;
  /** `per` notes waiting on each of n feeds, all covering, and a look. */
  const loaded = (n: number, per: number): World => {
    const w = new World(n);
    w.client.start();
    for (const [i, s] of w.sockets.entries()) {
      w.up(s);
      for (let k = 0; k < per; k += 1) {
        w.say(s, logsNote(slotOf(i, k)));
      }
    }
    return w;
  };

  it('each call begins with another feed, round and round (P)', () => {
    for (const n of COUNTS) {
      const w = loaded(n, 6);
      const turns = Array.from({ length: 2 * n }, () => {
        const [one, ...more] = w.client.drainLogs(1);
        assert.ok(one !== undefined && more.length === 0);
        return feedOf(one);
      });
      assert.equal(new Set(turns.slice(0, n)).size, n, `${n} feeds: ${turns.join()}`);
      assert.deepEqual(turns.slice(n), turns.slice(0, n));
    }
  });

  it('max is over all feeds: one feed\'s notes to its end, then the next\'s, each in its order, none lost and none twice (P)', () => {
    const w = loaded(3, 3);
    const first = w.client.drainLogs(4);
    assert.equal(first.length, 4);
    const [x, y] = [feedOf(first[0] as LogsNote), feedOf(first[3] as LogsNote)];
    assert.ok(x !== y);
    assert.deepEqual(first.map((n) => n.slot), [slotOf(x, 0), slotOf(x, 1), slotOf(x, 2), slotOf(y, 0)]);
    assert.equal(w.client.stats().logs.queued, 5);
    const rest = w.client.drainLogs(1_000);
    assert.equal(rest.length, 5);
    for (const i of [0, 1, 2]) {
      assert.deepEqual([...first, ...rest].filter((n) => feedOf(n) === i).map((n) => n.slot), [0, 1, 2].map((k) => slotOf(i, k)));
    }
    assert.ok(Object.isFrozen(first) && Object.isFrozen(rest));
    assert.deepEqual(w.client.drainLogs(1), []);
  });

  it('none waits behind a busy feed: with 100 a call and one feed 1,000 behind, the others\' notes are out within three calls', () => {
    for (const busy of [0, 1, 2]) {
      const w = loaded(3, 1);
      for (let k = 1; k < 1_000; k += 1) {
        w.say(w.sock(busy), logsNote(slotOf(busy, k), 70, []));
      }
      const calls = [1, 2, 3].map(() => w.client.drainLogs(100));
      assert.deepEqual(calls.map((c) => c.length), [100, 100, 100]);
      assert.equal(calls.flat().filter((n) => feedOf(n) !== busy).length, 2);
    }
  });

  it('seq is the group\'s own, from 1 without a hole while nothing is lost, over feeds, calls and reconnects (P)', () => {
    const w = loaded(3, 4);
    const seqs = [5, 1, 4, 9].flatMap((max) => w.client.drainLogs(max).map((n) => n.seq));
    w.sock(1).h.closed();
    const b = w.up(w.next());
    w.say(b, logsNote(slotOf(1, 9)));
    w.say(w.sock(0), logsNote(slotOf(0, 9)));
    seqs.push(...w.client.drainLogs(9).map((n) => n.seq));
    assert.deepEqual(seqs, Array.from({ length: 14 }, (_v, i) => i + 1));
  });

  it('a jump of a feed\'s own stays a jump, of that size and at that note, whatever the other feeds bring (P)', () => {
    const w = new World(3);
    w.client.start();
    w.sockets.forEach((s) => w.up(s));
    const [a, b, c] = [w.sock(0), w.sock(1), w.sock(2)];
    w.say(a, badLogsNote(), badLogsNote(), logsNote(slotOf(0, 1)), logsNote(slotOf(0, 2)), badLogsNote(71), logsNote(slotOf(0, 3)));
    w.say(b, logsNote(slotOf(1, 1)), logsNote(slotOf(1, 2)));
    w.say(c, logsNote(slotOf(2, 1)), badLogsNote());
    const step = new Map([[slotOf(0, 1), 3], [slotOf(0, 2), 1], [slotOf(0, 3), 2], [slotOf(1, 1), 1], [slotOf(1, 2), 1], [slotOf(2, 1), 1], [slotOf(2, 2), 2]]);
    let last = 0;
    const read = (notes: readonly LogsNote[]): void => {
      for (const n of notes) {
        assert.equal(n.seq - last, step.get(n.slot), `the step at ${n.slot - SLOT}`);
        last = n.seq;
      }
    };
    for (let i = 0; i < 6; i += 1) {
      read(w.client.drainLogs(1));
    }
    assert.equal(w.client.stats().logs.queued, 0);
    assert.equal(last, 9, 'six notes and three lost before them');
    w.say(c, logsNote(slotOf(2, 2)));
    read(w.client.drainLogs(1)); // the loss at its queue's end shows at its next note
    assert.equal(last, 11);
  });

  it('it looks first: a drain alone starts a cover, and finds a break before it labels a note (P)', () => {
    const w = new World(1);
    w.client.start();
    const a = w.up(w.sock(0));
    w.say(a, logsNote(SLOT));
    assert.deepEqual(w.client.drainLogs(5).map((n) => [n.generation, n.round]), [[1, 1]], 'no look before this one');
    w.say(a, logsNote(SLOT + 1n));
    a.h.closed();
    assert.deepEqual(w.client.drainLogs(5).map((n) => [n.generation, n.round]), [[1, 1]], 'from before the break that this look found');
    assert.equal(w.generation(), 2);
    w.say(w.up(w.next()), logsNote(SLOT + 2n));
    assert.deepEqual(w.client.drainLogs(5).map((n) => [n.generation, n.round]), [[2, 2]]);
  });

  it('a note of its feed\'s present cover has the group\'s generation, in both numbers; any other one less, however old (P)', () => {
    const labels = (w: World): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const n of w.client.drainLogs(100)) {
        assert.equal(n.round, n.generation, 'the same number in both');
        out[String(n.slot - SLOT)] = n.generation;
      }
      return out;
    };
    // a feed that is not the anchor went and came back: its old note is no present one, and there was no break
    const { w, a } = anchored(2);
    w.say(a, logsNote(SLOT + 1n));
    const b = w.up(w.sock(1));
    w.client.state();
    w.say(b, logsNote(SLOT + 2n));
    b.h.closed();
    const c = w.up(w.next());
    w.say(c, logsNote(SLOT + 3n));
    assert.deepEqual(labels(w), { 1: 1, 2: 0, 3: 1 });
    assert.equal(w.generation(), 1);
    // two breaks with notes of every age waiting: the oldest is one less than now, not what it was
    w.say(a, logsNote(SLOT + 4n));
    w.say(c, logsNote(SLOT + 5n));
    w.run(1_000);
    w.client.state();
    a.h.closed();
    assert.equal(w.generation(), 2);
    const d = w.up(w.next());
    w.say(d, logsNote(SLOT + 6n));
    w.client.state();
    c.h.closed();
    assert.equal(w.generation(), 3);
    assert.deepEqual(labels(w), { 4: 2, 5: 2, 6: 3 }, 'a note got before the break, on a cover that goes on, is a present one');
  });

  it('after a silent take-over the labels do not move: the dead anchor\'s notes are one less, the others\' as before', () => {
    const { w, a } = anchored(2);
    const b = w.up(w.sock(1));
    w.client.state();
    w.run(51_000);
    w.client.state();
    w.say(a, logsNote(SLOT + 1n));
    w.say(b, logsNote(SLOT + 2n));
    a.h.closed();
    const got = w.client.drainLogs(5).map((n) => [Number(n.slot - SLOT), n.generation, n.round]).sort((x, y) => (x[0] as number) - (y[0] as number));
    assert.deepEqual(got, [[1, 0, 0], [2, 1, 1]]);
  });

  it('a new round makes the notes of the last one old, on the same connection (P)', () => {
    const { w, a } = anchored(1);
    w.say(a, logsNote(SLOT + 1n));
    w.shed(a);
    w.run(302_000);
    w.answer(a, 80);
    w.say(a, logsNote(SLOT + 2n, 80));
    assert.deepEqual(w.client.drainLogs(5).map((n) => [n.slot - SLOT, n.seq, n.generation, n.round]), [[1n, 1, 1, 1], [2n, 2, 2, 2]]);
  });

  it('a note of a live feed that does not cover is one less: shed, or one subscription short; once the feed covers, a present one (R739) (P)', () => {
    const { w, a } = anchored(1);
    w.say(a, logsNote(SLOT));
    w.shed(a);
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.generation), [1]);
    assert.equal(w.generation(), 2);
    const half = new World(1);
    half.client.start();
    half.slotsUp(half.sock(0));
    half.say(half.sock(0), ack(70, 2), logsNote(SLOT));
    assert.deepEqual(half.client.drainLogs(5).map((n) => [n.generation, n.round]), [[0, 0]]);
    half.say(half.sock(0), logsNote(SLOT), ack(71, 3));
    assert.deepEqual(half.client.drainLogs(5).map((n) => [n.generation, n.round]), [[1, 1]], 'the same generation and round as the cover');
  });

  it('each note is frozen, with exactly the fields of a LogsNote, its own ones as they came', () => {
    const plain = new World(null);
    const w = new World(2);
    for (const x of [plain, w]) {
      x.client.start();
      const s = x.up(x.sock(-1)); // the second feed
      x.say(s, logsNote(SLOT + 3n, 71, ['one', 'two']));
    }
    const [want] = plain.client.drainLogs(1);
    const [got] = w.client.drainLogs(1);
    assert.ok(want !== undefined && got !== undefined);
    assert.deepEqual(got, { ...want, generation: 1, round: 1, seq: 1 });
    assert.equal(got.sub, 1, 'the address it mentions, not the feed');
    assert.ok(Object.isFrozen(got) && Object.isFrozen(got.logs));
  });

  it('a max that is no whole number from 1 is a TypeError and changes nothing: not the turn, not a number, not a look (R740) (P)', () => {
    const BAD_MAX = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null, undefined, 2n];
    const plain = loaded(3, 4);
    const w = loaded(3, 4);
    const refuse = (x: World): void => {
      for (const bad of BAD_MAX) {
        assert.throws(() => x.client.drainLogs(bad as number), TypeError, String(bad));
      }
    };
    for (let i = 0; i < 12; i += 1) {
      refuse(w);
      assert.deepEqual(w.client.drainLogs(1), plain.client.drainLogs(1), `call ${i + 1}`);
      if (i % 3 === 0) {
        w.client.drainLogs(1);
        plain.client.drainLogs(1);
      }
    }
    const two = anchored(2);
    two.w.up(two.w.sock(1));
    refuse(two.w); // were it a look, the stand-in's cover would begin here
    two.w.run(1_000);
    two.w.client.state();
    two.w.run(14_500);
    two.w.client.state();
    two.a.h.closed();
    assert.equal(two.w.generation(), 2);
  });

  it('each feed\'s queue is the rule divided by the feeds, rounded down, in notes and in bytes: all together hold no more than one did (P293) (P)', () => {
    for (const n of COUNTS) {
      const share = Math.floor(STREAM_RULES.logsQueueMax / n);
      const w = new World(n);
      w.client.start();
      w.sockets.forEach((s) => w.up(s));
      const small = logsNote(SLOT, 70, []);
      for (let k = 0; k < share + 2; k += 1) {
        w.say(w.sock(-1), small);
      }
      assert.deepEqual([w.client.stats().logs.queued, w.client.stats().logs.dropped], [share, 2], `${n} feeds`);
      if (n > 1) {
        w.say(w.sock(0), small);
        assert.equal(w.client.stats().logs.queued, share + 1, 'another feed has its own room');
        const bytes = new World(n);
        bytes.client.start();
        bytes.sockets.forEach((s) => bytes.up(s));
        const bare = logsNote(SLOT, 70, ['']);
        const big = logsNote(SLOT, 70, ['x'.repeat(STREAM_RULES.maxMessageChars - bare.length)]);
        const cost = STREAM_RULES.logsBytesPerChar * big.length + STREAM_RULES.logsBytesPerLine + STREAM_RULES.logsBytesPerNote;
        const fit = Math.floor(Math.floor(STREAM_RULES.logsQueueMaxBytes / n) / cost);
        for (let k = 0; k <= fit; k += 1) {
          bytes.say(bytes.sock(-1), big);
        }
        assert.deepEqual([bytes.client.stats().logs.queued, bytes.client.stats().logs.dropped], [fit, 1], `${n} feeds, by bytes`);
      }
    }
  });
});

describe('the group: flapping is of breaks, not of drops (P296)', () => {
  /** The one feed (or the newest connection) covers, a look sees it, it ends, a look sees that: one break. */
  const breakOnce = (w: World, s: FakeSocket): void => {
    w.up(s);
    w.client.state();
    s.h.closed();
    w.client.state();
  };

  it('the 7th break within 10 minutes tells it once, with the code and the provider; more breaks tell nothing more (P)', () => {
    const w = new World(1);
    w.client.start();
    breakOnce(w, w.sock(0));
    for (let i = 2; i <= 6; i += 1) {
      breakOnce(w, w.next());
    }
    assert.equal(w.generation(), 7);
    w.next(); // the feed's 6th reconnect: its own flapping would be told at the 7th
    assert.equal(w.count('chain-ws-flapping'), 0);
    breakOnce(w, w.sock(-1));
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-ws-flapping'), [{ code: 'chain-ws-flapping', provider: 'public-mainnet' }]);
    for (let i = 0; i < 5; i += 1) {
      breakOnce(w, w.next());
    }
    assert.equal(w.count('chain-ws-flapping'), 1);
    assert.ok(w.client.stats().reconnects > STREAM_RULES.flappingCount + 4, 'the feed itself flapped all along');
  });

  it('it is told again only once the breaks fell to 6 or fewer and crossed again (P)', () => {
    const w = new World(1);
    w.client.start();
    breakOnce(w, w.sock(0));
    for (let i = 0; i < 7; i += 1) {
      breakOnce(w, w.next());
    }
    assert.equal(w.count('chain-ws-flapping'), 1);
    const s = w.up(w.next());
    w.client.state();
    w.run(601_000); // every break so far aged out
    s.h.closed();
    w.client.state(); // the 1st of the new ones
    for (let i = 2; i <= 6; i += 1) {
      breakOnce(w, w.next());
    }
    assert.equal(w.count('chain-ws-flapping'), 1, 'six in the window');
    breakOnce(w, w.next());
    assert.equal(w.count('chain-ws-flapping'), 2, 'the seventh crosses again');
  });

  it('the window is 10 minutes, from break to break (R741) (P)', () => {
    for (const [ms, told] of [
      [599_999, 1],
      [600_001, 0],
    ] as const) {
      const w = new World(1);
      w.client.start();
      breakOnce(w, w.sock(0));
      const first = w.now;
      for (let i = 2; i <= 6; i += 1) {
        breakOnce(w, w.next());
      }
      const s = w.up(w.next());
      w.client.state();
      w.run(first + ms - w.now);
      s.h.closed();
      assert.equal(w.generation(), 8);
      assert.equal(w.count('chain-ws-flapping'), told, `${ms} ms`);
    }
  });

  it('drops without a break are no flapping, however many and on whichever feed (P)', () => {
    const { w } = anchored(3);
    for (let i = 0; i < 12; i += 1) {
      (i === 0 ? w.up(w.sock(1)) : w.up(w.next())).h.closed();
      w.client.state();
    }
    assert.ok(w.client.stats().reconnects >= 11);
    assert.equal(w.generation(), 1);
    assert.equal(w.count('chain-ws-flapping'), 0);
  });

  it('a sink that throws stops nothing: the 7th break\'s look still answers', () => {
    const w = new World(1);
    w.sinkThrows = true;
    w.client.start();
    breakOnce(w, w.sock(0));
    for (let i = 2; i <= 8; i += 1) {
      breakOnce(w, w.next());
    }
    assert.equal(w.generation(), 9);
    assert.equal(w.count('chain-ws-flapping'), 1);
  });

  it('after stop() nothing is told, though its look finds the 7th break (P)', () => {
    const w = new World(1);
    w.client.start();
    breakOnce(w, w.sock(0));
    for (let i = 2; i <= 6; i += 1) {
      breakOnce(w, w.next());
    }
    w.up(w.next());
    w.client.state();
    w.client.stop();
    const told = w.events.length;
    for (const [, look] of LOOKS) {
      look(w);
    }
    w.advance(700_000);
    assert.equal(w.client.state(), 'stopped');
    assert.equal(w.events.length, told);
    assert.equal(w.count('chain-ws-flapping'), 0);
  });
});

describe('the group: recycle and stop', () => {
  it('recycle ends every feed\'s socket, each comes back after its own wait; a feed in backoff is left alone (P297) (P)', () => {
    for (const n of COUNTS) {
      const w = new World(n);
      w.client.start();
      w.sockets.forEach((s) => w.up(s));
      w.client.state();
      w.client.recycle();
      assert.ok(w.sockets.every((s) => s.terminated));
      assert.equal(w.count('chain-ws-recycle'), n);
      assert.equal(w.client.state(), 'backoff');
      assert.equal(w.generation(), 2, 'every cover ended');
      w.client.recycle();
      assert.equal(w.count('chain-ws-recycle'), n, 'nothing to end');
      w.advance(1_000);
      assert.equal(w.sockets.length, 2 * n);
      assert.equal(w.client.stats().reconnects, n);
    }
    const { w } = anchored(3); // one live, one connecting, one in backoff
    w.sock(1).h.closed();
    w.client.recycle();
    assert.equal(w.count('chain-ws-recycle'), 2);
    assert.ok(w.sockets.every((s) => s.terminated));
  });

  it('stop ends every feed for good: no socket, no timer, no start after it (P)', () => {
    for (const n of COUNTS) {
      const { w } = anchored(n);
      w.client.stop();
      assert.equal(w.client.state(), 'stopped');
      assert.equal(w.client.stats().state, 'stopped');
      assert.ok(w.sockets.every((s) => s.terminated));
      assert.equal(w.pending().length, 0);
      w.client.start();
      w.client.recycle();
      w.advance(120_000);
      assert.equal(w.sockets.length, n);
      assert.equal(w.client.state(), 'stopped');
    }
  });

  it('notes that wait at the stop are still handed out', () => {
    const { w, a } = anchored(2);
    w.say(a, logsNote(SLOT));
    w.client.stop();
    assert.deepEqual(w.client.drainLogs(5).map((n) => n.slot), [SLOT]);
  });

  it('a feed whose stop throws does not keep the others from it; the first throw goes on after (P)', () => {
    for (const throwing of [[0], [0, 1], [1], [2], [0, 1, 2]]) {
      const w = new World(3);
      w.client.start();
      w.sockets.forEach((s) => w.up(s));
      const errors = w.pending().map((t, i) => {
        const e = new Error(`feed ${i}`);
        t.error = throwing.includes(i) ? e : null; // its watchdog's cancel throws
        return e;
      });
      assert.equal(errors.length, 3);
      assert.throws(
        () => w.client.stop(),
        (e) => e === errors[throwing[0] as number],
      );
      assert.equal(w.client.state(), 'stopped', `${throwing.join()} threw`);
      for (const i of [0, 1, 2]) {
        assert.ok(throwing.includes(i) || w.sock(i).terminated, `feed ${i} ended`);
      }
      w.advance(120_000);
      assert.equal(w.sockets.length, 3, 'and none comes back');
    }
  });
});

describe('the group: with no feed left, the first healthy one starts again after 10 ms (P300)', () => {
  /** A started group of `n` feeds, all covering for 10 s: healthy. */
  const stable = (n: number, o?: ConstructorParameters<typeof World>[1]): World => {
    const w = o === undefined ? new World(n) : new World(n, o);
    w.client.start();
    w.sockets.forEach((s) => w.up(s));
    w.client.state();
    w.run(10_000);
    assert.ok(w.sockets.length === n && w.sockets.every((s) => !s.terminated));
    return w;
  };
  /** `ms` pass; when every socket after the first `had` was asked for, in ms since `cut`. */
  const opened = (w: World, had: number, cut: number, ms: number): readonly number[] => {
    w.run(ms);
    return w.sockets.slice(had).map((s) => s.at - cut);
  };
  /** The jitters of the next waits, in the order they are asked for. */
  const jitters = (w: World, list: readonly number[]): (() => number) => {
    let asked = 0;
    w.jitter = () => {
      asked += 1;
      return list[asked - 1] ?? 0;
    };
    return () => asked;
  };
  const ORDERS = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ] as const;

  it('three healthy feeds cut in one moment, in any order: exactly the first told goes after 10 ms, the other two after their jittered wait (P)', () => {
    for (const order of ORDERS) {
      for (const how of ['closed', 'error'] as const) {
        const w = stable(3);
        const asked = jitters(w, [0.5, 0.999, 0.25]);
        for (const i of order) {
          w.sock(i).h[how]();
        }
        assert.equal(asked(), 3, 'each asks the jitter at its end');
        assert.equal(w.sockets.length, 3, 'nothing is opened inside the events');
        assert.deepEqual(opened(w, 3, w.now, 1_000), [10, 437, 999], `${how}, ${order.join()}: not the first one's 625`);
        assert.equal(asked(), 3);
      }
    }
  });

  it('the recorded cut: lives of 25.8, 14.0 and 9.3 s, oldest told first: the oldest goes after 10 ms; in any order the first healthy one told does (P)', () => {
    for (const order of ORDERS) {
      const w = new World(3);
      w.client.start();
      const cutAt = w.now + 25_800;
      const old = w.up(w.sock(0));
      w.run(11_800); // the other two were not opened within 10 s: their second connections, 1 s later
      assert.equal(w.sockets.length, 5);
      const middle = w.up(w.sock(3));
      w.run(4_700);
      const young = w.up(w.sock(4));
      w.run(9_300);
      assert.equal(w.now, cutAt);
      const feeds = [old, middle, young];
      const jitter = [0.5, 0.999, 0.25] as const;
      jitters(w, jitter);
      const first = order.find((i) => i !== 2);
      const want = order.map((i, told) => {
        const j = jitter[told] as number;
        // the young one failed once before it was live: its second failure in a row, 1 to 4 s
        return i === 2 ? 1_000 + Math.floor(j * 3_000) : i === first ? 10 : 250 + Math.floor(j * 750);
      });
      for (const i of order) {
        (feeds[i] as FakeSocket).h.closed();
      }
      assert.deepEqual(
        opened(w, 5, cutAt, 4_000),
        [...want].sort((a, b) => a - b),
        `told in the order ${order.join()}`,
      );
    }
  });

  it('two ends 9 ms apart: the first goes; 11 ms apart: it still saw the other live, and the second goes (P)', () => {
    for (const [apart, want] of [
      [9, [10, 9 + 250]],
      [11, [11 + 10, 250]],
    ] as const) {
      for (const first of [0, 1]) {
        const w = stable(2);
        const cut = w.now;
        w.sock(first).h.closed();
        w.advance(apart);
        assert.equal(w.sockets.length, 2);
        w.sock(1 - first).h.closed();
        assert.deepEqual(opened(w, 2, cut, 500), want, `${apart} ms apart, feed ${first} first`);
      }
    }
  });

  it('two cut while one lives: nobody goes early; the third, cut while they wait, does (P)', () => {
    for (const lives of [0, 1, 2]) {
      const w = stable(3);
      const cut = w.now;
      for (const i of [0, 1, 2].filter((x) => x !== lives)) {
        w.sock(i).h.closed();
      }
      w.advance(100);
      assert.equal(w.sockets.length, 3);
      w.sock(lives).h.closed();
      assert.deepEqual(opened(w, 3, cut, 500), [110, 250, 250], `feed ${lives} last`);
    }
  });

  it('another feed that is connecting, subscribing or live (its logs still waiting) says no; one in backoff does not (P)', () => {
    for (const [other, want] of [
      ['connecting', [250]],
      ['subscribing', [250]],
      ['live', [250]],
      ['backoff', [10]],
    ] as const) {
      const w = stable(2);
      w.sock(1).h.closed();
      const s = w.next();
      if (other === 'subscribing') {
        s.h.open();
      } else if (other === 'live') {
        w.slotsUp(s);
      } else if (other === 'backoff') {
        s.h.closed(); // for 1 s
      }
      const cut = w.now;
      w.sock(0).h.closed();
      assert.deepEqual(opened(w, 3, cut, 500), want, other);
    }
  });

  it('a group of one feed is always alone: 10 ms after every stable life, the long wait after a short one (P)', () => {
    const w = stable(1);
    for (const [life, wait] of [
      [10_000, 10],
      [10_000, 10],
      [9_999, 1_000],
    ] as const) {
      const had = w.sockets.length;
      w.sock(-1).h.closed();
      assert.deepEqual(opened(w, had, w.now, 10), [10]);
      w.up(w.sock(-1));
      w.run(life);
      if (wait !== 10) {
        const cut = w.now;
        w.sock(-1).h.closed();
        assert.deepEqual(opened(w, had + 1, cut, 1_500), [wait]);
      }
    }
  });

  it('an alone in the group\'s own options is never asked: the group answers for its feeds (P)', () => {
    for (const answer of [true, false]) {
      let asked = 0;
      const alone = (): boolean => {
        asked += 1;
        return answer;
      };
      const one = stable(2, { logs: [A, B], alone });
      one.sock(0).h.closed();
      assert.deepEqual(opened(one, 2, one.now, 500), [250], `the option says ${answer}, the other feed lives`);
      const both = stable(2, { logs: [A, B], alone });
      both.sockets.slice().forEach((s) => s.h.closed());
      assert.deepEqual(opened(both, 2, both.now, 500), [10, 250], `the option says ${answer}, no feed lives`);
      assert.equal(asked, 0);
    }
  });

  it('a cut and a start 10 ms later between two looks is still a break; flapping at the 7th, told when the group is asked (R789) (P)', () => {
    const w = stable(1);
    for (let i = 1; i <= 7; i += 1) {
      w.sock(-1).h.closed();
      w.advance(10);
      assert.equal(w.sockets.length, 1 + i);
      w.up(w.sock(-1)); // it covers again before anyone looked
      assert.equal(w.count('chain-ws-flapping'), 0, 'the question is no look');
      assert.equal(w.generation(), i + 1, `cut ${i}`);
      assert.equal(w.client.stats().reconnects, i);
      assert.equal(w.count('chain-ws-flapping'), i < 7 ? 0 : 1);
      w.run(10_000);
    }
    const three = stable(3);
    three.sockets.slice().forEach((s) => s.h.closed());
    assert.equal(three.client.state(), 'backoff');
    three.advance(10);
    assert.equal(three.sockets.length, 4);
    three.up(three.sock(3));
    assert.equal(three.client.state(), 'live');
    three.advance(240);
    three.sockets.slice(4).forEach((s) => three.up(s));
    assert.equal(three.client.stats().reconnects, 3);
    assert.equal(three.generation(), 2, 'three feeds cut together are one break');
  });

  it('our own endings of every feed: nobody goes early, by recycle() with all live, or all silent for 5 s (P)', () => {
    const ends: [string, (w: World) => void][] = [
      ['chain-ws-recycle', (w) => w.client.recycle()],
      ['chain-ws-stall', (w) => w.advance(5_000)],
    ];
    for (const n of COUNTS) {
      for (const [code, end] of ends) {
        const w = stable(n);
        end(w);
        assert.equal(w.count(code), n);
        assert.equal(w.client.state(), 'backoff');
        assert.deepEqual(opened(w, n, w.now, 500), new Array(n).fill(250), `${code}, ${n} feeds`);
      }
    }
  });

  it('stop() between the cut and any of the starts opens nothing more', () => {
    for (const n of COUNTS) {
      for (const ms of [0, 9, 10, 100]) {
        const w = stable(n);
        w.sockets.slice().forEach((s) => s.h.closed());
        w.advance(ms);
        const had = w.sockets.length;
        assert.equal(had, ms < 10 ? n : n + 1);
        w.client.stop();
        assert.equal(w.pending().length, 0);
        w.advance(120_000);
        assert.equal(w.sockets.length, had);
      }
    }
  });

  it('whatever the node does, every connection is asked for at the moment a small model of P292 and P300 says (property) (P)', () => {
    interface Sock {
      readonly at: number;
      liveAt: number | null;
      gone: boolean;
    }
    let early = 0;
    const step = fc.record({
      socket: fc.nat(2),
      act: fc.constantFrom('up', 'up all', 'up all', 'up all', 'cut', 'cut', 'cut all', 'wait', 'wait', 'wait', 'wait', 'recycle'),
      ms: fc.constantFrom(1, 5, 9, 11, 260, 3_000, 9_999, 10_000, 12_000, 12_000),
    });
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), fc.array(step, { minLength: 5, maxLength: 40, size: 'max' }), (n, steps) => {
        const w = new World(n); // jitter 0: 250 ms or 1 s, whatever the number of failures
        w.client.start();
        let now = w.now;
        let events: { readonly at: number; readonly go: () => void }[] = [];
        const socks: Sock[] = [];
        const open = (): void => {
          const s: Sock = { at: now, liveAt: null, gone: false };
          socks.push(s);
          events.push({
            at: now + 10_000,
            go: () => {
              if (!s.gone && s.liveAt === null) {
                end(s, false);
              }
            },
          });
        };
        const end = (s: Sock, byPeer: boolean): void => {
          const healthy = s.liveAt !== null && now - s.liveAt >= 10_000;
          s.gone = true;
          if (!healthy || !byPeer) {
            events.push({ at: now + (healthy ? 250 : 1_000), go: open });
            return;
          }
          events.push({
            at: now + 10,
            go: () => {
              if (socks.every((x) => x.gone)) {
                early += 1;
                open();
              } else {
                events.push({ at: now + 240, go: open });
              }
            },
          });
        };
        const pass = (ms: number): void => {
          const until = now + ms;
          for (;;) {
            const due = events.filter((e) => e.at <= until).sort((a, b) => a.at - b.at)[0];
            if (due === undefined) {
              break;
            }
            events = events.filter((e) => e !== due);
            now = due.at;
            due.go();
          }
          now = until;
        };
        for (let i = 0; i < n; i += 1) {
          open();
        }
        for (const { socket, act, ms } of steps) {
          const there = socks.flatMap((s, i) => (s.gone ? [] : [i]));
          const i = there[socket % Math.max(1, there.length)];
          if (act === 'wait') {
            w.run(ms);
            pass(ms);
          } else if (act === 'recycle') {
            w.client.recycle();
            there.forEach((k) => end(socks[k] as Sock, false));
          } else if (act === 'cut all') {
            for (const k of there) {
              w.sock(k).h.closed();
              end(socks[k] as Sock, true);
            }
          } else if (act === 'cut' && i !== undefined) {
            w.sock(i).h.error();
            end(socks[i] as Sock, true);
          } else if (act !== 'cut') {
            for (const k of act === 'up all' ? there : there.filter((x) => x === i)) {
              const s = socks[k] as Sock;
              if (s.liveAt === null) {
                w.up(w.sock(k));
                s.liveAt = now;
              }
            }
          }
          assert.deepEqual(w.sockets.map((s) => [s.at, s.terminated]), socks.map((s) => [s.at, s.gone]));
        }
      }),
      { numRuns: 200, seed: 2_433 },
    );
    assert.ok(early > 20, `the case itself came up ${early} times`);
  });
});
