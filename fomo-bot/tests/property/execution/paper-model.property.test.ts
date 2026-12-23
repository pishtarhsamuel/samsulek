// Property-based tests for the paper model (TEST_PLAN.md s.4 and s.9; ENGINE_DESIGN s.10 row 8c): a fill is never
// better than the exact math on the read pool and our overlay, minus the competition allowance; the 2x shadow is
// never better than 1x in any part; the model never runs below its floors; fees fall on the requested CU limit;
// p rises when the bid is clamped and stays at or below 9,500; the roll is fixed by seed and attempt; a round trip
// through our own overlay loses at least both venue fees; a pool with an empty side gives no fill. Written before
// src/execution/paper-model.ts.
// Step 3c-1 (PHASE3_DESIGN s.16.1, invariant 8 proof steps 3 and 4): every fill equals the test-only statement of the
// design's steps 1 to 8 (paper-fill-oracle.ts, priced by the reference of the chain's rules, nothing from src/), on
// checked reads with random candidate lists (the live sets and random parts, any part 0), reserves from 1 to 1,000
// and up to 2^64 - 1, amounts biased small and up to 2^64 - 1, and any overlay; it is never better than the reference
// at any candidate it used; the shadow is held to the 1x fill; the engine's quote is the 1x fill without haircut or
// competition; a buy's venue fee never passes its budget; a buy then a sell on the same read never returns more.
// P156 (PHASE3_DESIGN s.21.21): w(n) + D = L(n), and the read floor is the latest of its four terms.
// None of the properties above pinned the old wait; the executor's own are in paper-exec.property.test.ts.
// Step 3k-1 (PHASE3_DESIGN s.24.17; C85, C113): what our landed sales take out of the pool, at 1x.
// - R508 "The amounts the formula gave" are worked out apart in two ways, and both bounds hold for both: the reference's gross
//   on the market each sale was priced on (the read moved by the overlay handed to fillQuote), and an exact replay in which
//   nothing but each gross leaves the pool.
// - R509 The lower bound cannot see floor for ceil: (out + 1) x 10,000 / 9,700 is above the whole number the formula gave, so its
//   floor is still at or above it. "The least whole number" below sees it, and so do the numbers by hand.
// - R510 "Never more than the whole at once" needs one fee for both: near = all, the same plan fee and the same share. With
//   PumpSwap's 1% switch the whole may pay a higher tier than the first parts, and then the parts bring more, whatever the
//   overlay does. It also needs 2 lamports: every fee part is rounded up on its own, so a gross of one lamport more can bring
//   up to 2 less, by the chain's own rule. A part without a fill brings nothing; without a whole there is nothing to compare.
// - R511 The sales start on a pool with or without our own landed buy. Pools hold at most 10^18 lamports (more than all SOL), so
//   that no overlay passes a u64.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import { slot } from '../../../src/core/solana.ts';
import * as modelFile from '../../../src/execution/paper-model.ts';
import {
  NO_OVERLAY,
  attemptDelayMs,
  attemptFees,
  bidClamped,
  checkedRead,
  exactOut,
  fillQuote,
  landedTip,
  latencyMs,
  overlayOf,
  pFailFor,
  paperModel,
  quoteFeeBps,
  rollBps,
  rollLands,
  type Overlay,
  type PaperModel,
  type PoolRead,
} from '../../../src/execution/paper-model.ts';
import type { OrderPlan, Venue } from '../../../src/risk/plan.ts';
import type { CurveState, FeeParts } from '../../../src/venues/math.ts';
import { grossOn, marketOf, oracleFill, priceOne } from '../../unit/execution/paper-fill-oracle.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const U64 = (1n << 64n) - 1n;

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
const seed = fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => `sd_${hexOf(b)}`);
const attempt = fc.integer({ min: 1, max: 3 });

const fp = (lp: number, protocol: number, creator: number): FeeParts => ({ lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });
/** The live sets (s.16.1 proof 1c): PumpSwap's tiers and flat sets; the curve's, with its block 0 twin. */
const LIVE_POOL: readonly FeeParts[] = [fp(2, 93, 30), fp(20, 5, 95), fp(20, 5, 30), fp(20, 5, 5), fp(25, 5, 0)];
const LIVE_CURVE: readonly FeeParts[] = [fp(0, 95, 30), fp(0, 195, 30)];
/** A part: often 0, often small, sometimes large (three of 1,666 stay within the 4,999 a read may carry). */
const part = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 1_666 }));
const poolSet = fc.oneof(fc.constantFrom(...LIVE_POOL), fc.tuple(part, part, part).map(([a, b, c]) => fp(a, b, c)));
const curveSet = fc.oneof(fc.constantFrom(...LIVE_CURVE), fc.tuple(part, part).map(([b, c]) => fp(0, b, c)));
/** near: 1 to 4 sets; all: near and up to 3 more, before or after it. */
const listsOf = (set: fc.Arbitrary<FeeParts>): fc.Arbitrary<PoolRead['fees']> =>
  fc.tuple(fc.array(set, { minLength: 1, maxLength: 4 }), fc.array(set, { maxLength: 3 }), fc.boolean()).map(([near, extra, before]) => ({ near, all: before ? [...extra, ...near] : [...near, ...extra] }));
/** A reserve: tiny (where every rounding shows), realistic, or anywhere in a u64. */
const reserve = fc.oneof(fc.bigInt({ min: 1n, max: 1_000n }), fc.bigInt({ min: 1n, max: 10n ** 15n }), fc.bigInt({ min: 1n, max: U64 }));
const share = fc.oneof(fc.constant(10_000), fc.integer({ min: 0, max: 10_000 }));
/** An amount biased to 0 to 400,000 (every crossover of s.13), and up to 2^64 - 1. */
const amount = fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 400_000n }), fc.bigInt({ min: 0n, max: 10n ** 13n }), fc.bigInt({ min: 0n, max: U64 }));
const ovPart = fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 10n ** 12n }));
const overlay: fc.Arbitrary<Overlay> = fc.oneof(
  fc.constant(NO_OVERLAY),
  fc.record({ quoteAdded: ovPart, quoteRemoved: ovPart, tokensRemoved: ovPart, tokensAdded: ovPart }),
);
const planFee = fc.oneof(fc.integer({ min: 0, max: 600 }), fc.integer({ min: 0, max: 9_999 }));
const side = fc.constantFrom('buy' as const, 'sell' as const);

function poolRead(venue: Venue, q: bigint, base: bigint, quoteShare: number, fees: PoolRead['fees']): PoolRead {
  return {
    venue,
    pool: POOL,
    mint: MINT,
    contextSlot: slot(1_010n),
    quoteReserve: lamports((q * BigInt(quoteShare)) / 10_000n),
    effectiveQuote: lamports(q),
    tokenReserve: tokenUnits(base),
    fees,
    feeConfigSlot: slot(1_000n),
    curve: null,
  };
}

function curveRead(c: CurveState, realSol: bigint, fees: PoolRead['fees']): PoolRead {
  return { venue: 'pump-curve', pool: POOL, mint: MINT, contextSlot: slot(1_010n), quoteReserve: lamports(realSol), effectiveQuote: null, tokenReserve: tokenUnits(c.realToken), fees, feeConfigSlot: slot(1_000n), curve: c };
}

const curve = fc
  .record({ virtualQuote: reserve, virtualToken: reserve, share: fc.integer({ min: 0, max: 10_000 }) })
  .map(({ virtualQuote, virtualToken, share: s }): CurveState => ({
    virtualQuote: lamports(virtualQuote),
    virtualToken: tokenUnits(virtualToken),
    realToken: tokenUnits((virtualToken * BigInt(s)) / 10_000n),
    complete: false,
  }));
const realSol = fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 10n ** 13n }), fc.bigInt({ min: 0n, max: U64 }));

/** A read checkedRead passes: a PumpSwap pool or a curve, each with its candidate lists (Raydium CPMM is refused until C70). */
const anyRead: fc.Arbitrary<PoolRead> = fc
  .oneof(
    fc.tuple(fc.constant<Venue>('pumpswap'), reserve, reserve, share, listsOf(poolSet)).map(([v, q, base, s, fees]) => poolRead(v, q, base, s, fees)),
    fc.tuple(curve, realSol, listsOf(curveSet)).map(([c, sol, fees]) => curveRead(c, sol, fees)),
  )
  .map((r) => {
    const checked = checkedRead(r, { venue: r.venue, pool: POOL, mint: MINT });
    assert.ok(typeof checked === 'object', `the generator makes checked reads only, got ${String(checked)}`);
    return checked;
  });

type Q = { out: bigint; venueFee: bigint };
const isQuote = (q: unknown): q is Q => typeof q === 'object' && q !== null;
const minus = (out: bigint, comp: number): bigint => (out * BigInt(10_000 - comp)) / 10_000n;
const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
const both = (v: { pFailBps: number; extraLatencyMs: number; competitionBpsPerLeg: number }): [PaperModel, PaperModel] => [paperModel(v, 1).model, paperModel(v, 2).model];

describe('a fill is s.16.1\'s steps 1 to 8 on the exact rules, never better than the chain at any candidate it used (invariant 8)', () => {
  it('equal to the design\'s fill computed apart (the reference, the candidates, the worst, the cap, the haircut, competition, the shadow held), both venues, 1x and 2x', () => {
    fc.assert(
      fc.property(anyRead, side, amount, overlay, planFee, values, fc.constantFrom(1 as const, 2 as const), (r, kind, a, ov, f, v, k) => {
        const m = paperModel(v, k).model;
        const p = plan({ venue: r.venue, kind, inAmount: a, feeBps: f as Bps });
        const got = fillQuote(p, r, ov, m);
        const want = oracleFill(r, ov, kind, a, f, m.competitionBps, k);
        assert.deepEqual(isQuote(got) ? { out: got.out, venueFee: got.venueFee } : got, want, show({ r, kind, a, ov, f, k }));
      }),
    );
  });

  it('every fill gives at most the chain\'s out and takes at least its fee at every candidate set it used (s.16.1 proof 3)', () => {
    fc.assert(
      fc.property(anyRead, side, amount, overlay, planFee, values, fc.constantFrom(1 as const, 2 as const), (r, kind, a, ov, f, v, k) => {
        const m = paperModel(v, k).model;
        const q = fillQuote(plan({ venue: r.venue, kind, inAmount: a, feeBps: f as Bps }), r, ov, m);
        const market = marketOf(r, ov, 1);
        if (!isQuote(q) || typeof market === 'string') {
          return;
        }
        // the sets used, by the rule stated apart: near, or on a pool all when 100 x (our overlay + the trade) > Q
        const tradeQuote = kind === 'buy' ? a : priceOne(market, fp(0, 0, 0), 1, 'sell', a).out;
        const big = r.venue !== 'pump-curve' && r.effectiveQuote !== null && (ov.quoteAdded + ov.quoteRemoved + tradeQuote) * 100n > r.effectiveQuote;
        for (const set of big ? r.fees.all : r.fees.near) {
          const chain = priceOne(market, set, 1, kind, a);
          assert.ok(q.out <= chain.out, `out ${q.out} above the chain's ${chain.out} at ${show(set)}`);
          assert.ok(q.venueFee >= chain.venueFee, `fee ${q.venueFee} below the chain's ${chain.venueFee} at ${show(set)}`);
        }
      }),
    );
  });

  it('the engine\'s quote is the 1x fill without haircut or competition; the fill at the quote fee is it less the competition', () => {
    fc.assert(
      fc.property(anyRead, side, amount, overlay, values, (r, kind, a, ov, v) => {
        const m = paperModel(v, 1).model;
        const quote = exactOut(kind, a, r, ov);
        const at0 = oracleFill(r, ov, kind, a, 0, 0, 1);
        assert.deepEqual(quote, isQuote(at0) ? at0.out : at0);
        const fill = fillQuote(plan({ venue: r.venue, kind, inAmount: a, feeBps: quoteFeeBps(r) }), r, ov, m);
        if (typeof quote === 'bigint') {
          assert.ok(isQuote(fill));
          assert.equal(fill.out, minus(quote, m.competitionBps), 'never better than the decision\'s own quote on the same pool');
        } else {
          assert.equal(fill, quote);
        }
      }),
    );
  });

  it('PumpSwap\'s 1% rule at its edge: a buy that, with our overlay, moves exactly 1% of the read\'s Q prices on near; one lamport more on all', () => {
    // Q a multiple of 100; our overlay already moved m <= Q / 100; the budget Q / 100 - m is exactly 1%. all holds a
    // set worse than every near set (each near total + 50 bps on the creator), so the two lists price apart
    fc.assert(
      fc.property(
        fc.bigInt({ min: 10_000n, max: 10n ** 13n }),
        fc.bigInt({ min: 10n ** 6n, max: 10n ** 18n }),
        fc.array(fc.oneof(fc.constantFrom(...LIVE_POOL), fc.tuple(fc.nat(1_000), fc.nat(1_000), fc.nat(1_000)).map(([a, b, c]) => fp(a, b, c))), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (hundredth, base, near, addShare, removeShare) => {
          const q = hundredth * 100n;
          const quoteAdded = (hundredth * BigInt(addShare)) / 20_000n;
          const quoteRemoved = (hundredth * BigInt(removeShare)) / 20_000n;
          const worst = near.reduce((a, s) => (s.lpBps + s.protocolBps + s.creatorBps > a.lpBps + a.protocolBps + a.creatorBps ? s : a));
          const worse = fp(worst.lpBps, worst.protocolBps, worst.creatorBps + 50);
          const r = poolRead('pumpswap', q, base, 10_000, { near, all: [...near, worse] });
          const checked = checkedRead(r, { venue: 'pumpswap', pool: POOL, mint: MINT });
          assert.ok(typeof checked === 'object');
          const ov: Overlay = { quoteAdded, quoteRemoved, tokensRemoved: 0n, tokensAdded: 0n };
          const at = hundredth - quoteAdded - quoteRemoved;
          const m = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;
          for (const budget of [at, at + 1n]) {
            const got = fillQuote(plan({ inAmount: budget, feeBps: 0 as Bps }), checked, ov, m);
            assert.deepEqual(isQuote(got) ? { out: got.out, venueFee: got.venueFee } : got, oracleFill(checked, ov, 'buy', budget, 0, m.competitionBps, 1));
            assert.deepEqual(exactOut('buy', budget, checked, ov), ((o) => (isQuote(o) ? o.out : o))(oracleFill(checked, ov, 'buy', budget, 0, 0, 1)));
          }
        },
      ),
    );
  });

  it('the quote fee is the highest total among near, so a plan at it never takes a haircut', () => {
    fc.assert(
      fc.property(anyRead, (r) => {
        const totals = r.fees.near.map((s) => s.lpBps + s.protocolBps + s.creatorBps);
        assert.equal(quoteFeeBps(r), Math.max(...totals));
      }),
    );
  });

  it('more competition never gives more', () => {
    fc.assert(
      fc.property(anyRead, side, amount, fc.integer({ min: 0, max: 5_000 }), fc.integer({ min: 0, max: 5_000 }), (r, kind, a, c1, c2) => {
        const [lo, hi] = c1 <= c2 ? [c1, c2] : [c2, c1];
        const m = (c: number): PaperModel => paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: c }, 1).model;
        const p = plan({ venue: r.venue, kind, inAmount: a });
        const qLo = fillQuote(p, r, NO_OVERLAY, m(lo));
        const qHi = fillQuote(p, r, NO_OVERLAY, m(hi));
        assert.ok(isQuote(qLo) === isQuote(qHi));
        if (isQuote(qLo) && isQuote(qHi)) {
          assert.ok(qHi.out <= qLo.out);
        }
      }),
    );
  });

  it('a buy\'s venue fee never passes its budget, at 1x and in the shadow', () => {
    fc.assert(
      fc.property(anyRead, amount, overlay, planFee, values, fc.constantFrom(1 as const, 2 as const), (r, a, ov, f, v, k) => {
        const q = fillQuote(plan({ venue: r.venue, kind: 'buy', inAmount: a, feeBps: f as Bps }), r, ov, paperModel(v, k).model);
        if (isQuote(q)) {
          assert.ok(q.venueFee >= 0n && q.venueFee <= a, `${q.venueFee} of ${a}`);
        }
      }),
    );
  });
});

describe('the 2x shadow is never better than 1x, in any part (TEST_PLAN s.9; ARCHITECTURE s.5; s.16.1 step 8)', () => {
  it('fills: held to the 1x fill on the same read and overlay, out at most and venue fee at least; a 1x no-fill is a shadow no-fill', () => {
    // tiny pools and amounts included: there the doubled parts and the halved reserves round in every direction
    const tiny = fc.oneof(
      anyRead,
      fc.tuple(fc.bigInt({ min: 1n, max: 30n }), fc.bigInt({ min: 1n, max: 30n }), listsOf(poolSet)).map(([q, base, fees]) => poolRead('pumpswap', q, base, 10_000, fees)),
      fc
        .tuple(fc.bigInt({ min: 1n, max: 30n }), fc.bigInt({ min: 1n, max: 30n }), fc.bigInt({ min: 0n, max: 30n }), listsOf(curveSet))
        .map(([vq, vt, sol, fees]) => curveRead({ virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits(vt), complete: false }, sol, fees)),
    );
    const small = fc.oneof(amount, fc.bigInt({ min: 0n, max: 40n }));
    fc.assert(
      fc.property(tiny, side, small, overlay, planFee, values, (r, kind, a, ov, f, v) => {
        const [one, two] = both(v);
        const p = plan({ venue: r.venue, kind, inAmount: a, feeBps: f as Bps });
        const q1 = fillQuote(p, r, ov, one);
        const q2 = fillQuote(p, r, ov, two);
        if (!isQuote(q1)) {
          assert.equal(q2, q1, 'a 1x no-fill is a shadow no-fill');
          return;
        }
        if (isQuote(q2)) {
          assert.ok(q2.out <= q1.out, `shadow ${q2.out} > ${q1.out}`);
          assert.ok(q2.venueFee >= q1.venueFee, `shadow fee ${q2.venueFee} < ${q1.venueFee}`);
        } else {
          assert.equal(q2, 'bad-reserves'); // a reserve halved to nothing, or the halved payout cap
        }
      }),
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

describe('P156: the wait and the read floor (PHASE3_DESIGN s.21.21)', () => {
  const age = fc.option(fc.integer({ min: 0, max: 600_000 }), { nil: null });

  it('w(n) + D = L(n), D the inputs\' age or, unknown, the extra latency in effect; the shadow never waits less; each attempt waits longer', () => {
    fc.assert(
      fc.property(values, age, attempt, (v, d, n) => {
        const asOf = d === null ? null : T0 - d;
        const x = Math.max(v.extraLatencyMs, 2_000); // the floor, by hand
        const [one, two] = both(v);
        assert.equal(attemptDelayMs(n, T0, asOf, one) + (d ?? x), latencyMs(n, T0, asOf, one));
        assert.equal(attemptDelayMs(n, T0, asOf, two) + (d ?? x), latencyMs(n, T0, asOf, two));
        assert.equal(attemptDelayMs(n, T0, asOf, one), n * x);
        assert.equal(attemptDelayMs(n, T0, asOf, two), (d ?? x) + 2 * n * x);
      }),
    );
  });

  it('the floor is never before any of its four terms, and it is one of them; no floor without all three slots, or without a new one in the settle', () => {
    // each term without a division, on moments that are fractions of a ms: f - Q >= w / 400; f - A > w' / 250 - 1; f >= S0;
    // S1 - f < e / 200 + 1
    const quarter = fc.integer({ min: 0, max: 200_000 }).map((v) => v / 4);
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.integer({ min: 0, max: 60_000 }), fc.integer({ min: -30, max: 60 }), fc.integer({ min: -20, max: 200 }), fc.integer({ min: -3, max: 60 }), quarter, quarter, quarter, (base, w, aOff, s0Off, up, t0, passed, settle) => {
        const q = base + 100n;
        const [a, s0] = [q + BigInt(aOff), q + BigInt(s0Off)];
        const s1 = s0 + BigInt(up);
        const f = modelFile.readFloor(slot(q), w, { slot: a, atMs: t0 }, { slot: s0, atMs: t0 + passed }, { slot: s1, atMs: t0 + passed + settle });
        if (up <= 0) {
          assert.equal(f, null);
          return;
        }
        assert.ok(f !== null);
        const [byQuote, byStart, byThird] = [Number(f - q) * 400 - w, (Number(f - a) + 1) * 250 - Math.max(passed, w), settle - (Number(s1 - f) - 1) * 200];
        assert.ok(byQuote >= 0 && byStart > 0 && f >= s0 && byThird > 0, `${String(f)}: ${String([byQuote, byStart, byThird])}`);
        // one slot less would break one of the four
        assert.ok(byQuote < 400 || byStart <= 250 || f === s0 || byThird <= 200, 'no higher than it must be');
      }),
    );
  });
});

describe('our sales leave the pool whole: never less than the formula gave (C85, C113; s.24.17)', () => {
  type Fill = Parameters<typeof overlayOf>[0][number];
  interface Case {
    readonly read: PoolRead;
    readonly bought: bigint;
    readonly parts: readonly bigint[];
    readonly fee: number;
    readonly shares: readonly number[];
  }

  const lam = fc.oneof(fc.bigInt({ min: 1n, max: 1_000n }), fc.bigInt({ min: 1n, max: 10n ** 6n }), fc.bigInt({ min: 10n ** 9n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 18n }));
  const tok = fc.oneof(fc.bigInt({ min: 1n, max: 1_000n }), fc.bigInt({ min: 10n ** 12n, max: 10n ** 15n }), fc.bigInt({ min: 1n, max: 10n ** 18n }));
  /** A read of either venue that can pay: all of its SOL, or nine tenths of a pool's. */
  const readWith = (lists: (set: fc.Arbitrary<FeeParts>) => fc.Arbitrary<PoolRead['fees']>): fc.Arbitrary<PoolRead> =>
    fc.oneof(
      fc.tuple(lam, tok, fc.constantFrom(10_000, 10_000, 9_000), lists(poolSet)).map(([q, base, s, fees]) => poolRead('pumpswap', q, base, s, fees)),
      fc.tuple(lam, tok, lists(curveSet)).map(([vq, vt, fees]) => curveRead({ virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits(vt), complete: false }, vq, fees)),
    );
  /** A part, in bps of the pool's tokens: a trace, up to a fifth, now and then twice the pool. */
  const bpsOfPool = fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 2_000 }), fc.integer({ min: 0, max: 20_000 }));
  /** The sales' shares: all at the largest (where a lamport too little shows), or each its own from 50 to 300. */
  const shareList = fc.oneof(fc.constant([300, 300, 300, 300, 300]), fc.array(fc.integer({ min: 50, max: 300 }), { minLength: 5, maxLength: 5 }));
  /** The plan's fee above the read's: none, a little, or up to nearly all. */
  const above = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 9_999 }));
  const casesOf = (reads: fc.Arbitrary<PoolRead>): fc.Arbitrary<Case> =>
    fc
      .tuple(reads, fc.array(bpsOfPool, { minLength: 2, maxLength: 5 }), above, shareList, fc.constantFrom(0n, 0n, 1n, 100n))
      .map(([read, bps, more, shares, buyBps]) => ({
        read,
        bought: ((read.effectiveQuote ?? read.quoteReserve) * buyBps) / 10_000n,
        parts: bps.map((b) => (read.tokenReserve * BigInt(b)) / 10_000n),
        fee: Math.min(9_999, quoteFeeBps(read) + more),
        shares,
      }));

  const at = (c: number): PaperModel => paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: c }, 1).model;
  const landed = (kind: 'buy' | 'sell', inAmount: bigint, q: Q): Fill => ({ pool: POOL, kind, status: 'landed', inAmount, outAmount: q.out, venueFee: lamports(q.venueFee) });
  /** Our own buy before the sales, when there is one and it lands. */
  const buyFirst = (c: Case): Fill[] => {
    const q = c.bought === 0n ? null : fillQuote(plan({ venue: c.read.venue, kind: 'buy', inAmount: c.bought, feeBps: c.fee as Bps }), c.read, NO_OVERLAY, at(50));
    return isQuote(q) ? [landed('buy', c.bought, q)] : [];
  };

  it('2 to 5 part sales, each priced on the overlay of those before: quoteRemoved is never below what the formula gave, and at most 3% and 2 lamports a sale above it (R508, R509; P: the old rule; out for out + 1; 50 for 300; the fee scaled too; the fee or the haircut twice; the sum scaled)', () => {
    let several = 0;
    fc.assert(
      fc.property(casesOf(readWith(listsOf)), (c) => {
        const fills = buyFirst(c);
        const start = overlayOf(fills, POOL);
        assert.equal(start.quoteRemoved, 0n);
        // the exact replay: the pool as it would be if each sale took its gross and nothing else
        let replay: Overlay = start;
        let [given, exact, sales] = [0n, 0n, 0n];
        for (const [i, tokens] of c.parts.entries()) {
          const ov = overlayOf(fills, POOL);
          const comp = c.shares[i] ?? 300;
          const q = fillQuote(plan({ venue: c.read.venue, kind: 'sell', inAmount: tokens, feeBps: c.fee as Bps }), c.read, ov, at(comp));
          if (!isQuote(q)) {
            continue; // nothing sold, nothing taken
          }
          const market = marketOf(c.read, ov, 1);
          const free = marketOf(c.read, replay, 1);
          assert.ok(typeof market === 'object' && typeof free === 'object');
          const gross = grossOn(market, tokens);
          // the haircut is inside the stored fee, once: the gross less the fee, less the share, is the output
          assert.equal(q.out, minus(gross - q.venueFee, comp), 'the fill itself is as before');
          fills.push(landed('sell', tokens, q));
          given += gross;
          exact += grossOn(free, tokens);
          sales += 1n;
          replay = { ...replay, quoteRemoved: exact, tokensAdded: replay.tokensAdded + tokens };
          const got = overlayOf(fills, POOL);
          for (const [what, truth] of [['on the market it was priced on', given], ['in the exact replay', exact]] as const) {
            assert.ok(got.quoteRemoved >= truth, `${what}: ${got.quoteRemoved} removed, the formula gave ${truth}: ${show(c)}`);
            assert.ok(got.quoteRemoved * 10_000n <= truth * 10_300n + 20_000n * sales, `${what}: ${got.quoteRemoved} removed for ${truth} in ${sales} sales: ${show(c)}`);
          }
          assert.deepEqual({ ...got, quoteRemoved: 0n }, { ...start, tokensAdded: replay.tokensAdded }, 'the tokens and our buy are as before');
        }
        several += sales >= 2n ? 1 : 0;
      }),
    );
    assert.ok(several >= 600, `only ${several} of 1,000 cases had two sales or more`);
  });

  it('any landed sale: the least whole number whose 97% is at or above the output and one, and the fee as it is; each sale alone (P: floor for ceil, which the bounds above cannot see, and every other bug above)', () => {
    const lamportsOut = fc.oneof(fc.bigInt({ min: 0n, max: 400n }), fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.bigInt({ min: 0n, max: U64 }));
    const sold = fc.record({ out: lamportsOut, fee: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 10n ** 12n })) });
    fc.assert(
      fc.property(fc.array(sold, { minLength: 1, maxLength: 5 }), (list) => {
        const fillsOf = (l: typeof list): Fill[] => l.map((s) => landed('sell', 1n, { out: s.out, venueFee: s.fee }));
        let sum = 0n;
        for (const s of list) {
          const full = overlayOf(fillsOf([s]), POOL).quoteRemoved - s.fee;
          assert.ok(full * 9_700n >= (s.out + 1n) * 10_000n, `${full} for ${s.out} is too little`);
          assert.ok((full - 1n) * 9_700n < (s.out + 1n) * 10_000n, `${full} for ${s.out} is not the least`);
          sum += full + s.fee;
        }
        assert.equal(overlayOf(fillsOf(list), POOL).quoteRemoved, sum);
      }),
    );
  });

  it('a sale in 2 to 5 parts never brings more SOL than the whole at once, at one fee and one share (R510; P: the old rule; 50 for 300)', () => {
    const oneList = (set: fc.Arbitrary<FeeParts>): fc.Arbitrary<PoolRead['fees']> => fc.array(set, { minLength: 1, maxLength: 3 }).map((sets) => ({ near: sets, all: sets }));
    let compared = 0;
    fc.assert(
      fc.property(casesOf(readWith(oneList)), (c) => {
        const fills = buyFirst(c);
        const model = at(c.shares[0] ?? 300);
        const sell = (tokens: bigint): ReturnType<typeof fillQuote> => fillQuote(plan({ venue: c.read.venue, kind: 'sell', inAmount: tokens, feeBps: c.fee as Bps }), c.read, overlayOf(fills, POOL), model);
        const whole = sell(c.parts.reduce((a, b) => a + b, 0n));
        if (!isQuote(whole)) {
          return;
        }
        let total = 0n;
        for (const tokens of c.parts) {
          const q = sell(tokens);
          if (isQuote(q)) {
            fills.push(landed('sell', tokens, q));
            total += q.out;
          }
        }
        compared += 1;
        assert.ok(total <= whole.out + 2n, `${total} in parts, ${whole.out} at once: ${show(c)}`);
      }),
    );
    assert.ok(compared >= 600, `only ${compared} of 1,000 cases compared`);
  });
});

describe('own impact: a round trip through our overlay loses at least both venue fees (TEST_PLAN s.9)', () => {
  // Why it must hold (s.16.1's exact rules). A PumpSwap buy of a puts net into the pool (its venue fee is a - net) and
  // gets t <= floor(B (net - 1) / (Q + net - 1)) tokens (the worst set, the haircut and competition only lower t).
  // Our overlay moves the pool to Q + net, B - t; selling t there has a gross floor((Q + net) t / B) <= net, because
  // (Q + net)(net - 1) <= net (Q + net - 1). The sell's net, its fee and competition only split or lower that gross:
  // out + sell fee <= gross <= net = a - buy fee. A curve buy puts c = a - fee into the curve and gets at most
  // floor((c - 1) vt / (vq + c - 1)) tokens: the same bound on its virtual reserves, the real tokens only capping t.
  // In the shadow the reserves are halved AFTER the overlay, and the shadow is held to the 1x fill (out the lower,
  // fee the higher), so each of out and fee comes from a fill that keeps the bound.
  it('buy, then sell every token got, at the same read: at most the input less both fees, at 1x and in the shadow, both venues', () => {
    fc.assert(
      fc.property(anyRead, fc.bigInt({ min: 1n, max: 10n ** 12n }), planFee, values, fc.constantFrom(1 as const, 2 as const), (r, a, f, v, k) => {
        const m = paperModel(v, k).model;
        const bought = fillQuote(plan({ venue: r.venue, inAmount: a, feeBps: f as Bps }), r, NO_OVERLAY, m);
        if (!isQuote(bought)) {
          return; // a pool the shadow halved to nothing: no fill, nothing to sell
        }
        const ov = overlayOf([{ pool: r.pool, kind: 'buy', status: 'landed', inAmount: a, outAmount: bought.out, venueFee: lamports(bought.venueFee) }], r.pool);
        const sold = fillQuote(plan({ venue: r.venue, kind: 'sell', inAmount: bought.out, feeBps: f as Bps }), r, ov, m);
        if (!isQuote(sold)) {
          assert.equal(sold, 'bad-reserves');
          return;
        }
        assert.ok(sold.out <= a, `${a} in, ${sold.out} back: more SOL back than spent`);
        assert.ok(sold.out + bought.venueFee + sold.venueFee <= a, `${a} in, ${sold.out} back, fees ${bought.venueFee} + ${sold.venueFee}`);
      }),
    );
  });

  it('a pool with an empty side, after our own trades, gives no fill', () => {
    fc.assert(
      fc.property(reserve, reserve, fc.bigInt({ min: 0n, max: 10n ** 9n }), fc.boolean(), side, (q, base, a, quoteSide, kind) => {
        const ov: Overlay = quoteSide ? { ...NO_OVERLAY, quoteRemoved: q } : { ...NO_OVERLAY, tokensRemoved: base };
        const m = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;
        const r = poolRead('pumpswap', q, base, 10_000, { near: [fp(20, 5, 5)], all: [fp(20, 5, 5)] });
        assert.equal(fillQuote(plan({ kind, inAmount: a }), r, ov, m), 'bad-reserves');
        assert.equal(exactOut(kind, a, r, ov), 'bad-reserves');
      }),
    );
  });
});
