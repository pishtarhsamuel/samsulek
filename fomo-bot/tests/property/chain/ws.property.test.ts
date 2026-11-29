// The live block feed against random event sequences (docs/CHAIN_DESIGN.md s.13, step 7f): opens,
// acks, notifications, junk, errors and closes delivered to the current socket or to any older one (a
// close that never fired, events that come late), and clock steps. After every event: a reported slot
// came from the current socket, live, on a subscription that socket's ack mapped; every socket that went
// live sent slotSubscribe first and nothing else before its ack; nothing is sent on a terminated socket;
// the stream is live on at most one socket; every wait given to the timers is whole milliseconds, for any
// jitter (review AA, security 1). A recycle (review AA, risk 1) at any moment ends the current socket and
// backs off, or does nothing when no socket is active.
// Step 7h-4 (s.30.5): the same with one or two logs subscriptions, their acks, refusals and notifications,
// and the budget's over-share answer switched on and off. Also after every event: logs requests only after
// that socket's slot ack, each naming one configured address; a logs note only from the current socket,
// live, not shedding, on an id this socket's logs ack mapped to that address; logs never reported as slots;
// the queue at most 5,000; generations never go back.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, STREAM_RULES, type SocketHandlers } from '../../../src/chain/ws.ts';

const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
// synthetic keys and a signature from bytes (the fixture scan allows no literal addresses)
const keyOf = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const ADDRS: readonly Address[] = [keyOf(1), keyOf(2)];
const SIG = base58Of(new Uint8Array(64).fill(5));

type Ev =
  | { readonly kind: 'open' | 'error' | 'closed' | 'junk'; readonly which: number }
  | { readonly kind: 'ack'; readonly which: number; readonly sub: number }
  | { readonly kind: 'note'; readonly which: number; readonly sub: number; readonly slot: number }
  | { readonly kind: 'advance'; readonly ms: number }
  | { readonly kind: 'recycle' }
  | { readonly kind: 'logsAck'; readonly which: number; readonly id: number; readonly sub: number }
  | { readonly kind: 'logsErr'; readonly which: number; readonly id: number }
  | { readonly kind: 'logsNote'; readonly which: number; readonly sub: number }
  | { readonly kind: 'over'; readonly on: boolean };

const which = fc.oneof(fc.constant(-1), fc.nat({ max: 6 })); // -1: the newest socket; n: the n-th newest
const evArb: fc.Arbitrary<Ev> = fc.oneof(
  fc.record({ kind: fc.constantFrom('open' as const, 'error' as const, 'closed' as const, 'junk' as const), which }),
  fc.record({ kind: fc.constant('ack' as const), which, sub: fc.nat({ max: 4 }) }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('note' as const), which, sub: fc.nat({ max: 4 }), slot: fc.integer({ min: 1_000, max: 1_100 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.oneof(fc.nat({ max: 2_000 }), fc.constantFrom(5_000, 10_000, 61_000, 300_000)) }) },
  fc.constant({ kind: 'recycle' as const }),
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('logsAck' as const), which, id: fc.integer({ min: 2, max: 9 }), sub: fc.integer({ min: 0, max: 24 }) }) },
  fc.record({ kind: fc.constant('logsErr' as const), which, id: fc.integer({ min: 2, max: 9 }) }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('logsNote' as const), which, sub: fc.integer({ min: 0, max: 24 }) }) },
  fc.record({ kind: fc.constant('over' as const), on: fc.boolean() }),
);

interface Sock {
  readonly h: SocketHandlers;
  readonly sent: string[];
  terminated: boolean;
  sentAfterTerminate: boolean;
  /** The subscription ids the stream accepted from this socket's acks. */
  readonly mapped: Set<number>;
  wentLive: boolean;
  /** How many messages it had sent when its slot ack made it live. */
  sentAtLive: number;
  /** Logs subscription id -> the address index this socket's logs ack mapped it to. */
  readonly logsMapped: Map<number, number>;
}

/** The address index a logsSubscribe request of this id names on this socket, or undefined. */
function requestIndex(s: Sock, id: number): number | undefined {
  for (const text of s.sent) {
    const m = JSON.parse(text) as { id: number; method: string; params?: [{ mentions: string[] }, unknown] };
    if (m.method === 'logsSubscribe' && m.id === id) {
      return ADDRS.indexOf(m.params?.[0].mentions[0] as Address);
    }
  }
  return undefined;
}

function run(events: readonly Ev[], jitter: number, logs: readonly Address[]): void {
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
  let over = false;
  const reports: bigint[] = [];
  const stream = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, h) => {
      const s: Sock = { h, sent: [], terminated: false, sentAfterTerminate: false, mapped: new Set(), wentLive: false, sentAtLive: 0, logsMapped: new Map() };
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
    budget: { chargeStream: () => over },
    events: { event: () => undefined },
    logs,
  });
  let lastGeneration = -1;
  stream.start();
  for (const ev of events) {
    if (ev.kind === 'over') {
      over = ev.on;
      continue;
    }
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
    const queuedBefore = stream.stats().logs.queued;
    const subsBefore = stream.stats().logs.subs;
    const sheddingBefore = stream.stats().logs.shedding;
    const sentBefore = s.sent.length;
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
          assert.equal(sentBefore, 1, 'one message before the ack');
          assert.equal(s.sent[0], SUBSCRIBE, 'slotSubscribe first, and alone, before the ack');
          s.mapped.add(ev.sub);
          s.wentLive = true;
          s.sentAtLive = 1;
        }
        break;
      case 'logsAck': {
        s.h.message(`{"jsonrpc":"2.0","result":${ev.sub},"id":${ev.id}}`);
        const i = requestIndex(s, ev.id);
        const subsAfter = stream.stats().logs.subs;
        if (i !== undefined && i >= 0 && subsBefore[i] !== 'on' && subsAfter[i] === 'on') {
          assert.ok(isNewest && !s.terminated && stream.state() === 'live', 'a logs ack maps only on the current, live socket');
          s.logsMapped.set(ev.sub, i);
        }
        break;
      }
      case 'logsErr':
        s.h.message(`{"jsonrpc":"2.0","error":{"code":-32603,"message":"refused"},"id":${ev.id}}`);
        break;
      case 'logsNote':
        s.h.message(`{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":1000},"value":{"signature":"${SIG}","err":null,"logs":["Program log: x"]}},"subscription":${ev.sub}}}`);
        if (stream.stats().logs.queued > queuedBefore) {
          assert.ok(isNewest && !s.terminated && stream.state() === 'live', 'a logs note only from the current, live socket');
          assert.ok(!sheddingBefore && !stream.stats().logs.shedding, 'never while shedding');
          const n = stream.drainLogs(STREAM_RULES.logsQueueMax).at(-1);
          assert.equal(n?.sub, s.logsMapped.get(ev.sub), "on an id this socket's logs ack mapped to that address");
        }
        assert.equal(reports.length, before, 'logs are never slots');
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
    for (const x of sockets) {
      x.sent.forEach((text, at) => {
        const m = JSON.parse(text) as { method: string; params?: unknown };
        if (m.method === 'logsSubscribe' || m.method === 'logsUnsubscribe') {
          assert.ok(x.wentLive && at >= x.sentAtLive, "logs requests only after that socket's slot ack");
        }
        if (m.method === 'logsSubscribe') {
          const mentions = (m.params as [{ mentions: string[] }, unknown])[0].mentions;
          assert.equal(mentions.length, 1, 'one address each');
          assert.ok(logs.includes(mentions[0] as Address), 'a configured address');
        }
      });
    }
    const st = stream.stats();
    assert.ok(st.logs.queued <= STREAM_RULES.logsQueueMax);
    assert.equal(st.logs.subs.length, logs.length);
    assert.ok(st.logs.generation >= lastGeneration, 'generations never go back');
    lastGeneration = st.logs.generation;
    const liveOn = sockets.filter((x) => x.wentLive && !x.terminated);
    assert.ok(liveOn.length <= 1, 'live on at most one socket');
    if (stream.state() === 'live') {
      assert.equal(liveOn[0], sockets[sockets.length - 1], 'and that is the current one');
    }
  }
  stream.stop();
  assert.ok(sockets.every((x) => x.terminated || x === sockets[sockets.length - 1]));
}

describe('the live block feed under random events', () => {
  it('slots only from the current, subscribed socket; slotSubscribe first; nothing sent on an ended socket; live on one socket at most', () => {
    const jitterArb = fc.oneof(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.constantFrom(0, 0.5, 0.123456789));
    fc.assert(fc.property(fc.array(evArb, { minLength: 5, maxLength: 120 }), jitterArb, (events, jitter) => run(events, jitter, [])), { numRuns: 1_000 });
  });

  it('with logs subscriptions (step 7h-4): logs only after the slot ack, notes only from a mapped id on the current socket, never while shedding, never as slots', () => {
    const jitterArb = fc.oneof(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.constantFrom(0, 0.5));
    fc.assert(
      fc.property(fc.array(evArb, { minLength: 5, maxLength: 160 }), jitterArb, fc.constantFrom(1, 2), (events, jitter, n) => run(events, jitter, ADDRS.slice(0, n))),
      { numRuns: 1_000 },
    );
  });
});
