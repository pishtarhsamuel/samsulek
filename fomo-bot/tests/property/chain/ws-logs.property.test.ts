// The live block feed with logs subscriptions against random events (docs/CHAIN_DESIGN.md s.30.6, step
// 7h-4): opens, slot and logs acks, refusals, unsubscribe answers, slot and logs notifications, junk,
// errors and closes delivered to the current socket or to an older one, over-share answers turning on and
// off, clock steps and recycles. After every event: a queued logs notification came from the current,
// live socket, on an id that socket's ack gave to a logsSubscribe sent on it, for the address that request
// named, and never unsubscribed; logs requests go out only after that socket's slot ack; no logsSubscribe
// goes out while the logs are shed; at most 2 logs subscriptions are held; a logs event never reports a
// slot nor feeds the watchdog; nothing is sent on an ended socket. And: a random valid notification is
// queued with exactly its values, a random structural mutation of one never is.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, signature, type Address } from '../../../src/core/solana.ts';
import { untrustedText } from '../../../src/chain/decode.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, type SocketHandlers, type StreamClient } from '../../../src/chain/ws.ts';

const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};
const ADDRESSES = [key(1), key(2)] as const;
const SIG = base58Of(new Uint8Array(64).fill(5));
const LOGS_SUB = /^\{"jsonrpc":"2\.0","id":(\d+),"method":"logsSubscribe","params":\[\{"mentions":\["([1-9A-HJ-NP-Za-km-z]+)"\]\},\{"commitment":"confirmed"\}\]\}$/;
const LOGS_UNSUB = /^\{"jsonrpc":"2\.0","id":(\d+),"method":"logsUnsubscribe","params":\[(\d+)\]\}$/;

type Ev =
  | { readonly kind: 'open' | 'error' | 'closed' | 'junk'; readonly which: number }
  | { readonly kind: 'ack'; readonly which: number; readonly sub: number }
  | { readonly kind: 'note'; readonly which: number; readonly sub: number; readonly slot: number }
  | { readonly kind: 'logsAnswer'; readonly which: number; readonly id: number; readonly answer: 'id' | 'true' | 'error'; readonly sub: number }
  | { readonly kind: 'logsNote'; readonly which: number; readonly sub: number }
  | { readonly kind: 'over'; readonly on: boolean }
  | { readonly kind: 'advance'; readonly ms: number }
  | { readonly kind: 'recycle' };

// mostly the newest socket, so sequences get far enough to map and queue logs; sometimes an older one
const which = fc.oneof({ weight: 8, arbitrary: fc.constant(-1) }, { weight: 2, arbitrary: fc.nat({ max: 4 }) }); // -1: the newest; n: the n-th newest
// slot subscriptions 0 or 1; logs ids mostly 10 or 11, sometimes any of 0..14 (so a logs ack can collide
// with the slot subscription, or repeat an id already given)
const slotSubArb = fc.nat({ max: 1 });
const subArb = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(10, 11) }, { weight: 2, arbitrary: fc.nat({ max: 14 }) });
const idArb = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(2, 3) }, { weight: 2, arbitrary: fc.integer({ min: 4, max: 9 }) });
/** "ready": open the newest socket, acknowledge slotSubscribe as 0 and the logs requests 2 and 3 as 10 and 11. */
const READY: readonly Ev[] = [
  { kind: 'open', which: -1 },
  { kind: 'ack', which: -1, sub: 0 },
  { kind: 'logsAnswer', which: -1, id: 2, answer: 'id', sub: 10 },
  { kind: 'logsAnswer', which: -1, id: 3, answer: 'id', sub: 11 },
];
const evArb: fc.Arbitrary<readonly Ev[]> = fc.oneof(
  { weight: 2, arbitrary: fc.constant(READY) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom('open' as const, 'error' as const, 'closed' as const, 'junk' as const), which }).map((e) => [e]) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('ack' as const), which, sub: slotSubArb }).map((e) => [e]) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('note' as const), which, sub: slotSubArb, slot: fc.integer({ min: 1_000, max: 1_100 }) }).map((e) => [e]) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('logsAnswer' as const), which, id: idArb, answer: fc.constantFrom('id' as const, 'id' as const, 'true' as const, 'error' as const), sub: subArb }).map((e) => [e]) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('logsNote' as const), which, sub: subArb }).map((e) => [e]) },
  // over-share mostly off, so the logs are held long enough to be seen; on now and then
  fc.record({ kind: fc.constant('over' as const), on: fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }) }).map((e) => [e]),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.oneof({ weight: 8, arbitrary: fc.nat({ max: 2_000 }) }, { weight: 1, arbitrary: fc.constantFrom(5_000, 61_000, 300_000) }) }).map((e) => [e]) },
  fc.constant([{ kind: 'recycle' as const }]),
);

interface Sock {
  readonly h: SocketHandlers;
  readonly sent: string[];
  terminated: boolean;
  sentAfterTerminate: boolean;
  wentLive: boolean;
  /** Logs subscription ids this socket's acks gave, each with the address its request named. */
  readonly acked: Map<number, string>;
}

function logsRequests(s: Sock): { subs: Map<number, string>; unsubs: Set<number>; subCount: number } {
  const subs = new Map<number, string>();
  const unsubs = new Set<number>();
  let subCount = 0;
  for (const text of s.sent) {
    const m = LOGS_SUB.exec(text);
    if (m !== null) {
      subs.set(Number(m[1]), m[2] as string);
      subCount += 1;
    }
    const u = LOGS_UNSUB.exec(text);
    if (u !== null) {
      unsubs.add(Number(u[2]));
    }
  }
  return { subs, unsubs, subCount };
}

function run(events: readonly Ev[]): void {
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
  const sockets: Sock[] = [];
  const reports: bigint[] = [];
  const stream: StreamClient = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, h) => {
      const s: Sock = { h, sent: [], terminated: false, sentAfterTerminate: false, wentLive: false, acked: new Map() };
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
    jitter: () => 0.5,
    slots: { report: (_c, slot) => reports.push(slot as bigint) },
    budget: { chargeStream: () => over },
    events: { event: () => undefined },
    logs: ADDRESSES,
  });
  stream.start();
  for (const ev of events) {
    const sheddingBefore = stream.stats().logs.shedding;
    const subsBefore = sockets.map((s) => logsRequests(s).subCount);
    const reportsBefore = reports.length;
    const lastSlotBefore = stream.stats().lastSlotAtMs;
    if (ev.kind === 'advance') {
      advance(ev.ms);
    } else if (ev.kind === 'recycle') {
      stream.recycle();
    } else if (ev.kind === 'over') {
      over = ev.on;
    } else {
      const index = ev.which === -1 ? sockets.length - 1 : sockets.length - 1 - ev.which;
      const s = sockets[index];
      if (s === undefined) {
        continue;
      }
      const isNewest = index === sockets.length - 1;
      const wasLive = stream.state() === 'live';
      const sentBefore = [...s.sent];
      const received = stream.stats().logs.received;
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
            assert.deepEqual(sentBefore, [SUBSCRIBE], 'slotSubscribe first, and alone, before the ack: no logs request before it');
            s.wentLive = true;
          }
          break;
        case 'note':
          s.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${ev.slot - 1},"root":${ev.slot - 32},"slot":${ev.slot}},"subscription":${ev.sub}}}`);
          break;
        case 'logsAnswer': {
          const refusedBefore = stream.stats().logs.refused;
          const subscribedBefore = stream.stats().logs.subscribed;
          const text =
            ev.answer === 'id'
              ? `{"jsonrpc":"2.0","result":${ev.sub},"id":${ev.id}}`
              : ev.answer === 'true'
                ? `{"jsonrpc":"2.0","result":true,"id":${ev.id}}`
                : `{"jsonrpc":"2.0","error":{"code":-32602,"message":"no"},"id":${ev.id}}`;
          s.h.message(text);
          if (stream.stats().logs.subscribed > subscribedBefore) {
            // the stream mapped it: it must be an id answered to a logsSubscribe sent on this, the current socket
            const asked = logsRequests(s).subs.get(ev.id);
            assert.ok(isNewest && !s.terminated && asked !== undefined && ev.answer === 'id', 'mapped only for our own logsSubscribe');
            assert.equal(stream.stats().logs.refused, refusedBefore);
            s.acked.set(ev.sub, asked);
          }
          break;
        }
        case 'logsNote':
          s.h.message(`{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":1050},"value":{"signature":"${SIG}","err":null,"logs":["x"]}},"subscription":${ev.sub}}}`);
          if (stream.stats().logs.received > received) {
            assert.equal(stream.stats().logs.received, received + 1);
            assert.ok(isNewest && !s.terminated && stream.state() === 'live', 'a logs notification only from the current, live socket');
            const named = s.acked.get(ev.sub);
            assert.ok(named !== undefined, 'on an id this socket acknowledged for a logsSubscribe');
            assert.ok(!logsRequests(s).unsubs.has(ev.sub), 'never one unsubscribed');
            const queued = stream.drainLogs(5_000);
            const last = queued.at(-1);
            assert.equal(ADDRESSES[last?.sub ?? -1], named, 'for the address its request named');
            assert.equal(last?.generation, stream.stats().generation);
          }
          break;
      }
    }
    if (sheddingBefore && stream.stats().logs.shedding) {
      assert.deepEqual(
        sockets.map((s) => logsRequests(s).subCount),
        [...subsBefore, ...sockets.slice(subsBefore.length).map(() => 0)],
        'no logsSubscribe while shed',
      );
    }
    if (ev.kind === 'logsNote' || ev.kind === 'logsAnswer') {
      assert.equal(reports.length, reportsBefore, 'logs never report a slot');
      assert.equal(stream.stats().lastSlotAtMs, lastSlotBefore, 'nor feed the watchdog');
    }
    assert.ok(stream.stats().logs.subscribed <= 2);
    for (const s of sockets) {
      assert.ok(!s.sentAfterTerminate, 'nothing sent on a terminated socket');
      const r = logsRequests(s);
      if (r.subCount > 0) {
        assert.equal(s.sent[0], SUBSCRIBE, 'slotSubscribe first');
        assert.ok(s.wentLive, 'logs requests only on a socket that went live');
      }
    }
  }
  stream.stop();
}

describe('the live block feed with logs under random events', () => {
  it('logs only from the current socket on its own acknowledged ids; requests after the slot ack; none while shed; slots never from logs', () => {
    fc.assert(fc.property(fc.array(evArb, { minLength: 5, maxLength: 120 }), (groups) => run(groups.flat())), { numRuns: 1_000 });
  });
});

// ---- a random logs notification, valid or structurally mutated

type Mutable = { [k: string]: Mutable } | Mutable[] | string | bigint | boolean | null;

interface NoteSpec {
  slot: bigint;
  sig: Uint8Array;
  err: 'none' | 'unit' | 'instruction' | 'custom';
  index: number;
  code: number;
  logs: string[];
}

const I63_MAX = (1n << 63n) - 1n;
const noteArb: fc.Arbitrary<NoteSpec> = fc.record({
  slot: fc.oneof(fc.bigInt({ min: 0n, max: I63_MAX }), fc.constantFrom(0n, I63_MAX)),
  sig: fc.uint8Array({ minLength: 64, maxLength: 64 }),
  err: fc.constantFrom('none' as const, 'unit' as const, 'instruction' as const, 'custom' as const),
  index: fc.nat({ max: 255 }),
  code: fc.nat({ max: 4_294_967_295 }),
  logs: fc.array(fc.string({ maxLength: 40 }), { maxLength: 8 }),
});

function noteObject(n: NoteSpec, sub: bigint): { [k: string]: Mutable } {
  const err: Mutable =
    n.err === 'none' ? null : n.err === 'unit' ? 'InvalidAccountForFee' : n.err === 'instruction' ? { InstructionError: [BigInt(n.index), 'InvalidArgument'] } : { InstructionError: [BigInt(n.index), { Custom: BigInt(n.code) }] };
  return {
    jsonrpc: '2.0',
    method: 'logsNotification',
    params: { result: { context: { slot: n.slot }, value: { signature: base58Of(n.sig), err, logs: [...n.logs] } }, subscription: sub },
  };
}

const RESPELL = '"@@respell@@"';
function textOf(v: Mutable): string {
  if (v === null || typeof v === 'boolean') {
    return String(v);
  }
  if (typeof v === 'bigint') {
    return v.toString();
  }
  if (typeof v === 'string') {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return `[${v.map(textOf).join(',')}]`;
  }
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${textOf(x)}`).join(',')}}`;
}

function otherType(v: Mutable, pick: number): Mutable {
  const pool: Mutable[] = typeof v === 'bigint' ? ['7', null, true, [], {}] : typeof v === 'string' ? [7n, null, true, [], {}] : typeof v === 'boolean' ? ['true', 0n, null, []] : v === null ? ['x', 7n, true, []] : Array.isArray(v) ? ['x', null, {}, 7n] : ['x', null, [], 7n];
  return pool[pick % pool.length] as Mutable;
}

interface Mutation {
  target: 'top' | 'params' | 'result' | 'context' | 'value' | 'line';
  op: 'remove' | 'add' | 'rename' | 'retype' | 'respell';
  keyPick: number;
  valuePick: number;
  form: string;
}

const mutationArb: fc.Arbitrary<Mutation> = fc.record({
  target: fc.constantFrom('top' as const, 'params' as const, 'result' as const, 'context' as const, 'value' as const, 'line' as const),
  op: fc.constantFrom('remove' as const, 'add' as const, 'rename' as const, 'retype' as const, 'respell' as const),
  keyPick: fc.nat(),
  valuePick: fc.nat(),
  form: fc.constantFrom('e0', '.0', 'string', 'E+0', '.00'),
});

/** Applies the mutation in place; returns the respelled integer's text for the marker, or null. */
function mutate(top: { [k: string]: Mutable }, m: Mutation): string | null {
  const params = top['params'] as { [k: string]: Mutable };
  const result = params['result'] as { [k: string]: Mutable };
  const value = result['value'] as { [k: string]: Mutable };
  const logs = value['logs'] as Mutable[];
  if (m.target === 'line' && logs.length > 0) {
    const i = m.keyPick % logs.length;
    logs[i] = otherType(logs[i] as Mutable, m.valuePick);
    return null;
  }
  const obj = m.target === 'params' ? params : m.target === 'result' ? result : m.target === 'context' ? (result['context'] as { [k: string]: Mutable }) : m.target === 'value' ? value : top;
  const keys = Object.keys(obj);
  const k = keys[m.keyPick % keys.length] as string;
  /** Another type; for `err`, never null, which is a valid error field ("no error"). */
  const retype = (name: string): void => {
    const errPool: Mutable[] = [7n, true, [], {}, 'x'];
    obj[name] = obj === value && name === 'err' ? (errPool[m.valuePick % errPool.length] as Mutable) : otherType(obj[name] as Mutable, m.valuePick);
  };
  switch (m.op) {
    case 'remove':
      delete obj[k];
      return null;
    case 'add':
      obj[`extra${m.valuePick % 3}`] = 1n;
      return null;
    case 'rename':
      obj[`${k}X`] = obj[k] as Mutable;
      delete obj[k];
      return null;
    case 'retype':
      retype(k);
      return null;
    case 'respell': {
      const ints = keys.filter((x) => typeof obj[x] === 'bigint');
      if (ints.length === 0) {
        retype(k); // nothing to respell here: retype instead
        return null;
      }
      const name = ints[m.valuePick % ints.length] as string;
      const n = obj[name] as bigint;
      obj[name] = '@@respell@@';
      return m.form === 'string' ? `"${n}"` : `${n}${m.form}`;
    }
  }
}

/** A stream with A's logs subscription acknowledged as 70: live, nothing queued. */
function subscribedStream(): { stream: StreamClient; deliver: (text: string) => void } {
  let h: SocketHandlers | null = null;
  const stream = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, handlers) => {
      h = handlers;
      return { send: () => true, terminate: () => undefined };
    },
    timers: { timeoutSignal: () => new AbortController().signal, after: () => () => undefined },
    mono: { nowMs: () => 0 },
    jitter: () => 0,
    slots: { report: () => undefined },
    budget: { chargeStream: () => false },
    events: { event: () => undefined },
    logs: [ADDRESSES[0]],
  });
  stream.start();
  const deliver = (text: string): void => (h as unknown as SocketHandlers).message(text);
  (h as unknown as SocketHandlers).open();
  deliver('{"jsonrpc":"2.0","result":7,"id":1}');
  deliver('{"jsonrpc":"2.0","result":70,"id":2}');
  assert.equal(stream.stats().logs.subscribed, 1);
  return { stream, deliver };
}

describe('a logs notification against random values and mutations', () => {
  it('a valid one is queued with exactly its values', () => {
    fc.assert(
      fc.property(noteArb, (n) => {
        const { stream, deliver } = subscribedStream();
        deliver(textOf(noteObject(n, 70n)));
        const [q] = stream.drainLogs(5);
        assert.ok(q !== undefined);
        assert.equal(q.slot, n.slot);
        assert.equal(q.signature, signature(base58Of(n.sig)));
        assert.deepEqual(q.logs.map(untrustedText), n.logs);
        const want = n.err === 'none' ? null : n.err === 'unit' ? { kind: 'unit', name: 'InvalidAccountForFee' } : n.err === 'instruction' ? { kind: 'instruction', index: n.index, custom: null, name: 'InvalidArgument' } : { kind: 'instruction', index: n.index, custom: n.code, name: null };
        assert.deepEqual(q.err, want);
        assert.deepEqual([q.sub, q.generation], [0, 1]);
      }),
      { numRuns: 1_000 },
    );
  });

  it('a structural mutation (a key removed, added or renamed, retyped, respelled; a line retyped) is never queued: malformed', () => {
    fc.assert(
      fc.property(noteArb, mutationArb, (n, m) => {
        const { stream, deliver } = subscribedStream();
        const obj = noteObject(n, 70n);
        const respelled = mutate(obj, m);
        const text = respelled === null ? textOf(obj) : textOf(obj).replace(RESPELL, respelled);
        deliver(text);
        assert.deepEqual(stream.drainLogs(5), [], text);
        assert.equal(stream.stats().dropped.malformed, 1, text);
        assert.equal(stream.stats().dropped.unknownSub, 0, text);
      }),
      { numRuns: 2_000 },
    );
  });
});
