// Property tests of the paper executor's wait and read floor (PHASE3_DESIGN s.21.21, P156; C121). Whatever the feed says (every
// slot or one every two seconds, holes, falls, a silence), whatever the node answers (behind by up to 40 slots, failed reads),
// however long a read takes, however late a timer fires and whenever the gate closes:
// - no swap lands on a state below the feed's slot at the end of its wait (S0), nor below Q + ceil(w / 400), nor below
//   A + floor(w' / 250), nor below S1 - ceil(e / 200), nor past Q + 150; none without all three readings and a new slot;
// - every read goes 1,000 ms or more after its wait has ended, and its minimum slot is never below A + floor(w' / 250);
// - the whole run (each attempt's outcome, slot and fees, the order's end, every timer set and every question to the gate) is
//   what the test-only statement of the text gives (paper-wait-world.ts, nothing of src/), account closes included;
// - no timer is ever set for a wait past 60,000 ms, 150 slots of 400 (item 8), and a swap whose A is unknown makes one attempt
//   at the most (item 7), said without that statement;
// - with a wait of 60,000 ms, give or take 2, at attempt 1, 2 or 3: up to 60,000 it is waited, past it nothing is.
// The terms are asked without a division, on both sides of the inequality.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { hexOf } from '../../../src/core/encode.ts';
import { expected, rowsOf, runOn, type Order, type Parts } from '../../unit/execution/paper-wait-world.ts';

const RUNS = 1_000; // TEST_PLAN.md s.4

/** One value for each second of the run, over and over: a function of time that a failing case can print. */
const bySecond = <V>(list: readonly V[], at: number): V => list[Math.floor(at / 1_000) % list.length] as V;

interface Drawn {
  readonly order: Order;
  readonly slotMs: number;
  /** The feed's slot at the decision, over the quote's. */
  readonly ahead: number;
  /** The feed tells the chain's slot once every so many ms. */
  readonly tellMs: number;
  readonly holes: readonly (readonly [from: number, ms: number])[];
  /** The feed says its slot of `from` for so many ms. */
  readonly silence: readonly [from: number, ms: number];
  readonly fall: readonly [at: number, slots: number];
  readonly behind: readonly number[];
  readonly readMs: readonly number[];
  readonly late: readonly number[];
  readonly gateShuts: number;
  /** The feed says nothing at the run's start. */
  readonly mute: boolean;
}

const orderOf = (...kinds: readonly Order['kind'][]): fc.Arbitrary<Order> => fc.record({
  kind: fc.constantFrom(...kinds),
  k: fc.constantFrom(1 as const, 2 as const),
  x: fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 2_000, max: 3_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 2_000, max: 62_000 }) }),
  // the old ones: in the shadow they would be waited (item 8)
  age: fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, { weight: 8, arbitrary: fc.integer({ min: 0, max: 5_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 900_000 }) }),
  quoteSlot: fc.bigInt({ min: 1_000n, max: 400_000_000n }),
  seed: fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => `sd_${hexOf(b)}`),
  attempts: fc.integer({ min: 1, max: 4 }),
});
const drawnOf = (...kinds: readonly Order['kind'][]): fc.Arbitrary<Drawn> => fc.record({
  order: orderOf(...kinds),
  // what mainnet does, mostly; and anything between far too fast and far too slow
  slotMs: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 200, max: 260 }) }, { weight: 1, arbitrary: fc.integer({ min: 100, max: 600 }) }),
  // below 0: a quote ahead of the feed, where the quote's own term decides
  ahead: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 25 }) }, { weight: 2, arbitrary: fc.integer({ min: -12, max: 0 }) }, { weight: 1, arbitrary: fc.integer({ min: 90, max: 155 }) }),
  tellMs: fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 1, max: 250 }) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 2_000 }) }),
  holes: fc.array(fc.tuple(fc.integer({ min: 0, max: 20_000 }), fc.integer({ min: 1, max: 3_000 })), { maxLength: 2 }),
  silence: fc.tuple(fc.integer({ min: 0, max: 8_000 }), fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 4_000 }) })),
  fall: fc.tuple(fc.integer({ min: 0, max: 60_000 }), fc.integer({ min: 0, max: 30 })),
  // -1: that second's reads fail
  behind: fc.array(fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 7 }) }, { weight: 2, arbitrary: fc.integer({ min: 0, max: 40 }) }, { weight: 1, arbitrary: fc.constant(-1) }), { minLength: 1, maxLength: 5 }),
  readMs: fc.array(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 300 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 6_000 }) }), { minLength: 1, maxLength: 5 }),
  late: fc.array(fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 3_000 }) }), { minLength: 1, maxLength: 5 }),
  gateShuts: fc.oneof({ weight: 4, arbitrary: fc.constant(1_000_000_000) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 15_000 }) }),
  mute: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
});

/** Orders whose wait of attempt `at` is 60,000 + `off` ms. The feed is far behind the quote and slow, so no earlier attempt ends the order. */
interface AtTheEnd {
  readonly d: Drawn;
  readonly at: number;
  readonly off: number;
}
const atTheEnd: fc.Arbitrary<AtTheEnd> = fc
  .tuple(drawnOf('buy', 'sell', 'close-account'), fc.integer({ min: 1, max: 3 }), fc.integer({ min: -2, max: 2 }), fc.integer({ min: -200, max: -140 }), fc.integer({ min: 900, max: 5_000 }), fc.oneof({ weight: 3, arbitrary: fc.constant(1_000_000_000) }, { weight: 2, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 62_000 }) }))
  .map(([d, at, off, ahead, slotMs, gateShuts]) => {
    const { k } = d.order;
    // 1x: n x X, X the whole number of ms that comes nearest; the shadow: D + 2 n X, D what is left
    const x = k === 1 ? Math.floor((60_000 + off) / at) : 2_000 + (d.order.x % 1_000);
    const age = k === 1 ? Math.min(d.order.age ?? 0, 5_000) : 60_000 + off - 2 * at * x;
    return { d: { ...d, order: { ...d.order, x, age, attempts: 3 }, ahead, slotMs, holes: [], silence: [0, 0], fall: [0, 0], gateShuts, mute: false }, at, off: k === 1 ? at * x - 60_000 : off };
  });

function partsFrom(d: Drawn): Parts {
  const first = d.order.quoteSlot + BigInt(d.ahead);
  const top = (at: number): bigint => first + BigInt(Math.floor(at / d.slotMs));
  const [from, ms] = d.silence;
  return {
    feed: (at) => {
      if ((d.mute && at === 0) || d.holes.some(([start, long]) => at >= start && at < start + long)) {
        return null;
      }
      const heard = at >= from && at < from + ms ? from : at;
      return top(Math.floor(heard / d.tellMs) * d.tellMs) - (at >= d.fall[0] ? BigInt(d.fall[1]) : 0n);
    },
    gate: (at) => at < d.gateShuts,
    node: (at) => {
      const behind = bySecond(d.behind, at);
      return behind < 0 ? null : top(at) - BigInt(behind);
    },
    readMs: (at) => bySecond(d.readMs, at),
    late: (at) => bySecond(d.late, at),
  };
}

describe('P156: no paper fill is of a state from before its floor, whatever the node, the feed and the clock do', () => {
  it('a landed swap is at or above each of the four terms, and every read asks for no less than A + floor(w\' / 250); 1,000 ms or more after S0', async () => {
    const seen = { landed: 0, quote: 0, start: 0, s0: 0, s1: 0 };
    await fc.assert(
      fc.asyncProperty(drawnOf('buy', 'sell'), async (d) => {
        const { order: o } = d;
        const p = partsFrom(d);
        const { result, asked } = await runOn(o, p);
        assert.equal(result.fault, null);
        const a = p.feed(0);
        // each read with its three readings: the settle is the wait set last before it, S0 is read when that is set, S1 when it ends
        const held = asked.reads.map((r) => {
          const settle = asked.waits.filter((x) => x.at < r.at).at(-1);
          assert.ok(settle !== undefined && settle.ms === 1_000 && r.at >= settle.at + 1_000, 'a read goes 1,000 ms after S0');
          const [s0, s1] = [p.feed(settle.at), p.feed(r.at)];
          assert.ok(typeof a === 'bigint' && typeof s0 === 'bigint' && typeof s1 === 'bigint' && s1 > s0, 'no read without the three, nor without a new slot');
          assert.ok((r.minSlot - a + 1n) * 250n > BigInt(settle.at), `asked for ${String(r.minSlot)}, the feed began at ${String(a)}, ${String(settle.at)} ms passed`);
          assert.ok(r.minSlot >= s0 && (s1 - r.minSlot - 1n) * 200n < BigInt(r.at - settle.at), 'nor below S0 and what S1 says of its moment');
          return { ...r, a, s0, s1, w0: settle.at };
        });
        const fill = result.fill;
        assert.ok(fill !== null);
        if (fill.status !== 'landed') {
          assert.deepEqual([fill.inAmount, fill.outAmount, fill.fillSlot], [0n, 0n, null]);
          return;
        }
        const [n, , at] = rowsOf(result).at(-1) as readonly [number, string, bigint, bigint];
        const r = held.at(-1);
        assert.ok(r !== undefined);
        const w = BigInt((o.k - 1) * (o.age ?? o.x) + o.k * n * o.x);
        assert.equal(fill.fillSlot, at);
        assert.ok(BigInt(r.w0) >= w, `the wait of ${String(w)} ms ended at ${String(r.w0)}`);
        assert.ok((at - o.quoteSlot) * 400n >= w, `landed ${String(at - o.quoteSlot)} slots after the quote, ${String(w)} ms were waited`);
        assert.ok(at >= r.minSlot && at >= r.s0 && at <= o.quoteSlot + 150n);
        seen.landed += 1;
        // which term was the floor, when it was one alone
        const terms = { quote: o.quoteSlot + (w + 399n) / 400n, start: r.a + BigInt(r.w0) / 250n, s0: r.s0, s1: r.s1 - (BigInt(r.at - r.w0) + 199n) / 200n };
        const alone = Object.entries(terms).filter(([, v]) => v === r.minSlot);
        assert.ok(alone.length > 0, 'the floor is one of the four, and no more');
        if (alone.length === 1) {
          seen[(alone[0] as [keyof typeof terms, bigint])[0]] += 1;
        }
      }),
      { numRuns: RUNS },
    );
    // the runs were not empty: some landed, and each of the four was the floor alone
    assert.ok(seen.landed > 100 && seen.quote > 0 && seen.start > 3 && seen.s0 > 10 && seen.s1 > 3, JSON.stringify(seen));
  });

  it('the whole run is what the text gives, for swaps and account closes: each attempt\'s outcome, slot and fees, the order\'s end, when each read goes, each timer and each question to the gate; no wait past 60,000 ms, one attempt of a swap without A', async () => {
    const kinds = new Set<string>();
    const seen = { startless: 0, unwaited: 0 };
    await fc.assert(
      fc.asyncProperty(drawnOf('buy', 'sell', 'close-account'), async (d) => {
        const p = partsFrom(d);
        const { result, asked } = await runOn(d.order, p);
        const want = expected(d.order, p);
        assert.deepEqual(rowsOf(result), want.rows);
        assert.deepEqual([result.fill?.status, result.fill?.fillSlot], [want.status, want.fillSlot]);
        assert.deepEqual(asked.reads.map(({ at, minSlot }) => ({ at, minSlot })), want.reads);
        assert.equal(result.fill?.networkFee, want.rows.reduce((a, r) => a + r[3], 0n));
        assert.deepEqual([asked.waits.filter((x) => x.ms > 0), asked.gates], [want.waits, want.gates]);
        // items 7 and 8 once more, without `expected`
        const swap = d.order.kind !== 'close-account';
        assert.ok(asked.waits.every((x) => x.ms === 1_000 || x.at + x.ms <= 60_000), JSON.stringify(asked.waits));
        if (swap && p.feed(0) === null) {
          assert.deepEqual([rowsOf(result).length, asked.reads], [1, []]);
          seen.startless += 1;
        }
        const w = (n: number): number => (d.order.k - 1) * (d.order.age ?? d.order.x) + d.order.k * n * d.order.x;
        const last = rowsOf(result).length;
        if (w(last) > 60_000) {
          assert.deepEqual([rowsOf(result).at(-1)?.[2], result.fill?.fillSlot, asked.waits.filter((x) => x.ms === 1_000).length], [null, null, last - 1], 'no settle for it');
          seen.unwaited += 1;
        }
        want.rows.forEach((r) => kinds.add(`${r[1]}${r[2] === null ? ' unread' : ''}`));
      }),
      { numRuns: RUNS },
    );
    // every way an attempt can end came up
    const ends = ['gate-closed unread', 'landed', 'read-early', 'read-failed unread', 'rolled-fail', 'window-passed unread'];
    assert.deepEqual(ends.filter((e) => !kinds.has(e)), [], [...kinds].join());
    assert.ok(seen.startless > 10 && seen.unwaited > 10, JSON.stringify(seen));
  });

  it('item 8 at its edge: an attempt whose wait is 60,000 ms or less is waited for, one of 60,001 or more is not, at attempt 1, 2 or 3, whatever ran before it', async () => {
    const seen = [0, 0, 0, 0, 0, 0];
    let shut = 0;
    await fc.assert(
      fc.asyncProperty(atTheEnd, async ({ d, at, off }) => {
        const p = partsFrom(d);
        const { result, asked } = await runOn(d.order, p);
        const want = expected(d.order, p);
        assert.deepEqual([rowsOf(result), result.fill?.status, asked.waits.filter((x) => x.ms > 0), asked.gates], [want.rows, want.status, want.waits, want.gates]);
        const row = rowsOf(result).at(at - 1);
        if (row === undefined) {
          return; // an attempt before it ended the order: a close that landed, a gate that closed
        }
        const settles = asked.waits.filter((x) => x.ms === 1_000).length;
        if (off <= 0) {
          assert.ok(settles >= at && asked.waits.some((x) => x.at + x.ms === 60_000 + off || x.at >= 60_000 + off), 'waited for');
        } else {
          assert.deepEqual([rowsOf(result).length, settles, row[2]], [at, at - 1, null], 'not waited for, and the last');
          const closed = row[1] === 'gate-closed';
          shut += closed ? 1 : 0;
          assert.deepEqual([row[1], row[3] > 0n, result.fill?.status], closed ? ['gate-closed', false, 'failed'] : ['read-failed', true, 'expired']);
        }
        const i = 2 * (at - 1) + (off > 0 ? 1 : 0);
        seen[i] = (seen[i] ?? 0) + 1;
      }),
      { numRuns: RUNS },
    );
    // each attempt was seen on both sides of the edge
    assert.ok(seen.every((n) => n > 5) && shut > 0, JSON.stringify([seen, shut]));
  });
});
