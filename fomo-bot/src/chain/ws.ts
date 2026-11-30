// The live block feed (docs/CHAIN_DESIGN.md s.7, step 7f): one WebSocket to the provider, slotSubscribe
// first, and each slotNotification of our subscription reported to the slot feed on 'stream'. The state
// machine is pure: the socket comes from an injected factory (chain/ws-socket.ts makes the real one),
// timers and the clock are injected, so a test drives it by hand.
// - Generations: every socket is one generation, and the handlers of an older one do nothing, so a close
//   that never fires (VERIFIED_FACTS s.9: after a server close frame without a TCP close it never does),
//   or fires late, changes nothing. Request ids and the subscription id maps belong to one generation.
// - Timeouts: 10 s to open, 5 s for the ack, and our own watchdog (the node never pings): checked every
//   second, 5 s without a slotNotification while live is a stall. Each ends the socket without waiting
//   for its close, then backs off: jitter in [1 s, min(60 s, 2^n s)], n the failures since 60 s live.
// - Incoming: every message's length is charged to the budget after receipt (its UTF-8 bytes; an
//   oversize one at three bytes a character); over 65,536 characters it is dropped and counted; binary
//   data ends the socket; anything but our acks, our refusals, a slotNotification or a logsNotification of
//   exactly the recorded shape is dropped and counted; a notification for a subscription this generation
//   did not map is dropped and counted (ids are node-wide).
// - Outgoing: a client message of 4,000 UTF-8 bytes or more is never sent (the node ends the connection
//   at 4,096): slotSubscribe's is our bug, and the stream stops; a logs request's turns only that one off.
// - The logs subscriptions (step 7h-4, s.30.5): after slotSubscribe's ack, one logsSubscribe per address
//   (at most 2, one address each, commitment confirmed). An error or any other answer than a new id, no
//   answer in 5 s, or a request too large turns that one off for this generation (`chain-ws-sub-refused`);
//   the slot stream stays. Notifications read exactly, their log lines untrusted text (review AD, security
//   5; at most 2,048 lines), into a queue of 5,000 notes and 64 MiB by cost (beyond either: dropped and
//   counted, `chain-ws-logs-full` once until a drain; review AE, security 1); they never feed the watchdog
//   or the slot feed (a transaction's slot is not the tip). The node shares one id per address, so an id we
//   ended can be taken again for the same address once its end is confirmed, a late ack naming a live id of
//   ours or the slot id is never unsubscribed, and an ack giving the slot id is refused. The first
//   over-share reading of the budget sheds them (review AA, risk 5): every logs id unsubscribed, a late
//   answer to a logsSubscribe unsubscribed at once, notes of those ids dropped silently, and no logs asked
//   for, on any socket, until 5 minutes without an over-share reading (`chain-ws-logs-shed`, then
//   `chain-ws-logs-back`). An unsubscribe the node does not confirm (`true`) within 5 s ends the socket: a
//   new socket is the only sure end of a subscription. Each new generation subscribes again.
// - More than 6 reconnects in 10 minutes is flapping (an event each time it crosses; entries stay off,
//   the app's). stop() is final. Events carry codes only; a failing sink never stops the stream.
// - recycle() ends the current socket as a failure (backoff, a new generation, the next connection may
//   reach another node): the read client calls it when HTTP keeps answering far ahead of the feed, so a
//   stream on a lagging node cannot hold the feed behind the chain (review AA, risk 1).
import type { MonoClock, Timers } from '../core/clock.ts';
import { parseLossless, type Json } from '../core/json.ts';
import { address, slot, type Address, type Signature, type Slot } from '../core/solana.ts';
import type { BudgetGovernor } from './budget.ts';
import type { SlotReporter } from './client.ts';
import { decodeLogsValue, type LogsValue, type TxError, type UntrustedText } from './decode.ts';
import type { ChainEvent, ChainEventCode, ChainEvents } from './events.ts';
import type { ProviderEndpoint } from './providers.ts';

export const STREAM_RULES = Object.freeze({
  openTimeoutMs: 10_000,
  /** For the slot ack, and for each logs request's answer. */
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
  /** logsSubscribe takes one address (VERIFIED_FACTS s.9): with slotSubscribe, 3 subscriptions on one connection (ARCHITECTURE s.6). */
  maxLogsAddresses: 2,
  /** Logs notes waiting for their reader; beyond it each new one is dropped and counted (s.30.5). */
  logsQueueMax: 5_000,
  /**
   * The queue's memory, at most, in cost units of about a byte (review AE, security 1): a note costs
   * logsNoteCost, plus logsLineCost a log line, plus 2 a character of its message (UTF-16 at worst). About
   * 3,000 typical notes (7 KB, 85 lines); beyond it each new note is dropped and counted as for a full queue.
   */
  logsQueueCost: 64 * 1024 * 1024,
  logsNoteCost: 256,
  logsLineCost: 96,
  /** The logs come back this long after the last over-share reading (review AA, risk 5). */
  logsShedMs: 300_000,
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

/** One logsNotification of a mapped logs subscription (s.30.2). */
export interface LogsNote {
  /** The index of its address in the `logs` option. */
  readonly sub: number;
  /** The socket generation it came on: another one than the last note's means a reconnect, so a gap. */
  readonly generation: number;
  /** The transaction's slot (never the tip: it does not feed the slot feed). */
  readonly slot: Slot;
  readonly signature: Signature;
  readonly err: TxError | null;
  /** The node's text: it can carry anyone's address, so no event, log or alert writer takes it. */
  readonly logs: readonly UntrustedText[];
}

/** The logs part of the stats; a reader treats a window as incomplete when any count moved across it (Phase 3). */
export interface LogsStats {
  /** Logs subscriptions this generation's acks mapped (0 to 2). */
  readonly active: number;
  /** Notes waiting in the queue. */
  readonly queued: number;
  /** Their cost (STREAM_RULES.logsQueueCost). */
  readonly cost: number;
  /** Notes put in the queue, in all. */
  readonly received: number;
  /** Notes dropped because the queue was full, by count or by cost. */
  readonly queueFull: number;
  /** Notes of a subscription we unsubscribed, dropped silently. */
  readonly late: number;
  /** Subscriptions refused: an error or another answer than a new id, no answer in 5 s, or a request too large. */
  readonly refused: number;
  /** Times the logs were shed. */
  readonly sheds: number;
  readonly shedding: boolean;
}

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

export interface StreamClient {
  start(): void;
  stop(): void;
  /** While connecting, subscribing or live: end this socket and reconnect after the backoff. Else nothing. */
  recycle(): void;
  state(): StreamState;
  stats(): StreamStats;
  /** The oldest queued logs notes, at most `max` (1 to 5,000), taken out of the queue. */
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
  /** The addresses whose logs to follow, at most 2 and distinct, one logsSubscribe each; none by default. */
  readonly logs?: readonly Address[];
  /** Only tighter than STREAM_RULES.maxClientMessageBytes (a test reaches the size check with it). */
  readonly tighten?: { readonly maxClientMessageBytes?: number };
}

const R = STREAM_RULES;
const I63_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;
const ENCODER = new TextEncoder();
const SUBSCRIBE_ID = 1n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
/** The logs requests of a generation are numbered from here (slotSubscribe is 1). */
const FIRST_LOGS_ID = 2n;

type Obj = Readonly<Record<string, Json>>;

/** A logs request this generation sent and has no answer to yet. */
type LogsRequest = { readonly op: 'sub'; readonly index: number; readonly sentAtMs: number; wanted: boolean } | { readonly op: 'unsub'; readonly ending: Retired; readonly sentAtMs: number };

/** A logs id this generation unsubscribed: the address it had, and whether the node confirmed the end. */
type Retired = { readonly index: number; ended: boolean };

/** A queued note and its cost. */
type Queued = { readonly note: LogsNote; readonly cost: number };

type Sent = 'sent' | 'too-big' | 'failed';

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
const isU64 = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;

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

/**
 * A logsNotification's slot, subscription and value, or null when it is not exactly
 * `{jsonrpc, method, params: {result: {context: {slot}, value: {signature, err, logs}}, subscription}}`
 * (VERIFIED_FACTS s.9: no apiVersion in this context). The method is the caller's to check.
 */
function readLogsNotification(o: Obj): { readonly slot: bigint; readonly subscription: bigint; readonly value: LogsValue } | null {
  const top = exact(o, ['jsonrpc', 'method', 'params']);
  const params = top === null ? null : exact(top['params'], ['result', 'subscription']);
  const result = params === null ? null : exact(params['result'], ['context', 'value']);
  const context = result === null ? null : exact(result['context'], ['slot']);
  if (params === null || result === null || context === null) {
    return null;
  }
  const subscription = params['subscription'];
  const s = context['slot'];
  const value = decodeLogsValue(result['value'] as Json);
  if (typeof subscription !== 'bigint' || !isSlot(s) || !value.ok) {
    return null;
  }
  return { slot: s, subscription, value: value.value };
}

/** The logs option, copied: at most 2 distinct addresses; the refusals never name one. */
function checkedLogs(v: unknown): readonly Address[] {
  if (v === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(v)) {
    throw new TypeError(`the logs addresses are a list of at most ${R.maxLogsAddresses}`);
  }
  const copy: unknown[] = [...(v as unknown[])];
  if (copy.length > R.maxLogsAddresses) {
    throw new TypeError(`the logs addresses are a list of at most ${R.maxLogsAddresses}`);
  }
  const out = copy.map((a) => address(a)); // a TypeError that never echoes the value
  if (new Set(out).size !== out.length) {
    throw new TypeError('the logs addresses are distinct');
  }
  return Object.freeze(out);
}

const logsSubscribeText = (id: bigint, a: Address): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
const logsUnsubscribeText = (id: bigint, sub: bigint): string => `{"jsonrpc":"2.0","id":${id},"method":"logsUnsubscribe","params":[${sub}]}`;

export function createStreamClient(o: StreamClientOptions): StreamClient {
  const maxClient = o.tighten?.maxClientMessageBytes ?? R.maxClientMessageBytes;
  if (!Number.isInteger(maxClient) || maxClient < 1 || maxClient > R.maxClientMessageBytes) {
    throw new TypeError(`the client message cap may only be tightened: a whole number from 1 to ${R.maxClientMessageBytes}`);
  }
  const addresses = checkedLogs(o.logs);
  const provider = o.endpoint.id;
  let state: StreamState = 'idle';
  let generation = 0;
  let handle: SocketHandle = NO_SOCKET;
  // this generation's: the slot subscription, the logs requests unanswered, the logs ids mapped (to the
  // address's index), the logs ids unsubscribed, the addresses refused, the next request id
  let subscriptions = new Set<bigint>();
  let requests = new Map<bigint, LogsRequest>();
  let logsSubs = new Map<bigint, number>();
  let retired = new Map<bigint, Retired>();
  let offHere = new Set<number>();
  let nextId = FIRST_LOGS_ID;
  /** The live timers' cancels: each leaves when its timer fires, so an hour live holds a few, not thousands (review AE, risk 4). */
  const cancels = new Set<() => void>();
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
  // the logs, across generations
  let queue: Queued[] = [];
  let queueCost = 0;
  let queueFull = false;
  let shedding = false;
  let lastOverAtMs = 0;
  const logs = { received: 0, queueFull: 0, late: 0, refused: 0, sheds: 0 };

  const emit = (code: ChainEventCode): void => {
    const e: ChainEvent = Object.freeze({ code, provider });
    try {
      o.events.event(e);
    } catch {
      // the sink's failure is the sink's: the stream never stops for it
    }
  };

  const later = (ms: number, fn: () => void): void => {
    const cancel = o.timers.after(ms, () => {
      cancels.delete(cancel);
      fn();
    });
    cancels.add(cancel);
  };

  const clearTimers = (): void => {
    for (const c of cancels) {
      c();
    }
    cancels.clear();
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

  /** The handlers of the generation before are dead from here, and what it mapped is forgotten. */
  const nextGeneration = (): void => {
    generation += 1;
    subscriptions = new Set();
    requests = new Map();
    logsSubs = new Map();
    retired = new Map();
    offHere = new Set();
    nextId = FIRST_LOGS_ID;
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
    nextGeneration();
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
    nextGeneration();
    clearTimers();
    endSocket();
  };

  /** On the current socket (only a handler of the current generation sends); a message too large is never sent. */
  const trySend = (text: string): Sent => {
    if (ENCODER.encode(text).byteLength >= maxClient) {
      return 'too-big';
    }
    try {
      return handle.send(text) ? 'sent' : 'failed';
    } catch {
      return 'failed';
    }
  };

  /** This address is off until the next generation. */
  const refuse = (index: number): void => {
    offHere.add(index);
    logs.refused += 1;
    emit('chain-ws-sub-refused');
  };

  const mappedOrAsked = (index: number): boolean =>
    [...logsSubs.values()].includes(index) || [...requests.values()].some((r) => r.op === 'sub' && r.wanted && r.index === index);

  /** Asks for each address not mapped, asked or refused in this generation; a send the socket refuses ends it. */
  const subscribeLogs = (g: number): void => {
    for (const [index, a] of addresses.entries()) {
      if (offHere.has(index) || mappedOrAsked(index)) {
        continue;
      }
      const id = nextId;
      nextId += 1n;
      const sent = trySend(logsSubscribeText(id, a));
      if (sent === 'too-big') {
        refuse(index); // only this one: slotSubscribe and the stream stay (review AA, risk 4)
      } else if (sent === 'failed') {
        fail(g);
        return;
      } else {
        requests.set(id, { op: 'sub', index, sentAtMs: o.mono.nowMs(), wanted: true });
      }
    }
  };

  /** Unsubscribes one logs id of this address (its late notes dropped silently); false when that ended the socket. */
  const unsubscribe = (g: number, sub: bigint, index: number): boolean => {
    const ending: Retired = { index, ended: false };
    retired.set(sub, ending);
    const id = nextId;
    nextId += 1n;
    if (trySend(logsUnsubscribeText(id, sub)) !== 'sent') {
      fail(g); // a new socket is the only sure end of a subscription we cannot unsubscribe
      return false;
    }
    requests.set(id, { op: 'unsub', ending, sentAtMs: o.mono.nowMs() });
    return true;
  };

  /** The stream is over its share: every logs subscription goes, and none is asked for until it has been under for 5 minutes. */
  const shed = (g: number): void => {
    shedding = true;
    logs.sheds += 1;
    emit('chain-ws-logs-shed');
    for (const r of requests.values()) {
      if (r.op === 'sub') {
        r.wanted = false; // its ack, when it comes, is unsubscribed at once
      }
    }
    const mapped = [...logsSubs];
    logsSubs = new Map();
    for (const [sub, index] of mapped) {
      if (!unsubscribe(g, sub, index)) {
        return;
      }
    }
  };

  /** Whether logs may be asked for now: not while shedding, which ends 5 minutes after the last over-share reading. */
  const logsAllowed = (): boolean => {
    if (shedding && o.mono.nowMs() - lastOverAtMs >= R.logsShedMs) {
      shedding = false;
      emit('chain-ws-logs-back');
    }
    return !shedding;
  };

  /** Every received length goes to the budget; an over-share reading sheds the logs (when there are any to follow). */
  const charge = (g: number, bytes: number): void => {
    if (o.budget.chargeStream(bytes)) {
      overShare += 1;
      lastOverAtMs = o.mono.nowMs();
      if (addresses.length > 0 && !shedding) {
        shed(g);
      }
    }
  };

  /** Logs requests with no answer for 5 s: a logsSubscribe is refused (its late ack unsubscribed); an unsubscribe ends the socket. */
  const answersInTime = (g: number): boolean => {
    const now = o.mono.nowMs();
    for (const r of requests.values()) {
      if (now - r.sentAtMs < R.ackTimeoutMs) {
        continue;
      }
      if (r.op === 'unsub') {
        fail(g);
        return false;
      }
      if (r.wanted) {
        r.wanted = false;
        refuse(r.index);
      }
    }
    return true;
  };

  const goLive = (g: number): void => {
    clearTimers();
    state = 'live';
    const now = o.mono.nowMs();
    liveSinceMs = now;
    beatAtMs = now; // the watchdog's grace starts with the ack
    emit('chain-ws-up');
    // its timer is cancelled whenever this generation ends, so it only ever runs while live
    const watch = (): void => {
      if (o.mono.nowMs() - beatAtMs >= R.stallMs) {
        emit('chain-ws-stall');
        fail(g);
        return;
      }
      if (!answersInTime(g)) {
        return;
      }
      if (logsAllowed()) {
        subscribeLogs(g);
      }
      if (g === generation) {
        later(R.watchdogEveryMs, watch);
      }
    };
    later(R.watchdogEveryMs, watch);
    if (logsAllowed()) {
      subscribeLogs(g);
    }
  };

  /**
   * The answer to one of this generation's logs requests. The node shares one id per address (its params)
   * between all its clients, and on one connection the same params keep the same id (VERIFIED_FACTS s.10):
   * an id we ended can come back for the same address, and two requests for one address get one id.
   */
  const onAnswer = (g: number, r: LogsRequest, msg: Obj): void => {
    const answer = exact(msg, ['jsonrpc', 'id', 'result']);
    const result = answer === null ? undefined : answer['result'];
    if (r.op === 'unsub') {
      if (result !== true) {
        fail(g); // not confirmed: the subscription may still be running
        return;
      }
      r.ending.ended = true;
      return;
    }
    if (!isU64(result)) {
      if (r.wanted) {
        refuse(r.index); // refused, or no subscription id
      }
      return;
    }
    const old = retired.get(result);
    if (!r.wanted) {
      // made after we stopped wanting it: ended, unless it is a live id of ours (shared), the slot id, or being ended
      if (!logsSubs.has(result) && !subscriptions.has(result) && (old === undefined || old.ended)) {
        unsubscribe(g, result, r.index);
      }
      return;
    }
    if (subscriptions.has(result) || logsSubs.has(result) || (old !== undefined && !(old.ended && old.index === r.index))) {
      refuse(r.index); // the slot id, another address's id, or one whose end is not confirmed yet
      return;
    }
    retired.delete(result);
    logsSubs.set(result, r.index);
  };

  /** A logs notification, read from a message of `chars` characters. */
  const onLogs = (g: number, msg: Obj, chars: number): void => {
    const n = readLogsNotification(msg);
    if (n === null) {
      dropped.malformed += 1;
      return;
    }
    const index = logsSubs.get(n.subscription);
    if (index === undefined) {
      if (retired.has(n.subscription)) {
        logs.late += 1; // unsubscribed by us: silently (s.30.5)
      } else {
        dropped.unknownSub += 1;
        emit('chain-ws-unknown-sub');
      }
      return;
    }
    const cost = R.logsNoteCost + R.logsLineCost * n.value.logs.length + 2 * chars;
    if (queue.length >= R.logsQueueMax || queueCost + cost > R.logsQueueCost) {
      logs.queueFull += 1;
      if (!queueFull) {
        queueFull = true;
        emit('chain-ws-logs-full');
      }
      return;
    }
    logs.received += 1;
    queueCost += cost;
    queue.push({ note: Object.freeze({ sub: index, generation: g, slot: slot(n.slot), signature: n.value.signature, err: n.value.err, logs: n.value.logs }), cost });
  };

  const onSlot = (msg: Obj): void => {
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
  };

  const onText = (g: number, text: string): void => {
    charge(g, text.length > R.maxMessageChars ? text.length * 3 : ENCODER.encode(text).byteLength);
    if (g !== generation) {
      return; // shedding could not unsubscribe: this socket is gone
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
    if (Object.hasOwn(msg, 'method')) {
      if (msg['method'] === 'logsNotification') {
        onLogs(g, msg, text.length);
      } else {
        onSlot(msg);
      }
      return;
    }
    const id = msg['id'];
    if (state === 'subscribing' && id === SUBSCRIBE_ID) {
      const answer = exact(msg, ['jsonrpc', 'id', 'result']);
      const sub = answer?.['result'];
      if (typeof sub === 'bigint' && sub >= 0n) {
        subscriptions.add(sub);
        goLive(g);
      } else {
        fail(g); // refused (an error) or no subscription id: this socket cannot feed slots
      }
      return;
    }
    // else only an answer to one of this generation's logs requests, each answered once
    const r = typeof id === 'bigint' ? requests.get(id) : undefined;
    if (typeof id !== 'bigint' || r === undefined) {
      dropped.malformed += 1;
      return;
    }
    requests.delete(id);
    onAnswer(g, r, msg);
  };

  const handlers = (g: number): SocketHandlers => ({
    open: () => {
      if (g !== generation || state !== 'connecting') {
        return;
      }
      clearTimers();
      state = 'subscribing';
      const sent = trySend(SUBSCRIBE);
      if (sent === 'too-big') {
        emit('chain-our-bug'); // never sent: the node would end the connection, and so would every retry
        stopNow();
        return;
      }
      if (sent === 'failed') {
        fail(g);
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
    nextGeneration();
    const g = generation;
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
        logs: Object.freeze({ active: logsSubs.size, queued: queue.length, cost: queueCost, ...logs, shedding }),
      }),
    drainLogs: (max) => {
      if (!Number.isInteger(max) || max < 1 || max > R.logsQueueMax) {
        throw new TypeError(`drainLogs takes a whole number from 1 to ${R.logsQueueMax}`);
      }
      const out = queue.slice(0, max);
      queue = queue.slice(max);
      for (const q of out) {
        queueCost -= q.cost;
      }
      queueFull = false; // there is room again (an empty queue was never full)
      return Object.freeze(out.map((q) => q.note));
    },
  };
  return Object.freeze(client);
}
