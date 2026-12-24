// The run loop and the money (docs/PHASE3_DESIGN.md s.24.26, P253 and P254, rows 3 to 5 of 3.2; step 3k-7a, tests 10 to 13 of
// 3.5; written before src/app/run-loop.ts): the equity observation, the held orders and the reconciler. Readings:
// - R678: "no stop trips" is read from the stored day state, the halts and the stop of the entries: the state of a world
//   whose clocks went on by 6 minutes is the one it had.
// - R679: "at most once a minute" counts from the last reconcile, whatever made it run; the 5 minutes too.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readDayState } from '../../../src/storage/repo-day.ts';
import { readFlags, readHalts } from '../../../src/storage/repo-flags.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { MIN, idOf, show } from './exit-loop-world.ts';
import { SNAPSHOT, runWorld, type RunWorld } from './run-loop-world.ts';

const count = (r: RunWorld): number => Number(r.w.raw.get('SELECT count(*) AS n FROM equity_snapshots')?.['n']);

/** What a stop leaves behind: everything of the day state but its times and the equity of the moment. */
const stops = (r: RunWorld): unknown => {
  const s = readDayState(r.w.raw, 'paper') as unknown as Readonly<Record<string, unknown>>;
  const kept = Object.fromEntries(Object.entries(s).filter(([k]) => /stop|trip|halt|pending/i.test(k)));
  return [kept, readHalts(r.w.raw).map((h) => h.reason), readFlags(r.w.raw).entriesStopped];
};

describe('app/run-loop.ts: the observation (P253)', () => {
  /** 0.3 SOL of 0.85 in one position, observed with fresh marks; then the exit loop stands still and both clocks go 6 minutes on. */
  const asleep = async (o: { readonly looks: 'real' | 'none' | 'throw' }): Promise<{ r: RunWorld; before: unknown }> => {
    let bad = false;
    const r = runWorld({
      bend: (_d, w) => ({
        exits: {
          needsReconcile: () => false,
          look: () => {
            if (o.looks === 'throw' && bad) {
              throw new Error('no look');
            }
            if (o.looks !== 'none') {
              w.loop.look();
            }
          },
        },
      }),
    });
    const { w } = r;
    w.buy(1, 300_000_000n);
    w.loop.start();
    await w.runTo(20_500);
    r.loop.start();
    await w.runTo(20_600);
    assert.deepEqual(r.ran(SNAPSHOT), [20_500], show(w.faults));
    const before = stops(r);
    w.loop.stop();
    bad = true;
    w.jump({ mono: 6 * MIN, wall: 6 * MIN });
    r.reading();
    return { r, before };
  };

  it('10: a position open, no step of the exit loop after a gap of 6 minutes: the next step observes and no stop trips (C151, C155; P: no look(), or after)', async () => {
    const { r, before } = await asleep({ looks: 'real' });
    await r.w.run(1_000);
    assert.equal(r.ran(SNAPSHOT).length, 2, show(r.w.faults));
    assert.deepEqual(stops(r), before);
    const other = await asleep({ looks: 'none' });
    await other.r.w.run(1_000);
    assert.equal(other.r.ran(SNAPSHOT).length, 2);
    assert.notDeepEqual(stops(other.r), other.before, 'the test can fail: old marks trip one');
  });

  it('10: the same through observe() alone', async () => {
    const { r, before } = await asleep({ looks: 'real' });
    r.loop.observe();
    assert.equal(r.ran(SNAPSHOT).length, 2, show(r.w.faults));
    assert.deepEqual(stops(r), before);
  });

  it('10: look() throws: no snapshot, one fault of the site run-loop; by the step and by observe()', async () => {
    for (const how of ['step', 'observe'] as const) {
      const { r, before } = await asleep({ looks: 'throw' });
      if (how === 'step') {
        await r.w.run(1_000);
      } else {
        assert.doesNotThrow(() => {
          r.loop.observe();
        });
      }
      assert.equal(r.ran(SNAPSHOT).length, 1, how);
      assert.deepEqual(r.w.faults.map((f) => f.site), ['run-loop'], how);
      assert.deepEqual(stops(r), before, how);
    }
  });

  it('11: observe() answers nothing, and the snapshot is stored when it returns; the 5 s job waits 5 s from there', async () => {
    const r = runWorld();
    r.loop.start();
    await r.w.runTo(2_500);
    assert.equal(count(r), 1);
    const answer = r.loop.observe() as unknown;
    assert.equal(count(r), 2, 'at once, before any microtask');
    assert.equal(answer, undefined);
    await r.w.runTo(13_100);
    assert.deepEqual(r.ran(SNAPSHOT), [0, 2_500, 8_000, 13_000]);
  });
});

describe('app/run-loop.ts: the orders a run holds (row 3)', () => {
  const OR = (n: number): string => `or_${n.toString(16).padStart(32, 'e')}`;
  const statusOf = (r: RunWorld, id: string): unknown => r.w.raw.get('SELECT status FROM orders WHERE id = ?', id)?.['status'];

  it('12: held for 10 minutes it stays submitted through every reconcile (P: another set handed on); taken out, the next one settles it; told once, over 300,000 ms', async () => {
    const r = runWorld();
    const { w } = r;
    w.buy(1);
    w.buy(2);
    w.wrote(1, 'submitted', { orderId: OR(1) });
    r.loop.start();
    await w.runTo(500);
    w.running.add(OR(1)); // seen first by the step at 1,000
    await w.runTo(301_000);
    assert.equal(w.said('order-held-long').length, 0, 'exactly 300,000 ms');
    await w.runTo(302_000);
    assert.deepEqual(w.said('order-held-long').map((a) => a.severity), ['warn']);
    await w.runTo(600_500);
    assert.ok(r.reconciled.length >= 3, show(r.reconciled));
    assert.equal(statusOf(r, OR(1)), 'submitted');
    assert.deepEqual(w.said('paper-order-stale'), []);
    assert.equal(w.said('order-held-long').length, 1);
    w.running.delete(OR(1));
    w.wrote(2, 'submitted', { orderId: OR(2) });
    w.running.add(OR(2)); // seen from 601,000
    await w.runTo(901_000);
    assert.equal(statusOf(r, OR(1)), 'failed');
    assert.equal(statusOf(r, OR(2)), 'submitted');
    assert.equal(w.said('order-held-long').length, 1);
    await w.runTo(902_000);
    assert.equal(w.said('order-held-long').length, 2, 'again for another order');
    assert.deepEqual(readHalts(w.raw), []);
  });

  it('12: an order that is gone is forgotten: held again, it has its 5 minutes again', async () => {
    const r = runWorld();
    r.w.running.add(OR(1));
    r.loop.start();
    await r.w.runTo(200_500);
    r.w.running.delete(OR(1));
    await r.w.runTo(201_500);
    r.w.running.add(OR(1)); // seen from 202,000
    await r.w.runTo(502_000);
    assert.deepEqual(r.w.said('order-held-long'), []);
    await r.w.runTo(503_000);
    assert.equal(r.w.said('order-held-long').length, 1);
  });
});

describe('app/run-loop.ts: the reconciler (P254)', () => {
  const made = (): { r: RunWorld; ask: { needs: boolean } } => {
    const ask = { needs: false };
    const r = runWorld({ bend: (d) => ({ exits: { look: () => d.exits.look(), needsReconcile: () => ask.needs } }) });
    return { r, ask };
  };
  const times = (r: RunWorld): number[] => r.reconciled.map((x) => x.at);

  it('13: in the first step, then every 5 minutes', async () => {
    const { r } = made();
    r.loop.start();
    await r.w.runTo(10 * MIN + 500);
    assert.deepEqual(times(r), [0, 5 * MIN, 10 * MIN]);
    assert.ok(r.reconciled.every((x) => x.codes.includes('reconcile:ok')), show(r.reconciled));
  });

  it('13: asked for, for 5 minutes on end: one a minute, no more (P); then the 5 minutes again', async () => {
    const { r, ask } = made();
    r.loop.start();
    await r.w.runTo(500);
    ask.needs = true;
    await r.w.runTo(5 * MIN + 500);
    assert.deepEqual(times(r), [0, 1, 2, 3, 4, 5].map((m) => m * MIN));
    ask.needs = false;
    await r.w.runTo(11 * MIN);
    assert.deepEqual(times(r).slice(6), [10 * MIN]);
  });

  it('13: asked for late: at the next step', async () => {
    const { r, ask } = made();
    r.loop.start();
    await r.w.runTo(100_500);
    ask.needs = true;
    await r.w.runTo(101_000);
    assert.deepEqual(times(r), [0, 101_000]);
  });

  it('13: after an error none before 60 s, asked for or not, and one then', async () => {
    for (const needs of [true, false]) {
      const { r, ask } = made();
      r.loop.start();
      await r.w.runTo(500);
      ask.needs = needs;
      const due = needs ? MIN : 5 * MIN;
      await r.w.runTo(due - 2_500);
      r.loop.observe(); // so that the reconciler is alone in the step that fails
      await r.w.runTo(due - 500);
      const before = r.txs.length;
      r.sw.onTx = () => {
        throw new StorageError('other', 'injected by the test');
      };
      await r.w.runTo(due + 500);
      r.sw.onTx = null;
      assert.equal(r.txs.length, before + 1);
      assert.deepEqual(r.w.faults.map((f) => [f.at, f.site]), [[due, 'reconcile']]);
      const done = times(r).length;
      await r.w.runTo(due + MIN - 500);
      assert.equal(times(r).length, done, `needs ${needs}: none before the minute is over`);
      await r.w.runTo(due + MIN);
      assert.equal(times(r).at(-1), due + MIN, `needs ${needs}`);
    }
  });

  it('a real one: a sale whose run held nothing is settled as failed by the first step, and the position is there to sell again', async () => {
    const r = runWorld();
    r.w.buy(1);
    r.w.wrote(1, 'submitted', { at: r.w.wall() - 121_000 });
    r.loop.start();
    await r.w.runTo(0);
    assert.deepEqual(r.w.sales(1).map((s) => s.status), ['failed'], show(r.reconciled));
    assert.equal(r.w.said('paper-order-stale').length, 1);
    assert.equal(r.w.raw.get('SELECT status FROM positions WHERE id = ?', idOf(1))?.['status'] === 'closed', false);
  });
});
