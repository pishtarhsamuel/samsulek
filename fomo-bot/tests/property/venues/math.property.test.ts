// Property-based tests of venue invariants on the chain's exact rules (TEST_PLAN.md s.4; PHASE3_DESIGN s.16.1): the
// venue never loses (k never falls on what the pool or curve receives), each output is the largest that keeps k after
// the venue's rounding, the curve caps at the real tokens, a round trip never makes money even with every fee left in
// the venue, a sell at doubled fee parts never nets more, and the slippage floor. Equality with the reference of the
// chain's rules is in math-exact.property.test.ts. cpAmountIn's inverse and impactBpsCeil's properties went with
// those functions (s.16.1). NOT asserted, because the chain's rules do not have them: an exact-in buy is not monotone
// in a fee part (s.16.1 reason 1: 5,065 lamports buy more at 0/96/30 than at 0/95/30) nor in a tiny budget (2 lamports
// buy 35,766 units of a fresh curve, 3 buy none); a sell's net can fall by 1 or 2 when several ceilings step at once.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { bps, type Lamports, type TokenUnits } from '../../../src/core/units.ts';
import {
  curveBuyExactQuoteIn,
  curveSellExact,
  curveState,
  minOut,
  swapBuyExactQuoteIn,
  swapSellExact,
  type CurveState,
  type FeeParts,
} from '../../../src/venues/math.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const U64_MAX = (1n << 64n) - 1n;
const HALF = (1n << 63n) - 1n; // a reserve plus an amount, each at most this, stays inside u64 for the round trip

const reserveUpTo = (max: bigint): fc.Arbitrary<bigint> => fc.oneof(fc.bigInt({ min: 1n, max }), fc.bigInt({ min: 1n, max: 1_000n }));
const amountUpTo = (max: bigint): fc.Arbitrary<bigint> =>
  fc.oneof({ weight: 3, arbitrary: fc.bigInt({ min: 0n, max: 400_000n }) }, { weight: 1, arbitrary: fc.bigInt({ min: 0n, max }) });
const reserve = reserveUpTo(U64_MAX);
const amount = amountUpTo(U64_MAX);

type Parts = readonly [number, number, number];
const fee = ([lp, pr, cr]: Parts): FeeParts => ({ lpBps: bps(lp), protocolBps: bps(pr), creatorBps: bps(cr) });
/** Parts whose total stays at most maxTotal: the live sets, or random ones with any part 0. */
const partsUpTo = (maxTotal: number, lp: boolean): fc.Arbitrary<Parts> => {
  const one = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: maxTotal }));
  const live: readonly Parts[] = lp ? [[2, 93, 30], [20, 5, 95], [20, 5, 30], [20, 5, 5], [25, 5, 0]] : [[0, 95, 30], [0, 195, 30]];
  const random = fc
    .tuple(lp ? one : fc.constant(0), one, one)
    .filter(([a, b, c]) => a + b + c <= maxTotal)
    .map((t): Parts => t);
  return fc.oneof(fc.constantFrom(...live), random);
};
const swapFee = partsUpTo(9_999, true).map(fee);
const curveFee = partsUpTo(9_999, false).map(fee);

const curveUpTo = (max: bigint): fc.Arbitrary<CurveState> =>
  fc.tuple(reserveUpTo(max), reserveUpTo(max)).chain(([vq, vt]) =>
    fc
      .oneof(fc.bigInt({ min: 0n, max: vt }), fc.bigInt({ min: 0n, max: vt < 1_000_000n ? vt : 1_000_000n }), fc.constant(vt))
      .map((real) => curveState({ virtualQuote: vq as Lamports, virtualToken: vt as TokenUnits, realToken: real as TokenUnits, complete: false })),
  );
const curve = curveUpTo(U64_MAX);

describe('the venue never loses: k never falls, and each output is the largest that keeps it', () => {
  it('a PumpSwap sell keeps k even if the whole gross leaves the pool; one lamport more would break it; 0 <= net <= gross', () => {
    fc.assert(
      fc.property(reserve, reserve, amount, swapFee, (q, base, b, f) => {
        const r = swapSellExact(q, base, b, f);
        assert.ok((base + b) * (q - r.gross) >= q * base, 'k fell');
        assert.ok((base + b) * (q - r.gross - 1n) < q * base, 'the gross is rounded down further than the floor');
        assert.ok(r.fee >= 0n && r.net >= 0n && r.net <= r.gross && r.gross - r.fee === r.net, 'gross = fee + net, net >= 0');
      }),
    );
  });

  it('a PumpSwap exact-in buy keeps k on what the pool receives (spent - fee, after the "- 1"), never empties the base, never debits above the budget', () => {
    fc.assert(
      fc.property(reserve, reserve, amount, swapFee, (q, base, budget, f) => {
        const r = swapBuyExactQuoteIn(q, base, budget, f);
        assert.ok(r.spent <= budget, 'debited more than the budget');
        assert.ok(r.out < base, 'emptied the base reserve');
        if (r.out > 0n) {
          const intoPool = r.spent - r.fee;
          assert.ok((q + intoPool - 1n) * (base - r.out) >= q * base, 'k fell');
        }
      }),
    );
  });

  it('a curve sell keeps k on the virtual reserves even if the whole gross leaves; one lamport more would break it', () => {
    fc.assert(
      fc.property(curve, amount, curveFee, (s, t, f) => {
        const r = curveSellExact(s, t as TokenUnits, f);
        assert.ok((s.virtualToken + t) * (s.virtualQuote - r.gross) >= s.virtualQuote * s.virtualToken, 'k fell');
        assert.ok((s.virtualToken + t) * (s.virtualQuote - r.gross - 1n) < s.virtualQuote * s.virtualToken, 'gross below the floor');
        assert.ok(r.net >= 0n && r.net <= r.gross && r.gross - r.fee === r.net, 'gross = fee + net, net >= 0');
      }),
    );
  });

  it('a curve exact-in buy spends the whole budget, is capped at the real tokens, keeps k after the "- 1", and is otherwise the largest that does', () => {
    fc.assert(
      fc.property(curve, amount, curveFee, (s, budget, f) => {
        const r = curveBuyExactQuoteIn(s, budget as Lamports, f);
        const k = s.virtualQuote * s.virtualToken;
        assert.equal(r.spent, budget, 'the curve spends the whole budget');
        assert.ok(r.out <= s.realToken, 'took more than the real tokens left');
        const c = r.spent - r.fee; // what the curve receives
        if (r.out > 0n) {
          assert.ok((s.virtualQuote + c - 1n) * (s.virtualToken - r.out) >= k, 'k fell');
        }
        if (c > 1n && r.out < s.realToken) {
          assert.ok((s.virtualQuote + c - 1n) * (s.virtualToken - r.out - 1n) < k, 'below the largest output that keeps k');
        }
      }),
    );
  });

  it('a larger sale never has a smaller gross; its net falls by at most 2 (two or three ceilings stepping at once)', () => {
    const below = fc.oneof(fc.bigInt({ min: 0n, max: 400_000n }), fc.bigInt({ min: 0n, max: U64_MAX - 1n }));
    fc.assert(
      fc.property(reserve, reserve, below, swapFee, curve, curveFee, (q, base, a, sf, s, cf) => {
        const [x, y] = [swapSellExact(q, base, a, sf), swapSellExact(q, base, a + 1n, sf)];
        assert.ok(y.gross >= x.gross && y.net + 2n >= x.net, 'PumpSwap');
        const [u, v] = [curveSellExact(s, a as TokenUnits, cf), curveSellExact(s, (a + 1n) as TokenUnits, cf)];
        assert.ok(v.gross >= u.gross && v.net + 2n >= u.net, 'curve');
      }),
    );
  });

  it('a sell at doubled fee parts never nets more, nor pays less fee (the 2x shadow sell is pessimistic before its hold)', () => {
    const half = (lp: boolean): fc.Arbitrary<Parts> => partsUpTo(4_999, lp); // doubled, the total stays at most 9,998
    const twice = ([a, b, c]: Parts): FeeParts => fee([2 * a, 2 * b, 2 * c]);
    fc.assert(
      fc.property(reserve, reserve, amount, half(true), curve, half(false), (q, base, b, sp, s, cp) => {
        const [one, two] = [swapSellExact(q, base, b, fee(sp)), swapSellExact(q, base, b, twice(sp))];
        assert.ok(two.net <= one.net && two.fee >= one.fee, 'PumpSwap');
        const [c1, c2] = [curveSellExact(s, b as TokenUnits, fee(cp)), curveSellExact(s, b as TokenUnits, twice(cp))];
        assert.ok(c2.net <= c1.net && c2.fee >= c1.fee, 'curve');
      }),
    );
  });
});

describe('a round trip never makes money, even with every fee left in the venue', () => {
  it('a curve buy then selling the tokens back nets at most the budget (the curve credited with the whole budget)', () => {
    fc.assert(
      fc.property(curveUpTo(HALF), amountUpTo(HALF), curveFee, (s, budget, f) => {
        const bought = curveBuyExactQuoteIn(s, budget as Lamports, f);
        const after = curveState({
          virtualQuote: (s.virtualQuote + bought.spent) as Lamports,
          virtualToken: (s.virtualToken - bought.out) as TokenUnits,
          realToken: (s.realToken - bought.out) as TokenUnits,
          complete: false,
        });
        assert.ok(curveSellExact(after, bought.out as TokenUnits, f).net <= budget);
      }),
    );
  });

  it('a PumpSwap buy then selling the tokens back nets at most what was spent (the pool credited with all of it)', () => {
    fc.assert(
      fc.property(reserveUpTo(HALF), reserve, amountUpTo(HALF), swapFee, (q, base, budget, f) => {
        const bought = swapBuyExactQuoteIn(q, base, budget, f);
        const back = swapSellExact(q + bought.spent, base - bought.out, bought.out, f);
        assert.ok(back.net <= bought.spent && bought.spent <= budget);
      }),
    );
  });
});

describe('slippage floor', () => {
  it('minOut is the floor of the slippage cap', () => {
    fc.assert(
      fc.property(amount, fc.integer({ min: 0, max: 10_000 }), (expected, b) => {
        const floor = minOut(expected, bps(b));
        assert.ok(floor * 10_000n <= expected * BigInt(10_000 - b));
        assert.ok(expected * BigInt(10_000 - b) < (floor + 1n) * 10_000n);
      }),
    );
  });
});
