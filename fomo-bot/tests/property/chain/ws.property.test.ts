// The live block feed against random event sequences (docs/CHAIN_DESIGN.md s.13, step 7f; with its logs
// subscriptions since step 7h-4, s.30.5): opens, acks, notifications, junk, errors and closes delivered to
// the current socket or to any older one (a close that never fired, events that come late), answers to the
// logs requests, logs notifications, over-share readings and clock steps. After every event: a reported
// slot came from the current socket, live, on a subscription that socket's ack mapped, and only from a
// slotNotification; every socket sent slotSubscribe first and nothing else before its ack; nothing is sent
// on a terminated socket; the stream is live on at most one socket; every wait given to the timers is whole
// milliseconds, for any jitter (review AA, security 1); every client message is under 4,000 bytes; a logs
// request goes only to a socket that went live, names one configured address, and a logsSubscribe is never
// sent within 5 minutes of an over-share reading; while shedding no logs subscription is mapped; a queued
// logs note came from the current live socket, on an id that socket's node gave to a logsSubscribe for that
// address since the id's last unsubscribe there, with the socket's generation; no unsubscribe names a slot id; logs
// never feed the watchdog (live means a slot or the ack less than 6 s ago); at most 2 logs subscriptions,
// at most 5,000 notes queued. A recycle (review AA, risk 1) at any moment ends the current socket and backs
// off, or does nothing when no socket is active.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { address, signature } from '../../../src/core/solana.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { untrustedText } from '../../../src/chain/decode.ts';
import { createStreamClient, STREAM_RULES, type SocketHandlers } from '../../../src/chain/ws.ts';

const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const keyOf = (n: number): string => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const ADDRESSES = [keyOf(1), keyOf(2)];
const SIG = (() => {
  const b = new Uint8Array(64);
  b[0] = 5;
  return signature(base58Of(b));
})();

type Ev =
  | { readonly kind: 'open' | 'error' | 'closed' | 'junk'; readonly which: number }
  | { readonly kind: 'ack'; readonly which: number; readonly sub: number }
  | { readonly kind: 'note'; readonly which: number; readonly sub: number; readonly slot: number }
  | { readonly kind: 'answer'; readonly which: number; readonly pick: number; readonly as: 'id' | 'true' | 'error'; readonly sub: number }
  | { readonly kind: 'logs'; readonly which: number; readonly sub: number; readonly slot: number }
  | { readonly kind: 'over'; readonly on: boolean }
  | { readonly kind: 'advance'; readonly ms: number }
  | { readonly kind: 'recycle' };

const which = fc.oneof(fc.constant(-1), fc.nat({ max: 6 })); // -1: the newest socket; n: the n-th newest
const logsSub = fc.integer({ min: 100, max: 104 });
const evArb: fc.Arbitrary<Ev> = fc.oneof(
  fc.record({ kind: fc.constantFrom('open' as const, 'error' as const, 'closed' as const, 'junk' as const), which }),
  fc.record({ kind: fc.constant('ack' as const), which, sub: fc.nat({ max: 4 }) }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('note' as const), which, sub: fc.nat({ max: 4 }), slot: fc.integer({ min: 1_000, max: 1_100 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('answer' as const), which, pick: fc.nat({ max: 7 }), as: fc.constantFrom('id' as const, 'id' as const, 'true' as const, 'error' as const), sub: fc.oneof({ weight: 4, arbitrary: logsSub }, { weight: 1, arbitrary: fc.nat({ max: 4 }) }) }) }, // now and then a slot id
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('logs' as const), which, sub: logsSub, slot: fc.integer({ min: 1_000, max: 1_100 }) }) },
  fc.record({ kind: fc.constant('over' as const), on: fc.boolean() }),
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.oneof(fc.nat({ max: 2_000 }), fc.constantFrom(5_000, 10_000, 61_000, 150_000, 300_000)) }) },
  fc.constant({ kind: 'recycle' as const }),
);

interface Request {
  readonly id: bigint;
  readonly method: 'logsSubscribe' | 'logsUnsubscribe';
  /** logsSubscribe: the address's index in ADDRESSES; logsUnsubscribe: the subscription id it names. */
  readonly arg: bigint;
}

interface Sock {
  readonly h: SocketHandlers;
  readonly sent: string[];
  readonly requests: Request[];
  terminated: boolean;
  sentAfterTerminate: boolean;
  /** The subscription ids the stream accepted from this socket's slot acks. */
  readonly mapped: Set<number>;
  /**
   * For each logs subscription id: the address indexes whose logsSubscribe this socket's node answered with it
   * since its last logsUnsubscribe on this socket (the node shares one id per address and may give an ended
   * id again).
   */
  readonly grants: Map<bigint, Set<bigint>>;
  /** Logs requests sent on this socket and not answered yet. */
  readonly unanswered: Set<bigint>;
  wentLive: boolean;
  generation: number;
}

/** A sent logs request, parsed, after the checks every logs request must pass. */
function readRequest(text: string): Request {
  const v = parseLossless(text) as { readonly [k: string]: Json };
  assert.equal(v['jsonrpc'], '2.0');
  const id = v['id'];
  const params = v['params'] as readonly Json[];
  assert.ok(typeof id === 'bigint' && id >= 2n);
  if (v['method'] === 'logsSubscribe') {
    assert.equal(stringifyLossless(params[1] as Json), '{"commitment":"confirmed"}');
    const mentions = (params[0] as { readonly [k: string]: Json })['mentions'] as readonly string[];
    assert.equal(mentions.length, 1, 'one address each');
    const index = ADDRESSES.indexOf(mentions[0] as string);
    assert.ok(index >= 0, 'a configured address');
    return { id, method: 'logsSubscribe', arg: BigInt(index) };
  }
  assert.equal(v['method'], 'logsUnsubscribe');
  assert.equal(params.length, 1);
  return { id, method: 'logsUnsubscribe', arg: params[0] as bigint };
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
  const sockets: Sock[] = [];
  const reports: bigint[] = [];
  let overShare = false;
  let lastOverAt: number | null = null;
  /** When the current live socket last had its ack or a reported slot: the watchdog's only food. */
  let beatAt = 0;
  const stream = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, h) => {
      const s: Sock = { h, sent: [], requests: [], terminated: false, sentAfterTerminate: false, mapped: new Set(), grants: new Map(), unanswered: new Set(), wentLive: false, generation: 0 };
      sockets.push(s);
      return {
        send: (text) => {
          if (s.terminated) {
            s.sentAfterTerminate = true;
          }
          assert.ok(new TextEncoder().encode(text).byteLength < STREAM_RULES.maxClientMessageBytes, 'every client message is under 4,000 bytes');
          if (s.sent.length > 0) {
            const r = readRequest(text);
            if (r.method === 'logsSubscribe') {
              assert.ok(lastOverAt === null || now - lastOverAt >= STREAM_RULES.logsShedMs, 'never within 5 minutes of an over-share reading');
            } else {
              assert.ok(!s.mapped.has(Number(r.arg)), 'never the slot subscription');
              s.grants.delete(r.arg);
            }
            s.requests.push(r);
            s.unanswered.add(r.id);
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
    budget: {
      chargeStream: () => {
        if (overShare) {
          lastOverAt = now;
        }
        return overShare;
      },
    },
    events: { event: () => undefined },
    logs: ADDRESSES.map((a) => address(a)),
  });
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
  stream.start();
  for (const ev of events) {
    const before = reports.length;
    if (ev.kind === 'advance') {
      advance(ev.ms);
    } else if (ev.kind === 'over') {
      overShare = ev.on;
    } else if (ev.kind === 'recycle') {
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
    } else {
      const index = ev.which === -1 ? sockets.length - 1 : sockets.length - 1 - ev.which;
      const s = sockets[index];
      if (s === undefined) {
        continue;
      }
      const isNewest = index === sockets.length - 1;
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
        case 'ack': {
          const sentBefore = [...s.sent];
          s.h.message(`{"jsonrpc":"2.0","result":${ev.sub},"id":1}`);
          if (!wasLive && stream.state() === 'live') {
            assert.ok(isNewest && !s.terminated, 'only the current socket can go live');
            assert.deepEqual(sentBefore, [SUBSCRIBE], 'slotSubscribe first, and alone, before the ack');
            s.mapped.add(ev.sub);
            s.wentLive = true;
            s.generation = stream.stats().generation;
            beatAt = now;
          }
          break;
        }
        case 'note':
          s.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${ev.slot - 1},"root":${ev.slot - 32},"slot":${ev.slot}},"subscription":${ev.sub}}}`);
          if (reports.length > before) {
            assert.ok(isNewest && !s.terminated, 'a slot only from the current socket');
            assert.ok(s.mapped.has(ev.sub), 'a slot only from a subscription this socket mapped');
            assert.equal(stream.state(), 'live');
            beatAt = now;
          }
          break;
        case 'answer': {
          const r = s.requests[ev.pick % Math.max(1, s.requests.length)];
          if (r === undefined) {
            break;
          }
          const result = ev.as === 'true' ? 'true' : String(ev.sub);
          const first = s.unanswered.delete(r.id); // a second answer to one request is no answer
          if (first && r.method === 'logsSubscribe' && ev.as === 'id') {
            const id = BigInt(ev.sub);
            s.grants.set(id, new Set([...(s.grants.get(id) ?? []), r.arg])); // before the message: an unsubscribe it causes ends the grant
          }
          s.h.message(ev.as === 'error' ? `{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid Request"},"id":${r.id}}` : `{"jsonrpc":"2.0","result":${result},"id":${r.id}}`);
          break;
        }
        case 'logs': {
          s.h.message(`{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":${ev.slot}},"value":{"signature":"${SIG}","err":null,"logs":["Program log: x"]}},"subscription":${ev.sub}}}`);
          const notes = stream.drainLogs(STREAM_RULES.logsQueueMax);
          assert.ok(notes.length <= 1);
          for (const n of notes) {
            const sub: bigint = BigInt(ev.sub);
            assert.ok(isNewest && !s.terminated && stream.state() === 'live', 'a note only from the current, live socket');
            assert.ok(s.grants.get(sub)?.has(BigInt(n.sub)) === true, "on an id its node gave to that address's logsSubscribe since the id's last unsubscribe");
            assert.equal(n.generation, s.generation);
            assert.equal(n.slot, BigInt(ev.slot));
          }
          break;
        }
      }
    }
    if (ev.kind !== 'note') {
      assert.equal(reports.length, before, 'only a slotNotification feeds the slot feed');
    }
    assert.ok(reports.length <= before + 1);
    assert.ok(sockets.every((x) => !x.sentAfterTerminate), 'nothing sent on a terminated socket');
    assert.ok(
      sockets.every((x) => x.sent.length <= 1 || (x.sent[0] === SUBSCRIBE && x.wentLive)),
      'logs requests only after slotSubscribe, on a socket that went live',
    );
    const liveOn = sockets.filter((x) => x.wentLive && !x.terminated);
    assert.ok(liveOn.length <= 1, 'live on at most one socket');
    const st = stream.stats();
    if (stream.state() === 'live') {
      assert.equal(liveOn[0], sockets[sockets.length - 1], 'and that is the current one');
      assert.ok(now - beatAt < 6_000, 'live only with a slot or the ack less than 6 s ago: logs never feed the watchdog');
    }
    assert.ok(st.logs.active <= 2 && st.logs.queued <= STREAM_RULES.logsQueueMax);
    if (st.logs.shedding) {
      assert.equal(st.logs.active, 0, 'while shedding no logs subscription is mapped');
    }
  }
  stream.stop();
  assert.ok(sockets.every((x) => x.terminated || x === sockets[sockets.length - 1]));
}

describe('the live block feed under random events', () => {
  it('slots only from the current, subscribed socket; slotSubscribe first; nothing sent on an ended socket; live on one socket at most; the logs as designed', () => {
    const jitterArb = fc.oneof(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.constantFrom(0, 0.5, 0.123456789));
    fc.assert(fc.property(fc.array(evArb, { minLength: 5, maxLength: 120 }), jitterArb, (events, jitter) => run(events, jitter)), { numRuns: 1_000 });
  });
});

// ---- the logs notification decoder: a random valid note is queued exactly; a structural mutation never is

interface NoteSpec {
  readonly slot: bigint;
  readonly sig: Uint8Array;
  readonly err: Json;
  readonly logs: readonly string[];
}

const noteArb: fc.Arbitrary<NoteSpec> = fc.record({
  slot: fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }),
  sig: fc.uint8Array({ minLength: 64, maxLength: 64 }),
  err: fc.constantFrom<Json>(null, 'InvalidAccountForFee', { InstructionError: [0n, { Custom: 1n }] }, { InstructionError: [3n, 'Custom'] }, { InsufficientFundsForRent: { account_index: 2n } }),
  logs: fc.array(fc.string({ maxLength: 40 }), { maxLength: 8 }),
});

type Path = 'top' | 'params' | 'result' | 'context' | 'value';
const PATHS: readonly Path[] = ['top', 'params', 'result', 'context', 'value'];
/** A value no field of that name may hold. */
const WRONG: Readonly<Record<string, Json>> = {
  jsonrpc: 2n,
  method: null,
  params: [],
  result: 'x',
  subscription: '101',
  context: null,
  value: 7n,
  slot: '1',
  signature: 7n,
  err: [],
  logs: {},
};

function noteObject(n: NoteSpec): { [k: string]: Json } {
  return {
    jsonrpc: '2.0',
    method: 'logsNotification',
    params: { result: { context: { slot: n.slot }, value: { signature: base58Of(n.sig), err: n.err, logs: n.logs } }, subscription: 101n },
  };
}

function objectAt(top: { [k: string]: Json }, p: Path): { [k: string]: Json } {
  const params = top['params'] as { [k: string]: Json };
  const result = params['result'] as { [k: string]: Json };
  return p === 'top' ? top : p === 'params' ? params : p === 'result' ? result : (result[p] as { [k: string]: Json });
}

describe('the logs notification decoder under random notes', () => {
  it('a random valid note is queued exactly; a key removed, added or of a wrong type at any level is dropped as malformed', () => {
    const op = fc.constantFrom('remove' as const, 'add' as const, 'retype' as const);
    fc.assert(
      fc.property(noteArb, fc.constantFrom(...PATHS), op, fc.nat(), (n, path, kind, pick) => {
        let now = 0;
        let h: SocketHandlers | null = null;
        const stream = createStreamClient({
          endpoint: PUBLIC_MAINNET,
          socket: (_u, handlers) => {
            h = handlers;
            return { send: () => true, terminate: () => undefined };
          },
          timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined },
          mono: { nowMs: () => now },
          jitter: () => 0,
          slots: { report: () => undefined },
          budget: { chargeStream: () => false },
          events: { event: () => undefined },
          logs: [address(ADDRESSES[0])],
        });
        stream.start();
        const sock = h as unknown as SocketHandlers;
        sock.open();
        sock.message('{"jsonrpc":"2.0","result":7,"id":1}');
        sock.message('{"jsonrpc":"2.0","result":101,"id":2}');
        now += 1;
        sock.message(stringifyLossless(noteObject(n)));
        const [got] = stream.drainLogs(5);
        assert.ok(got !== undefined);
        assert.equal(got.slot, n.slot);
        assert.equal(got.signature, base58Of(n.sig));
        assert.deepEqual(got.logs.map((l) => untrustedText(l)), n.logs, "the text itself: every wrapper is an empty object, so only untrustedText tells lines apart");
        assert.equal(got.err === null, n.err === null);
        const top = noteObject(n);
        const o = objectAt(top, path);
        const keys = Object.keys(o);
        const key = keys[pick % keys.length] as string;
        if (kind === 'remove') {
          delete o[key];
        } else if (kind === 'add') {
          o['extra'] = 1n;
        } else {
          o[key] = WRONG[key] as Json;
        }
        const malformed = stream.stats().dropped.malformed;
        sock.message(stringifyLossless(top));
        assert.deepEqual(stream.drainLogs(5), [], `${kind} ${path}.${key}`);
        assert.equal(stream.stats().dropped.malformed, malformed + 1);
      }),
      { numRuns: 1_000 },
    );
  });
});
