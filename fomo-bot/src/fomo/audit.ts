// The stream audit and the completeness of a window (PHASE3_DESIGN s.20.9, s.20.10; P82, P105, P112, P113): how much of
// what FOMO's marker page says happened did the stream really bring, and may a window with a gap still be used. Pure.
// Runtime import: core/encode.ts.
//
// - An audit covers the slots the page surely lists whole: from above its oldest slot (the page may be cut inside it) and
//   above the last audit's end, to its newest slot and at most 10 below the feed's. Each signature on it is tagged here,
//   looked up and dropped: a segment holds slots and flags only (D13).
// - A window is complete by the strict rule (`gapFree`: no gap touches it) or by rule (b): loss gaps only, each wholly
//   inside audited slots, and at least 95% of at least 100 audited transactions of the window counted by the reader.
//   Anything unknown (a slot, an audit, an open gap, a waiting leg) makes it incomplete.
// - A window without a gap answers to the audit too (P141): a note the node never sent leaves no gap, so under 95% of at
//   least 100 audited transactions it is incomplete as well. With fewer audited, only the reader speaks for it.
import type { SigEntry } from '../chain/decode.ts';
import { base58Exact } from '../core/encode.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { Tag, Tagger } from '../core/tags.ts';
import type { Bps } from '../core/units.ts';
import type { GapCode, GapEvent, SlotRing } from '../ingest/gaps.ts';

export const AUDIT_RULES = Object.freeze({
  /** The marker page 3h asks for (P97). */
  markerLimit: 1_000,
  tailSlots: 160,
  /** Under it an audit names no coverage. */
  minExpected: 50,
  /** How long a segment may excuse a gap. */
  keepMs: 1_200_000,
  degradedBps: 9_500,
  lowBps: 8_000,
});

export const COMPLETENESS_RULES = Object.freeze({
  minAuditedEntries: 100,
  coverageBps: 9_500,
});

/** Numbers only: no tag, no signature. */
export interface AuditSegment {
  readonly monoMs: number;
  readonly lowerSlot: Slot;
  readonly upperSlot: Slot;
  /** Slots between the last audit's end and this one's start were never audited (or there was no last audit). */
  readonly holeBefore: boolean;
  readonly entries: readonly { readonly slot: Slot; readonly seen: boolean }[];
}

export interface StreamAudit {
  readonly monoMs: number;
  readonly fromSlot: Slot | null;
  readonly toSlot: Slot | null;
  readonly expected: number;
  readonly seen: number;
  readonly coverageBps: Bps | null;
  readonly skipped: 'feed-unknown' | 'page-short' | 'stream-down' | 'unread' | null;
}

export interface AuditInput {
  /** null: the P3 read failed or was shed. */
  readonly page: readonly SigEntry[] | null;
  readonly feedSlot: Slot | null;
  readonly streamLive: boolean;
  /** The last segment's upperSlot. */
  readonly previousUpper: Slot | null;
  readonly monoMs: number;
}

export interface AuditLookup {
  readonly tagger: Tagger;
  /** ingest/notes.ts's `delivered`. */
  delivered(t: Tag): 'counted' | 'uncounted' | null;
}

const TAIL = BigInt(AUDIT_RULES.tailSlots);
const shareFloor = (part: number, whole: number): Bps => Math.floor((part * 10_000) / whole) as Bps;

export function auditOf(i: AuditInput, d: AuditLookup): { readonly audit: StreamAudit; readonly segment: AuditSegment | null } {
  const { page, feedSlot, monoMs, previousUpper } = i;
  const none = (skipped: StreamAudit['skipped']): { readonly audit: StreamAudit; readonly segment: null } =>
    Object.freeze({ audit: Object.freeze({ monoMs, fromSlot: null, toSlot: null, expected: 0, seen: 0, coverageBps: null, skipped }), segment: null });
  if (page === null) {
    return none('unread');
  }
  if (feedSlot === null) {
    return none('feed-unknown');
  }
  if (!i.streamLive) {
    return none('stream-down');
  }
  let oldest: Slot | null = null;
  let newest: Slot | null = null;
  for (const e of page) {
    oldest = oldest === null || e.slot < oldest ? e.slot : oldest;
    newest = newest === null || e.slot > newest ? e.slot : newest;
  }
  if (oldest === null || newest === null) {
    return none('page-short');
  }
  // P112: the page may be cut inside its oldest slot, and a node behind the feed lists nothing above its own newest
  const whole = (oldest + 1n) as Slot;
  const lower = previousUpper !== null && previousUpper >= whole ? ((previousUpper + 1n) as Slot) : whole;
  const upper = newest < feedSlot - TAIL ? newest : ((feedSlot - TAIL) as Slot);
  if (upper < lower) {
    return none('page-short');
  }
  const entries: { readonly slot: Slot; readonly seen: boolean }[] = [];
  let seen = 0;
  for (const e of page) {
    if (e.slot < lower || e.slot > upper) {
      continue;
    }
    const bytes = base58Exact(e.signature, 64);
    const counted = bytes !== null && d.delivered(d.tagger.tag('sig', bytes)) === 'counted';
    seen += counted ? 1 : 0;
    entries.push(Object.freeze({ slot: e.slot, seen: counted }));
  }
  const short = entries.length < AUDIT_RULES.minExpected;
  return Object.freeze({
    audit: Object.freeze({
      monoMs,
      fromSlot: lower,
      toSlot: upper,
      expected: entries.length,
      seen,
      coverageBps: short ? null : shareFloor(seen, entries.length),
      skipped: short ? 'page-short' : null,
    }),
    segment: Object.freeze({
      monoMs,
      lowerSlot: lower,
      upperSlot: upper,
      holeBefore: previousUpper === null || lower > previousUpper + 1n,
      entries: Object.freeze(entries),
    }),
  });
}

export type CompletenessWhy =
  | 'gap-free'
  | 'audited'
  | 'pending'
  | 'hard-gap'
  | 'open-gap'
  | 'slot-unknown'
  | 'unaudited'
  | 'too-few'
  | 'coverage-low';

export interface Completeness {
  readonly complete: boolean;
  readonly gapFree: boolean;
  readonly coverageBps: Bps | null;
  readonly why: CompletenessWhy;
}

/** ingest/gaps.ts HARD_GAPS, by a list of its own (A12: no run-time edge to ingest/); a test holds the two equal. */
export const NEVER_EXCUSED: readonly GapCode[] = Object.freeze(['dedupe-overflow', 'pool-unresolved', 'mint-evicted'] as const);

export interface Span {
  /** Inclusive. */
  readonly fromMono: number;
  /** Exclusive. */
  readonly toMono: number;
  readonly mint: Address;
}

/** A gap (from, to] and a window [from, to) overlap (or cannot be told apart); another mint's eviction touches nothing. */
export const touches = (g: GapEvent, w: Span): boolean =>
  !(g.fromMono >= w.toMono) && !(g.toMono !== null && g.toMono < w.fromMono) && (g.code !== 'mint-evicted' || g.mint === null || g.mint === w.mint);

/** The segments' slots as ranges with no hole inside, lowest first. */
function audited(segments: readonly AuditSegment[]): { from: Slot; to: Slot }[] {
  const out: { from: Slot; to: Slot }[] = [];
  for (const s of [...segments].sort((a, b) => (a.lowerSlot < b.lowerSlot ? -1 : a.lowerSlot > b.lowerSlot ? 1 : 0))) {
    const last = out.at(-1);
    if (last === undefined || s.lowerSlot > last.to + 1n) {
      out.push({ from: s.lowerSlot, to: s.upperSlot });
    } else if (s.upperSlot > last.to) {
      last.to = s.upperSlot;
    }
  }
  return out;
}

/** s.20.9, step by step. `pending`: a leg received before the window's end still waits for its pool. */
export function windowCompleteness(w: Span, gaps: readonly GapEvent[], pending: boolean, ring: SlotRing, segments: readonly AuditSegment[]): Completeness {
  const no = (why: CompletenessWhy, coverageBps: Bps | null = null): Completeness => Object.freeze({ complete: false, gapFree: false, coverageBps, why });
  if (pending) {
    return no('pending');
  }
  const touching = gaps.filter((g) => touches(g, w));
  if (touching.some((g) => NEVER_EXCUSED.includes(g.code))) {
    return no('hard-gap');
  }
  if (touching.some((g) => g.toMono === null)) {
    return no('open-gap');
  }
  const from = ring.watermarkAt(w.fromMono); // P105, P141: unknown slots, or a feed that went back, make no window complete, gaps or not
  const to = ring.watermarkAt(w.toMono);
  if (from === null || to === null || to < from || touching.some((g) => g.fromSlot === null || g.toSlot === null)) {
    return no('slot-unknown');
  }
  const fresh = segments.filter((s) => w.toMono - s.monoMs <= AUDIT_RULES.keepMs); // P113: aged against the window's end
  const ranges = audited(fresh);
  // the ledger gives no gap that runs backwards (P121); such a one would hide its own slots, so it is never covered
  const covered = ({ fromSlot, toSlot }: GapEvent): boolean =>
    fromSlot !== null && toSlot !== null && fromSlot <= toSlot && ranges.some((r) => r.from <= fromSlot && toSlot <= r.to);
  if (!touching.every(covered)) {
    return no('unaudited');
  }
  let expected = 0;
  let seen = 0;
  for (const s of fresh) {
    for (const e of s.entries) {
      if (e.slot >= from && e.slot <= to) {
        expected += 1;
        seen += e.seen ? 1 : 0;
      }
    }
  }
  const gapFree = touching.length === 0;
  if (expected < COMPLETENESS_RULES.minAuditedEntries) {
    return gapFree ? Object.freeze({ complete: true, gapFree, coverageBps: null, why: 'gap-free' }) : no('too-few');
  }
  const coverageBps = shareFloor(seen, expected);
  if (seen * 10_000 < COMPLETENESS_RULES.coverageBps * expected) {
    return no('coverage-low', coverageBps);
  }
  return Object.freeze({ complete: true, gapFree, coverageBps, why: gapFree ? 'gap-free' : 'audited' });
}
