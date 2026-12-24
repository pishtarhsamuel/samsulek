// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "Which pool, and the move" and "Marks and the probe"): a coin whose curve is
// finished moves to its canonical pool, and back if that was wrong; the held probe; written before src/app/exit-loop.ts.
// Readings:
// - R621: "at once" is the loop's next step, 1 s later.
// - R622: whether the first `curve-complete` that a sale meets counts as one of the quick failures in a row is not fixed here.
// - R623: an `exiting` position whose curve says `curve-complete` may go to the new pool at the next step or after its 5
//   minutes: the plan's table has a row for each. Tested is that it gets there, and closes there.
// - R624: what the probe is asked of a coin that moved is not fixed: only that the tokens are exactly those held.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { HeldOutcome } from '../../../src/app/exit-loop.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import { GOOD, HOUR, LOSS, MIN, canonicalOf, idOf, loopWorld, mintOf, poolOf, show, type World } from './exit-loop-world.ts';

const curve = { venue: 'pump-curve' } as const;
const asked = (w: World, from = 0): [number, string][] => w.reads.filter((r) => r.at >= from).map((r) => [r.at, r.pool === poolOf(1) ? 'curve' : r.pool === canonicalOf(1) ? 'new' : 'another']);

describe('the pool a position is sold in', () => {
  it('a finished curve: the next mark asks the new pool at the next step, once; then every 5 s, and it is sold there', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD, curve);
    const moved = w.newPool(1, GOOD);
    w.loop.start();
    await w.runTo(12_000);
    p.code = 'curve-complete';
    await w.runTo(40_500);
    assert.deepEqual(asked(w), [[0, 'curve'], [5_000, 'curve'], [10_000, 'curve'], [15_000, 'curve'], [16_000, 'new'], [21_000, 'new'], [26_000, 'new'], [31_000, 'new'], [36_000, 'new']]);
    moved.value = LOSS;
    await w.runTo(MIN);
    assert.deepEqual([w.tries(poolOf(1)), w.tries(canonicalOf(1)).length, w.statusOf(1)], [[], 1, 'closed']);
    assert.ok(w.reads.every((r) => r.venue === (r.pool === poolOf(1) ? 'pump-curve' : 'pumpswap')));
  });

  it('a sale that meets the finished curve: the next sale goes to the new pool at the next step', async () => {
    const w = loopWorld();
    const p = w.buy(1, LOSS, curve);
    w.newPool(1, LOSS);
    w.loop.start();
    await w.runTo(9_500);
    p.code = 'curve-complete';
    await w.runTo(20_000);
    assert.deepEqual([w.tries(poolOf(1)), w.tries(canonicalOf(1)), w.statusOf(1)], [[10_000], [11_000], 'closed']);
  });

  it('no pool yet: the two are asked in turn at the usual pace, never in a tight loop; when it comes, the coin is sold there', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD, curve);
    p.code = 'curve-complete';
    w.loop.start();
    await w.runTo(45_000);
    assert.deepEqual(asked(w), [[0, 'curve'], [1_000, 'new'], [6_000, 'curve'], [11_000, 'new'], [16_000, 'curve'], [21_000, 'new'], [26_000, 'curve'], [31_000, 'new'], [36_000, 'curve'], [41_000, 'new']]);
    await w.runTo(5 * MIN); // rule 5 asks for a sale after a minute without a price; the sales fail quickly too
    for (const { at } of w.reads.slice(1)) {
      assert.ok(w.reads.filter((r) => r.at >= at && r.at < at + 10_000).length <= 5, `${at}: ${show(asked(w, at).slice(0, 8))}`);
    }
    assert.ok(new Set(asked(w, 4 * MIN).map(([, pool]) => pool)).size === 2, 'both are still asked');
    assert.deepEqual(w.said('exits-blind-pool')[0]?.codes?.[0], idOf(1));
    w.newPool(1, GOOD);
    await w.runTo(6 * MIN);
    assert.equal(w.statusOf(1), 'closed'); // no price for minutes: sold at the first read
    assert.ok(w.tries(canonicalOf(1)).length > 0);
  });

  it('one wrong curve-complete: the new pool is missing, so the curve is asked again, and the coin is sold on the curve', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD, curve);
    w.loop.start();
    await w.runTo(9_000);
    p.code = 'curve-complete';
    await w.runTo(10_000);
    p.code = null;
    await w.runTo(30_500);
    assert.deepEqual(asked(w), [[0, 'curve'], [5_000, 'curve'], [10_000, 'curve'], [11_000, 'new'], [16_000, 'curve'], [21_000, 'curve'], [26_000, 'curve']]);
    p.value = LOSS;
    await w.runTo(MIN);
    assert.deepEqual([w.tries(poolOf(1)).length, w.tries(canonicalOf(1)), w.statusOf(1)], [1, [], 'closed']);
  });

  it('finished while the bot was off: the second read is of the new pool; no pool is ever asked but these two', async () => {
    const w = loopWorld();
    w.buy(1, GOOD, curve).code = 'curve-complete';
    const moved = w.newPool(1, GOOD);
    w.loop.start();
    await w.runTo(20_000);
    assert.deepEqual(asked(w).slice(0, 3), [[0, 'curve'], [1_000, 'new'], [6_000, 'new']]);
    moved.code = 'read-failed'; // anything but `missing` changes nothing
    await w.runTo(40_000);
    assert.ok(asked(w, 21_000).every(([, pool]) => pool === 'new'));
    moved.code = null;
    await w.runTo(MIN);
    assert.ok(!asked(w).some(([, pool]) => pool === 'another'));
  });

  it('a coin bought in a PumpSwap pool stays with it, whatever that pool says', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    w.newPool(1, GOOD);
    for (const code of ['missing', 'curve-complete'] as const) {
      p.code = code;
      w.loop.start();
      await w.run(90_000);
    }
    assert.ok(asked(w).every(([, pool]) => pool === 'curve'), 'its own pool alone');
  });

  it('exiting: tried every 5 minutes while the pool cannot be read, one message a day, no marks and no probe; closed when it can', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    w.soldOut(1);
    p.code = 'read-failed';
    w.loop.start();
    await w.runTo(76 * MIN);
    assert.deepEqual(w.tries(1), Array.from({ length: 16 }, (_v, n) => 10_000 + n * 5 * MIN));
    assert.deepEqual([w.markReads(1), w.heldCalls.length], [[], 0]);
    assert.deepEqual(w.said('exit-rest-locked').map((a) => [a.severity, a.codes]), [['warn', [idOf(1)]]]);
    w.jump({ mono: 24 * HOUR, wall: 24 * HOUR });
    await w.run(6 * MIN);
    assert.equal(w.said('exit-rest-locked').length, 2);
    p.code = null;
    await w.run(6 * MIN);
    assert.deepEqual([w.statusOf(1), w.sales(1).map((s) => [s.kind, s.reason])], ['closed', [['close-account', 'close-rest']]]);
  });

  it('exiting on a finished curve: it closes in the new pool', async () => {
    const w = loopWorld();
    w.buy(1, GOOD, curve).code = 'curve-complete';
    w.newPool(1, GOOD);
    w.soldOut(1);
    w.loop.start();
    await w.runTo(6 * MIN);
    assert.deepEqual([w.tries(poolOf(1)), w.tries(canonicalOf(1)).length, w.statusOf(1)], [[10_000], 1, 'closed']);
  });
});

describe('the held probe', () => {
  const says = (kind: HeldOutcome['kind']): (() => Promise<HeldOutcome>) => () => Promise.resolve({ kind, code: 'x' });

  it('60 s after the position was first seen, then every 5 minutes; exactly the tokens held; the longest due first', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.loop.start();
    await w.runTo(500);
    w.buy(2, GOOD); // seen at 1 s
    await w.runTo(12 * MIN);
    const of = (n: number): number[] => w.heldCalls.filter((c) => c.mint === mintOf(n)).map((c) => c.at);
    assert.deepEqual([of(1), of(2)], [[1, 6, 11].map((m) => m * MIN), [1, 6, 11].map((m) => m * MIN + 1_000)]);
    const { at: _at, ...request } = w.heldCalls[0] ?? { at: 0 };
    assert.deepEqual(request, { mint: mintOf(1), venue: 'pumpswap', pool: poolOf(1), tokens: readPosition(w.raw, idOf(1)).tokenUnits as bigint });
  });

  it('one at a time in the whole loop; one that never answers holds the next up for 60 s, and its late answer is dropped', async () => {
    const w = loopWorld();
    [1, 2, 3].forEach((n) => void w.buy(n, GOOD));
    const answers: ((o: HeldOutcome) => void)[] = [];
    w.set.held = () => new Promise((resolve) => answers.push(resolve));
    w.loop.start();
    await w.runTo(119_000);
    assert.deepEqual(w.heldCalls.map((c) => [c.at, c.mint]), [[60_000, mintOf(1)]]);
    await w.runTo(121_000);
    assert.deepEqual(w.heldCalls.map((c) => c.mint), [mintOf(1), mintOf(2)]);
    assert.ok((w.heldCalls[1]?.at ?? 0) >= 120_000);
    answers[0]?.({ kind: 'honeypot', code: 'late' });
    await w.runTo(130_000);
    assert.deepEqual([w.said('exit-honeypot'), w.heldCalls.length], [[], 2]);
    answers[1]?.({ kind: 'sells', code: 'x' });
    await w.runTo(131_500);
    assert.deepEqual(w.heldCalls.map((c) => c.mint), [mintOf(1), mintOf(2), mintOf(3)], 'an answer lets the next one go');
  });

  it("honeypot: no automatic try and no number used, no mark, one message; the owner's order goes", async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    w.set.held = says('honeypot');
    w.loop.start();
    await w.runTo(62_000);
    p.value = LOSS;
    await w.runTo(7 * MIN);
    assert.deepEqual([w.tries(1), w.numbersUsed(1), w.heldCalls.length], [[], 0, 2]);
    assert.deepEqual(w.said('exit-honeypot').map((a) => [a.severity, a.codes]), [['warn', [idOf(1)]]], 'once per change');
    assert.ok(w.marks.counts().none['cannot-sell'] > 0);
    assert.deepEqual(w.loop.report().cannotSell, [idOf(1)]);
    w.order(1, 'sell');
    await w.run(10_000);
    assert.deepEqual([w.statusOf(1), w.sales(1)[0]?.reason], ['closed', 'owner-sell']);
  });

  it('sells ends it, unclear and a rejection change nothing, in either direction', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    const script: (() => Promise<HeldOutcome>)[] = [says('unclear'), says('honeypot'), says('unclear'), () => Promise.reject(new Error('no answer')), (): Promise<HeldOutcome> => Promise.resolve(null as unknown as HeldOutcome), says('sells')];
    w.set.held = () => (script.shift() ?? says('unclear'))();
    w.loop.start();
    await w.runTo(2 * MIN);
    assert.deepEqual([w.said('exit-honeypot').length, w.loop.report().cannotSell], [0, []]);
    await w.runTo(7 * MIN); // 6 min: honeypot
    p.value = LOSS;
    await w.runTo(26 * MIN - 1_000); // 11, 16, 21 min
    assert.deepEqual([w.tries(1), w.said('exit-honeypot').length], [[], 1]);
    await w.runTo(26 * MIN + 12_000);
    assert.equal(w.statusOf(1), 'closed', show(w.tries(1)));
  });

  it('an exiting position is closed all the same', async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    w.set.held = says('honeypot');
    w.loop.start();
    await w.runTo(70_000);
    assert.equal(w.said('exit-honeypot').length, 1);
    p.value = LOSS;
    w.soldOut(1);
    await w.runTo(90_000);
    assert.deepEqual([w.statusOf(1), w.sales(1)[0]?.reason], ['closed', 'close-rest']);
  });
});
