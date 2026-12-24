// The loops (PHASE3_DESIGN s.21.2, s.21.3 "Rules of createLoop", s.21.12's 3h-2 list): one timer chain that never
// overlaps itself, never makes up a missed period, goes on after a throw, and whose beat tells health that it lives.
// A hand clock and hand-fired timers. Written before src/app/loops.ts (D14).
//
// Planted bugs (s.21.12's P marks) and the tests that catch them:
// - setInterval's overlap (the next timer set before the step ended): 'no second step while a promise is pending';
// - catch-up after missed periods: 'one step after 10 missed periods';
// - the loop ends after a throw or a rejection: 'a throw and a rejection each say threw once ...';
// - the beat moved by a throw: 'the beat is the end of the last good step ...';
// - a timer set after stop: 'stop during a pending step', 'a step that stops its own loop'.
//
// Readings (the design is silent; each keeps entries off longer or changes nothing for them):
// - R200: `steps` counts every step that ran, thrown ones included; `throws` those of them that threw or rejected. Whether
//   an `after` that throws adds to `throws` is not tested.
// - R201: the clock giving no finite number, or throwing, never leaves the loop as a throw and never makes a beat: the beat
//   stays the last good one (health then sees it age), and is never NaN.
// - R202: a TypeError at construction also for an `everyMs` that is no whole number of ms from 1 (core/clock.ts's timers
//   would refuse it later, and the loop would be dead from its second step).
// - R203: an `after` that throws ends the loop for good: a second start() does not revive it.
// Step 3k-5a (s.24.23): a loop may have a name of its own (the exit loop's); LoopName stays the plane's four. Reading:
// - R600: "type-checks" is held by the type check itself: the two @ts-expect-error lines fail it when the types are too wide.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLoop, type Loop, type LoopName, type LoopOptions } from '../../../src/app/loops.ts';

const T0 = 1_000_000;
const EVERY = 250;

interface Timer {
  readonly ms: number;
  readonly fn: () => void;
  readonly at: number;
  live: boolean;
}

interface Rig {
  now: number;
  clockThrows: boolean;
  afterThrows: boolean;
  /** Every `after` so far, fired and cancelled ones included. */
  readonly timers: Timer[];
  readonly said: LoopName[];
  steps: number;
  step: () => void | Promise<void>;
  /** The timers still waiting. */
  waiting(): readonly Timer[];
  /** Fires the one waiting timer, at the clock as it stands, and lets every settled promise run. */
  fire(): Promise<void>;
}

/** Lets every promise that can settle do so: no timer, no real time. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function rig(change: Partial<LoopOptions> = {}): { readonly r: Rig; readonly loop: Loop } {
  const r: Rig = {
    now: T0,
    clockThrows: false,
    afterThrows: false,
    timers: [],
    said: [],
    steps: 0,
    step: () => undefined,
    waiting: () => r.timers.filter((t) => t.live),
    fire: async () => {
      const [t, ...more] = r.waiting();
      assert.ok(t !== undefined, 'a timer waits');
      assert.equal(more.length, 0, 'one timer at a time');
      t.live = false;
      t.fn();
      await settle();
    },
  };
  const loop = createLoop({
    name: 'tick',
    everyMs: EVERY,
    timers: {
      after: (ms, fn) => {
        if (r.afterThrows) {
          throw new Error('no timer');
        }
        const t: Timer = { ms, fn, at: r.now, live: true };
        r.timers.push(t);
        return () => {
          t.live = false;
        };
      },
    },
    mono: {
      nowMs: () => {
        if (r.clockThrows) {
          throw new Error('no clock');
        }
        return r.now;
      },
    },
    step: () => {
      r.steps += 1;
      return r.step();
    },
    threw: (name) => {
      r.said.push(name);
    },
    ...change,
  });
  return { r, loop };
}

/** A promise settled by hand. */
function gate(): { readonly promise: Promise<void>; open(): void; fail(): void } {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  return { promise, open: () => resolve(undefined), fail: () => reject(new Error('the step failed')) };
}

describe('createLoop: what it takes', () => {
  it('a TypeError for each missing part, and for a period no timer takes (R202)', () => {
    const good: LoopOptions = { name: 'health', everyMs: 1_000, timers: { after: () => () => undefined }, mono: { nowMs: () => 0 }, step: () => undefined, threw: () => undefined };
    assert.doesNotThrow(() => createLoop(good));
    for (const part of Object.keys(good)) {
      assert.throws(() => createLoop({ ...good, [part]: undefined }), TypeError, `without ${part}`);
    }
    assert.throws(() => createLoop({ ...good, timers: {} as LoopOptions['timers'] }), TypeError);
    assert.throws(() => createLoop({ ...good, mono: {} as LoopOptions['mono'] }), TypeError);
    for (const everyMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, 1_000.5]) {
      assert.throws(() => createLoop({ ...good, everyMs }), TypeError, `every ${String(everyMs)} ms`);
    }
  });

  it('sets no timer and reads no step before start(); the loop and its stats are frozen', () => {
    const { r, loop } = rig();
    assert.equal(r.timers.length, 0);
    assert.equal(loop.beatMs(), null);
    assert.equal(loop.busySinceMs(), null);
    assert.deepEqual(loop.stats(), { steps: 0, throws: 0, latestMs: 0 });
    assert.ok(Object.isFrozen(loop));
    assert.ok(Object.isFrozen(loop.stats()));
  });
});

describe('createLoop: the chain of timers (s.21.3)', () => {
  it('start(): the beat is now, the first step comes through after(0), never inside start()', async () => {
    const { r, loop } = rig();
    loop.start();
    assert.equal(loop.beatMs(), T0);
    assert.equal(r.steps, 0);
    assert.deepEqual(r.waiting().map((t) => t.ms), [0]);
    r.now = T0 + 3;
    await r.fire();
    assert.equal(r.steps, 1);
    assert.equal(loop.beatMs(), T0 + 3);
  });

  it('the next after(everyMs) is set when the step has ended, once per step, for each period given', async () => {
    for (const [name, everyMs] of [['tick', 250], ['health', 1_000], ['p0', 1_000], ['p3', 1_000]] as const) {
      const { r, loop } = rig({ name, everyMs });
      loop.start();
      await r.fire();
      for (let i = 1; i <= 5; i += 1) {
        assert.deepEqual(r.waiting().map((t) => t.ms), [everyMs]);
        r.now += everyMs;
        await r.fire();
        assert.equal(r.steps, i + 1);
      }
      assert.deepEqual(loop.stats(), { steps: 6, throws: 0, latestMs: 0 });
      assert.deepEqual(r.said, []);
    }
  });

  it('a second start() does nothing, before the first step, during one and between two', async () => {
    const { r, loop } = rig();
    const g = gate();
    loop.start();
    r.now += 100;
    loop.start();
    assert.equal(r.timers.length, 1);
    assert.equal(loop.beatMs(), T0, 'the beat is the first start');
    r.step = () => g.promise;
    await r.fire();
    loop.start();
    assert.equal(r.waiting().length, 0);
    g.open();
    await settle();
    loop.start();
    assert.equal(r.waiting().length, 1);
    assert.equal(r.steps, 1);
  });

  it('no second step while a promise is pending, however long (P: setInterval\'s overlap)', async () => {
    const { r, loop } = rig({ name: 'p0' });
    const g = gate();
    r.step = () => g.promise;
    loop.start();
    await r.fire();
    for (let i = 0; i < 5; i += 1) {
      r.now += 60_000;
      await settle();
      assert.equal(r.waiting().length, 0, 'no timer while the step runs');
      assert.equal(r.steps, 1);
      assert.equal(loop.busySinceMs(), T0);
      assert.equal(loop.beatMs(), T0, 'a running step is no beat');
    }
    g.open();
    await settle();
    assert.deepEqual(r.waiting().map((t) => [t.ms, t.at]), [[EVERY, T0 + 300_000]], 'the period runs from the end of the step');
    assert.equal(loop.busySinceMs(), null);
    assert.equal(loop.beatMs(), T0 + 300_000);
  });

  it('one step after 10 missed periods, and the next one a whole period later (P: catch-up); the worst lateness is kept', async () => {
    const { r, loop } = rig();
    loop.start();
    await r.fire();
    r.now += EVERY * 11; // due after 1 period, fired after 11: 10 late
    await r.fire();
    assert.equal(r.steps, 2);
    assert.deepEqual(r.waiting().map((t) => t.ms), [EVERY]);
    assert.equal(loop.stats().latestMs, EVERY * 10);
    r.now += EVERY + 7;
    await r.fire();
    assert.equal(r.steps, 3);
    assert.deepEqual(loop.stats(), { steps: 3, throws: 0, latestMs: EVERY * 10 }, 'the worst, not the last');
  });

  it('lateness: now minus the due time; the first step is due at start(), an early or late clock never makes it negative', async () => {
    const { r, loop } = rig();
    loop.start();
    r.now += 12;
    await r.fire();
    assert.equal(loop.stats().latestMs, 12);
    r.now += EVERY + 13;
    await r.fire();
    assert.equal(loop.stats().latestMs, 13);
    r.now -= 5_000; // a clock that goes back
    await r.fire();
    assert.equal(loop.stats().latestMs, 13);
    assert.equal(r.steps, 3);
  });

  it('the time a slow step takes is not lateness of the next one', async () => {
    const { r, loop } = rig({ name: 'p3', everyMs: 1_000 });
    r.step = async () => {
      r.now += 6_000;
    };
    loop.start();
    await r.fire();
    r.now += 1_000;
    await r.fire();
    assert.equal(loop.stats().latestMs, 0);
  });
});

describe('createLoop: a step that throws', () => {
  it('a throw and a rejection each say threw once, with the name, and the next timer is set (P: the loop ends)', async () => {
    for (const how of ['throw', 'reject'] as const) {
      const { r, loop } = rig({ name: 'health', everyMs: 1_000 });
      loop.start();
      await r.fire();
      r.step = () => {
        if (how === 'throw') {
          throw new Error('a bug');
        }
        return Promise.reject(new Error('a bug'));
      };
      r.now += 1_000;
      await r.fire();
      assert.deepEqual(r.said, ['health'], how);
      assert.equal(loop.busySinceMs(), null, how);
      assert.deepEqual(r.waiting().map((t) => t.ms), [1_000], how);
      assert.deepEqual(loop.stats(), { steps: 2, throws: 1, latestMs: 0 }, `${how}: a thrown step is a step (R200)`);
      r.step = () => undefined;
      r.now += 1_000;
      await r.fire();
      assert.deepEqual(r.said, ['health'], how);
      assert.equal(r.steps, 3);
      assert.deepEqual(loop.stats(), { steps: 3, throws: 1, latestMs: 0 }, how);
    }
  });

  it('the beat is the end of the last good step: a throw or a rejection does not move it (P)', async () => {
    const { r, loop } = rig();
    loop.start();
    r.now += 10;
    await r.fire();
    assert.equal(loop.beatMs(), T0 + 10);
    for (const step of [(): never => { throw new Error('a bug'); }, (): Promise<void> => Promise.reject(new Error('a bug'))]) {
      r.step = step;
      for (let i = 0; i < 10; i += 1) {
        r.now += 1_000;
        await r.fire();
        assert.equal(loop.beatMs(), T0 + 10, 'ten seconds of throws are ten seconds without a beat');
      }
    }
    r.step = async () => {
      r.now += 40;
    };
    r.now += 1_000;
    const ends = r.now + 40;
    await r.fire();
    assert.equal(loop.beatMs(), ends, 'and the end of the step, not its beginning');
  });

  it('a throw before the first good step leaves the beat of start()', async () => {
    const { r, loop } = rig();
    r.step = () => {
      throw new Error('a bug');
    };
    loop.start();
    r.now += 700;
    await r.fire();
    assert.equal(loop.beatMs(), T0);
  });

  it('a `threw` that throws itself stops nothing', async () => {
    let said = 0;
    const { r, loop } = rig({
      threw: () => {
        said += 1;
        throw new Error('the sink is down');
      },
    });
    r.step = () => {
      throw new Error('a bug');
    };
    loop.start();
    await r.fire();
    r.now += EVERY;
    await r.fire();
    assert.equal(said, 2);
    assert.equal(r.waiting().length, 1);
    assert.equal(loop.stats().throws, 2);
  });
});

describe('createLoop: stop()', () => {
  it('cancels the waiting timer; is final: a later start() does nothing', async () => {
    const { r, loop } = rig();
    loop.start();
    await r.fire();
    loop.stop();
    assert.equal(r.waiting().length, 0);
    loop.start();
    loop.stop();
    assert.equal(r.waiting().length, 0);
    assert.equal(r.steps, 1);
    const never = rig();
    never.loop.stop();
    never.loop.start();
    assert.equal(never.r.timers.length, 0, 'stopped before it was started');
    assert.equal(never.loop.beatMs(), null);
  });

  it('stop during a pending step: the step ends, no timer is set (P: a timer set after stop), rejected or not', async () => {
    for (const how of ['open', 'fail'] as const) {
      const { r, loop } = rig({ name: 'p3' });
      const g = gate();
      r.step = () => g.promise;
      loop.start();
      await r.fire();
      loop.stop();
      g[how]();
      await settle();
      assert.equal(r.waiting().length, 0, how);
      assert.equal(r.timers.length, 1, how);
      assert.equal(r.steps, 1, how);
    }
  });

  it('a step that stops its own loop, in time and after an await, sets no timer', async () => {
    for (const later of [false, true]) {
      const { r, loop } = rig();
      r.step = async () => {
        if (later) {
          await Promise.resolve();
        }
        loop.stop();
      };
      loop.start();
      await r.fire();
      assert.equal(r.waiting().length, 0);
    }
  });

  it('a timer that fires after stop() all the same (its cancel did nothing, or threw) runs no step', async () => {
    const fns: (() => void)[] = [];
    let steps = 0;
    for (const cancel of [(): void => undefined, (): void => { throw new Error('no cancel'); }]) {
      const loop = createLoop({
        name: 'tick',
        everyMs: EVERY,
        timers: { after: (_ms, fn) => { fns.push(fn); return cancel; } },
        mono: { nowMs: () => T0 },
        step: () => { steps += 1; },
        threw: () => undefined,
      });
      loop.start();
      assert.doesNotThrow(() => loop.stop());
      fns.at(-1)?.();
      await settle();
      assert.equal(steps, 0);
      assert.equal(loop.stats().steps, 0);
    }
    assert.equal(fns.length, 2, 'and sets no timer');
  });
});

describe('createLoop: a timer or a clock that fails', () => {
  it('an `after` that throws says threw, never leaves start() or the step, and the loop is dead (R203): its beat ages', async () => {
    const { r, loop } = rig({ name: 'health' });
    r.afterThrows = true;
    assert.doesNotThrow(() => loop.start());
    assert.deepEqual(r.said, ['health']);
    r.afterThrows = false;
    loop.start();
    assert.equal(r.timers.length, 0);
    const later = rig({ name: 'health' });
    later.loop.start();
    later.r.afterThrows = true;
    later.r.now += 5;
    await later.r.fire();
    assert.deepEqual(later.r.said, ['health']);
    assert.equal(later.r.steps, 1);
    assert.equal(later.loop.beatMs(), T0 + 5, 'the step itself was good');
    later.r.afterThrows = false;
    later.r.now += 60_000;
    await settle();
    later.loop.start();
    assert.equal(later.r.waiting().length, 0);
    assert.equal(later.loop.beatMs(), T0 + 5);
  });

  it('a clock that throws or gives no finite number: no throw leaves the loop and no beat is made (R201)', async () => {
    for (const break_ of [(r: Rig) => { r.clockThrows = true; }, (r: Rig) => { r.now = Number.NaN; }, (r: Rig) => { r.now = Number.POSITIVE_INFINITY; }]) {
      const { r, loop } = rig();
      loop.start();
      await r.fire();
      assert.equal(loop.beatMs(), T0);
      break_(r);
      await r.fire();
      assert.equal(loop.beatMs(), T0, 'the beat stays the last good one');
      assert.ok(Number.isFinite(loop.stats().latestMs));
      const first = rig();
      break_(first.r);
      assert.doesNotThrow(() => first.loop.start());
      assert.equal(first.loop.beatMs(), null, 'a start nobody can time is no beat');
    }
  });
});

describe('createLoop: a name of one\'s own (step 3k-5a, PHASE3_DESIGN s.24.23)', () => {
  it('a name that is none of the plane\'s four type-checks, reaches `threw` as itself, and LoopName stays those four', async () => {
    const said: 'exits'[] = [];
    const waiting: (() => void)[] = [];
    const own: LoopOptions<'exits'> = {
      name: 'exits',
      everyMs: 1_000,
      timers: { after: (_ms, fn) => (waiting.push(fn), () => undefined) },
      mono: { nowMs: () => T0 },
      step: () => {
        throw new Error('step');
      },
      threw: (name) => void said.push(name), // its type is the loop's own name, not any text
    };
    const loop = createLoop(own);
    loop.start();
    waiting.shift()?.();
    await settle();
    assert.deepEqual([said, loop.stats().throws, waiting.length], [['exits'], 1, 1]);
    loop.stop();
    // @ts-expect-error: the plane's loops keep their four names
    const wide: LoopName = 'exits';
    // @ts-expect-error: without a name of its own a loop is one of the plane's
    const plain: LoopOptions = own;
    assert.deepEqual([wide, plain.name], ['exits', 'exits']);
  });
});
