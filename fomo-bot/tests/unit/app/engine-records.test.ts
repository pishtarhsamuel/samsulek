// Step 3i-4 in the engine (PHASE3_DESIGN s.22.5, s.22.6, s.22.11): startPaperEngine makes one recorder after the fault sink
// and before the plane, on its own database, clocks and sinks, and hands it to the plane; close() stops the plane, closes the
// recorder, then closes the database; what one run learned of FOMO's hours is there when the next begins. The real engine and
// the real plane over the fake provider of data-plane-world.ts, a real database file in a temp folder, a hand clock. Written
// from the text before the code exists (D14); the planted bugs stand in the titles ("P:"). That the read-only shadow gets no
// recorder and leaves no file is in shadow.test.ts and tests/architecture/shadow-rules.test.ts.
//
// Readings of the text:
// - R477 `PaperEngine.records` has `counts` alone: nobody outside the engine can write a record or close the recorder.
// - R478 the recorder is closed before the database, but a plane whose stop() throws still leaves both closed.
// - R479 "within the first signal steps": the hours are back by the first signal step after the first good chainTime; one minute
//   after the plane's start is allowed here.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DataPlane, DataPlaneOptions } from '../../../src/app/data-plane.ts';
import { startPaperEngine, type PaperEngine } from '../../../src/app/engine.ts';
import type { Records } from '../../../src/app/records.ts';
import type { MonoClock } from '../../../src/core/clock.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { addHour } from '../../../src/storage/repo-flow.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { rejectOf, verdictOf, world as vetWorld } from '../safety/vet-fixtures.ts';
import { count, fileDb } from '../storage/helpers.ts';
import { MINTS, traffic } from './data-plane-world.ts';
import { POSIX, closed, engineWorld, planeOptions, serve, show, spiedEngine, withEngine, type EngineWorld } from './engine-world.ts';
import { hourOf } from './records-world.ts';
import { T } from './world.ts';

const HOUR = 3_600_000;
const MINT = addr(MINTS[0] as Uint8Array);

interface RecordsOptions {
  readonly db: Db;
  readonly clock: unknown;
  readonly guard: unknown;
  readonly mono: MonoClock;
  readonly faults: unknown;
  readonly alerts: unknown;
}
/** What the file holds once every handle is closed. */
const inFile = (w: EngineWorld, table: string): number => {
  const db = fileDb(w.file, false);
  try {
    return Number(count(db, table));
  } finally {
    db.close();
  }
};

describe('the recorder of the engine', { skip: !POSIX }, () => {
  it("one, made after the fault sink and before the plane, on the engine's own database, clock, guard, sinks and the caller's monotonic clock; the plane gets it (P: a second one; before the boot; the plane given null; a guard of its own)", async () => {
    const made: string[] = [];
    const seen: { o: RecordsOptions | null; out: Records | null; plane: DataPlaneOptions | null } = { o: null, out: null, plane: null };
    const file = await spiedEngine((maker, real, args) => {
      const out = real(...args);
      made.push(maker);
      if (maker === 'createRecords') {
        [seen.o, seen.out] = [args[0] as RecordsOptions, out as Records];
      } else if (maker === 'createDataPlane') {
        seen.plane = planeOptions(args);
      }
      return out;
    });
    await withEngine(engineWorld(), async (w) => {
      const e = file.startPaperEngine(w.options);
      try {
        const order = ['bootStorage', 'createFaultSink', 'createRecords', 'createDataPlane'].map((m) => made.indexOf(m));
        assert.ok(order.every((at, i) => at >= 0 && at > (order[i - 1] ?? -1)), made.join());
        assert.equal(made.filter((m) => m === 'createRecords').length, 1);
        const { o, out, plane } = seen;
        assert.ok(o !== null && out !== null && plane !== null);
        assert.deepEqual([o.db === e.deps.db, o.clock === e.deps.clock, o.guard === e.time.guard, o.mono === w.options.mono, o.faults === e.deps.faults], [true, true, true, true, true]);
        const alerts = w.alerts.seen.length;
        (o.alerts as { alert(a: object): void }).alert({ code: 'told-by-the-recorder', severity: 'warn' });
        assert.deepEqual(w.alerts.seen.slice(alerts).map((a) => a.code), ['told-by-the-recorder']);
        for (const k of ['verdict', 'sample', 'hours', 'readHours'] as const) {
          assert.equal(plane.records?.[k], out[k], k);
        }
        assert.deepEqual([Object.keys(e.records), Object.isFrozen(e.records)], [['counts'], true], 'R477');
        assert.deepEqual(e.records.counts(), out.counts());
        assert.equal(e.report.schemaVersion, 5, 'the boot is on the last migration (5 since step 3k-2)');
        await Promise.resolve();
      } finally {
        e.close();
      }
    });
  });

  it('at work: every minute is written once the clock is proven, a vet is a row, and the counts say so (P: a recorder that is never called)', async () => {
    await withEngine(engineWorld(), async (w) => {
      const e = startPaperEngine(w.options);
      try {
        w.join(e.data);
        const coin = vetWorld({ index: 0 });
        serve(w.net, coin);
        e.data.start();
        traffic(w.net, { fromMs: 5_000, toMs: 190_000, everyMs: 2_000 });
        await w.net.until(185_000);
        const p = e.data.safety.vet(coin.request);
        await w.net.advance(1_000);
        const v = await p;
        assert.ok(typeof v === 'object' && v.verdict === 'reject', show(v));
        const c = e.records.counts();
        assert.deepEqual([c.verdicts, c.samples, c.flowRows, c.failed, c.slow], [1, 3, 27, 0, 0], show(c));
        assert.deepEqual([count(e.deps.db, 'safety_verdicts'), count(e.deps.db, 'flow_minutes')], [1n, 27n]);
        assert.equal(e.deps.db.get('SELECT mint FROM safety_verdicts')?.['mint'], coin.mint);
        assert.deepEqual([e.deps.latch.blocked(), w.fatal], [[], []]);
      } finally {
        e.close();
      }
    });
  });
});

describe('close(): the plane, the recorder, the database', { skip: !POSIX }, () => {
  /** An engine whose plane and recorder say when they are ended, and whether the database still answered. */
  async function told(stop: (p: DataPlane) => void = (p) => p.stop()): Promise<{ readonly said: string[]; readonly file: Awaited<ReturnType<typeof spiedEngine>> }> {
    const said: string[] = [];
    let db: Db | null = null;
    const note = (what: string): void => {
      let answers = false;
      try {
        answers = db?.get('SELECT 1 AS one') !== undefined;
      } catch {
        // closed already
      }
      said.push(`${what}, the database ${answers ? 'open' : 'closed'}`);
    };
    const file = await spiedEngine((maker, real, args) => {
      const out = real(...args);
      if (maker === 'bootStorage') {
        db = (out as { readonly db: Db }).db;
      } else if (maker === 'createDataPlane') {
        const plane = out as DataPlane;
        return Object.freeze({
          ...plane,
          stop: () => {
            note('plane');
            stop(plane);
          },
        });
      } else if (maker === 'createRecords') {
        const r = out as Records;
        return Object.freeze({
          ...r,
          close: () => {
            note('records');
            r.close();
          },
        });
      }
      return out;
    });
    return { said, file };
  }

  it('in this order, each while the database still answers; then it is closed; twice is harmless (P: the database before the recorder; the recorder before the plane; never closed)', async () => {
    const { said, file } = await told();
    await withEngine(engineWorld(), async (w) => {
      const e = file.startPaperEngine(w.options);
      e.data.start();
      await w.net.advance(20_000);
      e.close();
      assert.deepEqual(said.slice(0, 2), ['plane, the database open', 'records, the database open']);
      closed(w);
      assert.doesNotThrow(() => {
        e.close();
      });
    });
  });

  it('a plane that throws as it stops: the recorder and the database are closed all the same (R478; P: the recorder left open on a closed file)', async () => {
    const { said, file } = await told((p) => {
      p.stop();
      throw new Error('the plane, as it stops');
    });
    await withEngine(engineWorld(), (w) => {
      const e = file.startPaperEngine(w.options);
      try {
        e.close();
      } catch {
        // whether it says so is the engine's matter
      }
      assert.deepEqual(said.slice(0, 2), ['plane, the database open', 'records, the database open']);
      closed(w);
    });
  });

  it('a vet that ends after close writes nothing, alerts nothing and latches nothing (P: a write into the closed database, which is a latch and an alert)', async () => {
    await withEngine(engineWorld(), async (w) => {
      const e = startPaperEngine(w.options);
      w.join(e.data);
      const coin = vetWorld({ index: 0 });
      serve(w.net, coin);
      e.data.start();
      await w.net.until(20_000);
      let ended: unknown = null;
      w.net.knobs.answer = (s) => (s.method === 'getMultipleAccounts' ? 'hang' : undefined);
      void e.data.safety.vet(coin.request).then((v) => {
        ended = v;
      });
      await w.net.advance(1_000);
      assert.deepEqual([w.net.hanging() > 0, ended], [true, null], 'it is on its way');
      e.close();
      const [alerts, counts] = [w.alerts.seen.length, e.records.counts()];
      w.net.knobs.answer = () => undefined;
      w.net.release();
      await w.net.advance(60_000);
      assert.ok(ended !== null, 'its caller gets an answer');
      assert.deepEqual([w.alerts.seen.length, e.deps.latch.blocked(), w.fatal, e.records.counts()], [alerts, [], [], counts]);
      closed(w);
      assert.equal(inFile(w, 'safety_verdicts'), 0);
    });
  });

  it('nor does a recorder that is called by hand after it: false, [] and silence', async () => {
    const seen: { r: Records | null } = { r: null };
    const file = await spiedEngine((maker, real, args) => {
      const out = real(...args);
      seen.r = maker === 'createRecords' ? (out as Records) : seen.r;
      return out;
    });
    await withEngine(engineWorld(), (w) => {
      const e = file.startPaperEngine(w.options);
      e.close();
      const r = seen.r ?? assert.fail('a recorder');
      const alerts = w.alerts.seen.length;
      r.sample([]);
      r.hours([hourOf(T, 1)]);
      assert.deepEqual([r.verdict(verdictOf()), r.verdict(rejectOf()), r.readHours(), w.alerts.seen.length, e.deps.latch.blocked()], [false, false, [], alerts, []]);
    });
  });
});

describe('a second start on the same file', { skip: !POSIX }, () => {
  const ready = (e: PaperEngine): boolean | undefined => e.data.crowd(MINT)?.evidence.baselineReady;

  it('hours written by an earlier run are its baselines within the first signal steps, and are written once (R479; P: never loaded; written again at every step)', async () => {
    const w = engineWorld((db) => {
      db.transaction((tx) => [2, 1].map((n) => addHour(tx, hourOf(T, n, { feeRatioBps: 5_000 })))); // every metric: a baseline without one is not ready
    });
    await withEngine(w, async () => {
      const e = startPaperEngine(w.options);
      try {
        w.join(e.data);
        e.data.start();
        traffic(w.net, { fromMs: 5_000, toMs: 60_000, everyMs: 2_000 });
        await w.net.until(60_000);
        assert.deepEqual([ready(e), e.records.counts().hours, count(e.deps.db, 'flow_baselines')], [true, 0, 2n]);
      } finally {
        e.close();
      }
    });
  });

  it('end to end: two hours of one run, a restart, and the next run is ready in its first minute, where the first was not (P: the hours never handed over)', async () => {
    const w = engineWorld(undefined, 1, { pageMax: 90 });
    await withEngine(w, async () => {
      const one = startPaperEngine(w.options);
      w.join(one.data);
      one.data.start();
      traffic(w.net, { fromMs: 1_000, toMs: 2 * HOUR + 3 * 60_000, everyMs: 2_200, users: 12 });
      await w.net.until(60_000);
      assert.equal(ready(one), false, 'the first run knows no hour');
      await w.net.until(2 * HOUR + 90_000);
      assert.deepEqual([ready(one), one.records.counts().hours, count(one.deps.db, 'flow_baselines')], [true, 2, 2n], show(one.records.counts()));
      assert.deepEqual([one.records.counts().failed, one.records.counts().slow, one.records.counts().paused], [0, 0, 0]);
      one.close();

      const two = startPaperEngine(w.options);
      try {
        w.join(two.data);
        two.data.start();
        assert.equal(two.report.schemaVersion, 5);
        await w.net.advance(60_000);
        assert.deepEqual([ready(two), two.records.counts().hours, count(two.deps.db, 'flow_baselines')], [true, 0, 2n]);
      } finally {
        two.close();
      }
    });
  });
});
