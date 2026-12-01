// Property-based tests for the paper model (TEST_PLAN.md s.4 and s.9; ENGINE_DESIGN s.10 row 8c): a fill is never
// better than the exact math on the read pool and our overlay, minus the competition allowance; the 2x shadow is
// never better than 1x in any part; the model never runs below its floors; fees fall on the requested CU limit;
// p rises when the bid is clamped and stays at or below 9,500; the roll is fixed by seed and attempt; a round trip
// through our own overlay loses at least both venue fees; a pool with an empty side gives no fill. Written before
// src/execution/paper-model.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import { slot } from '../../../src/core/solana.ts';
import {
  NO_OVERLAY,
  attemptFees,
  bidClamped,
  fillQuote,
  landedTip,
  latencyMs,
  overlayOf,
  pFailFor,
  paperModel,
  rollBps,
  rollLands,
  type Overlay,
  type PaperModel,
  type PoolRead,
} from '../../../src/execution/paper-model.ts';
import type { OrderPlan, Venue } from '../../../src/risk/plan.ts';
import { cpAmountOut, curveBuy, curveSell, curveState, type CurveState } from '../../../src/venues/math.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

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

const plan = (o: Partial<OrderPlan>): OrderPlan => Object.freeze({ ...PLAN, ...o });

const values = fc.record({
  pFailBps: fc.integer({ min: 0, max: 10_000 }),
  extraLatencyMs: fc.integer({ min: 0, max: 60_000 }),
  competitionBpsPerLeg: fc.integer({ min: 0, max: 2_000 }),
});
const fee = fc.integer({ min: 0, max: 1_000 });
const seed = fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => `sd_${hexOf(b)}`);
const attempt = fc.integer({ min: 1, max: 3 });
const cp = fc.record({
  quote: fc.bigInt({ min: 1_000n, max: 10n ** 15n }),
  token: fc.bigInt({ min: 1_000n, max: 10n ** 18n }),
});
const curve = fc
  .record({
    virtualQuote: fc.bigInt({ min: 10n ** 9n, max: 10n ** 12n }),
    virtualToken: fc.bigInt({ min: 10n ** 12n, max: 10n ** 18n }),
    share: fc.integer({ min: 0, max: 10_000 }),
  })
  .map(({ virtualQuote, virtualToken, share }): CurveState => ({
    virtualQuote: lamports(virtualQuote),
    virtualToken: tokenUnits(virtualToken),
    realToken: tokenUnits((virtualToken * BigInt(share)) / 10_000n),
    complete: false,
  }));

const both = (v: { pFailBps: number; extraLatencyMs: number; competitionBpsPerLeg: number }): [PaperModel, PaperModel] => [paperModel(v, 1).model, paperModel(v, 2).model];

function cpRead(venue: Venue, quote: bigint, token: bigint, buy: number, sell: number): PoolRead {
  return { venue, pool: POOL, mint: MINT, contextSlot: slot(1_010n), quoteReserve: lamports(quote), tokenReserve: tokenUnits(token), feeBps: { buy: buy as Bps, sell: sell as Bps }, feeConfigSlot: slot(1_000n), curve: null };
}

function curveRead(c: CurveState, f: number): PoolRead {
  return { venue: 'pump-curve', pool: POOL, mint: MINT, contextSlot: slot(1_010n), quoteReserve: lamports(1n), tokenReserve: tokenUnits(1n), feeBps: { buy: f as Bps, sell: f as Bps }, feeConfigSlot: slot(1_000n), curve: c };
}

type Q = { out: bigint; venueFee: bigint };
const isQuote = (q: unknown): q is Q => typeof q === 'object' && q !== null;
const minus = (out: bigint, comp: number): bigint => (out * BigInt(10_000 - comp)) / 10_000n;

describe('a fill is never better than the exact math on the read pool and the overlay, minus competition (TEST_PLAN s.9)', () => {
  it('constant product, buy and sell: exactly the venue math at max(plan fee, read fee), then the competition rounded down', () => {
    fc.assert(
      fc.property(cp, fc.bigInt({ min: 0n, max: 10n ** 13n }), fee, fee, fee, values, fc.boolean(), (pool, a, planFee, buyFee, sellFee, v, isSell) => {
        const m = paperModel(v, 1).model;
        const p = plan({ kind: isSell ? 'sell' : 'buy', inAmount: a, feeBps: planFee as Bps });
        const q = fillQuote(p, cpRead('pumpswap', pool.quote, pool.token, buyFee, sellFee), NO_OVERLAY, m);
        assert.ok(isQuote(q));
        const f = Math.max(planFee, isSell ? sellFee : buyFee) as Bps;
        const exact = isSell ? cpAmountOut(a, pool.token, pool.quote, f) : cpAmountOut(a, pool.quote, pool.token, f);
        assert.equal(q.out, minus(exact, m.competitionBps));
        assert.ok(q.out <= exact);
        const atPlanFee = isSell ? cpAmountOut(a, pool.token, pool.quote, planFee as Bps) : cpAmountOut(a, pool.quote, pool.token, planFee as Bps);
        assert.ok(q.out <= atPlanFee, 'never better than the decision\'s own math on the same pool');
      }),
    );
  });

  it('the curve, buy and sell: exactly the curve math at max(plan fee, read fee), then the competition', () => {
    fc.assert(
      fc.property(curve, fc.bigInt({ min: 0n, max: 10n ** 12n }), fee, fee, values, fc.boolean(), (c, a, planFee, readFee, v, isSell) => {
        const m = paperModel(v, 1).model;
        const p = plan({ venue: 'pump-curve', kind: isSell ? 'sell' : 'buy', inAmount: a, feeBps: planFee as Bps });
        const q = fillQuote(p, curveRead(c, readFee), NO_OVERLAY, m);
        assert.ok(isQuote(q));
        const f = Math.max(planFee, readFee) as Bps;
        const exact = isSell ? curveSell(curveState(c), tokenUnits(a), f) : curveBuy(curveState(c), lamports(a), f);
        assert.equal(q.out, minus(exact, m.competitionBps));
      }),
    );
  });

  it('more competition never gives more', () => {
    fc.assert(
      fc.property(cp, fc.bigInt({ min: 0n, max: 10n ** 13n }), fc.integer({ min: 0, max: 5_000 }), fc.integer({ min: 0, max: 5_000 }), (pool, a, c1, c2) => {
        const [lo, hi] = c1 <= c2 ? [c1, c2] : [c2, c1];
        const m = (c: number): PaperModel => paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: c }, 1).model;
        const r = cpRead('raydium-cpmm', pool.quote, pool.token, 25, 25);
        const p = plan({ venue: 'raydium-cpmm', inAmount: a });
        const qLo = fillQuote(p, r, NO_OVERLAY, m(lo));
        const qHi = fillQuote(p, r, NO_OVERLAY, m(hi));
        assert.ok(isQuote(qLo) && isQuote(qHi) && qHi.out <= qLo.out);
      }),
    );
  });
});

describe('the 2x shadow is never better than 1x, in any part (TEST_PLAN s.9; ARCHITECTURE s.5)', () => {
  it('fills: out at most, venue fee at least, on constant product and curve, with any valid overlay', () => {
    fc.assert(
      fc.property(
        cp,
        curve,
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fee,
        values,
        fc.boolean(),
        fc.boolean(),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        (pool, c, a, f, v, isSell, onCurve, qAdd, tRem) => {
          const [one, two] = both(v);
          const p = plan({ venue: onCurve ? 'pump-curve' : 'pumpswap', kind: isSell ? 'sell' : 'buy', inAmount: a, feeBps: f as Bps });
          const r = onCurve ? curveRead(c, f) : cpRead('pumpswap', pool.quote, pool.token, f, f);
          const ov: Overlay = { quoteAdded: qAdd, quoteRemoved: 0n, tokensRemoved: tRem, tokensAdded: 0n };
          const q1 = fillQuote(p, r, ov, one);
          const q2 = fillQuote(p, r, ov, two);
          if (!isQuote(q1)) {
            assert.equal(q1, 'bad-reserves');
            assert.equal(q2, 'bad-reserves', 'a pool 1x cannot price, the shadow cannot either');
            return;
          }
          if (isQuote(q2)) {
            assert.ok(q2.out <= q1.out, `shadow ${q2.out} > ${q1.out}`);
            assert.ok(q2.venueFee >= q1.venueFee || isSell, 'a buy\'s fee is on its input: doubled');
          } else {
            assert.equal(q2, 'bad-reserves'); // a reserve halved to 0
          }
        },
      ),
    );
  });

  it('fees, tip, p, latency and landing: each at least as costly', () => {
    fc.assert(
      fc.property(values, fc.bigInt({ min: 0n, max: 10n ** 7n }), fc.integer({ min: 1, max: 1_400_000 }), fc.constantFrom(0n, 1_000n, 5_000n), fc.boolean(), seed, attempt, (v, price, limit, tip, clamped, s, n) => {
        const [one, two] = both(v);
        const p = plan({ cuPrice: microLamportsPerCu(price), cuLimit: limit, tip: { path: tip === 0n ? 'none' : 'jito', lamports: lamports(tip) } });
        const f1 = attemptFees(p, one);
        const f2 = attemptFees(p, two);
        assert.ok(f2.base >= f1.base && f2.priority >= f1.priority);
        assert.ok(landedTip(p, two) >= landedTip(p, one));
        const p1 = pFailFor(one, clamped);
        const p2 = pFailFor(two, clamped);
        assert.ok(p2 >= p1);
        assert.ok(latencyMs(n, T0, T0 - 500, two) >= latencyMs(n, T0, T0 - 500, one));
        assert.ok(latencyMs(n, T0, null, two) >= latencyMs(n, T0, null, one));
        if (rollLands(s, n, p2)) {
          assert.ok(rollLands(s, n, p1), 'whatever lands in the shadow lands at 1x');
        }
      }),
    );
  });
});

describe('the floors, the fees, p and the roll (TEST_PLAN s.9)', () => {
  it('a model is never below its HARD_CAPS floors, and names exactly the values it raised', () => {
    fc.assert(
      fc.property(values, fc.constantFrom(1 as const, 2 as const), (v, k) => {
        const { model, belowFloor } = paperModel(v, k);
        assert.ok(model.pFailBps >= HARD_CAPS.paperPFailMinBps);
        assert.ok(model.extraLatencyMs >= HARD_CAPS.paperExtraLatencyMinMs);
        assert.ok(model.competitionBps >= HARD_CAPS.paperCompetitionMinBpsPerLeg);
        assert.deepEqual([...belowFloor], [
          ...(v.pFailBps < HARD_CAPS.paperPFailMinBps ? ['pFailBps'] : []),
          ...(v.extraLatencyMs < HARD_CAPS.paperExtraLatencyMinMs ? ['extraLatencyMs'] : []),
          ...(v.competitionBpsPerLeg < HARD_CAPS.paperCompetitionMinBpsPerLeg ? ['competitionBps'] : []),
        ]);
        assert.equal(model.pFailBps, Math.max(v.pFailBps, HARD_CAPS.paperPFailMinBps));
      }),
    );
  });

  it('priority is charged on the requested CU limit, rounded up; base is 5,000 a signature; no tip unless landed', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 9n }), fc.integer({ min: 1, max: 4_294_967_295 }), values, (price, limit, v) => {
        const m = paperModel(v, 1).model;
        const { base, priority } = attemptFees(plan({ cuPrice: microLamportsPerCu(price), cuLimit: limit }), m);
        const exact = price * BigInt(limit);
        assert.equal(base, 5_000n);
        assert.ok(priority * 1_000_000n >= exact && (priority - 1n) * 1_000_000n < exact);
        assert.equal(landedTip(PLAN, m), 0n);
      }),
    );
  });

  it('p rises when the bid is clamped, never above 9,500 and never below the floor', () => {
    fc.assert(
      fc.property(values, fc.constantFrom(1 as const, 2 as const), (v, k) => {
        const m = paperModel(v, k).model;
        const free = pFailFor(m, false);
        const clamped = pFailFor(m, true);
        assert.ok(clamped >= free && clamped <= 9_500 && free >= Math.min(9_500, HARD_CAPS.paperPFailMinBps * k));
        assert.equal(clamped, Math.min(9_500, k * Math.min(9_500, m.pFailBps + 2_000)));
      }),
    );
  });

  it('the bid is clamped exactly when it is below p75 or p75 is unknown', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 9n }), fc.option(fc.bigInt({ min: 0n, max: 10n ** 9n }), { nil: null }), (bid, p75) => {
        assert.equal(bidClamped(microLamportsPerCu(bid), p75 === null ? null : microLamportsPerCu(p75)), p75 === null || bid < p75);
      }),
    );
  });

  it('the roll is fixed by seed and attempt, a whole number from 0 to 9,999; landing is roll >= p', () => {
    fc.assert(
      fc.property(seed, attempt, fc.integer({ min: 0, max: 10_000 }), (s, n, p) => {
        const r = rollBps(s, n);
        assert.ok(Number.isInteger(r) && r >= 0 && r <= 9_999);
        assert.equal(rollBps(s, n), r);
        assert.equal(rollLands(s, n, p), r >= p);
      }),
    );
  });

  it('the roll is spread evenly: of 10,000 seeds, about a fifth fall below 2,000 (it is not biased to land)', () => {
    let below = 0;
    let sum = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const r = rollBps(`sd_${i.toString(16).padStart(32, '0')}`, 1 + (i % 3));
      below += r < 2_000 ? 1 : 0;
      sum += r;
    }
    assert.ok(below > 1_850 && below < 2_150, `${below} of 10,000 below 2,000`);
    assert.ok(sum / 10_000 > 4_900 && sum / 10_000 < 5_100, `mean ${sum / 10_000}`);
  });
});

describe('own impact: a round trip through our overlay loses at least both venue fees (TEST_PLAN s.9)', () => {
  // Why it must hold. A buy of a nets a' = a - buy fee and gets t <= a' x T / (Q + a') tokens (competition only
  // lowers t). Our overlay moves the pool to Q + a', T - t; selling t there at fee 0 gives at most
  // t x (Q + a') / T <= a'; the sell's fee and competition only lower it, and its venue fee is exactly the part the
  // fee took. So out + sell fee <= a' = a - buy fee. In the shadow the reserves are halved AFTER the overlay
  // (floor((Q + a') / 2), floor((T - t) / 2)) and t <= a' x floor(T / 2) / (floor(Q / 2) + a'); working the floors
  // through, the same bound needs only t + a' <= 2 a' t, true whenever t and a' are at least 1. The curve is the
  // same constant product on its virtual reserves, its real tokens only capping t.
  it('buy, then sell every token got, at the same read: at most the input less both fees, at 1x and in the shadow', () => {
    fc.assert(
      fc.property(cp, curve, fc.bigInt({ min: 1n, max: 10n ** 12n }), fee, values, fc.boolean(), fc.constantFrom(1 as const, 2 as const), (pool, c, a, f, v, onCurve, k) => {
        const m = paperModel(v, k).model;
        const venue: Venue = onCurve ? 'pump-curve' : 'pumpswap';
        const r = onCurve ? curveRead(c, f) : cpRead(venue, pool.quote, pool.token, f, f);
        const bought = fillQuote(plan({ venue, inAmount: a, feeBps: f as Bps }), r, NO_OVERLAY, m);
        if (!isQuote(bought)) {
          return; // a pool the shadow halved to nothing: no fill, nothing to sell
        }
        const ov = overlayOf([{ pool: r.pool, kind: 'buy', status: 'landed', inAmount: a, outAmount: bought.out, venueFee: lamports(bought.venueFee) }], r.pool);
        const sold = fillQuote(plan({ venue, kind: 'sell', inAmount: bought.out, feeBps: f as Bps }), r, ov, m);
        if (!isQuote(sold)) {
          assert.equal(sold, 'bad-reserves');
          return;
        }
        assert.ok(sold.out + bought.venueFee + sold.venueFee <= a, `${a} in, ${sold.out} back, fees ${bought.venueFee} + ${sold.venueFee}`);
      }),
    );
  });

  it('a pool with an empty side, after our own trades, gives no fill', () => {
    fc.assert(
      fc.property(cp, fc.bigInt({ min: 0n, max: 10n ** 9n }), fc.boolean(), (pool, a, quoteSide) => {
        const ov: Overlay = quoteSide ? { ...NO_OVERLAY, quoteRemoved: pool.quote } : { ...NO_OVERLAY, tokensRemoved: pool.token };
        const m = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;
        assert.equal(fillQuote(plan({ inAmount: a }), cpRead('pumpswap', pool.quote, pool.token, 30, 30), ov, m), 'bad-reserves');
      }),
    );
  });
});
