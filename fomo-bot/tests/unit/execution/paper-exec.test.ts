// Step 8e, part 1 (docs/ENGINE_DESIGN.md s.2 to s.4, s.17, s.22.2): the paper executor. It pretends to send a plan
// T2 handed over: before each attempt it waits on the monotonic timers, checks the buy gate (buys only) and the
// window (attempt 2 and 3), reads the pool at a minimum slot, checks the read (checkedRead), prices it with the paper
// model, and rolls the seeded landing roll; every sent attempt pays its base and priority fee. It never writes,
// never sends and never throws: a bug (a PaperModelError, look-ahead included) gives no fill and its code, so the
// order is failed with worst-case fees by the reconciler (s.5). Written before src/execution/paper-exec.ts.
// P156 (PHASE3_DESIGN s.21.21; C121) corrects the wait and the read floor. The feed is read at the run's start (A), when the
// wait of w(n) = (k - 1) x D + k x n x X has ended (S0) and 1,000 ms later (S1); then the gate (buys), the window (n >= 2, by
// S1), and the read at F = max(Q + ceil(w / 400), A + floor(max(w', w) / 250), S0, S1 - ceil(e / 200)), w' and e being the ms
// that really passed. A unknown ends a swap after its first attempt (item 7), and an attempt whose first term alone is past the
// window's end is neither waited for nor read (item 8). Each older expectation that it changed says why on its line; the new tests are at the end, on the timeline of
// paper-wait-world.ts, every number worked out by hand.
//
// Readings of P156 where its text leaves something open:
// - R390 The gate is asked once an attempt, when the settle has ended (item 4), not at the end of the wait as well.
// - R391 The settle is 1,000 ms from the reading of S0, whenever that was: after a slow first read the wait of attempt 2 is over
//   already, S0 is read at once, and 1,000 ms follow all the same.
// - R392 No floor (S0 or S1 unknown, or no new slot in the settle) ends only its attempt: the gate and the window come first,
//   then 'read-failed' with its fees, and the next attempt goes on. A known F past the window's end ends the order.
// - R393 An attempt that made no read keeps readSlot null, no roll, output 0, and the p of every sent attempt.
// - R394 The first term counts the wait of the formula; the second and the fourth the time that really passed, the second no less
//   than the formula's wait.
// - R395 An account close looks at S1 only: neither A nor S0 need be known, and none of the four terms is asked of it (it has no
//   price).
// - R396 A feed that throws, or says anything but a slot, is an unknown feed, at each of the three readings (as before P156).
// - R400 (gone with item 7) While A was unknown each of the three attempts was sent, read nothing and paid its fees.
// - R401 A monotonic clock that gives no number, or goes back, is a bug of the run: no fill, whatever its code ('bad-time' by
//   readFloor, 'unexpected' where the wait's own check meets it first).
// - R403 Item 8 comes before all else of its attempt, so an order past the end whose A is unknown too ends 'expired', not 'failed'.
//   The feed may be asked at the start; it is not asked for the attempt itself.
// - R404 An attempt that is not waited for is told like any that read nothing (R393): no slot, no roll, output 0, the p of a sent
//   attempt. Its time is the moment the attempt before it ended, or the run's start. The fill still says L(n), though nobody
//   waited that long ("unchanged: latencyMs, the fill's too").
// - R405 Item 7 holds as well when the feed stays unknown: 'failed' after one attempt, where attempt 2's window made it 'expired'
//   before. A gate that closes in that attempt's settle still comes first.
// - R406 An account close whose A is unknown goes through all its attempts, and its window is judged by S1 as before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import * as execFile from '../../../src/execution/paper-exec.ts';
import { createPaperExecutor, type PaperRun } from '../../../src/execution/paper-exec.ts';
import { NO_OVERLAY, fillQuote, paperModel, rollBps, type PaperModel, type PoolRead } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { FAILS, FEE_1X, LANDS, ORDER, chain, partsOf, rollOf, rowsOf, runOn, type Order, type Row } from './paper-wait-world.ts';

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const SOL = 1_000_000_000n;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
/** Rolls 1,755, 8,105 and 5,579 for attempts 1 to 3 (ENGINE_DESIGN s.19). */
const SEED = 'sd_0123456789abcdef0123456789abcdef';

const PLAN: OrderPlan = Object.freeze({
  orderId: `or_${'2'.repeat(32)}`,
  intentId: `en_${'a'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: MINT,
  pool: POOL,
  tokenAccount: base58Of(new Uint8Array(32).fill(3)),
  wallet: base58Of(new Uint8Array(32).fill(4)),
  inAmount: 50_000_000n,
  expectedOut: 1n,
  minOut: 1n,
  slippageBps: 300 as Bps,
  feeBps: 25 as Bps,
  feeConfigSlot: 1_000n,
  cuLimit: 300_000,
  cuPrice: microLamportsPerCu(200_000n),
  tip: Object.freeze({ path: 'none' as const, lamports: lamports(0n) }),
  rentLamports: lamports(2_039_280n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 1_000n,
  lastValidBlockHeight: null,
});
const plan = (o: Partial<OrderPlan> = {}): OrderPlan => Object.freeze({ ...PLAN, ...o });

/** PumpSwap's flat 20/5/5 (30 bps), the read's one candidate set (PHASE3_DESIGN s.16.1). */
const P30 = Object.freeze({ lpBps: 20 as Bps, protocolBps: 5 as Bps, creatorBps: 5 as Bps });
/** The curve's 0/95/30. */
const C125 = Object.freeze({ lpBps: 0 as Bps, protocolBps: 95 as Bps, creatorBps: 30 as Bps });

const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: POOL,
  mint: MINT,
  contextSlot: slot(1_010n),
  quoteReserve: lamports(100n * SOL),
  effectiveQuote: lamports(100n * SOL),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: [P30], all: [P30] }),
  feeConfigSlot: slot(1_000n),
  curve: null,
});

/** At the floors: 2,000 bps to fail, 2,000 ms extra latency, 50 bps competition. */
const MODEL: PaperModel = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;

/**
 * D = 1,000 ms: w(n) = 2,000 n, and the feed of `world` tells a slot every 214 ms from 1,005: 1,014 at 2,000 ms, 1,023 at
 * 4,000 and 1,033 at 6,000 (9, 18 and 28 slots). Those are the read floors (P156: they were 1,008, 1,013 and 1,018, from L(n) =
 * 1,000 + 2,000 n, which was never waited in full); the other terms are 1,005 + 5 n, 1,005 + 8 n and, a second later,
 * 1,019 - 5, 1,028 - 5 and 1,037 - 5. The window ends at 1,150.
 */
const RUN: PaperRun = Object.freeze({ plan: PLAN, seed: SEED, decidedAt: T0, inputsAsOf: T0 - 1_000, overlay: NO_OVERLAY, rentLocked: lamports(0n), model: MODEL });

/** Every sent attempt: 5,000 base and ceil(200,000 x 300,000 / 10^6) = 60,000 priority. */
const FEES = { baseFee: 5_000n, priorityFee: 60_000n };
const NO_FEES = { baseFee: 0n, priorityFee: 0n };

interface Fake {
  /** The read for a minimum slot: by default the pool at exactly that slot. */
  read: (minSlot: bigint) => unknown;
  /** The gate's answers in order (then open); 'throw' throws. */
  gate: (boolean | 'throw')[];
  /** The slot feed: a slot, or what it says at a time (ms from the run's start). P156: a feed that stands still gives no floor. */
  feed: bigint | null | ((at: number) => bigint | null);
  p75: bigint | null | 'throw';
}

interface Ask {
  pool: string;
  venue: string;
  mint: string;
  minSlot: bigint;
  priority: string;
  at: number;
}

const MOVING = chain(214, 1_005n);
function world(): { ex: execFile.PaperExecutor; fake: Fake; asks: Ask[]; waits: number[]; gateAsked: () => number } {
  let t = 100;
  let gateCalls = 0;
  const asks: Ask[] = [];
  const waits: number[] = [];
  const fake: Fake = { read: (minSlot) => ({ ...READ, contextSlot: slot(minSlot) }), gate: [], feed: MOVING, p75: 150_000n };
  const ex = createPaperExecutor({
    pools: {
      read: (want, minSlot, priority) => {
        asks.push({ pool: want.pool, venue: want.venue, mint: want.mint, minSlot, priority, at: t });
        const r = fake.read(minSlot);
        return r === 'throw' ? Promise.reject(new Error('node down')) : Promise.resolve(r as PoolRead | null);
      },
    },
    fees: {
      p75: () => {
        if (fake.p75 === 'throw') {
          throw new Error('cache broken');
        }
        return fake.p75 === null ? null : microLamportsPerCu(fake.p75);
      },
    },
    gate: {
      open: () => {
        const g = fake.gate[gateCalls] ?? true;
        gateCalls += 1;
        if (g === 'throw') {
          throw new Error('gate broken');
        }
        return g;
      },
    },
    timers: {
      after: (ms, fn) => {
        waits.push(ms);
        t += ms;
        queueMicrotask(fn);
        return () => undefined;
      },
      timeoutSignal: () => new AbortController().signal,
    },
    mono: { nowMs: () => t },
    clock: { now: () => T0 + 7_000 },
    slots: { currentSlot: () => (typeof fake.feed === 'function' ? fake.feed(t - 100) : fake.feed) },
  });
  return { ex, fake, asks, waits, gateAsked: () => gateCalls };
}

const outcomes = (f: { attempts: readonly { outcome: string }[] } | null): string[] => (f === null ? [] : f.attempts.map((a) => a.outcome));
const feesOf = (f: { attempts: readonly { baseFee: bigint; priorityFee: bigint }[] }): { baseFee: bigint; priorityFee: bigint }[] =>
  f.attempts.map((a) => ({ baseFee: a.baseFee, priorityFee: a.priorityFee }));

describe('the paper executor file', () => {
  it('exports the executor only', () => {
    assert.deepEqual(Object.keys(execFile).sort(), ['createPaperExecutor']);
  });

  it('refuses to be made without its parts', () => {
    assert.throws(() => createPaperExecutor({} as Parameters<typeof createPaperExecutor>[0]), TypeError);
  });
});

describe('a paper buy: wait, gate, read at the floor, price, roll (s.4)', () => {
  it('attempt 1 rolls 1,755 below p = 2,000 and fails with its fees; attempt 2 rolls 8,105 and lands at the read of slot 1,023', async () => {
    const { ex, asks, waits } = world();
    const { fill, fault } = await ex.run(RUN);
    assert.equal(fault, null);
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    assert.deepEqual(feesOf(fill), [FEES, FEES]);
    assert.deepEqual(fill.attempts.map((a) => [a.n, a.readSlot, a.rollBps, a.pFailBps]), [[1, 1_014n, 1_755, 2_000], [2, 1_023n, 8_105, 2_000]]); // P156: the floors above
    // the waits on the monotonic timers: to 2,000 ms from the run's start and 1,000 more, then to 4,000 (1,000 left) and 1,000
    // more (P156: the settle; it was 2,000 and 2,000); the reads at the floors, buys at P1
    assert.deepEqual(waits, [2_000, 1_000, 1_000, 1_000]);
    // the reader gets the plan's venue, pool and mint (PHASE3_DESIGN s.16.1, "Every caller"; s.16.3)
    assert.deepEqual(asks.map((a) => [a.pool, a.venue, a.mint, a.minSlot, a.priority, a.at]), [[POOL, 'pumpswap', MINT, 1_014n, 'P1', 3_100], [POOL, 'pumpswap', MINT, 1_023n, 'P1', 5_100]]); // P156: 1,000 ms after each wait
    const q = fillQuote(PLAN, { ...READ, contextSlot: slot(1_023n) }, NO_OVERLAY, MODEL);
    assert.ok(typeof q === 'object');
    assert.equal(fill.attempts[1]?.quotedOut, q.out);
    assert.deepEqual(
      { ...fill, attempts: undefined },
      {
        orderId: PLAN.orderId,
        positionId: PLAN.positionId,
        kind: 'buy',
        status: 'landed',
        attempts: undefined,
        inAmount: 50_000_000n,
        outAmount: q.out,
        venueFee: q.venueFee,
        networkFee: 130_000n,
        tip: 0n,
        rentPaid: 2_039_280n,
        rentRefunded: 0n,
        fillSlot: 1_023n, // P156: the second floor
        latencyMs: 5_000,
        seed: SEED,
        costMultiplier: 1,
        at: T0 + 7_000,
      },
    );
    assert.ok(Object.isFrozen(fill) && Object.isFrozen(fill.attempts) && fill.attempts.every((a) => Object.isFrozen(a)));
  });

  it('each plan field is read once: a getter cannot pass the checks with one value and fill with another (review AI, security 2)', async () => {
    const reads = new Map<string, number>();
    const tricky = {} as Record<string, unknown>;
    for (const [k, v] of Object.entries(PLAN)) {
      Object.defineProperty(tricky, k, {
        enumerable: true,
        get: () => {
          const n = (reads.get(k) ?? 0) + 1;
          reads.set(k, n);
          return n === 1 ? v : k === 'minOut' ? 0n : k === 'orderId' ? 'or_made_up' : v;
        },
      });
    }
    const out = await world().ex.run({ ...RUN, plan: tricky as unknown as OrderPlan });
    assert.deepEqual(out, await world().ex.run(RUN), 'the same fill as the plain plan');
    assert.deepEqual([...reads.values()].filter((n) => n !== 1), [], `each field once: ${JSON.stringify([...reads])}`);
  });

  it('golden replay: the same seed and the same reads give the same fill, to the lamport', async () => {
    const a = await world().ex.run(RUN);
    const b = await world().ex.run(RUN);
    assert.deepEqual(a, b);
    assert.deepEqual([rollBps(SEED, 1), rollBps(SEED, 2), rollBps(SEED, 3)], [1_755, 8_105, 5_579]);
  });

  it('a bid below the executor\'s own p75, or p75 unknown or broken, is clamped: p = 4,000 (never the planner\'s word)', async () => {
    for (const p75 of [200_001n, null, 'throw'] as const) {
      const { ex, fake } = world();
      fake.p75 = p75;
      const { fill } = await ex.run(RUN);
      assert.ok(fill !== null);
      assert.deepEqual(fill.attempts.map((a) => a.pFailBps), [4_000, 4_000], String(p75));
    }
    const equal = world();
    equal.fake.p75 = 200_000n; // a bid equal to p75 is not clamped
    assert.deepEqual((await equal.ex.run(RUN)).fill?.attempts.map((a) => a.pFailBps), [2_000, 2_000]);
  });

  it('every attempt fails: three attempts with their fees, the order failed, nothing moved', async () => {
    const { ex } = world();
    const { fill } = await ex.run({ ...RUN, model: paperModel({ pFailBps: 9_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model });
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'rolled-fail', 'rolled-fail']);
    assert.deepEqual([fill.status, fill.networkFee, fill.inAmount, fill.outAmount, fill.venueFee, fill.rentPaid, fill.fillSlot], ['failed', 195_000n, 0n, 0n, 0n, 0n, null]);
    assert.equal(fill.latencyMs, 7_000);
  });

  it('at most min(plan.attempts, 3) attempts: a plan of 1 sends one; a plan of 5 (refused at T1) still at most 3', async () => {
    const one = await world().ex.run({ ...RUN, plan: plan({ attempts: 1 }) });
    assert.deepEqual(outcomes(one.fill), ['rolled-fail']);
    const five = world();
    const r = await five.ex.run({ ...RUN, plan: plan({ attempts: 5 }), model: paperModel({ pFailBps: 9_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model });
    assert.equal(r.fill?.attempts.length, 3);
    assert.equal(five.asks.length, 3);
  });
});

describe('the buy gate: re-read before every buy attempt, never for exits (invariant 21)', () => {
  it('closed before attempt 1: attempt 1 is gate-closed with no fees, nothing read, the order failed', async () => {
    const { ex, fake, asks } = world();
    fake.gate = [false];
    const { fill } = await ex.run(RUN);
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['gate-closed']);
    assert.deepEqual(feesOf(fill), [NO_FEES]);
    assert.deepEqual([fill.status, fill.networkFee, fill.attempts[0]?.readSlot, fill.attempts[0]?.rollBps], ['failed', 0n, null, null]);
    assert.deepEqual(asks, []);
  });

  it('closing after attempt 1 stops attempt 2 (gate-closed, no fees); a gate that throws is closed', async () => {
    for (const g of [false, 'throw'] as const) {
      const { ex, fake, asks } = world();
      fake.gate = [true, g];
      const { fill } = await ex.run(RUN);
      assert.ok(fill !== null);
      assert.deepEqual(outcomes(fill), ['rolled-fail', 'gate-closed']);
      assert.deepEqual(feesOf(fill), [FEES, NO_FEES]);
      assert.equal(asks.length, 1);
    }
  });

  it('a sell never asks the gate: a closed gate does not stop it, and it reads at P0', async () => {
    const { ex, fake, asks, gateAsked } = world();
    fake.gate = [false, false, false];
    const { fill } = await ex.run({ ...RUN, plan: plan({ kind: 'sell', inAmount: 10n ** 12n }) });
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    assert.equal(gateAsked(), 0);
    assert.deepEqual(asks.map((a) => a.priority), ['P0', 'P0']);
  });
});

describe('the read and the window (s.4, Fill state and Window)', () => {
  it('a read below the floor is read-early; a null, throwing, wrong or malformed read is read-failed; each pays its fees', async () => {
    const cases: readonly [string, (m: bigint) => unknown][] = [
      ['read-early', (m) => ({ ...READ, contextSlot: slot(m - 1n) })],
      ['read-failed', () => null],
      ['read-failed', () => 'throw'],
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), pool: MINT })],
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), mint: POOL })],
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), fees: { near: [], all: [P30] } })],
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), fees: { near: [{ ...P30, protocolBps: 4_975 }], all: [{ ...P30, protocolBps: 4_975 }] } })], // a total of 5,000
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), effectiveQuote: null })],
      ['read-failed', (m) => ({ ...READ, contextSlot: Number(m) })],
      ['read-failed', (m) => ({ ...READ, contextSlot: slot(m), tokenReserve: 0n })], // bad reserves: no fill
    ];
    for (const [outcome, read] of cases) {
      const { ex, fake } = world();
      fake.read = read;
      const { fill, fault } = await ex.run({ ...RUN, plan: plan({ attempts: 1 }) });
      assert.equal(fault, null);
      assert.deepEqual(outcomes(fill), [outcome], outcome);
      assert.deepEqual(fill === null ? [] : feesOf(fill), [FEES], outcome);
      assert.equal(fill?.status, 'failed');
    }
  });

  it('a sell whose gross passes what the pool can pay out (its quote reserve) is no fill: read-failed with its fees; a buy on the same read still lands', async () => {
    // 10^12 tokens sell for a gross of 99,900,099 on 100 SOL and 10^15 tokens; the vault can pay 99,900,098 (s.16.1 step 4)
    const capped = (m: bigint): unknown => ({ ...READ, contextSlot: slot(m), quoteReserve: 99_900_098n });
    const sell = world();
    sell.fake.read = capped;
    const { fill } = await sell.ex.run({ ...RUN, plan: plan({ kind: 'sell', inAmount: 10n ** 12n, attempts: 1 }) });
    assert.deepEqual(outcomes(fill), ['read-failed']);
    assert.deepEqual(fill === null ? [] : feesOf(fill), [FEES]);
    const atCap = world();
    atCap.fake.read = (m) => ({ ...READ, contextSlot: slot(m), quoteReserve: 99_900_099n });
    assert.deepEqual(outcomes((await atCap.ex.run({ ...RUN, plan: plan({ kind: 'sell', inAmount: 10n ** 12n }) })).fill), ['rolled-fail', 'landed']);
    const buy = world();
    buy.fake.read = capped;
    assert.deepEqual(outcomes((await buy.ex.run(RUN)).fill), ['rolled-fail', 'landed']);
  });

  it('before attempt 2 the feed is past 1,137 (or unknown): window-passed, no fees, the order expired', async () => {
    // P156: the window is judged by S1, at 5,000 ms (it was at 4,000). With the feed unknown right after the start, attempt 1 has no
    // floor, so it is 'read-failed' without a read (it was read at the quote's own floor); it pays its fees all the same. (It was
    // unknown from the start: item 7 ends such an order after attempt 1, see below.)
    const from5s = (s: bigint | null) => (at: number): bigint | null => (at < 5_000 ? MOVING(at) : s);
    for (const [feed, first, reads] of [[from5s(1_138n), 'rolled-fail', 1], [from5s(null), 'rolled-fail', 1], [(at: number) => (at === 0 ? MOVING(0) : null), 'read-failed', 0]] as const) {
      const { ex, fake, asks } = world();
      fake.feed = feed;
      const { fill } = await ex.run(RUN);
      assert.ok(fill !== null);
      assert.deepEqual(outcomes(fill), [first, 'window-passed']);
      assert.deepEqual(feesOf(fill), [FEES, NO_FEES]);
      assert.equal(fill.status, 'expired');
      assert.equal(asks.length, reads);
    }
    const edge = world();
    edge.fake.feed = from5s(1_137n); // at the last feed slot: sent
    assert.deepEqual(outcomes((await edge.ex.run(RUN)).fill), ['rolled-fail', 'landed']);
  });

  it('a read past the window\'s end (1,150) was sent and cannot land: read-failed with its fees, the order expired', async () => {
    const { ex, fake } = world();
    fake.read = () => ({ ...READ, contextSlot: slot(1_151n) });
    const { fill } = await ex.run(RUN);
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['read-failed']);
    assert.deepEqual([fill.status, fill.networkFee], ['expired', 65_000n]);
    const at = world();
    at.fake.read = () => ({ ...READ, contextSlot: slot(1_150n) }); // the last slot still lands
    assert.deepEqual(outcomes((await at.ex.run(RUN)).fill), ['rolled-fail', 'landed']);
  });

  it('below the plan\'s minimum output: below-min-out with fees; a finished curve: curve-complete with fees', async () => {
    const low = world();
    const { fill } = await low.ex.run({ ...RUN, plan: plan({ attempts: 1, minOut: 10n ** 15n }) });
    assert.deepEqual(outcomes(fill), ['below-min-out']);
    assert.ok(fill !== null && fill.attempts[0] !== undefined && fill.attempts[0].quotedOut > 0n);
    const curve = world();
    const done = { virtualQuote: lamports(30n * SOL), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(0n), complete: true };
    curve.fake.read = (m) => ({ ...READ, venue: 'pump-curve', contextSlot: slot(m), effectiveQuote: null, fees: { near: [C125], all: [C125] }, curve: done });
    const r = await curve.ex.run({ ...RUN, plan: plan({ attempts: 1, venue: 'pump-curve' }) });
    assert.deepEqual(outcomes(r.fill), ['curve-complete']);
    assert.deepEqual(r.fill === null ? [] : feesOf(r.fill), [FEES]);
    assert.equal(curve.asks[0]?.venue, 'pump-curve');
  });
});

describe('the 2x shadow model (step 8i; ENGINE_DESIGN s.4, s.36)', () => {
  /** The same floors at twice the costs. */
  const SHADOW: PaperModel = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 2).model;
  /** w(1) = 1,000 + 2 x 2,000 = 5,000 ms: the feed is at 1,005 + 23, past the other terms (P156: it was 1,015, from L(1) = 6,000). */
  const FLOOR_1 = 1_028n;

  it('the inputs\' age and twice the waits, every fee twice, p twice: the seed rolls 1,755 then 8,105 against 4,000', async () => {
    const w = world();
    const { fill } = await w.ex.run({ ...RUN, model: SHADOW });
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    // P156: the shadow waits D too, 5,000 and 9,000 ms from the start (it was 4,000 and 8,000), and settles 1,000 ms each time
    assert.deepEqual(w.waits, [5_000, 1_000, 3_000, 1_000], 'D + 2 x n x 2,000 from the start');
    assert.equal(w.asks[0]?.minSlot, FLOOR_1);
    assert.deepEqual(feesOf(fill), [
      { baseFee: 10_000n, priorityFee: 120_000n },
      { baseFee: 10_000n, priorityFee: 120_000n },
    ]);
    assert.deepEqual(
      fill.attempts.map((a) => a.pFailBps),
      [4_000, 4_000],
    );
    assert.equal(fill.costMultiplier, 2);
    const q2 = fillQuote(PLAN, { ...READ, contextSlot: slot(fill.fillSlot ?? 0n) }, NO_OVERLAY, SHADOW);
    assert.ok(typeof q2 === 'object');
    assert.equal(fill.outAmount, q2.out, 'its output is the 2x price');
  });

  it("its slippage limit is the real price on the same read: it fails only where the real order would, and its own costs come off after", async () => {
    const read = { ...READ, contextSlot: slot(FLOOR_1) };
    const q1 = fillQuote(PLAN, read, NO_OVERLAY, MODEL);
    const q2 = fillQuote(PLAN, read, NO_OVERLAY, SHADOW);
    assert.ok(typeof q1 === 'object' && typeof q2 === 'object');
    assert.ok(q2.out < q1.out, 'the 2x output is lower');
    const at = await world().ex.run({ ...RUN, model: SHADOW, plan: plan({ attempts: 1, minOut: q1.out }) });
    assert.deepEqual(outcomes(at.fill), ['rolled-fail'], 'sent: the real price meets the limit, though the 2x output does not');
    assert.equal(at.fill?.attempts[0]?.quotedOut, q2.out, 'the attempt records the 2x output');
    const over = await world().ex.run({ ...RUN, model: SHADOW, plan: plan({ attempts: 1, minOut: q1.out + 1n }) });
    assert.deepEqual(outcomes(over.fill), ['below-min-out'], 'the real order would fail its limit on this read: so does the shadow');
    assert.equal(over.fill?.attempts[0]?.quotedOut, q2.out);
    // at the real costs the limit is the run's own price, as before
    const real = await world().ex.run({ ...RUN, plan: plan({ attempts: 1, minOut: q1.out + 1n }) });
    assert.deepEqual(outcomes(real.fill), ['below-min-out']);
  });
});

describe('the edges: the minimum output, the roll, the tip, the window\'s end (planted bugs)', () => {
  it('an output exactly at the minimum is sent; one lamport more is below-min-out', async () => {
    const q = fillQuote(PLAN, { ...READ, contextSlot: slot(1_014n) }, NO_OVERLAY, MODEL); // P156: attempt 1's floor
    assert.ok(typeof q === 'object');
    const at = await world().ex.run({ ...RUN, plan: plan({ attempts: 1, minOut: q.out }) });
    assert.deepEqual(outcomes(at.fill), ['rolled-fail']);
    const over = await world().ex.run({ ...RUN, plan: plan({ attempts: 1, minOut: q.out + 1n }) });
    assert.deepEqual(outcomes(over.fill), ['below-min-out']);
  });

  it('a roll exactly at p lands (8,105 at p = 8,105); one bps more fails all three', async () => {
    const at = await world().ex.run({ ...RUN, model: paperModel({ pFailBps: 8_105, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model });
    assert.deepEqual(outcomes(at.fill), ['rolled-fail', 'landed']);
    const over = await world().ex.run({ ...RUN, model: paperModel({ pFailBps: 8_106, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model });
    assert.deepEqual(outcomes(over.fill), ['rolled-fail', 'rolled-fail', 'rolled-fail']);
  });

  it('the tip is charged once, only when the order lands', async () => {
    const tipped = plan({ tip: Object.freeze({ path: 'none' as const, lamports: lamports(5_000n) }) });
    const landed = await world().ex.run({ ...RUN, plan: tipped });
    assert.deepEqual([landed.fill?.status, landed.fill?.tip], ['landed', 5_000n]);
    const failed = await world().ex.run({ ...RUN, plan: { ...tipped, attempts: 1 } });
    assert.deepEqual([failed.fill?.status, failed.fill?.tip], ['failed', 0n]);
  });

  it('past the window\'s end nothing is priced: a read at 1,151 is read-failed and expired even when its output is under the minimum', async () => {
    const { ex, fake } = world();
    fake.read = () => ({ ...READ, contextSlot: slot(1_151n) });
    const { fill } = await ex.run({ ...RUN, plan: plan({ minOut: 10n ** 15n }) });
    assert.deepEqual([outcomes(fill), fill?.status, fill?.attempts[0]?.quotedOut], [['read-failed'], 'expired', 0n]);
  });

  it('a part that throws a PaperModelError gives its code; a forged code, or any other throw, is unexpected', async () => {
    const throwing = (e: unknown): execFile.PaperExecutor =>
      createPaperExecutor({
        pools: { read: () => Promise.resolve(READ) },
        fees: { p75: () => null },
        gate: { open: () => true },
        timers: {
          after: () => {
            throw e;
          },
          timeoutSignal: () => new AbortController().signal,
        },
        mono: { nowMs: () => 0 },
        clock: { now: () => T0 },
        slots: { currentSlot: () => 1_005n },
      });
    const { PaperModelError } = await import('../../../src/execution/paper-model.ts');
    assert.deepEqual(await throwing(new PaperModelError('bad-slot', 'x')).run(RUN), { fill: null, fault: 'bad-slot' });
    const forged = new PaperModelError('bad-slot', 'x');
    Object.defineProperty(forged, 'code', { value: 'made-up' });
    assert.deepEqual(await throwing(forged).run(RUN), { fill: null, fault: 'unexpected' });
    const getter = new PaperModelError('bad-slot', 'x');
    Object.defineProperty(getter, 'code', { get: () => 'bad-slot' });
    assert.deepEqual(await throwing(getter).run(RUN), { fill: null, fault: 'unexpected' });
    assert.deepEqual(await throwing(new Error('x')).run(RUN), { fill: null, fault: 'unexpected' });
  });
});

describe('exits: rent refunded only by a landed close', () => {
  it('a landed full sell with closeAccountAfter refunds exactly the rent locked; without it, nothing', async () => {
    const run = { ...RUN, rentLocked: lamports(2_074_080n) };
    const closing = await world().ex.run({ ...run, plan: plan({ kind: 'sell', inAmount: 10n ** 12n, closeAccountAfter: true }) });
    assert.deepEqual([closing.fill?.status, closing.fill?.rentRefunded, closing.fill?.rentPaid], ['landed', 2_074_080n, 0n]);
    const keeping = await world().ex.run({ ...run, plan: plan({ kind: 'sell', inAmount: 10n ** 12n }) });
    assert.deepEqual([keeping.fill?.status, keeping.fill?.rentRefunded], ['landed', 0n]);
  });

  it('a close-account reads no pool: it rolls, lands at the feed slot and refunds the rent; with no feed slot it is read-failed', async () => {
    const run = { ...RUN, rentLocked: lamports(2_074_080n), plan: plan({ kind: 'close-account', inAmount: 0n, expectedOut: 0n, minOut: 0n }) };
    const { ex, fake, asks, gateAsked } = world();
    fake.feed = 1_020n;
    const { fill } = await ex.run(run);
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    assert.deepEqual([fill.fillSlot, fill.rentRefunded, fill.inAmount, fill.outAmount, fill.venueFee, asks.length, gateAsked()], [1_020n, 2_074_080n, 0n, 0n, 0n, 0, 0]);
    const blind = world();
    blind.fake.feed = null;
    assert.deepEqual(outcomes((await blind.ex.run({ ...run, plan: { ...run.plan, attempts: 1 } })).fill), ['read-failed']);
  });
});

describe('never throws: a bug gives no fill and its code (the reconciler fails the order with worst-case fees)', () => {
  it('look-ahead, a bad seed, a plan that is not paper or not an order kind, a malformed plan or model: fill null, the code', async () => {
    const cases: readonly [string, Partial<PaperRun>][] = [
      ['look-ahead', { inputsAsOf: T0 + 1 }],
      ['bad-seed', { seed: 'sd_x' }],
      ['not-paper', { plan: plan({ mode: 'live' as 'paper' }) }],
      ['not-a-swap', { plan: plan({ kind: 'swap' as 'buy' }) }],
      ['bad-plan', { plan: plan({ attempts: 0 }) }],
      ['bad-plan', { plan: plan({ cuLimit: 0 }) }],
      ['bad-model', { model: { ...MODEL, costMultiplier: 3 as 1 } }],
      ['bad-time', { decidedAt: Number.NaN }],
    ];
    for (const [code, over] of cases) {
      const { ex, asks } = world();
      assert.deepEqual(await ex.run({ ...RUN, ...over }), { fill: null, fault: code }, code);
      assert.deepEqual(asks, [], code);
    }
    for (const bad of [null, 7]) {
      assert.deepEqual(await world().ex.run(bad as unknown as PaperRun), { fill: null, fault: 'unexpected' });
    }
    for (const plan of [null, 7, 'plan']) {
      assert.deepEqual(await world().ex.run({ ...RUN, plan } as unknown as PaperRun), { fill: null, fault: 'bad-plan' }, String(plan));
    }
  });
});

// ---------------------------------------------------------------- P156

/** Case A of s.21.21: 214 ms a slot, the inputs 1,000 ms old, the quote at 1,000 while the feed is at 1,020. */
const A = chain(214, 1_020n);
/** Case B: the inputs 200 ms old, the quote at the feed's own slot, 1,000; at 214 ms a slot, and at 400. */
const B = chain(214, 1_000n);
const B_SLOW = chain(400, 1_000n);
const [ORDER_A, ORDER_B]: readonly [Order, Order] = [{ ...ORDER, age: 1_000 }, { ...ORDER, age: 200 }];
const FEE_2X = 2n * FEE_1X;
const SWAPS = ['buy', 'sell'] as const;
/** The feed at the start, from the end of a wait of `w` ms, and from the end of its settle. */
const three =
  (a: bigint | null, s0: bigint | null, s1: bigint | null, w = 2_000) =>
  (at: number): bigint | null =>
    at < w ? a : at < w + 1_000 ? s0 : s1;

describe('P156: the wait, the three readings, the settle, the floor (s.21.21), to the millisecond and the slot', () => {
  it('cases A and B, buy and sell, 1x and 2x, attempts 1 to 3 (P: each of the four terms left out; the floor from L; the settle; the shadow\'s D not waited)', async () => {
    // By hand. w: 2,000 n at 1x; 1,000 + 4,000 n (A) and 200 + 4,000 n (B) at 2x. own: 1,000 + ceil(w / 400). start: A + floor(w /
    // 250). s0: the feed at w. third: the feed at w + 1,000, less 5. `then` is that same slot: what a node that does not trail answers.
    //   214 ms, slots ended: 9 at 1,926; 14 at 2,996; 18 at 3,852; 19 at 4,066; 23 at 4,922; 24 at 5,136; 28 at 5,992; 32 at 6,848;
    //   38 at 8,132; 42 at 8,988 (43 at 9,202); 46 at 9,844; 57 at 12,198; 60 at 12,840; 61 at 13,054; 65 at 13,910.
    type Line = readonly [w: number, own: bigint, start: bigint, s0: bigint, third: bigint, floor: bigint, then: bigint];
    const rows: readonly (readonly [string, (at: number) => bigint, Order, 1 | 2, readonly Line[]])[] = [
      ['A', A, ORDER_A, 1, [[2_000, 1_005n, 1_028n, 1_029n, 1_029n, 1_029n, 1_034n], [4_000, 1_010n, 1_036n, 1_038n, 1_038n, 1_038n, 1_043n], [6_000, 1_015n, 1_044n, 1_048n, 1_047n, 1_048n, 1_052n]]],
      ['A', A, ORDER_A, 2, [[5_000, 1_013n, 1_040n, 1_043n, 1_043n, 1_043n, 1_048n], [9_000, 1_023n, 1_056n, 1_062n, 1_061n, 1_062n, 1_066n], [13_000, 1_033n, 1_072n, 1_080n, 1_080n, 1_080n, 1_085n]]],
      ['B at 214', B, ORDER_B, 1, [[2_000, 1_005n, 1_008n, 1_009n, 1_009n, 1_009n, 1_014n], [4_000, 1_010n, 1_016n, 1_018n, 1_018n, 1_018n, 1_023n], [6_000, 1_015n, 1_024n, 1_028n, 1_027n, 1_028n, 1_032n]]],
      ['B at 214', B, ORDER_B, 2, [[4_200, 1_011n, 1_016n, 1_019n, 1_019n, 1_019n, 1_024n], [8_200, 1_021n, 1_032n, 1_038n, 1_037n, 1_038n, 1_042n], [12_200, 1_031n, 1_048n, 1_057n, 1_056n, 1_057n, 1_061n]]],
      // a chain this slow is not believed: every answer is below the start's term
      ['B at 400', B_SLOW, ORDER_B, 1, [[2_000, 1_005n, 1_008n, 1_005n, 1_002n, 1_008n, 1_007n], [4_000, 1_010n, 1_016n, 1_010n, 1_007n, 1_016n, 1_012n], [6_000, 1_015n, 1_024n, 1_015n, 1_012n, 1_024n, 1_017n]]],
      ['B at 400', B_SLOW, ORDER_B, 2, [[4_200, 1_011n, 1_016n, 1_010n, 1_008n, 1_016n, 1_013n], [8_200, 1_021n, 1_032n, 1_020n, 1_018n, 1_032n, 1_023n], [12_200, 1_031n, 1_048n, 1_030n, 1_028n, 1_048n, 1_033n]]],
    ];
    for (const [name, feed, order, k, list] of rows) {
      for (const [w, own, start, s0, third, floor, then] of list) {
        assert.deepEqual([feed(w), feed(w + 1_000)], [s0, then], `${name} ${String(w)}: the chain`);
        assert.equal([own, start, s0, third].reduce((a, b) => (a > b ? a : b)), floor, `${name} ${String(w)}: the table agrees with itself`);
      }
      const fills = name !== 'B at 400';
      for (const kind of SWAPS) {
        const what = `${name} ${String(k)}x ${kind}`;
        const fee = k === 1 ? FEE_1X : FEE_2X;
        const { result, asked } = await runOn({ ...order, kind, k, seed: FAILS }, partsOf(feed));
        assert.deepEqual(asked.reads, list.map((l) => ({ at: l[0] + 1_000, minSlot: l[5], priority: kind === 'buy' ? 'P1' : 'P0' })), what);
        assert.deepEqual(rowsOf(result), list.map((l, i): Row => [i + 1, fills ? 'rolled-fail' : 'read-early', l[6], fee]), what);
        // the feed: once at the start, then at the end of each wait and of each settle
        const [w1, w2, w3] = list.map((l) => l[0]) as [number, number, number];
        assert.deepEqual(asked.feeds, [0, w1, w1 + 1_000, w2, w2 + 1_000, w3, w3 + 1_000], what);
        assert.deepEqual(asked.waits, [{ at: 0, ms: w1 }, { at: w1, ms: 1_000 }, { at: w1 + 1_000, ms: w2 - w1 - 1_000 }, { at: w2, ms: 1_000 }, { at: w2 + 1_000, ms: w3 - w2 - 1_000 }, { at: w3, ms: 1_000 }], what);
        // and with a seed that lands: at the first attempt, at the slot of its own read; never on the slow chain
        const first = await runOn({ ...order, kind, k }, partsOf(feed));
        assert.deepEqual([first.result.fill?.status, first.result.fill?.fillSlot], fills ? ['landed', list[0]?.[6]] : ['failed', null], what);
      }
    }
  });

  it('case C: the stream silent from 300 ms, one old slot in the settle, a node 9 behind: the sale of before the wait\'s end is refused (P: S0 taken as it is)', async () => {
    // the chain: 850 at the start, 851 at 300 ms, 859 at 2,000 and 864 at 3,000; the feed says 851 until 2,500 and 852 after. The floor
    // is 850 + 8; the node answers 855. Attempts 2 and 3 find no new slot in their settles: no read
    const top = chain(214, 850n);
    const silent = (at: number): bigint => (at < 300 ? top(at) : at < 2_500 ? 851n : 852n);
    for (const kind of SWAPS) {
      const order = { ...ORDER_A, kind, quoteSlot: 841n };
      const nine = await runOn(order, partsOf(silent, 0n, { node: (at) => top(at) - 9n }));
      assert.deepEqual([rowsOf(nine.result), nine.result.fill?.status], [[[1, 'read-early', 855n, FEE_1X], [2, 'read-failed', null, FEE_1X], [3, 'read-failed', null, FEE_1X]], 'failed']);
      assert.deepEqual(nine.asked.reads.map((r) => [r.at, r.minSlot]), [[3_000, 858n]]);
      // what is left, and accepted: one slot of the 859 that ran when the wait ended
      const six = await runOn(order, partsOf(silent, 0n, { node: (at) => top(at) - 6n }));
      assert.deepEqual(rowsOf(six.result), [[1, 'landed', 858n, FEE_1X]]);
      // no word at all since 300 ms: no floor, no read
      const mute = await runOn(order, partsOf((at) => (at < 300 ? top(at) : 851n), 0n, { node: top }));
      assert.deepEqual([rowsOf(mute.result).map((r) => [r[1], r[2]]), mute.asked.reads], [[['read-failed', null], ['read-failed', null], ['read-failed', null]], []]);
    }
  });

  it('a stream that was silent and came back in the settle: the third reading tells how far the chain was when the wait ended (P: the fourth term left out)', async () => {
    // as in case C, but live again from 2,400 ms: S1 = 864, less 5 is 859, the slot that ran at 2,000 ms; S0 says 851, the start 858
    const top = chain(214, 850n);
    const back = (at: number): bigint => (at < 300 || at >= 2_400 ? top(at) : 851n);
    for (const kind of SWAPS) {
      const order = { ...ORDER_A, kind, quoteSlot: 841n, attempts: 1 };
      assert.deepEqual(rowsOf((await runOn(order, partsOf(back, 0n, { node: (at) => top(at) - 5n }))).result), [[1, 'landed', 859n, FEE_1X]]);
      assert.deepEqual(rowsOf((await runOn(order, partsOf(back, 0n, { node: (at) => top(at) - 6n }))).result), [[1, 'read-early', 858n, FEE_1X]]);
    }
  });

  it('a stalled event loop: the wait of 2,000 ms ends at 3,900, and the floor counts what really passed (R394; P: the planned wait in the second term)', async () => {
    // case A. While the loop stood no slot came in: the feed still says 1,029 at 3,900 ms, where the chain is at 1,038
    const stall = (kind: Order['kind'], feed: (at: number) => bigint, behind: bigint): ReturnType<typeof runOn> => runOn({ ...ORDER_A, kind, attempts: 1 }, partsOf(feed, 0n, { node: (at) => A(at) - behind, late: (at) => (at === 0 ? 1_900 : 0) }));
    const live = (at: number): bigint => (at < 2_000 || at > 3_900 ? A(at) : 1_029n);
    const mute = (at: number): bigint => (at < 2_000 ? A(at) : at <= 3_900 ? 1_029n : 1_030n);
    for (const kind of SWAPS) {
      // live again: S1 = 1,042 at 4,900 ms, less 5 is 1,037; the start's term is 1,020 + 15 (3,900 / 250 = 15.6)
      const five = await stall(kind, live, 5n);
      assert.deepEqual([five.asked.reads.map((r) => [r.at, r.minSlot]), rowsOf(five.result)], [[[4_900, 1_037n]], [[1, 'landed', 1_037n, FEE_1X]]]);
      assert.deepEqual(rowsOf((await stall(kind, live, 6n)).result), [[1, 'read-early', 1_036n, FEE_1X]]);
      // one old slot only: the start's term is all there is, 1,035 (8 slots by the planned wait would be 1,028, and the node's 1,034 a fill)
      const eight = await stall(kind, mute, 8n);
      assert.deepEqual([eight.asked.reads.map((r) => r.minSlot), rowsOf(eight.result)], [[1_035n], [[1, 'read-early', 1_034n, FEE_1X]]]);
      assert.deepEqual(rowsOf((await stall(kind, mute, 7n)).result), [[1, 'landed', 1_035n, FEE_1X]]);
    }
    // stalled for 38 s: 1,020 + 160 is past the window's end, whatever the feed says
    const long = await runOn(ORDER_A, partsOf(three(1_020n, 1_029n, 1_034n, 40_000), 0n, { node: () => 1_100n, late: (at) => (at === 0 ? 38_000 : 0) }));
    assert.deepEqual([rowsOf(long.result), long.asked.reads, long.result.fill?.status], [[[1, 'read-failed', null, FEE_1X]], [], 'expired']);
  });

  it('a timer that fires 0.9 ms early: the second term still counts the wait of 2,000 ms, 8 slots and not 7 (P: w\' alone, which came short in 141 of 400 waits with real timers)', async () => {
    // the feed of case C, whose floor is the start's term: 850 + 8. S0 = 851 at 1,999.1 ms, S1 = 852 at 2,999.1
    const top = chain(214, 850n);
    const silent = (at: number): bigint => (at < 300 ? top(at) : at < 2_500 ? 851n : 852n);
    for (const kind of SWAPS) {
      const { result, asked } = await runOn({ ...ORDER_A, kind, quoteSlot: 841n, attempts: 1 }, partsOf(silent, 0n, { node: () => 857n, late: (at) => (at === 0 ? -0.9 : 0) }));
      assert.deepEqual([asked.reads.map((r) => r.minSlot), rowsOf(result)], [[858n], [[1, 'read-early', 857n, FEE_1X]]]);
    }
  });

  it('timers that fire late: S0, the read and both counts move with them: 700 ms late at the wait, 300 at the settle', async () => {
    // case A: S0 at 2,700 (1,032); 2,700 / 250 = 10.8: 1,030; S1 at 4,000 (1,038), 1,300 / 200 = 6.5: less 7 is 1,031
    const { result, asked } = await runOn(ORDER_A, partsOf(A, 0n, { late: (at) => (at === 0 ? 700 : 300) }));
    assert.deepEqual([asked.reads, result.fill?.fillSlot], [[{ at: 4_000, minSlot: 1_032n, priority: 'P1' }], 1_038n]);
  });

  it('a slow first read: attempt 2\'s wait is over when it ends, so the feed is read at once and 1,000 ms still follow (R391; P: no settle then; S0 kept from the first attempt)', async () => {
    // case A: read 1 goes at 3,000 and ends at 6,000 (the chain at 1,048). Attempt 2: S0 = 1,048 there, 6,000 / 250 = 24: 1,044; S1 at
    // 7,000 = 1,052, less 5 is 1,047; read 2 at 7,000. Attempt 3's wait has ended too: S0 = 1,052, 1,048; S1 at 8,000 = 1,057
    for (const kind of SWAPS) {
      const { result, asked } = await runOn({ ...ORDER_A, kind, seed: FAILS }, partsOf(A, 0n, { readMs: (at) => (at === 3_000 ? 3_000 : 0) }));
      assert.deepEqual(asked.reads.map((r) => [r.at, r.minSlot]), [[3_000, 1_029n], [7_000, 1_048n], [8_000, 1_052n]]);
      assert.deepEqual(rowsOf(result).map((r) => r[2]), [1_048n, 1_052n, 1_057n]);
      assert.deepEqual(asked.feeds, [0, 2_000, 3_000, 6_000, 7_000, 7_000, 8_000]);
      assert.deepEqual(asked.waits.filter((x) => x.ms > 0), [{ at: 0, ms: 2_000 }, { at: 2_000, ms: 1_000 }, { at: 6_000, ms: 1_000 }, { at: 7_000, ms: 1_000 }]);
    }
  });

  it('case A, a node 20 slots behind: refused at every attempt, though its states are past the quote\'s own floor (P: that floor alone, C121)', async () => {
    // the chain at 3,000, 5,000 and 7,000 ms: 1,034, 1,043 and 1,052; at 6,000, 10,000 and 14,000: 1,048, 1,066 and 1,085
    for (const kind of SWAPS) {
      for (const [k, slots] of [[1, [1_014n, 1_023n, 1_032n]], [2, [1_028n, 1_046n, 1_065n]]] as const) {
        const { result } = await runOn({ ...ORDER_A, kind, k }, partsOf(A, 20n));
        assert.deepEqual(rowsOf(result), slots.map((s, i): Row => [i + 1, 'read-early', s, k === 1 ? FEE_1X : FEE_2X]), `${kind} ${String(k)}x`);
        assert.deepEqual([result.fill?.status, result.fill?.fillSlot, result.fill?.inAmount, result.fill?.outAmount], ['failed', null, 0n, 0n]);
      }
    }
  });

  it('case A at its edge: a node 5 slots behind has caught up with S0 = 1,029 when the read goes, 6 behind never has (P: the third reading as the floor)', async () => {
    for (const kind of SWAPS) {
      assert.deepEqual(rowsOf((await runOn({ ...ORDER_A, kind }, partsOf(A, 5n))).result), [[1, 'landed', 1_029n, FEE_1X]]);
      assert.deepEqual(rowsOf((await runOn({ ...ORDER_A, kind }, partsOf(A, 6n))).result), [1_028n, 1_037n, 1_046n].map((s, i): Row => [i + 1, 'read-early', s, FEE_1X]));
    }
  });

  it('214 ms a slot and a node 23 slots behind, the quote read from it (Q = 1,000, the feed at 1,023): no attempt lands, whatever the inputs\' age', async () => {
    // S0 at 2,000, 4,000 and 6,000 ms: 1,032, 1,041 and 1,051; the node at 3,000, 5,000 and 7,000: 1,037, 1,046 and 1,055 less 23
    const feed = chain(214, 1_023n);
    const want = [1_014n, 1_023n, 1_032n].map((s, i): Row => [i + 1, 'read-early', s, FEE_1X]);
    for (const kind of SWAPS) {
      for (const age of [0, 200, 1_000, null]) {
        const { result, asked } = await runOn({ ...ORDER, kind, age }, partsOf(feed, 23n));
        assert.deepEqual(rowsOf(result), want, `${kind} ${String(age)}`);
        assert.deepEqual(asked.reads.map((r) => r.minSlot), [1_032n, 1_041n, 1_051n]);
        assert.deepEqual([result.fill?.networkFee, result.fill?.rentPaid, result.fill?.rentRefunded], [195_000n, 0n, 0n]);
      }
    }
  });

  it('a quote ahead of the feed: its own term is the floor (P: the first term left out)', async () => {
    // Q = 1,010 and B's chain from 1,000. 1x: 1,015 at 3,000 ms is not there yet (1,014); 1,020 at 5,000 is (1,023). 2x: 1,021 at 5,200 (1,024)
    const one = await runOn({ ...ORDER_B, quoteSlot: 1_010n }, partsOf(B));
    assert.deepEqual([one.asked.reads.map((r) => r.minSlot), rowsOf(one.result)], [[1_015n, 1_020n], [[1, 'read-early', 1_014n, FEE_1X], [2, 'landed', 1_023n, FEE_1X]]]);
    const two = await runOn({ ...ORDER_B, quoteSlot: 1_010n, k: 2 }, partsOf(B));
    assert.deepEqual([two.asked.reads.map((r) => r.minSlot), rowsOf(two.result)], [[1_021n], [[1, 'landed', 1_024n, FEE_2X]]]);
  });

  it('the inputs\' age unknown: at 1x the same 2,000 ms; in the shadow 6,000, S0 = 1,028, the read at 7,000 (P: D as 0; D only counted)', async () => {
    const one = await runOn({ ...ORDER_B, age: null }, partsOf(B));
    assert.deepEqual([one.asked.reads, one.result.fill?.fillSlot, one.result.fill?.latencyMs], [[{ at: 3_000, minSlot: 1_009n, priority: 'P1' }], 1_014n, 4_000]);
    const two = await runOn({ ...ORDER_B, age: null, k: 2 }, partsOf(B));
    assert.deepEqual([two.asked.reads, two.result.fill?.fillSlot, two.result.fill?.latencyMs], [[{ at: 7_000, minSlot: 1_028n, priority: 'P1' }], 1_032n, 8_000]);
  });

  it('the fill still says L(n): 3,000, 5,000 and 7,000 ms in case A, twice that in the shadow (unchanged)', async () => {
    for (const [k, want] of [[1, 7_000], [2, 14_000]] as const) {
      assert.equal((await runOn({ ...ORDER_A, k, seed: FAILS }, partsOf(A))).result.fill?.latencyMs, want);
    }
    assert.equal((await runOn(ORDER_A, partsOf(A))).result.fill?.latencyMs, 3_000);
  });
});

describe('P156: no floor, and the order of the checks after the settle', () => {
  it('the feed unknown at the end of the wait, or of the settle: no read, the fees, the order goes on (R392, R393, R396; P: a floor of the readings that are there; the feed asked again; no fee; the order stopped)', async () => {
    for (const kind of SWAPS) {
      for (const [k, fee, w, p, next] of [[1, FEE_1X, 2_000, 2_000, 1_043n], [2, FEE_2X, 5_000, 4_000, 1_066n]] as const) {
        for (const blind of [w, w + 1_000]) {
          for (const said of [null, 'throw', undefined, -1n, 1_034, '1034']) {
            const { result, asked } = await runOn({ ...ORDER_A, kind, k }, partsOf(A, 0n, { feed: (at) => (at === blind ? said : A(at)), node: A }));
            assert.deepEqual(rowsOf(result), [[1, 'read-failed', null, fee], [2, 'landed', next, fee]], `${kind} ${String(k)}x ${String(blind)} ${String(said)}`);
            assert.equal(asked.reads.length, 1, 'only attempt 2 read the pool');
            assert.deepEqual([result.fill?.attempts[0]?.rollBps, result.fill?.attempts[0]?.quotedOut, result.fill?.attempts[0]?.pFailBps], [null, 0n, p]);
          }
        }
      }
    }
  });

  it('no new slot in the settle: S1 equal to S0, or below it, is no floor; one new slot is (P: >= for >)', async () => {
    // case A: S0 = 1,029 at 2,000 ms; what the feed says at 3,000
    for (const kind of SWAPS) {
      for (const [s1, first] of [[1_029n, null], [1_028n, null], [1_030n, 1_034n]] as const) {
        const { result, asked } = await runOn({ ...ORDER_A, kind }, partsOf((at) => (at === 3_000 ? s1 : A(at)), 0n, { node: A }));
        assert.deepEqual(rowsOf(result), first === null ? [[1, 'read-failed', null, FEE_1X], [2, 'landed', 1_043n, FEE_1X]] : [[1, 'landed', first, FEE_1X]], `${kind} ${String(s1)}`);
        assert.deepEqual(asked.reads.map((r) => r.minSlot), [first === null ? 1_038n : 1_029n]);
      }
    }
  });

  it('unknown from 1 ms on: attempt 1 pays, attempt 2 is window-passed for nothing, no read at all, the order expired', async () => {
    // the start is known; with no slot there either the order ends after attempt 1 (item 7)
    for (const kind of SWAPS) {
      const { result, asked } = await runOn({ ...ORDER_A, kind }, partsOf((at) => (at === 0 ? 1_020n : null), 0n, { node: A }));
      assert.deepEqual(rowsOf(result), [[1, 'read-failed', null, FEE_1X], [2, 'window-passed', null, 0n]]);
      assert.deepEqual([asked.reads, result.fill?.status, result.fill?.networkFee], [[], 'expired', FEE_1X]);
    }
  });

  it('the window of attempt 2 is judged by S1: unknown, or one slot past 1,137, though S0 was fine (P: S0 used for the window)', async () => {
    // L(2) = 5,000 ms: 1,150 - 13 = 1,137. The feed stands at 1,030 until 5,000 ms (attempt 1: no floor), then says `now`
    for (const kind of SWAPS) {
      for (const [now, want] of [[null, 'window-passed'], [1_138n, 'window-passed'], [1_137n, 'landed']] as const) {
        const { result, asked } = await runOn({ ...ORDER_A, kind }, partsOf((at) => (at < 5_000 ? 1_030n : now), 0n, { node: () => 1_140n }));
        const second: Row = want === 'landed' ? [2, 'landed', 1_140n, FEE_1X] : [2, 'window-passed', null, 0n];
        assert.deepEqual(rowsOf(result), [[1, 'read-failed', null, FEE_1X], second], `${kind} ${String(now)}`);
        assert.deepEqual(asked.reads.map((r) => r.minSlot), want === 'landed' ? [1_132n] : []); // 1,137 - 5, past 1,030 + 16
        assert.equal(result.fill?.status, want === 'landed' ? 'landed' : 'expired');
      }
    }
  });

  it('a gate that closes during the settle stops the buy, at no fee; it is asked once an attempt, at 3,000 and 5,000 ms (R390; P: asked before the settle); a sell never asks', async () => {
    const at1 = await runOn(ORDER_A, partsOf(A, 0n, { gate: (at) => at < 2_001 }));
    assert.deepEqual([rowsOf(at1.result), at1.result.fill?.status, at1.asked.gates, at1.asked.reads], [[[1, 'gate-closed', null, 0n]], 'failed', [3_000], []]);
    const at2 = await runOn({ ...ORDER_A, seed: FAILS }, partsOf(A, 0n, { gate: (at) => at < 4_001 }));
    assert.deepEqual([rowsOf(at2.result), at2.asked.gates, at2.asked.reads.length], [[[1, 'rolled-fail', 1_034n, FEE_1X], [2, 'gate-closed', null, 0n]], [3_000, 5_000], 1]);
    const sell = await runOn({ ...ORDER_A, kind: 'sell' }, partsOf(A, 0n, { gate: () => false }));
    assert.deepEqual([rowsOf(sell.result), sell.asked.gates], [[[1, 'landed', 1_034n, FEE_1X]], []]);
  });

  it('the gate comes before the window and before an unknown feed: a closed one costs nothing whatever the feed says (P: the order of item 4 turned)', async () => {
    const blind = await runOn(ORDER_A, partsOf(() => null, 0n, { node: A, gate: () => false }));
    assert.deepEqual([rowsOf(blind.result), blind.result.fill?.status], [[[1, 'gate-closed', null, 0n]], 'failed']);
    const late = await runOn({ ...ORDER_A, seed: FAILS }, partsOf((at) => (at < 4_000 ? A(at) : 1_145n), 0n, { gate: (at) => at < 4_000 }));
    assert.deepEqual([rowsOf(late.result).map((r) => r[1]), late.result.fill?.status], [['rolled-fail', 'gate-closed'], 'failed']);
  });

  it('F on the window\'s end is read and may land; one past it is not read, pays its fees and ends the order: by each of the four terms (P: >= for >; read all the same; the order going on)', async () => {
    // the quote's own term past it is known before the wait: item 8, below
    // [A, S0, S1] at 0, w and w + 1,000; X; which term gives F
    const cases: readonly (readonly [string, readonly [bigint, bigint, bigint], number, bigint])[] = [
      ['the start: 1,142 + 8', [1_142n, 1_149n, 1_150n], 2_000, 1_150n],
      ['the start: 1,143 + 8', [1_143n, 1_149n, 1_150n], 2_000, 1_151n],
      ['S0', [1_000n, 1_150n, 1_151n], 2_000, 1_150n],
      ['S0', [1_000n, 1_151n, 1_152n], 2_000, 1_151n],
      ['S1: 1,155 - 5', [1_000n, 1_140n, 1_155n], 2_000, 1_150n],
      ['S1: 1,156 - 5', [1_000n, 1_140n, 1_156n], 2_000, 1_151n],
      ['the quote: 60,000 ms are 150 slots', [900n, 1_005n, 1_006n], 60_000, 1_150n], // the start: 900 + 240
    ];
    for (const kind of SWAPS) {
      for (const [what, [a, s0, s1], x, floor] of cases) {
        const { result, asked } = await runOn({ ...ORDER_A, kind, x }, partsOf(three(a, s0, s1, x), 0n, { node: () => 1_150n }));
        if (floor === 1_150n) {
          assert.deepEqual([rowsOf(result), asked.reads.map((r) => [r.at, r.minSlot])], [[[1, 'landed', 1_150n, FEE_1X]], [[x + 1_000, 1_150n]]], what);
        } else {
          assert.deepEqual([rowsOf(result), asked.reads, result.fill?.status], [[[1, 'read-failed', null, FEE_1X]], [], 'expired'], what);
        }
      }
    }
  });

  it('an account close: no pool read, S1 as its slot, the rent back; it needs neither A, nor S0, nor a new slot (item 6, R395); S1 unknown pays its fees; one past the end expires (P: S0 as its slot; the floor asked of it)', async () => {
    const close: Order = { ...ORDER_A, kind: 'close-account' };
    const run = await runOn(close, partsOf(A)); // 1,029 at 2,000 ms and 1,034 at 3,000
    assert.deepEqual([rowsOf(run.result), run.asked.reads, run.asked.gates, run.result.fill?.fillSlot, run.result.fill?.rentRefunded], [[[1, 'landed', 1_034n, FEE_1X]], [], [], 1_034n, 2_074_080n]);
    const shadow = await runOn({ ...close, k: 2 }, partsOf(A)); // 6,000 ms
    assert.deepEqual(rowsOf(shadow.result), [[1, 'landed', 1_048n, FEE_2X]]);
    for (const early of [0, 2_000]) {
      const late = await runOn(close, partsOf((at) => (at === early ? null : A(at))));
      assert.deepEqual(rowsOf(late.result), [[1, 'landed', 1_034n, FEE_1X]], `unknown at ${String(early)} only`);
    }
    const still = await runOn(close, partsOf(() => 1_029n));
    assert.deepEqual(rowsOf(still.result), [[1, 'landed', 1_029n, FEE_1X]], 'no new slot in the settle');
    const blind = await runOn(close, partsOf((at) => (at === 3_000 ? null : A(at))));
    assert.deepEqual(rowsOf(blind.result), [[1, 'read-failed', null, FEE_1X], [2, 'landed', 1_043n, FEE_1X]]);
    const past = await runOn(close, partsOf(() => 1_151n));
    assert.deepEqual([rowsOf(past.result), past.result.fill?.status, past.result.fill?.rentRefunded], [[[1, 'read-failed', 1_151n, FEE_1X]], 'expired', 0n]);
  });

  it('a monotonic clock that gives no number, or goes back in the settle: no read and no fill, a bug of the run (R401; P: read as no time passed)', async () => {
    for (const kind of SWAPS) {
      for (const mono of [(at: number) => (at >= 2_000 ? Number.NaN : at), (at: number) => (at >= 3_000 ? Number.NaN : at), (at: number) => (at >= 3_000 ? 1_999 : at)]) {
        const { result, asked } = await runOn({ ...ORDER_A, kind }, partsOf(A, 0n, { mono }));
        assert.equal(result.fill, null);
        assert.ok(result.fault === 'bad-time' || result.fault === 'unexpected', String(result.fault));
        assert.deepEqual(asked.reads, []);
      }
    }
  });
});

/** The attempt that is told without a wait or a read: its number, fees, p and moment (ms from the start). */
const sentForNothing = (r: Awaited<ReturnType<typeof runOn>>['result'], at: number, n: number, k: 1 | 2, latency: number): void => {
  const last = r.fill?.attempts.at(-1);
  assert.ok(r.fill !== null && last !== undefined);
  const first = r.fill.attempts[0];
  assert.deepEqual([last.n, last.outcome, last.readSlot, last.rollBps, last.quotedOut, last.pFailBps, last.baseFee + last.priorityFee], [n, 'read-failed', null, null, 0n, k * 2_000, k === 1 ? FEE_1X : FEE_2X]);
  assert.equal(last.at - (first?.at ?? 0), at, 'no time passed for it');
  assert.deepEqual([r.fill.status, r.fill.fillSlot, r.fill.inAmount, r.fill.outAmount, r.fill.rentPaid, r.fill.rentRefunded, r.fill.latencyMs], ['expired', null, 0n, 0n, 0n, 0n, latency]);
};

describe('P156 item 7: a swap whose feed was unknown at the start ends after its first attempt', () => {
  it('a buy, a sell and their shadows, S0 and S1 known or not: one attempt, waited for and settled, no read, its fees, the order failed (P: the second term left out when A is missing; A read again; three attempts, as R400 had it; the window\'s expired)', async () => {
    // case A: w(1) = 2,000 ms, 5,000 in the shadow; L(1) = 3,000 and 6,000
    for (const kind of SWAPS) {
      for (const [k, fee, w] of [[1, FEE_1X, 2_000], [2, FEE_2X, 5_000]] as const) {
        for (const said of [null, 'throw', undefined, -1n, 1_020]) {
          for (const later of [A, () => null]) {
            const what = `${kind} ${String(k)}x ${String(said)}`;
            const { result, asked } = await runOn({ ...ORDER_A, kind, k }, partsOf(A, 0n, { feed: (at) => (at === 0 ? said : later(at)), node: A }));
            assert.deepEqual(rowsOf(result), [[1, 'read-failed', null, fee]], what);
            assert.deepEqual([result.fill?.status, result.fill?.networkFee, result.fill?.latencyMs, asked.reads], ['failed', fee, k * 3_000, []], what);
            assert.deepEqual([asked.waits, asked.gates], [[{ at: 0, ms: w }, { at: w, ms: 1_000 }], kind === 'buy' ? [w + 1_000] : []], what);
          }
        }
      }
    }
  });

  it('a gate that closes in that attempt\'s settle comes first: gate-closed, no fee (R405); S0 or S1 unknown with a known start still ends its attempt alone', async () => {
    const shut = await runOn(ORDER_A, partsOf(A, 0n, { feed: (at) => (at === 0 ? null : A(at)), gate: (at) => at < 2_001 }));
    assert.deepEqual([rowsOf(shut.result), shut.result.fill?.status, shut.asked.gates], [[[1, 'gate-closed', null, 0n]], 'failed', [3_000]]);
    for (const blind of [2_000, 3_000]) {
      const { result } = await runOn({ ...ORDER_A, kind: 'sell' }, partsOf(A, 0n, { feed: (at) => (at === blind ? null : A(at)), node: A }));
      assert.deepEqual(rowsOf(result), [[1, 'read-failed', null, FEE_1X], [2, 'landed', 1_043n, FEE_1X]]);
    }
  });

  it('an account close does not use A: with it unknown all three attempts are made, 1x and 2x; with no slot at all attempt 2 is window-passed as before (R406; P: item 7 for every kind)', async () => {
    // case A's chain at 3,000, 5,000 and 7,000 ms; in the shadow at 6,000, 10,000 and 14,000
    const close: Order = { ...ORDER_A, kind: 'close-account' };
    for (const [k, fee, slots] of [[1, FEE_1X, [1_034n, 1_043n, 1_052n]], [2, FEE_2X, [1_048n, 1_066n, 1_085n]]] as const) {
      const fails = await runOn({ ...close, k, seed: FAILS }, partsOf((at) => (at === 0 ? null : A(at))));
      assert.deepEqual([rowsOf(fails.result), fails.result.fill?.status], [slots.map((s, i): Row => [i + 1, 'rolled-fail', s, fee]), 'failed']);
      const mute = await runOn({ ...close, k }, partsOf(() => null));
      assert.deepEqual([rowsOf(mute.result), mute.result.fill?.status], [[[1, 'read-failed', null, fee], [2, 'window-passed', null, 0n]], 'expired']);
    }
  });
});

describe('P156 item 8: nothing is waited for when the quote\'s own term is past the window\'s end', () => {
  const KINDS = ['buy', 'sell', 'close-account'] as const;
  /** Waits of attempt 1 of 60,000 ms, 150 slots of 400, and just above: the order and its L(1), D + X at 1x and 2 x (D + X) in the shadow. */
  const EDGE: readonly (readonly [string, Partial<Order>, number, Partial<Order>, number])[] = [
    ['1x: X = 60,000', { x: 60_000, age: 1_000 }, 61_000, { x: 60_001, age: 1_000 }, 61_001],
    ['2x: D = 56,000 and 2 x 2,000', { k: 2, age: 56_000 }, 116_000, { k: 2, age: 56_001 }, 116_002],
    ['2x: D unknown, 3 x 20,000', { k: 2, x: 20_000, age: null }, 80_000, { k: 2, x: 20_001, age: null }, 80_004],
  ];

  it('the first term on 1,150: waited for, settled and priced as before; one past it: no timer, no read, its fees at once, the order expired; a buy, a sell and a close (P: >= for >; the wait first; no fee; failed)', async () => {
    // the feed: 900 at the start, 1,005 at 60,000 ms and 1,006 at 61,000: the start's term is 900 + 240, the quote's 1,000 + 150
    const feed = three(900n, 1_005n, 1_006n, 60_000);
    for (const kind of KINDS) {
      for (const [what, on, latencyOn, past, latencyPast] of EDGE) {
        const k = on.k ?? 1;
        const waited = await runOn({ ...ORDER, ...on, kind }, partsOf(feed, 0n, { node: () => 1_150n }));
        assert.deepEqual(waited.asked.waits, [{ at: 0, ms: 60_000 }, { at: 60_000, ms: 1_000 }], `${what}, ${kind}`);
        assert.deepEqual(waited.asked.reads.map((r) => [r.at, r.minSlot]), kind === 'close-account' ? [] : [[61_000, 1_150n]]);
        assert.deepEqual(rowsOf(waited.result), [[1, 'landed', kind === 'close-account' ? 1_006n : 1_150n, k === 1 ? FEE_1X : FEE_2X]]);
        assert.equal(waited.result.fill?.latencyMs, latencyOn);

        const not = await runOn({ ...ORDER, ...past, kind }, partsOf(feed, 0n, { node: () => 1_150n }));
        assert.deepEqual([not.asked.waits, not.asked.reads, not.asked.gates], [[], [], kind === 'buy' ? [0] : []], `${what} and one more, ${kind}`);
        assert.equal(rowsOf(not.result).length, 1);
        assert.equal(not.result.fill?.attempts[0]?.at, not.result.fill?.at);
        sentForNothing(not.result, 0, 1, k, latencyPast);
        assert.ok(not.asked.feeds.every((at) => at === 0) && not.asked.feeds.length <= 1, 'the feed is asked for A at the most (R403)');
      }
    }
  });

  it('a buy asks its gate first: closed, it is gate-closed, at no fee, and the order failed; still nothing waited for (P: the gate left out; asked after the fees)', async () => {
    for (const [what, , , past] of EDGE) {
      const { result, asked } = await runOn({ ...ORDER, ...past }, partsOf(A, 0n, { gate: () => false }));
      assert.deepEqual([rowsOf(result), result.fill?.status, result.fill?.networkFee], [[[1, 'gate-closed', null, 0n]], 'failed', 0n], what);
      assert.deepEqual([asked.waits, asked.reads, asked.gates], [[], [], [0]], what);
    }
    // a sell and a close ask no gate: a closed one changes nothing for them
    for (const kind of ['sell', 'close-account'] as const) {
      const { result, asked } = await runOn({ ...ORDER, k: 2, age: 56_001, kind }, partsOf(A, 0n, { gate: () => false }));
      assert.deepEqual([rowsOf(result), asked.gates], [[[1, 'read-failed', null, FEE_2X]], []], kind);
    }
  });

  it('the shadow of a sale whose inputs are 10 minutes old ends at once, nothing asked of the timers; the sale itself waits its 2,000 ms and lands (P: 604,000 ms slept)', async () => {
    // the shadow: w(1) = 600,000 + 4,000; L(1) = 2 x 602,000. The sale: w(1) = 2,000, as case A: S0 = 1,029, the read at 3,000 ms
    const old: Order = { ...ORDER_A, kind: 'sell', age: 600_000 };
    const shadow = await runOn({ ...old, k: 2 }, partsOf(A));
    assert.deepEqual([shadow.asked.waits, shadow.asked.reads, shadow.asked.gates, rowsOf(shadow.result)], [[], [], [], [[1, 'read-failed', null, FEE_2X]]]);
    sentForNothing(shadow.result, 0, 1, 2, 1_204_000);
    const real = await runOn(old, partsOf(A));
    assert.deepEqual([rowsOf(real.result), real.asked.reads.map((r) => [r.at, r.minSlot]), real.result.fill?.latencyMs], [[[1, 'landed', 1_034n, FEE_1X]], [[3_000, 1_029n]], 602_000]);
  });

  it('a third attempt past it after two that were not: sent at the moment attempt 2 ended, for nothing, at 1x and in the shadow; at 60,000 ms it is still waited for, and its window refuses it for free (P: only attempt 1 looked at; the check once for the order)', async () => {
    // The feed is far behind the quote and gains a slot at the end of each wait and settle, so attempts 1 and 2 pass their windows. The
    // node answers exactly at the floor; a read takes 10 ms; no roll lands. Per line: w(1 to 3), A, the floors of 1 and 2.
    //   1x, D = 10,000. X = 20,001: own 1,000 + 51 and + 101; the start 980 + 80 and + 160. X = 20,000: own + 50 and + 100, the start
    //     the same. L(2) = 50,002 and 50,000: the window's last slot is 1,150 - 126 and - 125, S1 is 984. L(3) at 20,000 is 70,000:
    //     1,150 - 175 = 975, and S1 is 986.
    //   2x, X = 2,000. D = 48,001: own + 131 and + 141, the start 880 + 208 and + 224. D = 48,000: own + 130 and + 140. L(2) = 104,002 and
    //     104,000: 889 and 890, S1 is 884. L(3) at 48,000 is 108,000: 880, and S1 is 886.
    type Line = readonly [string, Partial<Order>, readonly [number, number, number], bigint, readonly [bigint, bigint], boolean, number];
    const lines: readonly Line[] = [
      ['1x, 60,003', { x: 20_001, age: 10_000 }, [20_001, 40_002, 60_003], 980n, [1_060n, 1_140n], true, 70_003],
      ['1x, 60,000', { x: 20_000, age: 10_000 }, [20_000, 40_000, 60_000], 980n, [1_060n, 1_140n], false, 70_000],
      ['2x, 60,001', { k: 2, age: 48_001 }, [52_001, 56_001, 60_001], 880n, [1_131n, 1_141n], true, 108_002],
      ['2x, 60,000', { k: 2, age: 48_000 }, [52_000, 56_000, 60_000], 880n, [1_130n, 1_140n], false, 108_000],
    ];
    for (const [what, over, ws, a, floors, past, latency] of lines) {
      const k = over.k ?? 1;
      const fee = k === 1 ? FEE_1X : FEE_2X;
      const marks = ws.flatMap((w) => [w, w + 1_000]);
      const feed = (at: number): bigint => a + BigInt(marks.filter((m) => m <= at).length);
      const node = (at: number): bigint => (at < ws[1] ? floors[0] : floors[1]);
      const third = ws[1] + 1_010; // when attempt 2 has ended
      for (const kind of KINDS) {
        const swap = kind !== 'close-account';
        const read = swap ? 10 : 0;
        const second = ws[1] + 1_000 + read;
        const order: Order = { ...ORDER, ...over, kind, seed: FAILS };
        const { result, asked } = await runOn(order, partsOf(feed, 0n, { node, readMs: () => 10 }));
        const [one, two] = swap ? floors : [a + 2n, a + 4n]; // a close takes S1
        const rows: readonly Row[] = [[1, 'rolled-fail', one, fee], [2, 'rolled-fail', two, fee], past ? [3, 'read-failed', null, fee] : [3, 'window-passed', null, 0n]];
        assert.deepEqual([rowsOf(result), result.fill?.status, result.fill?.networkFee], [rows, 'expired', (past ? 3n : 2n) * fee], `${what}, ${kind}`);
        assert.deepEqual(asked.reads.map((r) => [r.at, r.minSlot]), swap ? [[ws[0] + 1_000, floors[0]], [ws[1] + 1_000, floors[1]]] : [], what);
        const first = [{ at: 0, ms: ws[0] }, { at: ws[0], ms: 1_000 }, { at: ws[0] + 1_000 + read, ms: ws[1] - ws[0] - 1_000 - read }, { at: ws[1], ms: 1_000 }];
        assert.deepEqual(asked.waits, past ? first : [...first, { at: second, ms: 60_000 - second }, { at: 60_000, ms: 1_000 }], `${what}, ${kind}`);
        assert.deepEqual(asked.feeds, [0, ...marks.slice(0, past ? 4 : 6)], `${what}, ${kind}: no reading for it`);
        assert.deepEqual(asked.gates, kind === 'buy' ? [ws[0] + 1_000, ws[1] + 1_000, past ? third : 61_000] : [], `${what}, ${kind}`);
        assert.equal(result.fill?.latencyMs, latency);
        if (past) {
          const [, b, c] = result.fill?.attempts ?? [];
          assert.equal(c?.at, b?.at, 'at the moment attempt 2 ended');
        }
      }
      if (past) {
        // the gate closed by then: no third fee
        const shut = await runOn({ ...ORDER, ...over, seed: FAILS }, partsOf(feed, 0n, { node, readMs: () => 10, gate: (at) => at < third }));
        assert.deepEqual([rowsOf(shut.result).map((r) => [r[1], r[3]]), shut.result.fill?.status], [[['rolled-fail', fee], ['rolled-fail', fee], ['gate-closed', 0n]], 'failed'], what);
      }
    }
  });

  it('it holds where the window would have said window-passed for free: attempt 2 of X = 30,001 pays, that of 30,000 is waited for and does not (P: the window asked first)', async () => {
    // case B's chain: attempt 1 is priced at 31,001 ms (1,144): S0 = 1,140, past the start's 1,120 and 1,144 - 5. Then the chain runs on:
    // at 61,000 ms it is at 1,285. w(2) = 60,002 is 151 slots, 60,000 is 150
    for (const kind of SWAPS) {
      const past = await runOn({ ...ORDER_B, kind, x: 30_001, seed: FAILS }, partsOf(B));
      assert.deepEqual([rowsOf(past.result), past.result.fill?.status, past.asked.waits], [[[1, 'rolled-fail', 1_144n, FEE_1X], [2, 'read-failed', null, FEE_1X]], 'expired', [{ at: 0, ms: 30_001 }, { at: 30_001, ms: 1_000 }]]);
      assert.deepEqual(past.asked.reads.map((r) => r.minSlot), [1_140n]);
      const on = await runOn({ ...ORDER_B, kind, x: 30_000, seed: FAILS }, partsOf(B));
      assert.deepEqual([rowsOf(on.result), on.result.fill?.status, on.asked.waits.length], [[[1, 'rolled-fail', 1_144n, FEE_1X], [2, 'window-passed', null, 0n]], 'expired', 4]);
    }
  });

  it('past it with the start unknown as well: expired at once, not failed after a wait (R403; P: item 7 first)', async () => {
    for (const kind of KINDS) {
      const { result, asked } = await runOn({ ...ORDER, k: 2, age: 600_000, kind }, partsOf(() => null, 0n, { node: A }));
      assert.deepEqual([rowsOf(result), result.fill?.status, asked.waits, asked.reads], [[[1, 'read-failed', null, FEE_2X]], 'expired', [], []], kind);
    }
  });
});

describe('P156: the seeds', () => {
  it('the seeds of these tests: one rolls at or above 4,000 three times, the other below 2,000 (worked out apart from the model\'s own roll)', () => {
    const rolls = (s: string): readonly number[] => [1, 2, 3].map((n) => rollOf(s, n));
    assert.ok(rolls(LANDS).every((r) => r >= 4_000) && rolls(FAILS).every((r) => r < 2_000));
    assert.deepEqual([...rolls(LANDS), ...rolls(FAILS)], [...[1, 2, 3].map((n) => rollBps(LANDS, n)), ...[1, 2, 3].map((n) => rollBps(FAILS, n))]);
  });
});
