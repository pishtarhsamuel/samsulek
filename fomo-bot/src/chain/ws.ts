// The live block feed (docs/CHAIN_DESIGN.md s.7, step 7f): one WebSocket to the provider, slotSubscribe
// first, and each slotNotification of our subscription reported to the slot feed on 'stream'. The state
// machine is pure: the socket comes from an injected factory (chain/ws-socket.ts makes the real one),
// timers and the clock are injected, so a test drives it by hand.
// - Generations: every socket is one generation, and the handlers of an older one do nothing, so a close
//   that never fires (VERIFIED_FACTS s.9: after a server close frame without a TCP close it never does),
//   or fires late, changes nothing. Request ids and the subscription id map belong to one generation.
// - Timeouts: 10 s to open, 5 s for the ack, and our own watchdog (the node never pings): checked every
//   second, 5 s without a slotNotification while live is a stall. Each ends the socket without waiting
//   for its close, then backs off: jitter in [1 s, min(60 s, 2^n s)], n the failures since 60 s live.
// - Incoming: every message's length is charged to the budget after receipt (its UTF-8 bytes; an
//   oversize one at three bytes a character); over 65,536 characters it is dropped and counted; binary
//   data ends the socket; anything but our ack, our refusal or a slotNotification of exactly the
//   recorded shape is dropped and counted; a notification for a subscription this generation did not
//   map is dropped and counted (ids are node-wide). The budget says when the stream is over its share
//   of the data bucket; that is counted, and 7h's logs subscriptions are what shed then.
// - Outgoing: a client message of 4,000 UTF-8 bytes or more is our bug, never sent (the node ends the
//   connection at 4,096), and the stream stops.
// - More than 6 reconnects in 10 minutes is flapping (an event each time it crosses; entries stay off,
//   the app's). stop() is final. Events carry codes only; a failing sink never stops the stream.
// - recycle() ends the current socket as a failure (backoff, a new generation, the next connection may
//   reach another node): the read client calls it when HTTP keeps answering far ahead of the feed, so a
//   stream on a lagging node cannot hold the feed behind the chain (review AA, risk 1).
// - Logs (step 7h-4, s.30.5): after slotSubscribe's ack, one logsSubscribe per address (at most 2, one
//   address each), acks mapped per generation. An answer that is not a fresh subscription id turns only
//   that one off until the next connection (`chain-ws-sub-refused`); a logs request of 4,000 bytes or
//   more is never sent and that one stays off for good (review AA, risk 4); slotSubscribe and the stream
//   stay. A logsNotification of
//   exactly the recorded shape goes into a queue of at most 5,000 (beyond: dropped and counted), its lines
//   untrusted text; it never feeds the watchdog or the slot feed (a transaction's slot, not the tip). When
//   the budget says the stream is over its share, every logs subscription is unsubscribed
//   (`chain-ws-logs-shed`), late notifications of those ids dropped silently, until 5 minutes without an
//   over-share answer (`chain-ws-logs-resumed`; review AA, risk 5). Gaps show by generation and counters.
import type { MonoClock, Timers } from '../core/clock.ts';
import { parseLossless, type Json } from '../core/json.ts';
import { address, slot as asSlot, type Address, type Signature, type Slot } from '../core/solana.ts';
import { U64_MAX } from '../core/units.ts';
import type { BudgetGovernor } from './budget.ts';
import type { SlotReporter } from './client.ts';
import { decodeLogsValue, type TxError, type UntrustedText } from './decode.ts';
import type { ChainEvent, ChainEventCode, ChainEvents } from './events.ts';
import type { ProviderEndpoint } from './providers.ts';

export const STREAM_RULES = Object.freeze({
  openTimeoutMs: 10_000,
  ackTimeoutMs: 5_000,
  /** No slotNotification this long while live is a stall (the most seen apart was 495 ms, VERIFIED_FACTS s.9). */
  stallMs: 5_000,
  watchdogEveryMs: 1_000,
  maxMessageChars: 65_536,
  /** The node ends the connection at 4,096 bytes; ours stop short of it. */
  maxClientMessageBytes: 4_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 60_000,
  /** Live this long, and the backoff starts again from its first step. */
  stableLiveMs: 60_000,
  /** More reconnects than this within the window is flapping. */
  flappingCount: 6,
  flappingWindowMs: 600_000,
  /** One connection holds slotSubscribe and at most this many logs subscriptions (ARCHITECTURE s.6). */
  maxLogsSubscriptions: 2,
  /** Logs notifications waiting to be drained, at most; beyond, dropped and counted. */
  logsQueueMax: 5_000,
  /** This long without an over-share answer, and the shed logs subscriptions are asked for again. */
  logsResumeAfterMs: 300_000,
});

export interface SocketHandlers {
  open(): void;
  message(data: unknown): void;
  closed(): void;
  error(): void;
}

export interface SocketHandle {
  /** False when the socket could not take the message. */
  send(text: string): boolean;
  /** Close and detach: no handler is called after it. */
  terminate(): void;
}

export type SocketFactory = (url: string, h: SocketHandlers) => SocketHandle;

export type StreamState = 'idle' | 'connecting' | 'subscribing' | 'live' | 'backoff' | 'stopped';

export interface StreamStats {
  readonly state: StreamState;
  readonly generation: number;
  readonly reconnects: number;
  readonly lastSlotAtMs: number | null;
  /** Messages charged while the shared part of the data bucket was over its share. */
  readonly overShare: number;
  readonly dropped: { readonly oversize: number; readonly binary: number; readonly malformed: number; readonly unknownSub: number };
  readonly logs: LogsStats;
}

export interface LogsStats {
  /** Logs subscriptions acknowledged on the current socket and not shed. */
  readonly subscribed: number;
  /** Over the share, or less than 5 minutes since: no logs subscription is held or asked for. */
  readonly shedding: boolean;
  readonly queued: number;
  /** Notifications put in the queue since the start. */
  readonly received: number;
  /** Notifications dropped because the queue was full. */
  readonly queueFull: number;
  /** Logs subscriptions refused: by the node's answer, or never sent for their size. */
  readonly refused: number;
  /** Notifications of a shed subscription, dropped silently. */
  readonly late: number;
}

/** One logsNotification of ours. Its lines are untrusted text (review AD, security 5): for parsing only. */
export interface LogsNote {
  /** Which address it mentions: its index in the `logs` option (0 or 1). */
  readonly sub: number;
  /** The stream's generation it came on: a change means a gap. */
  readonly generation: number;
  /** The transaction's slot: never a reading of the tip. */
  readonly slot: Slot;
  readonly signature: Signature;
  readonly err: TxError | null;
  readonly logs: readonly UntrustedText[];
}

export interface StreamClient {
  start(): void;
  stop(): void;
  /** While connecting, subscribing or live: end this socket and reconnect after the backoff. Else nothing. */
  recycle(): void;
  state(): StreamState;
  stats(): StreamStats;
  /** Up to `max` (1 to 5,000) queued logs notifications, oldest first, taken out of the queue. */
  drainLogs(max: number): readonly LogsNote[];
}

export interface StreamClientOptions {
  readonly endpoint: ProviderEndpoint;
  readonly socket: SocketFactory;
  readonly timers: Timers;
  readonly mono: MonoClock;
  /** [0, 1); anything else is read as 1, the longest wait (core/rng.ts unitInterval in production). */
  readonly jitter: () => number;
  readonly slots: SlotReporter;
  readonly budget: Pick<BudgetGovernor, 'chargeStream'>;
  readonly events: ChainEvents;
  /** The addresses to watch, 0 to 2, distinct: one logsSubscribe `mentions` each (7h-4). */
  readonly logs?: readonly Address[];
  /** Only tighter than STREAM_RULES.maxClientMessageBytes (a test reaches the size check with it). */
  readonly tighten?: { readonly maxClientMessageBytes?: number };
}

const R = STREAM_RULES;
const I63_MAX = (1n << 63n) - 1n;
const ENCODER = new TextEncoder();
const SUBSCRIBE_ID = 1n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
/** The first id of a generation's logs requests (slotSubscribe is 1). */
const FIRST_LOGS_ID = 2n;
const logsSubscribe = (id: bigint, a: Address): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const logsUnsubscribe = (id: bigint, sub: bigint): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;
/** A pending request of a generation: a logs subscription for that address index, or an unsubscribe. */
type Pending = { readonly index: number } | 'unsubscribe';

type Obj = Readonly<Record<string, Json>>;

/** Where no socket is: takes nothing, ends nothing (one function for both). */
const nothing = (): false => false;
const NO_SOCKET: SocketHandle = Object.freeze({ send: nothing, terminate: nothing });

function exact(v: Json | undefined, keys: readonly string[]): Obj | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return null;
  }
  const o = v as Obj;
  return Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k)) ? o : null;
}

const isSlot = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= I63_MAX;

/** A slotNotification's slot and subscription, or null when it is not exactly that shape. */
function readNotification(o: Obj): { readonly slot: bigint; readonly subscription: bigint } | null {
  const top = exact(o, ['jsonrpc', 'method', 'params']);
  if (top === null || top['method'] !== 'slotNotification') {
    return null;
  }
  const params = exact(top['params'], ['result', 'subscription']);
  const result = params === null ? null : exact(params['result'], ['parent', 'root', 'slot']);
  if (params === null || result === null || typeof params['subscription'] !== 'bigint') {
    return null;
  }
  const slot = result['slot'];
  const parent = result['parent'];
  const root = result['root'];
  if (!isSlot(slot) || !isSlot(parent) || !isSlot(root) || parent >= slot || root > slot) {
    return null;
  }
  return { slot, subscription: params['subscription'] };
}

/** A logsNotification's subscription, slot and value, or null when its envelope is not exactly that shape. */
function readLogsEnvelope(o: Obj): { readonly subscription: bigint; readonly slot: bigint; readonly value: Json } | null {
  const top = exact(o, ['jsonrpc', 'method', 'params']);
  const params = top === null ? null : exact(top['params'], ['result', 'subscription']);
  const result = params === null ? null : exact(params['result'], ['context', 'value']);
  const context = result === null ? null : exact(result['context'], ['slot']);
  const s = context === null ? undefined : context['slot'];
  if (params === null || result === null || !isSlot(s) || typeof params['subscription'] !== 'bigint') {
    return null;
  }
  return { subscription: params['subscription'], slot: s, value: result['value'] as Json };
}

/** The addresses, checked and copied: 0 to 2, each an address, no two the same. */
function logsAddresses(v: unknown): readonly Address[] {
  if (v === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(v) || v.length > R.maxLogsSubscriptions) {
    throw new TypeError(`the logs addresses are a list of 0 to ${R.maxLogsSubscriptions}`);
  }
  const out = v.map((a: unknown) => address(a));
  if (new Set(out).size !== out.length) {
    throw new TypeError('the logs addresses are distinct');
  }
  return Object.freeze(out);
}

export function createStreamClient(o: StreamClientOptions): StreamClient {
  const maxClient = o.tighten?.maxClientMessageBytes ?? R.maxClientMessageBytes;
  if (!Number.isInteger(maxClient) || maxClient < 1 || maxClient > R.maxClientMessageBytes) {
    throw new TypeError(`the client message cap may only be tightened: a whole number from 1 to ${R.maxClientMessageBytes}`);
  }
  const provider = o.endpoint.id;
  const addresses = logsAddresses(o.logs);
  let state: StreamState = 'idle';
  let generation = 0;
  let handle: SocketHandle = NO_SOCKET;
  let subscriptions = new Set<bigint>();
  let cancels: (() => void)[] = [];
  let attempt = 0;
  let liveSinceMs = 0;
  let lastSlotAtMs: number | null = null;
  /** The watchdog's reference: the ack, then each slotNotification. */
  let beatAtMs = 0;
  let reconnects = 0;
  let reconnectTimes: number[] = [];
  let flapping = false;
  let overShare = 0;
  const dropped = { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 };
  // logs, per generation: the subscription id of each acknowledged address, the requests waiting for an
  // answer, the ids shed (their late notifications are dropped silently), the address indexes asked for
  // (held, waiting for their ack, or refused: a refused one stays off until the next connection), and the
  // next request id
  let logsSubs = new Map<bigint, number>();
  let pending = new Map<bigint, Pending>();
  let shedIds = new Set<bigint>();
  let asked = new Set<number>();
  let nextId = FIRST_LOGS_ID;
  // logs, for the client's life: the indexes whose request is too big to send, the share and the queue
  const tooBig = new Set<number>();
  let shedding = false;
  let overAtMs = 0;
  const queue: LogsNote[] = [];
  const logsCount = { received: 0, queueFull: 0, refused: 0, late: 0 };

  const emit = (code: ChainEventCode): void => {
    const e: ChainEvent = Object.freeze({ code, provider });
    try {
      o.events.event(e);
    } catch {
      // the sink's failure is the sink's: the stream never stops for it
    }
  };

  const later = (ms: number, fn: () => void): void => {
    cancels.push(o.timers.after(ms, fn));
  };

  const clearTimers = (): void => {
    for (const c of cancels) {
      c();
    }
    cancels = [];
  };

  const endSocket = (): void => {
    const h = handle;
    handle = NO_SOCKET;
    try {
      h.terminate();
    } catch {
      // already gone: nothing left to end
    }
  };

  const backoffMs = (): number => {
    const j = o.jitter();
    const f = typeof j === 'number' && j >= 0 && j < 1 ? j : 1; // a bad jitter waits the longest
    const top = Math.min(R.backoffMaxMs, 1_000 * 2 ** Math.min(attempt, 30));
    // whole milliseconds: the real timers refuse anything else (review AA, security 1)
    return R.backoffMinMs + Math.floor(f * (top - R.backoffMinMs));
  };

  /** This generation's socket failed: end it, then back off (a late event of an older one does nothing). */
  const fail = (g: number): void => {
    if (g !== generation || state === 'backoff' || state === 'stopped' || state === 'idle') {
      return;
    }
    const now = o.mono.nowMs();
    const wasLive = state === 'live';
    clearTimers();
    endSocket();
    generation += 1; // its handlers are dead from here
    if (wasLive) {
      emit('chain-ws-down');
      if (now - liveSinceMs >= R.stableLiveMs) {
        attempt = 0;
      }
    }
    attempt += 1;
    state = 'backoff';
    later(backoffMs(), () => connect(true));
  };

  const stopNow = (): void => {
    state = 'stopped';
    generation += 1;
    clearTimers();
    endSocket();
  };

  const fits = (text: string): boolean => ENCODER.encode(text).byteLength < maxClient;

  /** On the current socket (only a handler of the current generation sends). */
  const send = (text: string): boolean => {
    if (!fits(text)) {
      emit('chain-our-bug'); // never sent: the node would end the connection
      stopNow();
      return false;
    }
    try {
      return handle.send(text);
    } catch {
      return false;
    }
  };

  const refused = (): void => {
    logsCount.refused += 1;
    emit('chain-ws-sub-refused');
  };

  /**
   * While live and not shedding: ask for each address not asked for yet. A refused send ends the socket;
   * whatever the loop does after that touches only the ended generation's maps (connect() replaces them)
   * and a socket that is gone (NO_SOCKET sends nothing).
   */
  const subscribeLogs = (g: number): void => {
    for (const [index, a] of addresses.entries()) {
      if (asked.has(index) || tooBig.has(index)) {
        continue;
      }
      const text = logsSubscribe(nextId, a);
      if (!fits(text)) {
        tooBig.add(index); // only a logs request can reach the cap: that one is off, the stream stays (review AA, risk 4)
        refused();
        continue;
      }
      pending.set(nextId, { index });
      asked.add(index);
      nextId += 1n;
      if (!send(text)) {
        fail(g);
      }
    }
  };

  /** Drop one logs subscription of this generation: its late notifications are dropped silently. */
  const unsubscribe = (g: number, sub: bigint): void => {
    shedIds.add(sub);
    pending.set(nextId, 'unsubscribe');
    const text = logsUnsubscribe(nextId, sub);
    nextId += 1n;
    // never near the cap: a request id and a u64 are shorter than an address and the subscribe around it
    if (!send(text)) {
      fail(g);
    }
  };

  /** Charge a message's bytes; over the share, shed the logs subscriptions; 5 minutes under, ask again. */
  const charge = (g: number, bytes: number): void => {
    const now = o.mono.nowMs();
    if (o.budget.chargeStream(bytes)) {
      overShare += 1;
      if (addresses.length === 0) {
        return; // nothing to shed: counted only, as before 7h
      }
      overAtMs = now;
      if (!shedding) {
        shedding = true;
        emit('chain-ws-logs-shed');
        for (const [sub, index] of logsSubs) {
          // after a refused send, as in subscribeLogs: only the ended generation's maps change
          logsSubs.delete(sub);
          asked.delete(index);
          unsubscribe(g, sub);
        }
      }
    } else if (shedding && now - overAtMs >= R.logsResumeAfterMs) {
      shedding = false;
      emit('chain-ws-logs-resumed');
      if (state === 'live') {
        subscribeLogs(g);
      }
    }
  };

  /** An answer to one of this generation's logs requests, while live. */
  const onLogsAnswer = (g: number, id: bigint, msg: Obj): void => {
    const what = pending.get(id);
    pending.delete(id);
    const result = exact(msg, ['jsonrpc', 'id', 'result'])?.['result'];
    if (what === 'unsubscribe' || what === undefined) {
      if (result !== true) {
        dropped.malformed += 1; // counted; the id stays shed, so its notifications stay dropped
      }
      return;
    }
    const fresh = typeof result === 'bigint' && result >= 0n && result <= U64_MAX && !subscriptions.has(result) && !logsSubs.has(result) && !shedIds.has(result);
    if (!fresh) {
      refused(); // an error, or not a subscription id we can tell apart: only this one is off, until the next connection
      return;
    }
    if (shedding) {
      asked.delete(what.index);
      unsubscribe(g, result); // shedding began while it waited
      return;
    }
    logsSubs.set(result, what.index);
  };

  const onLogsNote = (g: number, msg: Obj): void => {
    const n = readLogsEnvelope(msg);
    const v = n === null ? null : decodeLogsValue(n.value);
    if (n === null || v === null || !v.ok) {
      dropped.malformed += 1;
      return;
    }
    if (shedIds.has(n.subscription)) {
      logsCount.late += 1; // shed: silently
      return;
    }
    const index = logsSubs.get(n.subscription);
    if (index === undefined) {
      dropped.unknownSub += 1;
      emit('chain-ws-unknown-sub');
      return;
    }
    if (queue.length >= R.logsQueueMax) {
      logsCount.queueFull += 1;
      return;
    }
    logsCount.received += 1;
    queue.push(Object.freeze({ sub: index, generation: g, slot: asSlot(n.slot), signature: v.value.signature, err: v.value.err, logs: v.value.logs }));
  };

  const goLive = (g: number): void => {
    clearTimers();
    state = 'live';
    const now = o.mono.nowMs();
    liveSinceMs = now;
    beatAtMs = now; // the watchdog's grace starts with the ack
    emit('chain-ws-up');
    if (!shedding) {
      subscribeLogs(g);
    }
    if (g !== generation) {
      return; // a refused logs request ended the socket
    }
    // its timer is cancelled whenever this generation ends, so it only ever runs while live
    const watch = (): void => {
      if (o.mono.nowMs() - beatAtMs >= R.stallMs) {
        emit('chain-ws-stall');
        fail(g);
        return;
      }
      later(R.watchdogEveryMs, watch);
    };
    later(R.watchdogEveryMs, watch);
  };

  const onText = (g: number, text: string): void => {
    charge(g, text.length > R.maxMessageChars ? text.length * 3 : ENCODER.encode(text).byteLength);
    if (g !== generation) {
      return; // a refused logs request ended the socket
    }
    if (text.length > R.maxMessageChars) {
      dropped.oversize += 1;
      emit('chain-ws-oversize');
      return;
    }
    let v: Json;
    try {
      v = parseLossless(text);
    } catch {
      dropped.malformed += 1;
      return;
    }
    const msg = exact(v, Object.keys(typeof v === 'object' && v !== null ? v : {}));
    if (msg === null || msg['jsonrpc'] !== '2.0') {
      dropped.malformed += 1;
      return;
    }
    if (msg['method'] === 'logsNotification') {
      onLogsNote(g, msg);
      return;
    }
    if (Object.hasOwn(msg, 'method')) {
      const n = readNotification(msg);
      if (n === null) {
        dropped.malformed += 1;
      } else if (!subscriptions.has(n.subscription)) {
        // only this generation's ack fills the map, at the moment it goes live: before that it is empty
        dropped.unknownSub += 1; // ids are node-wide: not one this generation mapped
        emit('chain-ws-unknown-sub');
      } else {
        lastSlotAtMs = o.mono.nowMs();
        beatAtMs = lastSlotAtMs;
        o.slots.report('stream', n.slot);
      }
      return;
    }
    // an answer: to one of this generation's logs requests (sent only while live), or to our slotSubscribe
    // while we wait for it
    const id = msg['id'];
    if (typeof id === 'bigint' && pending.has(id)) {
      onLogsAnswer(g, id, msg);
      return;
    }
    if (state !== 'subscribing' || id !== SUBSCRIBE_ID) {
      dropped.malformed += 1;
      return;
    }
    const answer = exact(msg, ['jsonrpc', 'id', 'result']);
    const sub = answer?.['result'];
    if (typeof sub === 'bigint' && sub >= 0n) {
      subscriptions.add(sub);
      goLive(g);
    } else {
      fail(g); // refused (an error) or no subscription id: this socket cannot feed slots
    }
  };

  const handlers = (g: number): SocketHandlers => ({
    open: () => {
      if (g !== generation || state !== 'connecting') {
        return;
      }
      clearTimers();
      state = 'subscribing';
      if (!send(SUBSCRIBE)) {
        fail(g); // a refused send; after our bug the stream is stopped and this does nothing
        return;
      }
      later(R.ackTimeoutMs, () => fail(g));
    },
    message: (data) => {
      if (g !== generation || state === 'backoff' || state === 'stopped') {
        return;
      }
      if (typeof data === 'string') {
        onText(g, data);
        return;
      }
      if (data instanceof ArrayBuffer) {
        charge(g, data.byteLength);
      }
      dropped.binary += 1; // the node sends text only: binary ends the socket
      fail(g);
    },
    closed: () => fail(g),
    error: () => fail(g),
  });

  /** Called by start() when idle, and by the backoff timer (which stop() cancels). */
  function connect(again: boolean): void {
    generation += 1;
    const g = generation;
    subscriptions = new Set();
    logsSubs = new Map();
    pending = new Map();
    shedIds = new Set();
    asked = new Set();
    nextId = FIRST_LOGS_ID;
    state = 'connecting';
    if (again) {
      reconnects += 1;
      const now = o.mono.nowMs();
      reconnectTimes = reconnectTimes.filter((t) => now - t < R.flappingWindowMs);
      reconnectTimes.push(now);
      const over = reconnectTimes.length > R.flappingCount;
      if (over && !flapping) {
        emit('chain-ws-flapping');
      }
      flapping = over;
    }
    try {
      handle = o.socket(o.endpoint.wsUrl, handlers(g));
    } catch {
      handle = NO_SOCKET;
      fail(g); // the factory refused: back off as for any failed socket
      return;
    }
    later(R.openTimeoutMs, () => fail(g));
  }

  const client: StreamClient = {
    start: () => {
      if (state === 'idle') {
        connect(false);
      }
    },
    stop: stopNow,
    recycle: () => {
      if (state === 'connecting' || state === 'subscribing' || state === 'live') {
        fail(generation);
        emit('chain-ws-recycle');
      }
    },
    state: () => state,
    stats: () =>
      Object.freeze({
        state,
        generation,
        reconnects,
        lastSlotAtMs,
        overShare,
        dropped: Object.freeze({ ...dropped }),
        logs: Object.freeze({ subscribed: logsSubs.size, shedding, queued: queue.length, ...logsCount }),
      }),
    drainLogs: (max) => {
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > R.logsQueueMax) {
        throw new TypeError(`drain 1 to ${R.logsQueueMax} logs notifications at a time`);
      }
      return Object.freeze(queue.splice(0, max));
    },
  };
  return Object.freeze(client);
}
