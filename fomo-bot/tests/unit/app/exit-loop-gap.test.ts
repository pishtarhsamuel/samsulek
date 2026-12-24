// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "The gap" and "The start"): a computer that slept, a clock that was set, and the
// first ten seconds; written before src/app/exit-loop.ts. Readings:
// - R615: a wall clock that cannot be read keeps its last readable time, so the first reading after it shows the whole gap; a
//   monotonic clock that cannot be read gives none, and nobody asks here what a wall gap is worth at that moment.
// - R616: the ten seconds after a graced gap begin when `look()` saw it.
// - R617: C151 is shown on the day's stop: 0.3 SOL of 0.85 is worth 0 for the stops when its mark is over 5 minutes old.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDayWatch, observeDayTx, type DayDeps } from '../../../src/app/day-tx.ts';
import { slot } from '../../../src/core/solana.ts';
import { GOOD, HOUR, LOSS, MIN, loopWorld, show, type World } from './exit-loop-world.ts';

type By = Parameters<World['jump']>[0];
const CLOCKS: readonly [string, (ms: number) => By][] = [
  ['the monotonic clock alone', (ms) => ({ mono: ms })],
  ['the wall clock alone', (ms) => ({ wall: ms })],
  ['both', (ms) => ({ mono: ms, wall: ms })],
];
const looked = (w: World): boolean[] => w.gaps.map((g) => g.graced);

describe('look(): what is a gap, and which one is graced', () => {
  for (const [name, by] of CLOCKS) {
    it(`${name}: over 5 s the highs go, over 30 s the marks too`, () => {
      for (const [ms, want] of [[5_000, []], [5_001, [false]], [30_000, [false]], [30_001, [true]]] as const) {
        const w = loopWorld();
        w.jump(by(ms)); // before the first call: only remembered
        w.loop.look();
        assert.deepEqual(looked(w), []);
        w.jump(by(ms));
        w.loop.look();
        assert.deepEqual(looked(w), want, `${ms} ms`);
        w.loop.look();
        assert.deepEqual(looked(w), want, 'seen once');
      }
    });
  }

  it('a second one is graced 600 s after the first by the monotonic clock, not a millisecond earlier, and never by the wall clock', () => {
    const first = (): World => {
      const w = loopWorld();
      w.loop.look();
      w.jump({ mono: 40_000, wall: 40_000 });
      w.loop.look();
      return w;
    };
    const early = first();
    early.jump({ mono: 599_999, wall: 599_999 });
    early.loop.look();
    assert.deepEqual(looked(early), [true, false]);
    const late = first();
    late.jump({ mono: 600_000, wall: 600_000 });
    late.loop.look();
    assert.deepEqual(looked(late), [true, true]);
    const wall = first();
    wall.jump({ wall: HOUR });
    wall.loop.look();
    assert.deepEqual(looked(wall), [true, false]);
  });

  it('a start is no gap and uses up no grace', async () => {
    const w = loopWorld();
    w.loop.look();
    w.loop.start();
    await w.runTo(3_000);
    assert.deepEqual(looked(w), []);
    w.jump({ mono: 40_000, wall: 40_000 });
    await w.run(1_000);
    assert.deepEqual(looked(w), [true]);
  });

  it('a clock that goes back gives none; one that cannot be read gives none until it can, and look() never throws', async () => {
    const back = loopWorld();
    back.loop.look();
    back.jump({ wall: -HOUR });
    back.loop.look();
    back.jump({ mono: 1_000, wall: 1_000 });
    back.loop.look();
    assert.deepEqual(looked(back), []);
    for (const how of ['throw', 'nan'] as const) {
      const w = loopWorld();
      w.loop.look();
      w.set.wall = how;
      for (let i = 0; i < 4; i += 1) {
        w.jump({ mono: 1_000, wall: 10_000 });
        w.loop.look();
      }
      assert.deepEqual(looked(w), [], how);
      w.set.wall = 'ok';
      w.loop.look();
      assert.deepEqual(looked(w), [true], `${how}: 40 s by the wall clock`);
      const m = loopWorld();
      m.loop.look();
      m.set.mono = how;
      m.jump({ mono: 1_000, wall: 1_000 });
      m.loop.look();
      assert.deepEqual(looked(m), [], how);
    }
  });
});

describe('after a gap', () => {
  /** A position the hard stop wants, and one the owner wants, after a jump of `ms` at 20.5 s. */
  const after = async (ms: number): Promise<World> => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    w.buy(2, GOOD);
    w.loop.start();
    await w.runTo(20_500);
    p.value = LOSS;
    w.jump({ mono: ms, wall: ms });
    w.order(1, 'sell', 2);
    await w.run(30_000);
    return w;
  };

  it("a graced one: no automatic order for 10 s, the owner's goes at once", async () => {
    const w = await after(40_000);
    assert.deepEqual(w.tries(2), [60_500]);
    assert.deepEqual(w.tries(1), [70_500], show(w.gaps));
  });

  it('one that is not graced: the automatic order goes as soon as a mark says so', async () => {
    const w = await after(20_000);
    assert.deepEqual([w.tries(2), w.tries(1)], [[40_500], [41_500]], show(w.gaps));
  });

  it('a graced one begins the minute without a price again, one that is not graced does not', async () => {
    for (const [ms, first] of [[40_000, 60_500 + 61_000], [25_000, 65_500]] as const) {
      const w = loopWorld();
      const p = w.buy(1, GOOD); // its last mark is of 5 s
      w.loop.start();
      await w.runTo(9_500);
      p.judged = false; // no price any more, and a sale could take it
      await w.runTo(20_500);
      w.jump({ mono: ms, wall: ms });
      await w.run(2 * MIN);
      assert.equal(w.tries(1)[0], first, `${ms}: ${show(w.tries(1))}`);
    }
  });

  it('C151: both clocks 6 minutes ahead with a position open: after look() no stop trips; without it the day\'s stop does', async () => {
    const trips = async (looks: boolean): Promise<readonly string[]> => {
      const w = loopWorld();
      w.buy(1, 300_000_000n); // 0.3 SOL beside 0.55
      const reading = (): void => w.guard.note({ kind: 'time', slot: slot(w.currentSlot() ?? 1n), blockTimeMs: w.wall(), wallAtMs: w.wall(), monoAtMs: 5_000_000 + w.at() });
      const deps: DayDeps = Object.freeze({ ...w.engine, time: w.guard.guard, watch: createDayWatch({ alerts: w.engine.alerts, latch: w.latch, startedAt: w.wall() }) });
      w.loop.start();
      await w.runTo(20_500);
      reading();
      const before = observeDayTx(deps);
      assert.ok(before.kind === 'observed' && before.equityKnown && before.trips.length === 0, show(before));
      w.jump({ mono: 6 * MIN, wall: 6 * MIN });
      reading();
      if (looks) {
        w.loop.look();
      }
      const now = observeDayTx(deps);
      assert.ok(now.kind === 'observed', show(now));
      return now.trips;
    };
    assert.deepEqual(await trips(true), []);
    assert.ok((await trips(false)).length > 0, 'the test can fail');
  });
});

describe('the first ten seconds', () => {
  it('a /panic open and the slot unknown for 8 s: no try, nothing told; the slot back at 3 s: sold then', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    w.set.slotOff = true;
    w.loop.start();
    await w.runTo(8_000);
    assert.deepEqual([w.tries(1), w.watchCalls, w.said('exit-blocked')], [[], [], []]);
    const early = loopWorld();
    early.buy(1, GOOD);
    early.order(1, 'panic');
    early.set.slotOff = true;
    early.loop.start();
    await early.runTo(2_500);
    early.set.slotOff = false;
    await early.runTo(10_000);
    assert.deepEqual([early.tries(1), early.statusOf(1), early.said('exit-blocked')], [[3_000], 'closed', []]);
  });

  it("the slot stays unknown: from 10 s on the owner's order is tried, and then it is told", async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    w.set.slotOff = true;
    w.loop.start();
    await w.runTo(9_000);
    assert.equal(w.watchCalls.length, 0);
    await w.runTo(40_000);
    assert.equal(w.watchCalls[0]?.at, 10_000);
    assert.equal(w.said('exit-blocked').length, 1);
  });

  it("an automatic order comes at 10 s, not at 9; the owner's at the first step", async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.buy(2, GOOD);
    w.order(1, 'sell', 2);
    w.loop.start();
    await w.runTo(9_000);
    assert.deepEqual([w.tries(1), w.tries(2)], [[], [0]]);
    await w.runTo(10_000);
    assert.deepEqual(w.tries(1), [10_000]);
  });
});
