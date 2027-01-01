// The world of step 3h-5's tests (PHASE3_DESIGN s.21.2, s.21.3, s.21.6, s.21.12): the real createDataPlane, with its real
// governor, stream client, read client, books, health and safety service, over a fake provider that this file makes.
// - One queue of moments on a hand clock holds the plane's timers and the provider's answers, so two hours take seconds.
//   Every moment is followed by a macrotask: whatever an async step does with an answer is done before the clock moves.
// - The transport answers each JSON-RPC method the plane may ask (chain/decode.ts's exact shapes) after `latency` ms. A
//   method it must never see is an answer too, and is kept in `sent`: the tests judge it.
// - There are two providers since step 3k-15 (s.24.39): Solana's own node for the reads (`sent`), and the feed's, which
//   answers getGenesisHash and getSlot too (`tipSent`), by knobs of its own.
// - Each socket speaks slotSubscribe and blockSubscribe as the feed's node does (acks with a new id each, slotNotification
//   once a second, a blockNotification per trade) and keeps every message sent to it. The plane holds a group of
//   connections (step 3k-10, s.24.32; one since 3k-15): every open one is spoken to. A socket has a place among those that
//   run, from 0, the lowest free one.
// - getSlot is answered by its commitment: 'finalized' is FINALIZED_BEHIND under 'confirmed'.
// - The chain: one slot every 400 ms from BASE. The block time of a slot is the wall time it began, in seconds. Everything
//   traded is also on the marker's page, whether the stream carried it or not.
// - `spiedPlane` loads a copy of app/data-plane.ts whose makers (createReadClient, createLoop, ...) tell what they were
//   given and what they made. The copies live in this process's module map only (as in data-plane.test.ts, R31).
// Every mint, pool, user and signature is made from a hash (D13); the only real addresses are FOMO's own, from
// fomo/addresses.ts, and the public program ids. No key, no network, no real time. Written before the code (D14).
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type * as planeFile from '../../../src/app/data-plane.ts';
import type { DataPlane, DataPlaneOptions, DataPlaneReport, PlaneRecords } from '../../../src/app/data-plane.ts';
import type { Alert, LatchReason } from '../../../src/app/faults.ts';
import type { HealthLog } from '../../../src/app/health.ts';
import { SLOT_FEED_DEFAULTS, createSlotFeed } from '../../../src/app/slots.ts';
import { createTagger } from '../../../src/app/tags.ts';
import { createTimeGuard } from '../../../src/app/time-guard.ts';
import { rentFormula, type Account } from '../../../src/chain/decode.ts';
import type { HttpOutcome, HttpRequest } from '../../../src/chain/http.ts';
import { MAINNET_GENESIS_HASH, PUBLICNODE, PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import type { SocketHandlers } from '../../../src/chain/ws.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import { base58Exact, base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Tagger } from '../../../src/core/tags.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import type { HourReading } from '../../../src/fomo/anchors.ts';
import type { FlowMinuteRecord } from '../../../src/fomo/flow.ts';
import type { VetVerdict } from '../../../src/safety/vet.ts';
import { blockText, itemText, keyBytes, txV1 } from '../chain/block-fixtures.ts';
import { curveTrade, noteLines, poolTrade, synth, synthSig, topLevel } from '../fomo/flow-fixtures.ts';
import { TAGGER, curveBuy, mintKey, poolBuy, poolKey, userKey } from '../ingest/notes-fixtures.ts';
import type { Secret } from '../ingest/leak-scan.ts';

/** The monotonic time of every start, and the wall time then: 30 seconds into an hour of UTC. */
export const M0 = 5_000_000;
export const HOUR_UTC = Date.UTC(2026, 11, 22, 10, 0, 0);
export const W0 = HOUR_UTC + 30_000;
export const MINUTE = 60_000;
export const BASE = 387_000_000n;
const SLOT_MS = 400;
/** The chain's newest confirmed slot at a time, and how far the finalized one is behind it. */
export const slotAt = (mono: number): Slot => slot(BASE + BigInt(Math.floor((mono - M0) / SLOT_MS)));
const FINALIZED_BEHIND = 0n; // since Alpenglow (VERIFIED_FACTS s.9, s.21)

export interface Sent {
  /** When it was asked. */
  readonly at: number;
  readonly id: bigint;
  readonly method: string;
  readonly params: readonly Json[];
}
/** An answer of the provider: at once decided, sent after the latency; 'hang' waits for `release`; a throw is the transport's. */
export type Answer = HttpOutcome | 'hang';

export interface FakeSocket {
  /** Its place among the sockets that run (the header). */
  readonly feed: number;
  readonly url: string;
  readonly h: SocketHandlers;
  /** What the plane sent, in order. */
  readonly sent: string[];
  /** When the plane ended it; null while it runs. */
  terminatedAt: number | null;
  /** The slot and block subscription ids the node gave; null before their acks. */
  slotSub: number | null;
  logSub: number | null;
}

/** One trade of the chain, as the marker's page lists it. */
export interface Listed {
  readonly signature: string;
  readonly slot: Slot;
  readonly timeSec: number;
}

interface Moment {
  readonly at: number;
  readonly n: number;
  readonly own: 'plane' | 'world';
  live: boolean;
  readonly fn: () => void;
}

export interface Change {
  readonly at: number;
  readonly what: string;
}

/** What a test may set before or during a run. */
export interface Knobs {
  latency: number;
  /** How long the feed's provider takes; null: as long as the other. */
  tipLatency: number | null;
  /** The most entries of the marker's page, whatever the limit asked (each costs time to read). */
  pageMax: number;
  /** An answer in place of the world's own; undefined: the world's own. A throw is a transport that throws. */
  answer: (s: Sent) => Answer | undefined;
  /** The same for the feed's provider. */
  tipAnswer: (s: Sent) => Answer | undefined;
  /** currentSlot() answers null at these times; 'throw': it throws. */
  hide: (mono: number) => boolean | 'throw';
  /** The node takes no new connection. */
  refuseSockets: boolean;
  /** The node acks slotSubscribe but refuses blockSubscribe. */
  refuseLogs: boolean;
  /** No slotNotification while false. */
  slots: boolean;
  /** No slotNotification on the socket in that place. */
  silent: (feed: number) => boolean;
  /** What the feed tells on the socket in that place, and the newest confirmed slot of the two providers' HTTP: the chain's own, unless a test bends one. */
  streamSlot: (mono: number, feed: number) => bigint;
  httpSlot: (mono: number) => bigint;
  tipSlot: (mono: number) => bigint;
  /** The monotonic clock throws. */
  monoFails: boolean;
  /** `after` throws for these waits. */
  timerFails: (ms: number) => boolean;
  tunables: Tunables;
  openPositions: number | null;
}

/** A recorder in memory (step 3i-4): it stores everything it is given, says so, and has the hours a test put in `stored`. */
export interface MemoryRecords extends PlaneRecords {
  readonly verdicts: { readonly at: number; readonly v: VetVerdict }[];
  readonly samples: { readonly at: number; readonly coins: readonly FlowMinuteRecord[] }[];
  readonly given: { readonly at: number; readonly rs: readonly HourReading[] }[];
  /** When the stored hours were asked for. */
  readonly loads: number[];
  stored: readonly HourReading[];
}
export function memoryRecords(now: () => number = () => 0): MemoryRecords {
  const m: MemoryRecords = {
    verdicts: [],
    samples: [],
    given: [],
    loads: [],
    stored: [],
    verdict: (v) => m.verdicts.push({ at: now(), v }) > 0,
    sample: (coins) => void m.samples.push({ at: now(), coins }),
    hours: (rs) => void m.given.push({ at: now(), rs }),
    readHours: () => {
      m.loads.push(now());
      return m.stored;
    },
  };
  return m;
}

export interface PlaneWorld {
  /** What the plane was given to record with, unless `change` gave it another. */
  readonly records: MemoryRecords;
  readonly plane: DataPlane;
  readonly options: DataPlaneOptions;
  readonly knobs: Knobs;
  readonly clock: { mono: number; wallShift: number };
  /** What Solana's own node was asked, and what the feed's provider was. */
  readonly sent: Sent[];
  readonly tipSent: Sent[];
  readonly sockets: FakeSocket[];
  /** Every alert of the sink, with its time. */
  readonly alerts: (Alert & { readonly at: number })[];
  readonly changes: Change[];
  readonly latched: LatchReason[];
  /** Everything traded, oldest first. */
  readonly listed: Listed[];
  /** Accounts by address; any other key is a missing account. */
  readonly chain: Map<string, Account | null>;
  /** Everything of the world that may show up in no report, alert or change. */
  readonly secrets: Secret[];
  readonly tags: Set<string>;
  /** The UTF-8 bytes of every message the running sockets were handed. */
  streamBytes: () => number;
  /** The plane's timers that would still fire. */
  timers(): number;
  now(): number;
  /** Runs everything due in the next `ms`, then stands there. */
  advance(ms: number): Promise<void>;
  /** To `ms` after the start of the world (M0). */
  until(ms: number): Promise<void>;
  /** The clock jumps and nothing runs: a process that froze, or slept. */
  freeze(ms: number): void;
  /** `fn` at M0 + ms. */
  at(ms: number, fn: () => void): void;
  /** The hanging posts end so, in the order they came; a post after it hangs no more. */
  release(o?: HttpOutcome): void;
  hanging(): number;
  /** One trade on the chain now: carried by every running socket with its logs, unless it is `lost` or names its places. */
  trade(t?: TradeShape): Listed;
  /** The sockets the plane has not ended, oldest first. */
  running(): readonly FakeSocket[];
  /** Whether a trade of now would reach the plane: some running socket has its logs (one of the places it names, if it names any). */
  carries(t?: Pick<TradeShape, 'on' | 'lost'>): boolean;
  /** Every running socket goes away at once; the plane's own backoff brings the next ones. */
  drop(): void;
  /** The running socket in this place goes away, the others stay. */
  dropOne(feed: number): void;
  alertsOf(code: string): readonly (Alert & { readonly at: number })[];
  asked(method: string): readonly Sent[];
  report(): DataPlaneReport;
  /** The open breakers (`until` null), as `NAME` or `NAME:venue`. */
  open(): readonly string[];
}

export interface TradeShape {
  /** The coin's 32 bytes; by default notes-fixtures' coin 1. */
  readonly mint?: Uint8Array;
  readonly user?: Uint8Array;
  /** A PumpSwap trade in notes-fixtures' pool i, from 1: its coin is MINTS[i - 1], unknown until the pool is read. */
  readonly pool?: number;
  /** On the chain, never on the stream. */
  readonly lost?: boolean;
  /** Only the sockets in these places carry it; by default all. */
  readonly on?: readonly number[];
  /** The same transaction again. */
  readonly again?: Listed;
}

const NO_RATE = Object.freeze({ methodLimit: null, methodRemaining: null, retryAfterSec: null });
const ENCODER = new TextEncoder();
const response = (bodyText: string): HttpOutcome => ({ kind: 'response', status: 200, rate: NO_RATE, bodyText, bytes: ENCODER.encode(bodyText).byteLength });
export const result = (s: Sent, r: Json): HttpOutcome => response(`{"jsonrpc":"2.0","result":${stringifyLossless(r)},"id":${String(s.id)}}`);
export const nodeError = (s: Sent, code: number): HttpOutcome => response(`{"jsonrpc":"2.0","error":{"code":${String(code)},"message":"m"},"id":${String(s.id)}}`);
export const status = (n: number): HttpOutcome => ({ kind: 'response', status: n, rate: NO_RATE, bodyText: null, bytes: 31 });
export const TIMEOUT: HttpOutcome = Object.freeze({ kind: 'timeout', bytes: 0 });
export const TOO_LARGE: HttpOutcome = Object.freeze({ kind: 'too-large', bytes: 262_145 });

/** Synthetic page entries that no stream ever carried: `n` of them, one a second back from `at`. */
export function strangers(name: string, n: number, at: Slot, timeSec: number): readonly Listed[] {
  return Array.from({ length: n }, (_v, i) => ({ signature: base58Of(synthSig(name, i)), slot: slot(at - BigInt(i) * 2n), timeSec: timeSec - i }));
}
/** A page as the node writes it: newest first. */
export const pageOf = (list: readonly Listed[], limit: number): Json =>
  [...list]
    .reverse()
    .sort((a, b) => (a.slot < b.slot ? 1 : a.slot > b.slot ? -1 : 0))
    .slice(0, limit)
    .map((l) => ({ signature: l.signature, slot: l.slot, err: null, memo: null, blockTime: BigInt(l.timeSec), confirmationStatus: 'confirmed', transactionIndex: 7n }));

/** The limit and the address of a getSignaturesForAddress. */
export const pageAsked = (s: Sent): { readonly of: string; readonly limit: number } => {
  const [of, config] = s.params as readonly [string, { readonly limit: number | bigint }];
  return { of, limit: Number(config.limit) };
};
/** A getSlot of a poll ('confirmed') or, else, of a clock try ('finalized'). */
export const isPoll = (s: Sent): boolean => s.method === 'getSlot' && (s.params[0] as { readonly commitment: string }).commitment !== 'finalized';
export const isClock = (s: Sent): boolean => s.method === 'getSlot' && !isPoll(s);
export const isPage = (s: Sent, of: Address): boolean => s.method === 'getSignaturesForAddress' && pageAsked(s).of === of;
export const keysAsked = (s: Sent): readonly string[] => (s.method === 'getMultipleAccounts' ? (s.params[0] as readonly string[]) : []);

const MARKER = base58Exact(FOMO.marker, 32) ?? assert.fail('the marker is a key');
/** A FOMO trade's transaction with this signature: the marker among its keys, as on the chain. */
const txOf = (sig: Uint8Array): Uint8Array => {
  const tx = txV1({ sigs: [1], keys: [keyBytes(1), MARKER, keyBytes(2)] });
  tx.set(sig, tx.length - sig.length);
  return tx;
};
const linesOf = new Map<string, string>();
/** The JSON of a trade's log lines, one text per shape. */
function linesJson(t: TradeShape): string {
  const mint = t.mint ?? (MINTS[0] as Uint8Array);
  const user = t.user ?? (USERS[0] as Uint8Array);
  const id = `${base58Of(mint)}|${base58Of(user)}|${String(t.pool)}`;
  let text = linesOf.get(id);
  if (text === undefined) {
    const venue = t.pool === undefined ? curveTrade(curveBuy(1, { mint, user })) : poolTrade(poolBuy(t.pool, { user }));
    text = JSON.stringify(noteLines(topLevel(venue)));
    linesOf.set(id, text);
  }
  return text;
}

export type Maker = Pick<typeof planeFile, 'createDataPlane'>;

/** The world and its plane, not started. `change` may replace a part of the options before the plane gets them. */
export function planeWorld(make: Maker, over: Partial<Knobs> & { readonly wall?: number } = {}, change: (o: DataPlaneOptions) => DataPlaneOptions = (o) => o): PlaneWorld {
  const { wall = W0, ...knobsOver } = over;
  const clock = { mono: M0, wallShift: wall - M0 };
  const knobs: Knobs = {
    latency: 40,
    tipLatency: null,
    pageMax: 200,
    answer: () => undefined,
    tipAnswer: () => undefined,
    hide: () => false,
    refuseSockets: false,
    refuseLogs: false,
    slots: true,
    silent: () => false,
    streamSlot: slotAt,
    httpSlot: slotAt,
    tipSlot: slotAt,
    monoFails: false,
    timerFails: () => false,
    tunables: DEFAULT_TUNABLES,
    openPositions: 0,
    ...knobsOver,
  };
  const queue: Moment[] = [];
  let n = 0;
  const put = (own: Moment['own'], at: number, fn: () => void): Moment => {
    n += 1;
    const m: Moment = { at, n, own, live: true, fn };
    let i = queue.length;
    while (i > 0 && (queue[i - 1]?.at ?? 0) > at) {
      i -= 1;
    }
    queue.splice(i, 0, m);
    return m;
  };
  const flush = (): Promise<void> => new Promise((done) => void setImmediate(done));

  const sent: Sent[] = [];
  const tipSent: Sent[] = [];
  const sockets: FakeSocket[] = [];
  const alerts: (Alert & { readonly at: number })[] = [];
  const changes: Change[] = [];
  const latched: LatchReason[] = [];
  const listed: Listed[] = [];
  const chain = new Map<string, Account | null>();
  const secrets: Secret[] = [];
  const tags = new Set<string>();
  let held: { readonly good: () => HttpOutcome; readonly done: (o: HttpOutcome) => void }[] = [];
  let bytes = 0;
  let subs = 100;
  let trades = 0;
  const known = new Set<Uint8Array>();

  const wallNow = (): number => clock.mono + clock.wallShift;
  const secOf = (s: Slot): number => Math.floor((M0 + Number(s - BASE) * SLOT_MS + clock.wallShift) / 1_000);

  // ---------------------------------------------------------------- the node over HTTP

  const accountJson = (a: Account | null, slice: { readonly offset: number; readonly length: number } | null): Json => {
    if (a === null) {
      return null;
    }
    const data = slice === null ? a.data : a.data.slice(slice.offset, slice.offset + slice.length);
    return { data: [base64Of(data), 'base64'], executable: a.executable, lamports: a.lamports, owner: a.owner, rentEpoch: a.rentEpoch, space: BigInt(a.space) };
  };
  /** A good answer, from the chain as it is now. */
  const good = (s: Sent): HttpOutcome => {
    const top = slot(knobs.httpSlot(clock.mono));
    switch (s.method) {
      case 'getGenesisHash':
        return result(s, MAINNET_GENESIS_HASH);
      case 'getSlot':
        return result(s, isPoll(s) ? top : top - FINALIZED_BEHIND);
      case 'getBlockTime':
        return result(s, BigInt(secOf(slot(s.params[0] as bigint))));
      case 'getMinimumBalanceForRentExemption':
        return result(s, rentFormula(Number(s.params[0])));
      case 'getMultipleAccounts': {
        const [keys, config] = s.params as readonly [readonly string[], { readonly dataSlice?: { readonly offset: bigint; readonly length: bigint } }];
        const cut = config.dataSlice;
        const slice = cut === undefined ? null : { offset: Number(cut.offset), length: Number(cut.length) };
        return result(s, { context: { apiVersion: '4.4.2', slot: top }, value: keys.map((k) => accountJson(chain.get(k) ?? null, slice)) });
      }
      case 'getSignaturesForAddress': {
        const { of, limit } = pageAsked(s);
        const from = of === FOMO.marker ? listed.slice(-knobs.pageMax) : strangers(of === FOMO.signer ? 'plane-signer' : 'plane-fee', 10, top, secOf(top));
        return result(s, pageOf(from, limit));
      }
      default:
        return nodeError(s, -32_601);
    }
  };
  /** The feed's provider: another chain's hash would be another cluster, and it is asked for nothing but these two. */
  const tipGood = (s: Sent): HttpOutcome => (s.method === 'getGenesisHash' ? result(s, MAINNET_GENESIS_HASH) : s.method === 'getSlot' ? result(s, slot(knobs.tipSlot(clock.mono))) : nodeError(s, -32_601));
  const postTo =
    (list: Sent[], knob: 'answer' | 'tipAnswer', own: (s: Sent) => HttpOutcome) =>
    (r: HttpRequest): Promise<HttpOutcome> => {
      const body = parseLossless(r.bodyText) as { readonly id: bigint; readonly method: string; readonly params: readonly Json[] };
      const s: Sent = { at: clock.mono, id: body.id, method: body.method, params: body.params };
      list.push(s);
      const mine = knobs[knob](s); // may throw: a transport that throws
      return new Promise((done) => {
        if (mine === 'hang') {
          held.push({ good: () => own(s), done });
          return;
        }
        put('world', clock.mono + (knob === 'tipAnswer' ? (knobs.tipLatency ?? knobs.latency) : knobs.latency), () => {
          done(mine ?? own(s)); // the world's own is the chain at the end of the read
        });
      });
    };

  // ---------------------------------------------------------------- the node over the socket

  const running = (): readonly FakeSocket[] => sockets.filter((s) => s.terminatedAt === null);
  const tell = (s: FakeSocket, text: string): void => {
    if (s.terminatedAt === null) {
      bytes += ENCODER.encode(text).byteLength;
      s.h.message(text);
    }
  };
  const slots = (s: FakeSocket): void => {
    if (s.terminatedAt !== null) {
      return;
    }
    if (knobs.slots && !knobs.silent(s.feed)) {
      const top = knobs.streamSlot(clock.mono, s.feed);
      tell(s, `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${String(top - 1n)},"root":${String(top - FINALIZED_BEHIND)},"slot":${String(top)}},"subscription":${String(s.slotSub)}}}`);
    }
    put('world', clock.mono + 1_000, () => {
      slots(s);
    });
  };
  const socket = (url: string, h: SocketHandlers): { send(text: string): boolean; terminate(): void } => {
    const taken = new Set(running().map((x) => x.feed));
    let feed = 0;
    while (taken.has(feed)) {
      feed += 1;
    }
    const s: FakeSocket = { feed, url, h, sent: [], terminatedAt: null, slotSub: null, logSub: null };
    sockets.push(s);
    put('world', clock.mono + 20, () => {
      if (s.terminatedAt === null) {
        if (knobs.refuseSockets) {
          h.error();
          h.closed();
        } else {
          h.open();
        }
      }
    });
    return {
      send: (text) => {
        s.sent.push(text);
        const { id, method } = parseLossless(text) as { readonly id: bigint; readonly method: string };
        put('world', clock.mono + 5, () => {
          if (method === 'blockSubscribe' && knobs.refuseLogs) {
            tell(s, `{"jsonrpc":"2.0","error":{"code":-32602,"message":"m"},"id":${String(id)}}`);
            return;
          }
          subs += 1;
          const mine = subs;
          if (method === 'slotSubscribe') {
            s.slotSub = mine;
            put('world', clock.mono + 200, () => {
              slots(s);
            });
          } else if (method === 'blockSubscribe') {
            s.logSub = mine;
          }
          tell(s, `{"jsonrpc":"2.0","result":${String(mine)},"id":${String(id)}}`);
        });
        return true;
      },
      terminate: () => {
        s.terminatedAt ??= clock.mono;
      },
    };
  };

  const carriersOf = (t: Pick<TradeShape, 'on' | 'lost'>): readonly FakeSocket[] => (t.lost === true ? [] : running().filter((s) => s.logSub !== null && (t.on?.includes(s.feed) ?? true)));
  const trade = (t: TradeShape = {}): Listed => {
    let it = t.again;
    if (it === undefined) {
      trades += 1;
      const sig = synthSig('plane-trade', trades);
      const at = slotAt(clock.mono);
      it = { signature: base58Of(sig), slot: at, timeSec: secOf(at) };
      listed.push(it);
      secrets.push({ what: 'signature', bytes: sig });
      tags.add(TAGGER.tag('sig', sig));
    }
    const user = t.user ?? (USERS[0] as Uint8Array);
    if (!known.has(user)) {
      known.add(user);
      secrets.push({ what: 'user', bytes: user });
      tags.add(TAGGER.tag('user', user));
    }
    const mint = t.mint ?? (MINTS[(t.pool ?? 1) - 1] as Uint8Array);
    if (!known.has(mint)) {
      known.add(mint);
      secrets.push({ what: 'mint', bytes: mint }, ...(t.pool === undefined ? [] : [{ what: 'pool' as const, bytes: poolKey(t.pool) }]));
    }
    for (const s of carriersOf(t)) {
      tell(
        s,
        `{"jsonrpc":"2.0","method":"blockNotification","params":{"result":${blockText(it.slot, [itemText({ bytes: txOf(base58Exact(it.signature, 64) ?? assert.fail('a signature')), logs: linesJson(t) })])},"subscription":${String(s.logSub)}}}`,
      );
    }
    return it;
  };

  // ---------------------------------------------------------------- the parts

  const mono = {
    nowMs: (): number => {
      if (knobs.monoFails) {
        throw new Error('no monotonic clock');
      }
      return clock.mono;
    },
  };
  const rawWall = { now: wallNow };
  const time = createTimeGuard({ raw: rawWall, mono });
  const sink = {
    alert: (a: Alert): void => {
      alerts.push({ ...a, at: clock.mono - M0 });
    },
  };
  const feed = createSlotFeed({ ...SLOT_FEED_DEFAULTS, clock: time.clock, alerts: sink });
  const log: HealthLog = {
    change: (c) => {
      changes.push({ at: clock.mono - M0, what: `${c.breaker}${c.venue === null ? '' : `:${c.venue}`} ${c.to} ${c.why}` });
    },
  };
  const tagger: Tagger = TAGGER;
  const records = memoryRecords(() => clock.mono - M0);
  const options: DataPlaneOptions = change({
    endpoint: PUBLIC_MAINNET,
    transport: { post: postTo(sent, 'answer', good) },
    feed: { endpoint: PUBLICNODE, transport: { post: postTo(tipSent, 'tipAnswer', tipGood) }, socket, mode: 'block' },
    timers: {
      after: (ms, fn) => {
        if (!Number.isInteger(ms) || ms < 0) {
          throw new TypeError(`a timer of ${String(ms)} ms`);
        }
        if (knobs.timerFails(ms)) {
          throw new Error('no timer');
        }
        const m = put('plane', clock.mono + ms, fn);
        return () => {
          m.live = false;
        };
      },
      timeoutSignal: (ms) => {
        const c = new AbortController();
        put('world', clock.mono + ms, () => {
          c.abort();
        });
        return c.signal;
      },
    },
    mono,
    rawWall,
    clock: time.clock,
    time: { guard: time.guard, note: time.note },
    slotFeed: {
      report: feed.report,
      unknownSinceMs: feed.unknownSinceMs,
      currentSlot: () => {
        const h = knobs.hide(clock.mono);
        if (h === 'throw') {
          throw new Error('the slot feed broke');
        }
        return h ? null : feed.currentSlot();
      },
    },
    latch: {
      set: (r: LatchReason) => {
        latched.push(r);
      },
      blocked: () => Object.freeze([...latched]),
      markKill: () => undefined,
      killSeen: () => false,
    },
    alerts: sink,
    log,
    tagger,
    random: { unitInterval: () => 0 },
    records,
    tunables: () => knobs.tunables,
    openPositions: () => knobs.openPositions,
  });
  const plane = make.createDataPlane(options);

  const advance = async (ms: number): Promise<void> => {
    const end = clock.mono + ms;
    for (let m = queue[0]; m !== undefined && m.at <= end; m = queue[0]) {
      queue.shift();
      if (m.live) {
        m.live = false;
        clock.mono = Math.max(clock.mono, m.at); // late after a freeze
        m.fn();
        await flush();
      }
    }
    clock.mono = end;
    await flush();
  };
  return {
    plane,
    records,
    options,
    knobs,
    clock,
    sent,
    tipSent,
    sockets,
    alerts,
    changes,
    latched,
    listed,
    chain,
    secrets,
    tags,
    streamBytes: () => bytes,
    timers: () => queue.filter((m) => m.live && m.own === 'plane').length,
    now: () => clock.mono - M0,
    advance,
    until: (ms) => {
      assert.ok(M0 + ms >= clock.mono, 'the clock only goes on');
      return advance(M0 + ms - clock.mono);
    },
    freeze: (ms) => {
      clock.mono += ms;
    },
    at: (ms, fn) => void put('world', M0 + ms, fn),
    release: (o) => {
      const now = held;
      held = [];
      for (const { good: own, done } of now) {
        done(o ?? own());
      }
    },
    hanging: () => held.length,
    trade,
    running,
    carries: (t = {}) => carriersOf(t).length > 0,
    drop: () => {
      const all = running();
      assert.ok(all.length > 0, 'a socket that runs');
      for (const s of all) {
        s.h.closed();
      }
    },
    dropOne: (feed) => {
      const s = running().find((x) => x.feed === feed) ?? assert.fail(`no socket runs in place ${String(feed)}`);
      s.h.closed();
    },
    alertsOf: (code) => alerts.filter((a) => a.code === code),
    asked: (method) => sent.filter((s) => s.method === method),
    report: () => plane.report(),
    open: () => plane.breakers.breakers().flatMap((b) => (b.until === null ? [b.scope.kind === 'venue' ? `${b.name}:${b.scope.venue}` : b.name] : [])),
  };
}

/** One trade every `everyMs` from `fromMs` to `toMs` after M0, coin after coin, user after user. */
export function traffic(w: PlaneWorld, o: { readonly fromMs: number; readonly toMs: number; readonly everyMs: number; readonly coins?: number; readonly users?: number }): void {
  const { fromMs, toMs, everyMs, coins = 3, users = USERS.length } = o;
  const step = (i: number): void => {
    w.trade({ mint: MINTS[i % coins] as Uint8Array, user: USERS[i % users] as Uint8Array });
    if (fromMs + (i + 1) * everyMs <= toMs) {
      w.at(fromMs + (i + 1) * everyMs, () => {
        step(i + 1);
      });
    }
  };
  w.at(fromMs, () => {
    step(0);
  });
}
/** Coins and users made once: the same bytes each time, so a world knows them again. */
export const MINTS: readonly Uint8Array[] = Array.from({ length: 40 }, (_v, i) => mintKey(i + 1));
export const USERS: readonly Uint8Array[] = Array.from({ length: 24 }, (_v, i) => userKey(i + 1));

// ---------------------------------------------------------------- a copy of data-plane.ts that tells what it makes

export interface Made {
  readonly maker: string;
  readonly args: readonly unknown[];
  readonly out: unknown;
}
/** `real` and its arguments; answers what the plane gets in its place. */
export type Spy = (maker: string, real: (...args: unknown[]) => unknown, args: unknown[]) => unknown;
const spies = new Map<string, Spy>();
/** Called by the copy's stand-in modules only. */
export function spied(id: string, maker: string, real: (...args: unknown[]) => unknown, args: unknown[]): unknown {
  const spy = spies.get(id);
  assert.ok(spy !== undefined, 'a copy that was loaded here');
  return spy(maker, real, args);
}

const SRC = new URL('../../../src/', import.meta.url).href;
const COPIES = new URL('./plane-copies-not-on-disk/', import.meta.url).href;
/** The parts one plane has one of, by file (s.21.2's construction order), and the audit's function. */
const MAKERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'chain/budget.ts': ['createBudgetGovernor'],
  'app/health-alerts.ts': ['createAlertLimiter'],
  'app/health.ts': ['createHealth'],
  'chain/ws-group.ts': ['createStreamGroup'],
  'chain/client.ts': ['createReadClient'],
  'fomo/flow.ts': ['createFlowBook'],
  'ingest/notes.ts': ['createIngest'],
  'fomo/anchors.ts': ['createBaselines', 'createFomoSignal'],
  'fomo/audit.ts': ['auditOf'],
  'app/data-jobs.ts': ['createP0Plan', 'createP3Plan', 'createRentBook', 'createTipPlan'],
  'safety/cache.ts': ['createSafetyService'],
  'safety/deploy.ts': ['createDeployWatch'],
  'safety/probe.ts': ['createProbe'],
  'app/vet-tally.ts': ['createVetTally'],
  'app/pool-reader.ts': ['createPoolReader'],
  'app/loops.ts': ['createLoop'],
});
let copies = 0;

/** A copy of app/data-plane.ts whose makers go through `spy`; every other import is the real module. */
export async function spiedPlane(spy: Spy): Promise<Maker> {
  copies += 1;
  const id = `copy-${String(copies)}`;
  spies.set(id, spy);
  const root = `${COPIES}${id}/`;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(root)) {
        return { url: specifier, shortCircuit: true };
      }
      if (context.parentURL !== `${root}app/data-plane.ts`) {
        return nextResolve(specifier, context);
      }
      const real = nextResolve(specifier, { ...context, parentURL: `${SRC}app/data-plane.ts` });
      const rel = real.url.startsWith(SRC) ? real.url.slice(SRC.length) : '';
      return Object.hasOwn(MAKERS, rel) ? { url: `${root}${rel}`, shortCircuit: true } : real;
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(root)) {
        return nextLoad(url, context);
      }
      const rel = url.slice(root.length);
      if (rel === 'app/data-plane.ts') {
        return { ...nextLoad(`${SRC}${rel}`, context), shortCircuit: true };
      }
      const at = JSON.stringify(`${SRC}${rel}`);
      const lines = [`export * from ${at};`, `import * as real from ${at};`, `import { spied } from ${JSON.stringify(import.meta.url)};`];
      for (const maker of MAKERS[rel] ?? []) {
        lines.push(`export const ${maker} = (...args) => spied('${id}', '${maker}', real.${maker}, args);`);
      }
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  try {
    return (await import(`${root}app/data-plane.ts`)) as Maker;
  } finally {
    hook.deregister();
  }
}

/** `o` with some methods of its own replaced by ones that see the call first and go on to the real one. */
export function heard<T extends object>(o: T, on: { readonly [K in keyof T]?: (...args: unknown[]) => void }): T {
  const out = { ...o } as Record<string, unknown>;
  for (const [name, see] of Object.entries(on) as [string, (...args: unknown[]) => void][]) {
    const real = out[name] as (...args: unknown[]) => unknown;
    out[name] = (...args: unknown[]): unknown => {
      see(...args);
      return real(...args);
    };
  }
  return Object.freeze(out) as T;
}

/** The tagger's key material and the world's tags cannot be in a report either: any 22-character run is looked at. */
export const tagLike = (text: string): readonly string[] => (text.match(/[A-Za-z0-9_-]{22,}/g) ?? []).filter((r) => /[A-Z]/.test(r) && /[0-9a-z]/.test(r));

/** A second tagger, for a boot after the first (its tags differ). */
export const otherTagger = (): Tagger => createTagger(synth('plane-tag-key', 2));
