// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "The waits", "Shorter", "One at a time"): when the exit loop asks again, written
// before src/app/exit-loop.ts. Everything goes by the time line of exit-loop-world.ts: the loop looks once a second, so a
// wait is checked to the millisecond by two runs, one whose try ends on a whole second (the next try comes exactly the wait
// later) and one whose try ends 1 ms after it (the next try comes one step later).
// Readings:
// - R608: a wait begins when the try ended, not when it began ("lastOrder (the end of the last try ...)").
// - R609: rows a real step cannot reach from the loop (`bad-request`, `nothing-to-sell`, `error:bad-request`,
//   `error:owner-order-missing`) are not tested; each has the wait of its row's other codes. `halted` neither: it is the
//   paper-ledger halt's own test, and its row is the one of `no-fill`.
// - R610: the 'quick failures in a row' of the marks do not count: only tries of a sale do.
// - R611: a call of a higher rank after a try that never reached T1 has no last order to wait for; it may go at once or
//   after the try's own wait. Not fixed here: every pair of ranks is tried after an answer of T1.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { reconcilePaperTx } from '../../../src/app/reconcile-tx.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { FLAT, GOOD, LOSS, MIN, canonicalOf, idOf, loopWorld, mintOf, poolOf, show, type PoolState, type World } from './exit-loop-world.ts';

const noop = (): void => undefined;
const busy = (): void => {
  throw new StorageError('busy', 'injected by the test');
};
const odd = (): void => {
  throw new Error('injected by the test');
};
const BACK_24 = 24n; // slots: the exit step takes a read at most 23 behind

interface Case {
  readonly name: string;
  readonly arm: (w: World, p: PoolState) => void;
  /** Seconds between one try and the next when each ends as it began; the first try is at 10 s. */
  readonly waits: readonly number[];
  /** The time of each try when it is not the sale's pool read. */
  readonly tries?: (w: World) => number[];
  /** The try ends before the pool is read: 1 ms more of the read moves nothing. */
  readonly noRead?: boolean;
  /** Armed before the first mark. */
  readonly early?: boolean;
}

const watched = (w: World): number[] => w.watchCalls.filter((c) => c.what !== 'approved').map((c) => c.at);

const WAITS: readonly Case[] = [
  { name: 'pool-read-failed: 2 s, from the fourth in a row 5 s', arm: (_w, p) => void (p.code = 'read-failed'), waits: [2, 2, 2, 5, 5, 5] },
  { name: 'stale-read', arm: (_w, p) => void (p.bend = (r) => ({ ...r, contextSlot: r.contextSlot - BACK_24 })), waits: [2, 2, 2, 5] },
  { name: 'slot-unknown', arm: (w) => void (w.set.slotOff = true), waits: [2, 2, 2, 5], tries: watched, noRead: true },
  {
    name: 'T1 finds no slot',
    arm: (w) => {
      for (let i = 0; i < 6; i += 1) {
        w.beforeT1.push(() => {
          w.set.slotOff = true;
          queueMicrotask(() => void (w.set.slotOff = false)); // after T1, which is synchronous
        });
      }
    },
    waits: [2, 2, 2, 5],
  },
  { name: 'read-error', arm: (w) => void w.beforeTx.push(busy, busy), waits: [15, 15], tries: (w) => [...w.txs.map((t) => t.at), ...watched(w)].filter((at, i, all) => all.indexOf(at) === i && at <= 40_000).sort((a, b) => a - b), noRead: true },
  { name: 'wrong-read', arm: (_w, p) => void (p.bend = (r) => ({ ...r, mint: mintOf(77) })), waits: [15, 15] },
  { name: 'bad-read', arm: (_w, p) => void (p.bend = (r) => ({ ...r, tokenReserve: -1n })), waits: [15, 15] },
  { name: 'overlay-error', arm: (w) => void (w.set.overlay = 'throw'), waits: [15, 15] },
  { name: 'no-quote', arm: (w) => void (w.set.overlay = 'none'), waits: [15, 15] },
  { name: 'step-error', arm: (w) => void (w.set.orderIds = 'throw'), waits: [15, 15] },
  { name: 'T1 answers error', arm: (w) => void w.beforeTx.push(noop, busy), waits: [15] },
  { name: 'T1 not-run for a reason of its own', arm: (w) => void w.beforeTx.push(noop, odd), waits: [15] },
  { name: 'T1 refused', arm: (w) => void (w.set.refuse = true), waits: [60, 60] },
  { name: 'worthless-exit: 60 s, then 5 minutes each', arm: (_w, p) => void (p.value = -1n), waits: [60, 300, 300], early: true },
];

/** A position at the hard stop from the first mark on; the case is armed at 9.5 s, the first automatic try is at 10 s. */
async function armed(c: Case, delay: number): Promise<number[]> {
  const w = loopWorld();
  const p = w.buy(1, LOSS);
  if (c.early === true) {
    c.arm(w, p);
  }
  w.loop.start();
  await w.runTo(9_500);
  if (c.early !== true) {
    c.arm(w, p);
  }
  p.delay = delay;
  await w.runTo(10_000 + 1_000 * (c.waits.reduce((a, b) => a + b, 0) + c.waits.length + 1));
  return (c.tries ?? ((x: World) => x.tries(1)))(w);
}

describe('the waits, one row at a time', () => {
  for (const c of WAITS) {
    it(c.name, async () => {
      const after = (extra: number): number[] => c.waits.reduce<number[]>((at, s) => [...at, (at.at(-1) as number) + 1_000 * (s + extra)], [10_000]);
      const whole = await armed(c, 0);
      assert.deepEqual(whole.slice(0, c.waits.length + 1), after(0), `ends on the second: ${show(whole)}`);
      if (c.noRead !== true) {
        const late = await armed(c, 1);
        assert.deepEqual(late.slice(0, c.waits.length + 1), after(1), `ends 1 ms later: ${show(late)}`);
      }
    });
  }

  it('a failed order: 15, 30, 60 and 60 s after its end; an expired one 15 s; the marks between them shorten nothing', async () => {
    for (const delay of [0, 1]) {
      const w = loopWorld();
      const p = w.buy(1, LOSS);
      p.fill = 'fail';
      p.delay = delay; // the order is approved, and so ends, 1 ms after the second
      w.loop.start();
      await w.runTo(5 * MIN);
      const sales = w.sales(1);
      const gaps = sales.slice(1).map((s, i) => s.at - (sales[i]?.doneAt ?? 0));
      assert.deepEqual(gaps.slice(0, 4), [15, 30, 60, 60].map((s) => (s + delay) * 1_000), show(sales));
      assert.ok(w.markReads(1).length > 30, 'its marks went on');
      assert.deepEqual([...new Set(sales.map((s) => s.status))].slice(0, 1), ['failed']);
    }
    const w = loopWorld();
    w.buy(1, LOSS).fill = 'late';
    w.loop.start();
    await w.runTo(MIN);
    const [first, second] = w.sales(1);
    assert.equal(first?.status, 'expired', show(w.sales(1)));
    assert.equal((second?.at ?? 0) - (first?.doneAt ?? 0), 15_000);
  });

  it('a wrong pool: 60 s, whether the step or T1 finds it; then the sale goes where the record now says', async () => {
    for (const [code, arm] of [
      ['wrong-pool', (w: World, sold: () => void) => void w.beforeTx.push(sold)],
      ['error:wrong-pool', (w: World, sold: () => void) => void w.beforeT1.push(sold)],
    ] as const) {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.newPool(1, LOSS);
      w.loop.start();
      await w.runTo(9_500);
      arm(w, () => w.wrote(1, 'landed', { pool: canonicalOf(1), venue: 'pumpswap' })); // the record moves under the try
      await w.runTo(80_000);
      assert.equal(w.loop.report().notSold[code], 1, `${code}: ${show(w.loop.report().notSold)}`);
      assert.deepEqual(w.tries(canonicalOf(1)), [70_000], code);
      assert.equal(w.statusOf(1), 'closed', code);
    }
  });

  it('a sale for nothing: the long wait ends at a mark of 1 lamport, not at one of 0, and never before 15 s', async () => {
    const start = async (at: number, value: bigint, until: number): Promise<number[]> => {
      const w = loopWorld();
      const p = w.buy(1, LOSS);
      p.value = -1n;
      w.loop.start();
      await w.runTo(at);
      p.value = value;
      await w.runTo(until);
      return w.tries(1);
    };
    assert.deepEqual(await start(102_000, 1n, 125_000), [10_000, 70_000, 106_000]); // the mark of 105 s is seen at the next step
    assert.deepEqual(await start(102_000, 0n, 371_000), [10_000, 70_000, 370_000]);
    assert.deepEqual(await start(11_000, 1n, 40_000), [10_000, 25_000]); // seen at 16 s
  });

  it("the day's budget is spent: the next try comes at 00:00 in Athens, in summer and in winter, and waits on while the clock cannot be read", async () => {
    const midnights = { summer: Date.UTC(2027, 6, 14, 21), winter: Date.UTC(2026, 11, 10, 22) }; // UTC+3, UTC+2
    for (const [season, midnight] of Object.entries(midnights)) {
      for (const fee of [3_375_000n, 3_374_999n]) {
        // nothing left: T1 is not even asked to store it; one lamport left: risk refuses it (exit-fee-budget)
        const w = loopWorld({ wall: midnight - 10 * MIN });
        w.buy(1, LOSS);
        w.wrote(1, 'failed', { fee });
        w.loop.start();
        await w.runTo(10 * MIN - 1_000); // 23:59:59
        const what = `${season}, ${fee}`;
        assert.deepEqual(w.tries(1), [10_000], what);
        assert.equal(w.numbersUsed(1), fee === 3_375_000n ? 1 : 2, what); // the one written here, and the refused one
        assert.deepEqual([w.loop.report().waiting['day'], w.loop.report().cannotSell], [1, [idOf(1)]], what);
        await w.runTo(10 * MIN);
        assert.deepEqual(w.tries(1), [10_000, 10 * MIN], what);
        await w.runTo(10 * MIN + 5_000);
        assert.equal(w.statusOf(1), 'closed', what);
      }
    }
    const w = loopWorld({ wall: midnights.winter - MIN });
    w.buy(1, LOSS);
    w.wrote(1, 'failed', { fee: 3_375_000n });
    w.loop.start();
    await w.runTo(30_000);
    w.set.wall = 'throw';
    await w.runTo(90_000);
    assert.deepEqual(w.tries(1), [10_000]);
  });

  it("an owner's order that ended or was used up while its sale was prepared: no wait, the next step reads again", async () => {
    const over = loopWorld();
    over.buy(1);
    over.loop.start();
    await over.runTo(20_500);
    over.order(1, 'sell');
    over.beforeT1.push(() => {
      over.endOrder(1);
      over.order(2, 'sell');
    });
    await over.runTo(30_000);
    assert.deepEqual(over.tries(1), [21_000, 22_000]);
    assert.equal(over.statusOf(1), 'closed');

    const spent = loopWorld();
    spent.buy(1);
    spent.loop.start();
    await spent.runTo(20_500);
    spent.order(1, 'sell');
    spent.beforeT1.push(() => {
      for (let i = 0; i < 10; i += 1) {
        spent.wrote(1, 'failed', { inputs: { ownerRequest: 1 } });
      }
    });
    await spent.runTo(22_000);
    assert.deepEqual([spent.tries(1), spent.said('owner-order-gave-up').length, spent.endOf(1)], [[21_000], 1, 'gave-up']);
  });

  it('a token that was never used: 15 s, and not before it is out; no exit number goes meanwhile', async () => {
    for (const arm of [(w: World) => void (w.set.redeem = 'refuse'), (w: World) => void (w.set.seedIds = 'bad')]) {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.loop.start();
      await w.runTo(9_500);
      arm(w);
      await w.runTo(10_000);
      w.set.redeem = 'ok';
      w.set.seedIds = 'ok';
      await w.runTo(30_000);
      assert.deepEqual(w.tries(1), [10_000, 25_000]);

      const held = loopWorld();
      held.buy(1, LOSS);
      held.loop.start();
      await held.runTo(9_500);
      arm(held);
      held.set.slotHeld = held.currentSlot(); // the token cannot run out
      await held.runTo(2 * MIN);
      assert.deepEqual([held.tries(1), held.numbersUsed(1)], [[10_000], 1]);
      held.set.slotHeld = null;
      held.set.redeem = 'ok';
      held.set.seedIds = 'ok';
      await held.runTo(2 * MIN + 1_000);
      assert.deepEqual(held.tries(1), [10_000, 2 * MIN + 1_000]);
    }
  });

  it('an order that no run holds any more stops every try, uses no number, and is the reconciler\'s: asked for after 130 s', async () => {
    const cases: readonly [string, (w: World) => void][] = [
      ['no-fill', (w) => void (w.set.runMono = 'nan')],
      ['not-submitted', (w) => void w.beforeTx.push(noop, noop, noop, busy)],
      ['unsettled', (w) => void w.beforeTx.push(noop, noop, noop, noop, busy, busy, busy, busy, busy, busy, busy)],
    ];
    for (const [name, arm] of cases) {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.loop.start();
      await w.runTo(9_500);
      arm(w);
      await w.runTo(10_000);
      while (w.loop.running() > 0) {
        await w.run(1_000);
      }
      w.set.runMono = 'ok';
      const ended = w.at();
      assert.ok(ended <= 60_000, name);
      await w.runTo(135_000);
      assert.equal(w.loop.needsReconcile(), false, name);
      await w.runTo(ended + 133_000);
      assert.equal(w.loop.needsReconcile(), true, name);
      assert.deepEqual([w.tries(1), w.numbersUsed(1)], [[10_000], 1], name);
      const at = w.at();
      assert.equal(reconcilePaperTx(w.reconcile).kind, 'ok', name);
      await w.run(1_000);
      assert.deepEqual([w.tries(1).length, (w.tries(1)[1] ?? 0) - at <= 1_000, w.loop.needsReconcile()], [2, true, false], name);
      await w.run(10_000);
      assert.equal(w.statusOf(1), 'closed', name);
    }
  });

  it('nobody settles it: after 5 minutes the exit watch hears of it, once a minute', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.set.runMono = 'nan';
    w.loop.start();
    await w.runTo(12_000);
    const before = w.watchCalls.length;
    await w.runTo(10_000 + 5 * MIN);
    assert.equal(w.watchCalls.length, before);
    await w.runTo(10_000 + 8 * MIN + 30_000);
    const told = w.watchCalls.slice(before);
    assert.ok(told.every((c) => c.what === 'failed' && c.id === idOf(1)));
    assert.deepEqual(told.slice(1).map((c, i) => c.at - (told[i]?.at ?? 0)), [MIN, MIN, MIN], show(told));
    assert.ok((told[0]?.at ?? 0) <= 10_000 + 5 * MIN + 3_000);
  });
});

// ---------------------------------------------------------------- shorter

type Kind = 'panic' | 'sell' | 'emergency' | 'protective' | 'normal';
const RANK: Readonly<Record<Kind, number>> = { panic: 5, sell: 4, emergency: 3, protective: 2, normal: 1 };
const KINDS = Object.keys(RANK) as Kind[];

/** Makes the position's next call one of this kind, and no other. */
function calls(w: World, p: PoolState, kind: Kind, request: number): void {
  p.value = kind === 'normal' ? FLAT : kind === 'panic' || kind === 'sell' ? GOOD : LOSS;
  p.solBps = kind === 'emergency' ? 50n : 10_000n;
  if (kind === 'panic' || kind === 'sell') {
    w.order(request, kind);
  }
}

describe('shorter: a more urgent call, or a new order of the owner, never before 15 s after the last order', () => {
  it('every pair of ranks: higher or a new order after 15 s, the same or lower after the whole minute', async () => {
    for (const first of KINDS) {
      for (const second of KINDS) {
        for (const delay of [0, 1]) {
          const w = loopWorld();
          const p = w.buy(1, GOOD, { ago: 40 * MIN });
          w.set.refuse = true; // each try is refused by risk: 60 s
          const owners = first === 'panic' || first === 'sell';
          if (!owners) {
            calls(w, p, first === 'emergency' ? 'protective' : first, 1);
          }
          w.loop.start();
          await w.runTo(owners ? 12_500 : 3_000);
          if (owners || first === 'emergency') {
            calls(w, p, first, 1); // an emergency is a fall between two marks: seen at 5 s, tried at 10 s
          }
          while (w.tries(1).length === 0) {
            await w.run(1_000);
          }
          const at = w.tries(1)[0] as number;
          p.delay = delay;
          if (delay === 1) {
            await w.runTo(at + 61_000); // the second try is the first with the delay
          }
          const from = w.tries(1).at(-1) as number;
          await w.runTo(from + 1);
          if (owners) {
            w.endOrder(1);
          }
          calls(w, p, second, 2);
          await w.runTo(from + 62_000);
          const next = w.tries(1).find((t) => t > from);
          const early = second === 'panic' || second === 'sell' || RANK[second] > RANK[first];
          assert.equal((next ?? 0) - from, (early ? 15_000 : 60_000) + 1_000 * delay, `${first} then ${second}, ${delay} ms`);
        }
      }
    }
  });

  it("the owner's order ends a wait for the next day, at the next step", async () => {
    for (const kind of ['panic', 'sell'] as const) {
      const w = loopWorld();
      w.buy(1, LOSS);
      w.wrote(1, 'failed', { fee: 3_375_000n });
      w.loop.start();
      await w.runTo(100_500);
      assert.deepEqual(w.tries(1), [10_000]);
      w.order(1, kind);
      await w.runTo(105_000);
      assert.deepEqual([w.tries(1), w.statusOf(1)], [[10_000, 101_000], 'closed'], kind);
    }
  });
});

describe('one at a time', () => {
  it('a position whose order runs gets no second one in 5 minutes, also when a more urgent rule and the owner come; its marks go on', async () => {
    const w = loopWorld();
    const p = w.buy(1, LOSS);
    p.fill = 'never';
    w.loop.start();
    await w.runTo(MIN);
    p.solBps = 5_000n;
    await w.runTo(2 * MIN);
    w.order(1, 'panic');
    for (let at = 2 * MIN; at <= 10_000 + 5 * MIN; at += 1_000) {
      await w.runTo(at);
      assert.equal(w.loop.running(), 1);
    }
    assert.deepEqual([w.tries(1), w.sales(1).length, w.numbersUsed(1)], [[10_000], 1, 1]);
    assert.deepEqual(w.markReads(1), [0, 5_000, ...Array.from({ length: 15 }, (_v, i) => 30_000 + i * 20_000)], 'every 20 s while the sale runs (review R7, P283)');
    assert.equal(w.loop.needsReconcile(), false, 'a run holds it');
  });

  it('an order in flight that the loop did not start stops it too, without a number used', async () => {
    const w = loopWorld();
    w.buy(1, LOSS);
    w.wrote(1, 'submitted');
    w.loop.start();
    await w.runTo(100_000);
    assert.deepEqual([w.tries(1), w.numbersUsed(1), w.sales(1).length], [[], 1, 1]);
    assert.ok(w.reads.every((r) => r.pool === poolOf(1)));
  });
});
