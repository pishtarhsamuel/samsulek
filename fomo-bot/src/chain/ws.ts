// The live block feed (docs/CHAIN_DESIGN.md s.7, step 7f): one WebSocket to the provider, slotSubscribe
// first, and each slotNotification of our subscription reported to the slot feed on 'stream'. The state
// machine is pure: the socket comes from an injected factory (chain/ws-socket.ts makes the real one),
// timers and the clock are injected, so a test drives it by hand.
// - Generations: every socket is one generation, and the handlers of an older one do nothing, so a close
//   that never fires (VERIFIED_FACTS s.9: after a server close frame without a TCP close it never does),
//   or fires late, changes nothing. Request ids and the subscription id map belong to one generation.
// - Timeouts: 10 s to open, 5 s for the ack, and our own watchdog (the node never pings): checked every
//   second, 5 s without a slotNotification while live is a stall. Each ends the socket without waiting
//   for its close, then backs off: 250 to 1,000 ms after a connection that was live for 10 s (10 ms when
//   the peer ended it and no feed of the group is left, P300), else jitter in [1 s, min(60 s, 2^n s)], n the failures in a row since such a one (P292).
// - Incoming: every message's length is charged to the budget after receipt (its UTF-8 bytes; an
//   oversize one at three bytes a character); over 65,536 characters it is dropped and counted; binary
//   data ends the socket; anything but our ack, our refusal or a slotNotification of exactly the
//   recorded shape is dropped and counted; a notification for a subscription this generation did not
//   map is dropped and counted (ids are node-wide). The budget says when the stream is over its share
//   of the data bucket; that is counted, and the logs subscriptions are what shed then.
// - Outgoing: a client message of 4,000 UTF-8 bytes or more is our bug, never sent (the node ends the
//   connection at 4,096), and the stream stops.
// - More than 6 reconnects in 10 minutes is flapping (an event each time it crosses; entries stay off,
//   the app's). stop() is final. Events carry codes only; a failing sink never stops the stream.
// - recycle() ends the current socket as a failure (backoff, a new generation, the next connection may
//   reach another node): the read client calls it when HTTP keeps answering far ahead of the feed, so a
//   stream on a lagging node cannot hold the feed behind the chain (review AA, risk 1).
// Step 7h-4 (s.30.5), the logs subscriptions, at most 2, on the same connection:
// - After the slot ack, one logsSubscribe per address (`mentions` takes one), ids from 2 in this
//   generation; each ack maps its own. A refusal, an answer that is no new id, or a request of 4,000
//   bytes or more turns only that one off (`chain-ws-sub-refused`): the slot stream stays (review AA,
//   risk 4). A request the socket will not take ends the socket. A new generation subscribes again.
// - A logsNotification is read exactly (chain/decode.ts decodeLogsResult; log lines are untrusted text)
//   and queued, at most 5,000 notes and 128 MiB of estimated heap (beyond: dropped and counted), for
//   drainLogs. It never feeds the watchdog or the slot feed: its slot is a transaction's, not the tip.
// - Over the share every logs subscription is unsubscribed (`chain-ws-logs-shed`), and one acknowledged
//   meanwhile too; late notifications of those ids are dropped silently. Only after 5 minutes under the
//   share, on any generation, are they asked for again (`chain-ws-logs-back`) (review AA, risk 5).
// Step 3b (PHASE3_DESIGN s.6, C23): a run of messages charged over the share on one socket (from its first, which
// sheds the logs, to one 60 s later, none under the share between), logs or not, ends the socket as a failure
// (`chain-ws-share-recycle`), at most once in 5 minutes. It clears what a new socket does not carry over (a logs
// subscription whose end the node never confirmed, review AF). It does not stop a node that floods every socket: such
// a node keeps the stream over its share almost all the time, recycle or not (R1 security 6). That fails closed: P0
// keeps its room, P1 to P4 starve and every vet is refused; 3h alerts on 2 or more share recycles in 15 minutes (C56).
// Step 3k-15 (PHASE3_DESIGN s.24.39, P313): `mode` 'block' asks with blockSubscribe instead (PublicNode's logs feed loses
// whole slots, its block feed fewer). One message then holds every trade of a slot: each becomes a note with the next
// `seq`, one that does not read takes its number and is counted, and a message may be 1,048,576 characters long. The rest
// is the same, so what this file calls logs is the trades' subscription in both modes.
import type { MonoClock, Timers } from '../core/clock.ts';
import { parseLossless, type Json } from '../core/json.ts';
import { address, type Address, type Signature, type Slot } from '../core/solana.ts';
import type { BudgetGovernor } from './budget.ts';
import type { SlotReporter } from './client.ts';
import { decodeBlockResult, decodeLogsResult, type LogsResult, type TxError, type UntrustedText } from './decode.ts';
import type { ChainEvent, ChainEventCode, ChainEvents } from './events.ts';
import type { ProviderEndpoint } from './providers.ts';

export const STREAM_RULES = Object.freeze({
  openTimeoutMs: 10_000,
  ackTimeoutMs: 5_000,
  /** No slotNotification this long while live is a stall (the most seen apart was 495 ms, VERIFIED_FACTS s.9). */
  stallMs: 5_000,
  watchdogEveryMs: 1_000,
  maxMessageChars: 65_536,
  /** The block mode's: 8 times the longest seen (133 KB), and at about 27 KB a trade some 38 trades of one slot (P316). */
  maxBlockMessageChars: 1_048_576,
  /** The node ends the connection at 4,096 bytes; ours stop short of it. */
  maxClientMessageBytes: 4_000,
  backoffMinMs: 1_000,
  backoffMaxMs: 60_000,
  /** Live this long, and the backoff starts again: the next wait is the fast one (P292: the free node ends good connections too). */
  stableLiveMs: 10_000,
  fastMinMs: 250,
  fastMaxMs: 1_000,
  /** This long after the peer ended a healthy socket it asks `alone`: one cut has told every socket its end by then (P300). */
  aloneMs: 10,
  /** More reconnects than this within the window is flapping. */
  flappingCount: 6,
  flappingWindowMs: 600_000,
  /** Logs subscriptions on the one connection, at most (3 subscriptions in all, ARCHITECTURE s.6). */
  maxLogs: 2,
  /** Logs notes waiting for drainLogs, at most, and their estimated heap at most (128 MiB). */
  logsQueueMax: 5_000,
  logsQueueMaxBytes: 134_217_728,
  /**
   * The estimate of a note's heap, above every measured case (review AE, security 1): a two-byte string per
   * character of its message, each line's string and wrapper (about 64 bytes for an empty one), the note.
   */
  logsBytesPerChar: 2,
  logsBytesPerLine: 96,
  logsBytesPerNote: 512,
  /** Over the share, the logs stay off until this long under it (review AA, risk 5). */
  logsShedMs: 300_000,
  /**
   * Over the share this long (every message on the socket charged over it, from the run's first to its latest), the
   * stream ends its socket itself, logs or not (C23, review AE re-check)...
   */
  shareRecycleMs: 60_000,
  /** ...at most once in this long. */
  shareRecycleEveryMs: 300_000,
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

export interface LogsStats {
  /** Logs subscriptions this generation's acks mapped and not shed since; 0 when not live. */
  readonly live: number;
  readonly queued: number;
  /** Notes dropped because the queue was full. */
  readonly dropped: number;
  /** Logs subscriptions refused by the node, answered without a new id, or too large to send. */
  readonly refused: number;
  /** Over the share: no logs subscription until 5 minutes under it. */
  readonly shedding: boolean;
  /** Subscribe rounds so far (each go-live and each return after a shed): a note's `round` is one of them. */
  readonly rounds: number;
  /** Sheds so far (review AA, risk 5). */
  readonly sheds: number;
  /** logsNotification messages dropped as malformed (also in `dropped.malformed`); an oversize one is only there. */
  readonly malformed: number;
  /** Notifications of shed ids, dropped without being read further (review AE, security 5). */
  readonly late: number;
}

export interface StreamStats {
  readonly state: StreamState;
  readonly generation: number;
  readonly reconnects: number;
  readonly lastSlotAtMs: number | null;
  /** The slot told then: how far the feed has come, for its lateness (PHASE3_DESIGN P307). The last one, not the highest, so a new connection that is late shows it. */
  readonly lastSlot: bigint | null;
  /** Messages charged while the shared part of the data bucket was over its share. */
  readonly overShare: number;
  /** Sockets the stream ended itself for staying over the share (C23). */
  readonly shareRecycles: number;
  readonly dropped: { readonly oversize: number; readonly binary: number; readonly malformed: number; readonly unknownSub: number };
  readonly logs: LogsStats;
}

/** One transaction told by a subscription of ours: in memory for its consumer only (D13, review AD security 6). */
export interface LogsNote {
  /** The index, in the `logs` option, of the address this subscription mentions. */
  readonly sub: number;
  /** The subscribe round of its subscription: a new round means the notes between may be missing. */
  readonly round: number;
  /**
   * Every notification of a mapped subscription gets the next number, and in the block mode every trade of it, kept
   * or lost (a full queue, a malformed one): a jump between two notes is a gap (review AE, risk 1).
   */
  readonly seq: number;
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
  /** The oldest queued logs notes, at most `max` (a whole number from 1), taken off the queue. */
  drainLogs(max: number): readonly LogsNote[];
}

/** How the trades are asked for: logsSubscribe (one message a trade) or blockSubscribe (one message a slot). */
export type FeedMode = 'logs' | 'block';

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
  /** The addresses to subscribe the logs of, at most 2, each once (one logsSubscribe each). */
  readonly logs?: readonly Address[];
  /** Absent: 'logs'. */
  readonly mode?: FeedMode;
  /** True: the group has no feed and none on its way, so this one, healthy until the peer ended it, starts now (P300). Absent, throwing or anything else: the fast wait. */
  readonly alone?: () => boolean;
  /** Only tighter than STREAM_RULES' own: a test reaches the size check, chain/ws-group.ts shares one queue's room among its feeds (P293). */
  readonly tighten?: { readonly maxClientMessageBytes?: number; readonly logsQueueMax?: number; readonly logsQueueMaxBytes?: number };
}

const R = STREAM_RULES;
const I63_MAX = (1n << 63n) - 1n;
const ENCODER = new TextEncoder();
const SUBSCRIBE_ID = 1n;
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
/** A generation's logs requests are numbered from here (1 is slotSubscribe). */
const FIRST_LOGS_ID = 2n;
/** As every HTTP read (s.5, R6); the move to 'finalized' is its own reviewed step (s.30.4a). */
const LOGS_COMMITMENT = 'confirmed';

/** What the two modes do differently (P313). */
interface Mode {
  readonly subscribe: string;
  readonly unsubscribe: string;
  readonly note: string;
  readonly maxChars: number;
  params(a: Address): string;
  /** The trades of a note's result, null for one that does not read; null: the whole note does not. */
  read(result: Json, a: Address): readonly (LogsResult | null)[] | null;
}
const MODES: Readonly<Record<FeedMode, Mode>> = Object.freeze({
  logs: Object.freeze({
    subscribe: 'logsSubscribe',
    unsubscribe: 'logsUnsubscribe',
    note: 'logsNotification',
    maxChars: R.maxMessageChars,
    params: (a: Address) => `[{"mentions":["${a}"]},{"commitment":"${LOGS_COMMITMENT}"}]`,
    read: (result: Json) => {
      const d = decodeLogsResult(result);
      return d.ok ? [d.value] : null;
    },
  }),
  block: Object.freeze({
    subscribe: 'blockSubscribe',
    unsubscribe: 'blockUnsubscribe',
    note: 'blockNotification',
    maxChars: R.maxBlockMessageChars,
    params: (a: Address) => `[{"mentionsAccountOrProgram":"${a}"},{"commitment":"${LOGS_COMMITMENT}","encoding":"base64","transactionDetails":"full","maxSupportedTransactionVersion":1,"showRewards":false}]`,
    read: (result: Json, a: Address) => {
      const d = decodeBlockResult(result, a);
      return d.ok ? d.value : null;
    },
  }),
});

type Obj = Readonly<Record<string, Json>>;

interface SubRequest {
  readonly kind: 'sub';
  readonly index: number;
  /** False once a shed began while it waited: its ack is unsubscribed at once. */
  wanted: boolean;
}
/** A logs id this generation unsubscribed: its address, and whether the node confirmed the end. */
interface Quiet {
  readonly index: number;
  ended: boolean;
}
type LogsRequest = SubRequest | { readonly kind: 'unsub'; readonly ending: Quiet };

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

/** A note's subscription and its result still unread, or null when the envelope is not exact. */
function readLogsEnvelope(o: Obj): { readonly subscription: bigint; readonly result: Json } | null {
  const top = exact(o, ['jsonrpc', 'method', 'params']);
  const params = top === null ? null : exact(top['params'], ['result', 'subscription']);
  const subscription = params?.['subscription'];
  if (params === null || typeof subscription !== 'bigint') {
    return null;
  }
  return { subscription, result: params['result'] as Json };
}

/**
 * A frozen copy of the logs addresses: the length read once, each address once by its index (never the
 * list's own iterator, review AE security 3); at most 2, each a canonical address, each once.
 */
function checkedLogs(v: unknown): readonly Address[] {
  if (v === undefined) {
    return Object.freeze([]);
  }
  const list = v as readonly unknown[];
  const n: unknown = Array.isArray(v) ? list.length : null;
  if (typeof n !== 'number' || n > R.maxLogs) {
    throw new TypeError(`logs: a list of at most ${R.maxLogs} addresses`);
  }
  const out: Address[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = address(list[i]);
    if (out.includes(a)) {
      throw new TypeError('logs: each address once');
    }
    out.push(a);
  }
  return Object.freeze(out);
}

export function createStreamClient(o: StreamClientOptions): StreamClient {
  const tightened = (name: 'maxClientMessageBytes' | 'logsQueueMax' | 'logsQueueMaxBytes'): number => {
    const v = o.tighten?.[name] ?? R[name];
    if (!Number.isInteger(v) || v < 1 || v > R[name]) {
      throw new TypeError(`${name} may only be tightened: a whole number from 1 to ${R[name]}`);
    }
    return v;
  };
  const maxClient = tightened('maxClientMessageBytes');
  const queueMax = tightened('logsQueueMax');
  const queueMaxBytes = tightened('logsQueueMaxBytes');
  const logs = checkedLogs(o.logs);
  const named = o.mode ?? 'logs';
  if (!Object.hasOwn(MODES, named)) {
    throw new TypeError('mode: logs or block');
  }
  const mode = MODES[named];
  const provider = o.endpoint.id;
  let state: StreamState = 'idle';
  let generation = 0;
  let handle: SocketHandle = NO_SOCKET;
  let subscriptions = new Set<bigint>();
  // this generation's logs: mapped ids (to the address index), shed ids, requests waiting for an answer
  let logSubs = new Map<bigint, number>();
  let quiet = new Map<bigint, Quiet>();
  let requests = new Map<bigint, LogsRequest>();
  let nextId = FIRST_LOGS_ID;
  /** The live timers' cancels: each leaves when its timer fires, so an hour live holds one, not 3,600. */
  const cancels = new Set<() => void>();
  /** Failures in a row since a connection was last live for stableLiveMs. */
  let attempt = 0;
  let liveSinceMs = 0;
  let lastSlotAtMs: number | null = null;
  let lastSlot: bigint | null = null;
  /** The watchdog's reference: the ack, then each slotNotification. */
  let beatAtMs = 0;
  let reconnects = 0;
  let reconnectTimes: number[] = [];
  let flapping = false;
  let overShare = 0;
  const dropped = { oversize: 0, binary: 0, malformed: 0, unknownSub: 0 };
  let shedding = false;
  /** While shedding: the first message charged under the share since the last one over it. */
  let underSinceMs: number | null = null;
  /** C23: the first message of this socket's current run charged over the share; null after one under it, at a new socket and at a share recycle. */
  let overSinceMs: number | null = null;
  let shareRecycledAtMs: number | null = null;
  let shareRecycles = 0;
  const queue: LogsNote[] = [];
  /** Each queued note's estimated heap, and their sum. */
  const queueBytes: number[] = [];
  let queuedBytes = 0;
  let logsDropped = 0;
  let logsRefused = 0;
  let logsRound = 0;
  let logsSeq = 0;
  let logsSheds = 0;
  let logsMalformed = 0;
  let logsLate = 0;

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

  const backoffMs = (): number => {
    const j = o.jitter();
    const f = typeof j === 'number' && j >= 0 && j < 1 ? j : 1; // a bad jitter waits the longest
    const low = attempt === 0 ? R.fastMinMs : R.backoffMinMs;
    const top = attempt === 0 ? R.fastMaxMs : Math.min(R.backoffMaxMs, 1_000 * 2 ** Math.min(attempt, 30));
    // whole milliseconds: the real timers refuse anything else (review AA, security 1)
    return low + Math.floor(f * (top - low));
  };

  const isAlone = (): boolean => {
    try {
      return o.alone?.() === true;
    } catch {
      return false;
    }
  };

  /**
   * This generation's socket failed: end it, then back off (a late event of an older one does nothing). `byPeer`: the
   * socket's own end, not our word that something is wrong with it: only then may the wait fall away (P300).
   */
  const fail = (g: number, byPeer = false): void => {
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
    }
    attempt = wasLive && now - liveSinceMs >= R.stableLiveMs ? 0 : attempt + 1;
    state = 'backoff';
    const wait = backoffMs();
    if (!byPeer || attempt > 0 || o.alone === undefined) {
      later(wait, () => connect(true));
      return;
    }
    later(R.aloneMs, () => {
      if (isAlone()) {
        connect(true);
      } else {
        later(wait - R.aloneMs, () => connect(true)); // the fast wait is 250 ms or more
      }
    });
  };

  const stopNow = (): void => {
    state = 'stopped';
    generation += 1;
    clearTimers();
    endSocket();
  };

  /** On the current socket; 'too-large' is never sent (the node would end the connection). */
  const put = (text: string): 'sent' | 'too-large' | 'refused' => {
    if (ENCODER.encode(text).byteLength >= maxClient) {
      return 'too-large';
    }
    try {
      return handle.send(text) ? 'sent' : 'refused';
    } catch {
      return 'refused';
    }
  };

  /** slotSubscribe: too large is our bug, and the stream stops (only a handler of the current generation sends). */
  const send = (text: string): boolean => {
    const r = put(text);
    if (r === 'too-large') {
      emit('chain-our-bug');
      stopNow();
    }
    return r === 'sent';
  };

  const refused = (): void => {
    logsRefused += 1;
    emit('chain-ws-sub-refused');
  };

  /** One logsSubscribe per address on this generation's live socket, unless the logs are shed. */
  const subscribeLogs = (g: number): void => {
    if (shedding || logs.length === 0) {
      return;
    }
    logsRound += 1; // every id mapped from here is of this round: a shed or a new generation clears them first
    for (const [index, a] of logs.entries()) {
      const id = nextId;
      nextId += 1n;
      const r = put(`{"jsonrpc":"2.0","id":${id},"method":"${mode.subscribe}","params":${mode.params(a)}}`);
      if (r === 'too-large') {
        refused(); // only this one is off: slotSubscribe and the stream stay (review AA, risk 4)
        continue;
      }
      if (r === 'refused') {
        fail(g);
        return;
      }
      requests.set(id, { kind: 'sub', index, wanted: true });
    }
  };

  /** The node stops this logs subscription of that address; its late notifications drop silently. False when the socket ended. */
  const unsubscribe = (g: number, sub: bigint, index: number): boolean => {
    const ending: Quiet = { index, ended: false };
    quiet.set(sub, ending);
    const id = nextId;
    nextId += 1n;
    requests.set(id, { kind: 'unsub', ending });
    if (put(`{"jsonrpc":"2.0","id":${id},"method":"${mode.unsubscribe}","params":[${sub}]}`) !== 'sent') {
      fail(g); // the logs must stop: a new socket subscribes none while they are shed
      return false;
    }
    return true;
  };

  /**
   * What chargeStream said: over the share, the logs are shed until 5 minutes under it (review AA, risk 5); still over
   * it 60 s on, the socket is ended (C23).
   */
  const share = (g: number, over: boolean): void => {
    const now = o.mono.nowMs();
    if (over) {
      overShare += 1;
      overSinceMs ??= now;
    } else {
      overSinceMs = null;
    }
    shedOrBack(g, over, now);
    // C23 (review AE re-check): a shed that did not bring the stream under its share (a flood on the slot feed, or on a
    // logs subscription the node never confirmed ended, review AF) is ended with the socket, at most once in 5 minutes
    const run = overSinceMs === null ? 0 : now - overSinceMs;
    const due = run >= R.shareRecycleMs && (shareRecycledAtMs === null || now - shareRecycledAtMs >= R.shareRecycleEveryMs);
    // the message handler already passes only this socket's messages; this check keeps a socket that shedOrBack ended
    // (a refused send) from being ended twice, which cannot meet `due` today (a shed comes at a run's first message)
    if (due && g === generation && (state === 'connecting' || state === 'subscribing' || state === 'live')) {
      shareRecycledAtMs = now; // the socket's run ends with it: the next socket's connect() starts none
      shareRecycles += 1;
      fail(g);
      emit('chain-ws-share-recycle');
    }
  };

  /** The logs' part of share(): shed when over, back after 5 minutes under. */
  const shedOrBack = (g: number, over: boolean, now: number): void => {
    if (logs.length === 0) {
      return; // nothing to shed
    }
    if (over) {
      underSinceMs = null;
      if (!shedding) {
        shedding = true;
        logsSheds += 1;
        emit('chain-ws-logs-shed');
        for (const r of requests.values()) {
          if (r.kind === 'sub') {
            r.wanted = false;
          }
        }
        for (const [sub, index] of logSubs) {
          if (!unsubscribe(g, sub, index)) {
            return;
          }
        }
        logSubs.clear();
      }
      return;
    }
    if (!shedding) {
      return;
    }
    if (underSinceMs === null) {
      underSinceMs = now;
      return;
    }
    if (now - underSinceMs >= R.logsShedMs) {
      shedding = false;
      underSinceMs = null;
      emit('chain-ws-logs-back');
      if (state === 'live') {
        subscribeLogs(g); // else the next go-live asks for them
      }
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
    };
    later(R.watchdogEveryMs, watch);
    subscribeLogs(g);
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
      lastSlot = n.slot;
      o.slots.report('stream', n.slot);
    }
  };

  /** A note of the trades: each trade queued when it is ours; never the watchdog's beat, never the slot feed. */
  const onLogs = (g: number, msg: Obj, chars: number): void => {
    const env = readLogsEnvelope(msg);
    if (env === null) {
      dropped.malformed += 1;
      logsMalformed += 1;
      return;
    }
    const index = logSubs.get(env.subscription);
    if (index === undefined) {
      if (quiet.has(env.subscription)) {
        logsLate += 1; // a shed id's late notification: counted, never decoded, no event
      } else {
        dropped.unknownSub += 1;
        emit('chain-ws-unknown-sub');
      }
      return;
    }
    const trades = mode.read(env.result, logs[index] as Address) ?? [null]; // a note that does not read: one number, lost
    const kept = trades.reduce((n, v) => n + Number(v !== null), 0);
    for (const v of trades) {
      logsSeq += 1; // ours: its number is taken whether it is kept or lost, so a gap shows
      if (v === null) {
        dropped.malformed += 1;
        logsMalformed += 1;
        continue;
      }
      // its lines cost the heap more than its characters (an empty one about 64 bytes; review AE, security 1); the text of
      // the message may live as long as any line of it, so the trades kept of it are charged the whole of it between them
      const bytes = Math.ceil((R.logsBytesPerChar * chars) / kept) + R.logsBytesPerLine * v.logs.length + R.logsBytesPerNote;
      if (queue.length >= queueMax || queuedBytes + bytes > queueMaxBytes) {
        logsDropped += 1;
        continue;
      }
      queue.push(Object.freeze({ sub: index, round: logsRound, seq: logsSeq, generation: g, slot: v.slot, signature: v.signature, err: v.err, logs: v.logs }));
      queueBytes.push(bytes);
      queuedBytes += bytes;
    }
  };

  /**
   * An answer to one of this generation's logsSubscribe requests. The node shares one id per address between
   * its clients (VERIFIED_FACTS s.10): an id we ended, the end confirmed, may come back for the same address,
   * and is that address's again; given for another address, or before the confirmation, it is refused.
   */
  const onLogsAck = (g: number, msg: Obj, req: SubRequest): void => {
    const sub = exact(msg, ['jsonrpc', 'id', 'result'])?.['result'];
    const ended = typeof sub === 'bigint' ? quiet.get(sub) : undefined;
    const again = ended !== undefined && ended.ended && ended.index === req.index;
    if (typeof sub !== 'bigint' || sub < 0n || subscriptions.has(sub) || logSubs.has(sub) || (ended !== undefined && !again)) {
      refused(); // an error, or no new subscription id: only this one is off
      return;
    }
    if (req.wanted) {
      quiet.delete(sub);
      logSubs.set(sub, req.index);
    } else {
      unsubscribe(g, sub, req.index); // acknowledged after the shed began
    }
  };

  const onText = (g: number, text: string): void => {
    const bytes = text.length > mode.maxChars ? text.length * 3 : ENCODER.encode(text).byteLength;
    share(g, o.budget.chargeStream(bytes));
    if (g !== generation) {
      return; // shedding or the logs' return ended this socket
    }
    if (text.length > mode.maxChars) {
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
      if (msg['method'] === mode.note) {
        onLogs(g, msg, text.length);
      } else {
        onSlot(msg);
      }
      return;
    }
    const id = msg['id'];
    if (state === 'subscribing' && id === SUBSCRIBE_ID) {
      const sub = exact(msg, ['jsonrpc', 'id', 'result'])?.['result'];
      if (typeof sub === 'bigint' && sub >= 0n) {
        subscriptions.add(sub);
        goLive(g);
      } else {
        fail(g); // refused (an error) or no subscription id: this socket cannot feed slots
      }
      return;
    }
    // else only an answer to one of this generation's logs requests, once
    const req = typeof id === 'bigint' ? requests.get(id) : undefined;
    if (req === undefined) {
      dropped.malformed += 1;
      return;
    }
    requests.delete(id as bigint);
    if (req.kind === 'sub') {
      onLogsAck(g, msg, req);
    } else if (exact(msg, ['jsonrpc', 'id', 'result'])?.['result'] === true) {
      req.ending.ended = true; // confirmed: the id may come back for its own address
    } // any other answer to a logsUnsubscribe: its notes stay late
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
        share(g, o.budget.chargeStream(data.byteLength));
      }
      dropped.binary += 1; // the node sends text only: binary ends the socket
      fail(g);
    },
    closed: () => fail(g, true),
    error: () => fail(g, true),
  });

  /** Called by start() when idle, and by the backoff timer (which stop() cancels). */
  function connect(again: boolean): void {
    generation += 1;
    const g = generation;
    subscriptions = new Set();
    logSubs = new Map();
    quiet = new Map();
    requests = new Map();
    nextId = FIRST_LOGS_ID;
    state = 'connecting';
    overSinceMs = null; // C23: a run over the share is one socket's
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
        lastSlot,
        overShare,
        shareRecycles,
        dropped: Object.freeze({ ...dropped }),
        logs: Object.freeze({
          live: state === 'live' ? logSubs.size : 0,
          queued: queue.length,
          dropped: logsDropped,
          refused: logsRefused,
          shedding,
          rounds: logsRound,
          sheds: logsSheds,
          malformed: logsMalformed,
          late: logsLate,
        }),
      }),
    drainLogs: (max) => {
      if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1) {
        throw new TypeError('drainLogs takes a whole number from 1');
      }
      const out = queue.splice(0, max);
      for (const b of queueBytes.splice(0, out.length)) {
        queuedBytes -= b;
      }
      return Object.freeze(out);
    },
  };
  return Object.freeze(client);
}
