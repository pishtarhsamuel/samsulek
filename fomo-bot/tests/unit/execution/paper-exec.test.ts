// Step 8e, part 1 (docs/ENGINE_DESIGN.md s.2 to s.4, s.17, s.22.2): the paper executor. It pretends to send a plan
// T2 handed over: before each attempt it waits on the monotonic timers, checks the buy gate (buys only) and the
// window (attempt 2 and 3), reads the pool at a minimum slot, checks the read (checkedRead), prices it with the paper
// model, and rolls the seeded landing roll; every sent attempt pays its base and priority fee. It never writes,
// never sends and never throws: a bug (a PaperModelError, look-ahead included) gives no fill and its code, so the
// order is failed with worst-case fees by the reconciler (s.5). Written before src/execution/paper-exec.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import * as execFile from '../../../src/execution/paper-exec.ts';
import { createPaperExecutor, type PaperRun } from '../../../src/execution/paper-exec.ts';
import { NO_OVERLAY, fillQuote, paperModel, rollBps, type PaperModel, type PoolRead } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';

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

/** D = 1,000 ms: L(n) = 1,000 + 2,000 n, so the read floors are 1,008, 1,013 and 1,018; the window ends at 1,150. */
const RUN: PaperRun = Object.freeze({ plan: PLAN, seed: SEED, decidedAt: T0, inputsAsOf: T0 - 1_000, overlay: NO_OVERLAY, rentLocked: lamports(0n), model: MODEL });

/** Every sent attempt: 5,000 base and ceil(200,000 x 300,000 / 10^6) = 60,000 priority. */
const FEES = { baseFee: 5_000n, priorityFee: 60_000n };
const NO_FEES = { baseFee: 0n, priorityFee: 0n };

interface Fake {
  /** The read for a minimum slot: by default the pool at exactly that slot. */
  read: (minSlot: bigint) => unknown;
  /** The gate's answers in order (then open); 'throw' throws. */
  gate: (boolean | 'throw')[];
  feed: bigint | null;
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

function world(): { ex: execFile.PaperExecutor; fake: Fake; asks: Ask[]; waits: number[]; gateAsked: () => number } {
  let t = 100;
  let gateCalls = 0;
  const asks: Ask[] = [];
  const waits: number[] = [];
  const fake: Fake = { read: (minSlot) => ({ ...READ, contextSlot: slot(minSlot) }), gate: [], feed: 1_005n, p75: 150_000n };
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
    slots: { currentSlot: () => fake.feed },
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
  it('attempt 1 rolls 1,755 below p = 2,000 and fails with its fees; attempt 2 rolls 8,105 and lands at the read of slot 1,013', async () => {
    const { ex, asks, waits } = world();
    const { fill, fault } = await ex.run(RUN);
    assert.equal(fault, null);
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    assert.deepEqual(feesOf(fill), [FEES, FEES]);
    assert.deepEqual(fill.attempts.map((a) => [a.n, a.readSlot, a.rollBps, a.pFailBps]), [[1, 1_008n, 1_755, 2_000], [2, 1_013n, 8_105, 2_000]]);
    // the waits on the monotonic timers: 2,000 ms a step from the run's start; the reads at the floors, buys at P1
    assert.deepEqual(waits, [2_000, 2_000]);
    // the reader gets the plan's venue, pool and mint (PHASE3_DESIGN s.16.1, "Every caller"; s.16.3)
    assert.deepEqual(asks.map((a) => [a.pool, a.venue, a.mint, a.minSlot, a.priority, a.at]), [[POOL, 'pumpswap', MINT, 1_008n, 'P1', 2_100], [POOL, 'pumpswap', MINT, 1_013n, 'P1', 4_100]]);
    const q = fillQuote(PLAN, { ...READ, contextSlot: slot(1_013n) }, NO_OVERLAY, MODEL);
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
        fillSlot: 1_013n,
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
    for (const feed of [1_138n, null]) {
      const { ex, fake, asks } = world();
      fake.feed = feed;
      const { fill } = await ex.run(RUN);
      assert.ok(fill !== null);
      assert.deepEqual(outcomes(fill), ['rolled-fail', 'window-passed']);
      assert.deepEqual(feesOf(fill), [FEES, NO_FEES]);
      assert.equal(fill.status, 'expired');
      assert.equal(asks.length, 1);
    }
    const edge = world();
    edge.fake.feed = 1_137n; // at the last feed slot: sent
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
  /** L(1) = 2 x (1,000 + 2,000) = 6,000 ms: the read floor is 1,000 + 15. */
  const FLOOR_1 = 1_015n;

  it('twice the waits and the read floors, every fee twice, p twice: the seed rolls 1,755 then 8,105 against 4,000', async () => {
    const w = world();
    const { fill } = await w.ex.run({ ...RUN, model: SHADOW });
    assert.ok(fill !== null);
    assert.deepEqual(outcomes(fill), ['rolled-fail', 'landed']);
    assert.deepEqual(w.waits, [4_000, 4_000], 'k x n x 2,000 from the start');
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
    const q = fillQuote(PLAN, { ...READ, contextSlot: slot(1_008n) }, NO_OVERLAY, MODEL);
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
