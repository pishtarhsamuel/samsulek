// Property tests of fomo/audit.ts (step 3g-5, PHASE3_DESIGN s.20.9 "How it is tested", s.20.10, P112, P113; s.20.19).
// Written before the code (D14). fast-check prints the seed and the shrunk case on failure.
// auditOf, over a chain made up slot by slot and read by a node that may lag the feed, with a page cut at its limit:
// - each segment lists its slots whole: its entries are exactly the chain's transactions of those slots (P112), each
//   seen exactly when the reader counted it;
// - the segments of consecutive audits never overlap, and holeBefore is true exactly when slots lie between two of them
//   (or no audit came before);
// - the audit's numbers are its segment's, its coverage the floor of seen over expected from 50 entries on.
// windowCompleteness, over random windows, rings, gaps and segments in a small slot space:
// - the answer is the slow reference's (flow-window-fixtures.ts: every slot looked up one by one);
// - (P141, s.21.20) the same entries judge a window with and without a gap alike: one without a gap is never complete where
//   one with a gap the audit excuses is not for its coverage, and it is gap-free exactly when it is complete;
// - (P141) an entry that turns unseen never makes the answer better;
// - gapFree implies complete; complete without gapFree implies at least 100 audited entries, 9,500 bps or more, and every
//   touching gap closed, soft and inside the audited slots;
// - a hard gap more, or a gap more of any kind, never turns incomplete into complete; a gap less never turns complete into
//   incomplete; the order of gaps and segments changes nothing.
//
// Reading R77, a correction to s.20.9's list: "adding an unseen entry never turns incomplete into complete" does not hold
// at the minimum: 99 entries all seen are 'too-few', and one unseen more makes 100 at 9,900 bps, which is complete by
// steps 7 and 8 as written. The property below holds it from 100 entries on, and pins the exception as the design's.
//
// Changed for P141, before its code: "the strict answer reads no segment" was a property here, and is what review R4 found
// wrong: a trade the node never sent leaves no gap. Now a segment less can make a window gap-free (nothing audited, step 4),
// so what is held for a segment taken away is that no window becomes gap-free by it that a coverage did not refuse.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { SigEntry } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import type { Address, Signature, Slot } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import { auditOf, windowCompleteness } from '../../../src/fomo/audit.ts';
import type { AuditSegment } from '../../../src/fomo/audit.ts';
import type { GapCode, GapEvent, SlotRing } from '../../../src/ingest/gaps.ts';
import { AUDIT_KEEP, GAP_CODES, HARD_CODES, SL, assertFrozenThrough, gapOf, mintOf, refCompleteness, refTouches, ringOf, sigBytes, textOf, type Answer, type Span } from '../../unit/fomo/flow-window-fixtures.ts';

const RUNS = { numRuns: 1_000 }; // TEST_PLAN.md s.4

// ---------------------------------------------------------------- auditOf

/** A tagger that keeps the domain and the signature's index readable (the real one is in the unit tests). */
const indexOfSig = new Map<string, number>();
const MAX_TX = 960; // 120 slots of 8
const SIGS: readonly Signature[] = Array.from({ length: MAX_TX }, (_: unknown, i: number) => {
  indexOfSig.set(sigBytes(i).join(','), i);
  return base58Of(sigBytes(i)) as Signature;
});
const PLAIN: Tagger = {
  tag: (domain: TagDomain, bytes: Uint8Array): Tag => {
    assert.equal(domain, 'sig');
    return `sig-${String(indexOfSig.get(bytes.join(',')))}` as Tag;
  },
};

interface Tx {
  readonly slot: number;
  readonly status: 'counted' | 'uncounted' | null;
}
const statusArb = fc.constantFrom<Tx['status'][]>('counted', 'counted', 'counted', 'counted', 'uncounted', null);
/** Up to 120 slots, a quarter of them empty, the others with up to 8 transactions. */
const chainArb: fc.Arbitrary<readonly Tx[]> = fc
  .array(fc.oneof({ weight: 1, arbitrary: fc.constant([]) }, { weight: 3, arbitrary: fc.array(statusArb, { maxLength: 8, size: 'max' }) }), { minLength: 1, maxLength: 120, size: 'max' })
  .map((slots: readonly (readonly Tx['status'][])[]) => slots.flatMap((txs: readonly Tx['status'][], slot: number) => txs.map((status: Tx['status']) => ({ slot, status }))));
/** An audit: the feed moves on by `step` slots, the page ends `lag` slots behind it, on both sides of the audit's tail (160), and takes `limit`. */
const auditArb = fc.record({ step: fc.integer({ min: 0, max: 40 }), lag: fc.integer({ min: -5, max: 25 }).map((n) => n + 150), limit: fc.constantFrom(1, 5, 30, 60, 100), skip: fc.constantFrom('no', 'no', 'no', 'no', 'no', 'unread', 'feed', 'down') });
type AuditStep = { readonly step: number; readonly lag: number; readonly limit: number; readonly skip: string };

/** The newest `limit` transactions at or below the node's slot, newest first. */
function pageAt(chain: readonly Tx[], node: number, limit: number): readonly SigEntry[] {
  return chain
    .map((t: Tx, i: number) => ({ t, i }))
    .filter(({ t }: { t: Tx }) => t.slot <= node)
    .reverse()
    .slice(0, limit)
    .map(({ t, i }: { t: Tx; i: number }): SigEntry => ({ signature: SIGS[i] as Signature, slot: SL(t.slot), err: null, hasMemo: false, blockTimeSec: null, status: 'confirmed', txIndex: i }));
}

describe('auditOf: properties (s.20.10, P112)', () => {
  it('consecutive audits of a random chain: each segment lists its slots whole, none overlaps the one before, holeBefore tells every hole, and the numbers are the segment\'s', () => {
    fc.assert(
      fc.property(chainArb, fc.array(auditArb, { minLength: 1, maxLength: 8 }), (chain: readonly Tx[], steps: readonly AuditStep[]) => {
        const delivered = (t: Tag): Tx['status'] => chain[Number(t.slice(4))]?.status ?? null;
        let feed = 150;
        let previousUpper: Slot | null = null;
        steps.forEach((s: AuditStep, k: number) => {
          feed += s.step;
          const page = pageAt(chain, feed - s.lag, s.limit);
          const out = auditOf(
            { page: s.skip === 'unread' ? null : page, feedSlot: s.skip === 'feed' ? null : SL(feed), streamLive: s.skip !== 'down', previousUpper, monoMs: k },
            { tagger: PLAIN, delivered },
          );
          assertFrozenThrough(out, 'the audit');
          const { audit, segment } = out;
          assert.equal(audit.monoMs, k);
          if (segment === null) {
            assert.deepEqual([audit.fromSlot, audit.toSlot, audit.expected, audit.seen, audit.coverageBps], [null, null, 0, 0, null]);
            assert.equal(audit.skipped, { no: 'page-short', unread: 'unread', feed: 'feed-unknown', down: 'stream-down' }[s.skip]);
            if (s.skip === 'no' && page.length > 0) {
              // nothing surely whole and new: the lowest slot it could start at is above the highest it could reach
              const newest = Number(page[0]?.slot ?? 0n);
              const oldest = Number(page.at(-1)?.slot ?? 0n);
              assert.ok(Math.min(feed - 160, newest) < Math.max(oldest, previousUpper === null ? -1 : Number(previousUpper)) + 1);
            }
            return;
          }
          assert.equal(s.skip, 'no');
          const { lowerSlot, upperSlot } = segment;
          assert.ok(lowerSlot <= upperSlot);
          assert.ok(upperSlot <= BigInt(feed) - 160n, 'nothing of the last 160 slots');
          assert.ok(upperSlot <= (page[0]?.slot ?? -1n), 'nothing above what the node lists');
          assert.equal(segment.monoMs, k);
          // whole: the entries are the chain's own transactions of these slots, however the page was cut
          const inside = chain.filter((t: Tx) => BigInt(t.slot) >= lowerSlot && BigInt(t.slot) <= upperSlot).map((t: Tx) => `${String(t.slot)}:${String(t.status === 'counted')}`);
          assert.deepEqual(segment.entries.map((e: AuditSegment['entries'][number]) => `${e.slot.toString()}:${String(e.seen)}`).sort(), inside.sort());
          // no overlap, and every hole told
          if (previousUpper !== null) {
            assert.ok(lowerSlot > previousUpper);
          }
          assert.equal(segment.holeBefore, previousUpper === null || lowerSlot !== previousUpper + 1n);
          // no slot given away: one lower would be the page's oldest or already audited, one higher the tail or unlisted
          assert.ok(lowerSlot - 1n === page.at(-1)?.slot || lowerSlot - 1n === previousUpper);
          assert.ok(upperSlot === BigInt(feed) - 160n || upperSlot === page[0]?.slot);
          const seen = inside.filter((x: string) => x.endsWith('true')).length;
          const enough = inside.length >= 50;
          assert.deepEqual(audit, {
            monoMs: k,
            fromSlot: lowerSlot,
            toSlot: upperSlot,
            expected: inside.length,
            seen,
            coverageBps: enough ? Math.floor((seen * 10_000) / inside.length) : null,
            skipped: enough ? null : 'page-short',
          });
          previousUpper = upperSlot;
        });
      }),
      RUNS,
    );
  });
});

// ---------------------------------------------------------------- windowCompleteness

const MINT: Address = mintOf(0);
const FROM = 2_000_000;
const TO = 2_001_000;
const W: Span = Object.freeze({ fromMono: FROM, toMono: TO, mint: MINT });

/** A time near the window's edges, or anywhere around it. */
const timeArb = fc.oneof(fc.constantFrom(FROM - 1, FROM, FROM + 1, TO - 1, TO, TO + 1), fc.integer({ min: FROM - 1_000, max: TO + 1_000 }));
const slotNear = fc.integer({ min: 18, max: 62 });
const gapArb: fc.Arbitrary<GapEvent> = fc
  .record({
    code: fc.oneof({ weight: 12, arbitrary: fc.constantFrom<GapCode[]>('seq-jump', 'shed', 'new-generation', 'stale-note') }, { weight: 1, arbitrary: fc.constantFrom<GapCode[]>(...GAP_CODES) }),
    a: timeArb,
    b: timeArb,
    open: fc.integer({ min: 0, max: 14 }),
    // mostly a few slots, sometimes any stretch
    slots: fc.oneof({ weight: 4, arbitrary: fc.tuple(slotNear, fc.nat({ max: 12 })).map(([lower, n]: [number, number]): [number, number] => [lower, lower + n]) }, { weight: 1, arbitrary: fc.tuple(slotNear, slotNear) }),
    unknown: fc.integer({ min: 0, max: 19 }),
    backwards: fc.integer({ min: 0, max: 14 }), // no such gap comes from the ledger (P121): never covered (R78)
    mint: fc.constantFrom(0, 1, null),
  })
  .map((g): GapEvent => {
    const ends = [Math.min(...g.slots), Math.max(...g.slots)] as const;
    const [first, last] = g.backwards === 0 ? [ends[1], ends[0]] : ends;
    return gapOf({
      code: g.code,
      from: Math.min(g.a, g.b),
      to: g.open === 0 ? null : Math.max(g.a, g.b),
      slots: [g.unknown === 0 ? null : first, g.unknown === 1 || g.open === 0 ? null : last],
      mint: g.code === 'mint-evicted' && g.mint !== null ? mintOf(g.mint) : null,
    });
  });
/** The ring's slot at the window's start (20 to 30) and end (30 to 60), rarely unknown. */
const ringArb: fc.Arbitrary<SlotRing> = fc
  .record({ a: fc.integer({ min: 20, max: 30 }), b: fc.integer({ min: 30, max: 60 }), unknown: fc.integer({ min: 0, max: 19 }) })
  .map((r) => ringOf([[FROM - 500, r.unknown === 0 ? null : r.a], [TO, r.unknown === 1 ? null : r.b]]));

/** Up to three segments from slot 15 on that touch or leave a hole, each with about the 100 entries a window needs, mostly seen. */
const segmentsArb: fc.Arbitrary<readonly AuditSegment[]> = fc
  .array(
    fc.record({
      hole: fc.constantFrom(0, 0, 0, 0, 0, 0, 0, 0, 1, 2),
      length: fc.integer({ min: 10, max: 60 }),
      entries: fc.constantFrom(0, 50, 99, 100, 101, 130, 200),
      misses: fc.constantFrom(0, 1, 3, 5, 6, 7, 10, 20),
      seed: fc.nat({ max: 65_535 }),
      age: fc.oneof({ weight: 9, arbitrary: fc.constantFrom(-5_000, 0, 60_000, AUDIT_KEEP - 1, AUDIT_KEEP) }, { weight: 1, arbitrary: fc.constant(AUDIT_KEEP + 1) }),
    }),
    { maxLength: 3 },
  )
  .map((parts) => {
    let next = 15;
    return parts.map((p, i: number): AuditSegment => {
      const lower = next + p.hole;
      const upper = lower + p.length - 1;
      next = upper + 1;
      let x = p.seed + 1;
      const entries = Array.from({ length: p.entries }, (_: unknown, k: number) => {
        x = (x * 48_271) % 2_147_483_647;
        return Object.freeze({ slot: SL(lower + (x % p.length)), seen: k >= p.misses });
      });
      return Object.freeze({ monoMs: TO - p.age, lowerSlot: SL(lower), upperSlot: SL(upper), holeBefore: i === 0 || p.hole > 0, entries: Object.freeze(entries) });
    });
  });
interface Case {
  readonly gaps: readonly GapEvent[];
  readonly pending: boolean;
  readonly ring: SlotRing;
  readonly segments: readonly AuditSegment[];
}
const caseArb: fc.Arbitrary<Case> = fc.record({ gaps: fc.array(gapArb, { maxLength: 3 }), pending: fc.integer({ min: 0, max: 14 }).map((n: number) => n === 0), ring: ringArb, segments: segmentsArb });
const ask = (c: Case): Answer => {
  const out: Answer = windowCompleteness(W, Object.freeze([...c.gaps]), c.pending, c.ring, Object.freeze([...c.segments]));
  assertFrozenThrough(out, 'the answer');
  return out;
};
const touchingOf = (c: Case): GapEvent[] => c.gaps.filter((g: GapEvent) => refTouches(g, W));
const freshOf = (c: Case): AuditSegment[] => c.segments.filter((s: AuditSegment) => TO - s.monoMs <= AUDIT_KEEP);
/** The audited entries of the window's slots. */
function counted(c: Case): { expected: number; seen: number } {
  const a = c.ring.watermarkAt(FROM);
  const b = c.ring.watermarkAt(TO);
  const inside = a === null || b === null ? [] : freshOf(c).flatMap((s: AuditSegment) => s.entries.filter((e: AuditSegment['entries'][number]) => e.slot >= a && e.slot <= b));
  return { expected: inside.length, seen: inside.filter((e: AuditSegment['entries'][number]) => e.seen).length };
}

describe('windowCompleteness: properties (s.20.9)', () => {
  it('the answer is the slow reference\'s', () => {
    fc.assert(
      fc.property(caseArb, (c: Case) => {
        assert.deepEqual(ask(c), refCompleteness(W, c.gaps, c.pending, c.ring, c.segments), textOf([c.gaps, c.segments]));
      }),
      { numRuns: 4_000 },
    );
  });

  it('gapFree implies complete and no gap in the window; complete without gapFree implies 100 entries or more, 9,500 bps or more, and every touching gap closed, soft and inside the audited slots', () => {
    fc.assert(
      fc.property(caseArb, (c: Case) => {
        const a = ask(c);
        const touching = touchingOf(c);
        if (a.gapFree) {
          assert.deepEqual([a.complete, a.why, touching.length, c.pending], [true, 'gap-free', 0, false]);
        }
        if (a.complete && !a.gapFree) {
          const { expected, seen } = counted(c);
          assert.equal(a.why, 'audited');
          assert.ok(expected >= 100 && seen * 10_000 >= 9_500 * expected && (a.coverageBps ?? 0) >= 9_500);
          assert.ok(!c.pending);
          for (const g of touching) {
            assert.ok(g.toMono !== null && !HARD_CODES.includes(g.code) && g.fromSlot !== null && g.toSlot !== null);
            assert.ok(g.fromSlot <= g.toSlot, 'an interval that runs backwards is covered by nothing (P121)');
            for (let s: bigint = g.fromSlot; s <= g.toSlot; s += 1n) {
              assert.ok(freshOf(c).some((x: AuditSegment) => x.lowerSlot <= s && s <= x.upperSlot), `slot ${s.toString()}`);
            }
          }
        }
        assert.equal(a.complete, a.why === 'gap-free' || a.why === 'audited');
        const judged = !c.pending && counted(c).expected >= 100;
        assert.equal(a.coverageBps !== null, a.why === 'audited' || a.why === 'coverage-low' || (a.why === 'gap-free' && judged));
        if (a.complete && a.coverageBps !== null) {
          assert.ok(a.coverageBps >= 9_500, 'gap or no gap (P141)');
        }
      }),
      { numRuns: 4_000 },
    );
  });

  it('one gap more, of any kind, or a leg pending, never turns incomplete into complete, nor not gap-free into gap-free; one gap less never turns complete into incomplete', () => {
    fc.assert(
      fc.property(caseArb, gapArb, fc.constantFrom(...HARD_CODES), fc.nat(), (c: Case, extra: GapEvent, hard: GapCode, pick: number) => {        const before = ask(c);
        for (const more of [extra, gapOf({ code: hard, from: FROM, to: TO, slots: [30, 31], mint: hard === 'mint-evicted' ? MINT : null })]) {
          const after = ask({ ...c, gaps: [...c.gaps, more] });
          assert.ok(before.complete || !after.complete);
          assert.ok(before.gapFree || !after.gapFree);
        }
        assert.equal(ask({ ...c, gaps: [...c.gaps, gapOf({ code: hard, from: FROM, to: TO, mint: hard === 'mint-evicted' ? MINT : null })] }).complete, false);
        assert.equal(ask({ ...c, pending: true }).complete, false);
        if (c.gaps.length > 0) {
          const less = c.gaps.filter((_: GapEvent, i: number) => i !== pick % c.gaps.length);
          assert.ok(!before.complete || ask({ ...c, gaps: less }).complete);
        }
      }),
      { numRuns: 2_000 },
    );
  });

  it('P141: a window with no gap is never complete where the same entries refuse one with an excusable gap for its coverage, and names the same coverage', () => {
    const kinds = new Set<string>();
    fc.assert(
      fc.property(caseArb, (c: Case) => {
        const a = c.ring.watermarkAt(FROM);
        const b = c.ring.watermarkAt(TO);
        const clean = ask({ ...c, pending: false, gaps: [] });
        assert.equal(clean.gapFree, clean.complete, 'no gap: gap-free is all there is');
        if (a === null || b === null) {
          assert.deepEqual(clean, { complete: false, gapFree: false, coverageBps: null, why: 'slot-unknown' });
          return;
        }
        // a loss gap at any slot the audits hold is excused by them, so only the entries are left to judge
        const held = freshOf(c)[0];
        const gapped = held === undefined ? null : ask({ ...c, pending: false, gaps: [gapOf({ from: FROM, to: FROM + 1, slots: [held.lowerSlot, held.lowerSlot] })] });
        kinds.add(`${clean.why} ${String(clean.coverageBps !== null)} ${String(gapped?.why)}`);
        if (gapped?.why === 'coverage-low') {
          assert.deepEqual(clean, gapped);
        }
        if (gapped?.why === 'audited') {
          assert.deepEqual(clean, { ...gapped, gapFree: true, why: 'gap-free' });
        }
        if (gapped === null || gapped.why === 'too-few') {
          assert.deepEqual(clean, { complete: true, gapFree: true, coverageBps: null, why: 'gap-free' });
        }
      }),
      { numRuns: 3_000 },
    );
    assert.deepEqual([...kinds].filter((k: string) => !k.endsWith('undefined') && !k.endsWith('null')).sort(), ['coverage-low true coverage-low', 'gap-free false too-few', 'gap-free true audited'], 'each answer was seen');
  });

  it('P141: the answer never gets better when an entry turns unseen, with or without a gap', () => {
    fc.assert(
      fc.property(caseArb, fc.boolean(), fc.nat(), fc.nat(), (c: Case, gaps: boolean, pick: number, at: number) => {
        const one = gaps ? c : { ...c, gaps: [] };
        const full = c.segments.filter((s: AuditSegment) => s.entries.some((e: AuditSegment['entries'][number]) => e.seen));
        fc.pre(full.length > 0);
        const target = full[pick % full.length] as AuditSegment;
        const seen = target.entries.flatMap((e: AuditSegment['entries'][number], i: number) => (e.seen ? [i] : []));
        const k = seen[at % seen.length] as number;
        const worse: AuditSegment = { ...target, entries: target.entries.map((e: AuditSegment['entries'][number], i: number) => (i === k ? { ...e, seen: false } : e)) };
        const before = ask(one);
        const after = ask({ ...one, segments: c.segments.map((s: AuditSegment) => (s === target ? worse : s)) });
        assert.ok(before.complete || !after.complete);
        assert.ok(before.gapFree || !after.gapFree);
        assert.ok((after.coverageBps ?? 0) <= (before.coverageBps ?? 0), 'nor the coverage it names');
        assert.equal(after.coverageBps === null, before.coverageBps === null);
      }),
      { numRuns: 3_000 },
    );
  });

  it('one unseen entry more, once the window has its 100, never turns incomplete into complete, nor not gap-free into gap-free; a segment less makes no window gap-free that has a gap, a waiting leg or an unknown slot (reading R77; P141)', () => {
    fc.assert(
      fc.property(caseArb, fc.nat(), fc.nat({ max: 39 }), (c: Case, pick: number, at: number) => {
        fc.pre(c.segments.length > 0);
        const k = pick % c.segments.length;
        const target = c.segments[k] as AuditSegment;
        const span: bigint = BigInt(target.upperSlot) - BigInt(target.lowerSlot) + 1n;
        const worse: AuditSegment = { ...target, entries: [...target.entries, { slot: (target.lowerSlot + (BigInt(at) % span)) as Slot, seen: false }] };
        const before = ask(c);
        const after = ask({ ...c, segments: c.segments.map((s: AuditSegment, i: number) => (i === k ? worse : s)) });
        if (before.why !== 'too-few') {
          assert.ok(before.complete || !after.complete);
        }
        assert.ok(before.gapFree || !after.gapFree);
        const without = ask({ ...c, segments: c.segments.filter((_: AuditSegment, i: number) => i !== k) });
        assert.ok(!without.gapFree || before.gapFree || before.why === 'coverage-low', 'only what a coverage refused can be gap-free with less audited (step 4)');
        assert.ok(!without.gapFree || (touchingOf(c).length === 0 && !c.pending));
      }),
      { numRuns: 2_000 },
    );
    // the exception at the minimum, as steps 7 and 8 are written
    const loss = gapOf({ from: FROM, to: FROM + 1, slots: [20, 40] });
    const seg = (unseen: number): AuditSegment => ({ monoMs: TO, lowerSlot: SL(20), upperSlot: SL(60), holeBefore: true, entries: [...Array.from({ length: 99 }, () => ({ slot: SL(30), seen: true })), ...Array.from({ length: unseen }, () => ({ slot: SL(30), seen: false }))] });
    const ring = ringOf([[FROM, 20], [TO, 60]]);
    assert.equal(ask({ gaps: [loss], pending: false, ring, segments: [seg(0)] }).why, 'too-few');
    assert.deepEqual(ask({ gaps: [loss], pending: false, ring, segments: [seg(1)] }), { complete: true, gapFree: false, coverageBps: 9_900, why: 'audited' });
  });

  it('the order of gaps and segments changes nothing', () => {
    fc.assert(
      fc.property(
        caseArb.chain((c: Case) => fc.tuple(fc.constant(c), fc.shuffledSubarray([...c.gaps], { minLength: c.gaps.length }), fc.shuffledSubarray([...c.segments], { minLength: c.segments.length }))),
        ([c, gaps, segments]: [Case, GapEvent[], AuditSegment[]]) => {
          assert.deepEqual(ask({ ...c, gaps, segments }), ask(c));
        },
      ),
      RUNS,
    );
  });
});
