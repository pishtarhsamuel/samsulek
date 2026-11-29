// The live block feed (docs/CHAIN_DESIGN.md s.7, step 7f): one WebSocket to the provider, slotSubscribe
// first, and each slotNotification of our subscription reported to the slot feed on 'stream'. The state
// machine is pure: the socket comes from an injected factory (chain/ws-socket.ts makes the real one),
// timers and the clock are injected, so a test drives it by hand.
// - Generations: every socket is one generation, and the handlers of an older one do nothing, so a close
//   that never fires (VERIFIED_FACTS s.9: after a server close frame without a TCP close it never does),
//   or fires late, changes nothing. Request ids and the subscription id maps belong to one generation.
// - Timeouts: 10 s to open, 5 s for an ack, and our own watchdog (the node never pings): checked every
//   second, 5 s without a slotNotification while live is a stall. Each ends the socket without waiting
//   for its close, then backs off: jitter in [1 s, min(60 s, 2^n s)], n the failures since 60 s live.
//   A timer that has fired is forgotten, so a long live run keeps only the timers it still needs.
// - Incoming: every message's length is charged to the budget after receipt (its UTF-8 bytes; an
//   oversize one at three bytes a character); over 65,536 characters it is dropped and counted; binary
//   data ends the socket; anything but an answer we wait for or a notification of exactly the recorded
//   shape is dropped and counted; a notification for a subscription this generation did not map is
//   dropped and counted (ids are node-wide).
// - Outgoing: a client message of 4,000 UTF-8 bytes or more is our bug, never sent (the node ends the
//   connection at 4,096), and the stream stops; only a logs request could reach that size, and it only
//   turns itself off (review AA, risk 4).
// - More than 6 reconnects in 10 minutes is flapping (an event each time it crosses; entries stay off,
//   the app's). stop() is final. Events carry codes only; a failing sink never stops the stream.
// - recycle() ends the current socket as a failure (backoff, a new generation, the next connection may
//   reach another node): the read client calls it when HTTP keeps answering far ahead of the feed, so a
//   stream on a lagging node cannot hold the feed behind the chain (review AA, risk 1).
// Step 7h-4, the logs subscriptions (s.30.5):
// - At most 2 addresses, given once at construction; after slotSubscribe's ack, one logsSubscribe each
//   (`mentions` takes exactly one address), commitment confirmed. An error answer, an ack without a u64
//   id or with an id already mapped, no ack in 5 s, or a request of 4,000 bytes or more turns only that
//   one off (`chain-ws-sub-refused`); slotSubscribe and the stream stay. A late ack is unsubscribed.
// - Each logsNotification of a mapped id, read exactly (chain/decode.ts decodeLogsResult), goes into a
//   queue of at most 5,000 notes, 16 MiB as charged and 200,000 lines (beyond any: dropped and counted;
//   review AE, security 1: a note's own lines are bounded by the decoder), drained by the caller. Logs never feed the
//   watchdog or the slot feed: a transaction's slot is not the tip.
// - When the budget says the shared part of the data bucket is over its share, every logs subscription
//   is unsubscribed (`chain-ws-logs-shed`) until 5 minutes under it (review AA, risk 5); late
//   notifications of those ids are dropped silently (counted). Every new socket subscribes again.
// - A note's generation changes whenever notes may be missing before it: each new set of logs
//   subscriptions (a new socket, the return after shedding), and each drop of what may have been one of
//   ours (a full queue, an oversize or malformed message).
//   Phase 3's crowd flow treats a change as incomplete data. Log lines are UntrustedText (review AD,
//   security 5): no event or log writer takes them by type.
import type { MonoClock, Timers } from '../core/clock.ts';
import { parseLossless, type Json } from '../core/json.ts';
import { address, type Address, type Signature, type Slot } from '../core/solana.ts';
import type { BudgetGovernor } from './budget.ts';
import type { SlotReporter } from './client.ts';
import { decodeLogsResult, type TxError, type UntrustedText } from './decode.ts';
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
  /** Logs subscriptions on the one connection, at most (3 subscriptions in all, ARCHITECTURE s.6). */
  maxLogsSubscriptions: 2,
  /** Logs notes waiting to be drained, at most; beyond, each is dropped and counted. */
  logsQueueMax: 5_000,
  /** Their bytes as charged, at most (each message's UTF-8 bytes; review AE, security 1). */
  logsQueueMaxBytes: 16_777_216,
  /** Their log lines, at most: each line is an object of its own (review AE, security 1). */
  logsQueueMaxLines: 200_000,
  /** Under the share this long after shedding, and the logs are subscribed again (review AA, risk 5). */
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

/**
 * One logs subscription: 'idle' (this socket has not asked yet), 'pending' (asked, no answer), 'on', 'refused'
 * (until the next socket or the return after shedding), 'shed' (off while the stream is over its share).
 */
export type LogsSubState = 'idle' | 'pending' | 'on' | 'refused' | 'shed';

/** One logsNotification of ours (frozen). Its lines are UntrustedText: parsing code reads them, nothing prints them. */
export interface LogsNote {
  /** Which of the configured addresses the subscription mentions (0 or 1). */
  readonly sub: number;
  /** Changes whenever notes may be missing before this one (see the header). */
  readonly generation: number;
  /** The transaction's slot, never a reading of the tip. */
  readonly slot: Slot;
  readonly signature: Signature;
  readonly err: TxError | null;
  readonly logs: readonly UntrustedText[];
}

export interface StreamStats {
  readonly state: StreamState;
  readonly generation: number;
  readonly reconnects: number;
  readonly lastSlotAtMs: number | null;
  /** Messages charged while the shared part of the data bucket was over its share. */
  readonly overShare: number;
  readonly dropped: {
    readonly oversize: number;
    readonly binary: number;
    readonly malformed: number;
    readonly unknownSub: number;
    /** Logs notes dropped because the queue was full (its notes, bytes or lines). */
    readonly queueFull: number;
    /** Late logs notes of an id we unsubscribed (shedding, or a late ack), dropped silently. */
    readonly late: number;
  };
  readonly logs: {
    /** One per configured address, in order. */
    readonly subs: readonly LogsSubState[];
    readonly queued: number;
    /** The queued notes' bytes, as charged, and their lines. */
    readonly queuedBytes: number;
    readonly queuedLines: number;
    readonly shedding: boolean;
    /** The generation the next note would carry. */
    readonly generation: number;
  };
}

export interface StreamClient {
  start(): void;
  stop(): void;
  /** While connecting, subscribing or live: end this socket and reconnect after the backoff. Else nothing. */
  recycle(): void;
  /** Takes up to `max` (1 to 5,000) logs notes, oldest first, out of the queue. */
  drainLogs(max: number): readonly LogsNote[];
  state(): StreamState;
  stats(): StreamStats;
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
  /** 0 to 2 distinct addresses, one logsSubscribe each (s.30.5); copied once. */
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
/** The first request id after slotSubscribe's, in every generation. */
const FIRST_LOGS_ID = 2n;

type Obj = Readonly<Record<string, Json>>;

/** A request of this generation that waits for its answer. */
type Pending =
  | { readonly kind: 'subscribe'; readonly index: number; answer: 'waiting' | 'timed-out' | 'shed' }
  | { readonly kind: 'unsubscribe' };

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

/** The addresses for the logs subscriptions: a frozen copy, each read once, else a TypeError. */
function checkedLogs(v: unknown): readonly Address[] {
  if (v === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(v)) {
    throw new TypeError('the logs addresses are a list');
  }
  const copy: unknown[] = [...(v as unknown[])];
  if (copy.length > R.maxLogsSubscriptions) {
    throw new TypeError(`at most ${R.maxLogsSubscriptions} logs addresses (one logsSubscribe each)`);
  }
  const out = copy.map((a) => address(a));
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
  const logsAddrs = checkedLogs(o.logs);
  const provider = o.endpoint.id;
  let state: StreamState = 'idle';
  let generation = 0;
  let handle: SocketHandle = NO_SOCKET;
  let subscriptions = new Set<bigint>();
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
  const dropped = { oversize: 0, binary: 0, malformed: 0, unknownSub: 0, queueFull: 0, late: 0 };
  // the logs subscriptions: ids and maps of this generation; shedding and the queue are the client's
  let nextId = FIRST_LOGS_ID;
  let pending = new Map<bigint, Pending>();
  let logsSubs = new Map<bigint, number>();
  let lateIds = new Set<bigint>();
  let subs: LogsSubState[] = logsAddrs.map((): LogsSubState => 'idle');
  let shedding = false;
  let lastOverAtMs = 0;
  let logsGen = 0;
  /** Each queued note with what it holds against the queue's budgets. */
  let queue: { readonly note: LogsNote; readonly bytes: number; readonly lines: number }[] = [];
  let queuedBytes = 0;
  let queuedLines = 0;

  const emit = (code: ChainEventCode): void => {
    const e: ChainEvent = Object.freeze({ code, provider });
    try {
      o.events.event(e);
    } catch {
      // the sink's failure is the sink's: the stream never stops for it
    }
  };

  /** A timer this generation owns; once it has fired it is forgotten. */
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

  /** No socket asks for logs now: each one waits for the next socket, or for the end of the shedding. */
  const resetSubs = (): void => {
    subs = logsAddrs.map((): LogsSubState => (shedding ? 'shed' : 'idle'));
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
    resetSubs();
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
    resetSubs();
  };

  /** On the current socket (only a handler of the current generation sends). */
  const send = (text: string): boolean => {
    if (ENCODER.encode(text).byteLength >= maxClient) {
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

  /** Notes before the next one may be missing: the next one carries a new generation. */
  const gap = (): void => {
    logsGen += 1;
  };

  /** One of the logs subscriptions is off until the next socket or the return after shedding. */
  const refuse = (index: number): void => {
    subs[index] = 'refused';
    emit('chain-ws-sub-refused');
  };

  /** Unsubscribes a node subscription id of ours; its late notes are dropped silently. False: the socket failed. */
  const unsubscribe = (g: number, id: bigint): boolean => {
    lateIds.add(id);
    const req = nextId;
    nextId += 1n;
    pending.set(req, { kind: 'unsubscribe' });
    if (!send(`{"jsonrpc":"2.0","id":${req},"method":"logsUnsubscribe","params":[${id}]}`)) {
      fail(g);
      return false;
    }
    return true;
  };

  /** One logsSubscribe per address, on this live socket, as a new set (a new generation of notes). */
  const subscribeLogs = (g: number): void => {
    gap();
    for (const [index, a] of logsAddrs.entries()) {
      const req = nextId;
      nextId += 1n;
      const text = `{"jsonrpc":"2.0","id":${req},"method":"logsSubscribe","params":[{"mentions":["${a}"]},{"commitment":"confirmed"}]}`;
      if (ENCODER.encode(text).byteLength >= maxClient) {
        refuse(index); // only this one: slotSubscribe and the stream stay (review AA, risk 4)
        continue;
      }
      const p: Pending = { kind: 'subscribe', index, answer: 'waiting' };
      pending.set(req, p);
      subs[index] = 'pending';
      if (!send(text)) {
        fail(g);
        return;
      }
      later(R.ackTimeoutMs, () => {
        if (p.answer === 'waiting' && pending.get(req) === p) {
          p.answer = 'timed-out';
          refuse(index);
        }
      });
    }
  };

  /** Over the share: every logs subscription off, until 5 minutes under it. */
  const shed = (g: number): void => {
    shedding = true;
    emit('chain-ws-logs-shed');
    resetSubs();
    for (const p of pending.values()) {
      if (p.kind === 'subscribe' && p.answer === 'waiting') {
        p.answer = 'shed'; // its ack, when it comes, is unsubscribed at once
      }
    }
    const ids = [...logsSubs.keys()];
    logsSubs = new Map();
    for (const id of ids) {
      if (!unsubscribe(g, id)) {
        return;
      }
    }
  };

  /** While shedding: back when the stream has been under its share for 5 minutes. True: subscribe again. */
  const shedOver = (): boolean => {
    if (shedding && o.mono.nowMs() - lastOverAtMs >= R.logsShedMs) {
      shedding = false;
    }
    return !shedding;
  };

  const charge = (g: number, bytes: number): void => {
    if (!o.budget.chargeStream(bytes)) {
      return;
    }
    overShare += 1;
    lastOverAtMs = o.mono.nowMs();
    if (logsAddrs.length > 0 && !shedding) {
      shed(g);
    }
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
      later(R.watchdogEveryMs, watch);
      if (shedding && shedOver()) {
        subscribeLogs(g);
      }
    };
    later(R.watchdogEveryMs, watch);
    if (shedOver()) {
      subscribeLogs(g);
    }
  };

  /** Dropped as junk: it may have been a logs note of ours (with no logs on, the next set starts a new generation anyway). */
  const malformed = (): void => {
    dropped.malformed += 1;
    gap();
  };

  const onLogsNote = (msg: Obj, bytes: number): void => {
    const top = exact(msg, ['jsonrpc', 'method', 'params']);
    const params = top === null ? null : exact(top['params'], ['result', 'subscription']);
    const id = params === null ? undefined : params['subscription'];
    const d = params === null ? null : decodeLogsResult(params['result'] as Json);
    if (typeof id !== 'bigint' || d === null || !d.ok) {
      malformed();
      return;
    }
    const index = logsSubs.get(id);
    if (index === undefined) {
      if (lateIds.has(id)) {
        dropped.late += 1; // one we unsubscribed: silently
      } else {
        dropped.unknownSub += 1; // ids are node-wide: not one this generation mapped
        emit('chain-ws-unknown-sub');
      }
      return;
    }
    const lines = d.value.logs.length;
    if (queue.length >= R.logsQueueMax || queuedBytes + bytes > R.logsQueueMaxBytes || queuedLines + lines > R.logsQueueMaxLines) {
      dropped.queueFull += 1;
      gap();
      return;
    }
    queue.push({ note: Object.freeze({ sub: index, generation: logsGen, ...d.value }), bytes, lines });
    queuedBytes += bytes;
    queuedLines += lines;
  };

  /** An answer to a request of this generation other than slotSubscribe. */
  const onAnswer = (g: number, msg: Obj, p: Pending): void => {
    if (p.kind === 'unsubscribe') {
      return; // `true`, or an error for an id the node already forgot: nothing to do either way
    }
    const answer = exact(msg, ['jsonrpc', 'id', 'result']);
    const id = answer?.['result'];
    const isId = typeof id === 'bigint' && id >= 0n && id <= U64_MAX;
    const taken = isId && (subscriptions.has(id) || logsSubs.has(id));
    if (p.answer !== 'waiting') {
      if (isId && !taken) {
        unsubscribe(g, id); // too late (no ack in 5 s, or shedding began): not ours to keep
      }
      return;
    }
    if (!isId || taken) {
      refuse(p.index); // refused, no subscription id, or one this generation already maps
      return;
    }
    logsSubs.set(id, p.index); // a mapped id wins over the late ones: notes look it up first
    subs[p.index] = 'on';
  };

  const onText = (g: number, text: string): void => {
    const bytes = text.length > R.maxMessageChars ? text.length * 3 : ENCODER.encode(text).byteLength;
    charge(g, bytes);
    if (g !== generation) {
      return; // the shedding's unsubscribe could not be sent: this socket is gone
    }
    if (text.length > R.maxMessageChars) {
      dropped.oversize += 1;
      gap(); // it may have been a logs note of ours
      emit('chain-ws-oversize');
      return;
    }
    let v: Json;
    try {
      v = parseLossless(text);
    } catch {
      malformed();
      return;
    }
    const msg = exact(v, Object.keys(typeof v === 'object' && v !== null ? v : {}));
    if (msg === null || msg['jsonrpc'] !== '2.0') {
      malformed();
      return;
    }
    if (Object.hasOwn(msg, 'method')) {
      if (msg['method'] === 'logsNotification') {
        onLogsNote(msg, bytes);
        return;
      }
      const n = readNotification(msg);
      if (n === null) {
        malformed();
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
    const id = msg['id'];
    // the answer to our slotSubscribe, while we wait for it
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
    // else only an answer to a logs request of this generation (only sent while live)
    const p = typeof id === 'bigint' ? pending.get(id) : undefined;
    if (p === undefined) {
      malformed(); // an id we did not ask with in this generation, or none
      return;
    }
    pending.delete(id as bigint);
    onAnswer(g, msg, p);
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
    nextId = FIRST_LOGS_ID;
    pending = new Map();
    logsSubs = new Map();
    lateIds = new Set(); // the states were reset when the last socket ended (or are the first ones)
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
    drainLogs: (max) => {
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > R.logsQueueMax) {
        throw new TypeError(`drainLogs takes a whole number from 1 to ${R.logsQueueMax}`);
      }
      const taken = queue.slice(0, max);
      queue = queue.slice(taken.length);
      for (const t of taken) {
        queuedBytes -= t.bytes;
        queuedLines -= t.lines;
      }
      const out = taken.map((t) => t.note);
      return Object.freeze(out);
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
        logs: Object.freeze({ subs: Object.freeze([...subs]), queued: queue.length, queuedBytes, queuedLines, shedding, generation: logsGen }),
      }),
  };
  return Object.freeze(client);
}
