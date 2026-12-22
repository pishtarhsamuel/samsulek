// Property tests of ingest/notes.ts (step 3g-4, second half; PHASE3_DESIGN s.20.2, s.20.3 with P103, P104, P106 and P107,
// s.20.7). Written from the design before any code (D14); the readings R120 to R134 are in tests/unit/ingest/
// notes.test.ts's header. Real ledger, parser, trade builder and tagger; synthetic keys only (D13). A failure prints the
// seed and the shrunk case.
// (1) Random streams, each note up to 20 slots out of order, sent up to three times, some copies lost on the way, against
//     a small model of the slot judgement, the dedupe and the tip (P120, P121): the counts whole, every leg handed out at
//     most once, every note that was lost, dropped or not counted inside a gap over its drain, that gap's slots, no other gap.
// (2) The same stream with every note sent again: the same legs, the same mints seen, the same gaps.
// (3) One drain in another order: the same legs but for `late`.
// (4) Hostile notes (any value, any field replaced, throwing proxies, random event bytes, slots up to 2^63 - 1): the tick
//     never throws, every note is in one count, every unread one in a gap, and a good note after them is still read.
// (5) Drains whose stats, notes list, clock, feed slot or `asked` are any other value: a TypeError each time with nothing
//     handed out; their notes come back as unreadable with the next good drain, none forgotten.
// (6) Pool legs with random answers: each goes out once at its own receive time, or still waits, or lies in a gap.
// Changed for review R4 part 1 (s.21.20), before its code: the streams hold notes of 33 trades (P147), unknown events beside
// decoded trades (P146) and legs without fees; every leg left out is told once (P149); in (6) each pool is its coin's
// canonical one or not, for good (P148). Drains past the limits of a tick (P147) are in notes-limits.property.test.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Address, Signature, Slot } from '../../../src/core/solana.ts';
import type { FlowLeg, LeftOut } from '../../../src/fomo/flow.ts';
import type { GapCode, GapEvent } from '../../../src/ingest/gaps.ts';
import type { IngestCounts } from '../../../src/ingest/notes.ts';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { ERR_6001, curveTrade, dataLine, foreignEvent, frame, knownEvent, poolTrade, synthSig, venueFrame, type NoteItem, type NoteSpec } from '../../unit/fomo/flow-fixtures.ts';
import { buildSwapPool } from '../../unit/venues/layouts.ts';
import {
  BASE,
  LAM,
  NO_COUNTS,
  Rig,
  T0,
  TAGGER,
  TOK,
  counts,
  curveBuy,
  curveLeg,
  feedAt,
  foreign,
  gap,
  liveRig,
  manyTrades,
  mintKey,
  mintOf,
  poolAnswer,
  poolBuy,
  poolBuyLeg,
  poolOf,
  poolSell,
  poolSellLeg,
  sameGaps,
  tagOf,
  type Did,
  type Item,
  type PoolAnswer,
} from '../../unit/ingest/notes-fixtures.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md: 1,000 cases per property (this file's process only)

const max = (a: bigint, b: bigint | null): bigint => (b === null || a > b ? a : b);
const often = <T>(likely: T, weight: number, rare: fc.Arbitrary<T>): fc.Arbitrary<T> => fc.oneof({ weight, arbitrary: fc.constant(likely) }, { weight: 1, arbitrary: rare });

// ---------------------------------------------------------------- streams

/**
 * Step 3h-1 (s.21.8 (ii)) added four: 'undecoded' (good legs and one trade event cut short) and 'unknown' (an event outside
 * the lists and no trade) are uncounted with a note-undecoded gap; 'completing' (its legs have no size, L6) and
 * 'failed-undecoded' are counted, with none. s.21.20 added three: 'beside' (good legs and an unknown event, P146) and 'over'
 * (33 trades, P147) are uncounted with a gap of their own code; 'free' (legs without fees) is counted, its legs left out.
 */
type Kind = 'curve' | 'failed' | 'broken' | 'other' | 'unreadable' | 'undecoded' | 'unknown' | 'completing' | 'failed-undecoded' | 'beside' | 'over' | 'free';
interface Send {
  readonly jitter: number;
  readonly lost: boolean;
}
interface Tx {
  readonly kind: Kind;
  readonly legs: number;
  /** Slots after the transaction before it. */
  readonly step: number;
  readonly sends: readonly Send[];
}
interface Drain {
  readonly size: number;
  readonly dt: number;
  /** The feed's slot against the newest slot sent so far; null: unknown. */
  readonly feed: number | null;
}
/** One arrival, or one that never came. */
interface Arrival {
  readonly tx: number;
  readonly slot: bigint;
  readonly lost: boolean;
}

const sendArb = (lost: boolean): fc.Arbitrary<Send> => fc.record({ jitter: fc.integer({ min: 0, max: 20 }), lost: lost ? often(false, 5, fc.constant(true)) : fc.constant(false) });
const txArb = (o: { readonly kinds: readonly Kind[]; readonly lost: boolean; readonly copies: number }): fc.Arbitrary<Tx> =>
  fc.record({
    kind: often<Kind>('curve', 2, fc.constantFrom(...o.kinds)),
    legs: often(1, 2, fc.integer({ min: 2, max: 3 })),
    step: fc.integer({ min: 0, max: 4 }),
    sends: fc.array(sendArb(o.lost), { minLength: 1, maxLength: o.copies }),
  });
const dtArb = fc.oneof(fc.constantFrom(250, 250.25, 1_000), fc.integer({ min: 1, max: 20_000 }));
const NEAR = often<number | null>(0, 2, fc.oneof(fc.integer({ min: -20, max: 20 }), fc.constant(null)));
const WILD = fc.oneof(NEAR, fc.constantFrom(-151, -150, -149, 149, 150, 151), fc.integer({ min: -400, max: 400 }));
const drainArb = (feed: fc.Arbitrary<number | null>): fc.Arbitrary<Drain> => fc.record({ size: fc.integer({ min: 0, max: 8 }), dt: dtArb, feed });

/** The transactions' arrivals in the order they come: by slot, each up to 20 slots late. */
function arrivals(txs: readonly Tx[]): readonly Arrival[] {
  let at = 2;
  const all = txs.flatMap((t, tx) => {
    at += t.step;
    return t.sends.map((s) => ({ tx, slot: BASE + BigInt(at), lost: s.lost, order: at + s.jitter }));
  });
  return all.sort((a, b) => a.order - b.order);
}
/** The arrivals cut into drains of the given sizes; the rest comes in one more. */
function cut(list: readonly Arrival[], drains: readonly Drain[]): readonly (Drain & { readonly part: readonly Arrival[]; readonly m: number })[] {
  let [from, m] = [0, T0];
  return [...drains, { size: list.length, dt: 1_000, feed: 0 }].map((d) => {
    const part = list.slice(from, from + d.size);
    from += part.length;
    m += d.dt;
    return { ...d, part, m };
  });
}

/**
 * Trades routed through the OKX-labelled router: such legs carry no user (L4), which spares each one the curve check of
 * its trader, most of a case's time. The users' tags are notes.test.ts's.
 */
const routed = (...inside: readonly NoteItem[]): readonly NoteItem[] => [frame('okx-router', inside)];

/** The number of leg `k` of transaction `tx`: its coin, and token and lamport amounts no other leg has. */
const legNo = (tx: number, k: number): number => 4 * tx + k;
const sigOf = (tx: number): Uint8Array => synthSig('notes-prop', tx);
const UNKNOWN = foreignEvent('0102030405060708', 40);
function specOf(txs: readonly Tx[], a: Arrival, seq: number): Item {
  const t = txs[a.tx] as Tx;
  const own = { slot: a.slot, signature: sigOf(a.tx), seq };
  if (t.kind === 'over') {
    return manyTrades(33, own); // one trade more than a note may have
  }
  const trades = Array.from({ length: t.legs }, (_v, k) => curveTrade(curveBuy(legNo(a.tx, k), t.kind === 'free' ? { fee: 0n, creatorFee: 0n } : {}), ...(t.kind === 'completing' ? [knownEvent('pump', 'CompleteEvent')] : [])));
  const cutShort = t.kind === 'undecoded' || t.kind === 'failed-undecoded' ? [curveTrade(curveBuy(legNo(a.tx, 3)).slice(0, 100))] : [];
  const legs = t.kind === 'unknown' ? routed(venueFrame('pump', [UNKNOWN])) : routed(...trades, ...cutShort, ...(t.kind === 'beside' ? [venueFrame('pump', [UNKNOWN])] : []));
  const failed = t.kind === 'failed' || t.kind === 'failed-undecoded';
  const spec: NoteSpec = t.kind === 'other' ? { ...own, frames: [frame('spl-token')] } : { ...own, frames: legs, err: failed ? ERR_6001 : null, broken: t.kind === 'broken' };
  return t.kind === 'unreadable' ? foreign((n) => ({ ...n, signature: 'x' as Signature }), spec) : spec;
}

/** The gap of an accepted note that is not counted, by its kind: one a note, count 1, holding its slot. */
const LOST_IN: Partial<Record<Kind, GapCode>> = { broken: 'note-broken', undecoded: 'note-undecoded', unknown: 'note-undecoded', beside: 'note-undecoded', over: 'over-limit' };

type Fate = 'accepted' | 'duplicates' | 'ahead' | 'stale' | 'unreadable';
/** The slot judgement and the dedupe in one line each (s.20.2 steps 5 and 6), for one generation and less than 15 minutes. */
class Model {
  /** The highest slot accepted: H and W are one here. */
  top: bigint | null = null;
  readonly known = new Map<number, 'counted' | 'uncounted'>();

  judge(kind: Kind, a: Arrival, F: bigint | null): { readonly fate: Fate; readonly late: boolean } {
    const no = (fate: Fate): { readonly fate: Fate; readonly late: boolean } => ({ fate, late: false });
    if (kind === 'unreadable') {
      return no('unreadable');
    }
    const bound = F ?? this.top;
    if (bound !== null && a.slot > bound + 150n) {
      return no('ahead');
    }
    if (bound !== null && a.slot < max(bound, this.top) - 150n) {
      return no('stale');
    }
    if (this.known.has(a.tx)) {
      return no('duplicates');
    }
    const late = this.top !== null && a.slot < this.top - 10n;
    this.known.set(a.tx, LOST_IN[kind] === undefined ? 'counted' : 'uncounted');
    this.top = max(a.slot, this.top);
    return { fate: 'accepted', late };
  }
}

const sum = (all: readonly IngestCounts[]): IngestCounts => {
  const add = (a: object, b: object): object => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v === 'object' ? add(v as object, (b as Record<string, object>)[k] as object) : (v as number) + ((b as Record<string, number>)[k] as number)]));
  return all.reduce((a, b) => add(a, b) as IngestCounts, NO_COUNTS);
};
/** What one accepted note of each kind counts. */
function countsOf(t: Tx, late: boolean): IngestCounts {
  const one = { accepted: 1, markerNotes: 1, late: late ? 1 : 0 };
  switch (t.kind) {
    case 'curve':
      return counts({ ...one, family: { pump: 1 }, router: { 'okx-router': 1 }, legs: { total: t.legs, noUserRouter: t.legs }, decode: { legs: t.legs, decoded: t.legs } });
    case 'undecoded':
      return counts({ ...one, family: { pump: 1 }, router: { 'okx-router': 1 }, legs: { total: t.legs, noUserRouter: t.legs }, decode: { legs: t.legs + 1, decoded: t.legs } });
    case 'beside':
      return counts({ ...one, family: { pump: 1 }, router: { 'okx-router': 1 }, legs: { total: t.legs, noUserRouter: t.legs }, decode: { legs: t.legs, decoded: t.legs }, venue: { unknown: { pump: 1 } } });
    case 'free':
      return counts({ ...one, family: { pump: 1 }, router: { 'okx-router': 1 }, legs: { total: t.legs, noUserRouter: t.legs, zeroFee: t.legs }, decode: { legs: t.legs, decoded: t.legs } });
    case 'over':
      return counts({ ...one, overLimit: 1, family: { pump: 1 }, router: { 'okx-router': 1 }, decode: { legs: 1 } });
    case 'unknown':
      return counts({ ...one, family: { unknown: 1 }, router: { 'okx-router': 1 }, decode: { legs: 1 }, venue: { unknown: { pump: 1 } } });
    case 'completing':
      return counts({ ...one, family: { pump: 1 }, router: { 'okx-router': 1 }, legs: { total: t.legs, noUserRouter: t.legs, sizeIncomplete: t.legs }, decode: { legs: t.legs }, venue: { known: t.legs } });
    case 'failed-undecoded':
    case 'failed':
      return counts({ ...one, failed: 1, failedWithEvents: 1, family: { pump: 1 }, router: { 'okx-router': 1 } });
    case 'broken':
      return counts({ ...one, broken: 1, family: { unknown: 1 }, router: { other: 1 }, decode: { legs: 1 } });
    default:
      return counts({ ...one, family: { other: 1 }, router: { other: 1 } });
  }
}

const times = (g: readonly GapEvent[]): unknown => [...g].map((e) => [e.code, e.count, e.fromMono, e.toMono] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const holds = (g: GapEvent | undefined, s: bigint): boolean => g !== undefined && (g.fromSlot === null || g.fromSlot <= s) && (g.toSlot === null || g.toSlot >= s);

/** Runs a stream and checks every drain against the model. `near`: the feed is within 20 slots of the newest slot sent. */
function run(txs: readonly Tx[], drains: readonly Drain[], near: boolean): void {
  const r = liveRig(T0);
  const model = new Model();
  const handed: FlowLeg[] = [];
  let [seq, lastSeq, dropped, last] = [0, 0, 0, T0];
  let newest = BASE;
  let before: bigint | null = BASE; // the tip of the drain before
  for (const d of cut(arrivals(txs), drains)) {
    newest = d.part.reduce((a, x) => max(x.slot, a), newest);
    const F = d.feed === null ? null : newest + BigInt(d.feed);
    let good = false;
    let named: bigint | null = null;
    const items: Item[] = [];
    const want: { adds: FlowLeg[]; outs: LeftOut[]; seen: Address[]; counts: IngestCounts[] } = { adds: [], outs: [], seen: [], counts: [] };
    const codes = new Map<GapCode, number>();
    const raise = (code: GapCode, n = 1): Map<GapCode, number> => (n > 0 ? codes.set(code, (codes.get(code) ?? 0) + n) : codes);
    const held: (readonly [GapCode, bigint])[] = [];
    for (const a of d.part) {
      const t = txs[a.tx] as Tx;
      seq += 1;
      if (a.lost) {
        dropped += 1;
        raise('queue-dropped');
        held.push(['queue-dropped', a.slot]);
        continue;
      }
      items.push(specOf(txs, a, seq));
      raise('seq-jump', seq - lastSeq - 1);
      lastSeq = seq;
      named = max(a.slot, named);
      const { fate, late } = model.judge(t.kind, a, F);
      if (fate !== 'accepted') {
        want.counts.push(counts({ notes: 1, [fate]: 1 }));
        if (fate !== 'duplicates') {
          const code: GapCode = fate === 'unreadable' ? 'note-unreadable' : `${fate}-note`;
          raise(code);
          held.push([code, a.slot]);
        }
        continue;
      }
      good = true;
      want.counts.push(countsOf(t, late), counts({ notes: 1 }));
      const lostIn = LOST_IN[t.kind];
      if (lostIn !== undefined) {
        raise(lostIn);
        held.push([lostIn, a.slot]);
      }
      const why = t.kind === 'completing' ? 'unsized' : t.kind === 'free' ? 'other' : null;
      if (why !== null || t.kind === 'curve' || t.kind === 'undecoded' || t.kind === 'beside') {
        for (let k = 0; k < t.legs; k += 1) {
          if (why !== null) {
            want.outs.push({ mint: mintOf(legNo(a.tx, k)), monoMs: d.m, why });
          } else {
            want.adds.push(curveLeg(legNo(a.tx, k), d.m, { slot: a.slot as Slot, late, userTag: null }));
          }
          want.seen.push(mintOf(legNo(a.tx, k)));
        }
      }
    }
    const did = r.tick(d.m, items, { feed: F, stats: { 'logs.dropped': dropped } });
    assert.deepEqual(did.counts, sum(want.counts));
    assert.equal(did.counts.accepted + did.counts.duplicates + did.counts.ahead + did.counts.stale + did.counts.unreadable, items.length, 'each note in exactly one of them (R121)');
    assert.deepEqual([did.adds, did.outs, did.seen], [want.adds, want.outs, want.seen]);
    // P103, P120, P121: the tip is the feed, W and the good notes; the end also holds what any note names; both tips are held
    const tip = F === null ? (good ? model.top : null) : max(F, model.top);
    const from = before === null ? null : (tip === null || tip > before ? before : tip) - 150n;
    const to = tip === null ? null : max(max(tip, before), named) + 150n;
    const events = [...codes].map(([code, n]): GapEvent => {
      // P104: a note's own gap holds its slot too; a lost note's is not known
      const own = held.filter(([c]) => c === code && c !== 'queue-dropped').map(([, s]) => s);
      const low = from === null ? null : own.reduce((x, y) => (y < x ? y : x), from);
      const high = to === null ? null : own.reduce((x, y) => max(x, y), to);
      return { code, fromMono: last, toMono: d.m, count: n, fromSlot: low as Slot | null, toSlot: high as Slot | null, mint: null };
    });
    sameGaps(did.gaps, events, 'one event per code over (the last drain, this one], with its slots, and no other');
    for (const [code, s] of held) {
      // that a lost note lies in its gap by its slot is the pads' own work: true while the feed is near what is sent
      if (code !== 'queue-dropped' || near) {
        assert.ok(holds(did.gaps.find((g) => g.code === code), s), `${code} holds slot ${String(s)}`);
      }
    }
    before = tip;
    handed.push(...did.adds);
    last = d.m;
  }
  assert.equal(new Set(handed.map((l) => `${l.mint} ${String(l.tokens)}`)).size, handed.length, 'add at most once per signature and leg');
  for (const [tx] of txs.entries()) {
    assert.equal(r.ingest.delivered(TAGGER.tag('sig', sigOf(tx))), model.known.get(tx) ?? null);
  }
  const quiet = r.tick(last + 250, [], { feed: null });
  assert.deepEqual([quiet.counts, quiet.gaps], [NO_COUNTS, []]);
}

/** Every kind of note the reader can read. */
const LEGAL: readonly Kind[] = ['curve', 'failed', 'broken', 'other', 'undecoded', 'unknown', 'completing', 'failed-undecoded', 'beside', 'over', 'free'];

describe('(1) random streams with lost, repeated and reordered notes', () => {
  const KINDS: readonly Kind[] = [...LEGAL, 'unreadable'];
  const txs = fc.array(txArb({ kinds: KINDS, lost: true, copies: 3 }), { minLength: 1, maxLength: 9 });

  it('the feed near what is sent: every number, every leg once, and every note lost or not counted inside a gap by its moment and its slot', () => {
    fc.assert(fc.property(txs, fc.array(drainArb(NEAR), { maxLength: 6 }), (t, d) => run(t, d, true)));
  });

  it('a feed up to 400 slots off either way and going back, at the bounds too, or unknown: the same, the lost ones by their moment', () => {
    fc.assert(fc.property(txs, fc.array(drainArb(WILD), { maxLength: 6 }), (t, d) => run(t, d, false)));
  });
});

// ---------------------------------------------------------------- (2) and (3): repeated, reordered

describe('(2) the same notes twice', () => {
  it('give the same legs, mints seen and gaps, drain by drain; each copy is one duplicate', () => {
    const txs = fc.array(txArb({ kinds: LEGAL, lost: false, copies: 1 }), { minLength: 1, maxLength: 6 });
    const again = fc.array(fc.record({ later: fc.integer({ min: 0, max: 2 }), first: fc.boolean() }), { minLength: 6, maxLength: 6 });
    fc.assert(
      fc.property(txs, fc.array(drainArb(NEAR), { maxLength: 4 }), again, (t, d, copies) => {
        const parts = cut(arrivals(t), d);
        const twice = parts.map((p) => [...p.part]);
        parts.forEach((p, i) => {
          for (const a of p.part) {
            const c = copies[a.tx] as { later: number; first: boolean };
            const to = twice[Math.min(i + c.later, twice.length - 1)] as Arrival[];
            // a copy in its own drain comes after its first; in a later one before or after all that is new there
            if (c.first && to !== twice[i]) {
              to.unshift(a);
            } else {
              to.push(a);
            }
          }
        });
        const go = (lists: readonly (readonly Arrival[])[]): readonly Did[] => {
          const r = liveRig(T0);
          let newest = BASE;
          let seq = 0;
          return parts.map((p, i) => {
            newest = p.part.reduce((a, x) => max(x.slot, a), newest);
            return r.tick(p.m, (lists[i] as readonly Arrival[]).map((a) => specOf(t, a, (seq += 1))), { feed: p.feed === null ? null : newest + BigInt(p.feed) });
          });
        };
        const once = go(parts.map((p) => p.part));
        const both = go(twice);
        const out = (x: readonly Did[]): unknown => x.map((v) => [v.adds, v.outs, v.seen, v.gaps]);
        assert.deepEqual(out(both), out(once));
        assert.deepEqual(sum(both.map((v) => v.counts)), sum([...once.map((v) => v.counts), counts({ notes: t.length, duplicates: t.length })]));
      }),
    );
  });
});

describe('(3) one drain in another order', () => {
  it('within 20 slots: the same legs, mints and numbers but for `late`', () => {
    const list = fc.array(fc.record({ kind: often<Kind>('curve', 2, fc.constantFrom(...LEGAL)), legs: often(1, 3, fc.constant(2)), at: fc.integer({ min: 0, max: 20 }) }), { minLength: 2, maxLength: 9 });
    const pair = list.chain((l) => fc.tuple(fc.constant(l), fc.shuffledSubarray(l.map((_v, i) => i), { minLength: l.length, maxLength: l.length })));
    fc.assert(
      fc.property(pair, fc.boolean(), ([l, order], known) => {
        const txs = l.map((x) => ({ kind: x.kind, legs: x.legs, step: 0, sends: [] }));
        const go = (ids: readonly number[]): unknown => {
          const r = liveRig(T0);
          const d = r.tick(T0 + 250, ids.map((tx, i) => specOf(txs, { tx, slot: BASE + BigInt(l[tx]?.at ?? 0), lost: false }, i + 1)), { feed: known ? BASE + 20n : null });
          const legs = d.adds.map((x) => ({ ...x, late: null })).sort((a, b) => Number((a.tokens ?? 0n) - (b.tokens ?? 0n)));
          return [legs, d.outs.map((x) => `${x.mint} ${x.why} ${String(x.monoMs)}`).sort(), [...d.seen].sort(), { ...d.counts, late: null }, times(d.gaps)];
        };
        assert.deepEqual(go(order), go(l.map((_v, i) => i)));
      }),
    );
  });
});

// ---------------------------------------------------------------- (4) hostile notes

const TOP = (1n << 63n) - 1n;
const SEQ_FIELDS = ['seq', 'round', 'generation'];

describe('(4) hostile notes', () => {
  const any = fc.anything({ withBigInt: true, withNullPrototype: true, withSparseArray: true, withTypedArray: true });
  const slotArb = fc.oneof(fc.constantFrom(0n, TOP, TOP - 150n, BASE + 150n, BASE + 151n, BASE - 151n), fc.bigInt({ min: 0n, max: TOP }), fc.bigInt({ min: BASE - 400n, max: BASE + 400n }));
  const itemArb: fc.Arbitrary<{ readonly item: Item; readonly moves: boolean }> = fc.oneof(
    { weight: 2, arbitrary: any.map((v) => ({ item: foreign(() => v), moves: true })) },
    { weight: 4, arbitrary: fc.record({ field: fc.constantFrom('logs', 'signature', 'slot', 'err', 'sub', ...SEQ_FIELDS), value: any }).map(({ field, value }) => ({ item: foreign((n) => ({ ...n, [field]: value }), { frames: [curveTrade(curveBuy(1))] }), moves: SEQ_FIELDS.includes(field) })) },
    { weight: 1, arbitrary: fc.constantFrom('logs', 'signature', 'slot', 'err', 'sub').map((field) => ({ item: foreign((n) => new Proxy({ ...n }, { get: (o, k) => { if (k === field) { throw new Error('trap'); } return Reflect.get(o, k) as unknown; } })), moves: false })) },
    { weight: 3, arbitrary: slotArb.map((slot) => ({ item: { slot, frames: [curveTrade(curveBuy(2))] }, moves: false })) },
    { weight: 3, arbitrary: fc.record({ venue: fc.constantFrom('pump' as const, 'pumpswap' as const), head: fc.boolean(), body: fc.uint8Array({ maxLength: 300 }) }).map(({ venue, head, body }) => ({ item: { frames: [venueFrame(venue, [dataLine(head ? Uint8Array.from([...curveBuy(3).subarray(0, 8), ...body]) : body)])] }, moves: false })) },
  );

  it('never end the tick: each note is in one count, every one that is not read has its gap, and a good note is read after them', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ list: fc.array(itemArb, { maxLength: 6 }), known: often(true, 4, fc.constant(false)) }), { minLength: 1, maxLength: 4 }), (drains) => {
        const r = liveRig(T0);
        let [m, moved] = [T0, false];
        for (const d of drains) {
          m += 250;
          const items = d.list.map((x) => x.item);
          moved ||= d.list.some((x) => x.moves);
          const did = r.tick(m, items, { feed: d.known ? BASE : null });
          const c = did.counts;
          const all = c.accepted + c.duplicates + c.ahead + c.stale + c.unreadable;
          assert.ok(all <= items.length, 'no note is counted twice');
          if (!moved) {
            assert.equal(all, items.length, 'none is missing (the ledger drops only a note whose seq, round or generation is old)');
          }
          const count = (code: GapCode): number => did.gaps.filter((g) => g.code === code).reduce((a, g) => a + g.count, 0);
          assert.deepEqual([count('ahead-note'), count('stale-note'), count('note-unreadable'), count('note-broken'), count('note-truncated')], [c.ahead, c.stale, c.unreadable, c.broken, c.truncated]);
          assert.deepEqual([count('over-limit'), c.overLimit], [0, 0], 'one event a note');
          // 3h-1: at most one a note that was read and is neither broken, truncated nor failed; at least one for each trade
          // event of such a note that no leg stands for (a note here has one event at most)
          const read = c.accepted - c.broken - c.truncated - c.failed;
          assert.ok(count('note-undecoded') <= read, `${String(count('note-undecoded'))} of ${String(read)} notes`);
          if (c.broken + c.truncated + c.failed === 0) {
            assert.equal(count('note-undecoded'), c.decode.legs - c.legs.total, 'an event or an unknown discriminator with no leg');
          }
        }
        // with the feed unknown a first note is taken whatever its slot, and what is far below it is stale from then on
        if (!moved && drains.every((d) => d.known)) {
          const good = r.tick(m + 250, [{ slot: BASE + 150n, frames: [curveTrade(curveBuy(9))] }], { feed: BASE + 150n });
          // (a note whose field threw may not have reached the ledger: then the good one's seq is a jump, one gap more)
          assert.deepEqual([good.counts.accepted, good.gaps.filter((g) => g.code !== 'seq-jump'), good.adds.length, good.seen], [1, [], 1, [mintOf(9)]], 'what was dropped is dropped alone');
        }
      }),
    );
  });
});

// ---------------------------------------------------------------- (5) hostile drains (P106)

describe('(5) a drain that is no drain', () => {
  const isSlot = (v: unknown): boolean => v === null || (typeof v === 'bigint' && v >= 0n && v <= TOP);
  const any = fc.anything({ withBigInt: true, withNullPrototype: true });
  const badArb = fc.oneof(
    any.filter((v) => !isSlot(v)).map((v) => ({ feedSlot: v })),
    any.map((v) => ({ stats: v })),
    any.filter((v) => !Array.isArray(v)).map((v) => ({ notes: v })),
    any.filter((v) => typeof v !== 'number' || !Number.isFinite(v) || v < T0).map((v) => ({ monoMs: v })),
    any.filter((v) => !Number.isSafeInteger(v) || (v as number) < 0).map((v) => ({ asked: v })),
  );
  const tickArb = fc.record({ size: fc.integer({ min: 0, max: 2 }), bad: fc.option(badArb, { nil: null }) });

  it('throws a TypeError with nothing handed out; the next good one reports exactly what was dropped, over the time since the last good one', () => {
    fc.assert(
      fc.property(fc.array(tickArb, { minLength: 1, maxLength: 8 }), (ticks) => {
        const r = liveRig(T0);
        let [m, last, waiting, n] = [T0, T0, 0, 0];
        for (const t of [...ticks, { size: 1, bad: null }]) {
          m += 250;
          const items = Array.from({ length: t.size }, () => ({ frames: routed(curveTrade(curveBuy((n += 1)))) }));
          if (t.bad !== null) {
            r.bad(m, items, t.bad);
            waiting += 'notes' in t.bad ? 1 : Math.max(1, t.size);
            continue;
          }
          const d = r.tick(m, items);
          assert.deepEqual([d.counts.notes, d.counts.accepted, d.counts.unreadable, d.adds.length], [t.size, t.size, waiting, t.size]);
          assert.deepEqual(times(d.gaps.filter((g) => g.code !== 'seq-jump')), waiting === 0 ? [] : [['note-unreadable', waiting, last, m]]);
          [last, waiting] = [m, 0];
        }
      }),
    );
  });
});

// ---------------------------------------------------------------- (6) pool legs

describe('(6) pool legs and random answers (s.20.7, P108)', () => {
  interface Wait {
    readonly pool: number;
    readonly no: number;
    readonly buy: boolean;
    readonly m: number;
  }
  const POOLS = [0, 1, 2, 3, 4] as const;
  type Reply = 'good' | 'no data' | 'no owner' | 'newer' | 'wrong owner';
  const opArb = fc.oneof(
    { weight: 3, arbitrary: fc.record({ dt: fc.oneof(fc.constantFrom(250, 1_000, 60_000), fc.integer({ min: 0, max: 40_000 })), legs: fc.array(fc.record({ pool: fc.constantFrom(...POOLS), buy: fc.boolean() }), { maxLength: 3 }) }) },
    { weight: 2, arbitrary: fc.record({ dt: fc.integer({ min: 0, max: 2_000 }), answer: fc.oneof({ weight: 1, arbitrary: fc.constant('failed' as const) }, { weight: 5, arbitrary: fc.array(often<Reply | null>('good', 2, fc.constantFrom('no data', 'no owner', 'newer', 'wrong owner', null)), { minLength: POOLS.length, maxLength: POOLS.length }) }) }) },
  );
  /** `own`: the pool is its coin's canonical one; else pool 1 or 3 has another index and the others another creator. */
  const reply = (i: number, sol: boolean, own: boolean, what: Reply): PoolAnswer => {
    const good = poolAnswer(i, { ...(sol ? {} : { quote: mintKey(90) }), ...(own ? {} : i % 2 === 1 ? { index: 1 } : { creator: mintKey(92) }) });
    switch (what) {
      case 'no data':
        return { ...good, data: null };
      case 'no owner':
        return { ...good, owner: null };
      case 'wrong owner':
        return { ...good, owner: mintOf(91) };
      case 'newer':
        return { ...good, data: buildSwapPool(302, { baseMint: mintKey(i) }) };
      default:
        return good;
    }
  };

  it('each leg goes out once at its own receive time, or still waits, or lies in a hard gap from then to its drop, or is of a foreign pool: only counted', () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 10 }), fc.array(fc.boolean(), { minLength: POOLS.length, maxLength: POOLS.length }), fc.array(often(true, 2, fc.constant(false)), { minLength: POOLS.length, maxLength: POOLS.length }), (ops, sols, own) => {
        const canonical = (w: Wait): boolean => own[w.pool] === true;
        const r = liveRig(T0);
        let waiting: Wait[] = [];
        const known = new Set<number>();
        let [m, no] = [T0, 0];
        const legOf = (w: Wait): FlowLeg => {
          const sol = sols[w.pool] === true;
          const own = { userTag: null, slot: feedAt(w.m), tokens: TOK(10_000n + BigInt(w.no)), quote: sol ? ('sol' as const) : ('other' as const), lamports: sol ? LAM(20_000n + BigInt(w.no)) : null };
          return w.buy ? poolBuyLeg(w.pool, w.m, own) : poolSellLeg(w.pool, w.m, own);
        };
        const check = (d: Did, now: number, legs: { readonly total: number; readonly out: readonly Wait[]; readonly released: number; readonly began: number; readonly dropped: readonly Wait[] }, label: string): void => {
          const out = legs.out.filter(canonical);
          const foreign = legs.out.length - out.length;
          assert.deepEqual([d.adds, d.outs, d.seen], [out.map(legOf), [], out.map((w) => mintOf(w.pool))], label);
          const c = d.counts.legs;
          assert.deepEqual([c.total, c.pending, c.unresolved, c.foreign], [legs.total, legs.began, legs.dropped.length, foreign], label);
          // whether a foreign leg that waited is 'resolved', and is one of a non-SOL pool's, is not pinned (R358)
          const between = (n: number, low: number): boolean => n >= low && n <= low + foreign;
          assert.ok(between(c.resolved, legs.released === 0 ? 0 : legs.released - foreign) && between(c.nonSol, out.filter((w) => sols[w.pool] !== true).length), label);
          const gaps = d.gaps.filter((g) => g.code === 'pool-unresolved');
          assert.equal(d.gaps.length, gaps.length, 'no other gap');
          assert.equal(gaps.reduce((a, g) => a + g.count, 0), legs.dropped.length);
          for (const w of legs.dropped) {
            assert.ok(gaps.some((g) => g.fromMono <= w.m && g.toMono === now && holds(g, feedAt(w.m))), `leg ${String(w.no)} lies in a gap`);
          }
          assert.deepEqual(r.pools(), [...new Set(waiting.map((w) => w.pool))].map(poolOf), 'oldest first');
          assert.equal(r.ingest.oldestPendingMono(), waiting[0]?.m ?? null);
        };
        for (const op of ops) {
          if ('legs' in op) {
            m += op.dt;
            const made = op.legs.map((l): Wait => ({ ...l, no: (no += 1), m }));
            const dropped = waiting.filter((w) => m - w.m > 60_000);
            const out = made.filter((w) => known.has(w.pool));
            const began = made.filter((w) => !known.has(w.pool));
            waiting = [...waiting.filter((w) => m - w.m <= 60_000), ...began];
            const d = r.tick(m, made.map((w) => {
              const n = BigInt(w.no);
              return { frames: routed(poolTrade(w.buy ? poolBuy(w.pool, { baseAmountOut: 10_000n + n, quoteAmountIn: 20_000n + n }) : poolSell(w.pool, { baseAmountIn: 10_000n + n, userQuoteAmountOut: 20_000n + n }))) };
            }));
            check(d, m, { total: made.length, out, released: 0, began: began.length, dropped }, 'a tick');
            continue;
          }
          // an answer within the 60 s of the oldest leg: past it, the next tick or this answer may come first (not pinned)
          m = (waiting[0]?.m ?? m) + 60_000 >= m + op.dt ? m + op.dt : m;
          if (op.answer === 'failed') {
            check(r.learn('failed', m), m, { total: 0, out: [], released: 0, began: 0, dropped: [] }, 'a failed read');
            continue;
          }
          const asked = POOLS.flatMap((i) => {
            const what = (op.answer as readonly (Reply | null)[])[i] ?? null;
            const waits = waiting.some((w) => w.pool === i);
            // a pool nothing waits for: only a good answer (R130)
            return what === null || (!waits && what !== 'good') ? [] : [[i, what] as const];
          });
          const good = new Set(asked.filter(([, w]) => w === 'good').map(([i]) => i as number));
          const bad = new Set(asked.filter(([, w]) => w !== 'good').map(([i]) => i as number));
          const out = [...good].flatMap((i) => waiting.filter((w) => w.pool === i));
          const dropped = waiting.filter((w) => bad.has(w.pool));
          waiting = waiting.filter((w) => !good.has(w.pool) && !bad.has(w.pool));
          for (const i of good) {
            known.add(i);
          }
          const d = r.learn(asked.map(([i, what]) => reply(i, sols[i] === true, own[i] === true, what)), m);
          check(d, m, { total: 0, out, released: out.length, began: 0, dropped }, 'an answer');
        }
      }),
    );
  });
});
