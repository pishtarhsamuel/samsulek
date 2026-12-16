// Step 8d, part 1 (docs/ENGINE_DESIGN.md s.2 and s.3; s.10 row 8d; s.17's 8d conditions): the planner, pure. It
// turns the engine's own market facts and the size preview into an order plan; it reads nothing and decides
// nothing T1 does not check again. Every plan here is put through risk's real re-check (checkPlan) with a context
// these tests build themselves, apart from the planner (review U, risk 2). Written before
// src/execution/planner.ts. Every address below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { secretKinds } from '../../../src/core/redact.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps, type Lamports, type MicroLamportsPerCu, type TokenUnits } from '../../../src/core/units.ts';
import * as plannerFile from '../../../src/execution/planner.ts';
import { PlannerError, cuPriceFor, exitSize, planBuy, planExit, type BuyPlanInput, type ExitPlanInput } from '../../../src/execution/planner.ts';
import { canonicalPlan, validatePlan, type OrderPlan } from '../../../src/risk/plan.ts';
import { checkPlan, type PlanCaps, type PlanContext, type QuoteContext } from '../../../src/risk/recheck.ts';

const addr = (n: number): string => base58Of(new Uint8Array(32).fill(n));
const MINT = addr(7);
const POOL_ID = addr(9);
const WALLET = addr(4);
const ACCOUNT = addr(3);
const WSOL = 'So11111111111111111111111111111111111111112';
const POOL = Object.freeze({ id: POOL_ID, venue: 'pumpswap' as const, quoteMint: WSOL });
const QUOTE: QuoteContext = Object.freeze({ slot: 1_000n, feeBps: 30 as Bps, feeConfigSlot: 995n });
const CURRENT = 1_004n;

const CAPS: PlanCaps = Object.freeze({
  planFreshSlots: 20,
  buySlippageMaxBps: 300 as Bps,
  exitSlippageNormalBps: 500 as Bps,
  exitSlippageEmergencyBps: 1_000 as Bps,
  cuLimitMax: 300_000,
  cuPriceMaxBuy: microLamportsPerCu(200_000n),
  cuPriceMaxExit: microLamportsPerCu(400_000n),
  landingSpendBuyBps: 30 as Bps,
  landingSpendExitBps: 60 as Bps,
  allowedRoutes: Object.freeze(['direct' as const]),
  costRuleBps: 500 as Bps,
});

const BUY: BuyPlanInput = Object.freeze({
  orderId: `or_${'2'.repeat(32)}`,
  intentId: `en_${'a'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mint: MINT,
  pool: POOL,
  wallet: WALLET,
  tokenAccount: ACCOUNT,
  inAmount: lamports(50_000_000n),
  quote: QUOTE,
  quotedOut: 495_000_000_001n,
  slippageBps: 300 as Bps,
  caps: CAPS,
  p75: microLamportsPerCu(120_000n),
  rent: lamports(2_039_280n),
  attempts: 3,
});

const buy = (o: Partial<BuyPlanInput> = {}): BuyPlanInput => Object.freeze({ ...BUY, ...o });

const EXIT: ExitPlanInput = Object.freeze({
  orderId: `or_${'3'.repeat(32)}`,
  intentId: `ex_${'b'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mint: MINT,
  pool: POOL,
  wallet: WALLET,
  tokenAccount: ACCOUNT,
  status: 'open',
  sellable: tokenUnits(1_000_000n),
  ledgerTokens: tokenUnits(1_000_000n),
  chainTokens: tokenUnits(1_000_000n),
  fractionBps: 10_000 as Bps,
  urgency: 'normal',
  quote: QUOTE,
  quotedOut: 47_000_001n,
  caps: CAPS,
  p75: microLamportsPerCu(150_000n),
  costBasis: lamports(52_189_280n),
  attempts: 3,
});

const exit = (o: Partial<ExitPlanInput> = {}): ExitPlanInput => Object.freeze({ ...EXIT, ...o });

/** The buy context risk would build, made here apart from the planner: sized exactly at the plan's input. */
function buyContext(i: BuyPlanInput, o: Partial<PlanContext['buy'] & object> = {}): PlanContext {
  return {
    currentSlot: CURRENT,
    intentId: i.intentId,
    quote: i.quote,
    position: { id: i.positionId, mint: i.mint, mode: 'paper', status: 'opening' },
    wallet: WALLET,
    ownTokenAccount: ACCOUNT,
    wsolMint: WSOL,
    pool: POOL,
    ledgerTokens: tokenUnits(0n),
    chainTokens: tokenUnits(0n),
    simulatedCu: null,
    caps: CAPS,
    buy: {
      minInAmount: lamports(10_000_000n),
      sizedInAmount: i.inAmount,
      sizedAttemptFees: lamports(BigInt(i.attempts) * 70_000n),
      rentRequired: i.rent,
      attemptsAllowed: i.attempts,
      quotedOut: i.quotedOut,
      buyOrdersForPosition: 0,
      costBps: 450,
      ...o,
    },
    exit: null,
  };
}

function exitContext(i: ExitPlanInput, inFlight: TokenUnits = tokenUnits(0n)): PlanContext {
  return {
    currentSlot: CURRENT,
    intentId: i.intentId,
    quote: i.quote,
    position: { id: i.positionId, mint: i.mint, mode: 'paper', status: i.status },
    wallet: WALLET,
    ownTokenAccount: ACCOUNT,
    wsolMint: WSOL,
    pool: POOL,
    ledgerTokens: i.ledgerTokens,
    chainTokens: i.chainTokens,
    simulatedCu: null,
    caps: CAPS,
    buy: null,
    exit: {
      attemptsAllowed: i.attempts,
      urgency: i.urgency,
      costBasis: i.costBasis,
      quotedOut: i.quotedOut,
      inFlightSellTokens: inFlight,
      inFlightExits: 0,
      origin: { kind: 'automatic', budgetLeft: lamports(3_375_000n), automaticStopped: false, sellSimPassed: true },
    },
  };
}

function passes(plan: OrderPlan, context: PlanContext): void {
  const check = checkPlan(plan, context);
  assert.ok(check.ok, `refused: ${check.ok ? '' : check.problems.join(', ')}`);
}

function plannerError(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => e instanceof PlannerError && e.code === 'bad-input');
}

describe('the planner file: exactly what it exports', () => {
  it('the two planners, the exit size, the CU price rule and the error, and nothing else', () => {
    assert.deepEqual(Object.keys(plannerFile).sort(), ['PlannerError', 'cuPriceFor', 'exitSize', 'planBuy', 'planExit']);
  });
});

describe('planBuy: a paper buy plan from the engine\'s own market facts and the size preview', () => {
  it('builds exactly this plan, frozen and valid, and risk\'s re-check passes it', () => {
    const plan = planBuy(BUY);
    assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.tip));
    assert.deepEqual(validatePlan(plan), plan);
    assert.deepEqual({ ...plan, tip: { ...plan.tip } }, {
      orderId: BUY.orderId,
      intentId: BUY.intentId,
      positionId: BUY.positionId,
      mode: 'paper',
      kind: 'buy',
      urgency: 'normal',
      venue: 'pumpswap',
      route: 'direct',
      mint: MINT,
      pool: POOL_ID,
      tokenAccount: ACCOUNT,
      wallet: WALLET,
      inAmount: 50_000_000n,
      expectedOut: 495_000_000_001n,
      minOut: 480_150_000_001n, // ceil(495,000,000,001 x 9,700 / 10,000): a floor never rounds in the plan's favour
      slippageBps: 300,
      feeBps: 30,
      feeConfigSlot: 995n,
      cuLimit: 300_000,
      cuPrice: 120_000n,
      tip: { path: 'none', lamports: 0n },
      rentLamports: 2_039_280n,
      attempts: 3,
      closeAccountAfter: false,
      quoteSlot: 1_000n,
      lastValidBlockHeight: null,
    });
    passes(plan, buyContext(BUY));
  });

  it('the plan carries the quote\'s slot and fee config and the market\'s output, never anything of its own', () => {
    const q: QuoteContext = { slot: 1_002n, feeBps: 95 as Bps, feeConfigSlot: 1_001n };
    const plan = planBuy(buy({ quote: q, quotedOut: 7n, pool: { ...POOL, venue: 'pump-curve' } }));
    assert.deepEqual([plan.quoteSlot, plan.feeBps, plan.feeConfigSlot, plan.expectedOut, plan.venue], [1_002n, 95, 1_001n, 7n, 'pump-curve']);
    assert.equal(plan.minOut, 7n); // ceil(7 x 0.97) = 7
  });

  it('the slippage is the asked one, never above the cap or its hard value', () => {
    assert.equal(planBuy(buy({ slippageBps: 100 as Bps })).slippageBps, 100);
    assert.equal(planBuy(buy({ slippageBps: 900 as Bps })).slippageBps, 300);
    assert.equal(planBuy(buy({ slippageBps: 900 as Bps, caps: { ...CAPS, buySlippageMaxBps: 5_000 as Bps } })).slippageBps, HARD_CAPS.buySlippageBps);
  });

  it('attempts: min(allowed, 3) (review AG second re-check): a plan never asks four', () => {
    assert.equal(planBuy(buy({ attempts: 1 })).attempts, 1);
    assert.equal(planBuy(buy({ attempts: 3 })).attempts, 3);
    const many = buy({ attempts: 4 });
    assert.equal(planBuy(many).attempts, 3);
    passes(planBuy(many), buyContext(many));
  });

  it('the CU limit is the cap (paper has no simulation), never above 300,000', () => {
    assert.equal(planBuy(buy({ caps: { ...CAPS, cuLimitMax: 200_000 } })).cuLimit, 200_000);
    assert.equal(planBuy(buy({ caps: { ...CAPS, cuLimitMax: 1_400_000 } })).cuLimit, HARD_CAPS.cuLimit);
  });

  it('the CU price: p75, at most the cap and what the landing-spend cap leaves; unknown p75 bids the most allowed', () => {
    assert.equal(planBuy(buy({ p75: microLamportsPerCu(500_000n) })).cuPrice, 200_000n); // the cap
    assert.equal(planBuy(buy({ p75: null })).cuPrice, 200_000n);
    assert.equal(planBuy(buy({ p75: null, caps: { ...CAPS, cuPriceMaxBuy: microLamportsPerCu(900_000n) } })).cuPrice, HARD_CAPS.cuPriceMicroLamports);
    assert.equal(planExit(exit({ p75: null, urgency: 'emergency', caps: { ...CAPS, cuPriceMaxExit: microLamportsPerCu(900_000n) } }))?.cuPrice, HARD_CAPS.exitCuPriceMicroLamports);
    // 0.01 SOL: the landing cap is floor(10,000,000 x 30 / 10,000) = 30,000 lamports: at most 100,000 uL/CU on 300,000 CU
    const small = buy({ inAmount: lamports(10_000_000n), p75: microLamportsPerCu(150_000n) });
    assert.equal(planBuy(small).cuPrice, 100_000n);
    passes(planBuy(small), buyContext(small));
    const odd = buy({ inAmount: lamports(10_000_003n), p75: null, caps: { ...CAPS, cuLimitMax: 299_999 } });
    // floor(30,000 x 10^6 / 299,999) = 100,000 (100,000.33...): ceil(100,000 x 299,999 / 10^6) = 30,000, within the cap
    assert.equal(planBuy(odd).cuPrice, 100_000n);
    passes(planBuy(odd), buyContext(odd));
  });

  it('the rent is the one read for the account, passed through', () => {
    assert.equal(planBuy(buy({ rent: lamports(2_074_080n) })).rentLamports, 2_074_080n);
  });

  it('a plan made on another quote, a bigger size or a world that moved is refused by risk', () => {
    const plan = planBuy(BUY);
    assert.ok(!checkPlan(plan, { ...buyContext(BUY), quote: { ...QUOTE, slot: 1_001n } }).ok);
    assert.ok(!checkPlan(plan, buyContext(BUY, { sizedInAmount: lamports(49_999_999n) })).ok);
    assert.ok(!checkPlan(plan, buyContext(BUY, { quotedOut: 495_000_000_000n })).ok);
    assert.ok(!checkPlan(plan, { ...buyContext(BUY), currentSlot: 1_021n }).ok);
  });

  it('a malformed input throws bad-input; the planner never guesses', () => {
    for (const bad of [
      { orderId: 'or 1' },
      { intentId: '' },
      { mint: null },
      { pool: null },
      { pool: { ...POOL, venue: 'orca' } },
      { inAmount: -1n },
      { inAmount: 5 },
      { quotedOut: -1n },
      { quote: { ...QUOTE, slot: -1n } },
      { quote: { ...QUOTE, feeBps: 10_001 } },
      { slippageBps: 1.5 },
      { p75: 5 },
      { rent: null },
      { attempts: 0 },
      { attempts: 2.5 },
      { caps: null },
      { caps: { ...CAPS, cuLimitMax: 0 } },
      { caps: { ...CAPS, allowedRoutes: ['jupiter-order'] } },
    ]) {
      plannerError(() => planBuy(buy(bad as unknown as Partial<BuyPlanInput>)));
    }
  });
});

describe('exitSize and planExit: a reduce-only plan, its size tied to the fraction (C8)', () => {
  it('exitSize = floor(sellable x fraction / 10,000), the whole when 10,000', () => {
    assert.equal(exitSize(tokenUnits(1_000_000n), 10_000 as Bps), 1_000_000n);
    assert.equal(exitSize(tokenUnits(1_000_001n), 5_000 as Bps), 500_000n);
    assert.equal(exitSize(tokenUnits(3n), 3_333 as Bps), 0n);
    assert.equal(exitSize(tokenUnits(0n), 10_000 as Bps), 0n);
    plannerError(() => exitSize(-1n as TokenUnits, 10_000 as Bps));
    plannerError(() => exitSize(tokenUnits(1n), 0 as Bps));
    plannerError(() => exitSize(tokenUnits(1n), 10_001 as Bps));
  });

  it('a full sell of an agreeing holding closes the account after it, and risk passes it', () => {
    const plan = planExit(EXIT);
    assert.ok(plan !== null && Object.isFrozen(plan));
    assert.deepEqual(validatePlan(plan), plan);
    assert.deepEqual(
      [plan.kind, plan.inAmount, plan.expectedOut, plan.minOut, plan.slippageBps, plan.closeAccountAfter, plan.rentLamports, plan.urgency, plan.cuLimit],
      ['sell', 1_000_000n, 47_000_001n, 44_650_001n, 500, true, 0n, 'normal', 300_000],
    );
    passes(plan, exitContext(EXIT));
  });

  it('close-after only for the whole holding, the same in the ledger and on chain, with nothing in flight', () => {
    const half = planExit(exit({ fractionBps: 5_000 as Bps }));
    assert.ok(half !== null);
    assert.deepEqual([half.inAmount, half.closeAccountAfter], [500_000n, false]);
    passes(half, exitContext(exit({ fractionBps: 5_000 as Bps })));
    const disagreeing = exit({ chainTokens: tokenUnits(1_000_001n) });
    assert.equal(planExit(disagreeing)?.closeAccountAfter, false);
    passes(planExit(disagreeing) as OrderPlan, exitContext(disagreeing));
    const pending = exit({ sellable: tokenUnits(600_000n) }); // 400,000 in a sell not yet settled
    assert.deepEqual([planExit(pending)?.inAmount, planExit(pending)?.closeAccountAfter], [600_000n, false]);
    passes(planExit(pending) as OrderPlan, exitContext(pending, tokenUnits(400_000n)));
  });

  it('nothing to sell: null, no plan; a sellable above the holding is a bug', () => {
    assert.equal(planExit(exit({ sellable: tokenUnits(0n) })), null);
    assert.equal(planExit(exit({ sellable: tokenUnits(1n), fractionBps: 5_000 as Bps })), null);
    plannerError(() => planExit(exit({ sellable: tokenUnits(1_000_001n) })));
    plannerError(() => planExit(exit({ chainTokens: tokenUnits(900_000n), sellable: tokenUnits(950_000n) }))); // above the chain's
    assert.equal(planExit(exit({ chainTokens: tokenUnits(900_000n), sellable: tokenUnits(900_000n) }))?.inAmount, 900_000n);
  });

  it('an exiting position that still holds tokens is a bug, never a close', () => {
    plannerError(() => planExit(exit({ status: 'exiting', sellable: tokenUnits(0n), ledgerTokens: tokenUnits(1n), chainTokens: tokenUnits(0n) })));
    plannerError(() => planExit(exit({ status: 'exiting', sellable: tokenUnits(0n), ledgerTokens: tokenUnits(0n), chainTokens: tokenUnits(1n) })));
  });

  it('an exiting position (every token sold) gets the account close, and risk passes it', () => {
    const closing = exit({ status: 'exiting', sellable: tokenUnits(0n), ledgerTokens: tokenUnits(0n), chainTokens: tokenUnits(0n), quotedOut: 0n });
    assert.equal(planExit({ ...closing, quotedOut: 5n })?.expectedOut, 0n, 'a close swaps nothing, whatever quote it is handed');
    const plan = planExit(closing);
    assert.ok(plan !== null);
    assert.deepEqual([plan.kind, plan.inAmount, plan.expectedOut, plan.minOut, plan.closeAccountAfter], ['close-account', 0n, 0n, 0n, false]);
    passes(plan, exitContext(closing));
  });

  it('the slippage and the landing cap follow the urgency: protective and emergency exits are not held to the percentage', () => {
    const urgent = exit({ urgency: 'emergency', p75: null, quotedOut: 1_000n, costBasis: lamports(1_000n) });
    const plan = planExit(urgent);
    assert.ok(plan !== null);
    assert.deepEqual([plan.slippageBps, plan.cuPrice], [1_000, 400_000n]);
    passes(plan, exitContext(urgent));
    // a normal exit of the same size: the landing cap is floor(max(1,000, 1,000) x 60 / 10,000) = 6 lamports
    const normal = exit({ p75: null, quotedOut: 1_000n, costBasis: lamports(1_000n) });
    const capped = planExit(normal);
    assert.ok(capped !== null);
    assert.equal(capped.cuPrice, 20n); // floor(6 x 10^6 / 300,000)
    passes(capped, exitContext(normal));
    // the base is the larger of the quote and the cost basis
    assert.equal(planExit(exit({ p75: null, quotedOut: 1_000n, costBasis: lamports(10_000_000n) }))?.cuPrice, 200_000n);
  });

  it('attempts min(allowed, 3), the quote and the fee config passed through, the tip none', () => {
    const plan = planExit(exit({ attempts: 9 }));
    assert.ok(plan !== null);
    assert.deepEqual([plan.attempts, plan.quoteSlot, plan.feeBps, plan.feeConfigSlot, plan.tip.path, plan.tip.lamports], [3, 1_000n, 30, 995n, 'none', 0n]);
  });

  it('a malformed input throws bad-input', () => {
    for (const bad of [
      { status: 'opening' },
      { status: 'stuck' },
      { urgency: 'panic' },
      { fractionBps: 0 },
      { sellable: -1n },
      { ledgerTokens: 5 },
      { costBasis: null },
      { quotedOut: -2n },
      { caps: { ...CAPS, exitSlippageNormalBps: 20_000 } },
    ]) {
      plannerError(() => planExit(exit(bad as unknown as Partial<ExitPlanInput>)));
    }
  });
});

describe('cuPriceFor: the CU price within the caps (s.4, the planner\'s word is never the executor\'s p75)', () => {
  const at = (p75: MicroLamportsPerCu | null, cap: bigint, landing: Lamports | null, limit = 300_000, tip = lamports(0n)): bigint =>
    cuPriceFor({ p75, capPrice: microLamportsPerCu(cap), landingCap: landing, tip, cuLimit: limit });

  it('the lowest of p75 (or, unknown, the ceiling), the price cap and what the landing cap leaves after the tip', () => {
    assert.equal(at(microLamportsPerCu(10n), 200_000n, lamports(1_000_000n)), 10n);
    assert.equal(at(null, 200_000n, lamports(1_000_000n)), 200_000n);
    assert.equal(at(null, 200_000n, null), 200_000n);
    assert.equal(at(null, 200_000n, lamports(30_000n)), 100_000n);
    assert.equal(at(null, 200_000n, lamports(30_000n), 300_000, lamports(5_000n)), 83_333n);
    assert.equal(at(null, 200_000n, lamports(4_999n), 300_000, lamports(5_000n)), 0n);
  });
});

describe('every plan the planner makes passes the secret filter (review AG second re-check, risk 8)', () => {
  it('its canonical text has no secret shape', () => {
    for (const plan of [planBuy(BUY), planExit(EXIT), planExit(exit({ fractionBps: 1 as Bps, sellable: tokenUnits(10n ** 18n), ledgerTokens: tokenUnits(10n ** 18n), chainTokens: tokenUnits(10n ** 18n) }))]) {
      assert.ok(plan !== null);
      assert.deepEqual(secretKinds(canonicalPlan(plan)), []);
    }
  });
});
