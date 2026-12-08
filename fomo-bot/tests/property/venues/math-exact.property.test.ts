// Property tests of the chain's exact swap rules (PHASE3_DESIGN s.16.1 invariant 8, proof step 1b; VERIFIED_FACTS
// s.13): partFees, curveSellExact, curveBuyExactQuoteIn, swapSellExact and swapBuyExactQuoteIn equal the reference
// tests/reference/venue-chain.ts field by field, and are never better for the bot than it (its own named property, so a
// planted bot-favourable bug reads as such). Reserves from 1 to 2^64 - 1 and from 1 to 1,000; parts from the live
// sets and random parts (any part may be 0; lp 0 on a curve); amounts biased to 0..400,000 (every crossover of s.13)
// and also over the whole u64 range. No precondition skips a case: s.16.1 refuses no input that passes its checks
// (reserves positive u64, amounts u64, whole parts, total at most 9,999), and every result fits in a u64.
// fast-check prints the seed and the shrunk counterexample on failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { AmountError, bps, type Lamports, type TokenUnits } from '../../../src/core/units.ts';
import {
  curveBuyExactQuoteIn,
  curveSellExact,
  curveState,
  partFees,
  swapBuyExactQuoteIn,
  swapSellExact,
  type CurveState,
  type FeeParts,
} from '../../../src/venues/math.ts';
import {
  refCurveBuyExactQuoteIn,
  refCurveSell,
  refPartFees,
  refSwapBuyExactQuoteIn,
  refSwapSell,
  type RefBuy,
  type RefSell,
} from '../../reference/venue-chain.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const U64_MAX = (1n << 64n) - 1n;

// ---------------------------------------------------------------- arbitraries

/** A reserve over the whole u64 range, or a tiny one (1..1,000), where the rounding is most of the answer. */
const reserve = fc.oneof(fc.bigInt({ min: 1n, max: U64_MAX }), fc.bigInt({ min: 1n, max: 1_000n }));
/** An amount, biased to 0..400,000 (s.13's crossovers lie below 333,000), and also over the whole u64 range. */
const amount = fc.oneof(
  { weight: 3, arbitrary: fc.bigInt({ min: 0n, max: 400_000n }) },
  { weight: 1, arbitrary: fc.bigInt({ min: 0n, max: U64_MAX }) },
);
/** One fee part: often 0, often small, sometimes anything a part may be. */
const part = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 9_999 }));

type Parts = readonly [number, number, number];
const LIVE_CURVE: readonly Parts[] = [
  [0, 95, 30],
  [0, 195, 30], // the creation slot: protocol 95 + block 0 tax 100, one part
];
const LIVE_SWAP: readonly Parts[] = [
  [2, 93, 30],
  [20, 5, 95],
  [20, 5, 30],
  [20, 5, 5],
  [25, 5, 0],
];
const toFee = ([lp, pr, cr]: Parts): FeeParts => ({ lpBps: bps(lp), protocolBps: bps(pr), creatorBps: bps(cr) });
const curveFee = fc
  .oneof(
    fc.constantFrom(...LIVE_CURVE),
    fc
      .tuple(part, part)
      .filter(([pr, cr]) => pr + cr <= 9_999)
      .map(([pr, cr]): Parts => [0, pr, cr]),
  )
  .map(toFee);
const swapFee = fc
  .oneof(
    fc.constantFrom(...LIVE_SWAP),
    fc.tuple(part, part, part).filter(([lp, pr, cr]) => lp + pr + cr <= 9_999),
  )
  .map(toFee);

/** A valid curve (realToken at most virtualToken), the real tokens often small so the cap is reached. */
const curve: fc.Arbitrary<CurveState> = fc.tuple(reserve, reserve).chain(([vq, vt]) =>
  fc
    .oneof(
      fc.bigInt({ min: 0n, max: vt }),
      fc.bigInt({ min: 0n, max: vt < 1_000_000n ? vt : 1_000_000n }),
      fc.constant(vt),
    )
    .map((real) => curveState({ virtualQuote: vq as Lamports, virtualToken: vt as TokenUnits, realToken: real as TokenUnits, complete: false })),
);

/** A curve sale: an amount as above, or the smallest sale that reaches a gross of 0..400,000 (where one exists). */
const curveSale = curve.chain((s) =>
  fc.tuple(
    fc.constant(s),
    fc.oneof(
      amount,
      fc.bigInt({ min: 0n, max: 400_000n }).map((g) => (g >= s.virtualQuote ? g : sellForGross(g, s.virtualQuote, s.virtualToken))),
    ),
  ),
);
const pool = fc.tuple(reserve, reserve);
const poolSale = pool.chain(([q, base]) =>
  fc.tuple(
    fc.constant(q),
    fc.constant(base),
    fc.oneof(amount, fc.bigInt({ min: 0n, max: 400_000n }).map((g) => (g >= q ? g : sellForGross(g, q, base)))),
  ),
);

/** The smallest sale that reaches a gross of g (< the quote reserve): ceil(g x tokens / (quote - g)). */
function sellForGross(g: bigint, quote: bigint, tokens: bigint): bigint {
  const t = g === 0n ? 0n : (g * tokens + quote - g - 1n) / (quote - g);
  return t > U64_MAX ? U64_MAX : t;
}

// ---------------------------------------------------------------- helpers

/** A fresh SOL curve, for the explicit examples (the 5,065-lamport vector of s.16.1). */
const FRESH = curveState({
  virtualQuote: 30_000_000_000n as Lamports,
  virtualToken: 1_073_000_000_000_000n as TokenUnits,
  realToken: 793_100_000_000_000n as TokenUnits,
  complete: false,
});

const P = (f: FeeParts): [bigint, bigint, bigint] => [BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)];
const sellOf = (r: RefSell): RefSell => ({ gross: r.gross, fee: r.fee, net: r.net });
const buyOf = (r: RefBuy): RefBuy => ({ out: r.out, fee: r.fee, spent: r.spent });
const refCurveSellOf = (s: CurveState, t: bigint, f: FeeParts): RefSell => {
  const [, pr, cr] = P(f);
  return refCurveSell(s.virtualQuote, s.virtualToken, t, pr, cr);
};
const refCurveBuyOf = (s: CurveState, b: bigint, f: FeeParts): RefBuy => {
  const [, pr, cr] = P(f);
  return refCurveBuyExactQuoteIn(s.virtualQuote, s.virtualToken, s.realToken, b, pr, cr);
};

/** A sell no better for the bot than the chain's: no more net, no less fee. */
function sellNoBetter(got: RefSell, chain: RefSell): void {
  assert.ok(got.net <= chain.net, `net ${got.net} above the chain's ${chain.net} (bot-favourable)`);
  assert.ok(got.fee >= chain.fee, `fee ${got.fee} below the chain's ${chain.fee} (bot-favourable)`);
}
/** A buy no better for the bot than the chain's: no more tokens, no less fee, no smaller debit. */
function buyNoBetter(got: RefBuy, chain: RefBuy): void {
  assert.ok(got.out <= chain.out, `out ${got.out} above the chain's ${chain.out} (bot-favourable)`);
  assert.ok(got.fee >= chain.fee, `fee ${got.fee} below the chain's ${chain.fee} (bot-favourable)`);
  assert.ok(got.spent >= chain.spent, `spent ${got.spent} below the chain's ${chain.spent} (bot-favourable)`);
}

// ---------------------------------------------------------------- equal to the reference

describe('the exact venue math equals the reference of the chain rules, field by field (s.16.1 proof 1b)', () => {
  it('partFees is three separate ceilings, never one ceiling over the summed rate', () => {
    fc.assert(
      fc.property(amount, swapFee, (a, f) => {
        assert.equal(partFees(a, f), refPartFees(a, ...P(f)));
      }),
    );
  });

  it('curveSellExact equals refCurveSell (gross floored, protocol and creator ceilings, fee capped at the gross)', () => {
    fc.assert(
      fc.property(curveSale, curveFee, ([s, t], f) => {
        assert.deepEqual(sellOf(curveSellExact(s, t as TokenUnits, f)), refCurveSellOf(s, t, f));
      }),
    );
  });

  it('curveBuyExactQuoteIn equals refCurveBuyExactQuoteIn (the two "- 1"s, the summed ceilings, the realToken cap)', () => {
    fc.assert(
      fc.property(curve, amount, curveFee, (s, b, f) => {
        assert.deepEqual(buyOf(curveBuyExactQuoteIn(s, b as Lamports, f)), refCurveBuyOf(s, b, f));
      }),
      { examples: [[FRESH, 5_065n, toFee([0, 95, 30])], [FRESH, 5_065n, toFee([0, 96, 30])], [FRESH, 3n, toFee([0, 95, 30])]] },
    );
  });

  it('swapSellExact equals refSwapSell (the fee taken from the OUTPUT, three ceilings, capped at the gross)', () => {
    fc.assert(
      fc.property(poolSale, swapFee, ([q, base, b], f) => {
        assert.deepEqual(sellOf(swapSellExact(q, base, b, f)), refSwapSell(q, base, b, ...P(f)));
      }),
    );
  });

  it('swapBuyExactQuoteIn equals refSwapBuyExactQuoteIn (the excess adjustment, the "- 1", spent = net + fee)', () => {
    fc.assert(
      fc.property(pool, amount, swapFee, ([q, base], b, f) => {
        assert.deepEqual(buyOf(swapBuyExactQuoteIn(q, base, b, f)), refSwapBuyExactQuoteIn(q, base, b, ...P(f)));
      }),
    );
  });
});

// ---------------------------------------------------------------- never better for the bot

describe('the exact venue math is never better for the bot than the chain rules (invariant 8)', () => {
  it('a curve sell never pays more net, or takes less fee, than the chain', () => {
    fc.assert(
      fc.property(curveSale, curveFee, ([s, t], f) => {
        sellNoBetter(curveSellExact(s, t as TokenUnits, f), refCurveSellOf(s, t, f));
      }),
    );
  });

  it('a curve exact-in buy never gives more tokens, a lower fee or a smaller debit than the chain', () => {
    fc.assert(
      fc.property(curve, amount, curveFee, (s, b, f) => {
        buyNoBetter(curveBuyExactQuoteIn(s, b as Lamports, f), refCurveBuyOf(s, b, f));
      }),
    );
  });

  it('a PumpSwap sell never pays more net, or takes less fee, than the chain', () => {
    fc.assert(
      fc.property(poolSale, swapFee, ([q, base, b], f) => {
        sellNoBetter(swapSellExact(q, base, b, f), refSwapSell(q, base, b, ...P(f)));
      }),
    );
  });

  it('a PumpSwap exact-in buy never gives more tokens, a lower fee or a smaller debit than the chain', () => {
    fc.assert(
      fc.property(pool, amount, swapFee, ([q, base], b, f) => {
        buyNoBetter(swapBuyExactQuoteIn(q, base, b, f), refSwapBuyExactQuoteIn(q, base, b, ...P(f)));
      }),
    );
  });
});

// ---------------------------------------------------------------- what the rules refuse

describe('inputs outside the rules are refused with AmountError, never priced', () => {
  const outside = fc.oneof(fc.bigInt({ min: U64_MAX + 1n, max: 1n << 80n }), fc.bigInt({ min: -(1n << 64n), max: -1n }));

  it('an amount above u64 or below 0 is refused by all five functions', () => {
    fc.assert(
      fc.property(curve, pool, outside, curveFee, swapFee, (s, [q, base], a, cf, sf) => {
        assert.throws(() => partFees(a, sf), AmountError);
        assert.throws(() => curveSellExact(s, a as TokenUnits, cf), AmountError);
        assert.throws(() => curveBuyExactQuoteIn(s, a as Lamports, cf), AmountError);
        assert.throws(() => swapSellExact(q, base, a, sf), AmountError);
        assert.throws(() => swapBuyExactQuoteIn(q, base, a, sf), AmountError);
      }),
    );
  });

  it('a PumpSwap reserve of 0, below 0 or above u64 is refused', () => {
    const bad = fc.oneof(fc.constant(0n), outside);
    fc.assert(
      fc.property(reserve, bad, amount, swapFee, (good, r, a, f) => {
        assert.throws(() => swapSellExact(r, good, a, f), AmountError);
        assert.throws(() => swapSellExact(good, r, a, f), AmountError);
        assert.throws(() => swapBuyExactQuoteIn(r, good, a, f), AmountError);
        assert.throws(() => swapBuyExactQuoteIn(good, r, a, f), AmountError);
      }),
    );
  });

  it('parts whose total passes 9,999, and any lp part on a curve, are refused', () => {
    const whole = fc.integer({ min: 0, max: 10_000 });
    const over = fc.tuple(whole, whole, whole).filter(([lp, pr, cr]) => lp + pr + cr > 9_999);
    fc.assert(
      fc.property(curve, pool, amount, over, fc.integer({ min: 1, max: 9_999 }), (s, [q, base], a, parts, lp) => {
        const f = toFee(parts);
        assert.throws(() => partFees(a, f), AmountError);
        assert.throws(() => swapSellExact(q, base, a, f), AmountError);
        assert.throws(() => swapBuyExactQuoteIn(q, base, a, f), AmountError);
        const withLp = toFee([lp, 0, 0]);
        assert.throws(() => curveSellExact(s, a as TokenUnits, withLp), AmountError);
        assert.throws(() => curveBuyExactQuoteIn(s, a as Lamports, withLp), AmountError);
      }),
    );
  });
});
