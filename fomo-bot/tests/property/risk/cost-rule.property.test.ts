// Properties of step 3e-4 (PHASE3_DESIGN s.18.7 "The gap, and the least change (3e-4)", s.18.13's 3e-4 row; RISK_POLICY
// limit 14): the cost rule in T1 only ever ADDS one refusal, on buys only.
// 1. For a random rule (any Bps), a random figure (edges, any safe integer, any value at all) and random other faults
//    of the plan, a buy's problems are exactly its problems with a passing figure, plus 'cost-above-rule' last when the
//    figure is not a safe integer from 0 to min(rule, HARD 500) (an oracle written out here).
// 2. A sell or a close has the same problems at every rule and whatever cost figure its context carries.
// 3. approveBuy decides as with a passing figure when the figure passes; otherwise a case that reached the re-check is
//    refused at the plan with 'plan:cost-above-rule' added last and nothing minted, and a case refused earlier is
//    refused exactly as before.
// 4. previewBuy's answer never depends on the figure or the rule.
// Written from the design text before the 3e-4 code exists (D14). Readings: tests/unit/risk/cost-rule.test.ts R1 to R8.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { bps, lamports, microLamportsPerCu, type Bps, type Lamports } from '../../../src/core/units.ts';
import { approveBuy, previewBuy, type BuyApprovalInput, type BuyDecision, type EntryFlags } from '../../../src/risk/approve.ts';
import { createApprovalAuthority } from '../../../src/risk/approval.ts';
import { type OrderPlan, type PlanUrgency } from '../../../src/risk/plan.ts';
import { planProblems, type PlanContext } from '../../../src/risk/recheck.ts';
import { CAPS, FREE_FEES, RESERVE_CAPS, SIZING_CAPS, WSOL, passingContext } from '../../unit/risk/fixtures.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4 (this file's process only)

const HARD_RULE = 500;
const L = (n: bigint): Lamports => lamports(n);
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** A label for any value: fc.anything() makes objects whose String() throws (a `toString` key that is not a function). */
const label = (v: unknown): string => {
  try {
    return String(v);
  } catch {
    return `<${typeof v}>`;
  }
};

/** The oracle: the figure passes exactly when it is a safe integer from 0 to min(rule, 500). */
const passes = (figure: unknown, rule: number): boolean => typeof figure === 'number' && Number.isSafeInteger(figure) && figure >= 0 && figure <= Math.min(rule, HARD_RULE);

const ruleArb: fc.Arbitrary<number> = fc.oneof(pick(0, 1, 199, 200, 201, 499, 500, 501, 10_000), fc.integer({ min: 0, max: 10_000 }));
/** A figure: near the rule's edge, any safe integer, or anything at all. */
const figureArb = (rule: number): fc.Arbitrary<unknown> => {
  const edge = Math.min(rule, HARD_RULE);
  return fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: Math.max(0, edge - 3), max: edge + 3 }) },
    { weight: 2, arbitrary: fc.integer({ min: -1_000, max: 20_000 }) },
    { weight: 1, arbitrary: fc.oneof(fc.double(), fc.constant(null), fc.constant(undefined), fc.constant(2 ** 53), fc.bigInt({ min: 0n, max: 1_000n })) },
    { weight: 1, arbitrary: fc.anything() },
  );
};
const caseArb = <T>(extra: fc.Arbitrary<T>) => ruleArb.chain((rule) => fc.tuple(fc.constant(rule), figureArb(rule), extra));

const BUY: OrderPlan = {
  orderId: 'order-1',
  intentId: 'intent-1',
  positionId: 'p1',
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: 'MintA',
  pool: 'PoolA',
  tokenAccount: 'AtaOfMintA',
  wallet: 'OurWallet',
  inAmount: 55_000_000n,
  expectedOut: 1_000_000_000n,
  minOut: 980_000_000n,
  slippageBps: bps(200),
  feeBps: bps(125),
  feeConfigSlot: 995n,
  cuLimit: 200_000,
  cuPrice: microLamportsPerCu(150_000n),
  tip: { path: 'jito', lamports: lamports(1_000n) },
  rentLamports: lamports(1_488_440n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 990n,
  lastValidBlockHeight: null,
};

/** Faults of the plan alone (the context stays the passing one of BUY). */
const PLAN_FAULTS: Readonly<Record<string, Partial<OrderPlan>>> = {
  mode: { mode: 'live' },
  wallet: { wallet: 'Attacker' },
  minOut: { minOut: 1n },
  rent: { rentLamports: lamports(0n) },
  closeAfter: { closeAccountAfter: true },
  attempts: { attempts: 4 },
  inAmountUp: { inAmount: 55_000_001n },
  huge: { inAmount: 70_000_000n },
  fee: { feeBps: bps(0) },
  tip: { tip: { path: 'jito', lamports: lamports(1_001n) } },
  intent: { intentId: 'intent-x' },
};
const faultsArb = fc.subarray(Object.keys(PLAN_FAULTS), { maxLength: 3 });

function buyCtx(figure: unknown, rule: number): PlanContext {
  const c = passingContext(BUY);
  return { ...c, caps: { ...c.caps, costRuleBps: bps(rule) }, buy: { ...(c.buy as NonNullable<PlanContext['buy']>), costBps: figure as number | null } };
}

describe('3e-4 cost rule properties', () => {
  it('a buy: the problems with a passing figure, plus cost-above-rule last exactly when the oracle refuses the figure', () => {
    const seen = { refused: 0, passed: 0, withOthers: 0 };
    fc.assert(
      fc.property(caseArb(faultsArb), ([rule, figure, faults]) => {
        const plan = faults.reduce<OrderPlan>((p, f) => ({ ...p, ...PLAN_FAULTS[f] }), BUY);
        const base = planProblems(plan, buyCtx(0, rule)); // 0 passes at every rule
        assert.ok(!base.includes('cost-above-rule'));
        const got = planProblems(plan, buyCtx(figure, rule));
        const ok = passes(figure, rule);
        assert.deepEqual(got, ok ? base : [...base, 'cost-above-rule'], `${faults.join('+')} rule ${rule} figure ${label(figure)}`);
        seen[ok ? 'passed' : 'refused'] += 1;
        seen.withOthers += !ok && base.length > 0 ? 1 : 0;
      }),
    );
    assert.ok(seen.refused >= 200 && seen.passed >= 200 && seen.withOthers >= 50, JSON.stringify(seen));
  });

  it('a sell or a close: the same problems at every rule, whatever cost figure its context carries', () => {
    const exitArb = fc.record({
      kind: pick<'sell' | 'close-account'>('sell', 'close-account'),
      urgency: pick<PlanUrgency>('normal', 'protective', 'emergency'),
      automatic: fc.boolean(),
      fault: pick<'none' | 'wallet' | 'minOut' | 'attempts'>('none', 'none', 'wallet', 'minOut', 'attempts'),
      carry: fc.boolean(),
    });
    let clean = 0;
    fc.assert(
      fc.property(caseArb(exitArb), ([rule, figure, e]) => {
        const close = e.kind === 'close-account';
        const start: OrderPlan = close
          ? { ...BUY, kind: 'close-account', urgency: e.urgency, inAmount: 0n, expectedOut: 0n, minOut: 0n, slippageBps: bps(0), feeBps: bps(0), rentLamports: lamports(0n), ...FREE_FEES, attempts: 1 }
          : { ...BUY, kind: 'sell', urgency: e.urgency, inAmount: 400_000n, expectedOut: 15_000_000n, minOut: 14_550_000n, slippageBps: bps(300), rentLamports: lamports(0n) };
        const plan: OrderPlan = e.fault === 'wallet' ? { ...start, wallet: 'Someone' } : e.fault === 'minOut' && !close ? { ...start, minOut: 1n } : e.fault === 'attempts' ? { ...start, attempts: 4 } : start;
        const c = passingContext(start);
        const exit = c.exit as NonNullable<PlanContext['exit']>;
        const origin = e.automatic ? { kind: 'automatic' as const, budgetLeft: L(10_000_000n), automaticStopped: false, sellSimPassed: true } : { kind: 'owner' as const };
        const reference = planProblems(plan, { ...c, caps: CAPS, exit: { ...exit, origin } });
        const ruled = planProblems(plan, { ...c, caps: { ...CAPS, costRuleBps: bps(rule) }, exit: { ...exit, origin, ...(e.carry ? { costBps: figure } : {}) } as typeof exit });
        assert.deepEqual(ruled, reference, `${e.kind} rule ${rule}`);
        assert.ok(!ruled.includes('cost-above-rule' as never));
        clean += reference.length === 0 ? 1 : 0;
      }),
    );
    assert.ok(clean >= 200, `only ${clean} passing exits`);
  });
});

// ---------------------------------------------------------------- approveBuy and previewBuy

const KEY = Uint8Array.from({ length: 32 }, (_v, i) => (i * 3 + 5) % 256);
const NOW = 1_800_000_000_000;
const SLOT = 1_005n;
const FLAGS: EntryFlags = {
  kill: false,
  haltReasons: [],
  haltClearedAt: null,
  paused: false,
  dailyStop: false,
  entriesStopped: false,
  equityJumpPending: false,
  modes: { crowdflow: 'paper', momentum: 'paper', launch: 'paper' },
  breakers: [],
  strategyPausedUntil: {},
  strategyOffUntil: {},
  tokenCooldownUntil: new Map(),
  bannedMints: new Set(),
  blockedCreators: new Set(),
  entriesToday: 0,
  entriesPerDay: 8,
  maxPositions: 4,
};

function input(figure: unknown, rule: number, fault: string): BuyApprovalInput {
  const plan: OrderPlan = { ...BUY, positionId: 'p-new', cuLimit: 300_000, cuPrice: microLamportsPerCu(200_000n), quoteSlot: 1_000n };
  const i: BuyApprovalInput = {
    intent: { strategy: 'momentum', mode: 'paper', mint: 'MintA', creator: 'CreatorA', sizeHint: 'normal', positionId: 'p-new', intentId: 'intent-1' },
    plan,
    world: { now: NOW, currentSlot: SLOT, flags: FLAGS, positions: [], equity: { current: L(1_000_000_000n), dayStart: L(1_000_000_000n) }, walletSol: L(1_000_000_000n) },
    market: {
      pool: { id: 'PoolA', venue: 'pumpswap', quoteMint: WSOL },
      quote: { slot: 1_000n, feeBps: bps(125), feeConfigSlot: 995n },
      poolRealSolReserve: L(20_000_000_000n),
      poolMinTrade: L(20_000_000n),
      quotedOut: 1_000_000_000n,
      simulatedCu: null,
      attemptsAllowed: 3,
      rentRequired: L(1_488_440n),
      wallet: 'OurWallet',
      ownTokenAccount: 'AtaOfMintA',
      wsolMint: WSOL,
      newPositionP95ExitCost: L(125_000n),
      wsolHelper: false,
      liveRampHalf: false,
      costBps: figure as number | null,
    },
    caps: { sizing: SIZING_CAPS, reserve: RESERVE_CAPS, plan: { ...CAPS, costRuleBps: bps(rule) as Bps }, liveSol: null },
  };
  switch (fault) {
    case 'kill':
      return { ...i, world: { ...i.world, flags: { ...FLAGS, kill: true } } };
    case 'poolMin':
      return { ...i, market: { ...i.market, poolMinTrade: L(70_000_000n) } };
    case 'minOut':
      return { ...i, plan: { ...plan, minOut: 1n } };
    case 'tooBig':
      return { ...i, plan: { ...plan, inAmount: 60_000_001n } };
    case 'equity':
      return { ...i, world: { ...i.world, equity: { current: L(300_000_000n), dayStart: L(300_000_000n) } } };
    case 'sell':
      return { ...i, plan: { ...plan, kind: 'sell' } };
    default:
      return i;
  }
}
const faultArb = pick('none', 'none', 'none', 'kill', 'poolMin', 'minOut', 'tooBig', 'equity', 'sell');

function decide(i: BuyApprovalInput): { decision: BuyDecision; minted: number } {
  let n = 0;
  const a = createApprovalAuthority({ mode: 'paper', key: KEY, newTokenId: () => `tok-${(n += 1)}`, planFreshSlots: 25, slots: { currentSlot: () => SLOT }, store: { consume: () => true } });
  const decision = approveBuy(i, a.issuer);
  return { decision, minted: n };
}

describe('3e-4 approveBuy and previewBuy properties', () => {
  it('approveBuy: a passing figure changes nothing; a failing one adds plan:cost-above-rule to a case that reached the re-check, and nothing else', () => {
    const counts = { same: 0, refusedForCost: 0, addedToPlan: 0, earlier: 0 };
    fc.assert(
      fc.property(caseArb(faultArb), ([rule, figure, fault]) => {
        const base = decide(input(0, rule, fault));
        const got = decide(input(figure, rule, fault));
        if (passes(figure, rule)) {
          assert.deepEqual(got, base);
          counts.same += 1;
          return;
        }
        assert.equal(got.minted, 0, 'a refusal never mints');
        assert.equal(got.decision.approved, false);
        if (base.decision.approved) {
          assert.deepEqual(got.decision, { approved: false, stage: 'plan', reasons: ['plan:cost-above-rule'] });
          counts.refusedForCost += 1;
        } else if (base.decision.stage === 'plan' && base.decision.reasons[0] !== 'plan:not-a-buy') {
          assert.deepEqual(got.decision, { approved: false, stage: 'plan', reasons: [...base.decision.reasons, 'plan:cost-above-rule'] });
          counts.addedToPlan += 1;
        } else {
          assert.deepEqual(got.decision, base.decision, `${fault}: refused before the re-check, as before`);
          counts.earlier += 1;
        }
      }),
    );
    for (const [k, v] of Object.entries(counts)) {
      assert.ok(v >= 30, `only ${v} cases of ${k}: ${JSON.stringify(counts)}`);
    }
  });

  it('previewBuy never depends on the figure or the rule', () => {
    fc.assert(
      fc.property(caseArb(faultArb), ([rule, figure, fault]) => {
        const { plan: _a, ...good } = input(0, 500, fault);
        const { plan: _b, ...other } = input(figure, rule, fault);
        void _a;
        void _b;
        assert.deepEqual(previewBuy(other), previewBuy(good));
      }),
    );
  });
});
