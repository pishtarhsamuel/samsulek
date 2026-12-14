// safety/cost.ts, step 3e-1: RISK_POLICY s.5's cost rule in bigint lamports, and poolMinTrade (PHASE3_DESIGN s.18.1's
// cost block, s.18.7 as amended on 2026-12-14 with `keptRentLamports` as an input (commit 90cc63e), s.18.12 P46 to
// P50, C93, C97, and s.18.13's 3e-1 row). Written from the design text before the code exists (D14); the expected
// numbers are worked by hand (each comment shows the arithmetic) or come from cost-ref.ts, the test-only reference of
// s.18.7 that imports nothing from src/. Fake pricers answer exactly what a test needs, so each s.5 item is pinned on
// its own; the oracle pricer (cost-fixtures.ts: the fill's statement at 1x, no haircut, no competition) prices the
// real-parameter cases. The production pricer, paper-model's exactQuote, is held to that oracle and to exactOut in
// tests/unit/execution/paper-model-quote.test.ts and tests/unit/safety/cost-agreement.test.ts (C98).
// Each test names the planted bug it aims at (P: ...), as the 3e-1 row lists them.
//
// Readings of points the text leaves open, each named where it is tested (cost-ref.ts states the same):
// - R1, the steps run in order and the first that fails answers: step 1's bad-input, then step 2's kept-rent-unknown
//   (or bad-input for a kept rent that is not null and not a u64), then step 3's no-quote;
// - R2, a throwing read of an input (a getter, a proxy) is a bad input of its step (s.18.1: no export throws);
// - R3, costAt does not judge the read itself (step 1 does not list it): the pricer does, and a read it refuses or
//   throws on is no-quote;
// - R4, "an answer that is not two u64 bigints" applies to both answers: each an object whose `out` and `venueFee` are
//   bigints from 0 to 2^64 - 1 (the sell's venueFee included, though the cost never uses it); fb equal to s is a quote;
// - R5, poolCost's read: a `quoteReserve` that cannot be read as a u64 bigint is bad-input; maxSize is then only a
//   bigint (the text gives no M without a reserve);
// - R6, poolCost answers pool-too-small when M < floor, before any costAt, whatever the inputs (the text's order);
//   whether atMax is still computed there is left open and not tested;
// - R7, the sell is only asked after a buy that gave tokens: when the buy has no answer, one pricer call;
// - R8, smallestPassing ends on any input: with a floor of 0 or below the text's doubling never grows (2 x 0 = 0), so
//   the code must guard it; any answer is accepted that is null or a size that passed;
// - R9, smallestPassing returns only what its type says (a bigint or null): bounds that are not bigints, a predicate
//   that is no function or that throws give null or a size that passed, never a throw; a predicate answer other than
//   exactly `true` (1, 'yes', an object) is a fail (settled by the main session after the planted-bug run: stricter);
// - R10, a total above 2^64 - 1 (only with a size or a kept rent near 2^64): the parts are Lamports and the text does
//   not say what costAt answers when their sum leaves the u64 range, so either the exact sums (an ok result that
//   cannot pass) or bad-input is accepted, never a throw; poolCost's atMax and why at such an M follow (cost-ref.ts).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import type { Overlay, PoolRead } from '../../../src/execution/paper-model.ts';
import * as costFile from '../../../src/safety/cost.ts';
import {
  COST_RULES,
  costAt,
  legAttemptLamports,
  poolCost,
  roundTrip,
  smallestPassing,
  type CostAt,
  type CostInputs,
  type CostParts,
  type PoolCost,
  type Pricer,
} from '../../../src/safety/cost.ts';
import { throwingAt, throwingProxy } from './holder-fixtures.ts';
import {
  ACCUMULATOR_RENT_NOW,
  CHECKED_ORACLE,
  COMPLETE_CURVE,
  DEEP_POOL,
  FRESH_CURVE,
  L,
  LATE_CURVE,
  MID_CURVE,
  ORACLE_PRICER,
  P120,
  RENT_165,
  RENT_165_NOW,
  RENT_170,
  RENT_170_NOW,
  SOL,
  fixedPricer,
  fp,
  inputs,
  poolRead,
  recordingPricer,
  show,
} from './cost-fixtures.ts';
import { REF, U64_MAX, refCostAt, refPoolCost, type RefCost } from './cost-ref.ts';

// ---------------------------------------------------------------- the types (s.18.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
interface ContractPricer {
  exactQuote(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay): { out: bigint; venueFee: bigint } | 'curve-complete' | 'bad-reserves';
}
interface ContractInputs {
  pFailBps: number;
  costRuleBps: number;
  tokenAccountRent: Lamports;
  pricer: Pricer;
  keptRentLamports: Lamports | null;
}
interface ContractParts {
  venueLoss: Lamports;
  slippage: Lamports;
  network: Lamports;
  rentShare: Lamports;
  keptRent: Lamports;
  total: Lamports;
}
type ContractCostAt = { ok: true; costBps: number; passes: boolean; parts: CostParts } | { ok: false; why: 'no-quote' | 'kept-rent-unknown' | 'bad-input' };
interface ContractPoolCost {
  poolMinTrade: Lamports | null;
  atMin: number | null;
  atMax: number | null;
  maxSize: Lamports;
  why: 'none-passes' | 'no-quote' | 'kept-rent-unknown' | 'pool-too-small' | 'bad-input' | null;
}
const TYPE_PINS = [
  true satisfies Same<Pricer, ContractPricer>,
  true satisfies Same<CostInputs, ContractInputs>,
  true satisfies Same<CostParts, ContractParts>,
  true satisfies Same<CostAt, ContractCostAt>,
  true satisfies Same<PoolCost, ContractPoolCost>,
  true satisfies Same<ReturnType<typeof costAt>, CostAt>,
  true satisfies Same<ReturnType<typeof poolCost>, PoolCost>,
  true satisfies Same<ReturnType<typeof roundTrip>, { tokens: TokenUnits; buyVenueFee: Lamports; net: Lamports } | 'no-quote'>,
  true satisfies Same<ReturnType<typeof smallestPassing>, bigint | null>,
  true satisfies Same<ReturnType<typeof legAttemptLamports>, Lamports>,
];

// ---------------------------------------------------------------- helpers

const S10 = L(10_000_000n);
const S60 = L(60_000_000n);

/** costAt on a read the fake pricer ignores (DEEP_POOL), with the given pricer and inputs. */
const fakeCost = (s: bigint, pricer: Pricer, o: Partial<CostInputs> = {}): CostAt => costAt(DEEP_POOL, s as Lamports, inputs({ pricer, ...o }));

/** A pricer whose round trip of size s returns n(s): the buy gives s tokens at no fee, the sell nets n(t). */
const netOf = (n: (s: bigint) => bigint | 'bad-reserves'): Pricer =>
  recordingPricer((side, amount) => {
    if (side === 'buy') {
      return { out: amount, venueFee: 0n };
    }
    const net = n(amount);
    return net === 'bad-reserves' ? net : { out: net, venueFee: 0n };
  }).pricer;

/** An ok result's parts, or the test fails. */
function partsOf(r: CostAt): CostParts {
  assert.ok(r.ok, `an ok cost, got ${show(r)}`);
  return r.parts;
}

function costBpsOf(r: CostAt): number {
  assert.ok(r.ok, `an ok cost, got ${show(r)}`);
  return r.costBps;
}

function frozenDeep(r: unknown): void {
  assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), `a frozen result, got ${show(r)}`);
  const parts = (r as { parts?: unknown }).parts;
  if (parts !== undefined) {
    assert.ok(Object.isFrozen(parts), 'its parts frozen');
  }
}

const failed = (why: 'no-quote' | 'kept-rent-unknown' | 'bad-input'): CostAt => ({ ok: false, why });

/** A result equal to `want`, frozen. */
function same(r: unknown, want: unknown, what = ''): void {
  assert.deepEqual(r, want, what);
  frozenDeep(r);
}

/** The reference's cost as costAt's shape (a plain object, to compare with deepEqual). */
const asCost = (r: RefCost): unknown => (r.ok ? { ok: true, costBps: r.costBps, passes: r.passes, parts: { ...r.parts } } : { ok: false, why: r.why });

describe('safety/cost.ts: exactly what it exports, and COST_RULES (s.18.1)', () => {
  it('COST_RULES, legAttemptLamports, roundTrip, costAt, smallestPassing and poolCost, and nothing else at run time (P50: the pricing is injected, never copied)', () => {
    assert.deepEqual(Object.keys(costFile).sort(), ['COST_RULES', 'costAt', 'legAttemptLamports', 'poolCost', 'roundTrip', 'smallestPassing']);
    assert.ok(TYPE_PINS.every((x) => x));
  });

  it('COST_RULES: s.18.1\'s numbers exactly, frozen through: 1% slippage a leg, 10% of the rent, 5,000 a signature, one signature, no extra sells, no moonbag rent, no Jupiter fee', () => {
    assert.deepEqual(COST_RULES, {
      slippageBpsPerLeg: 100,
      rentShareBps: 1_000,
      baseFeePerSignature: 5_000n,
      signaturesPerLeg: 1,
      keptRentLamports: { 'pump-curve': null, pumpswap: null },
      partialSells: 0,
      moonbagRentLamports: 0n,
      jupiterFeeBps: 0,
    });
    assert.ok(Object.isFrozen(COST_RULES) && Object.isFrozen(COST_RULES.keptRentLamports));
  });

  it('C93: the kept rent is unknown (null) on both venues until U36 is recorded, so every size of every pool fails kept-rent-unknown when a caller passes COST_RULES\' value (P: null read as 0)', () => {
    assert.equal(COST_RULES.keptRentLamports['pump-curve'], null);
    assert.equal(COST_RULES.keptRentLamports.pumpswap, null);
    for (const [read, venue] of [[DEEP_POOL, 'pumpswap'], [MID_CURVE, 'pump-curve']] as const) {
      const i = inputs({ keptRentLamports: COST_RULES.keptRentLamports[venue] });
      for (const s of [1n, REF.floor, 23_456_789n, REF.position, 10n * SOL]) {
        same(costAt(read, L(s), i), failed('kept-rent-unknown'), `${venue} at ${s}`);
      }
      same(poolCost(read, i), { poolMinTrade: null, atMin: null, atMax: null, maxSize: REF.position, why: 'kept-rent-unknown' }, venue);
    }
  });
});

describe('legAttemptLamports: one attempt\'s network cost a leg at the hard caps (s.18.7 step 5)', () => {
  it('70,000 for a buy and 130,000 for a sell: 5,000 x 1 signature + ceil(300,000 x the leg\'s CU price / 10^6) + the largest tip 5,000 (P: the exit CU price on the buy, the 1,000 tip)', () => {
    assert.equal(legAttemptLamports('buy'), 70_000n);
    assert.equal(legAttemptLamports('sell'), 130_000n);
    const largestTip = HARD_CAPS.tipLamports.reduce((a, b) => (b > a ? b : a), 0n);
    const attempt = (price: bigint): bigint => COST_RULES.baseFeePerSignature * BigInt(COST_RULES.signaturesPerLeg) + (BigInt(HARD_CAPS.cuLimit) * price + 999_999n) / 1_000_000n + largestTip;
    assert.deepEqual([attempt(HARD_CAPS.cuPriceMicroLamports), attempt(HARD_CAPS.exitCuPriceMicroLamports)], [70_000n, 130_000n], 'today\'s HARD_CAPS give these');
  });

  it('the reference\'s restated HARD numbers are config/caps.ts\'s (so a change of a cap shows here first)', () => {
    assert.deepEqual(
      [REF.floor, REF.position, REF.poolShareBps, REF.pFailMinBps, REF.ruleMaxBps, REF.cuLimit, REF.buyCuPrice, REF.sellCuPrice],
      [HARD_CAPS.minTradeFloorLamports, HARD_CAPS.positionLamports, BigInt(HARD_CAPS.poolShareBps), HARD_CAPS.paperPFailMinBps, HARD_CAPS.costRuleBps, BigInt(HARD_CAPS.cuLimit), HARD_CAPS.cuPriceMicroLamports, HARD_CAPS.exitCuPriceMicroLamports],
    );
    assert.equal(REF.largestTip, HARD_CAPS.tipLamports.reduce((a, b) => (b > a ? b : a), 0n));
  });

  it('never throws on a side that is neither (s.18.1: no export throws; its value there is not given)', () => {
    for (const side of ['close', '', null, undefined, 1, {}] as unknown[]) {
      assert.doesNotThrow(() => legAttemptLamports(side as 'buy'));
    }
  });
});

describe('costAt, RISK_POLICY s.5 item by item (s.18.7 steps 3 to 8), every rounding against us', () => {
  it('one size with every part pinned: venue loss 300,000 + slippage 200,000 + network 250,000 + rent share 151,384 + kept rent 0 = 901,384, 902 bps, fails at 500', () => {
    // s 0.01 SOL; the buy gets 777,000,000 tokens for a fee of 123,457; the sell nets 9,700,000. p 0 is raised to
    // 2,000: network ceil(70,000 x 10,000 / 8,000) + ceil(130,000 x 10,000 / 8,000) = 87,500 + 162,500. Slippage
    // ceil(10^7 x 100 / 10^4) x 2 legs on s. Rent share ceil(1,513,840 x 1,000 / 10^4). costBps ceil(9,013.84 x 10^9 /
    // 10^7) = ceil(901.384) = 902
    const { pricer } = fixedPricer({ out: 777_000_000n, venueFee: 123_457n }, { out: 9_700_000n, venueFee: 121_000n });
    same(fakeCost(S10, pricer, { pFailBps: 0 }), {
      ok: true,
      costBps: 902,
      passes: false,
      parts: { venueLoss: 300_000n, slippage: 200_000n, network: 250_000n, rentShare: 151_384n, keptRent: 0n, total: 901_384n },
    });
  });

  it('network: p raised to the HARD floor 2,000 (0, 1,999, 2,000 give 250,000), used as given above it (2,001: 87,511 + 162,521; 5,000: 400,000; 9,999: 2,000,000,000) (P: p not raised, x (1 + p) for / (1 - p), floor)', () => {
    // 2,001: ceil(7 x 10^8 / 7,999) = 87,511 (87,510.94), ceil(1.3 x 10^9 / 7,999) = 162,521 (162,520.32). 5,000:
    // 140,000 + 260,000. 9,999: 70,000 x 10,000 + 130,000 x 10,000. x (1 + p) at 2,000 would give 84,000 + 156,000
    const at = (p: number): bigint => partsOf(fakeCost(S10, netOf((s) => s), { pFailBps: p })).network;
    assert.deepEqual([0, 1, 1_999, 2_000].map(at), [250_000n, 250_000n, 250_000n, 250_000n]);
    assert.equal(at(2_001), 250_032n);
    assert.equal(at(5_000), 400_000n);
    assert.equal(at(9_999), 2_000_000_000n);
  });

  it('slippage: ceil(s x 100 / 10,000) on each of the two legs, both on s, never on the sell\'s net (P: one leg, on n, floor)', () => {
    const at = (s: bigint, n: (x: bigint) => bigint): bigint => partsOf(fakeCost(s, netOf(n))).slippage;
    assert.equal(at(10_000_000n, (s) => s), 200_000n);
    assert.equal(at(10_000_000n, (s) => s / 2n), 200_000n, 'the sell\'s allowance is on s, not on its net of 5,000,000 (that would be 150,000)');
    assert.equal(at(10_000_001n, (s) => s), 200_002n, 'ceil(100,000.01) = 100,001 a leg');
    assert.equal(at(60_000_000n, (s) => s), 1_200_000n);
    assert.equal(at(1n, (s) => s), 2n, 'ceil(0.01) = 1 a leg');
    assert.equal(at(99n, (s) => s), 2n);
    assert.equal(at(101n, (s) => s), 4n);
  });

  it('rent share: ceil(rent x 1,000 / 10,000): 170 B 151,384, 165 B 148,844, one lamport more rounds up (P: floor, the whole rent)', () => {
    const at = (rent: bigint): bigint => partsOf(fakeCost(S10, netOf((s) => s), { tokenAccountRent: L(rent) })).rentShare;
    assert.equal(at(RENT_170), 151_384n);
    assert.equal(at(RENT_165), 148_844n);
    assert.equal(at(1_513_841n), 151_385n);
    assert.deepEqual([0n, 1n, 10n, 11n].map(at), [0n, 1n, 1n, 2n]);
    // s.18.14's figures at today's rent: 767,350 at 170 B gives 76,735; 754,475 at 165 B gives ceil(75,447.5) = 75,448
    assert.equal(at(RENT_170_NOW), 76_735n);
    assert.equal(at(RENT_165_NOW), 75_448n);
  });

  it('kept rent: added in full to the total, the amount the input names (P: dropped, taken at 10%)', () => {
    // the first test's size with a kept rent of 2,039,280: total 901,384 + 2,039,280 = 2,940,664, ceil(2,940.664) = 2,941
    // bps; at 10% it would be 1,105,312 and 1,106
    const { pricer } = fixedPricer({ out: 777_000_000n, venueFee: 123_457n }, { out: 9_700_000n, venueFee: 121_000n });
    same(fakeCost(S10, pricer, { keptRentLamports: L(2_039_280n) }), {
      ok: true,
      costBps: 2_941,
      passes: false,
      parts: { venueLoss: 300_000n, slippage: 200_000n, network: 250_000n, rentShare: 151_384n, keptRent: 2_039_280n, total: 2_940_664n },
    });
    assert.equal(partsOf(fakeCost(S10, netOf((s) => s), { keptRentLamports: L(1n) })).total, partsOf(fakeCost(S10, netOf((s) => s))).total + 1n);
    // the largest kept rent whose total stays a u64: the fixed 601,384 at 0.01 SOL plus 2^64 - 1 - 601,384 is 2^64 - 1
    const edge = partsOf(fakeCost(S10, netOf((s) => s), { keptRentLamports: L(U64_MAX - 601_384n) }));
    assert.deepEqual([edge.keptRent, edge.total], [U64_MAX - 601_384n, U64_MAX]);
  });

  it('R10: a total above 2^64 - 1 (a kept rent or a size near 2^64) is the exact sums or bad-input, and never a throw', () => {
    // the text gives the parts as Lamports and does not say what happens when their sum leaves the u64 range
    for (const r of [fakeCost(S10, netOf((s) => s), { keptRentLamports: L(U64_MAX) }), fakeCost(U64_MAX, netOf(() => 0n))]) {
      if (r.ok) {
        assert.equal(r.parts.total, r.parts.venueLoss + r.parts.slippage + r.parts.network + r.parts.rentShare + r.parts.keptRent);
        assert.ok(r.parts.total > U64_MAX && !r.passes);
        frozenDeep(r);
      } else {
        same(r, failed('bad-input'));
      }
    }
  });

  it('every ceiling at once: s 10,000,001, p 2,001, rent 1,513,841, kept rent 7, venue loss 123,456: total 724,882, 725 bps (P: costBps rounded down)', () => {
    // 123,456 + 200,002 + (87,511 + 162,521) + 151,385 + 7 = 724,882; 10,000 x 724,882 / 10,000,001 = 724.88...: 725
    const r = fakeCost(10_000_001n, netOf((s) => s - 123_456n), { pFailBps: 2_001, tokenAccountRent: L(1_513_841n), keptRentLamports: L(7n) });
    same(r, { ok: true, costBps: 725, passes: false, parts: { venueLoss: 123_456n, slippage: 200_002n, network: 250_032n, rentShare: 151_385n, keptRent: 7n, total: 724_882n } });
  });

  it('costBps exact when it divides: 3,000,000 on 0.06 SOL is 500, not 501 (P: ceil as floor + 1)', () => {
    // 0.06 SOL: slippage 1,200,000 + network 250,000 + rent share 151,384 = 1,601,384 fixed; a venue loss of 1,398,616
    // makes 3,000,000, i.e. 10,000 x 3,000,000 / 60,000,000 = 500 exactly
    same(fakeCost(S60, netOf((s) => s - 1_398_616n)), {
      ok: true,
      costBps: 500,
      passes: true,
      parts: { venueLoss: 1_398_616n, slippage: 1_200_000n, network: 250_000n, rentShare: 151_384n, keptRent: 0n, total: 3_000_000n },
    });
  });

  it('venue loss is max(0, s - n): a sell that nets more than s, or exactly s, costs no venue loss (P: a negative venue loss)', () => {
    assert.equal(partsOf(fakeCost(S10, netOf((s) => s + 5n))).venueLoss, 0n);
    assert.equal(partsOf(fakeCost(S10, netOf((s) => s + 5n))).total, 200_000n + 250_000n + 151_384n);
    assert.equal(partsOf(fakeCost(S10, netOf((s) => s))).venueLoss, 0n);
    assert.equal(partsOf(fakeCost(S10, netOf((s) => s - 1n))).venueLoss, 1n);
    assert.equal(partsOf(fakeCost(S10, netOf(() => 0n))).venueLoss, 10_000_000n, 'a sell that nets nothing loses all of s');
  });

  it('passes = costBps <= min(costRuleBps, HARD 500): at the rule passes, one above fails; a tunable above 500 is held to 500; a lower tunable is used (P: `<`, a tunable above 500 used, the tunable ignored)', () => {
    // 0.06 SOL (fixed 1,601,384): net 58,601,384 gives 500 bps, 58,601,383 gives 501, 58,607,384 gives 499
    const at = (n: bigint, rule: number): CostAt => fakeCost(S60, netOf(() => n), { costRuleBps: rule });
    assert.deepEqual([costBpsOf(at(58_601_384n, 500)), costBpsOf(at(58_601_383n, 500)), costBpsOf(at(58_607_384n, 500))], [500, 501, 499]);
    const passes = (n: bigint, rule: number): boolean => {
      const r = at(n, rule);
      assert.ok(r.ok);
      return r.passes;
    };
    assert.equal(passes(58_601_384n, 500), true, '500 at a rule of 500');
    assert.equal(passes(58_601_383n, 500), false, '501 at a rule of 500');
    assert.equal(passes(58_601_383n, 600), false, 'a tunable of 600 is held to HARD 500');
    assert.equal(passes(58_601_384n, 600), true);
    assert.equal(passes(58_601_384n, 499), false, '500 at a rule of 499');
    assert.equal(passes(58_607_384n, 499), true, '499 at a rule of 499');
    // a tunable of 300 at 1 SOL (fixed 20,000,000 + 250,000 + 151,384 = 20,401,384): net 990,401,384 is 300 bps, one less 301
    const sol = (n: bigint, rule: number): CostAt => fakeCost(L(SOL), netOf(() => n), { costRuleBps: rule });
    assert.deepEqual([costBpsOf(sol(990_401_384n, 300)), costBpsOf(sol(990_401_383n, 300))], [300, 301]);
    assert.equal((sol(990_401_384n, 300) as { passes: boolean }).passes, true);
    assert.equal((sol(990_401_383n, 300) as { passes: boolean }).passes, false);
    // a rule of 0 or below: an integer, so a valid input, and nothing passes (costBps is at least 1 here)
    for (const rule of [0, -1]) {
      const r = at(60_000_000n, rule);
      assert.ok(r.ok && !r.passes, `rule ${rule}`);
    }
  });

  it('total is the sum of the five parts, and the parts and the result are frozen', () => {
    const p = partsOf(fakeCost(23_456_789n, netOf((s) => s - 77_777n), { pFailBps: 3_333, tokenAccountRent: L(1_234_567n), keptRentLamports: L(4_321n) }));
    assert.equal(p.total, p.venueLoss + p.slippage + p.network + p.rentShare + p.keptRent);
    frozenDeep(fakeCost(S10, netOf((s) => s)));
  });
});

describe('costAt\'s input checks: bad-input (step 1) and the kept rent (step 2)', () => {
  const base = (): CostInputs => inputs({ pricer: netOf((s) => s) });
  const withField = (field: string, value: unknown): unknown => ({ ...base(), [field]: value });
  const run = (i: unknown, s: unknown = S10, read: unknown = DEEP_POOL): CostAt => costAt(read as PoolRead, s as Lamports, i as CostInputs);

  it('s a u64 above 0: 0, -1, 2^64, a number, a string, null and undefined are bad-input; 1 and 2^64 - 1 are not', () => {
    for (const s of [0n, -1n, U64_MAX + 1n, 10_000_000, '10000000', null, undefined, {}]) {
      // costAt itself, not `run`: run's default would replace an undefined size
      same(costAt(DEEP_POOL, s as Lamports, base()), failed('bad-input'), show(s));
    }
    assert.equal(run(base(), 1n).ok, true);
    // 2^64 - 1 with a sell that nets it all back: venue loss 0, so the total stays a u64 (R10 is the other case)
    const top = run(inputs({ pricer: fixedPricer({ out: 1n, venueFee: 0n }, { out: U64_MAX, venueFee: 0n }).pricer }), U64_MAX);
    assert.equal(partsOf(top).venueLoss, 0n);
    assert.equal(partsOf(top).slippage, 2n * ((U64_MAX + 99n) / 100n));
  });

  it('pFailBps an integer from 0 to 9,999; costRuleBps any integer; the rent a u64; the pricer an object whose exactQuote is a function', () => {
    const bad: readonly (readonly [string, unknown])[] = [
      ['pFailBps', -1],
      ['pFailBps', 10_000],
      ['pFailBps', 2_000.5],
      ['pFailBps', Number.NaN],
      ['pFailBps', Number.POSITIVE_INFINITY],
      ['pFailBps', '2000'],
      ['pFailBps', 2_000n],
      ['pFailBps', null],
      ['pFailBps', undefined],
      ['costRuleBps', 500.5],
      ['costRuleBps', Number.NaN],
      ['costRuleBps', Number.POSITIVE_INFINITY],
      ['costRuleBps', Number.NEGATIVE_INFINITY],
      ['costRuleBps', '500'],
      ['costRuleBps', 500n],
      ['costRuleBps', null],
      ['costRuleBps', undefined],
      ['tokenAccountRent', -1n],
      ['tokenAccountRent', U64_MAX + 1n],
      ['tokenAccountRent', 1_513_840],
      ['tokenAccountRent', '1513840'],
      ['tokenAccountRent', null],
      ['tokenAccountRent', undefined],
      ['pricer', null],
      ['pricer', undefined],
      ['pricer', {}],
      ['pricer', { exactQuote: 1 }],
      ['pricer', { exactQuote: 'exactQuote' }],
      ['pricer', { exactQuote: null }],
      ['pricer', 'pricer'],
      ['pricer', 7],
    ];
    for (const [field, value] of bad) {
      same(run(withField(field, value)), failed('bad-input'), `${field} = ${show(value)}`);
    }
    // the valid edges are not bad-input
    for (const [field, value] of [['pFailBps', 0], ['pFailBps', 9_999], ['costRuleBps', -1], ['costRuleBps', 0], ['costRuleBps', 10_000], ['tokenAccountRent', 0n], ['tokenAccountRent', U64_MAX]] as const) {
      assert.equal(run(withField(field, value)).ok, true, `${field} = ${show(value)}`);
    }
  });

  it('the inputs themselves not an object (null, undefined, a number, a string), or read through a throwing getter or proxy: bad-input (R2)', () => {
    for (const i of [null, undefined, 1, 'inputs', true]) {
      same(run(i), failed('bad-input'), show(i));
    }
    for (const field of ['pFailBps', 'costRuleBps', 'tokenAccountRent', 'pricer', 'keptRentLamports']) {
      same(run(throwingAt(base(), field)), failed('bad-input'), `a throwing ${field}`);
    }
    same(run(throwingProxy({ ...base() })), failed('bad-input'), 'a throwing proxy');
    same(run({ ...base(), pricer: throwingProxy({ exactQuote: () => 'bad-reserves' }) }), failed('bad-input'), 'a pricer that throws when its exactQuote is read');
    same(run({ ...base(), pricer: throwingAt({ exactQuote: () => 'bad-reserves' }, 'exactQuote') }), failed('bad-input'), 'a throwing exactQuote getter');
  });

  it('kept rent (step 2): null is kept-rent-unknown; not null and not a u64 is bad-input; 0 and 2^64 - 1 - 601,384 are amounts (the amendment of 2026-12-14; 2^64 - 1 is R10)', () => {
    same(run(withField('keptRentLamports', null)), failed('kept-rent-unknown'));
    for (const v of [-1n, U64_MAX + 1n, 0, 2_039_280, '0', undefined, {}, false]) {
      same(run(withField('keptRentLamports', v)), failed('bad-input'), show(v));
    }
    const { keptRentLamports: _dropped, ...missing } = base();
    same(run(missing), failed('bad-input'), 'a missing kept rent is undefined: bad-input, not unknown');
    assert.equal(run(withField('keptRentLamports', 0n)).ok, true);
    // the largest kept rent whose total stays a u64 (601,384 of fixed costs at 0.01 SOL); 2^64 - 1 itself is R10's case
    assert.equal(run(withField('keptRentLamports', U64_MAX - 601_384n)).ok, true);
  });

  it('R1, the order of the steps: a bad step-1 input wins over an unknown kept rent; an unknown kept rent wins over a pricer that would give no quote; a bad kept rent too', () => {
    const throwing = recordingPricer(() => {
      throw new Error('no quote');
    }).pricer;
    same(run({ ...base(), keptRentLamports: null }, 0n), failed('bad-input'));
    same(run({ ...base(), keptRentLamports: null, pFailBps: 10_000 }), failed('bad-input'));
    same(run({ ...base(), keptRentLamports: null, pricer: {} }), failed('bad-input'));
    same(run({ ...base(), keptRentLamports: null, pricer: throwing }), failed('kept-rent-unknown'));
    same(run({ ...base(), keptRentLamports: -1n, pricer: throwing }), failed('bad-input'));
    same(run({ ...base(), pricer: throwing }), failed('no-quote'));
  });

  it('R3: costAt judges the read only through the pricer: a read the pricer refuses or throws on is no-quote', () => {
    for (const read of [null, undefined, 'read', {}, COMPLETE_CURVE]) {
      // costAt itself, not `run`: run's default would replace an undefined read
      same(costAt(read as PoolRead, S10, { ...base(), pricer: CHECKED_ORACLE }), failed('no-quote'), show(read));
    }
    same(run({ ...base(), pricer: ORACLE_PRICER }, S10, COMPLETE_CURVE), failed('no-quote'), 'a complete curve: curve-complete');
  });
});

describe('no-quote (step 3): no buy or no sell, t = 0, fb above s, an answer that is not two u64 bigints, or a pricer that throws', () => {
  const GOOD_BUY = Object.freeze({ out: 777_000_000n, venueFee: 123_457n });
  const GOOD_SELL = Object.freeze({ out: 9_700_000n, venueFee: 121_000n });
  const hostileGetter = (): unknown =>
    Object.defineProperty({ venueFee: 1n }, 'out', {
      enumerable: true,
      get(): never {
        throw new Error('a hostile getter');
      },
    });
  const NOT_A_PAIR: readonly unknown[] = [
    'curve-complete',
    'bad-reserves',
    'other',
    '',
    null,
    undefined,
    0n,
    5n,
    {},
    { out: 5n },
    { venueFee: 1n },
    { out: 5, venueFee: 1n },
    { out: 5n, venueFee: 1 },
    { out: -1n, venueFee: 0n },
    { out: U64_MAX + 1n, venueFee: 0n },
    { out: 5n, venueFee: -1n },
    { out: 5n, venueFee: U64_MAX + 1n },
    [5n, 1n],
    Promise.resolve({ out: 5n, venueFee: 1n }),
  ];

  it('the buy answers anything but two u64 bigints (a string, a curve-complete or bad-reserves, a number, a missing field, a negative or a 2^64, a promise, a throwing getter or proxy): no-quote (P: a non-bigint taken)', () => {
    for (const answer of [...NOT_A_PAIR, hostileGetter(), throwingProxy({ out: 5n, venueFee: 1n })]) {
      same(fakeCost(S10, fixedPricer(answer, GOOD_SELL).pricer), failed('no-quote'), `buy ${show(answer)}`);
    }
  });

  it('R4: the sell answers anything but two u64 bigints, its venueFee included: no-quote', () => {
    for (const answer of [...NOT_A_PAIR, hostileGetter(), throwingProxy({ out: 5n, venueFee: 1n })]) {
      same(fakeCost(S10, fixedPricer(GOOD_BUY, answer).pricer), failed('no-quote'), `sell ${show(answer)}`);
    }
  });

  it('a pricer that throws on the buy or on the sell, an Error or anything else: no-quote, never a throw (P: the throw escapes)', () => {
    const thrown: readonly unknown[] = [new Error('boom'), new TypeError('boom'), 'boom', null, undefined, 42];
    for (const value of thrown) {
      const onBuy = recordingPricer(() => {
        throw value;
      });
      same(fakeCost(S10, onBuy.pricer), failed('no-quote'), `buy throws ${show(value)}`);
      const onSell = recordingPricer((side) => {
        if (side === 'buy') {
          return GOOD_BUY;
        }
        throw value;
      });
      same(fakeCost(S10, onSell.pricer), failed('no-quote'), `sell throws ${show(value)}`);
    }
  });

  it('t = 0 (the buy gets no token) is no-quote (P: priced as a total loss)', () => {
    same(fakeCost(S10, fixedPricer({ out: 0n, venueFee: 10_000n }, GOOD_SELL).pricer), failed('no-quote'));
    same(fakeCost(S10, fixedPricer({ out: 0n, venueFee: 0n }, { out: 0n, venueFee: 0n }).pricer), failed('no-quote'));
  });

  it('fb above s is no-quote; fb equal to s is a quote (R4: "above" is strict), its overlay adding nothing (P: fb above s taken)', () => {
    same(fakeCost(S10, fixedPricer({ out: 777_000_000n, venueFee: 10_000_001n }, GOOD_SELL).pricer), failed('no-quote'));
    const at = recordingPricer((side) => (side === 'buy' ? { out: 777_000_000n, venueFee: 10_000_000n } : GOOD_SELL));
    assert.equal(fakeCost(S10, at.pricer).ok, true);
    assert.deepEqual(at.calls[1]?.overlayFields, { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 777_000_000n, tokensAdded: 0n });
  });

  it('a complete curve or bad reserves from the oracle\'s fill is no-quote', () => {
    same(costAt(COMPLETE_CURVE, S10, inputs()), failed('no-quote'));
    // a pool read with no tokens passes checkedRead but has an empty side: the pricing says bad-reserves: no-quote
    same(costAt({ ...DEEP_POOL, tokenReserve: 0n } as unknown as PoolRead, S10, inputs({ pricer: CHECKED_ORACLE })), failed('no-quote'));
  });
});

describe('roundTrip: our own buy in the exit quote (s.18.7 step 3; P46), asked through the injected pricer (P50)', () => {
  it('two calls, in order, with exactly these arguments: the buy of s at the zero overlay; the sell of t at {s - fb, 0, t, 0}, both on the read as given (P: the sell on the unmoved read, quoteAdded = s)', () => {
    const rec = fixedPricer({ out: 777_000_000n, venueFee: 123_457n }, { out: 9_700_000n, venueFee: 121_000n });
    const r = roundTrip(DEEP_POOL, S10, rec.pricer);
    same(r, { tokens: 777_000_000n, buyVenueFee: 123_457n, net: 9_700_000n });
    assert.equal(rec.calls.length, 2);
    const [buy, sell] = rec.calls;
    assert.ok(buy !== undefined && sell !== undefined);
    assert.deepEqual([buy.side, buy.amount, buy.args], ['buy', 10_000_000n, 4]);
    assert.equal(buy.read, DEEP_POOL, 'the read itself, not a copy');
    assert.deepEqual(buy.overlayFields, { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });
    assert.deepEqual([sell.side, sell.amount, sell.args], ['sell', 777_000_000n, 4]);
    assert.equal(sell.read, DEEP_POOL);
    assert.deepEqual(sell.overlayFields, { quoteAdded: 9_876_543n, quoteRemoved: 0n, tokensRemoved: 777_000_000n, tokensAdded: 0n });
  });

  it('costAt asks the pricer the same two questions (its venue loss is s - the sell\'s net)', () => {
    const rec = fixedPricer({ out: 5_000n, venueFee: 1n }, { out: 9_000_000n, venueFee: 3n });
    assert.equal(partsOf(costAt(MID_CURVE, S10, inputs({ pricer: rec.pricer }))).venueLoss, 1_000_000n);
    assert.deepEqual(
      rec.calls.map((c) => [c.side, c.amount, c.read === MID_CURVE, c.overlayFields]),
      [
        ['buy', 10_000_000n, true, { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n }],
        ['sell', 5_000n, true, { quoteAdded: 9_999_999n, quoteRemoved: 0n, tokensRemoved: 5_000n, tokensAdded: 0n }],
      ],
    );
  });

  it('every no-quote case of step 3 is \'no-quote\' from roundTrip too; R7: a buy without an answer is the only call', () => {
    for (const buy of ['curve-complete', 'bad-reserves', null, { out: 5n }, { out: 0n, venueFee: 0n }, { out: 5n, venueFee: 10_000_001n }]) {
      const rec = fixedPricer(buy, { out: 1n, venueFee: 0n });
      assert.equal(roundTrip(DEEP_POOL, S10, rec.pricer), 'no-quote', show(buy));
      if (typeof buy === 'string' || buy === null || !('venueFee' in buy)) {
        assert.equal(rec.calls.length, 1, `no sell after ${show(buy)}`);
      }
    }
    for (const sell of ['curve-complete', 'bad-reserves', null, { out: 5n }, { out: -1n, venueFee: 0n }]) {
      assert.equal(roundTrip(DEEP_POOL, S10, fixedPricer({ out: 5n, venueFee: 0n }, sell).pricer), 'no-quote', show(sell));
    }
    for (const pricer of [null, undefined, {}, { exactQuote: 1 }, throwingProxy({})] as unknown[]) {
      assert.equal(roundTrip(DEEP_POOL, S10, pricer as Pricer), 'no-quote', show(pricer));
    }
  });

  it('a size of 0, below 0 or above 2^64 - 1 is no-quote without asking the pricer, even one that would answer tokens (main session, after the planted-bug run)', () => {
    for (const s of [0n, -1n, U64_MAX + 1n]) {
      const rec = fixedPricer({ out: 1_000n, venueFee: 0n }, { out: 1n, venueFee: 0n });
      assert.equal(roundTrip(DEEP_POOL, s as Lamports, rec.pricer), 'no-quote', show(s));
      assert.equal(rec.calls.length, 0, `no call for ${show(s)}`);
    }
  });

  it('with the oracle: the reference\'s round trip (the fill\'s statement, nothing of src/execution/)', () => {
    for (const [read, s] of [[DEEP_POOL, S10], [MID_CURVE, S60], [LATE_CURVE, L(23_456_789n)], [FRESH_CURVE, S10]] as const) {
      const r = roundTrip(read, s, ORACLE_PRICER);
      const want = refCostAt(read, s, inputs());
      assert.ok(want.ok && typeof r === 'object');
      assert.equal(s - r.net > 0n ? s - r.net : 0n, want.parts.venueLoss);
    }
  });
});

describe('poolCost: poolMinTrade between the HARD floor and M (s.18.7; P48, C71)', () => {
  /** Passes exactly from `a` up: the buy gives s tokens free; the sell nets t from a, half of t below (5,000 bps lost). */
  const stepAt = (a: bigint): Pricer => netOf((t) => (t >= a ? t : t / 2n));
  /** The cost of the passing branch at s with rent 0 and kept rent 0: ceil(10,000 x (2 ceil(s / 100) + 250,000) / s). */
  const passBps = (s: bigint): number => Number((10_000n * (2n * ((s + 99n) / 100n) + 250_000n) + s - 1n) / s);
  const stepInputs = (a: bigint, o: Partial<CostInputs> = {}): CostInputs => inputs({ pricer: stepAt(a), tokenAccountRent: L(0n), ...o });

  it('M = min(HARD 60,000,000, floor(2 x quoteReserve x HARD 50 / 10,000)), from quoteReserve: 6 SOL 60,000,000; 100 SOL capped at 60,000,000; 5,999,999,999 gives 59,999,999; 1,999,999,999 gives 19,999,999 (P: ceil, the tunable share)', () => {
    for (const [q, m] of [[6n * SOL, 60_000_000n], [100n * SOL, 60_000_000n], [5_999_999_999n, 59_999_999n], [1_999_999_999n, 19_999_999n], [SOL, 10_000_000n], [1_234_567_890n, 12_345_678n]] as const) {
      assert.equal(poolCost(poolRead({ q }), stepInputs(REF.floor)).maxSize, m, `quoteReserve ${q}`);
    }
    assert.equal(passBps(10_000_000n), 450, 'the step pricer passes at the floor');
  });

  it('never effectiveQuote (C71): a 100 SOL pool that can pay out only 1.999999999 SOL has M 19,999,999; one that can pay 0.999999999 SOL is pool-too-small (P: effectiveQuote)', () => {
    assert.equal(poolCost(poolRead({ q: 100n * SOL, quoteReserve: 1_999_999_999n }), stepInputs(REF.floor)).maxSize, 19_999_999n);
    // R6: atMax is left open on pool-too-small, so it is not compared
    const { atMax: _open, ...small } = poolCost(poolRead({ q: 100n * SOL, quoteReserve: 999_999_999n }), stepInputs(REF.floor));
    assert.deepEqual(small, { poolMinTrade: null, atMin: null, maxSize: 9_999_999n, why: 'pool-too-small' });
    // on a curve quoteReserve is its real SOL: a fresh curve (0 real SOL) has M 0, one with 10 SOL raised M 60,000,000
    assert.equal(poolCost(FRESH_CURVE, stepInputs(REF.floor)).why, 'pool-too-small');
    assert.equal(poolCost(FRESH_CURVE, stepInputs(REF.floor)).maxSize, 0n);
    assert.equal(poolCost(MID_CURVE, stepInputs(REF.floor)).maxSize, 60_000_000n);
  });

  it('pool-too-small exactly when M < floor: 0.999999999 SOL (M 9,999,999) is; 1 SOL (M = floor) is not and can trade the floor (R6: before any costAt, whatever the inputs)', () => {
    const small = poolCost(poolRead({ q: 999_999_999n }), stepInputs(REF.floor));
    assert.deepEqual([small.poolMinTrade, small.atMin, small.maxSize, small.why], [null, null, 9_999_999n, 'pool-too-small']);
    frozenDeep(small);
    same(poolCost(poolRead({ q: SOL }), stepInputs(REF.floor)), { poolMinTrade: 10_000_000n, atMin: 450, atMax: 450, maxSize: 10_000_000n, why: null });
    // R6: the order of the text, M first; bad inputs or an unknown kept rent on a small pool are still pool-too-small
    for (const i of [inputs({ keptRentLamports: null }), { ...inputs(), pFailBps: 10_000 }, null] as unknown[]) {
      assert.equal(poolCost(poolRead({ q: 999_999_999n }), i as CostInputs).why, 'pool-too-small', show(i));
    }
  });

  it('poolMinTrade is the smallest passing size on an up-set, atMin its costBps, atMax the costBps at M, why null (P: atMin at the floor or at M)', () => {
    for (const a of [10_000_000n, 15_000_000n, 23_456_789n, 40_000_001n, 59_999_999n, 60_000_000n]) {
      same(poolCost(DEEP_POOL, stepInputs(a)), { poolMinTrade: a, atMin: passBps(a), atMax: passBps(60_000_000n), maxSize: 60_000_000n, why: null }, `from ${a}`);
    }
    assert.deepEqual([passBps(23_456_789n), passBps(60_000_000n)], [307, 242], 'by hand: ceil(10^4 x 719,136 / 23,456,789) = 307; ceil(10^4 x 1,450,000 / 6 x 10^7) = 242');
  });

  it('none-passes: nothing in [floor, M] passes; atMax is still the failing costBps at M (not null: costAt was ok there)', () => {
    // from M + 1: at M the sell nets half, 5,000 bps + 241.67: ceil(10^4 x (30,000,000 + 1,450,000) / 6 x 10^7) = 5,242
    same(poolCost(DEEP_POOL, stepInputs(60_000_001n)), { poolMinTrade: null, atMin: null, atMax: 5_242, maxSize: 60_000_000n, why: 'none-passes' });
  });

  it('the search stops at M: a 1.5 SOL pool (M 15,000,000) whose sizes pass only from 16,712,160 is none-passes, never a minimum above M (P: the search capped at HARD positionLamports, not M)', () => {
    // oracle pricer, 0.30% a side: 15,000,000 costs 528 bps, 16,000,000 511, 16,712,160 500 (passes), 20,000,000 461
    const small = poolRead({ q: 1_500_000_000n });
    same(poolCost(small, inputs()), { poolMinTrade: null, atMin: null, atMax: 528, maxSize: 15_000_000n, why: 'none-passes' });
    const above = costAt(small, L(20_000_000n), inputs());
    assert.ok(above.ok && above.passes, 'a size above M would pass: only M keeps it out');
  });

  it('a passing interval strictly between two failing doubling points (10, 20, 40, 60 million) is missed: none-passes, a false reject and never a false pass (P49)', () => {
    const window = netOf((t) => (t >= 25_000_000n && t <= 30_000_000n ? t : t / 2n));
    const r = poolCost(DEEP_POOL, inputs({ pricer: window, tokenAccountRent: L(0n) }));
    assert.deepEqual([r.poolMinTrade, r.why], [null, 'none-passes']);
    // a pass set [15M, 35M): the doubling point 20M passes, the search finds 15M; M fails, so atMax is a failing cost
    const band = netOf((t) => (t >= 15_000_000n && t < 35_000_000n ? t : t / 2n));
    same(poolCost(DEEP_POOL, inputs({ pricer: band, tokenAccountRent: L(0n) })), { poolMinTrade: 15_000_000n, atMin: passBps(15_000_000n), atMax: 5_242, maxSize: 60_000_000n, why: null });
  });

  it('the why of costAt at M when it is not ok: no-quote at M (though lower sizes are quoted and fail), kept-rent-unknown, bad-input; atMax null then', () => {
    const noTop = netOf((t) => (t === 60_000_000n ? 'bad-reserves' : t / 2n));
    same(poolCost(DEEP_POOL, inputs({ pricer: noTop })), { poolMinTrade: null, atMin: null, atMax: null, maxSize: 60_000_000n, why: 'no-quote' });
    const none = netOf(() => 'bad-reserves');
    same(poolCost(DEEP_POOL, inputs({ pricer: none })), { poolMinTrade: null, atMin: null, atMax: null, maxSize: 60_000_000n, why: 'no-quote' });
    same(poolCost(DEEP_POOL, inputs({ keptRentLamports: null })), { poolMinTrade: null, atMin: null, atMax: null, maxSize: 60_000_000n, why: 'kept-rent-unknown' });
    for (const i of [{ ...inputs(), pFailBps: 10_000 }, { ...inputs(), pricer: {} }, { ...inputs(), keptRentLamports: -1n }, null, throwingProxy({ ...inputs() })] as unknown[]) {
      same(poolCost(DEEP_POOL, i as CostInputs), { poolMinTrade: null, atMin: null, atMax: null, maxSize: 60_000_000n, why: 'bad-input' }, show(i));
    }
  });

  it('a minimum with no quote at M: poolMinTrade found, atMax null, why null (null exactly with a minimum)', () => {
    const lowOnly = netOf((t) => (t >= 50_000_000n ? 'bad-reserves' : t));
    same(poolCost(DEEP_POOL, inputs({ pricer: lowOnly, tokenAccountRent: L(0n) })), { poolMinTrade: 10_000_000n, atMin: 450, atMax: null, maxSize: 60_000_000n, why: null });
  });

  it('R5: a read whose quoteReserve cannot be read as a u64 bigint is bad-input (null, a throwing getter, a proxy, a number, -1, 2^64)', () => {
    const reads: unknown[] = [null, undefined, 'read', {}, throwingAt({ ...DEEP_POOL }, 'quoteReserve'), throwingProxy({ ...DEEP_POOL }), { ...DEEP_POOL, quoteReserve: 6_000_000_000 }, { ...DEEP_POOL, quoteReserve: -1n }, { ...DEEP_POOL, quoteReserve: U64_MAX + 1n }];
    for (const read of reads) {
      const r = poolCost(read as PoolRead, inputs());
      assert.deepEqual([r.poolMinTrade, r.atMin, r.atMax, r.why], [null, null, null, 'bad-input'], show(read));
      assert.equal(typeof r.maxSize, 'bigint', 'maxSize is Lamports by type; its value is not given here');
      frozenDeep(r);
    }
  });

  it('asks the pricer at most 62 times on the real range: 29 search sizes (s.18.7) and costAt at poolMinTrade and at M, two calls each (P: a linear scan)', () => {
    for (const a of [10_000_000n, 20_000_001n, 40_000_001n, 59_999_999n, 60_000_001n]) {
      const rec = recordingPricer((side, amount) => (side === 'buy' ? { out: amount, venueFee: 0n } : { out: amount >= a ? amount : amount / 2n, venueFee: 0n }));
      poolCost(DEEP_POOL, inputs({ pricer: rec.pricer, tokenAccountRent: L(0n) }));
      assert.ok(rec.calls.length <= 62, `${rec.calls.length} pricer calls from ${a}`);
      const sizes = rec.calls.filter((c) => c.side === 'buy').map((c) => c.amount as bigint);
      assert.ok(sizes.every((s) => s >= REF.floor && s <= REF.position), 'every size asked lies in [floor, M]');
    }
  });

  it('every result frozen, and poolMinTrade non-null exactly when why is null', () => {
    for (const [read, i] of [[DEEP_POOL, stepInputs(23_456_789n)], [DEEP_POOL, stepInputs(60_000_001n)], [FRESH_CURVE, inputs()], [MID_CURVE, inputs({ keptRentLamports: null })]] as const) {
      const r = poolCost(read, i);
      frozenDeep(r);
      assert.equal(r.poolMinTrade === null, r.why !== null, show(r));
    }
  });
});

describe('the rule on real-parameter reads (oracle pricer): C97 pinned as a property of the rule, not a goal', () => {
  const pool = (read: PoolRead, i: CostInputs = inputs()): unknown => {
    const want = refPoolCost(read, (s) => refCostAt(read, s, i));
    return { ...want, atMax: want.atMax === 'open' ? (poolCost(read, i) as PoolCost).atMax : want.atMax };
  };

  it('a pump.fun curve at 1.25% a side: 10 SOL and 80 SOL raised fail at every size; at 0.06 SOL the cost is 514 bps (loss 1,481,483 + slippage 1,200,000 + network 250,000 + rent share 151,384); a fresh curve is pool-too-small', () => {
    same(costAt(MID_CURVE, S60, inputs()), {
      ok: true,
      costBps: 514,
      passes: false,
      parts: { venueLoss: 1_481_483n, slippage: 1_200_000n, network: 250_000n, rentShare: 151_384n, keptRent: 0n, total: 3_082_867n },
    });
    for (const read of [MID_CURVE, LATE_CURVE]) {
      for (const rent of [RENT_165, RENT_170]) {
        same(poolCost(read, inputs({ tokenAccountRent: rent })), { poolMinTrade: null, atMin: null, atMax: 514, maxSize: 60_000_000n, why: 'none-passes' });
      }
    }
    assert.equal(poolCost(FRESH_CURVE, inputs()).why, 'pool-too-small');
  });

  it('a deep PumpSwap pool at 0.30% a side passes from about 0.017 SOL: poolMinTrade 16,712,160 at 500 bps, 327 bps at 0.06 SOL (the reference\'s search)', () => {
    same(poolCost(DEEP_POOL, inputs()), { poolMinTrade: 16_712_160n, atMin: 500, atMax: 327, maxSize: 60_000_000n, why: null });
    assert.deepEqual(poolCost(DEEP_POOL, inputs()), pool(DEEP_POOL));
    // the costs near the threshold are not monotone (the slippage ceilings step by 2 every 100 lamports): a smaller size
    // passes too, below a failing one, and the search does not see it. A larger minimum trade is the stricter answer (P49)
    const near = costAt(DEEP_POOL, L(16_711_960n), inputs());
    assert.ok(near.ok && near.passes, 'a passing size below the minimum the search returns');
    const below = costAt(DEEP_POOL, L(16_712_159n), inputs());
    assert.ok(below.ok && !below.passes, 'the size just below the result fails');
  });

  it('a deep pool passes at 0.06 SOL while its fee a side is below about 1.16% (s.18.7): 1.15% and 1.17% pass, 1.18% and the live 1.20% tier do not', () => {
    for (const [f, min, top] of [[fp(20, 5, 90), 55_276_560n, 495], [fp(20, 5, 92), 58_421_240n, 499]] as const) {
      same(poolCost(poolRead({ q: 1_000n * SOL, near: [f] }), inputs()), { poolMinTrade: min, atMin: 500, atMax: top, maxSize: 60_000_000n, why: null }, show(f));
    }
    for (const [f, top] of [[fp(20, 5, 93), 501], [P120, 505]] as const) {
      same(poolCost(poolRead({ q: 1_000n * SOL, near: [f] }), inputs()), { poolMinTrade: null, atMin: null, atMax: top, maxSize: 60_000_000n, why: 'none-passes' }, show(f));
    }
  });

  it('s.18.14, at today\'s rent ((128 + bytes) x 2,575): curves still fail at 0.06 SOL by 2 bps (502); a deep 0.30% pool passes from 13,604,020, or 42,015,040 with the 137 B accumulator kept; 1.20% passes, 1.25% does not', () => {
    // a curve's round trip at 1.25% a side loses 1,481,483 at 0.06 SOL on every curve state below the caps (our buy is in
    // the exit quote, so the impact cancels): 1,481,483 + 1,200,000 + 250,000 + 75,448 (165 B) = 3,006,931, 501.2: 502
    for (const read of [MID_CURVE, LATE_CURVE]) {
      same(costAt(read, S60, inputs({ tokenAccountRent: RENT_165_NOW })), {
        ok: true,
        costBps: 502,
        passes: false,
        parts: { venueLoss: 1_481_483n, slippage: 1_200_000n, network: 250_000n, rentShare: 75_448n, keptRent: 0n, total: 3_006_931n },
      });
      for (const rent of [RENT_165_NOW, RENT_170_NOW]) {
        same(poolCost(read, inputs({ tokenAccountRent: rent })), { poolMinTrade: null, atMin: null, atMax: 502, maxSize: 60_000_000n, why: 'none-passes' });
      }
    }
    // how narrow the margin is: a rent of 685,170 (rent share 68,517) would make the total exactly 3,000,000, 500 bps, a
    // pass; 685,171 (68,518) fails at 501. A fact of the rule, not a goal: any such change is the owner's (s.18.7)
    const at = (rent: bigint): CostAt => costAt(MID_CURVE, S60, inputs({ tokenAccountRent: L(rent) }));
    assert.deepEqual([costBpsOf(at(685_170n)), (at(685_170n) as { passes: boolean }).passes], [500, true]);
    assert.deepEqual([costBpsOf(at(685_171n)), (at(685_171n) as { passes: boolean }).passes], [501, false]);
    // PumpSwap at 0.30% a side: "from about 0.0136 SOL with kept rent 0, or about 0.042 SOL with C93's 682,375"
    same(poolCost(DEEP_POOL, inputs({ tokenAccountRent: RENT_170_NOW })), { poolMinTrade: 13_604_020n, atMin: 500, atMax: 315, maxSize: 60_000_000n, why: null });
    same(poolCost(DEEP_POOL, inputs({ tokenAccountRent: RENT_170_NOW, keptRentLamports: ACCUMULATOR_RENT_NOW })), { poolMinTrade: 42_015_040n, atMin: 500, atMax: 429, maxSize: 60_000_000n, why: null });
    // the live tiers at 1,000 SOL: 1.20% (20/5/95) passes from 51,990,860; 1.25% (2/93/30) fails at 502
    same(poolCost(poolRead({ q: 1_000n * SOL, near: [P120] }), inputs({ tokenAccountRent: RENT_170_NOW })), { poolMinTrade: 51_990_860n, atMin: 500, atMax: 492, maxSize: 60_000_000n, why: null });
    same(poolCost(poolRead({ q: 1_000n * SOL, near: [fp(2, 93, 30)] }), inputs({ tokenAccountRent: RENT_170_NOW })), { poolMinTrade: null, atMin: null, atMax: 502, maxSize: 60_000_000n, why: 'none-passes' });
    for (const [read, i] of [[DEEP_POOL, inputs({ tokenAccountRent: RENT_170_NOW })], [MID_CURVE, inputs({ tokenAccountRent: RENT_165_NOW })], [DEEP_POOL, inputs({ tokenAccountRent: RENT_170_NOW, keptRentLamports: ACCUMULATOR_RENT_NOW })]] as const) {
      assert.deepEqual(poolCost(read, i), pool(read, i), 'the reference agrees');
    }
  });

  it('every case above equals the reference (cost-ref.ts on the oracle), at each size the search asks', () => {
    for (const read of [DEEP_POOL, MID_CURVE, LATE_CURVE, poolRead({ q: 30n * SOL, near: [fp(2, 93, 30)] }), poolRead({ q: 3n * SOL, near: [fp(20, 5, 5)] })]) {
      assert.deepEqual(poolCost(read, inputs()), pool(read), show(read.quoteReserve));
      for (const s of [1n, REF.floor, 33_333_333n, REF.position, 7n * SOL]) {
        assert.deepEqual(costAt(read, L(s), inputs()), asCost(refCostAt(read, s, inputs())), `${show(read.quoteReserve)} at ${s}`);
      }
    }
  });
});

describe('smallestPassing (s.18.7): the doubling and binary search by hand; the brute force is in the property file', () => {
  /** The function under test with every evaluated size recorded; stops a runaway search after 10,000 calls. */
  function traced(pass: (s: bigint) => boolean, floor: bigint, cap: bigint): { readonly result: bigint | null; readonly asked: bigint[] } {
    const asked: bigint[] = [];
    const result = smallestPassing(
      (s: bigint) => {
        asked.push(s);
        if (asked.length > 10_000) {
          throw new Error('a runaway search');
        }
        return pass(s);
      },
      floor,
      cap,
    );
    assert.ok(asked.length <= 10_000, 'the search ended');
    return { result, asked };
  }

  it('[10, 60] from 37: asks 10, 20, 40 (doubling), then 30, 35, 37, 36 (binary): 37 (P: returns lo, mid off by one)', () => {
    assert.deepEqual(traced((s) => s >= 37n, 10n, 60n), { result: 37n, asked: [10n, 20n, 40n, 30n, 35n, 37n, 36n] });
  });

  it('[10, 60] from 60: the last doubling point is clamped to the cap and tried: 60 (P: the cap never tried, the doubling not clamped)', () => {
    assert.deepEqual(traced((s) => s >= 60n, 10n, 60n), { result: 60n, asked: [10n, 20n, 40n, 60n, 50n, 55n, 57n, 58n, 59n] });
  });

  it('[10, 60] from 61: nothing passes; it stops at the cap after 10, 20, 40, 60: null (P: 80 asked)', () => {
    assert.deepEqual(traced((s) => s >= 61n, 10n, 60n), { result: null, asked: [10n, 20n, 40n, 60n] });
  });

  it('the floor passes: the floor, one call; floor = cap: that size or null; floor > cap: null without a call', () => {
    assert.deepEqual(traced(() => true, 10n, 60n), { result: 10n, asked: [10n] });
    assert.deepEqual(traced(() => true, 7n, 7n), { result: 7n, asked: [7n] });
    assert.deepEqual(traced(() => false, 7n, 7n), { result: null, asked: [7n] });
    assert.deepEqual(traced(() => true, 8n, 7n), { result: null, asked: [] });
  });

  it('the real range [10,000,000, 60,000,000]: exact from any threshold, at most 29 evaluations (P: a linear scan)', () => {
    for (const a of [10_000_000n, 10_000_001n, 20_000_000n, 20_000_001n, 33_333_333n, 40_000_001n, 59_999_999n, 60_000_000n]) {
      const t = traced((s) => s >= a, REF.floor, REF.position);
      assert.equal(t.result, a);
      assert.ok(t.asked.length <= 29, `${t.asked.length} evaluations from ${a}`);
    }
    assert.equal(traced((s) => s >= 60_000_001n, REF.floor, REF.position).result, null);
  });

  it('a non-monotone set: the result passes and the size below it fails; a passing size below a failing doubling point can be missed (stricter)', () => {
    // passes at 12 and from 45: doubling 10 f, 20 f, 40 f, 60 p; binary in (40, 60]: 45. The 12 is missed: a larger minimum
    const t = traced((s) => s === 12n || s >= 45n, 10n, 60n);
    assert.equal(t.result, 45n);
  });

  it('R9, settled: only an answer of exactly true passes; 1, \'yes\' or an object is a fail (stricter; main session, after the planted-bug run)', () => {
    for (const truthy of [1, 'yes', {}, [true]] as unknown[]) {
      assert.equal(smallestPassing(() => truthy as boolean, 10n, 60n), null, show(truthy));
      // truthy below 45, true from 45: the truthy sizes count as fails, so 45
      assert.equal(smallestPassing((s) => (s >= 45n ? true : (truthy as boolean)), 10n, 60n), 45n, show(truthy));
    }
  });
});

describe('never a throw, every result frozen (s.18.1); the property file runs these on random hostile input', () => {
  it('costAt, poolCost and roundTrip on hostile reads, sizes and inputs', () => {
    const hostile: unknown[] = [null, undefined, 0, '', 'x', [], {}, Symbol('s'), throwingProxy({}), throwingAt({ ...DEEP_POOL }, 'venue'), 10n];
    for (const h of hostile) {
      for (const call of [
        () => costAt(h as PoolRead, S10, inputs()),
        () => costAt(DEEP_POOL, h as Lamports, inputs()),
        () => costAt(DEEP_POOL, S10, h as CostInputs),
        () => costAt(h as PoolRead, h as Lamports, h as CostInputs),
        () => poolCost(h as PoolRead, inputs()),
        () => poolCost(DEEP_POOL, h as CostInputs),
        () => poolCost(h as PoolRead, h as CostInputs),
        () => roundTrip(h as PoolRead, S10, ORACLE_PRICER),
        () => roundTrip(DEEP_POOL, h as Lamports, ORACLE_PRICER),
        () => roundTrip(DEEP_POOL, S10, h as Pricer),
      ]) {
        let r: unknown;
        assert.doesNotThrow(() => {
          r = call();
        }, show(h));
        if (r !== 'no-quote') {
          frozenDeep(r);
        }
      }
    }
  });

  it('R9: smallestPassing on a throwing predicate, a predicate that is no function, or bounds that are no bigints: no throw, and never a size that did not pass', () => {
    const boom = (): boolean => {
      throw new Error('boom');
    };
    for (const [pass, floor, cap] of [[boom, 10n, 60n], [null, 10n, 60n], [1, 10n, 60n], [() => true, 10, 60n], [() => true, 10n, '60'], [() => true, null, null]] as const) {
      let r: unknown;
      assert.doesNotThrow(() => {
        r = smallestPassing(pass as unknown as (s: bigint) => boolean, floor as unknown as bigint, cap as unknown as bigint);
      });
      assert.ok(r === null || typeof r === 'bigint', show(r));
      if (pass === boom || pass === null || pass === 1) {
        assert.equal(r, null, 'nothing passed: no size');
      }
    }
  });

  it('R8: smallestPassing with a floor of 0 or below ends (the doubling of 0 never grows): a bounded number of calls, never a size that failed', () => {
    for (const floor of [0n, -1n, -5n]) {
      for (const a of [3n, 100n]) {
        let calls = 0;
        let r: bigint | null = null;
        assert.doesNotThrow(() => {
          r = smallestPassing(
            (s: bigint) => {
              calls += 1;
              if (calls > 1_000) {
                throw new Error('a runaway search');
              }
              return s >= a;
            },
            floor,
            60n,
          );
        });
        assert.ok(calls <= 1_000, `floor ${floor}: ${calls} calls`);
        assert.ok(r === null || (r as bigint) >= a, `floor ${floor}: ${String(r)}`);
      }
    }
  });
});
