// Stream fixtures for step 3g-4 (ingest/gaps.ts, ingest/notes.ts) and 3h: what chain/ws.ts hands its reader.
// - stats({...}): a StreamStats with every field settable, nested ({ logs: { sheds: 2 } }) or flat
//   ({ 'logs.sheds': 2 }), over the defaults of a stream live for a while with its one logs subscription mapped and
//   nothing lost. stats(over, base) changes `base` instead. A name that is no field throws: a typo must not test nothing.
// - statsWith(path, value): one field set to anything at all, for the refusals.
// - fakeStream(): the real stream client (chain/ws.ts) with one logs address, over a fake socket and hand timers, so a
//   test sees the generation, round and seq the real code gives. No network.
// Every address and signature is synthetic, built from bytes at run time (D13, the fixture scan).
import type { Timers } from '../../../src/core/clock.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address } from '../../../src/core/solana.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { createStreamClient, type LogsStats, type SocketHandlers, type StreamClient, type StreamStats } from '../../../src/chain/ws.ts';

// ---------------------------------------------------------------- StreamStats

type DroppedStats = StreamStats['dropped'];
type TopKey = Exclude<keyof StreamStats, 'dropped' | 'logs'>;
type FlatDropped = { readonly [K in keyof DroppedStats as `dropped.${K}`]?: DroppedStats[K] };
type FlatLogs = { readonly [K in keyof LogsStats as `logs.${K}`]?: LogsStats[K] };

/** Any field of StreamStats, nested or flat; the same field both ways is refused. */
export type StatsOver = Partial<Pick<StreamStats, TopKey>> & { readonly dropped?: Partial<DroppedStats>; readonly logs?: Partial<LogsStats> } & FlatDropped & FlatLogs;

/** One field of StreamStats by its flat name. */
export type StatsPath = TopKey | keyof FlatDropped | keyof FlatLogs;

/** Every whole-number field of StreamStats (lastSlotAtMs is a time, and may hold a fraction: performance.now()). */
export const COUNT_PATHS = Object.freeze([
  'generation',
  'reconnects',
  'overShare',
  'shareRecycles',
  'dropped.oversize',
  'dropped.binary',
  'dropped.malformed',
  'dropped.unknownSub',
  'logs.live',
  'logs.queued',
  'logs.dropped',
  'logs.refused',
  'logs.rounds',
  'logs.sheds',
  'logs.malformed',
  'logs.late',
] as const satisfies readonly StatsPath[]);

/** Live on its first socket, the one logs subscription mapped, nothing lost, the last slotNotification at 1,000,000 ms. */
export const LIVE_STATS: StreamStats = Object.freeze({
  state: 'live',
  generation: 1,
  reconnects: 0,
  lastSlotAtMs: 1_000_000,
  lastSlot: 385_000_000n,
  overShare: 0,
  shareRecycles: 0,
  dropped: Object.freeze({ oversize: 0, binary: 0, malformed: 0, unknownSub: 0 }),
  logs: Object.freeze({ live: 1, queued: 0, dropped: 0, refused: 0, shedding: false, rounds: 1, sheds: 0, malformed: 0, late: 0 }),
});

type Fields = Record<string, unknown>;

function merged(over: Readonly<Fields>, base: StreamStats): StreamStats {
  const top: Fields = { ...base };
  const parts: Readonly<Record<string, Fields>> = { dropped: { ...base.dropped }, logs: { ...base.logs } };
  const done = new Set<string>();
  const set = (into: Fields, key: string, path: string, v: unknown): void => {
    if (!Object.hasOwn(into, key) || done.has(path)) {
      throw new Error(`stats(): ${path} is ${done.has(path) ? 'given twice' : 'no field of StreamStats'}`);
    }
    done.add(path);
    into[key] = v;
  };
  for (const [name, v] of Object.entries(over)) {
    const nested = parts[name];
    const [part = '', key = ''] = name.split('.');
    if (nested !== undefined) {
      for (const [k, x] of Object.entries(v as Fields)) {
        set(nested, k, `${name}.${k}`, x);
      }
    } else {
      set(name.includes('.') ? (parts[part] ?? {}) : top, name.includes('.') ? key : name, name, v);
    }
  }
  return Object.freeze({ ...top, dropped: Object.freeze(parts['dropped']), logs: Object.freeze(parts['logs']) }) as unknown as StreamStats;
}

/** A frozen StreamStats: `over`'s fields over `base` (the live defaults). */
export function stats(over: StatsOver = {}, base: StreamStats = LIVE_STATS): StreamStats {
  return merged(over as Readonly<Fields>, base);
}

/** `base` with one field set to any value at all, whatever its type says. */
export function statsWith(path: StatsPath, value: unknown, base: StreamStats = LIVE_STATS): StreamStats {
  return merged({ [path]: value }, base);
}

/** The value of one field by its flat name. */
export function fieldOf(s: StreamStats, path: StatsPath): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o as Fields)[k], s);
}

// ---------------------------------------------------------------- the real stream over a fake socket

/** A synthetic signature for n (its text is never a real one). */
export function synthSignature(n: number): string {
  return base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i < 4 ? (n >>> (8 * i)) & 255 : (i * 13 + 7) & 255)));
}

export interface FakeStream {
  readonly client: StreamClient;
  now(): number;
  /** Time passes, the due timers run in order. */
  advance(ms: number): void;
  /** The newest socket opens. */
  open(): void;
  /** The node acknowledges slotSubscribe: live, and the logs request is sent. */
  slotAck(): void;
  /** The node acknowledges the newest logsSubscribe with a new subscription id. */
  logsAck(): void;
  /** open, slotAck and logsAck. */
  up(): void;
  /** A slotNotification (feeds the watchdog). */
  slot(slot: bigint): void;
  /** A logsNotification of the mapped subscription. */
  note(slot: bigint, n: number): void;
  /** A logsNotification of the mapped subscription whose result does not decode. */
  badNote(): void;
  /** Any text at all on the newest socket (a message cut off on the wire, for one). */
  raw(text: string): void;
  /** Binary data: the client ends the socket. */
  binary(): void;
  /** The newest socket closes. */
  close(): void;
  /** What the budget says of every message from now on. */
  share(over: boolean): void;
}

/** The real client on one synthetic logs address, not started; the clock starts at `start`, the backoff is always 1,000 ms. */
export function fakeStream(start = 1_000_000): FakeStream {
  let now = start;
  let over = false;
  let timers: { readonly at: number; readonly fn: () => void; live: boolean }[] = [];
  const sockets: { readonly h: SocketHandlers; readonly sent: string[] }[] = [];
  let sub = 100;
  const hand: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
  };
  const client = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, h) => {
      const sent: string[] = [];
      sockets.push({ h, sent });
      return {
        send: (text) => {
          sent.push(text);
          return true;
        },
        terminate: () => undefined,
      };
    },
    timers: hand,
    mono: { nowMs: () => now },
    jitter: () => 0,
    slots: { report: () => undefined },
    budget: { chargeStream: () => over },
    events: { event: () => undefined },
    logs: [address(base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i * 17 + 5) & 255)))],
  });
  const socket = (): { readonly h: SocketHandlers; readonly sent: string[] } => {
    const s = sockets.at(-1);
    if (s === undefined) {
      throw new Error('fakeStream: not started');
    }
    return s;
  };
  const message = (text: string): void => socket().h.message(text);
  const logsNotification = (result: string): string => `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":${result},"subscription":${sub}}}`;
  const s: FakeStream = {
    client,
    now: () => now,
    advance: (ms) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) {
          break;
        }
        now = due.at;
        due.live = false;
        due.fn();
      }
      now = end;
      timers = timers.filter((t) => t.live);
    },
    open: () => socket().h.open(),
    slotAck: () => message('{"jsonrpc":"2.0","result":7,"id":1}'),
    logsAck: () => {
      const request = socket().sent.findLast((t) => t.includes('"logsSubscribe"')) ?? '';
      const id = /"id":(\d+)/.exec(request)?.[1];
      if (id === undefined) {
        throw new Error('fakeStream: no logsSubscribe sent on this socket');
      }
      sub += 1; // a node gives each subscription a new id
      message(`{"jsonrpc":"2.0","result":${sub},"id":${id}}`);
    },
    up: () => {
      s.open();
      s.slotAck();
      s.logsAck();
    },
    slot: (n) => message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${n - 1n},"root":${n - 32n},"slot":${n}},"subscription":7}}`),
    note: (n, i) => message(logsNotification(`{"context":{"slot":${n}},"value":{"signature":"${synthSignature(i)}","err":null,"logs":["Program log: a"]}}`)),
    badNote: () => message(logsNotification('{"context":{"slot":1}}')),
    raw: message,
    binary: () => socket().h.message(new ArrayBuffer(4)),
    close: () => socket().h.closed(),
    share: (o) => {
      over = o;
    },
  };
  return Object.freeze(s);
}
