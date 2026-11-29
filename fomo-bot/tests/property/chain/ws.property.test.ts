// The live block feed against random event sequences (docs/CHAIN_DESIGN.md s.13, step 7f): opens,
// acks, notifications, junk, errors and closes delivered to the current socket or to any older one (a
// close that never fired, events that come late), and clock steps. After every event: a reported slot
// came from the current socket, live, on a subscription that socket's ack mapped; every socket that went
// live sent slotSubscribe first and nothing else before its ack; nothing is sent on a terminated socket;
// the stream is live on at most one socket; every wait given to the timers is whole milliseconds, for any
// jitter (review AA, security 1). A recycle (review AA, risk 1) at any moment ends the current socket and
// backs off, or does nothing when no socket is active.
// Step 7h-4 (s.30.6), the same with two logs subscriptions, their acks, refusals and notifications, and the
// budget's over-share answer switching on and off: a logsSubscribe only after its socket's slot ack, and never
// while the logs are shed; a queued note only from the current, live socket, on a logs id that socket mapped
// and has not shed since, of this generation; logs never reach the slot feed; an unsubscribe only names an id
// that socket's acks gave; slotSubscribe still first and alone before the slot ack.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address } from '../../../src/core/solana.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, type SocketHandlers } from '../../../src/chain/ws.ts';

const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';

type Ev =
  | { readonly kind: 'open' | 'error' | 'closed' | 'junk'; readonly which: number }
  | { readonly kind: 'ack'; readonly which: number; readonly sub: number }
  | { readonly kind: 'note'; readonly which: number; readonly sub: number; readonly slot: number }
  | { readonly kind: 'advance'; readonly ms: number }
  | { readonly kind: 'recycle' };

const which = fc.oneof(fc.constant(-1), fc.nat({ max: 6 })); // -1: the newest socket; n: the n-th newest
const evArb: fc.Arbitrary<Ev> = fc.oneof(
  fc.record({ kind: fc.constantFrom('open' as const, 'error' as const, 'closed' as const, 'junk' as const), which }),
  fc.record({ kind: fc.constant('ack' as const), which, sub: fc.nat({ max: 4 }) }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('note' as const), which, sub: fc.nat({ max: 4 }), slot: fc.integer({ min: 1_000, max: 1_100 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.oneof(fc.nat({ max: 2_000 }), fc.constantFrom(5_000, 10_000, 61_000)) }) },
  fc.constant({ kind: 'recycle' as const }),
);

interface Sock {
  readonly h: SocketHandlers;
  readonly sent: string[];
  terminated: boolean;
  sentAfterTerminate: boolean;
  /** The subscription ids the stream accepted from this socket's acks. */
  readonly mapped: Set<number>;
  wentLive: boolean;
}

function run(events: readonly Ev[], jitter: number): void {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; live: boolean }[] = [];
  const t: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      assert.ok(Number.isInteger(ms) && ms >= 0, `every wait is whole milliseconds, as the real timers require: ${ms}`);
      const e = { at: now + ms, fn, live: true };
      timers.push(e);
      return () => {
        e.live = false;
      };
    },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      now = due.at;
      due.live = false;
      due.fn();
    }
    now = end;
    timers = timers.filter((x) => x.live);
  };
  const sockets: Sock[] = [];
  const reports: bigint[] = [];
  const stream = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, h) => {
      const s: Sock = { h, sent: [], terminated: false, sentAfterTerminate: false, mapped: new Set(), wentLive: false };
      sockets.push(s);
      return {
        send: (text) => {
          if (s.terminated) {
            s.sentAfterTerminate = true;
          }
          s.sent.push(text);
          return true;
        },
        terminate: () => {
          s.terminated = true;
        },
      };
    },
    timers: t,
    mono: { nowMs: () => now },
    jitter: () => jitter,
    slots: { report: (_c, slot) => reports.push(slot as bigint) },
    budget: { chargeStream: () => false },
    events: { event: () => undefined },
  });
  stream.start();
  for (const ev of events) {
    if (ev.kind === 'advance') {
      advance(ev.ms);
      continue;
    }
    if (ev.kind === 'recycle') {
      const was = stream.state();
      const count = sockets.length;
      stream.recycle();
      if (was === 'connecting' || was === 'subscribing' || was === 'live') {
        assert.equal(stream.state(), 'backoff');
        assert.ok(sockets[sockets.length - 1]?.terminated, 'the current socket ended');
      } else {
        assert.equal(stream.state(), was, 'no socket active: nothing changes');
      }
      assert.equal(sockets.length, count, 'no socket opened at once: the backoff comes first');
      continue;
    }
    const index = ev.which === -1 ? sockets.length - 1 : sockets.length - 1 - ev.which;
    const s = sockets[index];
    if (s === undefined) {
      continue;
    }
    const isNewest = index === sockets.length - 1;
    const before = reports.length;
    const wasLive = stream.state() === 'live';
    switch (ev.kind) {
      case 'open':
        s.h.open();
        break;
      case 'error':
        s.h.error();
        break;
      case 'closed':
        s.h.closed();
        break;
      case 'junk':
        s.h.message('{"jsonrpc":"2.0","method":"logsNotification","params":{}}');
        break;
      case 'ack':
        s.h.message(`{"jsonrpc":"2.0","result":${ev.sub},"id":1}`);
        if (!wasLive && stream.state() === 'live') {
          assert.ok(isNewest && !s.terminated, 'only the current socket can go live');
          assert.deepEqual(s.sent, [SUBSCRIBE], 'slotSubscribe first, and alone, before the ack');
          s.mapped.add(ev.sub);
          s.wentLive = true;
        }
        break;
      case 'note':
        s.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${ev.slot - 1},"root":${ev.slot - 32},"slot":${ev.slot}},"subscription":${ev.sub}}}`);
        if (reports.length > before) {
          assert.ok(isNewest && !s.terminated, 'a slot only from the current socket');
          assert.ok(s.mapped.has(ev.sub), 'a slot only from a subscription this socket mapped');
          assert.equal(stream.state(), 'live');
        }
        break;
    }
    assert.ok(reports.length <= before + 1);
    assert.ok(sockets.every((x) => !x.sentAfterTerminate), 'nothing sent on a terminated socket');
    const liveOn = sockets.filter((x) => x.wentLive && !x.terminated);
    assert.ok(liveOn.length <= 1, 'live on at most one socket');
    if (stream.state() === 'live') {
      assert.equal(liveOn[0], sockets[sockets.length - 1], 'and that is the current one');
    }
  }
  stream.stop();
  assert.ok(sockets.every((x) => x.terminated || x === sockets[sockets.length - 1]));
}

// ---- with logs (step 7h-4)

const ADDRESSES = [1, 2].map((n) => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
});
const SIG = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i * 11 + 5) & 255));
/** A logs note's slot carries its subscription id, so a queued note says which id it came on. */
const LOGS_SLOT_BASE = 5_000n;

type LogsEv =
  | Ev
  | { readonly kind: 'logsAck'; readonly which: number; readonly id: number; readonly sub: number }
  | { readonly kind: 'logsErr'; readonly which: number; readonly id: number }
  | { readonly kind: 'logsNote'; readonly which: number; readonly sub: number }
  | { readonly kind: 'share'; readonly over: boolean };

const logsSubArb = fc.oneof(fc.integer({ min: 70, max: 74 }), fc.constant(1));
const logsEvArb: fc.Arbitrary<LogsEv> = fc.oneof(
  evArb,
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('logsAck' as const), which, id: fc.integer({ min: 2, max: 9 }), sub: logsSubArb }) },
  fc.record({ kind: fc.constant('logsErr' as const), which, id: fc.integer({ min: 2, max: 9 }) }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('logsNote' as const), which, sub: logsSubArb }) },
  fc.record({ kind: fc.constant('share' as const), over: fc.boolean() }),
  fc.record({ kind: fc.constant('advance' as const), ms: fc.constantFrom(150_000, 300_000) }),
);

interface LogsSock extends Sock {
  /** The logs ids this socket's acks gave, and those mapped live (not shed since). */
  readonly acked: Set<number>;
  readonly logsMapped: Set<number>;
}

const isLogsSubscribe = (text: string): boolean => text.includes('"method":"logsSubscribe"');

function runLogs(events: readonly LogsEv[]): void {
  let now = 1_000_000;
  let over = false;
  let timers: { at: number; fn: () => void; live: boolean }[] = [];
  const t: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      assert.ok(Number.isInteger(ms) && ms >= 0);
      const e = { at: now + ms, fn, live: true };
      timers.push(e);
      return () => {
        e.live = false;
      };
    },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      now = due.at;
      due.live = false;
      due.fn();
    }
    now = end;
    timers = timers.filter((x) => x.live);
  };
  const sockets: LogsSock[] = [];
  const reports: bigint[] = [];
  let lastSeq = 0;
  let lastRound = 0;
  const stream = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    logs: ADDRESSES,
    socket: (_url, h) => {
      const s: LogsSock = { h, sent: [], terminated: false, sentAfterTerminate: false, mapped: new Set(), acked: new Set(), logsMapped: new Set(), wentLive: false };
      sockets.push(s);
      return {
        send: (text) => {
          if (s.terminated) {
            s.sentAfterTerminate = true;
          }
          if (isLogsSubscribe(text)) {
            assert.ok(stream.state() === 'live' && s === sockets[sockets.length - 1], 'a logsSubscribe only after this socket\'s slot ack');
          }
          s.sent.push(text);
          return true;
        },
        terminate: () => {
          s.terminated = true;
        },
      };
    },
    timers: t,
    mono: { nowMs: () => now },
    jitter: () => 0.5,
    slots: { report: (_c, slot) => reports.push(slot as bigint) },
    budget: { chargeStream: () => over },
    events: { event: () => undefined },
  });
  stream.start();
  for (const ev of events) {
    const newest = sockets[sockets.length - 1];
    const sentBefore = newest === undefined ? 0 : newest.sent.length;
    const socketsBefore = sockets.length;
    const reportsBefore = reports.length;
    const shedBefore = stream.stats().logs.shedding;
    const liveBefore = stream.stats().logs.live;
    if (ev.kind === 'advance') {
      advance(ev.ms);
    } else if (ev.kind === 'recycle') {
      stream.recycle();
    } else if (ev.kind === 'share') {
      over = ev.over;
    } else {
      const index = ev.which === -1 ? sockets.length - 1 : sockets.length - 1 - ev.which;
      const s = sockets[index];
      if (s === undefined) {
        continue;
      }
      const wasLive = stream.state() === 'live';
      switch (ev.kind) {
        case 'open':
          s.h.open();
          break;
        case 'error':
          s.h.error();
          break;
        case 'closed':
          s.h.closed();
          break;
        case 'junk':
          s.h.message('{"jsonrpc":"2.0","method":"logsNotification","params":{}}');
          break;
        case 'ack':
          s.h.message(`{"jsonrpc":"2.0","result":${ev.sub},"id":1}`);
          if (!wasLive && stream.state() === 'live') {
            assert.deepEqual(s.sent.slice(0, 1), [SUBSCRIBE], 'slotSubscribe first');
            s.mapped.add(ev.sub);
            s.wentLive = true;
          }
          break;
        case 'note':
          s.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${ev.slot - 1},"root":${ev.slot - 32},"slot":${ev.slot}},"subscription":${ev.sub}}}`);
          if (reports.length > reportsBefore) {
            assert.ok(index === sockets.length - 1 && !s.terminated && s.mapped.has(ev.sub), 'a slot only from the current socket\'s slot subscription');
          }
          break;
        case 'logsAck':
          s.h.message(`{"jsonrpc":"2.0","result":${ev.sub},"id":${ev.id}}`);
          if (index === socketsBefore - 1 && !s.terminated) {
            s.acked.add(ev.sub);
          }
          if (stream.stats().logs.live > liveBefore) {
            assert.ok(index === sockets.length - 1 && !s.terminated, 'mapped only on the current socket');
            assert.ok(!stream.stats().logs.shedding, 'never mapped while shed');
            s.logsMapped.add(ev.sub);
          }
          break;
        case 'logsErr':
          s.h.message(`{"jsonrpc":"2.0","error":{"code":-32603,"message":"refused"},"id":${ev.id}}`);
          break;
        case 'logsNote':
          s.h.message(
            `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${LOGS_SLOT_BASE + BigInt(ev.sub)}},"value":{"signature":"${SIG}","err":null,"logs":[]}},"subscription":${ev.sub}}}`,
          );
          assert.equal(reports.length, reportsBefore, 'logs never reach the slot feed');
          break;
      }
    }
    const shedAfter = stream.stats().logs.shedding;
    const cur = sockets[sockets.length - 1];
    if (!shedBefore && shedAfter && cur !== undefined) {
      cur.logsMapped.clear(); // shed: the logs ids are no longer live
    }
    if (newest !== undefined && newest === cur && shedAfter) {
      assert.ok(!newest.sent.slice(sentBefore).some(isLogsSubscribe), 'no logsSubscribe while the logs are shed');
    }
    for (const n of stream.drainLogs(10)) {
      const sub = Number(n.slot - LOGS_SLOT_BASE);
      assert.ok(cur !== undefined && !cur.terminated && stream.state() === 'live', 'a note only from the current, live socket');
      assert.ok(cur.logsMapped.has(sub), 'on a logs id this socket mapped and has not shed since');
      assert.equal(n.generation, stream.stats().generation);
      assert.ok(n.sub === 0 || n.sub === 1);
      assert.ok(n.seq > lastSeq && n.round >= lastRound && n.round <= stream.stats().logs.rounds, 'seq rises, rounds never go back (review AE, risk 1)');
      lastSeq = n.seq;
      lastRound = n.round;
    }
    for (const s of sockets) {
      assert.ok(!s.sentAfterTerminate, 'nothing sent on a terminated socket');
      for (const text of s.sent) {
        const m = /"method":"logsUnsubscribe","params":\[(\d+)\]/.exec(text);
        if (m !== null) {
          assert.ok(s.acked.has(Number(m[1])), 'an unsubscribe names an id this socket\'s acks gave');
        }
      }
    }
    assert.ok(stream.stats().logs.live <= 2 && stream.stats().logs.queued === 0);
  }
  stream.stop();
}

describe('the live block feed under random events', () => {
  it('slots only from the current, subscribed socket; slotSubscribe first; nothing sent on an ended socket; live on one socket at most', () => {
    const jitterArb = fc.oneof(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.constantFrom(0, 0.5, 0.123456789));
    fc.assert(fc.property(fc.array(evArb, { minLength: 5, maxLength: 120 }), jitterArb, (events, jitter) => run(events, jitter)), { numRuns: 1_000 });
  });

  it('with logs: subscribed only after the slot ack and never while shed; notes only from the current socket\'s live logs ids; never the slot feed (7h-4)', () => {
    fc.assert(fc.property(fc.array(logsEvArb, { minLength: 5, maxLength: 150 }), (events) => runLogs(events)), { numRuns: 1_000 });
  });
});
