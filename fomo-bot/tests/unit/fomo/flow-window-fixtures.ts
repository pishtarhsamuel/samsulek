// Fixtures of step 3g-5 (fomo/audit.ts and fomo/flow.ts; PHASE3_DESIGN s.20.8, s.20.9, s.20.10), written by the
// test-engineer from the design text before the code existed (D14): builders for legs, gaps, slot rings and audit
// segments, a check that an output is frozen all the way down, and a slow reference that says each rule of s.20.8 and
// s.20.9 in the plainest way (every slot looked up one by one, every buy compared with every other). Nothing here
// imports fomo/audit.ts, fomo/flow.ts or ingest/gaps.ts at run time (types only).
//
// Every mint, user and signature is synthetic (flow-fixtures.ts synth, D13); a user's tag comes from the real tagger
// (app/tags.ts) under a synthetic key.
//
// Changed for review R4 part 1 (s.21.20), before its code: the reference judges a window without a gap by the audit too
// (P141, the six steps in their order); the code `over-limit` (P147); the evidence's `auditCoverageBps` (P141); what a
// window left out (P149: `outOf`, and refSnapshot's last argument).
// - R350: `leftOutLegs` holds every left-out leg, the unsized ones too, and `unsizedLegs` those without a size: s.21.20
//   says "left-out" of both kinds ("a coin with left-out legs only", "P149's left-out ones too"). If `leftOutLegs` is meant
//   to be the 'other' ones alone, `leftOutCount` below is the one line to change; every test asks it.
// Changed for review R4 part 2 (s.21.21, P152), before its code: `joinHoles`, for a list that may hold two holes of one coin.
import assert from 'node:assert/strict';
import { createTagger } from '../../../src/app/tags.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Tag, Tagger } from '../../../src/core/tags.ts';
import type { Bps, Lamports, SignedLamports, TokenUnits } from '../../../src/core/units.ts';
import type { AuditSegment, CompletenessWhy } from '../../../src/fomo/audit.ts';
import type { CrowdFlowSnapshot, FlowLeg, FlowWindow, LeftOut, SnapshotContext } from '../../../src/fomo/flow.ts';
import type { GapCode, GapEvent, SlotRing } from '../../../src/ingest/gaps.ts';
import { addr, concat, synth } from './flow-fixtures.ts';

// ---------------------------------------------------------------- synthetic names

/** The real tagger under a synthetic key: 22-character tags, as the reader's. */
export const TAGGER: Tagger = createTagger(synth('flow-tag-key', 1));

const memo = <T>(make: (i: number) => T): ((i: number) => T) => {
  const held: T[] = [];
  return (i: number): T => {
    while (held.length <= i) {
      held.push(make(held.length));
    }
    return held[i] as T;
  };
};
export const mintOf: (i: number) => Address = memo((i: number): Address => addr(synth('window-mint', i)));
/** The tag of the i-th synthetic user (whether its key is on the curve is fomo/trades.ts's rule: the book sees tags only). */
export const userTag: (i: number) => Tag = memo((i: number): Tag => TAGGER.tag('user', synth('window-user', i)));
/** The i-th synthetic signature's 64 bytes. */
export const sigBytes: (i: number) => Uint8Array = memo((i: number): Uint8Array => concat(synth('window-sig-a', i), synth('window-sig-b', i)));

export const SL = (n: number | bigint): Slot => BigInt(n) as Slot;
export const LAM = (n: number | bigint): Lamports => BigInt(n) as Lamports;
export const TOK = (n: number | bigint): TokenUnits => BigInt(n) as TokenUnits;

// ---------------------------------------------------------------- the design's numbers, written out (never imported)

export const SETTLE = 10_000;
export const LIFE = 910_000;
export const MIN = 60_000;
export const MINUTES = Object.freeze([1, 5, 15] as const);
export const AUDIT_KEEP = 1_200_000;

/** Every gap code of s.20.1, s.21.8 (3h-1: `note-undecoded`) and s.21.20 (P147: `over-limit`), and whether an audit may excuse it (s.20.9 step 2). */
export const GAP_HARD: Readonly<Record<GapCode, boolean>> = Object.freeze({
  'seq-jump': false,
  'new-round': false,
  'new-generation': false,
  shed: false,
  malformed: false,
  'late-id': false,
  'queue-dropped': false,
  oversize: false,
  'logs-missing': false,
  'stream-down': false,
  'note-unreadable': false,
  'stale-note': false,
  'ahead-note': false,
  'note-broken': false,
  'note-truncated': false,
  'note-undecoded': false,
  'over-limit': false,
  'dedupe-overflow': true,
  'pool-unresolved': true,
  'mint-evicted': true,
});
export const GAP_CODES: readonly GapCode[] = Object.freeze(Object.keys(GAP_HARD) as GapCode[]);
export const LOSS_CODES: readonly GapCode[] = Object.freeze(GAP_CODES.filter((c: GapCode) => !GAP_HARD[c]));
export const HARD_CODES: readonly GapCode[] = Object.freeze(GAP_CODES.filter((c: GapCode) => GAP_HARD[c]));

// ---------------------------------------------------------------- builders

export interface LegSpec {
  readonly mint?: number;
  /** The note's receive time (monoMs). */
  readonly at: number;
  readonly slot?: number | bigint;
  readonly side?: 'buy' | 'sell';
  /** The user's index; null: a leg with no user. */
  readonly user?: number | null;
  readonly quote?: 'sol' | 'other';
  /** null for a non-SOL leg unless given. */
  readonly lamports?: number | bigint | null;
  readonly late?: boolean;
  readonly venue?: 'pump-curve' | 'pumpswap';
  readonly tokens?: number | bigint;
}

let slotAt = 700_000_000n;
/** One leg: mint 0, a buy of 1,000,000 lamports by user 0 on the curve, each leg in a slot of its own unless given. */
export function leg(s: LegSpec): FlowLeg {
  slotAt += 1n;
  const quote = s.quote ?? 'sol';
  const lamports = s.lamports === undefined ? (quote === 'sol' ? 1_000_000n : null) : s.lamports;
  return Object.freeze({
    mint: mintOf(s.mint ?? 0),
    monoMs: s.at,
    slot: SL(s.slot ?? slotAt),
    late: s.late ?? false,
    venue: s.venue ?? 'pump-curve',
    side: s.side ?? 'buy',
    userTag: s.user === null ? null : userTag(s.user ?? 0),
    tokens: TOK(s.tokens ?? 5_000_000),
    lamports: lamports === null ? null : LAM(lamports),
    quote,
  });
}

/** A leg the reader left out of the windows (P149): coin 0, without a size, unless given. */
export const outOf = (at: number, why: LeftOut['why'] = 'unsized', mint = 0): LeftOut => Object.freeze({ mint: mintOf(mint), monoMs: at, why });
/** What `leftOutLegs` says of these (reading R350). */
export const leftOutCount = (unsized: number, other: number): number => unsized + other;

export interface GapSpec {
  readonly code?: GapCode;
  readonly from: number;
  /** null: still open. */
  readonly to: number | null;
  readonly slots?: readonly [number | bigint | null, number | bigint | null];
  readonly mint?: Address | null;
  readonly count?: number;
}
/** A gap event; its slots are unknown (null) unless given. */
export function gapOf(s: GapSpec): GapEvent {
  const [a, b] = s.slots ?? [null, null];
  return Object.freeze({
    code: s.code ?? 'seq-jump',
    fromMono: s.from,
    toMono: s.to,
    count: s.count ?? 1,
    fromSlot: a === null ? null : SL(a),
    toSlot: b === null ? null : SL(b),
    mint: s.mint ?? null,
  });
}

/** A ring over (monoMs, tip) pairs in time order: the tip of the last pair at or before the time asked, null before the first. */
export function ringOf(pairs: readonly (readonly [number, number | bigint | null])[]): SlotRing {
  return Object.freeze({
    watermarkAt: (monoMs: number): Slot | null => {
      let tip: number | bigint | null = null;
      for (const [at, t] of pairs) {
        if (at <= monoMs) {
          tip = t;
        }
      }
      return tip === null ? null : SL(tip);
    },
  });
}
/** A ring that knows every time: one slot per 400 ms from slot 1,000 at 0 (never below slot 0). */
export const steadySlot = (monoMs: number): bigint => {
  const s = 1_000n + BigInt(Math.floor(monoMs / 400));
  return s < 0n ? 0n : s;
};
export const STEADY: SlotRing = Object.freeze({ watermarkAt: (monoMs: number): Slot | null => SL(steadySlot(monoMs)) });
/** STEADY, but unknown before `start` (the ring's first drain). */
export const steadyFrom = (start: number): SlotRing => Object.freeze({ watermarkAt: (monoMs: number): Slot | null => (monoMs < start ? null : SL(steadySlot(monoMs))) });
export const NO_RING: SlotRing = Object.freeze({ watermarkAt: (): Slot | null => null });

/** A segment [lower, upper] made at `at`, holding `seen` seen and `unseen` unseen entries, all at slot `slot` (its lower unless given). */
export function segOf(s: { readonly at: number; readonly lower: number | bigint; readonly upper: number | bigint; readonly seen?: number; readonly unseen?: number; readonly slot?: number | bigint; readonly hole?: boolean }): AuditSegment {
  const slot = SL(s.slot ?? s.lower);
  const entries = [
    ...Array.from({ length: s.seen ?? 0 }, () => Object.freeze({ slot, seen: true })),
    ...Array.from({ length: s.unseen ?? 0 }, () => Object.freeze({ slot, seen: false })),
  ];
  return Object.freeze({ monoMs: s.at, lowerSlot: SL(s.lower), upperSlot: SL(s.upper), holeBefore: s.hole ?? false, entries: Object.freeze(entries) });
}

export const EVIDENCE: CrowdFlowSnapshot['evidence'] = Object.freeze({ fomoSignalOpen: true, baselineReady: false, auditAgeMs: null, auditCoverageBps: null });
export function context(c: Partial<SnapshotContext> = {}): SnapshotContext {
  return { ring: STEADY, segments: [], pendingSince: null, firstSeenMono: null, evidence: EVIDENCE, ...c };
}

// ---------------------------------------------------------------- checks

/** Every object and array inside `v` is frozen (bigints, numbers, texts and null are values). */
export function assertFrozenThrough(v: unknown, what = 'the output'): void {
  if (typeof v !== 'object' || v === null) {
    return;
  }
  assert.ok(!(v instanceof Uint8Array), `${what} holds bytes`);
  assert.ok(Object.isFrozen(v), `${what} is frozen`);
  for (const k of Reflect.ownKeys(v)) {
    assertFrozenThrough((v as Record<PropertyKey, unknown>)[k], `${what}.${String(k)}`);
  }
}
/** The whole of a value as text, bigints as their digits: what a write or a log line would hold. */
export const textOf = (v: unknown): string => JSON.stringify(v, (_k: string, x: unknown): unknown => (typeof x === 'bigint' ? x.toString() : x));

/** `gaps` is a set of codes: the design gives no order. */
export const codes = (w: { readonly gaps: readonly GapCode[] }): string[] => [...w.gaps].sort();

// ---------------------------------------------------------------- the reference

export interface Answer {
  readonly complete: boolean;
  readonly gapFree: boolean;
  readonly coverageBps: number | null;
  readonly why: CompletenessWhy;
}
export interface Span {
  readonly fromMono: number;
  readonly toMono: number;
  readonly mint: Address;
}
/** s.20.3: a window [from, to) and a gap [fromMono, toMono] overlap; an open gap overlaps everything after its start. */
export function refTouches(g: GapEvent, w: Span): boolean {
  if (g.code === 'mint-evicted' && g.mint !== null && g.mint !== w.mint) {
    return false; // another mint's own gap (s.20.3's table: "its own windows only")
  }
  const startsBeforeItsEnd = g.fromMono < w.toMono;
  const endsAtOrAfterItsStart = g.toMono === null || g.toMono >= w.fromMono;
  return startsBeforeItsEnd && endsAtOrAfterItsStart;
}
/**
 * s.21.21 (P152, reading R373): a coin's closed `mint-evicted` gaps are one, over what lay between them; an open one stands
 * beside it until it is told closed. refSnapshot takes a list as it is, so a caller whose list may hold two joins them first.
 */
export function joinHoles(gaps: readonly GapEvent[]): readonly GapEvent[] {
  const isHole = (g: GapEvent): boolean => g.code === 'mint-evicted' && g.mint !== null && g.toMono !== null;
  const holes = gaps.filter(isHole);
  const one = [...new Set(holes.map((g: GapEvent) => g.mint))].map((mint: Address | null): GapEvent => {
    const own = holes.filter((g: GapEvent) => g.mint === mint);
    return gapOf({ code: 'mint-evicted', from: Math.min(...own.map((g: GapEvent) => g.fromMono)), to: Math.max(...own.map((g: GapEvent) => g.toMono ?? 0)), mint });
  });
  return [...gaps.filter((g: GapEvent) => !isHole(g)), ...one];
}
/** s.20.9 as s.21.20 (P141) changed it, step by step, each audited slot looked up one by one. */
export function refCompleteness(w: Span, gaps: readonly GapEvent[], pending: boolean, ring: SlotRing, segments: readonly AuditSegment[]): Answer {
  const no = (why: CompletenessWhy, coverageBps: number | null = null): Answer => ({ complete: false, gapFree: false, coverageBps, why });
  if (pending) {
    return no('pending');
  }
  const touching = gaps.filter((g: GapEvent) => refTouches(g, w));
  if (touching.some((g: GapEvent) => GAP_HARD[g.code])) {
    return no('hard-gap');
  }
  if (touching.some((g: GapEvent) => g.toMono === null)) {
    return no('open-gap');
  }
  const first = ring.watermarkAt(w.fromMono);
  const last = ring.watermarkAt(w.toMono);
  if (first === null || last === null) {
    return no('slot-unknown');
  }
  const fresh = segments.filter((s: AuditSegment) => w.toMono - s.monoMs <= AUDIT_KEEP);
  for (const g of touching) {
    if (g.fromSlot === null || g.toSlot === null) {
      return no('slot-unknown');
    }
  }
  for (const g of touching) {
    if ((g.fromSlot ?? 0n) > (g.toSlot ?? 0n)) {
      return no('unaudited'); // an interval that runs backwards holds no slot an audit could cover (P121, reading R78)
    }
    for (let s: bigint = g.fromSlot ?? 0n; s <= (g.toSlot ?? 0n); s += 1n) {
      if (!fresh.some((x: AuditSegment) => x.lowerSlot <= s && s <= x.upperSlot)) {
        return no('unaudited');
      }
    }
  }
  let expected = 0;
  let seen = 0;
  for (const s of fresh) {
    for (const e of s.entries) {
      if (e.slot >= first && e.slot <= last) {
        expected += 1;
        seen += e.seen ? 1 : 0;
      }
    }
  }
  const clean = touching.length === 0;
  if (expected < 100) {
    return clean ? { complete: true, gapFree: true, coverageBps: null, why: 'gap-free' } : no('too-few');
  }
  const coverageBps = Math.floor((seen * 10_000) / expected);
  if (seen * 10_000 < 9_500 * expected) {
    return no('coverage-low', coverageBps);
  }
  return { complete: true, gapFree: clean, coverageBps, why: clean ? 'gap-free' : 'audited' };
}

const floorBps = (part: bigint, whole: bigint): Bps => Number((part * 10_000n) / whole) as Bps;
const ceilBps = (part: bigint, whole: bigint): Bps => Number((part * 10_000n + whole - 1n) / whole) as Bps;
const total = (xs: readonly bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);
const inSpan = (l: FlowLeg, from: number, to: number): boolean => l.monoMs >= from && l.monoMs < to;
const tagsOf = (xs: readonly FlowLeg[]): Set<Tag> => new Set(xs.map((l: FlowLeg) => l.userTag).filter((t: Tag | null): t is Tag => t !== null));
/** A SOL leg: its quote is SOL and its lamports are known (reading R66). */
const isSol = (l: FlowLeg): boolean => l.quote === 'sol' && l.lamports !== null;
const lam = (l: FlowLeg): bigint => l.lamports ?? 0n;

/** s.20.8 over every leg ever added (none evicted), every gap as it stands and every leg left out (P149), the plain way. */
export function refSnapshot(all: readonly FlowLeg[], gaps: readonly GapEvent[], mint: Address, now: number, c: SnapshotContext, outs: readonly LeftOut[] = []): CrowdFlowSnapshot | null {
  const held = all.filter((l: FlowLeg) => l.mint === mint && now - l.monoMs <= LIFE);
  if (held.length === 0) {
    return null;
  }
  const end = now - SETTLE;
  const judge = (from: number, to: number): Answer => refCompleteness({ fromMono: from, toMono: to, mint }, gaps, c.pendingSince !== null && c.pendingSince < to, c.ring, c.segments);
  const windows = MINUTES.map((minutes: 1 | 5 | 15): FlowWindow => {
    const from = end - minutes * MIN;
    const legs = held.filter((l: FlowLeg) => inSpan(l, from, end));
    const buys = legs.filter((l: FlowLeg) => l.side === 'buy');
    const sells = legs.filter((l: FlowLeg) => l.side === 'sell');
    const solBuys = buys.filter(isSol);
    const buyLamports = total(solBuys.map(lam));
    const sellLamports = total(sells.filter(isSol).map(lam));
    const sizes = solBuys.map(lam).sort((a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0));
    const known = solBuys.filter((l: FlowLeg) => l.userTag !== null);
    const knownTotal = total(known.map(lam));
    const perUser = [...tagsOf(known)].map((t: Tag) => total(known.filter((l: FlowLeg) => l.userTag === t).map(lam)));
    const top = perUser.reduce((a: bigint, b: bigint) => (a > b ? a : b), 0n);
    const shared = buys.filter((l: FlowLeg) => buys.some((o: FlowLeg) => o !== l && o.slot === l.slot)).length;
    const same = solBuys.filter((l: FlowLeg) => solBuys.some((o: FlowLeg) => o !== l && o.lamports === l.lamports)).length;
    const solLegs = legs.filter(isSol).length;
    const answer = judge(from, end);
    const left = (why: LeftOut['why']): number => outs.filter((o: LeftOut) => o.mint === mint && o.why === why && o.monoMs >= from && o.monoMs < end).length;
    return {
      minutes,
      fromMono: from,
      toMono: end,
      complete: answer.complete,
      gapFree: answer.gapFree,
      why: answer.why,
      coverageBps: answer.coverageBps as Bps | null,
      gaps: [...new Set(gaps.filter((g: GapEvent) => refTouches(g, { fromMono: from, toMono: end, mint })).map((g: GapEvent) => g.code))].sort(),
      legs: legs.length,
      buys: buys.length,
      sells: sells.length,
      lateTrades: legs.filter((l: FlowLeg) => l.late).length,
      legsWithUser: legs.filter((l: FlowLeg) => l.userTag !== null).length,
      noUserLegs: legs.filter((l: FlowLeg) => l.userTag === null).length,
      distinctBuyers: tagsOf(buys).size,
      distinctSellers: tagsOf(sells).size,
      solLegs,
      solLegShareBps: legs.length === 0 ? (0 as Bps) : floorBps(BigInt(solLegs), BigInt(legs.length)),
      buyLamports: buyLamports as Lamports,
      sellLamports: sellLamports as Lamports,
      netLamports: (buyLamports - sellLamports) as SignedLamports,
      medianBuyLamports: sizes.length === 0 ? null : ((sizes[Math.floor((sizes.length - 1) / 2)] ?? 0n) as Lamports),
      topBuyerShareBps: knownTotal === 0n ? null : ceilBps(top, knownTotal),
      sameSlotBuyShareBps: buys.length === 0 ? null : ceilBps(BigInt(shared), BigInt(buys.length)),
      identicalSizeShareBps: solBuys.length === 0 ? null : ceilBps(BigInt(same), BigInt(solBuys.length)),
      unsizedLegs: left('unsized'),
      leftOutLegs: leftOutCount(left('unsized'), left('other')),
    };
  });
  const onTime = held.filter((l: FlowLeg) => l.side === 'buy' && !l.late);
  const recent = tagsOf(onTime.filter((l: FlowLeg) => inSpan(l, end - MIN, end))).size;
  const prior = tagsOf(onTime.filter((l: FlowLeg) => inSpan(l, end - 6 * MIN, end - MIN))).size;
  const both = judge(end - MIN, end).complete && judge(end - 6 * MIN, end - MIN).complete;
  return {
    mint,
    atMono: now,
    watermarkSlot: c.ring.watermarkAt(now),
    firstSeenMono: c.firstSeenMono,
    windows,
    accelerationBps: !both || prior === 0 ? null : Math.floor((recent * 5 * 10_000) / prior),
    evidence: { ...c.evidence },
  };
}

/** A snapshot with each window's `gaps` sorted, to compare with the reference (the design gives the codes no order). */
export function inOrder(s: CrowdFlowSnapshot | null): CrowdFlowSnapshot | null {
  return s === null ? null : { ...s, windows: s.windows.map((w: FlowWindow) => ({ ...w, gaps: [...w.gaps].sort() })) };
}
