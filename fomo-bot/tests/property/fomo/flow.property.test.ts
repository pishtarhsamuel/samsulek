// Property tests of fomo/flow.ts (step 3g-5, PHASE3_DESIGN s.20.8, s.20.9, s.20.12; s.20.19). Written before the code
// (D14). fast-check prints the seed and the shrunk case on failure. Over random legs (four mints, a few users, sizes and
// slots that often repeat, times on and around every window's edges), gaps, rings, audits and waiting legs:
// - every snapshot is the slow reference's (flow-window-fixtures.ts refSnapshot: s.20.8 and s.20.9 in the plainest way),
//   and mints(), tagCount() and sharedSuspects() are counted from the same legs;
// - the same whatever the order of add, of the gaps and of the segments; a leg released up to 60 s late, with a tick
//   every few seconds, gives the snapshot of the legs in order;
// - an open gap that closes counts as the closed one alone;
// - time only ever takes tags away once legs stop: at 910,000 ms and 1 ms after the last leg none is left (D13);
// - every output is frozen through, and neither a snapshot nor its minute record holds a tag.
// Changed for review R4 part 1 (s.21.20), before its code: random left-out legs beside the others, at any time and in any
// order (P149), the evidence's audit coverage, and P141's answers through the reference.
// Changed for review R4 part 2 (s.21.21, P152), before its code: two closed holes of one coin are one in the reference (R373,
// joinHoles). The limit of 200 gaps a code is not reached here: flow-gaps.property.test.ts. And the worlds that are compared with
// the reference hold no two gaps of one code that touch: the book makes those one, with the slots of both, since 3g-5
// (flow.test.ts tests it), while the reference judges each apart. That was a rare false alarm.
// The mint cap (2,000) and the leg cap (20,000) are not reached here: tests/unit/fomo/flow.test.ts fills a book.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Tag } from '../../../src/core/tags.ts';
import type { Bps } from '../../../src/core/units.ts';
import type { AuditSegment } from '../../../src/fomo/audit.ts';
import { createFlowBook, minuteRecordOf } from '../../../src/fomo/flow.ts';
import type { FlowBook, FlowLeg, FlowWindow, LeftOut, SnapshotContext } from '../../../src/fomo/flow.ts';
import type { GapCode, GapEvent, SlotRing } from '../../../src/ingest/gaps.ts';
import {
  GAP_CODES,
  LIFE,
  LOSS_CODES,
  MIN,
  SETTLE,
  SL,
  assertFrozenThrough,
  context,
  gapOf,
  inOrder,
  joinHoles,
  leg,
  mintOf,
  outOf,
  refSnapshot,
  steadySlot,
  textOf,
  userTag,
} from '../../unit/fomo/flow-window-fixtures.ts';

const NOW = 3_000_000;
const E = NOW - SETTLE;
const MINTS = 4;
const USERS = 6;

// ---------------------------------------------------------------- random worlds

const EDGES = [NOW, E, E - MIN, E - 5 * MIN, E - 6 * MIN, E - 15 * MIN, NOW - LIFE];
/** Any time up to now, often within 1 ms of an edge. */
const timeArb = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: E - 6 * MIN, max: E }) },
  { weight: 2, arbitrary: fc.integer({ min: NOW - LIFE - 20_000, max: NOW }) },
  { weight: 2, arbitrary: fc.tuple(fc.constantFrom(...EDGES), fc.constantFrom(-1, 0, 1)).map(([t, d]: [number, number]) => Math.min(NOW, t + d)) },
);
const legArb: fc.Arbitrary<FlowLeg> = fc
  .record({
    mint: fc.constantFrom(0, 0, 0, 1, 2, 3),
    at: timeArb,
    slot: fc.integer({ min: 1, max: 12 }),
    side: fc.constantFrom<('buy' | 'sell')[]>('buy', 'buy', 'buy', 'sell'),
    user: fc.oneof({ weight: 5, arbitrary: fc.nat({ max: USERS - 1 }) }, { weight: 1, arbitrary: fc.constant(null) }),
    quote: fc.constantFrom<('sol' | 'other')[]>('sol', 'sol', 'sol', 'other'),
    lamports: fc.oneof(fc.constantFrom(0n, 1n, 2n, 3n, 7n, 100n), fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })),
    late: fc.constantFrom(false, false, false, true),
    venue: fc.constantFrom<('pump-curve' | 'pumpswap')[]>('pump-curve', 'pumpswap'),
  })
  .map((s): FlowLeg => leg({ ...s, lamports: s.quote === 'sol' ? s.lamports : null }));

const outArb: fc.Arbitrary<LeftOut> = fc.record({ mint: fc.constantFrom(0, 0, 0, 1, 2, 3), at: timeArb, why: fc.constantFrom<LeftOut['why'][]>('unsized', 'other') }).map((o) => outOf(o.at, o.why, o.mint));
const outsArb = fc.array(outArb, { maxLength: 12 });

const RING_START = fc.constantFrom(0, 0, 0, 0, 0, E - 15 * MIN, E - 15 * MIN + 1, E - 6 * MIN, E - 6 * MIN + 1, E - 30_000);
/** One slot per 400 ms, unknown before its start and (sometimes) for one stretch. */
const ringArb: fc.Arbitrary<SlotRing> = fc.record({ start: RING_START, blind: fc.option(timeArb, { freq: 6 }) }).map(
  (r): SlotRing =>
    Object.freeze({
      watermarkAt: (monoMs: number) => (monoMs < r.start || (r.blind !== null && monoMs >= r.blind && monoMs < r.blind + 5_000) ? null : SL(steadySlot(monoMs))),
    }),
);
/** Mostly the loss gaps a flaky link gives, some hard, some of another mint. */
const gapSpecArb = fc.record({
  code: fc.oneof({ weight: 12, arbitrary: fc.constantFrom<GapCode[]>(...LOSS_CODES) }, { weight: 1, arbitrary: fc.constantFrom<GapCode[]>(...GAP_CODES) }),
  from: timeArb,
  length: fc.oneof(fc.constantFrom(0, 250, 10_000), fc.integer({ min: 0, max: 40_000 })),
  mint: fc.nat({ max: MINTS }),
  blind: fc.integer({ min: 0, max: 24 }),
});
type GapSpecIn = { readonly code: GapCode; readonly from: number; readonly length: number; readonly mint: number; readonly blind: number };
const closedOf = (g: GapSpecIn): GapEvent =>
  gapOf({
    code: g.code,
    from: g.from,
    to: g.from + g.length,
    slots: g.blind === 0 ? [null, null] : [steadySlot(g.from) - 150n, steadySlot(g.from + g.length) + 150n],
    mint: g.code === 'mint-evicted' ? mintOf(g.mint) : null,
  });
const gapArb: fc.Arbitrary<GapEvent> = gapSpecArb.map(closedOf);

/** An audit every 2 minutes, each from the last one's upper slot to 10 slots under the feed, about 4 entries a second, some lost; sometimes one is missing (a hole). */
const auditsArb: fc.Arbitrary<readonly AuditSegment[]> = fc
  .array(fc.record({ missing: fc.integer({ min: 0, max: 14 }), entries: fc.constantFrom(40, 300, 480), lost: fc.constantFrom(0, 0, 5, 25, 49, 50, 51, 100), seed: fc.nat({ max: 0xffff }) }), { minLength: 12, maxLength: 12 })
  .map((audits) => {
    const out: AuditSegment[] = [];
    let previous = steadySlot(NOW - 13 * 120_000) - 10n;
    let hole = true;
    audits.forEach((a, i: number) => {
      const at = NOW - (11 - i) * 120_000 - 3_000;
      const upper = steadySlot(at) - 10n;
      if (a.missing === 0) {
        previous = upper; // the page was cut above the slots since the last audit
        hole = true;
        return;
      }
      const lower = previous + 1n;
      const span = Number(upper - lower) + 1;
      let x = a.seed + 1;
      const entries = Array.from({ length: a.entries }, () => {
        x = (x * 48_271) % 2_147_483_647;
        return Object.freeze({ slot: SL(lower + BigInt(x % span)), seen: Math.floor(x / 1_024) % 1_000 >= a.lost });
      });
      out.push(Object.freeze({ monoMs: at, lowerSlot: SL(lower), upperSlot: SL(upper), holeBefore: hole, entries: Object.freeze(entries) }));
      previous = upper;
      hole = false;
    });
    return Object.freeze(out);
  });
const contextArb: fc.Arbitrary<SnapshotContext> = fc
  .record({
    ring: ringArb,
    segments: auditsArb,
    pendingSince: fc.oneof({ weight: 8, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(E - 1, E, E - MIN) }, { weight: 1, arbitrary: timeArb }),
    firstSeenMono: fc.option(timeArb),
    evidence: fc.record({ fomoSignalOpen: fc.boolean(), baselineReady: fc.boolean(), auditAgeMs: fc.option(fc.nat({ max: 900_000 })), auditCoverageBps: fc.option(fc.integer({ min: 0, max: 10_000 }).map((n) => n as Bps)) }),
  })
  .map((c) => context(c));
const legsArb = fc.array(legArb, { maxLength: 40 });
/** Would the book make these two one? (A coin's own holes are joined in the reference, joinHoles.) */
const meet = (a: GapEvent, b: GapEvent): boolean => a.code === b.code && a.code !== 'mint-evicted' && a.fromMono <= (b.toMono ?? 0) && b.fromMono <= (a.toMono ?? 0);
const gapsArb = fc.array(gapArb, { maxLength: 3 }).map((gaps): GapEvent[] => gaps.filter((g: GapEvent, i: number) => !gaps.slice(0, i).some((o: GapEvent) => meet(o, g))));
const shuffled = <T>(xs: readonly T[]): fc.Arbitrary<T[]> => fc.shuffledSubarray([...xs], { minLength: xs.length });

function bookOf(legs: readonly FlowLeg[], gaps: readonly GapEvent[] = [], outs: readonly LeftOut[] = []): FlowBook {
  const book = createFlowBook();
  for (const l of legs) {
    book.add(l);
  }
  for (const l of outs) {
    book.leftOut(l);
  }
  for (const g of gaps) {
    book.gap(g);
  }
  return book;
}
const all = (book: FlowBook, now: number, c: SnapshotContext): unknown[] => Array.from({ length: MINTS }, (_: unknown, m: number) => inOrder(book.snapshot(mintOf(m), now, c)));
const refAll = (legs: readonly FlowLeg[], gaps: readonly GapEvent[], now: number, c: SnapshotContext, outs: readonly LeftOut[] = []): unknown[] => Array.from({ length: MINTS }, (_: unknown, m: number) => refSnapshot(legs, joinHoles(gaps), mintOf(m), now, c, outs));
const held = (legs: readonly FlowLeg[], now: number): FlowLeg[] => legs.filter((l: FlowLeg) => now - l.monoMs <= LIFE);

describe('the flow book: properties (s.20.8, s.20.9)', () => {
  it('every snapshot is the slow reference\'s, before the first expire and after it; mints() and tagCount() count the legs held', () => {
    fc.assert(
      fc.property(legsArb, gapsArb, contextArb, outsArb, (legs: readonly FlowLeg[], gaps: readonly GapEvent[], c: SnapshotContext, outs: readonly LeftOut[]) => {
        const book = bookOf(legs, gaps, outs);
        const expected = refAll(legs, gaps, NOW, c, outs);
        assert.deepEqual(all(book, NOW, c), expected, 'expire never called: a leg past its life is not held (P114)');
        book.expire(NOW);
        assert.deepEqual(all(book, NOW, c), expected);
        const left = held(legs, NOW);
        assert.deepEqual([...book.mints()].sort(), [...new Set(left.map((l: FlowLeg) => l.mint))].sort());
        assert.equal(book.tagCount(), new Set(left.map((l: FlowLeg) => l.userTag).filter((t: Tag | null) => t !== null)).size);
      }),
      { numRuns: 1_000 },
    );
  });

  it('sharedSuspects() is the number of users with 100 legs or more in the last 15 minutes', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ user: fc.constantFrom(0, 1, 2, null), n: fc.constantFrom(1, 30, 49, 50, 51, 99, 100), at: fc.constantFrom(NOW - 900_001, NOW - 900_000, NOW - 5_000, NOW - 1, NOW), mint: fc.nat({ max: MINTS - 1 }) }), { maxLength: 8 }), (groups) => {
        const legs = groups.flatMap((g) => Array.from({ length: g.n }, () => leg({ user: g.user, at: g.at, mint: g.mint })));
        const perUser = [0, 1, 2].map((u: number) => legs.filter((l: FlowLeg) => l.userTag === userTag(u) && l.monoMs >= NOW - 900_000 && l.monoMs < NOW).length);
        assert.equal(bookOf(legs).sharedSuspects(NOW), perUser.filter((n: number) => n >= 100).length);
      }),
      { numRuns: 200 },
    );
  });

  it('the order of add, of the gaps, of the segments and of the two together changes nothing', () => {
    const worldArb = fc.tuple(legsArb, gapsArb, contextArb, outsArb).chain(([legs, gaps, c, outs]: [FlowLeg[], GapEvent[], SnapshotContext, LeftOut[]]) =>
      fc.tuple(fc.constant({ legs, gaps, c, outs }), shuffled<FlowLeg | LeftOut>([...legs, ...outs]), shuffled(gaps), shuffled(c.segments), fc.boolean()),
    );
    fc.assert(
      fc.property(worldArb, ([w, mixed, gaps, segments, gapsFirst]) => {
        const byTime = (a: { readonly monoMs: number }, b: { readonly monoMs: number }): number => a.monoMs - b.monoMs;
        const book = createFlowBook();
        if (gapsFirst) {
          gaps.forEach((g: GapEvent) => book.gap(g));
        }
        mixed.forEach((l: FlowLeg | LeftOut) => ('why' in l ? book.leftOut(l) : book.add(l)));
        if (!gapsFirst) {
          gaps.forEach((g: GapEvent) => book.gap(g));
        }
        assert.deepEqual(all(book, NOW, { ...w.c, segments }), all(bookOf([...w.legs].sort(byTime), w.gaps, [...w.outs].sort(byTime)), NOW, w.c));
      }),
      { numRuns: 400 },
    );
  });

  it('legs released up to 60 s late, gaps told as they end and a tick every few seconds: at every tick the snapshots are the reference\'s over the legs and gaps come so far', () => {
    const lateLegs = fc.array(fc.tuple(legArb, fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 60_000 }))), { maxLength: 30 });
    fc.assert(
      fc.property(lateLegs, gapsArb, contextArb, fc.integer({ min: 40_000, max: 200_000 }), outsArb, fc.integer({ min: 0, max: 60_000 }), (pairs, gaps, c, every: number, outs, wait: number) => {
        const outsBy = outs.map((l: LeftOut, i: number) => ({ l, at: l.monoMs + (i % 2 === 0 ? 0 : wait) }));
        const legsBy = pairs.map(([l, delay]: [FlowLeg, number]) => ({ l, at: l.monoMs + delay }));
        const book = createFlowBook();
        let done = Number.NEGATIVE_INFINITY;
        /** The gaps told so far; a coin's holes are one, but a hole that had left at a tick is none that a later one can widen. */
        let told: readonly GapEvent[] = [];
        for (let now = NOW - LIFE - 20_000; now <= NOW + 200_000; now += every) {
          for (const x of legsBy.filter((y) => y.at > done && y.at <= now).sort((a, b) => a.at - b.at)) {
            book.add(x.l);
          }
          for (const x of outsBy.filter((y) => y.at > done && y.at <= now)) {
            book.leftOut(x.l);
          }
          for (const g of gaps.filter((y: GapEvent) => (y.toMono ?? 0) > done && (y.toMono ?? 0) <= now)) {
            book.gap(g);
            told = joinHoles([...told, g]);
          }
          book.expire(now);
          told = told.filter((g: GapEvent) => g.code !== 'mint-evicted' || (g.toMono ?? now) >= now - LIFE);
          done = now;
          const come = legsBy.filter((y) => y.at <= now).map((y) => y.l);
          assert.deepEqual(all(book, now, c), refAll(come, told, now, c, outsBy.filter((y) => y.at <= now).map((y) => y.l)));
          assert.equal(book.tagCount(), new Set(held(come, now).map((l: FlowLeg) => l.userTag).filter((t: Tag | null) => t !== null)).size);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('a gap told open counts as open; told closed, it counts as if it had only ever come closed', () => {
    fc.assert(
      fc.property(legsArb, gapsArb, gapSpecArb, contextArb, (legs, gaps, spec: GapSpecIn, c) => {
        const closed = closedOf(spec);
        fc.pre(!gaps.some((g: GapEvent) => (g.code === closed.code && g.fromMono === closed.fromMono) || meet(g, closed)));
        const open: GapEvent = { ...closed, toMono: null, toSlot: null };
        const book = bookOf(legs, [open, ...gaps]);
        assert.deepEqual(all(book, NOW, c), refAll(legs, [open, ...gaps], NOW, c));
        book.gap(closed);
        assert.deepEqual(all(book, NOW, c), refAll(legs, [closed, ...gaps], NOW, c));
      }),
      { numRuns: 400 },
    );
  });

  it('a gap more never turns a window complete, nor a waiting leg; the strict answer implies the other; an acceleration only over two complete spans', () => {
    fc.assert(
      fc.property(legsArb, gapsArb, gapArb, contextArb, timeArb, (legs, gaps, extra: GapEvent, c, since: number) => {
        fc.pre(legs.some((l: FlowLeg) => l.mint === mintOf(0) && NOW - l.monoMs <= LIFE));
        const book = bookOf(legs, gaps);
        const before = book.snapshot(mintOf(0), NOW, c);
        const waiting = book.snapshot(mintOf(0), NOW, { ...c, pendingSince: Math.min(since, c.pendingSince ?? NOW) });
        book.gap(extra);
        const after = book.snapshot(mintOf(0), NOW, c);
        assert.ok(before !== null && waiting !== null && after !== null);
        for (const s of [before, waiting, after]) {
          for (const [i, w] of s.windows.entries()) {
            assert.ok(w.complete || !w.gapFree);
            assert.ok(before.windows[i]?.complete === true || !w.complete);
            assert.ok(before.windows[i]?.gapFree === true || !w.gapFree);
          }
          assert.ok(s.accelerationBps === null || s.windows[0]?.complete === true);
          assert.ok(before.accelerationBps !== null || s.accelerationBps === null);
        }
        assert.deepEqual(after.windows.map((w: FlowWindow) => [w.legs, w.buyLamports]), before.windows.map((w: FlowWindow) => [w.legs, w.buyLamports]), 'a gap changes no count');
      }),
      { numRuns: 400 },
    );
  });

  it('D13: with no new leg, tags only leave, and 910,000 ms and 1 ms after the last one none is left; no snapshot and no minute record holds one; every output is frozen through', () => {
    fc.assert(
      fc.property(legsArb, gapsArb, contextArb, fc.array(fc.integer({ min: 1, max: 200_000 }), { minLength: 1, maxLength: 8 }), outsArb, (legs, gaps, c, steps: readonly number[], outs) => {
        const book = bookOf(legs, gaps, outs);
        const tags = Array.from({ length: USERS }, (_: unknown, u: number) => userTag(u));
        let now = NOW;
        let last = Number.POSITIVE_INFINITY;
        for (const step of [0, ...steps]) {
          now += step;
          book.expire(now);
          assert.ok(book.tagCount() <= last);
          last = book.tagCount();
          assertFrozenThrough(book.mints(), 'mints()');
          for (const mint of book.mints()) {
            const s = book.snapshot(mint, now, c);
            assert.ok(s !== null, 'a mint in mints() has a leg');
            assertFrozenThrough(s, 'the snapshot');
            const r = minuteRecordOf(s);
            assertFrozenThrough(r, 'the record');
            assertNoAddress(r, [mint], 'minute-record');
            const text = textOf([s, r]);
            assert.ok(tags.every((t: Tag) => !text.includes(t)));
          }
        }
        const end = Math.max(NOW, ...legs.map((l: FlowLeg) => l.monoMs)) + LIFE + 1;
        book.expire(end);
        assert.deepEqual([book.tagCount(), book.mints().length, book.sharedSuspects(end)], [0, 0, 0]);
      }),
      { numRuns: 200 },
    );
  });
});
