// Property-based tests for the planner (ENGINE_DESIGN s.10 row 8d; s.17's 8d conditions): over random valid
// market facts, sizes and caps, every buy and exit plan passes risk's real re-check on a context these tests make
// apart from the planner, asks at most 3 attempts whatever the engine allows (review AG second re-check), passes
// the secret filter (risk 8), and an exit sells exactly floor(sellable x fraction / 10,000), closing the account
// only for the whole agreeing holding (C8). Written before src/execution/planner.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { secretKinds } from '../../../src/core/redact.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import { planBuy, planExit, type BuyPlanInput, type ExitPlanInput } from '../../../src/execution/planner.ts';
import { canonicalPlan } from '../../../src/risk/plan.ts';
import { checkPlan, type PlanCaps, type PlanContext } from '../../../src/risk/recheck.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4

const WSOL = 'So11111111111111111111111111111111111111112';
/** None that spells a credential word: T1 refuses the buy of such a coin (STORAGE_DESIGN, "One exception, written down"). */
const address = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((b) => base58Of(b))
  .filter((a) => secretKinds(a).length === 0);
const hex = (n: number): fc.Arbitrary<string> => fc.uint8Array({ minLength: n / 2, maxLength: n / 2 }).map((b) => hexOf(b));

const caps = fc.record({
  planFreshSlots: fc.integer({ min: 1, max: 25 }),
  buySlippageMaxBps: fc.integer({ min: 50, max: 300 }).map((v) => v as Bps),
  exitSlippageNormalBps: fc.integer({ min: 100, max: 500 }).map((v) => v as Bps),
  exitSlippageEmergencyBps: fc.integer({ min: 500, max: 1_000 }).map((v) => v as Bps),
  cuLimitMax: fc.integer({ min: 1, max: 300_000 }),
  cuPriceMaxBuy: fc.bigInt({ min: 0n, max: 200_000n }).map(microLamportsPerCu),
  cuPriceMaxExit: fc.bigInt({ min: 0n, max: 400_000n }).map(microLamportsPerCu),
  landingSpendBuyBps: fc.integer({ min: 5, max: 30 }).map((v) => v as Bps),
  landingSpendExitBps: fc.integer({ min: 5, max: 60 }).map((v) => v as Bps),
  allowedRoutes: fc.constant(['direct' as const]),
  costRuleBps: fc.integer({ min: 200, max: 500 }).map((v) => v as Bps),
}) as fc.Arbitrary<PlanCaps>;

const common = fc.record({
  order: hex(32),
  intent: hex(40),
  position: hex(32),
  mint: address,
  pool: address,
  wallet: address,
  account: address,
  venue: fc.constantFrom('pump-curve' as const, 'pumpswap' as const, 'raydium-cpmm' as const),
  quoteSlot: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  age: fc.integer({ min: 0, max: 25 }),
  fee: fc.integer({ min: 0, max: 1_000 }).map((v) => v as Bps),
  p75: fc.option(fc.bigInt({ min: 0n, max: 10n ** 7n }).map(microLamportsPerCu), { nil: null }),
  attempts: fc.integer({ min: 1, max: 12 }),
  caps,
});

describe('planBuy over random valid inputs', () => {
  it('passes risk\'s re-check on a context made apart, asks at most 3 attempts, passes the secret filter', () => {
    fc.assert(
      fc.property(
        common,
        fc.bigInt({ min: 10_000_000n, max: 60_000_000n }),
        fc.bigInt({ min: 1n, max: 10n ** 18n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        (c, inAmount, quotedOut, slippage, rent) => {
          const fresh = Math.min(c.age, c.caps.planFreshSlots);
          const input: BuyPlanInput = {
            orderId: `or_${c.order}`,
            intentId: `en_${c.intent}`,
            positionId: `ps_${c.position}`,
            mint: c.mint,
            pool: { id: c.pool, venue: c.venue, quoteMint: WSOL },
            wallet: c.wallet,
            tokenAccount: c.account,
            inAmount: lamports(inAmount),
            quote: { slot: c.quoteSlot, feeBps: c.fee, feeConfigSlot: c.quoteSlot },
            quotedOut,
            slippageBps: slippage as Bps,
            caps: c.caps,
            p75: c.p75,
            rent: lamports(rent),
            attempts: c.attempts,
          };
          const plan = planBuy(input);
          assert.ok(plan.attempts <= 3 && plan.attempts === Math.min(c.attempts, 3));
          const context: PlanContext = {
            currentSlot: c.quoteSlot + BigInt(fresh),
            intentId: input.intentId,
            quote: input.quote,
            position: { id: input.positionId, mint: c.mint, mode: 'paper', status: 'opening' },
            wallet: c.wallet,
            ownTokenAccount: c.account,
            wsolMint: WSOL,
            pool: input.pool,
            ledgerTokens: tokenUnits(0n),
            chainTokens: tokenUnits(0n),
            simulatedCu: null,
            caps: c.caps,
            buy: {
              minInAmount: lamports(10_000_000n),
              sizedInAmount: lamports(inAmount),
              sizedAttemptFees: lamports(BigInt(c.attempts) * 70_000n),
              rentRequired: lamports(rent),
              attemptsAllowed: c.attempts,
              quotedOut,
              buyOrdersForPosition: 0,
              costBps: 200,
            },
            exit: null,
          };
          const check = checkPlan(plan, context);
          assert.ok(check.ok, check.ok ? '' : check.problems.join(', '));
          assert.deepEqual(secretKinds(canonicalPlan(plan)), []);
        },
      ),
    );
  });
});

describe('planExit over random valid inputs', () => {
  it('sells floor(sellable x fraction / 10,000), closes only a whole agreeing holding, passes the re-check and the filter', () => {
    fc.assert(
      fc.property(
        common,
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.bigInt({ min: 0n, max: 10n ** 6n }),
        fc.bigInt({ min: 0n, max: 10n ** 6n }),
        fc.integer({ min: 1, max: 10_000 }),
        fc.constantFrom('normal' as const, 'protective' as const, 'emergency' as const),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        (c, ledger, chainExtra, inFlight, fraction, urgency, quotedOut, costBasis) => {
          const chain = ledger + chainExtra;
          const held = ledger < chain ? ledger : chain;
          const flying = inFlight > held ? held : inFlight;
          const sellable = held - flying;
          const input: ExitPlanInput = {
            orderId: `or_${c.order}`,
            intentId: `ex_${c.intent}`,
            positionId: `ps_${c.position}`,
            mint: c.mint,
            pool: { id: c.pool, venue: c.venue, quoteMint: WSOL },
            wallet: c.wallet,
            tokenAccount: c.account,
            status: 'open',
            sellable: tokenUnits(sellable),
            ledgerTokens: tokenUnits(ledger),
            chainTokens: tokenUnits(chain),
            fractionBps: fraction as Bps,
            urgency,
            quote: { slot: c.quoteSlot, feeBps: c.fee, feeConfigSlot: c.quoteSlot },
            quotedOut,
            caps: c.caps,
            p75: c.p75,
            costBasis: lamports(costBasis),
            attempts: c.attempts,
          };
          const plan = planExit(input);
          const size = (sellable * BigInt(fraction)) / 10_000n;
          if (size === 0n) {
            assert.equal(plan, null);
            return;
          }
          assert.ok(plan !== null);
          assert.equal(plan.inAmount, size);
          assert.equal(plan.closeAccountAfter, fraction === 10_000 && size === ledger && ledger === chain);
          assert.ok(plan.attempts <= 3);
          const context: PlanContext = {
            currentSlot: c.quoteSlot + BigInt(Math.min(c.age, c.caps.planFreshSlots)),
            intentId: input.intentId,
            quote: input.quote,
            position: { id: input.positionId, mint: c.mint, mode: 'paper', status: 'open' },
            wallet: c.wallet,
            ownTokenAccount: c.account,
            wsolMint: WSOL,
            pool: input.pool,
            ledgerTokens: tokenUnits(ledger),
            chainTokens: tokenUnits(chain),
            simulatedCu: null,
            caps: c.caps,
            buy: null,
            exit: {
              attemptsAllowed: c.attempts,
              urgency,
              costBasis: lamports(costBasis),
              quotedOut,
              inFlightSellTokens: tokenUnits(flying),
              inFlightExits: 0,
              origin: { kind: 'owner' },
            },
          };
          const check = checkPlan(plan, context);
          assert.ok(check.ok, check.ok ? '' : check.problems.join(', '));
          assert.deepEqual(secretKinds(canonicalPlan(plan)), []);
        },
      ),
    );
  });
});
