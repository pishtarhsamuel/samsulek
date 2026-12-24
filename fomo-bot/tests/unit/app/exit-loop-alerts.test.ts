// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "What the owner hears, and what is only counted", "The end of the loop"): the
// alerts of the exit loop, its report, its stop and its own failures; written before src/app/exit-loop.ts. The words are
// telegram/format.ts's and are tested in tests/unit/telegram/format-exit.test.ts. The alerts for the owner's orders, the rest
// after a sale and the honeypot are in exit-loop-owner.test.ts and exit-loop-pool.test.ts. Readings:
// - R625: a position without any answer yet has no code to name: `exits-blind-pool` then has the position first, and what
//   follows is free.
// - R626: "priced again" is a value that counts, not a minute that begins again: a graced gap alone gives no all-clear.
// - R627: a cause that changes is another message at once; the 30 minutes are each key's own.
// - R628: `report()`'s `waiting` counts by the plan's names of the waits; whether it is the waits now or all so far is not
//   fixed. A refusal's key in `notSold` is not fixed either.
// - R629: a sale whose pool read is under way at `stop()` may end there or go on to its one order; nothing else begins.
// Review R7 (s.24.25, P281):
// - R665: "asked once in each step" is counted in steps whose world can be read; a step that failed before is not fixed.
// - R666: null, a throw and an answer that is no bigint end the state too, so a lead that comes back after them is told at once.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as loopFile from '../../../src/app/exit-loop.ts';
import { createExitLoop, type ExitLoopDeps } from '../../../src/app/exit-loop.ts';
import { createMarkBook } from '../../../src/app/marks.ts';
import { openPosition } from './tx-world.ts';
import { GOOD, HOUR, LOSS, MIN, idOf, loopWorld, mintOf, poolOf, show, type PoolState, type World } from './exit-loop-world.ts';

const BLIND = ['exits-blind-provider', 'exits-blind-cluster', 'exits-blind-slot', 'exits-blind-pool'];
const blind = (w: World): [number, string, string, readonly string[]][] => w.alerts.filter((a) => BLIND.includes(a.code)).map((a) => [a.at, a.code, a.severity, a.codes ?? []]);
const HALF = 30 * MIN;

describe('no price for over a minute: one message per cause, every 30 minutes, and one when it is over', () => {
  /** What keeps the price away, and what must be said of it. */
  const CAUSES: readonly { readonly name: string; readonly set: (w: World, p: PoolState) => void; readonly over: (w: World, p: PoolState) => void; readonly code: string | null; readonly codes: readonly string[] }[] = [
    { name: 'the provider blocks, before everything else', set: (w, p) => { p.code = 'read-failed'; w.set.why = 'provider-blocked'; }, over: (_w, p) => void (p.code = null), code: 'exits-blind-provider', codes: [] },
    { name: 'the cluster, before the slot seen by the marks', set: (w) => { w.set.slotOff = true; w.set.why = 'cluster'; }, over: (w) => void (w.set.slotOff = false), code: 'exits-blind-cluster', codes: [] },
    { name: 'the slot, as the plane says it', set: (w, p) => { p.code = 'read-failed'; w.set.why = 'slot'; }, over: (_w, p) => void (p.code = null), code: 'exits-blind-slot', codes: [] },
    { name: 'the slot, as the marks say it', set: (w) => void (w.set.slotOff = true), over: (w) => void (w.set.slotOff = false), code: 'exits-blind-slot', codes: [] },
    { name: 'a read ahead of the feed', set: (_w, p) => void (p.bend = (r) => ({ ...r, contextSlot: r.contextSlot + 1_000n })), over: (_w, p) => void (p.bend = null), code: 'exits-blind-slot', codes: [] },
    { name: 'the pool, with the reason of the last read', set: (_w, p) => void (p.code = 'timeout'), over: (_w, p) => void (p.code = null), code: 'exits-blind-pool', codes: [idOf(1), 'why:timeout'] },
    { name: 'the pool, when nobody can say more', set: (w, p) => { p.code = 'malformed'; w.set.why = 'throw'; }, over: (_w, p) => void (p.code = null), code: 'exits-blind-pool', codes: [idOf(1), 'why:malformed'] },
    { name: 'a coin that cannot be sold: its own message said it', set: (w) => void (w.set.held = () => Promise.resolve({ kind: 'honeypot', code: 'x' })), over: () => undefined, code: null, codes: [] },
  ];
  for (const c of CAUSES) {
    it(c.name, async () => {
      const w = loopWorld();
      const p = w.buy(1, GOOD);
      p.fill = 'fail'; // whatever is sold meanwhile does not land
      w.loop.start();
      if (c.code !== null) {
        await w.runTo(3_000); // the last mark is of 0 s
      }
      c.set(w, p);
      await w.runTo(60_000);
      assert.deepEqual(blind(w), [], 'not at a minute');
      await w.runTo(61_000);
      const want = (at: number): unknown[] => (c.code === null ? [] : [[at, c.code, 'warn', c.codes]]);
      assert.deepEqual(blind(w), want(61_000));
      await w.runTo(HALF + 60_000);
      assert.deepEqual(blind(w), want(61_000));
      await w.runTo(HALF + 62_000);
      assert.deepEqual(blind(w), [...want(61_000), ...want(HALF + 61_000)]);
      assert.equal(w.said('exits-see-again').length, 0);
      c.over(w, p);
      await w.run(2 * MIN);
      assert.deepEqual(w.said('exits-see-again').map((a) => [a.severity, a.codes ?? []]), c.code === null ? [] : [['info', []]], 'once');
      assert.equal(blind(w).length, c.code === null ? 0 : 2);
    });
  }

  it('a read that never answers: the pool; two positions: a message each for the pool, one for the provider', async () => {
    for (const why of [null, 'provider-blocked'] as const) {
      const w = loopWorld();
      w.buy(1, GOOD).delay = 'never';
      w.buy(2, GOOD).delay = 'never';
      w.set.why = why;
      w.loop.start();
      await w.runTo(2 * MIN);
      const all = blind(w);
      assert.deepEqual(all.map(([, code, , codes]) => [code, codes[0]]), why === null ? [['exits-blind-pool', idOf(1)], ['exits-blind-pool', idOf(2)]] : [['exits-blind-provider', undefined]]);
    }
  });

  it('the all-clear waits for every open position, and does not come when the blind one is simply gone, nor by a gap', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    const q = w.buy(2, GOOD);
    p.fill = 'fail';
    q.fill = 'fail';
    p.code = 'timeout';
    q.code = 'timeout';
    w.loop.start();
    await w.runTo(70_000);
    p.code = null;
    await w.runTo(2 * MIN);
    assert.equal(w.said('exits-see-again').length, 0, 'the second has no price yet');
    w.jump({ mono: 40_000, wall: 40_000 });
    await w.run(20_000);
    assert.equal(w.said('exits-see-again').length, 0, 'a gap is no price');
    q.code = null;
    await w.run(MIN);
    assert.equal(w.said('exits-see-again').length, 1);

    const gone = loopWorld();
    const lost = gone.buy(1, GOOD);
    gone.buy(2, GOOD);
    lost.code = 'timeout';
    gone.loop.start();
    await gone.runTo(70_000);
    assert.equal(blind(gone).length, 1);
    gone.raw.transaction((tx) => tx.run("UPDATE positions SET status = 'closed', closed_at = ?, max_spend = NULL WHERE id = ?", BigInt(gone.wall()), idOf(1)));
    await gone.runTo(3 * MIN);
    assert.equal(gone.said('exits-see-again').length, 0);
  });
});

describe('a position whose pool nobody knows', () => {
  it('a bug alert at most every 30 minutes, no read, no order, the exit watch told', async () => {
    const w = loopWorld();
    openPosition(w.raw, idOf(1), mintOf(1)); // written by hand: no order landed for it
    w.buy(2, LOSS);
    w.loop.start();
    await w.runTo(5 * MIN);
    assert.deepEqual(w.said('exit-no-pool').map((a) => [a.severity, a.codes]), [['bug', [idOf(1)]]]);
    assert.ok(w.watchCalls.some((c) => c.what === 'failed' && c.id === idOf(1)));
    assert.deepEqual([w.reads.filter((r) => r.pool !== poolOf(2)), w.sales(1), w.statusOf(2)], [[], [], 'closed']);
    await w.runTo(32 * MIN);
    assert.equal(w.said('exit-no-pool').length, 2);
  });
});

describe("the authority's slot far above the chain's (P281)", () => {
  const stuck = (w: World): number[] => w.said('approvals-stuck').map((a) => a.at);

  it('1,000 slots: nothing; 1,001: told at once, with no position open too, as a bug without codes; asked once in each step', async () => {
    for (const open of [false, true]) {
      const w = loopWorld();
      if (open) {
        w.buy(1, GOOD);
      }
      w.set.slotLead = () => 1_000n;
      w.loop.start();
      await w.runTo(5_500);
      assert.deepEqual([stuck(w), w.leadCalls], [[], [0, 1_000, 2_000, 3_000, 4_000, 5_000]]);
      w.set.slotLead = () => 1_001n;
      await w.runTo(20_000);
      assert.deepEqual(w.said('approvals-stuck').map((a) => [a.at, a.severity, a.codes ?? []]), [[6_000, 'bug', []]]);
      assert.deepEqual([w.latch.blocked(), w.said('exit-loop-failed')], [[], []]);
    }
  });

  it('while it lasts again at 30 minutes, not at 29:59; at once when it comes back after it ended, whatever ended it', async () => {
    const w = loopWorld();
    const far = (): bigint => 1_000_000n;
    w.set.slotLead = far;
    w.loop.start();
    await w.runTo(HALF - 1_000);
    assert.deepEqual(stuck(w), [0]);
    await w.runTo(HALF + 1_000);
    assert.deepEqual(stuck(w), [0, HALF]);
    const want = [0, HALF];
    const ends: readonly (() => unknown)[] = [() => 1_000n, () => -5n, () => null, () => { throw new Error('no authority'); }, () => 5_000, () => '5000'];
    for (const end of ends) {
      w.set.slotLead = end;
      await w.run(2_000);
      assert.deepEqual(stuck(w), want, 'nothing is known, or all is well');
      w.set.slotLead = far;
      want.push(w.at() + 1_000);
      await w.run(5_000);
      assert.deepEqual(stuck(w), want);
    }
    assert.deepEqual(w.said('exit-loop-failed'), []);
  });

  it('it stops no sale of the loop: the exit step and T1 say what is refused', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.set.slotLead = () => 1_000_000n;
    w.loop.start();
    await w.runTo(20_000);
    assert.deepEqual([w.tries(1), w.statusOf(1)], [[10_000], 'closed']);
  });
});

describe('the report', () => {
  it('what sold by which rule and what did not, the time without a value by its reason, and who cannot be sold; nothing before the start', async () => {
    const w = loopWorld();
    const empty = w.loop.report();
    const none = { approved: 0, landed: 0, lost: 0 };
    const reasons = ['owner-panic', 'owner-sell', 'close-rest', 'liquidity-drop', 'hard-stop', 'marks-stale', 'time-stop'];
    assert.deepEqual([empty.positions, Object.keys(empty.sales).sort(), empty.notSold, empty.unvaluedMs, empty.waiting, empty.cannotSell, w.loop.running(), w.loop.needsReconcile()], [0, [...reasons].sort(), {}, {}, {}, [], 0, false]);
    w.buy(1, LOSS).fill = 'fail';
    const p = w.buy(2, GOOD);
    w.buy(3, GOOD).delay = 'never';
    w.loop.start();
    await w.runTo(9_000);
    p.code = 'timeout';
    await w.runTo(30_500); // the first order of 1 is lost at 17 s, its second comes at 32 s
    const r = w.loop.report();
    assert.deepEqual([r.positions, { ...r.sales['hard-stop'] }, { ...r.sales['time-stop'] }], [3, { approved: 1, landed: 0, lost: 1 }, none]);
    assert.ok((r.waiting['lost'] ?? 0) >= 1, show(r));
    assert.ok((r.unvaluedMs['none-yet'] ?? 0) >= 29_000 && (r.unvaluedMs['none-yet'] ?? 0) <= 32_000, show(r.unvaluedMs)); // position 3
    await w.runTo(100_000);
    const later = w.loop.report();
    assert.ok((later.notSold['pool-read-failed'] ?? 0) >= 3, show(later.notSold));
    assert.ok((later.unvaluedMs['timeout'] ?? 0) >= 20_000 && (later.unvaluedMs['timeout'] ?? 0) <= 40_000, show(later.unvaluedMs)); // the mark of 5 s counts until 65 s
    assert.deepEqual([...later.cannotSell].sort(), [idOf(2), idOf(3)]);
    const before = later.unvaluedMs['none-yet'] ?? 0;
    w.jump({ mono: 6 * HOUR, wall: 6 * HOUR });
    await w.run(1_000);
    assert.ok((w.loop.report().unvaluedMs['none-yet'] ?? 0) - before <= MIN, 'a gap adds no hours');
  });
});

describe('the end of the loop', () => {
  it('stop() while a mark is read: the late answer touches no closed database, and nothing begins again', async () => {
    const w = loopWorld();
    w.buy(1, GOOD).delay = 2_000;
    w.loop.start();
    await w.runTo(5_500);
    w.loop.stop();
    assert.equal(w.loop.running(), 0);
    const marks = w.marks.counts();
    const dbReads = w.dbReads();
    const reads = w.reads.length;
    let late = 0;
    const real = w.set.onAlert;
    w.set.onAlert = () => void (late += 1);
    w.raw.close();
    await w.run(MIN);
    w.loop.start(); // final
    await w.run(MIN);
    assert.deepEqual([w.marks.counts(), w.dbReads(), w.reads.length, late, w.faults, real], [marks, dbReads, reads, 0, [], null]);
  });

  it("stop() in the sale's read, and in its run: that one goes on to its end, no other order begins, running() goes to 0", async () => {
    for (const when of ['read', 'run'] as const) {
      const w = loopWorld();
      w.buy(1, LOSS).delay = when === 'read' ? 3_000 : 0;
      w.buy(2, GOOD);
      w.loop.start();
      await w.runTo(when === 'read' ? 11_000 : 11_500);
      assert.equal(w.loop.running(), 1, when);
      w.loop.stop();
      w.order(1, 'sell', 2);
      await w.run(20_000);
      assert.equal(w.loop.running(), 0, when);
      assert.ok(w.sales(1).length <= 1 && w.sales(1).every((s) => s.status === 'landed'), show(w.sales(1)));
      assert.ok(when === 'read' || w.statusOf(1) === 'closed');
      assert.deepEqual([w.sales(2), w.tries(2), w.heldCalls], [[], [], []], when);
      await w.run(2 * MIN);
      assert.deepEqual([w.sales(2), w.heldCalls], [[], []]);
    }
  });

  it('five failed steps in a row: one alert and the latch, again after 30 minutes; four and a good one: none; it goes on by itself', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.loop.start();
    await w.runTo(9_500);
    for (let i = 0; i < 2; i += 1) { // eight in all, never five in a row
      w.set.noReads = true;
      await w.run(4_000);
      w.set.noReads = false;
      await w.run(1_000);
    }
    assert.deepEqual([w.said('exit-loop-failed'), w.latch.blocked()], [[], []]);
    await w.run(10_000);
    assert.equal(w.statusOf(1), 'closed', 'sold after it');

    const five = loopWorld();
    five.buy(1, GOOD);
    five.loop.start();
    await five.runTo(20_500);
    five.set.noReads = true;
    await five.run(4_000);
    assert.equal(five.said('exit-loop-failed').length, 0);
    await five.run(1_000);
    assert.deepEqual([five.said('exit-loop-failed').map((a) => [a.severity, a.codes ?? []]), five.latch.blocked().includes('bug')], [[['bug', ['error:storage-other']]], true]); // the cause: nothing else tells it
    await five.run(5 * MIN);
    assert.equal(five.said('exit-loop-failed').length, 1);
    await five.run(26 * MIN);
    assert.equal(five.said('exit-loop-failed').length, 2);
    five.set.noReads = false;
    five.order(1, 'sell');
    await five.run(20_000);
    assert.equal(five.statusOf(1), 'closed', 'the loop never ended');
  });

  it("a throw in one position's part makes its step a failed one: after four others it is the fifth", async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.loop.start();
    await w.runTo(20_500);
    w.set.noReads = true;
    await w.run(4_000);
    w.set.noReads = false;
    w.set.noPoolOf = idOf(1); // its price is due again
    await w.run(1_000);
    assert.deepEqual([w.said('exit-loop-failed').length, w.latch.blocked().includes('bug')], [1, true]);
  });

  it('a monotonic clock that cannot be read fails the step; back, it sells', async () => {
    for (const how of ['throw', 'nan'] as const) {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.loop.start();
      await w.runTo(9_500);
      w.set.mono = how;
      await w.run(8_000);
      assert.deepEqual([w.tries(1), w.said('exit-loop-failed').length], [[], 1], how);
      assert.doesNotThrow(() => [w.loop.look(), w.loop.running(), w.loop.needsReconcile(), w.loop.report()], how);
      w.set.mono = 'ok';
      await w.run(20_000);
      assert.equal(w.statusOf(1), 'closed', how);
    }
  });
});

describe('createExitLoop', () => {
  it('exports the maker and the rules, whose numbers are the design\'s, frozen', () => {
    assert.deepEqual(Object.keys(loopFile).sort(), ['EXIT_LOOP_RULES', 'createExitLoop']);
    assert.ok(Object.isFrozen(loopFile.EXIT_LOOP_RULES));
    assert.deepEqual(
      { ...loopFile.EXIT_LOOP_RULES, failedMs: [...loopFile.EXIT_LOOP_RULES.failedMs] },
      {
        everyMs: 1_000, markEveryMs: 5_000, quickMs: 2_000, quickSlowMs: 5_000, quickSlowAfter: 3, mediumMs: 15_000, failedMs: [15_000, 30_000, 60_000],
        refusedMs: 60_000, worthlessMs: 300_000, restMs: 300_000, afterOrderMs: 15_000, gapMs: 5_000, graceGapMs: 30_000, graceEveryMs: 600_000, quietMs: 10_000,
        probeFirstMs: 60_000, probeEveryMs: 300_000, probeLostMs: 60_000, leftBehindMs: 130_000, leftBehindTellMs: 300_000, blindEveryMs: 1_800_000,
        restTellMs: 86_400_000, badSteps: 5, slotLeadMax: 1_000n, markSellingMs: 20_000, markAtMostMs: 25_000, // the last three: review R7
      },
    );
  });

  it('a missing part, two engines, or two books of marks: a TypeError; nothing begins before start()', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    const made = (over: Partial<Record<keyof ExitLoopDeps, unknown>>): (() => unknown) => () => createExitLoop({ ...w.deps, ...over } as ExitLoopDeps);
    for (const key of ['steps', 'paper', 'marks', 'held', 'why', 'slotLead', 'mono', 'timers'] as const) {
      assert.throws(made({ [key]: undefined }), TypeError, key);
      assert.throws(made({ [key]: null }), TypeError, key);
    }
    assert.throws(() => createExitLoop(undefined as unknown as ExitLoopDeps), TypeError);
    assert.throws(made({ paper: { ...w.paper, engine: { ...w.engine } } }), TypeError, 'two engines');
    assert.throws(made({ marks: createMarkBook() }), TypeError, 'two books');
    assert.doesNotThrow(made({}));
    await w.runTo(MIN);
    assert.deepEqual([w.reads, w.sales()], [[], []]);
  });
});
