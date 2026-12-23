// fomo/flow.ts (step 3g-5, PHASE3_DESIGN s.20.1, s.20.8, s.20.9, s.20.12; P85, P90, P105, P108, P110, P111, P114): the
// crowd-flow book. Legs and gaps go in; per mint, at a time, windows of 1, 5 and 15 minutes that end 10 s before it come
// out, with their sybil metrics and whether each may be used. Written before the code (D14). Mints and users are
// synthetic, tags come from the real tagger under a synthetic key (flow-window-fixtures.ts, D13).
//
// Planted bugs (s.20.19, "P:"): windows that end at now; a closed end; legs kept 900,000 ms, for ever, or until the next
// add; a missing user counted as one user; non-SOL lamports counted; shares rounded down; the top buyer over every SOL
// buy; the upper median; acceleration rounded up, with late legs, or over an incomplete span; an eviction that marks
// every mint; no-user legs counted as a shared account; a tag in the minute record. The random versions, against a slow
// reference, are in tests/property/fomo/flow.property.test.ts. Only what a window answers is pinned, never how the book
// keeps its gaps.
//
// Readings (after audit.test.ts's R60 to R65) where the design is silent, each taken in the way that fails closed:
// - R66: a SOL leg is one whose quote is 'sol' and whose lamports are known; any other leg is in no lamport metric,
//   whatever its `lamports` says.
// - R67: SOL buys with a user that add up to 0 lamports give topBuyerShareBps null (nothing to share), never a throw.
// - R68: "another buy" (same slot, same size) is another buy of the same window.
// - R69: watermarkSlot is the ring's slot at the snapshot's own time (atMono).
// - R70: the mint evicted at the cap is the one whose newest leg is oldest by its receive time: a leg released late is no
//   fresh trade, and does not make its mint older either.
// - R71: an eviction's gap ends at the newest time the book was shown (by a leg or by expire), so a leg released late
//   cannot end it early.
// - R72: a closed gap replaces the open one of the same code and start; a closed gap with another start ends nothing.
// - R73: mints() holds exactly the mints with a leg held.
// - R74: a leg whose time is not a finite number is in no window and is not kept past the next expire (its tag would
//   never leave).
// - R75: sums are exact past the u64 range and never throw (flow.ts imports no unit maker, A12).
// - R76: minuteRecordOf takes the named fields only: anything else on the object it is handed stays behind.
//
// Changed for review R4 part 1 (s.21.20), before its code. P147: at most 20,000 legs over all coins, left-out ones too, and at
// most 500 eviction gaps by coin; P149: what a window left out; P141: the evidence's audit coverage, and a window without a
// gap that the audit refuses. Planted bugs for it: >= for > at 20,000; the coin with the newest or the oldest leg evicted;
// left-out legs not counted in "the most", or in the 20,000; the count not lowered at an expiry or an eviction; no gap for
// it; the 501st gap dropping the oldest, or marking its own coin only; old gaps counted for ever; a left-out leg that makes a
// snapshot, a mint or a tag, or that changes another number; its window's edges the other way; a walk to a leg's place.
// - R361: "the coin that holds the most" counts its legs and its left-out ones together, as the 20,000 do; it may be the
//   coin of the new leg itself, which then leaves with it. Which of two coins that hold the same leaves is not pinned.
// - R362: a left-out leg without a finite time, or older than 910,000 ms, is not taken, as a leg is not (R74, P114).
// Not pinned: whether a coin with left-out legs only counts to the 2,000 coins; what becomes of later evictions once one gap
// stands for all, but that no coin is called complete.
// Changed for review R4 part 2 (s.21.21), before its code: P152's `maxGapsOfCode`. Its rules are tested in flow-gaps.test.ts, a
// coin evicted twice (one of the 500) too.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import * as flowFile from '../../../src/fomo/flow.ts';
import { FLOW_RULES, createFlowBook, minuteRecordOf } from '../../../src/fomo/flow.ts';
import type { CrowdFlowSnapshot, FlowBook, FlowLeg, FlowWindow, LeftOut, SnapshotContext } from '../../../src/fomo/flow.ts';
import type { GapEvent } from '../../../src/ingest/gaps.ts';
import {
  EVIDENCE,
  LIFE,
  MIN,
  NO_RING,
  SETTLE,
  STEADY,
  assertFrozenThrough,
  codes,
  context,
  gapOf,
  leftOutCount,
  leg,
  mintOf,
  outOf,
  ringOf,
  segOf,
  steadyFrom,
  steadySlot,
  textOf,
  userTag,
  type LegSpec,
} from './flow-window-fixtures.ts';

const NOW = 2_000_000;
/** Every window of a snapshot at NOW ends here. */
const E = NOW - SETTLE;
const U64 = (1n << 64n) - 1n;

function bookOf(legs: readonly LegSpec[], gaps: readonly GapEvent[] = []): FlowBook {
  const book = createFlowBook();
  for (const l of legs) {
    book.add(leg(l));
  }
  for (const g of gaps) {
    book.gap(g);
  }
  return book;
}
function snap(book: FlowBook, now = NOW, c: Partial<SnapshotContext> = {}, mint: Address = mintOf(0)): CrowdFlowSnapshot {
  const s = book.snapshot(mint, now, context(c));
  assert.ok(s !== null, 'the mint has a leg');
  assertFrozenThrough(s, 'the snapshot');
  return s;
}
function win(s: CrowdFlowSnapshot, minutes: 1 | 5 | 15): FlowWindow {
  const w = s.windows.find((x: FlowWindow) => x.minutes === minutes);
  assert.ok(w !== undefined);
  return w;
}
const legsIn = (s: CrowdFlowSnapshot): number[] => s.windows.map((w: FlowWindow) => w.legs);
const whys = (s: CrowdFlowSnapshot): string[] => s.windows.map((w: FlowWindow) => w.why);
/** The 1-minute window of these legs, all given at E - 30 s unless they say otherwise. */
const minute = (legs: readonly Omit<LegSpec, 'at'>[]): FlowWindow => win(snap(bookOf(legs.map((l: Omit<LegSpec, 'at'>) => ({ at: E - 30_000, ...l })))), 1);
/** A closed loss gap with the slots the ledger would give it over STEADY (150 to each side). */
const lossAt = (from: number, to: number, code: GapEvent['code'] = 'seq-jump'): GapEvent => gapOf({ code, from, to, slots: [steadySlot(from) - 150n, steadySlot(to) + 150n] });

describe('fomo/flow.ts: the module (s.20.1)', () => {
  it('exports FLOW_RULES, createFlowBook and minuteRecordOf, nothing else; the rules are the design\'s, frozen', () => {
    assert.deepEqual(Object.keys(flowFile).sort(), ['FLOW_RULES', 'createFlowBook', 'minuteRecordOf']);
    assert.deepEqual({ ...FLOW_RULES }, { settleMs: 10_000, everyMs: 5_000, maxMints: 2_000, tagTtlMs: 910_000, sharedLegs: 100, maxLegs: 20_000, maxEvictedGaps: 500, maxGapsOfCode: 200 });
    assert.ok(Object.isFrozen(FLOW_RULES));
  });

  it('a new book is empty and frozen; a mint it never saw has no snapshot; two books share nothing', () => {
    const book = createFlowBook();
    assert.ok(Object.isFrozen(book));
    assert.deepEqual([book.mints().length, book.tagCount(), book.sharedSuspects(NOW)], [0, 0, 0]);
    assert.equal(book.snapshot(mintOf(0), NOW, context()), null);
    const other = bookOf([{ at: E - 1 }]);
    assert.equal(book.snapshot(mintOf(0), NOW, context()), null);
    assert.equal(other.snapshot(mintOf(1), NOW, context()), null, 'another mint');
    assert.deepEqual(book.mints(), []);
  });
});

describe('the windows (s.20.8, P85)', () => {
  it('1, 5 and 15 minutes, in that order, each ending 10 s before now (P: at now)', () => {
    const s = snap(bookOf([{ at: E - 1 }]));
    assert.deepEqual(
      s.windows.map((w: FlowWindow) => [w.minutes, w.fromMono, w.toMono]),
      [
        [1, E - 60_000, E],
        [5, E - 300_000, E],
        [15, E - 900_000, E],
      ],
    );
    assert.deepEqual([s.atMono, s.mint], [NOW, mintOf(0)]);
  });

  it('a closed start and an open end: a leg at E - 1 min is in the 1-minute window, one at E in none (P: a closed end; ending at now); one past 910,000 ms is not held: no snapshot (P114)', () => {
    for (const [at, inside] of [
      [E - 1, [1, 1, 1]],
      [E, [0, 0, 0]],
      [E + 5_000, [0, 0, 0]],
      [NOW, [0, 0, 0]],
      [E - 60_000, [1, 1, 1]],
      [E - 60_001, [0, 1, 1]],
      [E - 300_000, [0, 1, 1]],
      [E - 300_001, [0, 0, 1]],
      [E - 900_000, [0, 0, 1]],
    ] as const) {
      assert.deepEqual(legsIn(snap(bookOf([{ at }]))), [...inside], `a leg at E ${String(at - E)}`);
    }
    assert.equal(bookOf([{ at: E - 900_001 }]).snapshot(mintOf(0), NOW, context()), null);
  });

  it('a leg still inside the settle time gives a snapshot of empty windows: counts 0, shares and median null, solLegShareBps 0', () => {
    const w = win(snap(bookOf([{ at: NOW }])), 15);
    assert.deepEqual(w, {
      minutes: 15,
      fromMono: E - 900_000,
      toMono: E,
      complete: true,
      gapFree: true,
      why: 'gap-free',
      coverageBps: null,
      gaps: [],
      legs: 0,
      buys: 0,
      sells: 0,
      lateTrades: 0,
      legsWithUser: 0,
      noUserLegs: 0,
      distinctBuyers: 0,
      distinctSellers: 0,
      solLegs: 0,
      solLegShareBps: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      netLamports: 0n,
      medianBuyLamports: null,
      topBuyerShareBps: null,
      sameSlotBuyShareBps: null,
      identicalSizeShareBps: null,
      unsizedLegs: 0,
      leftOutLegs: 0,
    });
  });
});

describe('expiry (s.20.12; P110, P114)', () => {
  const T = 1_000;

  it('at exactly 910,000 ms a leg is held (the first of the 15-minute window), 1 ms later it is gone with its tag, by expire alone, no add (P: 900,000; never; only at the next add)', () => {
    const book = bookOf([{ at: T }]);
    book.expire(T + LIFE);
    assert.deepEqual([book.tagCount(), book.mints()], [1, [mintOf(0)]]);
    assert.deepEqual(legsIn(snap(book, T + LIFE)), [0, 0, 1]);
    book.expire(T + LIFE + 1);
    assert.deepEqual([book.tagCount(), book.mints()], [0, []]);
    assert.equal(book.snapshot(mintOf(0), T + LIFE + 1, context()), null);
  });

  it('a leg past its 910,000 ms is not held, whether or not expire ran: the snapshot is null, never one of empty windows (s.20.1 "null: no leg held"; P: windows of zeros until the next expire)', () => {
    const book = bookOf([{ at: T, user: 1 }, { at: T - 5, user: 2 }]);
    assert.deepEqual(legsIn(snap(book, T + LIFE)), [0, 0, 1]);
    assert.equal(book.snapshot(mintOf(0), T + LIFE + 1, context()), null);
    // the same for a mint that another one outlives, and a younger leg keeps its mint
    book.add(leg({ at: T + 1, mint: 1, user: 3 }));
    assert.equal(book.snapshot(mintOf(0), T + LIFE + 1, context()), null);
    assert.deepEqual(legsIn(snap(book, T + LIFE + 1, {}, mintOf(1))), [0, 0, 1]);
    book.add(leg({ at: T + LIFE, user: 4 }));
    assert.deepEqual(legsIn(snap(book, T + LIFE + 1)), [0, 0, 0], 'the young leg is still inside the settle time');
  });

  it('each leg leaves at its own time, whatever the order it came in; a mint with no leg left is no longer in mints() (reading R73)', () => {
    const book = bookOf([
      { at: 3_000, user: 3 },
      { at: 1_000, user: 1 }, // released late
      { at: 2_000, user: 2, mint: 1 },
    ]);
    const left = (now: number): unknown => {
      book.expire(now);
      return [book.tagCount(), [...book.mints()].sort()];
    };
    assert.deepEqual(left(1_000 + LIFE), [3, [mintOf(0), mintOf(1)].sort()]);
    assert.deepEqual(left(1_001 + LIFE), [2, [mintOf(0), mintOf(1)].sort()]);
    assert.deepEqual(left(2_001 + LIFE), [1, [mintOf(0)]]);
    assert.deepEqual(left(3_001 + LIFE), [0, []]);
  });

  it('a mint that expired starts again from nothing', () => {
    const book = bookOf([{ at: T, user: 1 }]);
    book.expire(T + LIFE + 1);
    book.add(leg({ at: T + LIFE + 2, user: 2 }));
    assert.deepEqual(legsIn(snap(book, T + LIFE + 2 + SETTLE + 1)), [1, 1, 1]);
    assert.equal(book.tagCount(), 1);
  });

  it('a leg whose time is not a finite number is in no window and does not stay (reading R74)', () => {
    for (const at of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const book = bookOf([{ at: E - 5, user: 1 }]);
      assert.doesNotThrow(() => book.add(leg({ at, user: 2 })));
      assert.deepEqual(legsIn(snap(book)), [1, 1, 1]);
      book.expire(E - 5 + LIFE + 1);
      assert.deepEqual([book.tagCount(), book.mints()], [0, []], String(at));
    }
  });

  it('tagCount counts distinct tags over every mint; a leg with no user has none', () => {
    const book = bookOf([
      { at: E - 9, user: 1 },
      { at: E - 8, user: 1, side: 'sell' },
      { at: E - 7, user: 1, mint: 1 },
      { at: E - 6, user: 2, mint: 1 },
      { at: E - 5, user: null },
    ]);
    assert.equal(book.tagCount(), 2);
    assert.deepEqual([...book.mints()].sort(), [mintOf(0), mintOf(1)].sort());
    assertFrozenThrough(book.mints(), 'mints()');
  });
});

describe('the counts and the lamport metrics (s.20.8, P90)', () => {
  it('a whole window by hand: every field', () => {
    const w = minute([
      { user: 1, lamports: 400, slot: 10 },
      { user: 2, lamports: 300, slot: 10 },
      { user: 3, lamports: 200, slot: 11, venue: 'pumpswap' },
      { user: 4, lamports: 200, slot: 12 },
      { user: null, lamports: 1_000, slot: 13 },
      { user: 1, quote: 'other', slot: 13 },
      { user: 5, side: 'sell', lamports: 150, slot: 11 }, // a sell in a buy's slot shares nothing
      { user: 1, side: 'sell', quote: 'other', slot: 14 },
      { user: null, side: 'sell', lamports: 200, slot: 15, late: true }, // a sell of a buy's size
    ]);
    assert.deepEqual(w, {
      minutes: 1,
      fromMono: E - 60_000,
      toMono: E,
      complete: true,
      gapFree: true,
      why: 'gap-free',
      coverageBps: null,
      gaps: [],
      legs: 9,
      buys: 6,
      sells: 3,
      lateTrades: 1,
      legsWithUser: 7,
      noUserLegs: 2,
      distinctBuyers: 4,
      distinctSellers: 2,
      solLegs: 7,
      solLegShareBps: 7_777, // 7 of 9: 7,777.8
      buyLamports: 2_100n,
      sellLamports: 350n,
      netLamports: 1_750n,
      medianBuyLamports: 300n, // 200 200 300 400 1,000
      topBuyerShareBps: 3_637, // 400 of the 1,100 with a user: 3,636.4
      sameSlotBuyShareBps: 6_667, // 4 of 6 buys: slots 10 and 13
      identicalSizeShareBps: 4_000, // 2 of 5 SOL buys
      unsizedLegs: 0,
      leftOutLegs: 0,
    });
  });

  it('distinct buyers and sellers are the tags of legs with one: no-user legs are no user at all (P: counted as one)', () => {
    const w = minute([{ user: null }, { user: null }, { user: null, side: 'sell' }]);
    assert.deepEqual([w.legs, w.legsWithUser, w.noUserLegs, w.distinctBuyers, w.distinctSellers], [3, 0, 3, 0, 0]);
    const mixed = minute([{ user: 1 }, { user: 1 }, { user: 2 }, { user: null }, { user: 1, side: 'sell' }, { user: 1, side: 'sell' }]);
    assert.deepEqual([mixed.legsWithUser, mixed.noUserLegs, mixed.distinctBuyers, mixed.distinctSellers], [5, 1, 2, 1]);
  });

  it('solLegShareBps is rounded down: 2 of 3 is 6,666; no SOL leg 0; all 10,000', () => {
    assert.equal(minute([{}, {}, { quote: 'other' }]).solLegShareBps, 6_666);
    assert.equal(minute([{ quote: 'other' }]).solLegShareBps, 0);
    assert.equal(minute([{}, { side: 'sell' }]).solLegShareBps, 10_000);
  });

  it('non-SOL legs count as legs, buys, sells and users, and in no lamport metric, whatever their lamports say (P: counted as 0); a SOL leg with unknown lamports the same (reading R66)', () => {
    for (const odd of [
      { quote: 'other' as const },
      { quote: 'other' as const, lamports: 0 },
      { quote: 'other' as const, lamports: 9_000 },
      { quote: 'sol' as const, lamports: null },
    ]) {
      const w = minute([{ user: 1, lamports: 100 }, { user: 2, lamports: 300 }, { user: 3, ...odd }, { user: 4, side: 'sell', ...odd }]);
      assert.deepEqual([w.legs, w.buys, w.sells, w.distinctBuyers, w.distinctSellers], [4, 3, 1, 3, 1], textOf(odd));
      assert.deepEqual([w.solLegs, w.solLegShareBps, w.buyLamports, w.sellLamports, w.netLamports], [2, 5_000, 400n, 0n, 400n], textOf(odd));
      assert.deepEqual([w.medianBuyLamports, w.topBuyerShareBps, w.identicalSizeShareBps], [100n, 7_500, 0], textOf(odd));
    }
  });

  it('netLamports is buys minus sells, below zero when sells are larger', () => {
    const w = minute([{ lamports: 100 }, { side: 'sell', lamports: 250 }]);
    assert.deepEqual([w.buyLamports, w.sellLamports, w.netLamports], [100n, 250n, -150n]);
  });

  it('medianBuyLamports is the lower median of the SOL buys, by number (P: the upper one; the mean; sorted as text)', () => {
    const median = (...sizes: number[]): bigint | null => minute(sizes.map((lamports: number, i: number) => ({ lamports, user: i }))).medianBuyLamports;
    assert.equal(median(400, 100, 300, 200), 200n);
    assert.equal(median(300, 100), 100n);
    assert.equal(median(7), 7n);
    assert.equal(median(100, 9, 10), 10n);
    assert.equal(median(5, 5, 1, 1, 1), 1n);
    assert.equal(minute([{ side: 'sell', lamports: 50 }, { quote: 'other' }]).medianBuyLamports, null, 'no SOL buy');
  });

  it('topBuyerShareBps: one user\'s SOL buys together over the SOL buys that have a user, rounded up (P: rounded down; over every SOL buy; per leg)', () => {
    const top = (legs: readonly Omit<LegSpec, 'at'>[]): number | null => minute(legs).topBuyerShareBps;
    assert.equal(top([{ user: 1, lamports: 4 }, { user: 2, lamports: 3 }, { user: 3, lamports: 2 }, { user: 4, lamports: 2 }]), 3_637, '4 of 11: 3,636.4');
    assert.equal(top([{ user: 1, lamports: 30 }, { user: 2, lamports: 40 }, { user: 1, lamports: 30 }]), 6_000, 'user 1 bought twice');
    assert.equal(top([{ user: 1, lamports: 30 }, { user: 2, lamports: 10 }, { user: null, lamports: 960 }]), 7_500, 'no-user buys leave the denominator, which makes the share larger');
    assert.equal(top([{ user: 1, lamports: 30 }, { user: 2, lamports: 10, side: 'sell' }, { user: 2, lamports: 10 }]), 7_500, 'sells are not buys');
    assert.equal(top([{ user: 1, lamports: 1 }]), 10_000);
    assert.equal(top([{ user: null, lamports: 5 }, { user: 1, quote: 'other' }, { user: 2, side: 'sell' }]), null, 'no SOL buy with a user');
    assert.equal(top([{ user: 1, lamports: 0 }, { user: 2, lamports: 0 }]), null, 'nothing bought (reading R67)');
  });

  it('sameSlotBuyShareBps: the buys, of any quote, that share their slot with another buy, over all buys, rounded up (P: rounded down; sells counted; SOL buys only)', () => {
    const share = (legs: readonly Omit<LegSpec, 'at'>[]): number | null => minute(legs).sameSlotBuyShareBps;
    assert.equal(share([{ slot: 1 }, { slot: 1 }, { slot: 2 }, { slot: 3 }, { slot: 4 }, { slot: 5 }]), 3_334, '2 of 6: 3,333.3');
    assert.equal(share([{ slot: 1 }, { slot: 1, side: 'sell' }, { slot: 2 }]), 0);
    assert.equal(share([{ slot: 1, quote: 'other' }, { slot: 1 }, { slot: 1, user: null }]), 10_000);
    assert.equal(share([{ slot: 1 }]), 0);
    assert.equal(share([{ side: 'sell' }]), null);
    // another mint's buy in the slot is not this mint's
    const book = bookOf([{ at: E - 5, slot: 77 }, { at: E - 5, slot: 77, mint: 1 }]);
    assert.equal(win(snap(book), 1).sameSlotBuyShareBps, 0);
  });

  it('identicalSizeShareBps: the SOL buys whose lamports another SOL buy equals, over all SOL buys, rounded up (P: rounded down; over all buys)', () => {
    const share = (legs: readonly Omit<LegSpec, 'at'>[]): number | null => minute(legs).identicalSizeShareBps;
    assert.equal(share([{ lamports: 1 }, { lamports: 1 }, { lamports: 2 }, { lamports: 3 }, { lamports: 4 }, { lamports: 5 }, { quote: 'other' }]), 3_334, '2 of 6');
    assert.equal(share([{ lamports: 1 }, { lamports: 1, side: 'sell' }, { lamports: 2 }]), 0);
    assert.equal(share([{ lamports: 6 }, { lamports: 6, user: null }, { lamports: 6 }]), 10_000);
    assert.equal(share([{ quote: 'other' }, { side: 'sell' }]), null);
  });

  it('"another buy" is another buy of the same window (reading R68)', () => {
    const s = snap(bookOf([{ at: E - 60_001, slot: 9, lamports: 5 }, { at: E - 60_000, slot: 9, lamports: 5 }]));
    assert.deepEqual(s.windows.map((w: FlowWindow) => [w.sameSlotBuyShareBps, w.identicalSizeShareBps]), [[0, 0], [10_000, 10_000], [10_000, 10_000]]);
  });

  it('sums and shares are exact at and past the u64 range, and never throw (reading R75)', () => {
    const w = minute([{ user: 1, lamports: U64 }, { user: 2, lamports: U64 - 1n }, { user: 3, lamports: U64 }, { user: 4, side: 'sell', lamports: U64 }, { user: 4, side: 'sell', lamports: 1 }]);
    assert.deepEqual([w.buyLamports, w.sellLamports, w.netLamports], [3n * U64 - 1n, U64 + 1n, 2n * U64 - 2n]);
    assert.deepEqual([w.medianBuyLamports, w.topBuyerShareBps, w.identicalSizeShareBps], [U64, 3_334, 6_667]);
  });
});

describe('acceleration (s.20.8)', () => {
  /** Buys by the given users in the last minute, and in the five before it. */
  const flow = (recent: readonly (number | null)[], prior: readonly (number | null)[], more: readonly LegSpec[] = []): LegSpec[] => [
    ...recent.map((user: number | null) => ({ at: E - 10_000, user })),
    ...prior.map((user: number | null) => ({ at: E - 200_000, user })),
    ...more,
  ];
  const accel = (legs: readonly LegSpec[], gaps: readonly GapEvent[] = [], c: Partial<SnapshotContext> = {}): number | null => snap(bookOf(legs, gaps), NOW, c).accelerationBps;

  it('distinct buyers of the last minute x 5 over those of the five minutes before, rounded down (P: up)', () => {
    assert.equal(accel(flow([1, 2], [3, 4, 5])), 33_333, '2 x 5 / 3');
    assert.equal(accel(flow([1], [3, 4, 5])), 16_666, '5 / 3: 16,666.7');
    assert.equal(accel(flow([1, 1, 1], [1, 1, 2])), 25_000, 'a user counts once in each span, and in both');
    assert.equal(accel(flow([], [1, 2])), 0);
    assert.equal(accel(flow([1], [2, 3, 4, 5, 6])), 10_000, 'the same pace');
  });

  it('null when nobody bought in the five minutes before', () => {
    assert.equal(accel(flow([1, 2], [])), null);
    assert.equal(accel(flow([1, 2], [null], [{ at: E - 200_000, user: 3, side: 'sell' }, { at: E - 200_000, user: 4, late: true }])), null, 'a no-user buy, a sell and a late buy are no buyer');
  });

  it('late legs are in neither span (P: late in); sells and no-user buys are no buyer; a non-SOL buyer is one', () => {
    const more: LegSpec[] = [
      { at: E - 10_000, user: 10, late: true },
      { at: E - 10_000, user: 11, side: 'sell' },
      { at: E - 10_000, user: null },
    ];
    assert.equal(accel(flow([1], [3, 4], more)), 25_000);
    assert.equal(accel(flow([1], [3, 4], more.map((l: LegSpec) => ({ ...l, at: E - 200_000 })))), 25_000);
    assert.equal(accel(flow([1], [3, 4], [{ at: E - 10_000, user: 12, quote: 'other' }])), 50_000);
    assert.equal(accel(flow([1], [3], [{ at: E - 200_000, user: 12, quote: 'other' }])), 25_000);
  });

  it('the spans are [E - 1 min, E) and [E - 6 min, E - 1 min), each with a closed start and an open end (P: the 5-minute window taken as the one before)', () => {
    const base = flow([], [1]);
    for (const [at, value] of [
      [E, 0],
      [E - 1, 50_000],
      [E - 60_000, 50_000],
      [E - 60_001, 0],
    ] as const) {
      assert.equal(accel([...base, { at, user: 2 }]), value, `E ${String(at - E)}`);
    }
    for (const [at, value] of [
      [E - 60_000, null], // both buyers in the last minute
      [E - 60_001, 50_000],
      [E - 360_000, 50_000],
      [E - 360_001, null],
    ] as const) {
      assert.equal(accel([{ at: E - 1, user: 1 }, { at, user: 2 }]), value, `E ${String(at - E)}`);
    }
  });

  it('null when either span is not complete, though the 1 and 5 minute windows are (P: judged by the windows)', () => {
    const legs = flow([1, 2], [3]);
    assert.equal(accel(legs), 100_000);
    const early = snap(bookOf(legs, [gapOf({ from: E - 359_000, to: E - 358_000 })]));
    assert.deepEqual([early.accelerationBps, ...whys(early)], [null, 'gap-free', 'gap-free', 'slot-unknown'], 'a gap in the first of the five minutes');
    assert.equal(accel(legs, [gapOf({ from: E - 370_000, to: E - 360_001 })]), 100_000, 'a gap before the five minutes');
    assert.equal(accel(legs, [gapOf({ from: E - 370_000, to: E - 360_000 })]), null);
    assert.equal(accel(legs, [gapOf({ from: E - 30_000, to: E - 29_000 })]), null, 'a gap in the last minute');
    assert.equal(accel(legs, [], { pendingSince: E - 1 }), null);
    assert.equal(accel(legs, [], { pendingSince: E }), 100_000);
    assert.equal(accel(legs, [], { ring: steadyFrom(E - 360_000) }), 100_000);
    assert.equal(accel(legs, [], { ring: steadyFrom(E - 359_999) }), null, 'P105: the five minutes began before the ring');
  });

  it('spans complete by the audit (rule (b)) are complete: the ratio is given', () => {
    const gaps = [lossAt(E - 300_000, E - 299_000), lossAt(E - 30_000, E - 29_000)];
    const seg = (seen: number): SnapshotContext['segments'] => [
      segOf({ at: NOW - 200_000, lower: steadySlot(E - 700_000), upper: steadySlot(E - 100_000), seen: 100, slot: steadySlot(E - 200_000), hole: true }),
      segOf({ at: NOW, lower: steadySlot(E - 100_000) + 1n, upper: steadySlot(E + 200_000), seen, unseen: 100 - seen, slot: steadySlot(E - 30_000) }),
    ];
    const s = snap(bookOf(flow([1, 2], [3]), gaps), NOW, { segments: seg(95) });
    assert.deepEqual([s.accelerationBps, win(s, 1).why, win(s, 1).gapFree, win(s, 1).coverageBps], [100_000, 'audited', false, 9_500]);
    assert.equal(snap(bookOf(flow([1, 2], [3]), gaps), NOW, { segments: seg(94) }).accelerationBps, null);
  });
});

describe('gaps in a window (s.20.3, s.20.8, s.20.9)', () => {
  const LEGS: readonly LegSpec[] = [{ at: E - 1 }];

  it('a window shows the codes of the gaps that touch it, once each; a gap shows in the windows it touches only', () => {
    const s = snap(
      bookOf(LEGS, [
        gapOf({ code: 'shed', from: E - 20_000, to: E - 10_000 }),
        gapOf({ code: 'shed', from: E - 9_000, to: E - 8_000 }),
        gapOf({ code: 'malformed', from: E - 100_000, to: E - 90_000, count: 7 }),
        gapOf({ code: 'dedupe-overflow', from: E - 800_000, to: E - 700_000 }),
        gapOf({ code: 'oversize', from: E, to: E + 5_000 }), // after every window
        gapOf({ code: 'late-id', from: E - 950_000, to: E - 900_001 }), // before every window
      ]),
    );
    assert.deepEqual(s.windows.map(codes), [['shed'], ['malformed', 'shed'], ['dedupe-overflow', 'malformed', 'shed']]);
    assert.deepEqual(whys(s), ['slot-unknown', 'slot-unknown', 'hard-gap']);
  });

  it('a gap counts for every mint, whether its window has legs or not, also for a mint first traded after it', () => {
    const book = bookOf([{ at: E - 300_000, mint: 1 }], [gapOf({ code: 'stream-down', from: E - 50_000, to: E - 40_000 })]);
    book.add(leg({ at: E - 10, mint: 2 }));
    for (const m of [1, 2]) {
      assert.deepEqual(codes(win(snap(book, NOW, {}, mintOf(m)), 1)), ['stream-down']);
    }
  });

  it('a closed gap leaves a window as soon as it ends before it: the 15-minute window at 910,000 ms after its end still shows it, 1 ms later not', () => {
    const end = 500_000;
    const book = bookOf([{ at: end + 899_000 }], [gapOf({ code: 'pool-unresolved', from: end - 1_000, to: end })]);
    for (const [now, whyOf] of [
      [end + LIFE, 'hard-gap'],
      [end + LIFE + 1, 'gap-free'],
    ] as const) {
      book.expire(now);
      const w = win(snap(book, now), 15);
      assert.deepEqual([w.why, codes(w)], [whyOf, whyOf === 'hard-gap' ? ['pool-unresolved'] : []]);
    }
  });

  it('an open gap touches every window that ends after its start, however long it lasts, until it comes closed (P: expired by its start; kept beside the closed one)', () => {
    const start = 1_000;
    const book = bookOf(LEGS);
    book.gap(gapOf({ code: 'logs-missing', from: start, to: null }));
    for (const now of [500_000, 1_000_000, NOW - 1]) {
      book.expire(now);
    }
    const open = snap(book);
    assert.deepEqual(whys(open), ['open-gap', 'open-gap', 'open-gap']);
    assert.deepEqual(open.windows.map(codes), [['logs-missing'], ['logs-missing'], ['logs-missing']]);
    book.gap(gapOf({ code: 'logs-missing', from: start, to: E - 60_001 }));
    const closed = snap(book);
    assert.deepEqual(whys(closed), ['gap-free', 'slot-unknown', 'slot-unknown'], 'closed 1 ms before the last minute');
    assert.deepEqual(closed.windows.map(codes), [[], ['logs-missing'], ['logs-missing']]);
  });

  it('closing one open gap leaves the others open; a closed gap of the same code with another start ends nothing (reading R72)', () => {
    const book = bookOf(LEGS, [gapOf({ code: 'logs-missing', from: 1_000, to: null }), gapOf({ code: 'stream-down', from: 2_000, to: null })]);
    book.gap(gapOf({ code: 'logs-missing', from: 1_000, to: 3_000 }));
    assert.deepEqual(codes(win(snap(book), 1)), ['stream-down']);
    book.gap(gapOf({ code: 'stream-down', from: 1_500, to: 1_800 }));
    assert.deepEqual([win(snap(book), 1).why, codes(win(snap(book), 1))], ['open-gap', ['stream-down']]);
    book.gap(gapOf({ code: 'stream-down', from: 2_000, to: 4_000 }));
    assert.deepEqual([win(snap(book), 1).why, codes(win(snap(book), 1))], ['gap-free', []]);
  });

  it('a gap opened again after it closed is open again', () => {
    const book = bookOf(LEGS, [
      gapOf({ code: 'stream-down', from: 1_000, to: null }),
      gapOf({ code: 'stream-down', from: 1_000, to: 2_000 }),
      gapOf({ code: 'stream-down', from: E - 5_000, to: null }),
    ]);
    assert.deepEqual(whys(snap(book)), ['open-gap', 'open-gap', 'open-gap']);
  });

  it('P141: a window that no gap touches, of which the audit saw 94 of 100, is not complete and gives no acceleration (P: gap-free); at 95 it is, with the coverage; the windows that hold none of its entries stay as they were', () => {
    const legs: readonly LegSpec[] = [{ at: E - 1, user: 1 }, { at: E - 200_000, user: 2 }];
    const at = (seen: number): CrowdFlowSnapshot => snap(bookOf(legs), NOW, { segments: [segOf({ at: NOW, lower: steadySlot(E - 700_000), upper: steadySlot(E + 1_000), seen, unseen: 100 - seen, slot: steadySlot(E - 200_000) })] });
    const [low, good] = [at(94), at(95)];
    assert.deepEqual(low.windows.map((w: FlowWindow) => [w.why, w.complete, w.gapFree, w.coverageBps]), [['gap-free', true, true, null], ['coverage-low', false, false, 9_400], ['coverage-low', false, false, 9_400]]);
    assert.deepEqual(good.windows.map((w: FlowWindow) => [w.why, w.complete, w.gapFree, w.coverageBps]), [['gap-free', true, true, null], ['gap-free', true, true, 9_500], ['gap-free', true, true, 9_500]]);
    assert.deepEqual([low.accelerationBps, good.accelerationBps], [null, 50_000]);
  });

  it('two gaps are judged apart: slots that lie between two excused gaps need no audit', () => {
    const gaps = [lossAt(E - 50_000, E - 49_000), lossAt(E - 800_000, E - 799_000)];
    const segments = [
      segOf({ at: NOW - 700_000, lower: steadySlot(E - 900_000), upper: steadySlot(E - 700_000), seen: 60, slot: steadySlot(E - 750_000), hole: true }),
      segOf({ at: NOW, lower: steadySlot(E - 200_000), upper: steadySlot(E + 100_000), seen: 100, slot: steadySlot(E - 30_000), hole: true }),
    ];
    assert.deepEqual(whys(snap(bookOf(LEGS, gaps), NOW, { segments })), ['audited', 'audited', 'audited']);
  });

  it('a mint-evicted gap shows and counts for its own mint only', () => {
    const book = bookOf([...LEGS, { at: E - 1, mint: 1 }], [gapOf({ code: 'mint-evicted', from: E - 30_000, to: E - 20_000, mint: mintOf(1) })]);
    assert.deepEqual([whys(snap(book)), snap(book).windows.map(codes)], [['gap-free', 'gap-free', 'gap-free'], [[], [], []]]);
    const own = snap(book, NOW, {}, mintOf(1));
    assert.deepEqual([whys(own), own.windows.map(codes)], [['hard-gap', 'hard-gap', 'hard-gap'], [['mint-evicted'], ['mint-evicted'], ['mint-evicted']]]);
  });
});

describe('what the context brings (P105, P108, P111)', () => {
  it('pendingSince: at E - 1 no window is complete, at E every one is (it is compared with each window\'s end); a leg waiting from long ago is still waiting', () => {
    const book = bookOf([{ at: E - 1 }]);
    assert.deepEqual(whys(snap(book, NOW, { pendingSince: E - 1 })), ['pending', 'pending', 'pending']);
    assert.deepEqual(whys(snap(book, NOW, { pendingSince: E })), ['gap-free', 'gap-free', 'gap-free']);
    assert.deepEqual(whys(snap(book, NOW, { pendingSince: 0 })), ['pending', 'pending', 'pending']);
    assert.deepEqual(whys(snap(book, NOW, { pendingSince: null })), ['gap-free', 'gap-free', 'gap-free']);
  });

  it('a ring that starts inside a window: that window is \'slot-unknown\', the shorter ones are not (P105)', () => {
    const book = bookOf([{ at: E - 1 }]);
    assert.deepEqual(whys(snap(book, NOW, { ring: steadyFrom(E - 300_000) })), ['gap-free', 'gap-free', 'slot-unknown']);
    assert.deepEqual(whys(snap(book, NOW, { ring: steadyFrom(E - 299_999) })), ['gap-free', 'slot-unknown', 'slot-unknown']);
    assert.deepEqual(whys(snap(book, NOW, { ring: NO_RING })), ['slot-unknown', 'slot-unknown', 'slot-unknown']);
  });

  it('firstSeenMono and the evidence are handed through as they are, copied; watermarkSlot is the ring\'s slot at atMono (reading R69)', () => {
    const book = bookOf([{ at: E - 1 }]);
    const evidence = { fomoSignalOpen: false, baselineReady: true, auditAgeMs: 90_000 as number | null, auditCoverageBps: 9_700 as CrowdFlowSnapshot['evidence']['auditCoverageBps'] };
    const given = { fomoSignalOpen: false, baselineReady: true, auditAgeMs: 90_000, auditCoverageBps: 9_700 };
    const s = snap(book, NOW, { firstSeenMono: 123.5, evidence, ring: ringOf([[0, 5], [E, 6], [NOW, 7], [NOW + 1, 8]]) });
    assert.deepEqual([s.firstSeenMono, s.evidence, s.watermarkSlot], [123.5, given, 7n]);
    evidence.auditAgeMs = null;
    evidence.auditCoverageBps = null;
    evidence.fomoSignalOpen = true;
    assert.deepEqual(s.evidence, given, 'the caller\'s object changing later changes no snapshot');
    const none = snap(book, NOW, { ring: NO_RING });
    assert.deepEqual([none.firstSeenMono, none.evidence, none.watermarkSlot], [null, EVIDENCE, null]);
  });

  it('a snapshot has the design\'s fields and no other', () => {
    const s = snap(bookOf([{ at: E - 1 }]));
    assert.deepEqual(Object.keys(s).sort(), ['accelerationBps', 'atMono', 'evidence', 'firstSeenMono', 'mint', 'watermarkSlot', 'windows']);
    assert.ok(!textOf(s).includes(userTag(0)), 'no tag (D13)');
  });

  it('the same mint asked again at the same time answers from what it is given now: other gaps, legs, ring, segments and pendingSince (P: an answer kept)', () => {
    const loss = lossAt(E - 30_000, E - 29_000);
    const book = bookOf([{ at: E - 1, user: 1 }]);
    const segments = [segOf({ at: NOW, lower: steadySlot(E - 200_000), upper: steadySlot(E + 200_000), seen: 95, unseen: 5, slot: steadySlot(E - 30_000) })];
    const why = (c: Partial<SnapshotContext> = {}): string => win(snap(book, NOW, c), 1).why;
    assert.equal(why(), 'gap-free');
    assert.equal(why({ pendingSince: 5 }), 'pending');
    assert.equal(why({ ring: NO_RING }), 'slot-unknown');
    assert.equal(why(), 'gap-free');
    book.gap(loss);
    assert.equal(why(), 'unaudited');
    assert.equal(why({ segments }), 'audited');
    assert.equal(why({ segments: [] }), 'unaudited');
    assert.equal(why({ segments, ring: NO_RING }), 'slot-unknown');
    book.gap(gapOf({ code: 'dedupe-overflow', from: E - 5, to: E - 5 }));
    assert.equal(why({ segments }), 'hard-gap');
    assert.equal(win(snap(book), 1).distinctBuyers, 1);
    book.add(leg({ at: E - 1, user: 2 }));
    assert.equal(win(snap(book), 1).distinctBuyers, 2, 'a leg released between two snapshots of one time');
    assert.equal(snap(book, NOW, { firstSeenMono: 1 }).firstSeenMono, 1);
    assert.equal(snap(book, NOW, { firstSeenMono: 2 }).firstSeenMono, 2);
  });

  it('a snapshot changes nothing in the book, and later legs and gaps change no snapshot already given', () => {
    const book = bookOf([{ at: E - 1, user: 1 }]);
    const first = snap(book);
    const before = textOf(first);
    assert.equal(textOf(snap(book)), before);
    book.add(leg({ at: E - 2, user: 2 }));
    book.gap(gapOf({ from: E - 5, to: null }));
    book.expire(NOW + LIFE);
    assert.equal(textOf(first), before);
  });
});

describe('a leg released late (s.20.7, s.20.8)', () => {
  it('a pending leg added after newer ones counts at its own receive time: the snapshot is the same as in order', () => {
    const legs: readonly LegSpec[] = [
      { at: E - 350_000, user: 1, lamports: 10, slot: 1 },
      { at: E - 59_000, user: 2, lamports: 20, slot: 2 },
      { at: E - 58_000, user: 1, lamports: 30, slot: 3 },
      { at: E - 10, user: 3, lamports: 30, slot: 3, late: true },
    ];
    const inOrder = snap(bookOf(legs));
    assert.deepEqual(legsIn(inOrder), [3, 3, 4]);
    for (const order of [[3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) {
      const book = createFlowBook();
      for (const k of order) {
        book.add(leg(legs[k] as LegSpec));
      }
      assert.deepEqual(snap(book), inOrder, order.join(' '));
    }
  });
});

describe('the mint cap (s.20.8)', () => {
  const CAP = 2_000;
  /** Mints 0 to 1,999, one buy each by a user of its own, mint i at `first` + i. */
  const full = (first: number, skip = new Map<number, number>()): FlowBook => {
    const book = createFlowBook();
    for (let i = 0; i < CAP; i += 1) {
      book.add(leg({ mint: i, at: skip.get(i) ?? first + i, user: i }));
    }
    return book;
  };
  const T = 3_000_000;

  it('2,000 mints are held; one more evicts the least recently traded, with its tag, and no other (P: the oldest first seen; recency not refreshed)', () => {
    const book = full(T);
    assert.deepEqual([book.mints().length, book.tagCount()], [CAP, CAP]);
    book.add(leg({ mint: 0, at: T + 5_000, user: 0 })); // the oldest trades again
    assert.deepEqual([book.mints().length, book.tagCount()], [CAP, CAP], 'a held mint evicts nobody');
    book.add(leg({ mint: CAP, at: T + 5_001, user: CAP }));
    const held = new Set(book.mints());
    assert.deepEqual([held.size, held.has(mintOf(0)), held.has(mintOf(1)), held.has(mintOf(2)), held.has(mintOf(CAP))], [CAP, true, false, true, true]);
    assert.equal(book.tagCount(), CAP, 'user 1\'s tag left with mint 1');
    assert.equal(book.snapshot(mintOf(1), T + 5_001 + SETTLE + 1, context()), null, 'no leg held');
  });

  it('a leg released late is no fresh trade: its mint is still the least recently traded, and a mint with a newer leg is not made older by it (reading R70)', () => {
    const book = full(T);
    book.add(leg({ mint: 0, at: T - 50, user: 0 })); // mint 0's newest leg is still the oldest of all
    book.add(leg({ mint: 7, at: T - 100, user: 7 })); // mint 7's newest leg is T + 7
    book.add(leg({ mint: CAP, at: T + 5_000, user: CAP }));
    const held = new Set(book.mints());
    assert.deepEqual([held.has(mintOf(0)), held.has(mintOf(1)), held.has(mintOf(7))], [false, true, true]);
  });

  it('the evicted mint has a hard gap of its own, [the eviction - 910,000 ms, the eviction]; every other mint stays gap-free (P: a gap for every mint)', () => {
    const book = full(T);
    const evicted = T + 5_000;
    book.add(leg({ mint: CAP, at: evicted, user: CAP })); // mint 0 leaves
    book.expire(evicted);
    book.add(leg({ mint: 0, at: evicted + 1, user: 9_000 })); // and trades again (mint 1 leaves)
    const at = (now: number, mint = 0): CrowdFlowSnapshot => {
      book.expire(now);
      return snap(book, now, {}, mintOf(mint));
    };
    const early = at(evicted + SETTLE + 2);
    assert.deepEqual([whys(early), early.windows.map(codes), early.accelerationBps], [['hard-gap', 'hard-gap', 'hard-gap'], [['mint-evicted'], ['mint-evicted'], ['mint-evicted']], null]);
    assert.deepEqual(legsIn(early), [1, 1, 1]);
    assert.deepEqual(whys(at(evicted + SETTLE + 2, 5)), ['gap-free', 'gap-free', 'gap-free'], 'another mint');
    assert.deepEqual(snap(book, evicted + SETTLE + 2, {}, mintOf(CAP)).windows.map(codes), [[], [], []], 'the mint that took its place');
    for (const [minutes, expected] of [
      [1, ['gap-free', 'hard-gap', 'hard-gap']],
      [5, ['gap-free', 'gap-free', 'hard-gap']],
      [15, ['gap-free', 'gap-free', 'gap-free']],
    ] as const) {
      const leaves = evicted + SETTLE + minutes * MIN; // the window starts at the eviction: the last one the gap touches
      assert.equal(win(at(leaves), minutes).why, 'hard-gap', `${String(minutes)} min, at the edge`);
      assert.deepEqual(whys(at(leaves + 1)), [...expected], `${String(minutes)} min, 1 ms later`);
    }
  });

  it('an eviction by a leg released late still marks the evicted mint up to the newest time the book was shown (reading R71)', () => {
    const book = full(T - 500_000, new Map([[0, T - 600_000]]));
    book.expire(T);
    book.add(leg({ mint: CAP, at: T - 30_000, user: CAP })); // mint 0 leaves at T, not 30 s before
    book.add(leg({ mint: 0, at: T + 1, user: 0 }));
    assert.deepEqual(whys(snap(book, T + SETTLE + MIN, {}, mintOf(0))), ['hard-gap', 'hard-gap', 'hard-gap']);
    assert.equal(win(snap(book, T + SETTLE + MIN + 1, {}, mintOf(0)), 1).why, 'gap-free');
  });
});

describe('what a window left out (P149)', () => {
  const counted = (s: CrowdFlowSnapshot): (readonly [number, number])[] => s.windows.map((w: FlowWindow) => [w.unsizedLegs, w.leftOutLegs] as const);
  const withOuts = (legs: readonly LegSpec[], outs: readonly LeftOut[]): FlowBook => {
    const book = bookOf(legs);
    outs.forEach((l: LeftOut) => book.leftOut(l));
    return book;
  };

  it('by the window\'s own bounds, a closed start and an open end, each kind (P: a closed end; ending at now)', () => {
    for (const why of ['unsized', 'other'] as const) {
      for (const [at, inside] of [
        [E - 1, [1, 1, 1]],
        [E, [0, 0, 0]],
        [NOW, [0, 0, 0]],
        [E - 60_000, [1, 1, 1]],
        [E - 60_001, [0, 1, 1]],
        [E - 300_000, [0, 1, 1]],
        [E - 300_001, [0, 0, 1]],
        [E - 900_000, [0, 0, 1]],
      ] as const) {
        const [u, o] = why === 'unsized' ? [1, 0] : [0, 1];
        assert.deepEqual(counted(snap(withOuts([{ at: E - 1 }], [outOf(at, why)]))), inside.map((n) => [n * u, n * leftOutCount(u, o)]), `${why} at E ${String(at - E)}`);
      }
    }
  });

  it('two unsized and three others: unsizedLegs 2, and leftOutLegs what R350 says; another coin\'s are its own', () => {
    const outs = [outOf(E - 5), outOf(E - 4, 'other'), outOf(E - 3), outOf(E - 2, 'other'), outOf(E - 1, 'other'), outOf(E - 1, 'unsized', 1)];
    const book = withOuts([{ at: E - 1 }, { at: E - 1, mint: 1 }], outs);
    assert.deepEqual(counted(snap(book)), Array.from({ length: 3 }, () => [2, leftOutCount(2, 3)]));
    assert.deepEqual(counted(snap(book, NOW, {}, mintOf(1))), Array.from({ length: 3 }, () => [1, leftOutCount(1, 0)]));
  });

  it('they change no other number, no completeness, no tag and no mint (P: counted as a leg, or as a sale of size 0)', () => {
    const legs: readonly LegSpec[] = [{ at: E - 5, user: 1, lamports: 70 }, { at: E - 100_000, user: 2, lamports: 30 }, { at: E - 4, user: null, side: 'sell' }];
    const [plain, book] = [bookOf(legs), withOuts(legs, [outOf(E - 5), outOf(E - 90_000, 'other'), outOf(E - 1)])];
    const bare = (s: CrowdFlowSnapshot): unknown => ({ ...s, windows: s.windows.map(({ unsizedLegs: _u, leftOutLegs: _l, ...w }: FlowWindow) => w) });
    // the legs' slots are numbered as they are built: only whether two share one counts, and none do
    assert.deepEqual(bare(snap(book)), bare(snap(plain)));
    assert.deepEqual([book.tagCount(), book.mints(), book.sharedSuspects(NOW)], [plain.tagCount(), plain.mints(), 0]);
    assert.notDeepEqual(counted(snap(book)), counted(snap(plain)));
  });

  it('a coin with left-out legs only has no snapshot and is not in mints() (P: a snapshot of empty windows); its first leg brings both, the left-out ones told before it counted', () => {
    const book = withOuts([{ at: E - 1, mint: 1 }], [outOf(E - 50), outOf(E - 40, 'other')]);
    assert.equal(book.snapshot(mintOf(0), NOW, context()), null);
    assert.deepEqual([book.mints(), book.tagCount()], [[mintOf(1)], 1]);
    book.add(leg({ at: E - 30 }));
    assert.deepEqual([...book.mints()].sort(), [mintOf(0), mintOf(1)].sort());
    assert.deepEqual(counted(snap(book))[0], [1, leftOutCount(1, 1)]);
  });

  it('and so again when its last leg has expired and a left-out one is still young', () => {
    const T = 1_000;
    const book = withOuts([{ at: T, user: 1 }], [outOf(T + 500_000)]);
    book.expire(T + LIFE);
    assert.deepEqual(counted(snap(book, T + LIFE)), [[0, 0], [0, 0], [1, leftOutCount(1, 0)]]);
    for (const expired of [false, true]) {
      if (expired) {
        book.expire(T + LIFE + 1);
        assert.deepEqual([book.mints(), book.tagCount()], [[], 0]);
      }
      assert.equal(book.snapshot(mintOf(0), T + LIFE + 1, context()), null, `expire ran: ${String(expired)}`);
    }
  });

  it('one that comes late counts at its own time; one without a finite time, or already past 910,000 ms, is not taken and throws nothing (reading R362)', () => {
    const book = withOuts([{ at: E - 1 }], [outOf(E - 1), outOf(E - 400_000), outOf(E - 70_000)]);
    assert.deepEqual(counted(snap(book)), [1, 2, 3].map((n) => [n, leftOutCount(n, 0)]));
    for (const at of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, E - 1 - LIFE - 1]) {
      assert.doesNotThrow(() => book.leftOut(outOf(at)));
    }
    assert.deepEqual(counted(snap(book)), [1, 2, 3].map((n) => [n, leftOutCount(n, 0)]));
  });

  it('what it is handed stays the caller\'s, and the minute record has both counts', () => {
    const mine = { ...outOf(E - 5) };
    const book = withOuts([{ at: E - 1 }], [mine, outOf(E - 5, 'other')]);
    const s = snap(book);
    assert.ok(counted(s).every(([unsized, all]) => unsized !== all), 'told apart');
    assert.ok(!Object.isFrozen(mine));
    assert.deepEqual(minuteRecordOf(s).windows.map((w) => [w.unsizedLegs, w.leftOutLegs]), counted(s));
  });
});

describe('at most 20,000 legs over all coins (P147)', () => {
  const MAX = 20_000;
  const T = 3_000_000;
  /** `n` legs of coin `mint`, one every 10 ms up to T, all the same but for the time: built cheaply. */
  const fill = (book: FlowBook, mint: number, n: number, at = T): void => {
    const one = leg({ mint, at, user: mint });
    for (let i = n - 1; i >= 0; i -= 1) {
      book.add(Object.freeze({ ...one, monoMs: at - 10 * i }));
    }
  };
  const fillOut = (book: FlowBook, mint: number, n: number, at = T): void => {
    for (let i = n - 1; i >= 0; i -= 1) {
      book.leftOut(outOf(at - 10 * i, i % 2 === 0 ? 'unsized' : 'other', mint));
    }
  };
  const held = (book: FlowBook): number[] => [0, 1, 2, 3].filter((i) => book.mints().includes(mintOf(i)));
  const later = T + SETTLE + 1;
  /** The answers of coin i's windows, once it has a leg again. */
  const after = (book: FlowBook, i: number): readonly string[] => {
    book.add(leg({ mint: i, at: T, user: 50 + i }));
    return whys(snap(book, later, {}, mintOf(i)));
  };
  const HARD = ['hard-gap', 'hard-gap', 'hard-gap'];
  const FREE = ['gap-free', 'gap-free', 'gap-free'];

  it('20,000 are held; one more and the coin that holds the most leaves, with its tag and a hard gap of its own; no other coin does (P: >=; the one just traded, or the least recently traded; no gap)', () => {
    const book = createFlowBook();
    fill(book, 1, 7_000, T - 500);
    fill(book, 0, 8_000);
    fill(book, 2, 5_000, T - 1_000);
    assert.deepEqual([held(book), book.tagCount()], [[0, 1, 2], 3]);
    book.add(leg({ mint: 3, at: T, user: 3 }));
    assert.deepEqual([held(book), book.tagCount()], [[1, 2, 3], 3], 'coin 0 held 8,000');
    assert.equal(book.snapshot(mintOf(0), later, context()), null);
    assert.deepEqual([after(book, 1), after(book, 2), after(book, 3)], [FREE, FREE, FREE]);
    assert.deepEqual([after(book, 0), codes(win(snap(book, later), 15))], [HARD, ['mint-evicted']]);
  });

  it('left-out legs count, in the 20,000 and in "the most" (reading R361; P: only legs)', () => {
    const book = createFlowBook();
    fill(book, 0, 9_000);
    fill(book, 1, 2_000);
    fillOut(book, 1, 9_000);
    assert.deepEqual(held(book), [0, 1]);
    book.leftOut(outOf(T, 'other', 0)); // the 20,001st is itself a left-out one
    assert.deepEqual(held(book), [0], 'coin 1 held 11,000');
    assert.deepEqual([after(book, 0), after(book, 1)], [FREE, HARD]);
  });

  it('the coin of the new leg leaves with it when it holds the most itself; the next legs of it are held again, under its gap', () => {
    const book = createFlowBook();
    fill(book, 0, 100);
    fill(book, 1, MAX - 100);
    assert.deepEqual(held(book), [0, 1]);
    book.add(leg({ mint: 1, at: T, user: 1 }));
    assert.deepEqual(held(book), [0]);
    assert.deepEqual([after(book, 1), legsIn(snap(book, later, {}, mintOf(1)))], [HARD, [1, 1, 1]]);
    assert.deepEqual(after(book, 0), FREE);
  });

  it('what left is counted no more: after an eviction there is room for as many as it held, and not one more (P: the count never lowered)', () => {
    const book = createFlowBook();
    fill(book, 0, 12_000);
    fill(book, 1, 8_000);
    book.add(leg({ mint: 2, at: T })); // coin 0 leaves: 8,001 are held
    fill(book, 3, 11_999);
    assert.deepEqual(held(book), [1, 2, 3]);
    book.add(leg({ mint: 2, at: T }));
    assert.deepEqual(held(book), [1, 2], 'coin 3 held 11,999');
  });

  it('legs and left-out ones past 910,000 ms are counted no more, from 1 ms after it (P149 "expire as legs do"; P: left-out ones kept for ever)', () => {
    for (const [now, evicted] of [
      [T + LIFE, true],
      [T + LIFE + 1, false],
    ] as const) {
      for (const kind of ['legs', 'left out'] as const) {
        const book = createFlowBook();
        for (let i = 0; i < MAX; i += 1) {
          if (kind === 'legs') {
            book.add(leg({ mint: 1, at: T, user: 1, slot: 5 }));
          } else {
            book.leftOut(outOf(T, 'unsized', 1));
          }
        }
        book.expire(now);
        book.add(leg({ mint: 0, at: now }));
        book.add(leg({ mint: 1, at: now }));
        const own = snap(book, now + SETTLE + 1, {}, mintOf(1));
        assert.equal(win(own, 1).why, evicted ? 'hard-gap' : 'gap-free', `${kind} at ${String(now - T)} ms`);
      }
    }
  });
});

describe('at most 500 eviction gaps by coin (P147)', () => {
  const CAP = 2_000;
  const T = 3_000_000;
  /** A full book, then `n` coins more, each of which evicts the oldest: coins 0 to n - 1. */
  const evicting = (n: number, at = T): FlowBook => {
    const book = createFlowBook();
    for (let i = 0; i < CAP + n; i += 1) {
      book.add(leg({ mint: i, at: at - 5_000 + i, user: i % 7 }));
    }
    return book;
  };
  const whyOf = (book: FlowBook, mint: number, now = T + 20_000): readonly string[] => whys(snap(book, now, {}, mintOf(mint)));
  const [HARD, FREE] = [['hard-gap', 'hard-gap', 'hard-gap'], ['gap-free', 'gap-free', 'gap-free']];

  it('500 mark their own coins only; the 501st makes them one gap that touches every coin, held, evicted or new (P: the oldest dropped; its own coin only)', () => {
    const book = evicting(500);
    book.add(leg({ mint: 2_499, at: T, user: 1 }));
    assert.deepEqual([whyOf(book, 501), whyOf(book, 2_000), whyOf(book, 2_499)], [FREE, FREE, FREE]);

    const more = evicting(501);
    for (const i of [501, 1_999, 2_000, 2_500]) {
      assert.deepEqual([whyOf(more, i), snap(more, T + 20_000, {}, mintOf(i)).windows.map(codes)], [HARD, [['mint-evicted'], ['mint-evicted'], ['mint-evicted']]], `coin ${String(i)}`);
    }
    more.add(leg({ mint: 0, at: T, user: 1 })); // evicted first of all, back again (another coin leaves for it)
    more.add(leg({ mint: 9_999, at: T, user: 1 })); // a coin nobody traded before
    assert.deepEqual([whyOf(more, 0), whyOf(more, 9_999)], [HARD, HARD], 'and no later eviction makes a coin complete');
  });

  it('the one gap reaches back as far as the first of those it stands for: a window that ends before the last eviction is not complete either', () => {
    const [last, now] = [T - 5_000 + CAP + 500, T - 2_000];
    assert.ok(now - SETTLE < last, 'the windows end before the 501st eviction');
    assert.deepEqual([whyOf(evicting(500), 501, now), whyOf(evicting(501), 501, now)], [FREE, HARD]);
  });

  it('the one gap leaves the windows as the others do: 15 minutes later a coin is gap-free, and evictions mark their own coin again', () => {
    const book = evicting(501);
    const next = T + 1_000_000;
    book.expire(next);
    for (let i = 0; i < CAP; i += 1) {
      book.add(leg({ mint: i, at: next + i, user: 1 }));
    }
    const now = next + CAP + SETTLE + 1;
    assert.deepEqual([whyOf(book, 0, now), whyOf(book, 1_999, now)], [FREE, FREE]);
    book.add(leg({ mint: 5_000, at: next + CAP, user: 1 })); // coin 0 leaves
    assert.deepEqual([whyOf(book, 1, now), whyOf(book, 5_000, now)], [FREE, FREE]);
    book.add(leg({ mint: 0, at: next + CAP, user: 1 })); // coin 1 leaves
    assert.deepEqual([whyOf(book, 0, now), whyOf(book, 2, now)], [HARD, FREE]);
  });

  it('gaps that have left the windows are not counted: 500 old ones and 500 new ones stay apart (P: counted for ever)', () => {
    const book = evicting(500);
    const next = T + 1_000_000;
    book.expire(next);
    for (let i = 0; i < CAP + 500; i += 1) {
      book.add(leg({ mint: i, at: next + i, user: 1 }));
    }
    assert.deepEqual(whyOf(book, 1_000, next + 20_000), FREE);
  });
});

describe('a leg finds its place by halving (P147)', () => {
  it('10,000 legs of one coin, then legs older than all, in the middle and newest: a few reads of the held ones\' times each, never a walk (P)', () => {
    let reads = 0;
    const watched = (at: number): FlowLeg => {
      const { monoMs: _at, ...rest } = leg({ at, user: 1, slot: 9 });
      return Object.freeze(Object.defineProperty(rest, 'monoMs', { enumerable: true, get: () => ((reads += 1), at) })) as unknown as FlowLeg;
    };
    const book = createFlowBook();
    for (let i = 0; i < 10_000; i += 1) {
      book.add(watched(E - 500_000 + 2 * i));
    }
    for (const at of [E - 600_000, E - 490_001, E - 400_000]) {
      reads = 0;
      book.add(leg({ at, user: 2 }));
      assert.ok(reads <= 200, `${String(reads)} reads for one leg`);
    }
    assert.deepEqual(legsIn(snap(book)), [0, 0, 10_003]);
  });

  it('many legs of one time, and late ones among them, give the windows of the legs in order', () => {
    const specs = Array.from({ length: 300 }, (_v: unknown, i: number): LegSpec => ({ at: E - 1_000 * (i % 60) - (i % 3), user: i % 5, lamports: 1 + (i % 11), slot: i % 40 }));
    const inTime = [...specs].sort((a, b) => a.at - b.at);
    const mixed = specs.map((_v, i) => specs[(i * 77) % 300] as LegSpec);
    assert.deepEqual(snap(bookOf(mixed)), snap(bookOf(inTime)));
  });
});

describe('sharedSuspects (s.20.5 L5, s.20.8)', () => {
  /** n legs of one user, spread over `mints` mints and both sides, one a millisecond up to `last`. */
  const many = (user: number | null, n: number, last: number, mints = 3): LegSpec[] => Array.from({ length: n }, (_: unknown, i: number) => ({ user, at: last - i, mint: i % mints, side: i % 2 === 0 ? ('buy' as const) : ('sell' as const) }));

  it('99 legs of one user in 15 minutes are none, 100 are one, counted over every mint and both sides; two such users are two', () => {
    assert.equal(bookOf(many(1, 99, NOW - 1)).sharedSuspects(NOW), 0);
    assert.equal(bookOf(many(1, 100, NOW - 1)).sharedSuspects(NOW), 1);
    assert.equal(bookOf(many(1, 100, NOW - 1, 100)).sharedSuspects(NOW), 1, 'one leg in each of 100 mints');
    assert.equal(bookOf([...many(1, 250, NOW - 1), ...many(2, 100, NOW - 1), ...many(3, 99, NOW - 1)]).sharedSuspects(NOW), 2);
  });

  it('legs with no user are no account, however many (P: counted)', () => {
    assert.equal(bookOf(many(null, 300, NOW - 1)).sharedSuspects(NOW), 0);
  });

  it('its window is [now - 15 min, now): the newest legs count (no settle time), one at now does not, one at now - 900,000 does', () => {
    const others = many(1, 99, NOW - 1_000);
    for (const [at, n] of [
      [NOW - 1, 1],
      [NOW, 0],
      [NOW - 900_000, 1],
      [NOW - 900_001, 0],
    ] as const) {
      assert.equal(bookOf([...others, { user: 1, at }]).sharedSuspects(NOW), n, `now ${String(at - NOW)}`);
    }
  });

  it('it changes no tag and no window (the detector only counts)', () => {
    const book = bookOf(many(1, 150, E - 1, 1));
    const before = textOf(snap(book));
    assert.equal(book.sharedSuspects(NOW), 1);
    assert.equal(textOf(snap(book)), before);
    assert.equal(win(snap(book), 1).distinctBuyers, 1);
    assert.equal(book.tagCount(), 1);
  });
});

describe('minuteRecordOf (s.20.8; C112)', () => {
  const book = (): FlowBook => bookOf([{ at: E - 5, user: 1, lamports: 70 }, { at: E - 100_000, user: 2, lamports: 30 }, { at: E - 4, user: null, side: 'sell' }], [gapOf({ code: 'shed', from: E - 500_000, to: E - 499_000, slots: [123_456_789, 123_456_999] })]);

  it('the mint, the time, the acceleration, and each window without its start and end: exactly', () => {
    const s = snap(book(), NOW, { firstSeenMono: 5 });
    const r = minuteRecordOf(s);
    assertFrozenThrough(r, 'the record');
    assert.deepEqual(r, {
      mint: s.mint,
      atMono: NOW,
      accelerationBps: 50_000,
      windows: s.windows.map((w: FlowWindow) => {
        const { fromMono: _from, toMono: _to, ...rest } = w;
        return rest;
      }),
    });
    assert.deepEqual(r.windows.map((w: Pick<FlowWindow, 'minutes' | 'legs' | 'why'>) => [w.minutes, w.legs, w.why]), [[1, 2, 'gap-free'], [5, 3, 'gap-free'], [15, 3, 'unaudited']]);
  });

  it('D13: no tag, no slot, no first-seen time, no evidence, and no address but the record\'s own mint (P: a tag in it)', () => {
    const r = minuteRecordOf(snap(book(), NOW, { firstSeenMono: 987_654_321 }));
    assert.deepEqual(Object.keys(r).sort(), ['accelerationBps', 'atMono', 'mint', 'windows']);
    assert.doesNotThrow(() => assertNoAddress(r, [r.mint], 'minute-record'));
    assert.doesNotThrow(() => assertNoAddress(r.windows, [], 'minute-record'));
    const text = textOf(r);
    for (const gone of [userTag(1), userTag(2), '987654321', '123456', String(E), String(steadySlot(NOW))]) {
      assert.ok(!text.includes(gone), gone);
    }
  });

  it('it takes the named fields only (reading R76): a tag, a slot or a gap\'s mint left on the object it is handed does not travel; what it was handed is not frozen or changed', () => {
    const s = snap(book());
    const loose = {
      ...s,
      buyer: userTag(1),
      windows: s.windows.map((w: FlowWindow) => ({ ...w, gaps: [...w.gaps], topBuyer: userTag(1), evictedMint: mintOf(9), lastSlot: 5n as Slot })),
    };
    const before = textOf(loose);
    const r = minuteRecordOf(loose as unknown as CrowdFlowSnapshot);
    assert.deepEqual(r, minuteRecordOf(s));
    assertFrozenThrough(r, 'the record');
    assert.equal(textOf(loose), before);
    assert.ok(!Object.isFrozen(loose) && !Object.isFrozen(loose.windows[0]) && !Object.isFrozen(loose.windows[0]?.gaps));
  });
});

describe('what the book is handed stays the caller\'s', () => {
  it('a leg, a gap and the context\'s lists may be loose objects: none is frozen or changed', () => {
    const book = createFlowBook();
    const mine = { ...leg({ at: E - 5, user: 1, lamports: 70 }) };
    const gap = { ...gapOf({ code: 'shed', from: E - 20, to: E - 10, slots: [1, 2] }) };
    const segments = [segOf({ at: NOW, lower: 0, upper: 9_000, seen: 100, slot: steadySlot(E - 10) })];
    const before = textOf([mine, gap, segments]);
    book.add(mine);
    book.gap(gap);
    assert.equal(win(snap(book, NOW, { segments, ring: STEADY }), 1).why, 'audited');
    assert.equal(textOf([mine, gap, segments]), before);
    assert.ok(!Object.isFrozen(mine) && !Object.isFrozen(gap) && !Object.isFrozen(segments));
  });
});

// Added by the main session after the first planted-bug run on the real code (six mutants lived on).
describe('on the real code: kept answers, joined gaps, an eviction seen from before its end, a leg already too old', () => {
  it('one list of segments, one moment: another ring and another waiting leg are still answered anew (P: the answer kept for either)', () => {
    const book = bookOf([{ at: E - 1 }]);
    const segments: SnapshotContext['segments'] = Object.freeze([]);
    const why = (c: Partial<SnapshotContext> = {}): string => win(snap(book, NOW, { segments, ...c }), 1).why;
    assert.deepEqual([why(), why({ ring: NO_RING }), why(), why({ pendingSince: 5 }), why()], ['gap-free', 'slot-unknown', 'gap-free', 'pending', 'gap-free']);
  });

  it('two gaps of one code that touch hold the slots of both, in either order: one outside the audited slots, or unknown, spoils the other (P each: the first or the last slots lost)', () => {
    const A = { from: E - 400_000, to: E - 399_000 };
    const B = { from: E - 399_000, to: E - 398_000 };
    const segments = [segOf({ at: E, lower: 4_000, upper: 5_900, seen: 100, slot: 5_000 })];
    const inside = [4_500, 4_600] as const;
    const why = (a: readonly [number | null, number | null], b: readonly [number | null, number | null]): string[] => {
      const [x, y] = [gapOf({ ...A, slots: a }), gapOf({ ...B, slots: b })];
      return [[x, y], [y, x]].map((gaps) => win(snap(bookOf([{ at: E - 1 }], gaps), NOW, { segments }), 15).why);
    };
    assert.deepEqual(why(inside, inside), ['audited', 'audited'], 'the control');
    assert.deepEqual(why([3_999, 4_600], inside), ['unaudited', 'unaudited'], 'the first starts below');
    assert.deepEqual(why([4_500, 5_901], inside), ['unaudited', 'unaudited'], 'the first ends above');
    assert.deepEqual(why(inside, [3_999, 4_600]), ['unaudited', 'unaudited'], 'the second starts below');
    assert.deepEqual(why(inside, [4_500, 5_901]), ['unaudited', 'unaudited'], 'the second ends above');
    for (const unknown of [[null, 4_600], [4_500, null]] as const) {
      assert.deepEqual([why(unknown, inside), why(inside, unknown)], [['slot-unknown', 'slot-unknown'], ['slot-unknown', 'slot-unknown']]);
    }
  });

  it('a window that ends before the eviction is spoiled too: the coin\'s older legs are gone from it (P: a gap of no length at the eviction)', () => {
    const [cap, T] = [FLOW_RULES.maxMints, 3_000_000];
    const book = bookOf(Array.from({ length: cap }, (_: unknown, i: number) => ({ mint: i, at: T - cap + i, user: i })));
    const evicted = T + 5_000;
    book.add(leg({ mint: cap, at: evicted, user: cap })); // mint 0 leaves
    book.add(leg({ mint: 0, at: evicted - 1_000, user: 0 })); // a leg of it that waited for its pool
    const s = snap(book, evicted + SETTLE - 500);
    assert.deepEqual([legsIn(s), whys(s)], [[1, 1, 1], ['hard-gap', 'hard-gap', 'hard-gap']]);
  });

  it('a leg already older than 910 s is not taken: no coin, no tag, and no coin evicted for it (P: kept until the next expire)', () => {
    const book = bookOf([{ at: NOW }, { at: NOW - LIFE, mint: 1, user: 1 }, { at: NOW - LIFE - 1, mint: 2, user: 2 }]);
    assert.deepEqual([book.mints(), book.tagCount()], [[mintOf(0), mintOf(1)], 2]);
    const cap = FLOW_RULES.maxMints;
    const full = bookOf(Array.from({ length: cap }, (_: unknown, i: number) => ({ mint: i, at: NOW - cap + i, user: i })));
    full.add(leg({ mint: cap, at: NOW - 1 - LIFE - 1, user: cap }));
    assert.deepEqual([full.mints().length, full.mints().includes(mintOf(0)), full.tagCount()], [cap, true, cap]);
  });
});
