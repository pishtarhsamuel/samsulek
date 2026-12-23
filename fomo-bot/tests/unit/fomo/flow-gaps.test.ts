// fomo/flow.ts, review R4 part 2 (PHASE3_DESIGN s.21.21, P152): the flow book's list of gaps has a limit, and is gone
// through once per span and moment. Written before the code (D14). What a snapshot says for a list of at most 200 gaps a code
// is in flow.test.ts and stays; the random versions are in tests/property/fomo/flow-gaps.property.test.ts.
//
// How the limit is seen from outside: windows end 10 s before now, so gaps told in the last 10 s touch none. With one gap that
// ended before the 1-minute window (EARLY) and the others after every window, that window is gap-free, until EARLY and the
// first of the others become one gap, which then covers it. The counts added are in no snapshot, so nothing here sees them.
//
// Planted bugs (P): the limit at 199 or 201, or looked at only when a gap is told closed at once; the first two told, or the
// newest two, made one; the oldest dropped; the one kept as short as either; its slots the first's or the last's, or known when
// one is not; one list for all codes; open gaps counted, or made one with a closed one; a gap that joins another counted as one
// more; left ones counted; a coin's own hole in the answers kept for the others; an answer kept after a new gap; a second hole
// that replaces the first; every eviction of one coin counted.
//
// Readings where the text leaves something open:
// - R370: an open gap that closes is one more closed gap from then on: the 201st when 200 are kept.
// - R371: a gap that touches or overlaps a kept one of its code joins it as before (R72, 3g-5) and is not one more.
// - R372: "ended first" goes by the gaps' ends, not by when they were told. Whether one told late, older than all, may be one of
//   the two is not pinned (either way nothing is looser).
// - R373: "a second one of the same coin widens the first": the one covers what lay between two holes that do not touch, too.
//   A coin evicted twice is one of the 500. An open hole stands beside the closed one, and widens it once it is told closed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { createFlowBook } from '../../../src/fomo/flow.ts';
import type { CrowdFlowSnapshot, FlowBook, FlowWindow, SnapshotContext } from '../../../src/fomo/flow.ts';
import type { AuditSegment } from '../../../src/fomo/audit.ts';
import type { GapCode, GapEvent } from '../../../src/ingest/gaps.ts';
import { GAP_CODES, GAP_HARD, MIN, NO_RING, SETTLE, assertFrozenThrough, codes, context, gapOf, leg, mintOf, refTouches, segOf, steadySlot, type LegSpec } from './flow-window-fixtures.ts';

const NOW = 2_000_000;
/** Every window of a snapshot at NOW ends here. */
const E = NOW - SETTLE;
const CODE: GapCode = 'seq-jump';

/** `n` gaps in the last 10 s, after every window: 10 ms long, 40 ms apart, none touching another. */
const later = (n: number, code: GapCode = CODE, first = 0): readonly GapEvent[] => Array.from({ length: n }, (_v, i) => gapOf({ code, from: E + 500 + 40 * (first + i), to: E + 510 + 40 * (first + i) }));
/** `n` gaps long before the 1-minute window, 500 ms long, 2 s apart. */
const old = (n: number, code: GapCode = CODE): readonly GapEvent[] => Array.from({ length: n }, (_v, i) => gapOf({ code, from: E - 700_000 + 2_000 * i, to: E - 699_500 + 2_000 * i }));
/** It ends 1 ms before the 1-minute window. */
const early = (code: GapCode = CODE): GapEvent => gapOf({ code, from: E - 70_000, to: E - MIN - 1 });

/** Coin 0 has a buyer now and one five minutes ago, so its acceleration is a number when both spans are complete. */
const LEGS: readonly LegSpec[] = [{ at: E - 1, user: 1 }, { at: E - 200_000, user: 2 }];
function bookOf(gaps: readonly GapEvent[], legs: readonly LegSpec[] = LEGS): FlowBook {
  const book = createFlowBook();
  for (const l of legs) {
    book.add(leg(l));
  }
  for (const g of gaps) {
    book.gap(g);
  }
  return book;
}
function snap(book: FlowBook, c: Partial<SnapshotContext> = {}, mint: Address = mintOf(0), now = NOW): CrowdFlowSnapshot {
  const s = book.snapshot(mint, now, context(c));
  assert.ok(s !== null, 'the coin has a leg');
  assertFrozenThrough(s, 'the snapshot');
  return s;
}
const whys = (s: CrowdFlowSnapshot): string[] => s.windows.map((w: FlowWindow) => w.why);
const shown = (s: CrowdFlowSnapshot): string[][] => s.windows.map(codes);
const minute = (s: CrowdFlowSnapshot): FlowWindow => s.windows[0] as FlowWindow;
/** Does a gap touch the 1-minute window? */
const touched = (book: FlowBook, c: Partial<SnapshotContext> = {}): boolean => {
  const w = minute(snap(book, c));
  assert.equal(w.gaps.length > 0, !w.gapFree, 'a code shows exactly when the window is not gap-free');
  return w.gaps.length > 0;
};

describe('at most 200 closed gaps of a code (P152)', () => {
  it('200 stay apart; one more and the two that ended first are one, over what lay between them too (P: 199, 201; the oldest dropped; no limit)', () => {
    const at = (n: number): readonly unknown[] => {
      const s = snap(bookOf([early(), ...later(n - 1)]));
      return [shown(s), whys(s)];
    };
    const apart = [[[], [CODE], [CODE]], ['gap-free', 'slot-unknown', 'slot-unknown']];
    assert.deepEqual([at(1), at(199), at(200)], [apart, apart, apart]);
    assert.deepEqual(at(201), [[[CODE], [CODE], [CODE]], ['slot-unknown', 'slot-unknown', 'slot-unknown']]);
  });

  it('the acceleration goes with it: 200 leave both its spans gap-free, the 201st covers them', () => {
    const at = (n: number): readonly unknown[] => {
      const s = snap(bookOf([gapOf({ from: E - 400_000, to: E - 6 * MIN - 1 }), ...later(n - 1)]));
      return [s.accelerationBps, whys(s)];
    };
    assert.deepEqual(at(200), [50_000, ['gap-free', 'gap-free', 'slot-unknown']]);
    assert.deepEqual(at(201), [null, ['slot-unknown', 'slot-unknown', 'slot-unknown']]);
  });

  it('which two: those that ended first, and the newest stay exact (P: the newest two; the second and the third; all of them)', () => {
    const rows: readonly (readonly [string, readonly GapEvent[], boolean])[] = [
      ['the first two lie before the window: 201', [...old(1), early(), ...later(199)], false],
      ['and 202: the one and the next become one', [...old(1), early(), ...later(200)], true],
      ['200 before it and one after', [...old(199), early(), ...later(1)], false],
      ['200 before it and 199 after: 199 merges, each into the same one', [...old(199), early(), ...later(199)], false],
      ['one more after', [...old(199), early(), ...later(200)], true],
    ];
    for (const [what, gaps, covered] of rows) {
      assert.equal(touched(bookOf(gaps)), covered, what);
    }
  });

  it('it ends where the later of the two ended, to the ms (P: at the newest gap; open)', () => {
    const at = (end: number): boolean => touched(bookOf([...old(1), gapOf({ from: E - 70_000, to: end }), ...later(199)]));
    assert.deepEqual([at(E - MIN - 1), at(E - MIN)], [false, true]);
  });

  it('told in any order (P: the first two told become one; R372)', () => {
    const first = [...later(199), early()];
    assert.equal(touched(bookOf(first)), false);
    assert.equal(touched(bookOf([...first, ...later(1, CODE, 199)])), true, 'EARLY told as the 200th');
    const back = [early(), ...later(199)].reverse();
    assert.equal(touched(bookOf(back)), false);
    assert.equal(touched(bookOf([...back, ...later(1, CODE, 199)])), true, 'told backwards');
  });

  it('a gap that touches a kept one of its code joins it and is not one more (kept; R371; P: every gap told at 200 merges two)', () => {
    const book = bookOf([early(), ...later(199)]);
    for (let i = 0; i < 20; i += 1) {
      book.gap(gapOf({ from: E + 500 + 40 * 198 + 10 + i, to: E + 500 + 40 * 198 + 11 + i }));
    }
    assert.equal(touched(book), false);
    book.gap(gapOf({ from: NOW - 100, to: NOW - 90 }));
    assert.equal(touched(book), true, 'one that stands for itself');
  });

  it('those that have left the windows are not counted; the one leaves as the others do (P: counted for ever; an end that never comes)', () => {
    const shift = 1_000_000;
    const moved = (g: GapEvent): GapEvent => gapOf({ code: g.code, from: g.fromMono + shift, to: (g.toMono ?? 0) + shift });
    /** This many gaps, then 1,000 s with a tick near their end. */
    const after = (n: number): FlowBook => {
      const book = bookOf([...old(n - 199), ...later(199)]);
      book.expire(NOW + shift - 50_000);
      for (const l of LEGS) {
        book.add(leg({ ...l, at: l.at + shift }));
      }
      return book;
    };
    for (const n of [200, 201, 400]) {
      const now = (book: FlowBook): CrowdFlowSnapshot => snap(book, {}, mintOf(0), NOW + shift);
      const book = after(n);
      assert.deepEqual([whys(now(book)), shown(now(book))], [['gap-free', 'gap-free', 'gap-free'], [[], [], []]], `${String(n)} gaps, 1,000 s later`);
      for (const g of later(200)) {
        book.gap(moved(g));
      }
      assert.deepEqual(shown(now(book)), [[], [], []], '200 new ones, all after the windows: none is made one with those that have left');
      const other = after(n);
      for (const g of [early(), ...later(199)]) {
        other.gap(moved(g));
      }
      assert.deepEqual(shown(now(other)), [[], [CODE], [CODE]], '200 new ones stay apart');
      other.gap(moved(gapOf({ from: NOW - 100, to: NOW - 90 })));
      assert.deepEqual(shown(now(other)), [[CODE], [CODE], [CODE]]);
    }
  });
});

describe('the slots of the one that two became (P152)', () => {
  const SEEN = 5_900;
  /** An audit of these slots, whole; the 100 transactions it saw lie in the 1-minute window. */
  const audit = (from: number, to: number): AuditSegment => segOf({ at: NOW, lower: from, upper: to, seen: SEEN >= from && SEEN <= to ? 100 : 0, slot: SEEN, hole: true });
  type Slots = readonly [number | null, number | null];

  it('from the lower to the higher slot, so also what lay between them (P: each keeps its own; the first\'s, or the last\'s)', () => {
    const gaps = (n: number): readonly GapEvent[] => [gapOf({ from: E - 200_000, to: E - 199_000, slots: [5_000, 5_010] }), gapOf({ from: E - 100_000, to: E - 99_000, slots: [5_100, 5_110] }), ...later(n - 2)];
    const five = (n: number, segments: readonly AuditSegment[]): string => (snap(bookOf(gaps(n)), { segments }).windows[1] as FlowWindow).why;
    const [whole, holed] = [[audit(4_990, 6_000)], [audit(4_990, 5_020), audit(5_090, 6_000)]];
    assert.ok(steadySlot(E - MIN) <= SEEN && SEEN <= steadySlot(E));
    assert.deepEqual([five(200, whole), five(201, whole)], ['audited', 'audited'], 'every slot audited: still excused');
    assert.deepEqual([five(200, holed), five(201, holed)], ['audited', 'unaudited'], 'slots 5,021 to 5,089 were never audited');
  });

  it('the lower and the higher of the four, whichever gap has it, and null when either is (P: the first\'s start, the last\'s end; a null ignored)', () => {
    const plain: Slots = [5_850, 5_860];
    const rows: readonly (readonly [Slots, string])[] = [
      [plain, 'audited'],
      [[5_700, 5_860], 'unaudited'],
      [[5_850, 6_100], 'unaudited'],
      [[null, 5_860], 'slot-unknown'],
      [[5_850, null], 'slot-unknown'],
      [[null, null], 'slot-unknown'],
    ];
    const segments = [audit(5_800, 6_000)];
    for (const [other, why] of rows) {
      const what = other.map(String).join(' to ');
      // the other one ended before the window, which holds the second
      const before = (n: number): string => minute(snap(bookOf([gapOf({ from: E - 70_000, to: E - MIN - 1, slots: other }), gapOf({ from: E - 30_000, to: E - 29_000, slots: plain }), ...later(n - 2)]), { segments })).why;
      assert.deepEqual([before(200), before(201)], ['audited', why], `${what} before the window`);
      // the other one came after it, the window holds the first
      const [first, ...rest] = later(199);
      const after = (n: number): string => minute(snap(bookOf([gapOf({ from: E - 30_000, to: E - 29_000, slots: plain }), gapOf({ from: first?.fromMono ?? 0, to: first?.toMono ?? 0, slots: other }), ...rest.slice(0, n - 2), ...later(n - 200, CODE, 199)]), { segments })).why;
      assert.deepEqual([after(200), after(201)], ['audited', why], `${what} after the window`);
    }
  });
});

describe('open gaps and other codes (P152)', () => {
  const opened = (n: number): readonly GapEvent[] => Array.from({ length: n }, (_v, i) => gapOf({ from: NOW - 100 + i, to: null }));

  it('open gaps are not counted; one that closes is one more from then on (P: counted; a closing one never counted; R370)', () => {
    const book = bookOf([early(), ...opened(5), ...later(199), ...opened(5)]);
    assert.equal(touched(book), false, '200 closed ones and 5 open');
    book.gap(gapOf({ from: NOW - 100, to: NOW - 100 }));
    assert.equal(touched(book), true, 'the first of the five has closed: 201');
    assert.deepEqual(whys(snap(book, {}, mintOf(0), NOW + SETTLE + 1_000)), ['open-gap', 'open-gap', 'open-gap'], 'the other four are open still');
  });

  it('an open gap is never one of the two, however old it is: it stays open when those are long gone, until it is told closed (P: made one with the oldest closed)', () => {
    const [start, shift] = [E - 800_000, 1_000_000];
    const book = bookOf([gapOf({ from: start, to: null }), ...old(1), early(), ...later(199)]);
    assert.deepEqual(whys(snap(book)), ['open-gap', 'open-gap', 'open-gap']);
    book.expire(NOW + shift);
    book.add(leg({ at: E + shift - 1 }));
    const after = (): readonly unknown[] => [whys(snap(book, {}, mintOf(0), NOW + shift)), shown(snap(book, {}, mintOf(0), NOW + shift))];
    assert.deepEqual(after(), [['open-gap', 'open-gap', 'open-gap'], [[CODE], [CODE], [CODE]]]);
    book.gap(gapOf({ from: start, to: E + shift - MIN - 1 }));
    assert.deepEqual(after(), [['gap-free', 'slot-unknown', 'slot-unknown'], [[], [CODE], [CODE]]], 'closed 1 ms before the last minute');
  });

  it('each code has its own 200: 19 codes with 200 each stay apart, and one more of a code brings that code alone (P: one list for all)', () => {
    const all = GAP_CODES.filter((c) => c !== 'mint-evicted'); // that one is the book's own (P147)
    assert.equal(all.length, 19);
    const book = bookOf(all.flatMap((c) => [early(c), ...later(199, c)]));
    assert.deepEqual([minute(snap(book)).why, shown(snap(book))], ['gap-free', [[], [...all].sort(), [...all].sort()]]);
    const more: GapCode[] = [];
    for (const c of all) {
      book.gap(gapOf({ code: c, from: NOW - 100, to: NOW - 90 }));
      more.push(c);
      const w = minute(snap(book));
      assert.deepEqual([w.gaps, w.why], [[...more].sort(), more.some((x) => GAP_HARD[x]) ? 'hard-gap' : 'slot-unknown'], c);
    }
  });
});

describe('a coin\'s own hole (P152)', () => {
  const hole = (from: number, to: number, mint = 0): GapEvent => gapOf({ code: 'mint-evicted', from, to, mint: mintOf(mint) });
  const two: readonly LegSpec[] = [0, 1].flatMap((mint) => LEGS.map((l) => ({ ...l, mint })));

  it('before, on and after each window\'s edges: it answers for its coin alone, `pending` first and then `hard-gap`, and its code joins the others in name order (P: for all; `hard-gap` first; the code lost)', () => {
    const others = [gapOf({ code: 'stream-down', from: E - 10, to: E - 5 }), gapOf({ code: 'logs-missing', from: E - 9, to: null })];
    for (const minutes of [1, 5, 15]) {
      const start = E - minutes * MIN;
      const rows = [
        [start - 500, start - 1],
        [start - 500, start],
        [start - 500, start + 1],
        [start, start],
        [E - 1, E + 5],
        [E, E + 5],
        [E + 1, E + 5],
      ] as const;
      for (const [from, to] of rows) {
        const what = `${String(from - E)} to ${String(to - E)}`;
        const touches = [1, 5, 15].map((m) => refTouches(hole(from, to), { fromMono: E - m * MIN, toMono: E, mint: mintOf(0) }));
        const bare = bookOf([hole(from, to)], two);
        assert.deepEqual(whys(snap(bare)), touches.map((t) => (t ? 'hard-gap' : 'gap-free')), what);
        assert.deepEqual(shown(snap(bare)), touches.map((t) => (t ? ['mint-evicted'] : [])), what);
        const among = bookOf([hole(from, to), ...others], two);
        const own = snap(among);
        assert.deepEqual([own.windows.map((w) => w.gaps), whys(own)], [touches.map((t) => ['logs-missing', ...(t ? ['mint-evicted'] : []), 'stream-down']), touches.map((t) => (t ? 'hard-gap' : 'open-gap'))], what);
        for (const book of [bare, among]) {
          const waiting = snap(book, { pendingSince: E - 1 });
          assert.deepEqual([whys(waiting), shown(waiting)], [['pending', 'pending', 'pending'], shown(snap(book))], `${what}, a leg waits`);
          assert.deepEqual(whys(snap(book, { ring: NO_RING })), touches.map((t) => (t ? 'hard-gap' : book === among ? 'open-gap' : 'slot-unknown')), `${what}, slots unknown`);
          const other = snap(book, {}, mintOf(1));
          assert.deepEqual([whys(other), shown(other)], book === among ? [['open-gap', 'open-gap', 'open-gap'], [1, 2, 3].map(() => ['logs-missing', 'stream-down'])] : [['gap-free', 'gap-free', 'gap-free'], [[], [], []]], `${what}, coin 1`);
        }
      }
    }
  });

  it('its acceleration goes by the two spans as before: a hole in either takes it, one before both does not', () => {
    const at = (from: number, to: number): readonly (number | null)[] => [0, 1].map((m) => snap(bookOf([hole(from, to)], two), {}, mintOf(m)).accelerationBps);
    const span = E - 6 * MIN;
    assert.deepEqual([at(E - 5, E - 4), at(span, span), at(span - 9, span - 1), at(E, E + 5)], [[null, 50_000], [null, 50_000], [50_000, 50_000], [50_000, 50_000]]);
    assert.deepEqual(at(span - 9, span), [null, 50_000], 'its end is closed');
  });

  it('it is in no answer kept for the others: two coins asked at one moment, in either order, again and again (P)', () => {
    const c = context({ segments: Object.freeze([]) });
    for (const order of [[0, 1, 0, 1], [1, 0, 1, 0], [0, 0, 1, 1]]) {
      const book = bookOf([hole(E - 20, E - 10), gapOf({ code: 'shed', from: E - 100_000, to: E - 99_000 })], two);
      for (const m of order) {
        const s = book.snapshot(mintOf(m), NOW, c);
        assert.ok(s !== null);
        const mine = m === 0 ? ['mint-evicted'] : [];
        assert.deepEqual([shown(s), whys(s)], [[mine, [...mine, 'shed'], [...mine, 'shed']], m === 0 ? ['hard-gap', 'hard-gap', 'hard-gap'] : ['gap-free', 'slot-unknown', 'slot-unknown']], `${order.join(' ')}: ${String(m)}`);
      }
    }
  });

  it('two of the same coin are one, over what lay between them, in either order; another coin\'s is its own (R373; P: the second replaces the first; two holes)', () => {
    const [a, b] = [hole(E - 200_000, E - 150_000), hole(E + 5, E + 10)]; // the 1-minute window lies between them
    for (const gaps of [[a, b], [b, a]]) {
      const book = bookOf([...gaps, hole(E - 800_000, E - 700_000, 1)], two);
      assert.deepEqual(whys(snap(book)), ['hard-gap', 'hard-gap', 'hard-gap']);
      assert.deepEqual(whys(snap(book, {}, mintOf(1))), ['gap-free', 'gap-free', 'hard-gap']);
    }
    // two that touch, told apart, as before
    assert.deepEqual(whys(snap(bookOf([hole(E - 200_000, E - 100_000), hole(E - 100_000, E - MIN - 1)], two))), ['gap-free', 'hard-gap', 'hard-gap']);
  });

  it('one told open and then closed counts as open, and then as if it had only ever come closed, with and without an earlier hole of the same coin (R373; P: open still; the earlier one, or the closed one, lost; widened before it closed)', () => {
    const [free, hard] = ['gap-free', 'hard-gap'];
    const [before, among] = [hole(E - 800_000, E - 700_000), hole(E - 200_000, E - 150_000)];
    const rows: readonly (readonly [string, readonly GapEvent[], number, readonly string[], number, readonly string[]])[] = [
      // the earlier holes; the open one's start and the windows then; its end and the windows then
      ['alone', [], E - 200_000, [hard, hard, hard], E - MIN - 1, [free, hard, hard]],
      ['alone, up to the 1-minute window', [], E - 200_000, [hard, hard, hard], E - MIN, [hard, hard, hard]],
      ['alone, after every window', [], E + 5, [free, free, free], E + 10, [free, free, free]],
      ['after an earlier one', [before], E - 200_000, [hard, hard, hard], E - MIN - 1, [free, hard, hard]],
      ['after an earlier one, all windows end between the two', [before], E + 5, [free, free, hard], E + 10, [hard, hard, hard]],
      ['started before the closed one', [among], E - 800_000, [hard, hard, hard], E - 700_000, [free, hard, hard]],
      ['started before the closed one, and ends after it', [among], E - 800_000, [hard, hard, hard], E - MIN - 1, [free, hard, hard]],
    ];
    for (const [what, earlier, from, open, to, closed] of rows) {
      const shut = hole(from, to);
      const start: GapEvent = gapOf({ code: 'mint-evicted', from, to: null, mint: mintOf(0) });
      for (const told of [[...earlier, start], [start, ...earlier]]) {
        const book = bookOf(told, two);
        const other = snap(book, {}, mintOf(1));
        assert.deepEqual([whys(snap(book)), whys(other)], [open, [free, free, free]], `${what}: open`);
        assert.deepEqual(shown(snap(book)), open.map((w) => (w === hard ? ['mint-evicted'] : [])), `${what}: open`);
        book.gap(shut);
        assert.deepEqual([whys(snap(book)), shown(snap(book))], [closed, closed.map((w) => (w === hard ? ['mint-evicted'] : []))], `${what}: closed`);
        assert.deepEqual(snap(book), snap(bookOf([...earlier, shut], two)), `${what}: as if it had only ever come closed`);
        assert.deepEqual(snap(book, {}, mintOf(1)), other, `${what}: nothing of coin 1's`);
      }
    }
  });

  it('a coin evicted again and again is one of the 500, not one each time; the 501st coin still marks every coin (P147, R373; P: each eviction counted)', () => {
    const [cap, T] = [2_000, 3_000_000];
    const book = createFlowBook();
    for (let i = 0; i < cap + 499; i += 1) {
      book.add(leg({ mint: i, at: T - 5_000 + i, user: 1 })); // coins 0 to 498 leave
    }
    for (let i = 0; i < 20; i += 1) {
      book.add(leg({ mint: 7, at: T - 9_000 + i, user: 1 })); // a leg of coin 7 that waited: its coin is the least recently traded, and leaves again
    }
    const why = (m: number): readonly string[] => whys(snap(book, {}, mintOf(m), T + 20_000));
    const [hard, free] = [['hard-gap', 'hard-gap', 'hard-gap'], ['gap-free', 'gap-free', 'gap-free']];
    assert.deepEqual([why(499), why(2_498)], [free, free], '499 coins');
    book.add(leg({ mint: 7, at: T, user: 1 })); // back for good: coin 499 leaves, the 500th
    assert.deepEqual([why(7), why(500), why(2_498)], [hard, free, free]);
    book.add(leg({ mint: 9_000, at: T, user: 1 })); // coin 500 leaves, the 501st
    assert.deepEqual([why(501), why(2_498), why(9_000)], [hard, hard, hard]);
    assert.deepEqual(shown(snap(book, {}, mintOf(501), T + 20_000)), [['mint-evicted'], ['mint-evicted'], ['mint-evicted']]);
  });

  // the main session's two, for planted bugs that no test above saw
  it('holes older than 910 s leave: 400 evictions, and 101 more 1,000 s later, are not 501 (P: they never leave)', () => {
    const [cap, T, LATER] = [2_000, 3_000_000, 4_000_000];
    const book = createFlowBook();
    for (let i = 0; i < cap + 400; i += 1) {
      book.add(leg({ mint: i, at: T, user: 1 }));
    }
    book.expire(LATER - 10_000);
    for (let i = 0; i < cap + 101; i += 1) {
      book.add(leg({ mint: 5_000 + i, at: LATER, user: 1 })); // coins 5,000 to 5,100 leave
    }
    assert.deepEqual(whys(snap(book, {}, mintOf(5_101), LATER + 20_000)), ['gap-free', 'gap-free', 'gap-free']);
  });

  it('once the 501 are one for every coin, a later eviction is its own coin\'s again (P: the 501 stay, so each later one marks every coin anew)', () => {
    const [cap, T] = [2_000, 3_000_000];
    const book = createFlowBook();
    for (let i = 0; i < cap + 501; i += 1) {
      book.add(leg({ mint: i, at: T, user: 1 })); // coins 0 to 500 leave
    }
    book.add(leg({ mint: 9_000, at: T + 100_000, user: 1 })); // coin 501 leaves
    assert.deepEqual(whys(snap(book, {}, mintOf(9_000), T + 120_000)), ['gap-free', 'hard-gap', 'hard-gap']); // the 501 ended at T; the last minute began at T + 50 s
  });
});

describe('the gaps are gone through once per span and moment (P152)', () => {
  it('a gap told between two snapshots of one moment is in the next one, codes and judgement; so are one that closes and one that has left (kept; P: the codes kept)', () => {
    const c = context({ segments: Object.freeze([]) });
    const book = bookOf([], [0, 1].flatMap((mint) => LEGS.map((l) => ({ ...l, mint }))));
    const ask = (): readonly unknown[] => [0, 1].map((m) => book.snapshot(mintOf(m), NOW, c)).map((s) => (s === null ? null : [shown(s)[0], whys(s)[0]]));
    const both = (...x: readonly unknown[]): readonly unknown[] => [x, x];
    assert.deepEqual(ask(), both([], 'gap-free'));
    book.gap(gapOf({ code: 'shed', from: E - 50, to: null }));
    assert.deepEqual(ask(), both(['shed'], 'open-gap'));
    book.gap(gapOf({ code: 'malformed', from: E - 50, to: E - 40 }));
    assert.deepEqual(ask(), both(['malformed', 'shed'], 'open-gap'));
    book.gap(gapOf({ code: 'shed', from: E - 50, to: E - 45 }));
    assert.deepEqual(ask(), both(['malformed', 'shed'], 'slot-unknown'));
    book.gap(gapOf({ code: 'mint-evicted', from: E - 5, to: E - 4, mint: mintOf(1) }));
    assert.deepEqual(ask(), [[['malformed', 'shed'], 'slot-unknown'], [['malformed', 'mint-evicted', 'shed'], 'hard-gap']]);
    book.gap(gapOf({ code: 'mint-evicted', from: E - 5, to: E - 4 })); // of no coin: it touches every one
    assert.deepEqual(ask(), both(['malformed', 'mint-evicted', 'shed'], 'hard-gap'));
  });

  it('500 coins at one moment read no gap more than a few times: 200 gaps of 8 codes, 100 coins with a hole of their own (P: once a coin and window)', () => {
    let reads = 0;
    const counting = (g: GapEvent): GapEvent => ({
      code: g.code,
      get fromMono() {
        reads += 1;
        return g.fromMono;
      },
      get toMono() {
        reads += 1;
        return g.toMono;
      },
      count: g.count,
      fromSlot: g.fromSlot,
      toSlot: g.toSlot,
      mint: null,
    });
    const coins = 500;
    const book = bookOf([], Array.from({ length: coins }, (_v, mint) => LEGS.map((l) => ({ ...l, mint }))).flat());
    for (const code of GAP_CODES.slice(0, 8)) {
      for (const g of old(200, code)) {
        book.gap(counting(g));
      }
    }
    for (let m = 0; m < 100; m += 1) {
      book.gap(gapOf({ code: 'mint-evicted', from: E - 5, to: E - 4, mint: mintOf(m * 5) }));
    }
    const c = context({ segments: Object.freeze([]) });
    reads = 0;
    for (let m = 0; m < coins; m += 1) {
      const s = book.snapshot(mintOf(m), NOW, c);
      assert.deepEqual(s?.windows.map((w) => w.gaps.length), m % 5 === 0 ? [1, 1, 9] : [0, 0, 8], String(m));
    }
    assert.ok(reads <= 1_600 * 100, `${String(reads / 1_600)} reads of each gap for ${String(coins)} coins`);
  });

  it('2,000 coins, a node that breaks every second tick in 8 codes (1,820 gaps each), 500 coins with a hole of their own: every coin\'s snapshot of one moment within 1 s (P: 8 s)', () => {
    const coins = 2_000;
    const book = bookOf([], Array.from({ length: coins }, (_v, mint) => LEGS.map((l) => ({ ...l, mint }))).flat());
    for (let i = 0; i < 1_820; i += 1) {
      const from = NOW - 910_000 + 500 * i;
      for (const code of GAP_CODES.slice(0, 8)) {
        book.gap(gapOf({ code, from, to: from + 250, slots: [steadySlot(from) - 150n, steadySlot(from + 250) + 150n] }));
      }
    }
    for (let m = 0; m < 500; m += 1) {
      book.gap(gapOf({ code: 'mint-evicted', from: NOW - 910_000, to: NOW - 1_000, mint: mintOf(m) }));
    }
    book.expire(NOW);
    const segments = Object.freeze(Array.from({ length: 10 }, (_v, i) => segOf({ at: NOW - (9 - i) * 120_000, lower: 3_300 + i * 300, upper: 3_599 + i * 300, seen: 1_000, slot: 3_500 + i * 300, hole: i === 0 })));
    // the fastest of three moments: another program on the machine may hold one up; a try stops once its second is over
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3 && best > 1_000; run += 1) {
      const c = context({ segments });
      const began = performance.now();
      let done = 0;
      while (done < coins && performance.now() - began <= 1_000) {
        const s = book.snapshot(mintOf(done), NOW + run, c);
        assert.ok(s !== null && s.windows[2]?.gaps.length === (done < 500 ? 9 : 8));
        done += 1;
      }
      best = done === coins ? performance.now() - began : best;
    }
    assert.ok(best <= 1_000, 'no moment\'s 2,000 snapshots ended within 1 s');
  });
});
