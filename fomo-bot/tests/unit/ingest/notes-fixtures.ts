// Fixtures of step 3g-4, second half (ingest/notes.ts; PHASE3_DESIGN s.20.2, s.20.7, s.20.11, s.20.12), for
// notes.test.ts and its property twin: a rig that drives the real createIngest (real ledger, parser, trade builder and
// tagger) with a flow sink and a first-seen `see` that record every call, and checks on every call what always holds:
// the counts are frozen, exactly s.20.1's fields and whole numbers only (so no address, signature, tag or bytes, D13);
// every gap and leg handed out is frozen and exactly its fields; `expire` is the last call of each tick, once, with the
// tick's time (P110). Written from the design before any code (D14).
//
// Changed for review R4 part 1 (s.21.20): the counts have `overLimit` (P147) and `legs.foreign` (P148), the rig records
// `leftOut` (P149) and checks each entry's fields, and `poolAnswer` gives a coin's canonical pool (index 0, its creator the
// pump program's pool-authority of the base mint) unless a test says otherwise, as only such a pool counts now (P148).
//
// Notes come from flow-fixtures.ts (real LogsNotes), stats from stream-fixtures.ts, pool accounts from layouts.ts. Every
// mint, user, pool, signature and "other" program is synthetic (D13); programs come from venues/programs.ts.
import assert from 'node:assert/strict';
import { createTagger } from '../../../src/app/tags.ts';
import type { LogsNote, StreamStats } from '../../../src/chain/ws.ts';
import { base58Exact } from '../../../src/core/encode.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Tag, Tagger } from '../../../src/core/tags.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import type { FlowLeg, LeftOut } from '../../../src/fomo/flow.ts';
import type { GapCode, GapEvent } from '../../../src/ingest/gaps.ts';
import { createIngest, type Ingest, type IngestCounts } from '../../../src/ingest/notes.ts';
import { poolAuthorityPda } from '../../../src/venues/pda.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import { addr, buyEvent, curveTrade, frame, note, sellEvent, synth, synthOnCurve, tradeEvent, type BuySpec, type NoteSpec, type SellSpec, type TradeSpec } from '../fomo/flow-fixtures.ts';
import { buildSwapPool, isDeepFrozen } from '../venues/layouts.ts';
import { LIVE_STATS, stats, type StatsOver } from './stream-fixtures.ts';

// ---------------------------------------------------------------- time and slots

/** The first drain of every rig, and the feed's slot then: one slot more every 400 ms unless a test says otherwise. */
export const T0 = 1_000_000;
export const BASE = 385_000_000n;
export const feedAt = (m: number): Slot => slot(BASE + BigInt(Math.floor((m - T0) / 400)));

// ---------------------------------------------------------------- synthetic names and events

export const TAGGER: Tagger = createTagger(synth('notes-tag-key', 1));
export const userTag = (user: Uint8Array): Tag => TAGGER.tag('user', user);
/** The tag the reader knows this note by. */
export function tagOf(n: LogsNote): Tag {
  const b = base58Exact(n.signature, 64);
  assert.ok(b !== null, 'a 64-byte signature');
  return TAGGER.tag('sig', b);
}

export const mintKey = (i: number): Uint8Array => synth('notes-mint', i);
export const poolKey = (i: number): Uint8Array => synth('notes-pool', i);
export const userKey = (i: number): Uint8Array => synthOnCurve('notes-user', i);
export const mintOf = (i: number): Address => addr(mintKey(i));
export const poolOf = (i: number): Address => addr(poolKey(i));
export const USER: Uint8Array = userKey(1);
const WSOL_KEY = base58Exact(WSOL, 32) as Uint8Array;
export { WSOL_KEY };

export const TOK = (n: bigint): TokenUnits => n as TokenUnits;
export const LAM = (n: bigint): Lamports => n as Lamports;

/** A SOL curve buy of coin i: 1,000 + i tokens for 2,000 + i lamports. */
export const curveBuy = (i: number, o: TradeSpec = {}): Uint8Array => tradeEvent({ mint: mintKey(i), user: USER, isBuy: 1, tokenAmount: 1_000n + BigInt(i), solAmount: 2_000n + BigInt(i), ixName: 'buy', ...o });
/** A buy and a sell in pool i: 3,000 + i and 5,000 + i tokens for 4,000 + i and 6,000 + i of its quote token. */
export const poolBuy = (i: number, o: BuySpec = {}): Uint8Array => buyEvent({ pool: poolKey(i), user: USER, baseAmountOut: 3_000n + BigInt(i), quoteAmountIn: 4_000n + BigInt(i), ...o });
export const poolSell = (i: number, o: SellSpec = {}): Uint8Array => sellEvent({ pool: poolKey(i), user: USER, baseAmountIn: 5_000n + BigInt(i), userQuoteAmountOut: 6_000n + BigInt(i), ...o });

/** The FlowLeg of curveBuy(i) received at `m`. */
export const curveLeg = (i: number, m: number, o: Partial<FlowLeg> = {}): FlowLeg => ({
  mint: mintOf(i),
  monoMs: m,
  slot: feedAt(m),
  late: false,
  venue: 'pump-curve',
  side: 'buy',
  userTag: userTag(USER),
  tokens: TOK(1_000n + BigInt(i)),
  lamports: LAM(2_000n + BigInt(i)),
  quote: 'sol',
  ...o,
});
/** The FlowLegs of poolBuy(i) and poolSell(i) received at `m`, once pool i is known to trade coin i for SOL. */
export const poolBuyLeg = (i: number, m: number, o: Partial<FlowLeg> = {}): FlowLeg => curveLeg(i, m, { venue: 'pumpswap', tokens: TOK(3_000n + BigInt(i)), lamports: LAM(4_000n + BigInt(i)), ...o });
export const poolSellLeg = (i: number, m: number, o: Partial<FlowLeg> = {}): FlowLeg => curveLeg(i, m, { venue: 'pumpswap', side: 'sell', tokens: TOK(5_000n + BigInt(i)), lamports: LAM(6_000n + BigInt(i)), ...o });

// ---------------------------------------------------------------- pool answers

export interface PoolAnswer {
  readonly pool: Address;
  readonly owner: Address | null;
  readonly data: Uint8Array | null;
}
const creators = new Map<Address, Uint8Array>();
/** The `creator` of a coin's canonical pool: the pump program's pool-authority PDA of the coin (P148). */
export function canonicalCreator(base: Uint8Array): Uint8Array {
  const mint = addr(base);
  const known = creators.get(mint) ?? (base58Exact(poolAuthorityPda(mint), 32) as Uint8Array);
  creators.set(mint, known);
  return known;
}
/** What 3h's read gives for pool i: coin i's canonical pool against WSOL (301 B, as live) unless changed. */
export const poolAnswer = (
  i: number,
  o: { readonly base?: Uint8Array; readonly quote?: Uint8Array; readonly owner?: Address | null; readonly data?: Uint8Array | null; readonly index?: number; readonly creator?: Uint8Array } = {},
): PoolAnswer => {
  const baseMint = o.base ?? mintKey(i);
  return {
    pool: poolOf(i),
    owner: o.owner === undefined ? PROGRAMS.pumpswap : o.owner,
    data: o.data === undefined ? buildSwapPool(301, { baseMint, quoteMint: o.quote ?? WSOL_KEY, index: o.index ?? 0, creator: o.creator ?? canonicalCreator(baseMint) }) : o.data,
  };
};

// ---------------------------------------------------------------- the counts

type Deep<T> = { readonly [K in keyof T]?: T[K] extends number ? number : Deep<T[K]> };

export const NO_COUNTS: IngestCounts = Object.freeze({
  notes: 0,
  accepted: 0,
  duplicates: 0,
  ahead: 0,
  stale: 0,
  late: 0,
  unreadable: 0,
  broken: 0,
  truncated: 0,
  failed: 0,
  failedWithEvents: 0,
  markerNotes: 0,
  overLimit: 0,
  family: { pump: 0, other: 0, unknown: 0 },
  router: { dflow: 0, 'okx-router': 0, 'jupiter-v6': 0, direct: 0, other: 0 },
  legs: { total: 0, multi: 0, zeroFee: 0, noUserRouter: 0, noUserPda: 0, nonSol: 0, pending: 0, resolved: 0, unresolved: 0, sizeIncomplete: 0, foreign: 0 },
  decode: { legs: 0, decoded: 0 },
  venue: { unknown: { pump: 0, pumpswap: 0 }, newer: { pump: 0, pumpswap: 0 }, known: 0 },
  oddData: 0,
}) as IngestCounts;

type Fields = Record<string, unknown>;
function over(base: Fields, change: Fields): Fields {
  const out: Fields = { ...base };
  for (const [k, v] of Object.entries(change)) {
    assert.ok(Object.hasOwn(base, k), `${k} is no field of IngestCounts`);
    out[k] = typeof v === 'object' && v !== null ? over(base[k] as Fields, v as Fields) : v;
  }
  return out;
}
/** A whole IngestCounts: these numbers, every other one 0. */
export const counts = (change: Deep<IngestCounts> = {}): IngestCounts => over(NO_COUNTS as unknown as Fields, change as unknown as Fields) as unknown as IngestCounts;

/** `base` with these numbers changed. */
export const countsOver = (base: IngestCounts, change: Deep<IngestCounts>): IngestCounts => over(base as unknown as Fields, change as unknown as Fields) as unknown as IngestCounts;

/** The names of all fields at every depth, and that each leaf is a whole number from 0. */
function shapeOf(v: unknown, at = ''): string[] {
  if (typeof v === 'number') {
    assert.ok(Number.isSafeInteger(v) && v >= 0, `${at} is a whole number from 0, got ${String(v)}`);
    return [at];
  }
  assert.ok(typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype, `${at} is a plain object of numbers, got ${typeof v}`);
  assert.equal(Object.getOwnPropertySymbols(v).length, 0);
  return Object.getOwnPropertyNames(v).flatMap((k) => shapeOf((v as Fields)[k], `${at}.${k}`));
}
const SHAPE = shapeOf(NO_COUNTS).sort();
export function checkCounts(c: IngestCounts): IngestCounts {
  assert.ok(isDeepFrozen(c), 'the counts are frozen through');
  assert.deepEqual(shapeOf(c).sort(), SHAPE, "exactly s.20.1's fields, numbers only");
  return c;
}

// ---------------------------------------------------------------- gaps

const GAP_FIELDS = ['code', 'count', 'fromMono', 'fromSlot', 'mint', 'toMono', 'toSlot'];
const LEG_FIELDS = ['lamports', 'late', 'mint', 'monoMs', 'quote', 'side', 'slot', 'tokens', 'userTag', 'venue'];

export interface Slots {
  readonly from?: bigint | null;
  readonly to?: bigint | null;
}
/** The event wanted: 150 slots below the feed at `from`, 150 above the feed at `to` (an open gap: null), unless given. */
export function gap(code: GapCode, from: number, to: number | null, count = 1, s: Slots = {}): GapEvent {
  const fromSlot = s.from === undefined ? feedAt(from) - 150n : s.from;
  const toSlot = s.to === undefined ? (to === null ? null : feedAt(to) + 150n) : s.to;
  return { code, fromMono: from, toMono: to, count, fromSlot: fromSlot as Slot | null, toSlot: toSlot as Slot | null, mint: null };
}
const orderOf = (e: GapEvent): string => `${e.code}|${String(e.fromMono).padStart(16, '0')}|${e.toMono === null ? '0' : '1'}|${String(e.toMono)}`;
const byKey = (a: GapEvent, b: GapEvent): number => (orderOf(a) < orderOf(b) ? -1 : 1);
/** The same events, whatever the order of different codes (the design fixes only an open gap before its close). */
export function sameGaps(got: readonly GapEvent[], want: readonly GapEvent[], label?: string): void {
  const [a, b] = [[...got].sort(byKey), [...want].sort(byKey)];
  if (label === undefined) {
    assert.deepEqual(a, b); // node refuses an undefined message, and then hides the difference
  } else {
    assert.deepEqual(a, b, label);
  }
}
export const ofCode = (list: readonly GapEvent[], code: GapCode): readonly GapEvent[] => list.filter((e) => e.code === code);

// ---------------------------------------------------------------- the rig

/** A note the node or ws.ts would not hand over: `make` gets the real note (its seq and slot taken) and gives anything. */
export interface Foreign {
  readonly spec: NoteSpec;
  readonly make: (real: LogsNote) => unknown;
}
export const foreign = (make: (real: LogsNote) => unknown, spec: NoteSpec = {}): Foreign => ({ spec, make });

/** What a drain is made of: a note to build, one built before (used as it is), or one that is changed. */
export type Item = NoteSpec | LogsNote | Foreign;

const manyLines = new Map<number, LogsNote['logs']>();
/**
 * A note of `n` alike trades of coin n under the OKX-labelled router (no user, so no curve check, L4). P147 asked for notes
 * of 33 trades and more: their lines are written once, which is most of such a note's time.
 */
export function manyTrades(n: number, own: NoteSpec = {}): Foreign {
  const logs = manyLines.get(n) ?? note({ frames: [frame('okx-router', Array.from({ length: n }, () => curveTrade(curveBuy(n))))] }).logs;
  manyLines.set(n, logs);
  return foreign((x) => ({ ...x, logs }), own);
}

export type SinkCall = { readonly add: FlowLeg } | { readonly gap: GapEvent } | { readonly leftOut: LeftOut } | { readonly expire: number };

export interface Given {
  /** The feed's slot: feedAt(m) unless given; null: unknown. */
  readonly feed?: bigint | null;
  /** Changed fields of the stats, kept for the next ticks. */
  readonly stats?: StatsOver;
  readonly asked?: number;
}
export interface Did {
  readonly counts: IngestCounts;
  /** Each real note, before `make`. */
  readonly notes: readonly LogsNote[];
  readonly adds: readonly FlowLeg[];
  readonly gaps: readonly GapEvent[];
  /** The legs kept out of the windows, in order (P149). */
  readonly outs: readonly LeftOut[];
  /** The mints given to `see`, in order. */
  readonly seen: readonly Address[];
}

export class Rig {
  readonly ingest: Ingest;
  stats: StreamStats = LIVE_STATS;
  /** The last number given to a note. */
  seq = 0;
  /** Every call since the last tick or learn began. */
  calls: SinkCall[] = [];
  seen: Address[] = [];
  /** Called before each call is recorded: a test's own throw. */
  before: (what: 'add' | 'gap' | 'leftOut' | 'expire' | 'see', value: unknown) => void = () => undefined;

  constructor(tagger: Tagger = TAGGER) {
    this.ingest = createIngest({
      tagger,
      firstSeen: {
        see: (mint: Address): void => {
          this.before('see', mint);
          this.seen.push(mint);
        },
      },
      flow: {
        add: (l: FlowLeg): void => {
          this.before('add', l);
          assert.ok(Object.isFrozen(l), 'a leg handed out is frozen');
          assert.deepEqual(Object.keys(l).sort(), LEG_FIELDS, 'exactly the ten fields of a FlowLeg');
          this.calls.push({ add: l });
        },
        gap: (g: GapEvent): void => {
          this.before('gap', g);
          assert.ok(Object.isFrozen(g), 'a gap handed out is frozen');
          assert.deepEqual(Object.keys(g).sort(), GAP_FIELDS, 'exactly the seven fields of a GapEvent');
          assert.equal(g.mint, null, "the reader's gaps name no mint");
          assert.ok(Number.isSafeInteger(g.count) && g.count >= 1 && (g.toMono === null || g.toMono >= g.fromMono));
          assert.ok(g.fromSlot === null || (g.fromSlot >= 0n && (g.toSlot === null || g.fromSlot <= g.toSlot)), 'its slots never run backwards (P121)');
          this.calls.push({ gap: g });
        },
        leftOut: (l: LeftOut): void => {
          this.before('leftOut', l);
          assert.ok(Object.isFrozen(l), 'a left-out leg handed out is frozen');
          assert.deepEqual(Object.keys(l).sort(), ['mint', 'monoMs', 'why'], 'exactly the three fields of a LeftOut (P149)');
          this.calls.push({ leftOut: l });
        },
        expire: (m: number): void => {
          this.before('expire', m);
          this.calls.push({ expire: m });
        },
      },
    });
  }

  /** The notes for a drain at `m`: the next seq, the stats' generation, round 1 and the feed's slot unless given. */
  build(m: number, items: readonly Item[]): { readonly real: readonly LogsNote[]; readonly given: readonly LogsNote[] } {
    const real: LogsNote[] = [];
    const given: LogsNote[] = [];
    for (const item of items) {
      if ('logs' in item) {
        this.seq = Math.max(this.seq, item.seq);
        real.push(item);
        given.push(item);
        continue;
      }
      const spec = 'make' in item ? item.spec : item;
      const n = note({ slot: feedAt(m), generation: this.stats.generation, seq: this.seq + 1, ...spec });
      this.seq = Math.max(this.seq, n.seq);
      real.push(n);
      given.push('make' in item ? (item.make(n) as LogsNote) : n);
    }
    return { real, given };
  }

  /** One drain at `m`. */
  tick(m: number, items: readonly Item[] = [], o: Given = {}): Did {
    this.stats = stats(o.stats, this.stats);
    const { real, given } = this.build(m, items);
    this.calls = [];
    this.seen = [];
    const c = checkCounts(this.ingest.tick({ notes: given, stats: this.stats, asked: o.asked ?? 1, feedSlot: (o.feed === undefined ? feedAt(m) : o.feed) as Slot | null, monoMs: m }));
    assert.deepEqual(this.calls.at(-1), { expire: m }, "expire(now) is the tick's last call, notes or none (P110)");
    const did = this.did(c, real);
    assert.equal(this.calls.length, did.adds.length + did.gaps.length + did.outs.length + 1, 'expire once');
    assert.equal(c.notes, given.length, 'every note of the drain is in `notes`');
    return did;
  }

  /** A drain that must throw: `change` replaces parts of the tick's input. Nothing reaches the book or the sink. */
  bad(m: number, items: readonly Item[], change: Readonly<Record<string, unknown>>, label = 'a drain that is no drain'): readonly LogsNote[] {
    const { real, given } = this.build(m, items);
    this.calls = [];
    this.seen = [];
    const input = { notes: given, stats: this.stats, asked: 1, feedSlot: feedAt(m), monoMs: m, ...change };
    assert.throws(() => this.ingest.tick(input as unknown as Parameters<Ingest['tick']>[0]), TypeError, label);
    assert.deepEqual([this.calls, this.seen], [[], []], 'a tick that threw at its input handed nothing out: its notes are dropped');
    return real;
  }

  /** Quiet drains from `from` to `to` every `step` ms: nothing is handed out and nothing counted. */
  quiet(from: number, to: number, step = 1_000): this {
    for (let m = from; m <= to; m += step) {
      const d = this.tick(m);
      assert.deepEqual([d.counts, d.gaps, d.adds, d.outs, d.seen], [NO_COUNTS, [], [], [], []], `a quiet drain at ${String(m)}`);
    }
    return this;
  }

  /** 3h's answer for the pools it was asked for. */
  learn(answer: readonly PoolAnswer[] | 'failed', m: number): Did {
    this.calls = [];
    this.seen = [];
    return this.did(checkCounts(this.ingest.learnPools(answer, m)), []);
  }

  private did(c: IngestCounts, notes: readonly LogsNote[]): Did {
    return {
      counts: c,
      notes,
      adds: this.calls.flatMap((x) => ('add' in x ? [x.add] : [])),
      gaps: this.calls.flatMap((x) => ('gap' in x ? [x.gap] : [])),
      outs: this.calls.flatMap((x) => ('leftOut' in x ? [x.leftOut] : [])),
      seen: this.seen,
    };
  }

  pools(): readonly Address[] {
    const list = this.ingest.pendingPools();
    assert.ok(Object.isFrozen(list), 'pendingPools is frozen');
    return list;
  }

  /** The tip the ledger's ring knows at `m`. */
  tipAt(m: number): Slot | null {
    return this.ingest.ledger().ring().watermarkAt(m);
  }
}

/** Live and quiet from T0, a drain every second up to `last`. */
export const liveRig = (last = T0 + 1_000): Rig => new Rig().quiet(T0, last);
