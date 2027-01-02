// The run loop and what stops trading (docs/PHASE3_DESIGN.md s.24.26, P251 and part 3.2; step 3k-7a, tests 9, 18 and 19 of 3.5;
// written before src/app/run-loop.ts): the KILL file, what the loop never lifts, and its own end. Readings:
// - R676: "15 s later" counts from the answer, not from the begin of the step: a refusal that took 5 s is not asked again
//   before the database had its 15 s.
// - R677: 48 hours of steps are made of blocks of a minute (59 s of standing still and one step), so that the test is short.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRunLoop, RUN_LOOP_RULES, type RunLoopDeps } from '../../../src/app/run-loop.ts';
import { readFlags, readHalts, setHalt, setKill, setPaused } from '../../../src/storage/repo-flags.ts';
import { MIN, show } from './exit-loop-world.ts';
import { SNAPSHOT, busy, runWorld, type RunWorld } from './run-loop-world.ts';

const kill = (r: RunWorld): string | null => readFlags(r.w.raw).kill?.source ?? null;
const SET_KILL = 'UPDATE flags SET kill = 1';

describe('app/run-loop.ts: the KILL file (P251)', () => {
  it("the numbers are the design's", () => {
    assert.deepEqual(RUN_LOOP_RULES, {
      everyMs: 1_000, observeMs: 5_000, pruneMs: 86_400_000, heldMs: 300_000, reconcileMs: 300_000, reconcileAgainMs: 60_000, diskMs: 300_000, diskMinBytes: 314_572_800, pruneAgainMs: 60_000, feedMs: 600_000, retryMs: 15_000,
    });
    assert.ok(Object.isFrozen(RUN_LOOP_RULES));
  });

  it('9: it appears: latched and stored in the next step, source sentinel, then neither asked nor written again', async () => {
    const r = runWorld();
    const { w } = r;
    let asked = 0;
    const present = w.sentinel.present.bind(w.sentinel);
    w.sentinel.present = (): boolean => {
      asked += 1;
      return present();
    };
    r.loop.start();
    await w.runTo(2_500);
    assert.equal(asked, 3, 'asked at every step');
    assert.equal(w.latch.killSeen(), false);
    w.sentinel.on = true;
    await w.runTo(3_000);
    assert.ok(w.latch.killSeen());
    assert.equal(kill(r), 'sentinel');
    const at = readFlags(w.raw).kill?.at;
    asked = 0;
    await w.runTo(10 * MIN);
    assert.equal(asked, 0);
    assert.deepEqual(r.ran(SET_KILL), [3_000]);
    assert.equal(readFlags(w.raw).kill?.at, at);
    assert.ok(r.ran(SNAPSHOT).length > 100, 'the other jobs go on');
  });

  it('9: KILL stored before, by another hand: no second write, and not asked again', async () => {
    const r = runWorld();
    r.w.raw.transaction((tx) => setKill(tx, r.w.wall(), 'cli'));
    r.w.sentinel.on = true;
    r.loop.start();
    await r.w.runTo(MIN);
    assert.ok(r.w.latch.killSeen());
    assert.equal(kill(r), 'cli');
    assert.ok(r.ran(SET_KILL).length <= 1);
  });

  it('9: a busy database first: killSeen() at once, stored 15 s later, not before (P: marked only after the write)', async () => {
    const r = runWorld();
    const { w } = r;
    r.loop.start();
    await w.runTo(3_500);
    w.sentinel.on = true;
    const seen: boolean[] = [];
    r.sw.onTx = () => {
      seen.push(w.latch.killSeen());
      busy();
    };
    const before = r.txs.length;
    await w.runTo(4_000);
    assert.deepEqual(seen, [true], 'marked before the write is tried');
    assert.equal(kill(r), null);
    r.sw.onTx = null;
    await w.runTo(18_999);
    assert.equal(kill(r), null);
    assert.equal(r.txs.length, before + 1, 'and no other job of the database in between (P252)');
    await w.runTo(19_000);
    assert.equal(kill(r), 'sentinel');
    assert.equal(w.said('kill-write-failed').length, 1);
  });

  it("9: a KILL that appears in another job's pause is written at once (P252)", async () => {
    const r = runWorld();
    r.sw.onTx = busy; // the first job of the first step
    r.loop.start();
    await r.w.runTo(0);
    assert.equal(r.txs.length, 1);
    r.sw.onTx = null;
    r.w.sentinel.on = true;
    await r.w.runTo(1_000);
    assert.equal(kill(r), 'sentinel');
    assert.equal(r.txs.length, 2, 'the KILL write alone');
  });

  it('9: a file another program holds for 5 s: tried again 15 s after the answer (R676)', async () => {
    const r = runWorld();
    const { w } = r;
    w.sentinel.on = true;
    w.set.locked = true;
    r.loop.start();
    await w.runTo(5_000); // the one try waits 5 s
    assert.ok(w.latch.killSeen());
    w.set.locked = false;
    await w.runTo(19_900);
    assert.equal(kill(r), null);
    assert.equal(r.txs.length, 1);
    await w.runTo(21_100);
    assert.equal(kill(r), 'sentinel');
  });

  it('9: it needs no clock: with a monotonic clock that throws or gives NaN it is latched and stored, and nothing else is done', async () => {
    for (const how of ['throw', 'nan'] as const) {
      const r = runWorld();
      r.w.sentinel.on = true;
      r.w.set.mono = how;
      r.loop.start();
      await r.w.runTo(1_000);
      assert.ok(r.w.latch.killSeen(), how);
      assert.equal(kill(r), 'sentinel', how);
      assert.equal(r.txs.length, 1, `${how}: ${show(r.txs)}`);
      assert.deepEqual(r.freeAsked, [], how);
    }
  });

  it('9: a wall clock that throws: latched at once, stored once it can be read', async () => {
    const r = runWorld();
    r.w.sentinel.on = true;
    r.w.set.wall = 'throw';
    r.loop.start();
    await r.w.runTo(1_000);
    assert.ok(r.w.latch.killSeen());
    assert.equal(kill(r), null);
    r.w.set.wall = 'ok';
    await r.w.runTo(31_000);
    assert.equal(kill(r), 'sentinel');
  });

  it('9: a file nobody can look at counts as present', async () => {
    const r = runWorld();
    r.w.sentinel.present = () => {
      throw new Error('no such drive');
    };
    r.loop.start();
    await r.w.runTo(0);
    assert.ok(r.w.latch.killSeen());
    assert.equal(kill(r), 'sentinel');
  });
});

describe('app/run-loop.ts: nothing is lifted', () => {
  it('18: with KILL, the pause and a halt stored, 48 hours of steps leave the three as they are', async () => {
    const r = runWorld();
    const { w } = r;
    w.raw.transaction((tx) => {
      setKill(tx, w.wall(), 'cli');
      setPaused(tx, w.wall());
      setHalt(tx, 'disk-db', w.wall());
    });
    const stored = (): unknown => {
      const f = readFlags(w.raw);
      return [f.kill, f.pausedAt, f.haltClearedAt, readHalts(w.raw).filter((h) => h.reason === 'disk-db')];
    };
    const before = stored();
    r.loop.start();
    for (let i = 0; i < 48 * 60; i += 1) {
      w.jump({ mono: 59_000, wall: 59_000 });
      r.reading();
      await w.run(1_000);
    }
    assert.deepEqual(stored(), before);
    assert.deepEqual(readHalts(w.raw).map((h) => h.reason), ['disk-db'], 'and no new halt came of it');
    assert.ok(r.ran(SNAPSHOT).length > 2_800);
  });
});

describe('app/run-loop.ts: its end, and what it needs', () => {
  it('19: stop(): no later step, observe() writes nothing, RESOURCES open; a start after it does nothing', async () => {
    const r = runWorld();
    r.loop.start();
    await r.w.runTo(301_000);
    assert.deepEqual(r.open(), []);
    r.loop.stop();
    assert.deepEqual(r.open(), ['RESOURCES']);
    const before = [r.txs.length, r.freeAsked.length, r.reconciled.length];
    r.loop.observe();
    r.loop.start();
    r.w.sentinel.on = true;
    await r.w.run(20 * MIN);
    r.loop.observe();
    assert.deepEqual([r.txs.length, r.freeAsked.length, r.reconciled.length], before);
    assert.equal(r.w.latch.killSeen(), false);
    assert.equal(r.open()[0], 'RESOURCES');
  });

  it('19: a second start() does nothing: one loop, one snapshot every 5 s', async () => {
    const r = runWorld();
    r.loop.start();
    r.loop.start();
    await r.w.runTo(2_500);
    r.loop.start();
    await r.w.runTo(10_000);
    assert.deepEqual(r.ran(SNAPSHOT), [0, 5_000, 10_000]);
  });

  it('19: each missing part: TypeError; a clock that throws at the making refuses the start', () => {
    const { deps, w } = runWorld();
    assert.doesNotThrow(() => createRunLoop(deps));
    const without = <K extends keyof RunLoopDeps>(name: K, part: unknown): void => {
      assert.throws(() => createRunLoop({ ...deps, [name]: part } as RunLoopDeps), TypeError, `${name}: ${Object.keys((part ?? {}) as object).join()}`);
    };
    for (const name of ['engine', 'guard', 'exits', 'reconcile', 'breakers', 'freeBytes', 'tellFeed', 'mono', 'timers'] as const) {
      without(name, undefined);
      without(name, null);
    }
    without('exits', { look: () => undefined });
    without('exits', { needsReconcile: () => false });
    without('breakers', { step: () => undefined, disk: () => undefined });
    without('reconcile', { ...deps.reconcile, running: undefined });
    w.set.wall = 'throw';
    assert.throws(() => createRunLoop(deps));
  });
});
