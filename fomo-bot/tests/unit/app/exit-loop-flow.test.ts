// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "None holds up another", "Order", "It sells whatever else stands", "The origin's
// time"): four positions at once, written before src/app/exit-loop.ts. Readings:
// - R612: the order of the sales in one step is the order in which their pools are asked, in that same step.
// - R613: "at most one 5 s wait per write": while the file is locked no position tries more than once per 15 s, and nothing
//   the loop does asks for a transaction without a sale or an end of a request behind it.
// - R614: a position whose reader breaks its word by a throw waits 15 s with its reads; one that rejects counts as a failed
//   read (5 s, or the sale's quick wait). A reader never does either by its contract.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { persistHaltTx } from '../../../src/app/approve-tx.ts';
import { lamports } from '../../../src/core/units.ts';
import { insertOpening } from '../../../src/storage/repo-book.ts';
import { setEntriesStopped, setKill, setPaused } from '../../../src/storage/repo-flags.ts';
import { FLAT, GOOD, LOSS, MIN, idOf, loopWorld, mintOf, poolOf, show, type World } from './exit-loop-world.ts';

const open4 = (w: World, value = LOSS): void => [1, 2, 3, 4].forEach((n) => void w.buy(n, value));

/** The most reads of any 10 s. */
function mostIn10s(w: World): number {
  const at = w.reads.map((r) => r.at);
  return Math.max(...at.map((from) => at.filter((t) => t >= from && t < from + 10_000).length));
}

describe('none holds up another', () => {
  it('one whose reads never answer: the three others are priced every 5 s and sold on time', async () => {
    const w = loopWorld();
    w.buy(1, LOSS).delay = 'never';
    w.buy(2, LOSS);
    w.buy(3, LOSS);
    w.buy(4, GOOD);
    w.loop.start();
    await w.runTo(5_000);
    assert.deepEqual([w.markReads(1), w.markReads(2), w.markReads(4)], [[0], [0, 5_000], [0, 5_000]], 'one read of a position at a time');
    await w.runTo(20_000);
    assert.deepEqual([2, 3].map((n) => [w.tries(n), w.statusOf(n)]), Array.from({ length: 2 }, () => [[10_000], 'closed']));
    await w.runTo(2 * MIN); // the silent one: no price for a minute, so a sale is begun, and its read never answers either
    assert.deepEqual([w.tries(1).length, w.loop.running(), w.statusOf(1)], [1, 1, 'open']);
    assert.equal(w.markReads(4).length, 25);
  });

  it("a throw, or a rejection, in one position's reads: the others are priced and sold on time, the loop goes on", async () => {
    for (const broken of ['throw', 'reject'] as const) {
      const w = loopWorld();
      open4(w);
      (w.pools.get(poolOf(1)) as { broken: typeof broken }).broken = broken;
      w.loop.start();
      await w.runTo(20_000);
      assert.deepEqual([2, 3, 4].map((n) => [w.tries(n), w.statusOf(n)]), Array.from({ length: 3 }, () => [[10_000], 'closed']), broken);
      if (broken === 'throw') {
        assert.deepEqual(w.markReads(1), [0, 15_000], 'it waits 15 s');
        assert.ok(w.faults.some((f) => f.site === 't1-exit'), show(w.faults));
      }
      (w.pools.get(poolOf(1)) as { broken: null }).broken = null;
      await w.runTo(MIN);
      assert.equal(w.statusOf(1), 'closed', broken);
      assert.equal(w.said('exit-loop-failed').length, 0);
    }
  });

  it('what is known of one position cannot be read: it is tried again every 15 s, not every second, the others are sold, and the loop is no failed one', async () => {
    const w = loopWorld();
    open4(w);
    w.loop.start();
    await w.runTo(9_500); // it has its price, and its sale is due
    w.set.noPoolOf = idOf(1);
    await w.runTo(MIN);
    assert.deepEqual([2, 3, 4].map((n) => [w.tries(n), w.statusOf(n)]), Array.from({ length: 3 }, () => [[10_000], 'closed']));
    assert.ok(w.faults.length >= 1 && w.faults.length <= 15 && w.faults.every((f) => f.site === 't1-exit'), show(w.faults));
    assert.deepEqual([w.tries(1), w.said('exit-loop-failed')], [[], []]);
    w.set.noPoolOf = null;
    await w.run(30_000);
    assert.equal(w.statusOf(1), 'closed');
  });

  it('a locked database: one wait per try, then all four are sold', async () => {
    const w = loopWorld();
    open4(w);
    w.loop.start();
    await w.runTo(9_500);
    w.set.locked = true;
    await w.run(35_000); // each refused write takes 5 s of everybody's time
    const refused = w.txs.filter((t) => t.busy);
    assert.ok(refused.length >= 4 && refused.length <= 8, `${refused.length} waits: ${show(refused)}`); // two rounds at most
    w.set.locked = false;
    await w.run(MIN);
    assert.deepEqual([1, 2, 3, 4].map((n) => w.statusOf(n)), Array.from({ length: 4 }, () => 'closed'));
    assert.equal(w.sales().length, 4, 'each sold once');
  });

  it('nothing to do: a step asks for no transaction at all', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.loop.start();
    await w.runTo(MIN);
    assert.deepEqual([w.txs.length, w.markReads(1).length, w.loop.report().positions], [0, 13, 1]);
  });
});

describe('what the loop leaves alone, and what it leaves behind', () => {
  it('a live position (C145): no price is asked for it, no sale is tried, it is not counted', async () => {
    const w = loopWorld();
    w.buy(2, LOSS);
    w.raw.transaction((tx) => {
      insertOpening(tx, { id: idOf(1), mint: mintOf(1), strategy: 'momentum', mode: 'live', openedAt: w.wall() - MIN, maxSpend: lamports(30_000_000n) }, lamports(125_000n));
      tx.run("UPDATE positions SET status = 'open', max_spend = NULL, token_units = '400000', tokens_bought = '400000' WHERE id = ?", idOf(1));
    });
    w.loop.start();
    await w.runTo(5_000);
    assert.equal(w.loop.report().positions, 1);
    await w.runTo(MIN);
    assert.deepEqual([w.reads.filter((r) => r.pool !== poolOf(2)), w.statusOf(1), w.statusOf(2), w.said('exit-no-pool')], [[], 'open', 'closed', []]);
  });

  it('a position that was sold leaves no mark behind for the equity', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.buy(2, GOOD);
    w.loop.start();
    await w.runTo(8_000);
    assert.deepEqual([...w.marks.marks().keys()].sort(), [idOf(1), idOf(2)].sort());
    await w.runTo(20_000);
    assert.equal(w.statusOf(1), 'closed');
    assert.deepEqual([...w.marks.marks().keys()], [idOf(2)]);
  });

  it("a refusal of T1 is written to the decision log too, with the position's problem (P230)", async () => {
    const w = loopWorld();
    w.buy(1, LOSS).value = -1n; // a sale that expects nothing
    w.loop.start();
    await w.runTo(20_000);
    assert.deepEqual([w.tries(1).length, w.sales(1)], [1, []]);
    assert.ok(w.written.length > 0 && show(w.written).includes('worthless-exit'), show(w.written));
  });
});

describe('the order of the sales, and how often the server is asked', () => {
  it("in one step: a /panic's position, a /sell's, the emergency, the protective ones by their ids, the normal one", async () => {
    const w = loopWorld();
    w.buy(1, FLAT, { ago: 40 * MIN }); // normal
    w.buy(2, LOSS); // protective
    const drained = w.buy(3, LOSS);
    w.buy(4, GOOD); // the /sell
    w.loop.start();
    await w.runTo(3_000);
    drained.solBps = 50n;
    await w.runTo(9_500);
    w.order(1, 'sell', 4);
    await w.runTo(10_000);
    assert.deepEqual(w.reads.filter((r) => r.sale).map((r) => r.pool), [4, 3, 2, 1].map(poolOf));

    const same = loopWorld();
    [3, 1, 2].forEach((n) => void same.buy(n, LOSS));
    same.loop.start();
    await same.runTo(10_000);
    assert.deepEqual(same.reads.filter((r) => r.sale).map((r) => r.pool), [1, 2, 3].map(poolOf));

    const two = loopWorld();
    two.buy(9, GOOD);
    two.set.slotOff = true; // the owner's orders wait for the slot, both
    two.loop.start();
    two.order(1, 'panic');
    await two.runTo(1_500);
    two.buy(8, GOOD, { ago: 0 }); // bought after the button: the /panic does not cover it
    two.order(2, 'sell', 8);
    await two.runTo(4_500);
    two.set.slotOff = false;
    await two.runTo(5_000);
    assert.deepEqual(two.reads.filter((r) => r.sale).map((r) => r.pool), [9, 8].map(poolOf));
  });

  it('four positions whose sales fail quickly, with marks beside them: never over 20 reads in any 10 s, nor is any asked less than a mark', async () => {
    for (const code of ['read-failed', 'missing'] as const) {
      const w = loopWorld();
      open4(w, GOOD);
      w.loop.start();
      await w.runTo(20_500);
      w.order(1, 'panic');
      w.pools.forEach((p) => void (p.code = code));
      await w.runTo(4 * MIN);
      assert.ok(mostIn10s(w) <= 20, `${mostIn10s(w)} reads in 10 s`);
      for (const n of [1, 2, 3, 4]) {
        const at = w.reads.filter((r) => r.pool === poolOf(n)).map((r) => r.at);
        assert.ok(at.slice(1).every((t, i) => t - (at[i] ?? 0) <= 5_000), 'a price is asked for at least every 5 s');
      }
    }
  });
});

describe('it sells whatever else stands', () => {
  const STANDS: Readonly<Record<string, (w: World) => void>> = {
    'KILL stored': (w) => void w.raw.transaction((tx) => setKill(tx, w.wall(), 'cli')),
    'KILL seen, and its file': (w) => {
      w.latch.markKill();
      w.sentinel.on = true;
    },
    'the peak halt': (w) => void persistHaltTx(w.engine, 'peak-halt:paper'),
    'the ledger halt': (w) => void persistHaltTx(w.engine, 'paper-ledger:paper'),
    'the disk halt': (w) => void persistHaltTx(w.engine, 'disk-db'),
    'the clock halt': (w) => void persistHaltTx(w.engine, 'clock-wall-mono:paper'),
    'a pause': (w) => void w.raw.transaction((tx) => setPaused(tx, w.wall())),
    'the low-equity stop': (w) => void w.raw.transaction((tx) => setEntriesStopped(tx, true, w.wall())),
    'every breaker open': (w) => void (w.set.breakersOpen = true),
    'entries latched': (w) => ['storage', 'storage-busy', 'bug', 'decision-log'].forEach((r) => w.latch.set(r as 'bug')),
    'Telegram down': (w) => void (w.set.alertsDown = true),
    'no cause to be had': (w) => void (w.set.why = 'throw'),
  };
  for (const [name, stand] of Object.entries(STANDS)) {
    it(name, async () => {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.buy(2, GOOD);
      stand(w);
      w.loop.start();
      await w.runTo(14_500);
      w.order(1, 'sell', 2);
      await w.runTo(20_000);
      assert.deepEqual([w.tries(1), w.statusOf(1), w.tries(2), w.statusOf(2)], [[10_000], 'closed', [15_000], 'closed']);
    });
  }
});

describe('Telegram down while there is something to tell', () => {
  it('the rest after a sale is tried again all the same, and a coin without a price is asked for on', async () => {
    const w = loopWorld();
    w.buy(1, GOOD).code = 'read-failed';
    w.soldOut(1);
    w.buy(2, GOOD).delay = 'never';
    w.buy(3, GOOD);
    w.set.alertsDown = true;
    w.loop.start();
    await w.runTo(6 * MIN);
    assert.deepEqual([w.tries(1), w.loop.running(), w.markReads(3).length], [[10_000, 5 * MIN + 10_000], 1, 73]); // 2's sale runs
  });
});

describe("the origin: whose order it is, why, and the time of what it was decided on (P229)", () => {
  it('the mark\'s time for the three rules that used the mark, now for the four others; the reason, the urgency and the inputs', async () => {
    const at = (s: number): number => 1_000 * s;
    const cases: readonly { readonly reason: string; readonly urgency: string; readonly tried: number; readonly asOf: number; readonly set: (w: World) => Promise<void> }[] = [
      { reason: 'hard-stop', urgency: 'protective', tried: at(10), asOf: at(5), set: async (w) => void w.buy(1, LOSS) },
      { reason: 'time-stop', urgency: 'normal', tried: at(10), asOf: at(5), set: async (w) => void w.buy(1, FLAT, { ago: 40 * MIN }) },
      {
        reason: 'liquidity-drop',
        urgency: 'emergency',
        tried: at(10),
        asOf: at(5),
        set: async (w) => {
          const p = w.buy(1, GOOD);
          w.loop.start();
          await w.runTo(3_000);
          p.solBps = 6_900n;
        },
      },
      {
        reason: 'owner-panic',
        urgency: 'emergency',
        tried: at(13),
        asOf: at(13),
        set: async (w) => {
          w.buy(1, GOOD);
          w.loop.start();
          await w.runTo(12_500);
          w.order(1, 'panic');
        },
      },
      {
        reason: 'owner-sell',
        urgency: 'protective',
        tried: at(13),
        asOf: at(13),
        set: async (w) => {
          w.buy(1, GOOD);
          w.loop.start();
          await w.runTo(12_500);
          w.order(1, 'sell');
        },
      },
      {
        reason: 'close-rest',
        urgency: 'normal',
        tried: at(10),
        asOf: at(10),
        set: async (w) => {
          w.buy(1, GOOD);
          w.soldOut(1);
        },
      },
      {
        reason: 'marks-stale',
        urgency: 'protective',
        tried: at(66), // the last mark is of 5 s
        asOf: at(66),
        set: async (w) => {
          const p = w.buy(1, GOOD);
          w.loop.start();
          await w.runTo(9_000);
          p.judged = false; // no mark, and a sale takes it (P206)
        },
      },
    ];
    for (const c of cases) {
      const w = loopWorld();
      const wall0 = w.wall();
      await c.set(w);
      w.loop.start(); // a second start does nothing
      await w.runTo(c.tried + 10_000);
      const [s] = w.sales(1);
      assert.ok(s !== undefined, `${c.reason}: ${show(w.reads.slice(-3))}`);
      assert.deepEqual([s.reason, s.urgency, s.at, (s.inputsAsOf ?? 0) - wall0, s.status], [c.reason, c.urgency, c.tried, c.asOf, 'landed'], c.reason);
      const { ownerRequest, ...inputs } = s.inputs;
      assert.deepEqual(Object.keys(inputs).sort(), ['costBasis', 'heldMs', 'reserveHigh', 'reserveNow', 'unmarkedMs', 'value'], c.reason);
      assert.equal(ownerRequest, c.reason.startsWith('owner') ? 1 : undefined, c.reason);
      assert.deepEqual([String(inputs['costBasis']), String(inputs['heldMs'])], ['15000', String((c.reason === 'time-stop' ? 40 : 2) * MIN + c.tried)], c.reason);
      const { sales } = w.loop.report();
      assert.deepEqual({ ...sales[c.reason as keyof typeof sales] }, { approved: 1, landed: 1, lost: 0 }, c.reason);
      assert.equal(Object.values(sales).reduce((n, x) => n + x.approved, 0), 1);
    }
    assert.equal(idOf(1).length, 35);
  });
});
