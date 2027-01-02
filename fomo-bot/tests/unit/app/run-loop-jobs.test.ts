// The run loop when something fails, the disk and the clean-up (docs/PHASE3_DESIGN.md s.24.26, P252, P255 and P256, rows 3 to 7
// of 3.2; step 3k-7a, tests 14 to 17 of 3.5; written before src/app/run-loop.ts). Readings:
// - R680: the hostile part of each row is the one that can throw into it: the set itself (3), `look()` (4), `needsReconcile()`
//   (5; asked from the first minute on), `breakers.disk()` (6, for a throw of `freeBytes()` is an answer), a clean-up's own
//   transaction (7) and the writing of the feed's counts (8, step 3k-15d).
// - R681: a clean-up of which one half failed is due again after 15 s, as any row that threw.
// - R682: while the free space is unknown it is looked at every 5 minutes, as ever.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { activeBans, addBan, readHalts } from '../../../src/storage/repo-flags.ts';
import { HOUR, MIN, mintOf, show } from './exit-loop-world.ts';
import { PRUNE_BANS, PRUNE_REQUESTS, SNAPSHOT, busy, runWorld, type RunWorld } from './run-loop-world.ts';

const HELD = `or_${'f'.padStart(32, '0')}`;
const DAY = 24 * HOUR;
const halts = (r: RunWorld): string[] => readHalts(r.w.raw).map((h) => h.reason);
const runFaults = (r: RunWorld): number[] => r.w.faults.filter((f) => f.site === 'run-loop').map((f) => f.at);

describe('app/run-loop.ts: the counts of the feed (C188)', () => {
  it('at the start and every 10 minutes, also while the database is busy (P: a database job)', async () => {
    const r = runWorld();
    r.loop.start();
    await r.w.runTo(595_000);
    r.sw.onTx = busy;
    await r.w.runTo(1_260_000);
    assert.deepEqual(r.fed, [0, 600_000, 1_200_000]);
  });
});

describe('app/run-loop.ts: one row that throws (3.2)', () => {
  const boom = (): never => {
    throw new Error('injected by the test');
  };
  class Hostile extends Set<string> {
    override get size(): number {
      return boom();
    }
    override [Symbol.iterator](): never {
      return boom();
    }
    override forEach(): never {
      return boom();
    }
    override values(): never {
      return boom();
    }
    override keys(): never {
      return boom();
    }
  }
  const rows: readonly (readonly [number, (asked: number[]) => RunWorld])[] = [
    [3, () => runWorld({ bend: (d) => ({ reconcile: { ...d.reconcile, running: new Hostile() } }) })],
    [
      4,
      (asked) =>
        runWorld({
          bend: (_d, w) => ({
            exits: {
              needsReconcile: () => false,
              look: () => {
                asked.push(w.at());
                boom();
              },
            },
          }),
        }),
    ],
    [
      5,
      (asked) =>
        runWorld({
          bend: (d, w) => ({
            exits: {
              look: () => d.exits.look(),
              needsReconcile: () => {
                asked.push(w.at());
                return boom();
              },
            },
          }),
        }),
    ],
    [
      6,
      (asked) =>
        runWorld({
          bend: (d, w) => ({
            breakers: {
              step: (wall) => {
                d.breakers.step(wall);
              },
              stop: () => {
                d.breakers.stop();
              },
              disk: () => {
                asked.push(w.at());
                boom();
              },
            },
          }),
        }),
    ],
    [
      8,
      (asked) =>
        runWorld({
          bend: (_d, w) => ({
            tellFeed: () => {
              asked.push(w.at());
              boom();
            },
          }),
        }),
    ],
    [
      7,
      (asked) => {
        const r = runWorld();
        r.sw.onSql = (sql) => {
          if (sql.startsWith(PRUNE_BANS)) {
            asked.push(r.w.at());
            boom();
          }
        };
        return r;
      },
    ],
  ];

  for (const [row, make] of rows) {
    it(`14: row ${row} throws: the others run as ever (P: one try for all), and it is asked again after 15 s, not before`, async () => {
      const asked: number[] = [];
      const r = make(asked);
      const { w } = r;
      w.running.add(HELD);
      r.loop.start();
      await w.runTo(100_000);
      const first = runFaults(r)[0];
      assert.ok(first !== undefined && first <= 61_000, show(w.faults));
      if (row !== 5) {
        assert.equal(first, 0);
      }
      const at = [0, 1, 2].map((i) => first + i * 15_000);
      assert.deepEqual(runFaults(r).slice(0, 3), at);
      if (row !== 3) {
        assert.deepEqual(asked.slice(0, 3), at);
      }
      await w.runTo(302_000);
      const seen = (n: number, times: number[]): void => {
        if (n !== row) {
          assert.equal(times[0], 0, `row ${n} ran in the first step`);
        }
      };
      seen(4, r.ran(SNAPSHOT));
      seen(5, r.reconciled.map((x) => x.at));
      seen(6, r.freeAsked);
      seen(7, r.ran(PRUNE_BANS));
      assert.equal(r.ran(PRUNE_REQUESTS)[0], 0, 'and its second half whatever the first did');
      assert.equal(w.said('order-held-long').length, row === 3 ? 0 : 1);
      if (row !== 4) {
        assert.equal(r.ran(SNAPSHOT).length, 61);
      }
      assert.ok(w.latch.blocked().includes('bug'), 'a throw here is a bug: it latches entries');
      assert.deepEqual(halts(r), []);
    });
  }
});

describe('app/run-loop.ts: a busy database (P252)', () => {
  it('15: busy at the observation: no other transaction in this step or for 15 s (P); observe() by hand still runs', async () => {
    const r = runWorld();
    r.sw.onTx = busy;
    r.loop.start();
    await r.w.runTo(500);
    r.sw.onTx = null;
    assert.equal(r.txs.length, 1, 'one try, and not the reconciler, the disk or the clean-up after it');
    await r.w.runTo(7_500);
    assert.equal(r.txs.length, 1);
    r.loop.observe();
    assert.equal(r.ran(SNAPSHOT).length, 1);
    assert.deepEqual([r.txs.length, r.reconciled.length], [2, 0]);
    await r.w.runTo(14_900);
    assert.equal(r.txs.length, 2, 'the pause is as long as it was');
    await r.w.runTo(15_000);
    assert.deepEqual([r.ran(SNAPSHOT).at(-1), r.reconciled.at(-1)?.at, r.ran(PRUNE_BANS), r.ran(PRUNE_REQUESTS)], [15_000, 15_000, [15_000], [15_000]], 'they stayed due');
    assert.deepEqual(halts(r), []);
  });

  it('15: busy at the reconciler: the clean-up waits too', async () => {
    const r = runWorld();
    r.sw.onTx = (n) => (n === 2 ? busy() : undefined);
    r.loop.start();
    await r.w.runTo(14_900);
    assert.deepEqual([r.ran(SNAPSHOT), r.reconciled.length, r.ran(PRUNE_BANS).length, r.txs.length], [[0], 0, 0, 2]);
    await r.w.runTo(15_000);
    assert.deepEqual(r.ran(PRUNE_BANS), [15_000]);
    await r.w.runTo(MIN);
    assert.equal(r.reconciled[0]?.at, MIN, 'the reconciler after its minute (P254)');
  });

  it('15: another program holds the file for a minute: one wait of 5 s, then 15 s without a job, again and again', async () => {
    const r = runWorld();
    const { w } = r;
    w.set.locked = true;
    r.loop.start();
    await w.runTo(MIN);
    w.set.locked = false;
    const at = r.txs.map((t) => t.at);
    assert.ok(at.length >= 3 && at.length <= 4, show(at));
    at.forEach((t, i) => {
      assert.ok(i === 0 || t - (at[i - 1] as number) >= 20_000, show(at));
    });
    assert.ok(w.latch.blocked().includes('storage-busy'), 'the third in ten minutes latches');
  });
});

describe('app/run-loop.ts: the free space (P255)', () => {
  it('16: 314,572,800 bytes are enough; one less: the disk-db halt and one disk-low, no second one 5 minutes later', async () => {
    const enough = runWorld();
    enough.sw.free = 314_572_800;
    enough.loop.start();
    await enough.w.runTo(11 * MIN);
    assert.deepEqual(enough.freeAsked, [0, 5 * MIN, 10 * MIN]);
    assert.deepEqual([halts(enough), enough.w.alerts.map((a) => a.code)], [[], []]);
    const low = runWorld();
    low.sw.free = 314_572_799;
    low.loop.start();
    await low.w.runTo(0);
    assert.deepEqual(halts(low), ['disk-db']);
    await low.w.runTo(11 * MIN);
    assert.deepEqual(low.freeAsked, [0, 5 * MIN, 10 * MIN]);
    assert.deepEqual(low.w.said('disk-low').map((a) => [a.severity, a.at]), [['warn', 0]]);
    assert.deepEqual(halts(low), ['disk-db']);
    assert.deepEqual(low.open(), [], 'the space is known: RESOURCES has nothing to say of it');
  });

  it('16: the halt cannot be written: no disk-low, nothing else for 15 s, then both', async () => {
    const r = runWorld();
    r.sw.free = 0;
    r.sw.onSql = (sql) => (sql.startsWith('INSERT INTO audit_log') ? busy() : undefined); // a halt's own row, the only one here
    r.loop.start();
    await r.w.runTo(500);
    r.sw.onSql = null;
    assert.deepEqual([halts(r), r.w.said('disk-low').length, r.w.said('halt-write-failed').length], [[], 0, 1], show(r.w.alerts));
    const n = r.txs.length;
    await r.w.runTo(14_900);
    assert.equal(r.txs.length, n);
    await r.w.runTo(15_000);
    assert.deepEqual([halts(r), r.w.said('disk-low').length], [['disk-db'], 1]);
  });

  it('16: null, NaN, -1 or a throw: no halt, RESOURCES open; readable again: 10 minutes, then quiet', async () => {
    for (const free of [null, Number.NaN, Number.POSITIVE_INFINITY, -1, 'throw'] as const) {
      const r = runWorld();
      const { w } = r;
      const changes = (): string[] => r.changes.filter((c) => c.breaker === 'RESOURCES').map((c) => `${c.to} ${c.why}`);
      r.loop.start();
      await w.runTo(5 * MIN + 500);
      assert.deepEqual(r.open(), [], String(free));
      r.sw.free = free;
      await w.runTo(10 * MIN + 2_000);
      assert.deepEqual(r.open(), ['RESOURCES'], String(free));
      assert.deepEqual([halts(r), w.said('disk-unknown').length, w.said('disk-low').length], [[], 1, 0], String(free));
      r.sw.free = 10_000_000_000;
      await w.runTo(15 * MIN + 500);
      assert.deepEqual(r.freeAsked, [0, 5 * MIN, 10 * MIN, 15 * MIN]);
      assert.equal(changes().at(-1), 'open disk-unknown');
      await w.runTo(25 * MIN - 2_000);
      assert.equal(changes().at(-1), 'open disk-unknown', '10 minutes after the last step that did not know');
      await w.runTo(25 * MIN + 1_000);
      assert.equal(changes().at(-1), 'quiet normal');
      assert.deepEqual(r.open(), ['RESOURCES']);
      await w.runTo(30 * MIN + 1_000);
      assert.deepEqual(r.open(), []);
      assert.deepEqual([w.said('disk-unknown').length, w.said('breaker-clear:resources').length], [1, 1]);
      assert.deepEqual(w.faults, [], 'no fault: it is an answer');
    }
  });
});

describe('app/run-loop.ts: the clean-up (P256)', () => {
  /** Hours go by in blocks of a minute: 59 s of standing still and one step. */
  const minutes = async (r: RunWorld, n: number): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      r.w.jump({ mono: 59_000, wall: 59_000 });
      if (r.sw.readings) {
        r.reading();
      }
      await r.w.run(1_000);
    }
  };
  const bans = (r: RunWorld): string[] => (r.w.raw.all('SELECT key FROM entry_bans ORDER BY key') as { key: string }[]).map((b) => b.key);

  it('17: not on a clock the guard does not trust (P); within a minute once it is; then not for 24 hours', async () => {
    const r = runWorld({ readings: false });
    const { w } = r;
    const old = mintOf(21);
    const running = mintOf(22);
    w.raw.transaction((tx) => {
      addBan(tx, { kind: 'mint-cooldown', key: old, until: w.wall() - 2 * DAY, reason: 'exit', at: w.wall() - 3 * DAY });
      addBan(tx, { kind: 'mint-cooldown', key: running, until: w.wall() + 3 * DAY, reason: 'exit', at: w.wall() });
    });
    r.loop.start();
    await w.runTo(3 * MIN + 500);
    assert.deepEqual([r.ran(PRUNE_BANS), r.ran(PRUNE_REQUESTS)], [[], []]);
    assert.equal(bans(r).length, 2);
    r.sw.readings = true;
    r.reading();
    await w.runTo(4 * MIN + 1_000);
    const first = r.ran(PRUNE_BANS)[0];
    assert.ok(first !== undefined);
    assert.deepEqual([r.ran(PRUNE_BANS).length, r.ran(PRUNE_REQUESTS)], [1, [first]]);
    assert.deepEqual(bans(r), [running], 'the one that ended two days ago is gone, the running one stays');
    assert.equal(activeBans(w.raw, w.wall()).length, 1);
    await minutes(r, 24 * 60 - 2);
    assert.equal(r.ran(PRUNE_BANS).length, 1);
    await minutes(r, 3);
    assert.equal(r.ran(PRUNE_BANS).length, 2);
    assert.equal(r.ran(PRUNE_REQUESTS).length, 2);
    assert.ok((r.ran(PRUNE_BANS)[1] as number) - first >= DAY);
  });

  it('17: each in its own transaction: pruneBans failing does not stop pruneRequests, and it is tried again (R681)', async () => {
    const r = runWorld();
    r.sw.onSql = (sql) => {
      if (sql.startsWith(PRUNE_BANS)) {
        throw new Error('injected by the test');
      }
    };
    r.loop.start();
    await r.w.runTo(500);
    r.sw.onSql = null;
    assert.deepEqual([r.ran(PRUNE_BANS), r.ran(PRUNE_REQUESTS)], [[], [0]]);
    assert.deepEqual(runFaults(r), [0]);
    await r.w.runTo(16_000);
    assert.deepEqual(r.ran(PRUNE_BANS), [15_000]);
    assert.ok(r.txs.every((t) => !(t.sql.some((s) => s.startsWith(PRUNE_BANS)) && t.sql.some((s) => s.startsWith(PRUNE_REQUESTS)))));
  });
});
