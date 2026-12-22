// Fixtures of step 3g-7 (PHASE3_DESIGN s.2.3 item 3, s.20.12, s.20.15's replay sets, s.20.19): the whole reader as 3h will
// wire it, and synthetic recordings of FOMO's stream to drive through it.
// - Reader: the real createIngest, createFlowBook and FirstSeenBook on one hand clock (the book's own clock is the
//   drain's time), a sink that also keeps every gap handed out, 3h's five-second pool read and its two-minute audit.
// - record(seed, ...): a recording: notes in the order they arrive, each with its arrival time, the legs it should give
//   (worked out from what was put into its events, not by the code) and the pools' accounts. Live-like shapes: DFlow curve
//   trades, Jupiter pool trades, OKX trades, two-leg notes, multi-hop routes, failed notes, zero-fee and completing buys,
//   non-SOL quotes, bursts of buys in one slot, notes with no venue.
// - doubled, shuffled, onDrainsOf, lossy: the same recording changed as s.2.3 item 3 and the tests ask.
// - model(...): the legs, first looks and tips the design gives for a recording at a cadence, for the slow reference of
//   tests/unit/fomo/flow-window-fixtures.ts.
// Changed for review R4 part 1 (s.21.20), before its code: a leg says why it is left out (P149) and the model lists those;
// the pools are their coins' canonical ones, and one pool trade in ten goes through another pool of the same coin, which
// must leave no trace (P148).
// Written before the code (D14). Every mint, pool, user, signature and "other" program is synthetic (D13).
import assert from 'node:assert/strict';
import { createTagger } from '../../../src/app/tags.ts';
import type { SigEntry } from '../../../src/chain/decode.ts';
import type { LogsNote, StreamStats } from '../../../src/chain/ws.ts';
import { base58Exact } from '../../../src/core/encode.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Tag, Tagger } from '../../../src/core/tags.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import { auditOf, type AuditSegment, type StreamAudit } from '../../../src/fomo/audit.ts';
import { FirstSeenBook } from '../../../src/fomo/first-seen.ts';
import { createFlowBook, type CrowdFlowSnapshot, type FlowBook, type FlowLeg, type LeftOut } from '../../../src/fomo/flow.ts';
import type { GapEvent, SlotRing } from '../../../src/ingest/gaps.ts';
import { createIngest, type Ingest, type IngestCounts } from '../../../src/ingest/notes.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import {
  ERR_6001,
  MULTI_HOP,
  accClose,
  accInit,
  addr,
  buyEvent,
  curveTrade,
  frame,
  knownEvent,
  note,
  otherProgram,
  poolTrade,
  sellEvent,
  synth,
  synthOffCurve,
  synthOnCurve,
  synthSig,
  topLevel,
  tradeEvent,
  type NoteItem,
} from '../fomo/flow-fixtures.ts';
import { buildSwapPool } from '../venues/layouts.ts';
import { canonicalCreator } from './notes-fixtures.ts';
import { LIVE_STATS, stats } from './stream-fixtures.ts';

// ---------------------------------------------------------------- time

/** Every recording's first drain: a multiple of each beat below. */
export const T0 = 1_200_000;
/** 3h's drain cadence (s.20.1), and the same loop when the recording is played ten times as fast. */
export const TICK = 250;
export const TICK_10X = 2_500;
/** 3h's pool read, and the span the recordings are laid out in (12.5 slots). */
export const SPAN = 5_000;
export const AUDIT_EVERY = 120_000;
const BASE = 386_000_000n;
/** The feed: one slot every 400 ms. */
export const slotAt = (m: number): Slot => slot(BASE + BigInt(Math.floor((m - T0) / 400)));
/** The drain that takes what arrives at `at`: the first tick at or after it. */
export const drainOf = (at: number, tick: number): number => Math.ceil(at / tick) * tick;

/** A small seeded generator (mulberry32): the same recording for the same seed on every machine. */
export function randomOf(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ---------------------------------------------------------------- synthetic names

export const TAGGER: Tagger = createTagger(synth('replay-tag-key', 1));
const memo = <T>(make: (i: number) => T): ((i: number) => T) => {
  const held = new Map<number, T>();
  return (i: number): T => {
    let v = held.get(i);
    if (v === undefined) {
      v = make(i);
      held.set(i, v);
    }
    return v;
  };
};
export const mintKey = memo((i: number): Uint8Array => synth('replay-mint', i));
export const poolKey = memo((i: number): Uint8Array => synth('replay-pool', i));
export const userKey = memo((i: number): Uint8Array => synthOnCurve('replay-user', i));
/** A program-owned account that trades (s.20.5 L5). */
export const PDA_USER: Uint8Array = synthOffCurve('replay-pda', 1);
const QUOTE_MINT: Uint8Array = synth('replay-quote', 1);
const WSOL_KEY = base58Exact(WSOL, 32) as Uint8Array;

export interface PoolAnswer {
  readonly pool: Address;
  readonly owner: Address | null;
  readonly data: Uint8Array | null;
}
/** Coin i trades in a pool when i is a multiple of 3 and on its curve otherwise; about 2 in 5 curve coins are not quoted in SOL. */
const inPool = (i: number): boolean => i % 3 === 0;
const otherQuote = (i: number): boolean => (inPool(i) ? i % 9 === 0 : i % 5 < 2);

// ---------------------------------------------------------------- recordings

/** The number of coin i's other pool, which anyone could have opened (P148). */
const FOREIGN = 100_000;
/** One leg as its event says it: what a window should get, or why it is left out (`out`), or a foreign pool's: nothing at all. */
export interface ModelLeg {
  readonly mint: Address;
  readonly pool: Address | null;
  readonly side: 'buy' | 'sell';
  readonly userTag: Tag | null;
  readonly tokens: TokenUnits;
  readonly lamports: Lamports | null;
  readonly quote: 'sol' | 'other';
  readonly out: LeftOut['why'] | null;
  readonly foreign: boolean;
}
export interface Received {
  /** When it arrives; the tick that drains it gives it its receive time (LogsNote carries none). */
  readonly at: number;
  readonly note: LogsNote;
  readonly legs: readonly ModelLeg[];
  /** In the chain's list, never drained: 'queue': numbered by ws.ts and then lost; 'wire': never sent to us, no number. */
  readonly lost?: 'queue' | 'wire' | null;
}
const isLost = (r: Received): boolean => r.lost !== undefined && r.lost !== null;
export interface Recording {
  readonly from: number;
  readonly to: number;
  /** In the order of arrival. */
  readonly received: readonly Received[];
  readonly pools: ReadonlyMap<Address, PoolAnswer>;
  readonly statsAt: (m: number) => StreamStats;
}
export interface RecordSpec {
  readonly minutes?: number;
  readonly perSecond?: number;
  readonly coins?: number;
  readonly users?: number;
  /** 'any': anywhere in each 5 s span; 'first-half': in its first 2,500 ms, so both cadences drain it inside its span. */
  readonly arrivals?: 'any' | 'first-half';
  /** The share of notes that come 11 to 60 slots behind the others. */
  readonly late?: number;
}

/** One note's top-level frames and the legs they should give. */
interface Made {
  readonly frames: readonly NoteItem[];
  readonly legs: readonly ModelLeg[];
  readonly failed?: boolean;
}

/** The events and legs of single trades, by the design's rules (s.20.5), for a seeded recording. */
function maker(rnd: () => number, coins: number, users: number) {
  const below = (n: number): number => Math.floor(rnd() * n);
  /** A few coins get most of the trades. */
  const coin = (): number => Math.min(coins - 1, Math.floor(coins * rnd() ** 2));
  const curveCoin = (): number => {
    const i = coin();
    return inPool(i) ? i + 1 : i;
  };
  const poolCoin = (): number => Math.floor(coin() / 3) * 3;
  /** Half the sizes are one of five round ones (identical sizes), the rest anything up to 3 SOL. */
  const size = (): bigint => (rnd() < 0.5 ? BigInt(1 + below(5)) * 50_000_000n : 1n + BigInt(below(3_000_000_000)));
  const tokens = (): bigint => 1n + BigInt(below(2_000_000_000)) * 1_000n;
  const user = (): Uint8Array => userKey(Math.floor(users * rnd() ** 1.5));

  interface One {
    readonly event: Uint8Array;
    readonly leg: ModelLeg;
  }
  const curve = (i: number, o: { readonly u?: Uint8Array; readonly buy?: boolean; readonly multi?: boolean; readonly free?: boolean; readonly amount?: bigint } = {}): One => {
    const u = o.u ?? user();
    const buy = o.buy ?? rnd() < 0.65;
    const amount = o.amount ?? size();
    const got = tokens();
    const other = otherQuote(i);
    const event = tradeEvent({
      mint: mintKey(i),
      user: u,
      isBuy: buy ? 1 : 0,
      tokenAmount: got,
      solAmount: other ? 0n : amount,
      ixName: o.multi === true ? MULTI_HOP : buy ? 'buy' : 'sell',
      ...(other ? { quoteMint: QUOTE_MINT, quoteAmount: amount } : {}),
      ...(o.free === true ? { fee: 0n, creatorFee: 0n } : {}),
    });
    const leg: ModelLeg = {
      mint: addr(mintKey(i)),
      pool: null,
      side: buy ? 'buy' : 'sell',
      userTag: u === PDA_USER ? null : TAGGER.tag('user', u),
      tokens: got as TokenUnits,
      lamports: other ? null : (amount as Lamports),
      quote: other ? 'other' : 'sol',
      out: o.multi === true || o.free === true ? 'other' : null,
      foreign: false,
    };
    return { event, leg };
  };
  const pool = (i: number, o: { readonly u?: Uint8Array; readonly buy?: boolean; readonly multi?: boolean } = {}): One => {
    const u = o.u ?? user();
    const buy = o.buy ?? rnd() < 0.55;
    const amount = size();
    const got = tokens();
    const foreign = rnd() < 0.1;
    const key = poolKey(foreign ? FOREIGN + i : i);
    const event = buy
      ? buyEvent({ pool: key, user: u, baseAmountOut: got, quoteAmountIn: amount, ixName: o.multi === true ? MULTI_HOP : 'buy_v2' })
      : sellEvent({ pool: key, user: u, baseAmountIn: got, userQuoteAmountOut: amount });
    const other = otherQuote(i);
    const leg: ModelLeg = {
      mint: addr(mintKey(i)),
      pool: addr(key),
      side: buy ? 'buy' : 'sell',
      userTag: TAGGER.tag('user', u),
      tokens: got as TokenUnits,
      lamports: other ? null : (amount as Lamports),
      quote: other ? 'other' : 'sol',
      out: o.multi === true ? 'other' : null,
      foreign,
    };
    return { event, leg };
  };
  const any = (): { readonly one: One; readonly frame: NoteItem } => {
    const isPool = rnd() < 0.4;
    const one = isPool ? pool(poolCoin()) : curve(curveCoin());
    return { one, frame: isPool ? poolTrade(one.event) : curveTrade(one.event) };
  };

  /** One arrival: a note, or a burst of notes that share a slot. */
  return (): readonly Made[] => {
    const r = rnd();
    if (r < 0.36) {
      return [{ frames: topLevel(frame('jupiter-v6', [frame(otherProgram(below(20)))])), legs: [] }];
    }
    if (r < 0.6) {
      const one = curve(curveCoin());
      return [{ frames: topLevel(frame('dflow', [accInit('pump'), curveTrade(one.event), accClose('pump')])), legs: [one.leg] }];
    }
    if (r < 0.74) {
      const one = pool(poolCoin());
      return [{ frames: topLevel(frame('jupiter-v6', [poolTrade(one.event)])), legs: [one.leg] }];
    }
    if (r < 0.83) {
      const { one, frame: f } = any(); // one shared account trades for everyone: no user (L4)
      return [{ frames: topLevel(frame('okx-router', [f])), legs: [{ ...one.leg, userTag: null }] }];
    }
    if (r < 0.87) {
      const a = any();
      const b = any();
      return [{ frames: topLevel(a.frame, b.frame), legs: [a.one.leg, b.one.leg] }];
    }
    if (r < 0.9) {
      const a = pool(poolCoin(), { buy: true, multi: true });
      const b = curve(curveCoin(), { buy: true, multi: true });
      return [{ frames: topLevel(frame('dflow', [poolTrade(a.event, curveTrade(b.event))])), legs: [a.leg, b.leg] }];
    }
    if (r < 0.94) {
      const { frame: f } = any(); // rolled back: no leg, no first look (L3)
      return [{ frames: topLevel(frame('dflow', [f], { failed: 'custom program error: 0x1771' })), legs: [], failed: true }];
    }
    if (r < 0.95) {
      const one = curve(curveCoin(), { u: PDA_USER });
      return [{ frames: topLevel(curveTrade(one.event)), legs: [one.leg] }];
    }
    if (r < 0.96) {
      const one = curve(curveCoin(), { free: true });
      return [{ frames: topLevel(curveTrade(one.event)), legs: [one.leg] }];
    }
    if (r < 0.97) {
      const one = curve(curveCoin(), { buy: true });
      return [{ frames: topLevel(curveTrade(one.event, knownEvent('pump', 'CompleteEvent'))), legs: [{ ...one.leg, out: 'unsized' }] }];
    }
    const i = curveCoin();
    const amount = size();
    return [amount, amount, size()].map((a: bigint): Made => {
      const one = curve(i, { buy: true, amount: a });
      return { frames: topLevel(frame('dflow', [curveTrade(one.event)])), legs: [one.leg] };
    });
  };
}

/** `seq` from 1 in the order of arrival; what the queue lost took its number, what never came did not. */
function numbered(received: readonly Received[]): readonly Received[] {
  let seq = 0;
  return Object.freeze(
    received.map((r: Received): Received => {
      seq += r.lost === 'wire' ? 0 : 1;
      return Object.freeze({ ...r, note: r.note.seq === seq ? r.note : Object.freeze({ ...r.note, seq }) });
    }),
  );
}

/** A recording from `T0`, the stream live and nothing lost. */
export function record(seed: number, s: RecordSpec = {}): Recording {
  const { minutes = 7, perSecond = 1.5, coins = 40, users = 30, arrivals = 'any', late = 0 } = s;
  const rnd = randomOf(seed);
  const make = maker(rnd, coins, users);
  const to = T0 + minutes * 60_000;
  const received: Received[] = [];
  let n = 0;
  for (let start = T0; start < to; start += SPAN) {
    // the span's notes: each with a slot of the 20 from 7 below the feed at its start, the lowest first
    const made: { readonly slot: bigint; readonly m: Made }[] = [];
    const count = Math.floor((perSecond * SPAN) / 1_000 + rnd());
    while (made.length < count) {
      const at = slotAt(start) - 7n + BigInt(Math.floor(rnd() * 20));
      for (const m of make()) {
        made.push({ slot: at, m });
      }
    }
    made.sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
    const width = arrivals === 'any' ? SPAN : SPAN / 2;
    const times = made.map(() => start + 1 + Math.floor(rnd() * width)).sort((a: number, b: number) => a - b);
    made.forEach(({ slot: own, m }, k: number) => {
      const behind = rnd() < late ? BigInt(11 + Math.floor(rnd() * 50)) : 0n;
      n += 1;
      const built = note({ slot: own - behind, seq: n, signature: synthSig(`replay-sig-${String(seed)}`, n), frames: m.frames, err: m.failed === true ? ERR_6001 : null });
      received.push({ at: times[k] as number, note: built, legs: m.legs });
    });
  }
  const pools = new Map<Address, PoolAnswer>();
  for (let i = 0; i <= coins; i += 3) {
    // coin i's canonical pool, and another of the same coin: its creator is anyone, or its index is not 0
    for (const [key, foreign] of [[poolKey(i), false], [poolKey(FOREIGN + i), true]] as const) {
      const at = addr(key);
      const odd = i % 2 === 1;
      const own = { index: foreign && odd ? 1 : 0, creator: foreign && !odd ? userKey(i) : canonicalCreator(mintKey(i)) };
      pools.set(at, { pool: at, owner: PROGRAMS.pumpswap, data: buildSwapPool(301, { baseMint: mintKey(i), quoteMint: otherQuote(i) ? QUOTE_MINT : WSOL_KEY, ...own }) });
    }
  }
  return Object.freeze({ from: T0, to, received: numbered(received), pools, statsAt: (): StreamStats => LIVE_STATS });
}

/** The same notes, each arriving exactly when a loop of this cadence drains it. */
export function onDrainsOf(rec: Recording, tick: number): Recording {
  return { ...rec, received: rec.received.map((r: Received): Received => ({ ...r, at: drainOf(r.at, tick) })) };
}

/** Every note twice: a copy (its own seq, the same signature, slot and lines) up to `delayMs` after the first, never first. */
export function doubled(rec: Recording, delayMs: number, seed: number): Recording {
  const rnd = randomOf(seed);
  const copies = rec.received.map((r: Received): Received => ({ ...r, at: Math.min(rec.to, r.at + Math.floor(rnd() * (delayMs + 1))) }));
  const all = [...rec.received, ...copies].sort((a: Received, b: Received) => a.at - b.at); // stable: the first stays first
  return { ...rec, received: numbered(all) };
}

/**
 * The notes of each 5 s span in another order: one note comes before another of a lower slot only when their slots are
 * less than `slots` apart. The span's arrival times stay; the notes change places among them.
 */
export function shuffled(rec: Recording, slots: number, seed: number): Recording {
  const rnd = randomOf(seed);
  const spans = new Map<number, Received[]>();
  for (const r of rec.received) {
    const k = Math.ceil(r.at / SPAN);
    spans.set(k, [...(spans.get(k) ?? []), r]);
  }
  const out = [...spans.values()].flatMap((list: Received[]) => {
    const order = list.map((r: Received) => ({ r, key: Number(r.note.slot - BASE) + rnd() * slots })).sort((a, b) => a.key - b.key);
    return order.map(({ r }, i: number): Received => ({ ...r, at: (list[i] as Received).at }));
  });
  return { ...rec, received: numbered(out) };
}

/** How many notes come after one whose slot is more than `slots` above theirs. */
export function behindBy(rec: Recording, slots: number): number {
  let top = 0n;
  let n = 0;
  for (const { note: x } of rec.received) {
    n += x.slot < top - BigInt(slots) ? 1 : 0;
    top = x.slot > top ? x.slot : top;
  }
  return n;
}

/**
 * What was lost: a share of the notes that arrive before `until` and the first after `sureAt` (their numbers jump), and one
 * drop of the connection with every note of 10 s.
 */
export function lossy(rec: Recording, o: { readonly share: number; readonly until: number; readonly sureAt: number; readonly dropAt: number; readonly seed: number }): Recording {
  const rnd = randomOf(o.seed);
  const back = o.dropAt + 5_000;
  const sure = rec.received.findIndex((r: Received) => r.at > o.sureAt);
  const received = rec.received.map((r: Received, i: number): Received => {
    const after = r.at > back;
    const lost = r.at > o.dropAt - 5_000 && !after ? 'wire' : i === sure || (r.at < o.until && rnd() < o.share) ? 'queue' : null;
    return { ...r, lost, note: after ? Object.freeze({ ...r.note, generation: 3, round: 2 }) : r.note };
  });
  const down = stats({ state: 'backoff', generation: 2, reconnects: 1, logs: { live: 0 } });
  const again = stats({ state: 'live', generation: 3, reconnects: 1, logs: { live: 1, rounds: 2 } });
  return { ...rec, received: numbered(received), statsAt: (m: number): StreamStats => (m < o.dropAt ? LIVE_STATS : m < back ? down : again) };
}

// ---------------------------------------------------------------- the reader

/** createIngest, createFlowBook and FirstSeenBook as 3h wires them (C111), on one hand clock. */
export class Reader {
  /** The hand clock: moved by each call to that call's time. */
  now = T0;
  readonly firstSeen = new FirstSeenBook({ nowMs: (): number => this.now });
  readonly flow: FlowBook = createFlowBook();
  /** Every gap handed to the flow book, in order. */
  readonly gaps: GapEvent[] = [];
  readonly counts: IngestCounts[] = [];
  readonly ingest: Ingest;
  segments: readonly AuditSegment[] = [];
  readonly audits: StreamAudit[] = [];
  #upper: Slot | null = null;

  constructor(tagger: Tagger = TAGGER) {
    this.ingest = createIngest({
      tagger,
      firstSeen: this.firstSeen,
      flow: {
        add: (l: FlowLeg): void => this.flow.add(l),
        gap: (g: GapEvent): void => {
          this.gaps.push(g);
          this.flow.gap(g);
        },
        leftOut: (l: LeftOut): void => this.flow.leftOut(l),
        expire: (m: number): void => this.flow.expire(m),
      },
    });
  }

  tick(m: number, notes: readonly LogsNote[] = [], s: StreamStats = LIVE_STATS, feedSlot: Slot | null = slotAt(m)): IngestCounts {
    this.now = m;
    const c = this.ingest.tick({ notes, stats: s, asked: 1, feedSlot, monoMs: m });
    this.counts.push(c);
    return c;
  }

  /** The pool read: every pool asked for, answered from `pools` (null for one it does not hold), or a failed read. */
  learn(m: number, pools: ReadonlyMap<Address, PoolAnswer> | 'failed'): void {
    this.now = m;
    const asked = this.ingest.pendingPools();
    if (asked.length > 0) {
      const answer = pools === 'failed' ? 'failed' : asked.map((p: Address): PoolAnswer => pools.get(p) ?? { pool: p, owner: null, data: null });
      this.counts.push(this.ingest.learnPools(answer, m));
    }
  }

  /** The stream audit of the chain's own list (newest first), its segment kept 20 minutes. */
  audit(m: number, page: readonly SigEntry[], tagger: Tagger = TAGGER): void {
    this.now = m;
    const { audit, segment } = auditOf({ page, feedSlot: slotAt(m), streamLive: true, previousUpper: this.#upper, monoMs: m }, { tagger, delivered: (t: Tag) => this.ingest.delivered(t) });
    this.audits.push(audit);
    this.segments = [...this.segments, ...(segment === null ? [] : [segment])].filter((s: AuditSegment) => m - s.monoMs <= 1_200_000);
    this.#upper = segment?.upperSlot ?? this.#upper;
  }

  snapshot(mint: Address, m: number): CrowdFlowSnapshot | null {
    return this.flow.snapshot(mint, m, {
      ring: this.ingest.ledger().ring(),
      segments: this.segments,
      pendingSince: this.ingest.oldestPendingMono(),
      firstSeenMono: this.firstSeen.firstSeenMono(mint),
      evidence: { fomoSignalOpen: true, baselineReady: false, auditAgeMs: null, auditCoverageBps: null },
    });
  }
}

/** The marker's page at `m`: the newest 1,000 transactions of the recording the chain holds by then, lost ones too. */
export function pageAt(rec: Recording, m: number): readonly SigEntry[] {
  const tip = slotAt(m);
  return rec.received
    .filter((r: Received) => r.note.slot <= tip && r.at <= m + SPAN)
    .sort((a: Received, b: Received) => (a.note.slot > b.note.slot ? -1 : a.note.slot < b.note.slot ? 1 : 0))
    .slice(0, 1_000)
    .map((r: Received): SigEntry => Object.freeze({ signature: r.note.signature, slot: r.note.slot, err: r.note.err, hasMemo: false, blockTimeSec: 1_790_000_000, status: 'confirmed' as const, txIndex: 0 }));
}

export interface Replay {
  readonly reader: Reader;
  /** `<moment> <mint>`: the snapshot, at each moment asked for, of every mint the book held then. */
  readonly snaps: ReadonlyMap<string, CrowdFlowSnapshot>;
}
export interface ReplayOptions {
  readonly tick: number;
  /** Multiples of both cadences. */
  readonly moments: readonly number[];
  /** Whether the pool read at this moment fails. */
  readonly poolsFail?: (m: number) => boolean;
  /** The two-minute audit of the marker's page. */
  readonly audits?: boolean;
}
/** The recording through the reader: at each tick what arrived since the last one, then 3h's pool read, audit and snapshots. */
export function replay(rec: Recording, o: ReplayOptions): Replay {
  const reader = new Reader();
  const snaps = new Map<string, CrowdFlowSnapshot>();
  const moments = new Set(o.moments);
  assert.ok(o.moments.every((m: number) => m % TICK_10X === 0 && m >= rec.from && m <= rec.to), 'each moment is a drain at both cadences');
  let next = 0;
  for (let m = rec.from; m <= rec.to; m += o.tick) {
    const notes: LogsNote[] = [];
    while (next < rec.received.length && (rec.received[next] as Received).at <= m) {
      const r = rec.received[next] as Received;
      if (!isLost(r)) {
        notes.push(r.note);
      }
      next += 1;
    }
    reader.tick(m, notes, rec.statsAt(m));
    if (m % SPAN === 0) {
      reader.learn(m, o.poolsFail?.(m) === true ? 'failed' : rec.pools);
    }
    if (o.audits === true && m > rec.from && m % AUDIT_EVERY === 0) {
      reader.audit(m, pageAt(rec, m));
    }
    if (moments.has(m)) {
      for (const mint of reader.flow.mints()) {
        const s = reader.snapshot(mint, m);
        assert.ok(s !== null, 'a mint the book lists has a snapshot');
        snaps.set(`${String(m)} ${mint}`, s);
      }
    }
  }
  return { reader, snaps };
}

/** The sum of one number over every count the reader gave. */
export const totalOf = (r: Replay, of: (c: IngestCounts) => number): number => r.reader.counts.reduce((n: number, c: IngestCounts) => n + of(c), 0);

// ---------------------------------------------------------------- what the design gives for a recording

export interface Model {
  /** Every leg a window should get, in the order the notes came (copies and lost notes left out). */
  readonly legs: readonly FlowLeg[];
  /** Every leg the windows leave out (P149). */
  readonly outs: readonly LeftOut[];
  readonly firstSeen: ReadonlyMap<Address, number>;
  readonly ring: SlotRing;
}
/**
 * From the recording's own parts, never through the code: a leg's time is its note's drain; late is more than 10 slots
 * under the highest slot that came before (s.20.2 step 5); a coin is first seen at its first good leg's drain, or when
 * its pool's read answers (s.20.7); a drain's tip is the higher of the feed and the highest slot so far (s.20.3).
 */
export function model(rec: Recording, tick: number): Model {
  const legs: FlowLeg[] = [];
  const outs: LeftOut[] = [];
  const firstSeen = new Map<Address, number>();
  const learnt = new Map<Address, number>();
  const tips = new Map<number, Slot>();
  const known = new Set<string>();
  let top = 0n;
  let next = 0;
  const look = (mint: Address, m: number): void => {
    firstSeen.set(mint, Math.min(firstSeen.get(mint) ?? m, m));
  };
  for (let m = rec.from; m <= rec.to; m += tick) {
    for (; next < rec.received.length && (rec.received[next] as Received).at <= m; next += 1) {
      const r = rec.received[next] as Received;
      if (isLost(r) || known.has(r.note.signature)) {
        continue;
      }
      known.add(r.note.signature);
      const late = r.note.slot < top - 10n;
      top = r.note.slot > top ? r.note.slot : top;
      for (const l of r.legs) {
        if (l.foreign) {
          continue; // no window, no first look, nothing left out (P148)
        }
        const read = l.pool === null ? m : (learnt.get(l.pool) ?? drainOf(m, SPAN));
        if (l.pool !== null) {
          learnt.set(l.pool, Math.min(learnt.get(l.pool) ?? read, read));
        }
        look(l.mint, Math.max(m, read));
        if (l.out !== null) {
          outs.push({ mint: l.mint, monoMs: m, why: l.out });
        } else {
          legs.push({ mint: l.mint, monoMs: m, slot: r.note.slot, late, venue: l.pool === null ? 'pump-curve' : 'pumpswap', side: l.side, userTag: l.userTag, tokens: l.tokens, lamports: l.lamports, quote: l.quote });
        }
      }
    }
    const feed = slotAt(m);
    tips.set(m, top > feed ? (top as Slot) : feed);
  }
  return { legs, outs, firstSeen, ring: { watermarkAt: (m: number): Slot | null => tips.get(Math.floor(m / tick) * tick) ?? null } };
}
