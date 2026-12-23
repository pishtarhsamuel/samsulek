// Property tests of the flow book's limit of gaps (fomo/flow.ts, review R4 part 2; PHASE3_DESIGN s.21.21, P152). Written before
// the code (D14). fast-check prints the seed and the shrunk case on failure. The reference is refSnapshot
// (flow-window-fixtures.ts): it holds every gap ever told, one by one, and knows no limit.
// - at most 200 closed gaps a code, whatever else comes (open ones, ones that close, coins' own holes, waiting legs, audits with
//   holes, unknown slots), told in any order: every snapshot is the reference's;
// - more of them, told as they end: every snapshot is the reference's over the list in which all but the newest 199 of a code are
//   one gap, from the first's start to the last's end, with the lowest and the highest slot (null when one is);
// - any gaps, in any order, over a run with an expire at every tick or none: no window is complete, or gap-free, where the
//   reference's is not, no acceleration is given where it gives none, `gaps` holds every code of it, and no count changes.
// Readings R370 to R373 are in tests/unit/fomo/flow-gaps.test.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Slot } from '../../../src/core/solana.ts';
import type { AuditSegment } from '../../../src/fomo/audit.ts';
import { createFlowBook } from '../../../src/fomo/flow.ts';
import type { CrowdFlowSnapshot, FlowBook, FlowLeg, FlowWindow, SnapshotContext } from '../../../src/fomo/flow.ts';
import type { GapCode, GapEvent } from '../../../src/ingest/gaps.ts';
import { GAP_CODES, HARD_CODES, LIFE, LOSS_CODES, MIN, SETTLE, SL, assertFrozenThrough, context, gapOf, inOrder, leg, mintOf, refSnapshot, steadySlot } from '../../unit/fomo/flow-window-fixtures.ts';

const NOW = 3_000_000;
const E = NOW - SETTLE;
const MINTS = 3;
const KEPT = 200;

/** Every coin trades now and then, so each of its windows and both spans of its acceleration say something. */
const LEGS: readonly FlowLeg[] = Array.from({ length: MINTS }, (_v, mint) => [E - 1, E - 50_000, E - 70_000, E - 200_000, E - 300_000, E - 400_000].map((at, i) => leg({ mint, at, user: i }))).flat();

// ---------------------------------------------------------------- random worlds

interface Burst {
  readonly code: GapCode;
  /** How many before the pause, and how many after it. */
  readonly n: readonly [number, number];
  /** The last one before the pause ends so long before the 1-minute window; the first one after it starts so long after its end. */
  readonly rim: readonly [number, number];
  readonly every: number;
  readonly length: number;
  /** Every `blind`-th gap has no slot (0: none). */
  readonly blind: number;
}
/** A run of gaps of one code, none touching another, with a pause around the last minute. */
function burst(b: Burst): readonly GapEvent[] {
  const at = (from: number, to: number, i: number): GapEvent => gapOf({ code: b.code, from, to, slots: b.blind > 0 && i % b.blind === 0 ? [null, null] : [steadySlot(from) - 2n, steadySlot(to) + 2n] });
  const [n, m] = b.n;
  const before = Array.from({ length: n }, (_v, i) => {
    const to = E - MIN - b.rim[0] - (n - 1 - i) * b.every;
    return at(to - b.length, to, i + 1);
  });
  const after = Array.from({ length: m }, (_v, i) => at(E + b.rim[1] + i * 44, E + b.rim[1] + i * 44 + 20, n + i + 1));
  return [...before, ...after];
}
const burstArb = (n: fc.Arbitrary<readonly [number, number]>): fc.Arbitrary<Burst> =>
  fc
    .record({
      code: fc.oneof({ weight: 8, arbitrary: fc.constantFrom<GapCode[]>(...LOSS_CODES) }, { weight: 1, arbitrary: fc.constantFrom<GapCode[]>(...HARD_CODES.filter((c) => c !== 'mint-evicted')) }),
      n,
      rim: fc.tuple(fc.constantFrom(-1, 0, 1, 1, 1, 5_000), fc.constantFrom(-1, 0, 0, 0, 1, 1_000)),
      every: fc.integer({ min: 300, max: 3_900 }),
      length: fc.integer({ min: 0, max: 299 }),
      blind: fc.constantFrom(0, 0, 0, 0, 0, 50, 199, 200, 201),
    });
const byCode = (n: fc.Arbitrary<readonly [number, number]>, most: number): fc.Arbitrary<readonly Burst[]> => fc.uniqueArray(burstArb(n), { selector: (b: Burst) => b.code, minLength: 1, maxLength: most });
/** At most 200 in all, often exactly so many. */
const within = fc.oneof(
  fc.integer({ min: 0, max: KEPT }).map((n) => [n, KEPT - n] as const),
  fc.tuple(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 60 })),
);
/** Around the limit, with the two that become one often on both sides of the pause. */
const beyond = fc.oneof(
  { weight: 3, arbitrary: fc.tuple(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 197, max: 203 })) },
  { weight: 1, arbitrary: fc.tuple(fc.integer({ min: 100, max: 210 }), fc.integer({ min: 0, max: 210 })) },
);

const auditArb: fc.Arbitrary<readonly AuditSegment[]> = fc
  .record({ from: fc.constantFrom(NOW - 1_100_000, NOW - 1_100_000, NOW - 1_100_000, E - 300_000), hole: fc.option(fc.integer({ min: -400, max: 400 }), { nil: null }), lost: fc.constantFrom(0, 0, 0, 20, 60), none: fc.integer({ min: 0, max: 9 }) })
  .map((a) => {
    if (a.none === 0) {
      return Object.freeze([]);
    }
    const [lower, upper] = [steadySlot(a.from), steadySlot(NOW) + 20n];
    const cut = a.hole === null ? null : steadySlot(E - MIN) + BigInt(a.hole);
    const parts: readonly (readonly [bigint, bigint])[] = cut === null || cut <= lower + 3n || cut >= upper - 3n ? [[lower, upper]] : [[lower, cut - 3n], [cut + 3n, upper]];
    return Object.freeze(
      parts.map(([from, to], i): AuditSegment => {
        const slots: Slot[] = [];
        for (let s = from; s <= to; s += 1n) {
          slots.push(SL(s));
        }
        return Object.freeze({ monoMs: NOW - 1_000, lowerSlot: SL(from), upperSlot: SL(to), holeBefore: i === 0 || cut !== null, entries: Object.freeze(slots.map((slot, k) => Object.freeze({ slot, seen: (k * 7_919) % 1_000 >= a.lost }))) });
      }),
    );
  });
const contextArb: fc.Arbitrary<SnapshotContext> = fc
  .record({ segments: auditArb, pendingSince: fc.oneof({ weight: 8, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(E - 1, E) }) })
  .map((c) => context(c));
/** One hole of coin 1 or 2, often at an edge of a window. */
const holeArb = fc
  .record({ mint: fc.constantFrom(1, 2), to: fc.constantFrom(E - 15 * MIN, E - 6 * MIN, E - 5 * MIN, E - MIN, E, E + 100), by: fc.constantFrom(-1, 0, 1), length: fc.constantFrom(0, 1, 50_000) })
  .map((h) => gapOf({ code: 'mint-evicted', from: h.to + h.by - h.length, to: h.to + h.by, mint: mintOf(h.mint) }));
const holesArb = fc.uniqueArray(holeArb, { selector: (g: GapEvent) => g.mint, maxLength: 2 });
/** Open gaps of codes that the bursts do not have to have; half of them close again. */
const openArb = fc.array(fc.record({ code: fc.constantFrom<GapCode[]>('logs-missing', 'stream-down', 'seq-jump'), from: fc.constantFrom(NOW - 5, NOW - 3, E + 1, E, E - 1, E - 5 * MIN) }), { maxLength: 2 });

function bookOf(gaps: readonly GapEvent[]): FlowBook {
  const book = createFlowBook();
  for (const l of LEGS) {
    book.add(l);
  }
  for (const g of gaps) {
    book.gap(g);
  }
  return book;
}
const asked = (book: FlowBook, now: number, c: SnapshotContext): (CrowdFlowSnapshot | null)[] =>
  Array.from({ length: MINTS }, (_v, m) => {
    const s = book.snapshot(mintOf(m), now, c);
    assertFrozenThrough(s, 'the snapshot');
    return inOrder(s);
  });
const reference = (gaps: readonly GapEvent[], now: number, c: SnapshotContext, legs = LEGS): (CrowdFlowSnapshot | null)[] => Array.from({ length: MINTS }, (_v, m) => refSnapshot(legs, gaps, mintOf(m), now, c));

/** The list the text describes for gaps told as they end: per code, all but the newest 199 are one when there are more than 200. */
function limited(gaps: readonly GapEvent[]): readonly GapEvent[] {
  const out: GapEvent[] = [];
  for (const code of new Set(gaps.map((g) => g.code))) {
    const list = gaps.filter((g) => g.code === code);
    if (list.length <= KEPT) {
      out.push(...list);
      continue;
    }
    const one = list.slice(0, list.length - KEPT + 1);
    const end = (pick: (g: GapEvent) => Slot | null, better: (a: Slot, b: Slot) => boolean): Slot | null => one.map(pick).reduce((a, b) => (a === null || b === null ? null : better(b, a) ? b : a));
    out.push(
      gapOf({ code, from: one[0]?.fromMono ?? 0, to: one.at(-1)?.toMono ?? 0, count: one.length, slots: [end((g) => g.fromSlot, (a, b) => a < b), end((g) => g.toSlot, (a, b) => a > b)] }),
      ...list.slice(list.length - KEPT + 1),
    );
  }
  return out;
}

const shuffled = <T>(xs: readonly T[]): fc.Arbitrary<T[]> => fc.shuffledSubarray([...xs], { minLength: xs.length });

describe('the flow book\'s limit of gaps: properties (P152)', () => {
  it('at most 200 closed gaps a code, in any order, with open ones, holes of a coin, waiting legs and audits: every snapshot is the reference\'s', () => {
    const world = fc.tuple(byCode(within, 4), openArb, holesArb, contextArb).chain(([bursts, opens, holes, c]) => {
      // an open gap's code holds one closed gap less for each that may close
      const closed = bursts.flatMap((b) => burst(b).slice(opens.filter((o) => o.code === b.code).length));
      const open = [...new Map(opens.map((o) => [`${o.code} ${String(o.from)}`, gapOf({ code: o.code, from: o.from, to: null })])).values()].filter((o) => !closed.some((g) => g.code === o.code && g.fromMono === o.fromMono)); // it would close it
      return fc.tuple(fc.constant({ closed, open, holes, c }), shuffled([...closed, ...open, ...holes]));
    });
    let full = 0;
    let known = 0;
    fc.assert(
      fc.property(world, ([w, told]) => {
        const book = bookOf(told);
        const first = reference(told, NOW, w.c);
        assert.deepEqual(asked(book, NOW, w.c), first);
        // the first open one closes, long enough before the others of its code to touch none
        const [one] = w.open;
        const lone = one !== undefined && !told.some((g) => g !== one && g.code === one.code);
        if (one !== undefined && lone) {
          const ended = gapOf({ code: one.code, from: one.fromMono, to: one.fromMono + 1, slots: [steadySlot(one.fromMono), steadySlot(one.fromMono)] });
          book.gap(ended);
          assert.deepEqual(asked(book, NOW, w.c), reference([...told.filter((g) => g !== one), ended], NOW, w.c));
        }
        book.expire(NOW);
        full += w.closed.length >= KEPT ? 1 : 0;
        known += first.some((s) => s?.windows.some((x) => x.why === 'audited')) ? 1 : 0;
      }),
      { numRuns: 150 },
    );
    assert.ok(full > 0 && known > 0, `${String(full)} worlds with 200 of a code, ${String(known)} with an excused window`);
  });

  it('more than 200, told as they end: the reference over the list where all but the newest 199 of a code are one', () => {
    let differs = 0;
    fc.assert(
      fc.property(byCode(beyond, 3), holesArb, contextArb, (bursts, holes, c) => {
        const all = bursts.flatMap(burst).sort((a, b) => (a.toMono ?? 0) - (b.toMono ?? 0));
        const book = bookOf([...holes, ...all]);
        const expected = reference([...holes, ...limited(all)], NOW, c);
        assert.deepEqual(asked(book, NOW, c), expected);
        differs += JSON.stringify(expected.map((s) => s?.windows.map((w) => w.why))) === JSON.stringify(reference([...holes, ...all], NOW, c).map((s) => s?.windows.map((w) => w.why))) ? 0 : 1;
      }),
      { numRuns: 150 },
    );
    assert.ok(differs > 0, 'the limit showed in some world');
  });

  it('any gaps, in any order, ticks or none: never complete, gap-free or with an acceleration where the reference is not, every code of it shown, and no count changed', () => {
    const loose = fc
      .record({
        code: fc.constantFrom<GapCode[]>('seq-jump', 'seq-jump', 'shed', ...GAP_CODES),
        start: fc.integer({ min: NOW - LIFE - 200_000, max: NOW - 1 }),
        n: fc.integer({ min: 1, max: 420 }),
        every: fc.integer({ min: 40, max: 2_500 }),
        length: fc.integer({ min: 0, max: 3_000 }),
        blind: fc.constantFrom(0, 0, 0, 7),
        mint: fc.constantFrom(null, 1, 2),
      })
      .map((g) =>
        Array.from({ length: g.n }, (_v, i) => i)
          .map((i) => ({ i, from: g.start + i * g.every }))
          .filter(({ from }) => from <= NOW)
          .map(({ i, from }) => {
            const to = Math.min(NOW, from + g.length);
            return gapOf({ code: g.code, from, to, slots: g.blind > 0 && i % g.blind === 0 ? [null, null] : [steadySlot(from) - 2n, steadySlot(to) + 2n], mint: g.code === 'mint-evicted' && g.mint !== null ? mintOf(g.mint) : null });
          }),
      );
    const world = fc.tuple(fc.array(loose, { minLength: 1, maxLength: 3 }), contextArb, fc.boolean(), fc.integer({ min: 0, max: 60_000 }), fc.nat({ max: 0xffff }));
    fc.assert(
      fc.property(world, ([lists, c, ticks, lateBy, seed]) => {
        // told when it ends, or up to a minute later
        const told = lists.flat().map((g, i) => ({ g, at: Math.min(NOW, (g.toMono ?? 0) + ((i * 7_919 + seed) % 3 === 0 ? ((i * 104_729 + seed) % (lateBy + 1)) : 0)) })).sort((a, b) => a.at - b.at);
        const book = createFlowBook();
        let next = 0;
        let before = 0;
        for (const now of [NOW - 200_000, NOW - 45_000, NOW]) {
          LEGS.filter((l) => l.monoMs > before && l.monoMs <= now).forEach((l) => {
            book.add(l);
          });
          before = now;
          for (; next < told.length && (told[next]?.at ?? 0) <= now; next += 1) {
            book.gap((told[next] as { readonly g: GapEvent }).g);
          }
          if (ticks) {
            book.expire(now);
          }
          const [book3, ref3] = [asked(book, now, c), reference(told.slice(0, next).map((x) => x.g), now, c, LEGS.filter((l) => l.monoMs <= now))];
          for (const [m, s] of book3.entries()) {
            const r = ref3[m];
            assert.ok((s === null) === (r === null));
            if (s === null || r === null || r === undefined) {
              continue;
            }
            for (const [i, w] of s.windows.entries()) {
              const x = r.windows[i] as FlowWindow;
              assert.ok(x.complete || !w.complete, `complete, where the reference says ${x.why}`);
              assert.ok(x.gapFree || !w.gapFree, `gap-free, where the reference says ${x.why}`);
              assert.deepEqual(x.gaps.filter((g) => !w.gaps.includes(g)), [], 'every code of the reference');
              assert.deepEqual([w.legs, w.distinctBuyers, w.buyLamports], [x.legs, x.distinctBuyers, x.buyLamports]);
            }
            assert.ok(r.accelerationBps !== null || s.accelerationBps === null, 'no acceleration');
          }
        }
      }),
      { numRuns: 120 },
    );
  });
});
