// Step 3e-4 (PHASE3_DESIGN s.18.7 "The gap, and the least change (3e-4)", s.18.13's 3e-4 row; RISK_POLICY s.3 limit
// 14, s.5, s.6 step 5): risk applies the cost rule again at its own size. risk/recheck.ts refuses a BUY with
// 'cost-above-rule' when the cost figure is null, not a safe integer >= 0, or above min(caps.costRuleBps, HARD 500);
// risk/approve.ts reads the market's figure once, with quotedOut, and hands it to the re-check; previewBuy never reads
// it; exits are never checked. It only adds a refusal. Written from the design text before the 3e-4 code exists
// (D14); the risk fixtures gained only the new fields (PlanCaps.costRuleBps 500, BuyPlanContext.costBps 450).
//
// Readings of points the design leaves open (the stricter one where in doubt):
// - R1 the figure travels as s.18.1's code block says: BuyMarket.costBps -> BuyPlanContext.costBps (approve.ts copies it
//   unchanged); the rule is PlanCaps.costRuleBps. ExitPlanContext gains nothing.
// - R2 the rule applied is min(caps.costRuleBps, HARD_CAPS.costRuleBps 500): a caps value that is a Bps above 500
//   (501, 1,000, 10,000) counts as 500 and never throws ("HARD 500 over a tunable").
// - R3 a figure passes exactly when Number.isSafeInteger(costBps) && costBps >= 0 && costBps <= the rule, so 0 passes
//   (">= 0" in the text). Every other value (null, undefined, a fraction, NaN, +-Infinity, a negative number, 2^53, a
//   string, a bigint, an object, a boolean) is the problem 'cost-above-rule' from planProblems and checkPlan, never a
//   throw: the text names that refusal for "null, not a safe integer >= 0".
// - R4 a caps.costRuleBps that is not a Bps (NaN, undefined, null, '500', -1, 1.5, {}) never lets a buy pass: a throw
//   (RiskError or AmountError, which the engine treats as a refusal) or 'cost-above-rule' both satisfy the test.
// - R5 'cost-above-rule' is the LAST problem of a buy (after 'close-after-buy'); the other problems keep their order.
// - R6 exits are never checked: no sell or close gets 'cost-above-rule', at any caps.costRuleBps from 0 to 10,000 and
//   whatever extra field an exit context carries.
// - R7 approveBuy reads market.costBps exactly once, at the point where it reads quotedOut (after blocks and sizing):
//   on every path as many reads as quotedOut (1 when the plan is re-checked, 0 when blocks or sizing refuse). previewBuy
//   never reads it.
// - R8 approveBuy does not judge the figure itself: a bad one is refused at stage 'plan' as 'plan:cost-above-rule'
//   (never a throw), and only after blocks and sizing, which still come first.
// Questions for the main session (not tested): a malformed caps.costRuleBps on an EXIT (throw like every other bad cap
// in checkCaps, or ignored because exits are never checked?); a caps value above 10,000 or Infinity (clamped to 500
// by min, or thrown as not a Bps?).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { STRATEGY_IDS, type StrategyId } from '../../../src/core/ids.ts';
import { AmountError, bps, lamports, microLamportsPerCu, type Bps, type Lamports } from '../../../src/core/units.ts';
import { approveBuy, approveExit, previewBuy, type BuyApprovalInput, type BuyDecision, type EntryFlags } from '../../../src/risk/approve.ts';
import { createApprovalAuthority, type ApprovalAuthority } from '../../../src/risk/approval.ts';
import { type OrderPlan } from '../../../src/risk/plan.ts';
import { checkPlan, isCheckedPlan, planProblems, type PlanContext } from '../../../src/risk/recheck.ts';
import { RiskError } from '../../../src/risk/reserve.ts';
import { CAPS, FREE_FEES, RESERVE_CAPS, SIZING_CAPS, WSOL, passingContext } from './fixtures.ts';

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? 'undefined' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return String(v);
  }
};

// ---------------------------------------------------------------- the plan re-check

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
const SELL: OrderPlan = { ...BUY, kind: 'sell', inAmount: 400_000n, expectedOut: 15_000_000n, minOut: 14_550_000n, slippageBps: bps(300), rentLamports: lamports(0n) };
const CLOSE: OrderPlan = { ...SELL, kind: 'close-account', inAmount: 0n, expectedOut: 0n, minOut: 0n, slippageBps: bps(0), feeBps: bps(0), ...FREE_FEES, attempts: 1 };

/** BUY's passing context with the figure and the rule set exactly as given (anything at all, undefined included). */
function buyCtx(costBps: unknown, rule: unknown): PlanContext {
  const c = passingContext(BUY);
  return { ...c, caps: { ...c.caps, costRuleBps: rule as Bps }, buy: { ...(c.buy as NonNullable<PlanContext['buy']>), costBps: costBps as number | null } };
}
/** The re-check of BUY (changed by `plan`, the context still BUY's) with the figure and the rule given. */
const withRule = (costBps: unknown, rule: unknown, plan: Partial<OrderPlan> = {}) => planProblems({ ...BUY, ...plan }, buyCtx(costBps, rule));
const buy = (costBps: unknown, rule = 500, plan: Partial<OrderPlan> = {}) => withRule(costBps, rule, plan);

/** Values that are not a safe integer >= 0 (R3). */
const NOT_A_FIGURE: readonly unknown[] = [null, undefined, 450.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -500, 2 ** 53, 2 ** 53 + 2, '450', '0', 450n, 0n, {}, [], true, false];

describe('3e-4 re-check: the cost rule at the plan\'s own size (s.18.7; RISK_POLICY limit 14)', () => {
  it('the fixtures pass with the new fields: rule 500, figure 450', () => {
    assert.equal(CAPS.costRuleBps, 500);
    assert.equal(passingContext(BUY).buy?.costBps, 450);
    assert.deepEqual(planProblems(BUY, passingContext(BUY)), []);
  });

  it('a pass at the rule, \'cost-above-rule\' at rule + 1 (P: `<` for `<=`)', () => {
    assert.deepEqual(buy(500), []);
    assert.deepEqual(buy(501), ['cost-above-rule']);
    assert.deepEqual(buy(499), []);
    assert.deepEqual(buy(10_000), ['cost-above-rule']);
    assert.deepEqual(buy(Number.MAX_SAFE_INTEGER), ['cost-above-rule']);
  });

  it('a figure of 0 or 1 passes (R3: a safe integer >= 0)', () => {
    assert.deepEqual(buy(0), []);
    assert.deepEqual(buy(1), []);
  });

  it('null is refused (P: null passes)', () => {
    assert.deepEqual(buy(null), ['cost-above-rule']);
    for (const rule of [0, 200, 500, 10_000]) {
      assert.deepEqual(buy(null, rule), ['cost-above-rule'], `rule ${rule}`);
    }
  });

  it('a value that is not a safe integer >= 0 is refused as cost-above-rule, never a throw (R3; P: a non-integer passes)', () => {
    for (const v of NOT_A_FIGURE) {
      let got: readonly string[] = [];
      assert.doesNotThrow(() => {
        got = buy(v);
      }, show(v));
      assert.deepEqual(got, ['cost-above-rule'], show(v));
    }
  });

  it('a missing figure (a context without the field) is refused the same way', () => {
    const c = passingContext(BUY);
    const { costBps: _drop, ...rest } = c.buy as NonNullable<PlanContext['buy']>;
    void _drop;
    assert.deepEqual(planProblems(BUY, { ...c, buy: rest as NonNullable<PlanContext['buy']> }), ['cost-above-rule']);
  });

  it('HARD 500 holds over any caps value above it (R2; P: the caps value used as it is)', () => {
    for (const rule of [501, 600, 1_000, 5_000, 10_000]) {
      assert.deepEqual(buy(500, rule), [], `rule ${rule}: 500 passes`);
      assert.deepEqual(buy(501, rule), ['cost-above-rule'], `rule ${rule}: 501 is above HARD 500`);
      assert.deepEqual(buy(9_999, rule), ['cost-above-rule'], `rule ${rule}`);
    }
  });

  it('a tunable of 200 is applied, and any value inside [200, 500] (P: the tunable ignored, HARD 500 used)', () => {
    assert.deepEqual(buy(200, 200), []);
    assert.deepEqual(buy(201, 200), ['cost-above-rule']);
    assert.deepEqual(buy(450, 200), ['cost-above-rule'], 'the fixture\'s figure is above a rule of 200');
    for (const rule of [250, 349, 350, 499]) {
      assert.deepEqual(buy(rule, rule), [], `rule ${rule}`);
      assert.deepEqual(buy(rule + 1, rule), ['cost-above-rule'], `rule ${rule}`);
    }
  });

  it('a curve buy is held to the same rule (P: the rule on PumpSwap buys only)', () => {
    const plan: OrderPlan = { ...BUY, venue: 'pump-curve', feeBps: bps(225) };
    const ctx = (figure: unknown): PlanContext => {
      const c = passingContext(plan);
      return { ...c, buy: { ...(c.buy as NonNullable<PlanContext['buy']>), costBps: figure as number | null } };
    };
    assert.deepEqual(planProblems(plan, ctx(500)), []);
    assert.deepEqual(planProblems(plan, ctx(501)), ['cost-above-rule']);
    assert.deepEqual(planProblems(plan, ctx(null)), ['cost-above-rule']);
  });

  it('a rule of 0 (a caps value below the tunable bounds) passes only a figure of 0: a lower rule only tightens', () => {
    assert.deepEqual(buy(0, 0), []);
    assert.deepEqual(buy(1, 0), ['cost-above-rule']);
  });

  it('a caps value that is not a Bps never lets a buy pass (R4; P: Math.min with NaN passes everything)', () => {
    for (const rule of [Number.NaN, undefined, null, '500', -1, 1.5, {}, '']) {
      let outcome: string;
      try {
        const got = withRule(450, rule);
        assert.ok(got.includes('cost-above-rule'), `rule ${show(rule)}: ${show(got)}`);
        outcome = 'refused';
      } catch (e) {
        assert.ok(e instanceof RiskError || e instanceof AmountError, `rule ${show(rule)}: ${String(e)}`);
        outcome = 'threw';
      }
      assert.ok(outcome === 'refused' || outcome === 'threw');
    }
  });

  it('only a passing figure gives a CheckedPlan', () => {
    const ok = checkPlan(BUY, buyCtx(500, 500));
    assert.ok(ok.ok && isCheckedPlan(ok.plan));
    const no = checkPlan(BUY, buyCtx(501, 500));
    assert.equal(no.ok, false);
    assert.deepEqual(!no.ok && no.problems, ['cost-above-rule']);
    assert.equal(isCheckedPlan(BUY), false);
  });

  it('it only adds: every other problem is still reported, in its order, and cost-above-rule comes last (R5)', () => {
    // the plan's own faults, with a passing figure and with a failing one
    const faults: Partial<OrderPlan> = { rentLamports: lamports(0n), closeAccountAfter: true };
    assert.deepEqual(buy(450, 500, faults), ['rent-mismatch', 'close-after-buy']);
    assert.deepEqual(buy(501, 500, faults), ['rent-mismatch', 'close-after-buy', 'cost-above-rule']);
    assert.deepEqual(buy(null, 500, faults), ['rent-mismatch', 'close-after-buy', 'cost-above-rule']);
    const early: Partial<OrderPlan> = { mode: 'live', wallet: 'X', minOut: 0n };
    const before = buy(450, 500, early);
    assert.ok(before.length >= 3, show(before));
    assert.deepEqual(buy(null, 500, early), [...before, 'cost-above-rule']);
  });
});

describe('3e-4 re-check: exits are never checked (s.18.7; R6)', () => {
  const exitCtx = (plan: OrderPlan, rule: number, extra: Record<string, unknown> = {}): PlanContext => {
    const c = passingContext(plan);
    return { ...c, caps: { ...c.caps, costRuleBps: bps(rule) }, exit: { ...(c.exit as NonNullable<PlanContext['exit']>), ...extra } };
  };

  it('a sell and a close pass at every rule from 0 to 10,000 (P: the rule applied to exits)', () => {
    for (const plan of [SELL, CLOSE]) {
      for (const rule of [0, 1, 200, 499, 500, 501, 10_000]) {
        assert.deepEqual(planProblems(plan, exitCtx(plan, rule)), [], `${plan.kind} at rule ${rule}`);
      }
    }
  });

  it('an exit context carrying a cost figure (null, above the rule, not a number) is still never refused for it', () => {
    for (const plan of [SELL, CLOSE]) {
      for (const costBps of [null, 10_000, 'x', -1, undefined]) {
        const got = planProblems(plan, exitCtx(plan, 200, { costBps }));
        assert.ok(!got.includes('cost-above-rule' as never), `${plan.kind} ${show(costBps)}: ${show(got)}`);
        assert.deepEqual(got, [], `${plan.kind} ${show(costBps)}`);
      }
    }
  });

  it('every urgency, both origins: approveExit still issues a token, and a refused exit never names the cost rule', () => {
    const KEY = Uint8Array.from({ length: 32 }, (_v, i) => i + 7);
    for (const urgency of ['normal', 'protective', 'emergency'] as const) {
      const plan: OrderPlan = { ...SELL, urgency };
      const c = exitCtx(plan, 0);
      for (const origin of [{ kind: 'owner' as const }, { kind: 'automatic' as const, budgetLeft: lamports(10_000_000n), automaticStopped: false, sellSimPassed: true }]) {
        let n = 0;
        const a = createApprovalAuthority({ mode: 'paper', key: KEY, newTokenId: () => `tok-${(n += 1)}`, planFreshSlots: 25, slots: { currentSlot: () => c.currentSlot }, store: { consume: () => true } });
        const decision = approveExit({ plan, context: { ...c, exit: { ...(c.exit as NonNullable<PlanContext['exit']>), origin } } }, a.issuer);
        assert.equal(decision.approved, true, `${urgency} ${origin.kind}: ${show(decision)}`);
      }
      // a sell refused for another reason lists that reason and nothing about cost
      const bad = approveExit({ plan: { ...plan, wallet: 'Someone' }, context: c }, createApprovalAuthority({ mode: 'paper', key: KEY, newTokenId: () => 'tok-x', planFreshSlots: 25, slots: { currentSlot: () => c.currentSlot }, store: { consume: () => true } }).issuer);
      assert.ok(!bad.approved && !bad.problems.includes('cost-above-rule' as never), show(bad));
    }
  });
});

// ---------------------------------------------------------------- approveBuy and previewBuy

const KEY = Uint8Array.from({ length: 32 }, (_v, i) => i + 1);
const NOW = 1_800_000_000_000;
const SLOT = 1_005n;
const L = (n: bigint): Lamports => lamports(n);
const PAPER_MODES: Readonly<Record<StrategyId, 'paper'>> = { crowdflow: 'paper', momentum: 'paper', launch: 'paper' };

const PLAN: OrderPlan = { ...BUY, positionId: 'p-new', cuLimit: 300_000, cuPrice: microLamportsPerCu(200_000n), quoteSlot: 1_000n };
const FLAGS: EntryFlags = {
  kill: false,
  haltReasons: [],
  haltClearedAt: null,
  paused: false,
  dailyStop: false,
  entriesStopped: false,
  equityJumpPending: false,
  modes: PAPER_MODES,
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

interface Patch {
  plan?: Partial<OrderPlan>;
  flags?: Partial<EntryFlags>;
  market?: Record<string, unknown>;
  rule?: unknown;
}

/** approve.test.ts's passing buy (1 SOL, size 0.06 SOL, a 0.055 SOL plan), the figure and the rule as given. */
function scenario(patch: Patch = {}): BuyApprovalInput {
  return {
    intent: { strategy: 'crowdflow', mode: 'paper', mint: 'MintA', creator: 'CreatorA', sizeHint: 'normal', positionId: 'p-new', intentId: 'intent-1' },
    plan: { ...PLAN, ...patch.plan },
    world: { now: NOW, currentSlot: SLOT, flags: { ...FLAGS, ...patch.flags }, positions: [], equity: { current: L(1_000_000_000n), dayStart: L(1_000_000_000n) }, walletSol: L(1_000_000_000n) },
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
      costBps: 450,
      ...patch.market,
    } as BuyApprovalInput['market'],
    caps: { sizing: SIZING_CAPS, reserve: RESERVE_CAPS, plan: { ...CAPS, ...(patch.rule === undefined ? {} : { costRuleBps: patch.rule as Bps }) }, liveSol: null },
  };
}

function authority(): { a: ApprovalAuthority; minted: () => number } {
  let n = 0;
  const a = createApprovalAuthority({ mode: 'paper', key: KEY, newTokenId: () => `tok-${(n += 1)}`, planFreshSlots: 25, slots: { currentSlot: () => SLOT }, store: { consume: () => true } });
  return { a, minted: () => n };
}

function decide(input: BuyApprovalInput): { decision: BuyDecision; minted: number } {
  const { a, minted } = authority();
  const decision = approveBuy(input, a.issuer);
  return { decision, minted: minted() };
}

const refusal = (d: BuyDecision): { stage: string; reasons: readonly string[] } => {
  assert.equal(d.approved, false, show(d));
  return d.approved ? { stage: '', reasons: [] } : { stage: d.stage, reasons: d.reasons };
};

/** A market whose costBps and quotedOut are getters that count their reads; costBps answers `values` in turn (the last one after). */
function countingMarket(input: BuyApprovalInput, values: readonly unknown[]): { input: BuyApprovalInput; reads: { costBps: number; quotedOut: number } } {
  const reads = { costBps: 0, quotedOut: 0 };
  const { costBps: _c, quotedOut, ...rest } = input.market;
  void _c;
  const market = { ...rest };
  Object.defineProperty(market, 'costBps', {
    enumerable: true,
    get: () => {
      const v = values[Math.min(reads.costBps, values.length - 1)];
      reads.costBps += 1;
      return v;
    },
  });
  Object.defineProperty(market, 'quotedOut', {
    enumerable: true,
    get: () => {
      reads.quotedOut += 1;
      return quotedOut;
    },
  });
  return { input: { ...input, market: market as BuyApprovalInput['market'] }, reads };
}

describe('3e-4 approveBuy: the figure goes to the re-check (s.18.7; R1, R8)', () => {
  it('a passing figure approves, as before (450, the rule 500, 0)', () => {
    for (const costBps of [450, 500, 0]) {
      const { decision, minted } = decide(scenario({ market: { costBps } }));
      assert.equal(decision.approved, true, `${costBps}: ${show(decision)}`);
      assert.equal(minted, 1);
    }
  });

  it('rule + 1, null and every value that is not a safe integer >= 0: refused at the plan, plan:cost-above-rule, nothing minted (P: null passes)', () => {
    for (const costBps of [501, ...NOT_A_FIGURE]) {
      let d: { decision: BuyDecision; minted: number } | null = null;
      assert.doesNotThrow(() => {
        d = decide(scenario({ market: { costBps } }));
      }, show(costBps));
      const { decision, minted } = d as unknown as { decision: BuyDecision; minted: number };
      assert.deepEqual(refusal(decision), { stage: 'plan', reasons: ['plan:cost-above-rule'] }, show(costBps));
      assert.equal(minted, 0);
    }
  });

  it('a market without the field is refused the same way (an old caller cannot skip the rule)', () => {
    const input = scenario();
    const { costBps: _c, ...rest } = input.market;
    void _c;
    assert.deepEqual(refusal(decide({ ...input, market: rest as BuyApprovalInput['market'] }).decision), { stage: 'plan', reasons: ['plan:cost-above-rule'] });
  });

  it('the plan caps\' rule is applied, never above HARD 500 (P: the tunable ignored; the caps value used as it is)', () => {
    assert.equal(decide(scenario({ rule: bps(200), market: { costBps: 200 } })).decision.approved, true);
    assert.deepEqual(refusal(decide(scenario({ rule: bps(200), market: { costBps: 201 } })).decision).reasons, ['plan:cost-above-rule']);
    assert.deepEqual(refusal(decide(scenario({ rule: bps(200) })).decision).reasons, ['plan:cost-above-rule'], 'the 450 figure above a rule of 200');
    assert.equal(decide(scenario({ rule: bps(10_000), market: { costBps: 500 } })).decision.approved, true);
    assert.deepEqual(refusal(decide(scenario({ rule: bps(10_000), market: { costBps: 501 } })).decision).reasons, ['plan:cost-above-rule']);
  });

  it('blocks and sizing still come first: a blocked or undersized entry with a bad figure is refused for that alone (R8)', () => {
    assert.deepEqual(refusal(decide(scenario({ flags: { paused: true }, market: { costBps: null } })).decision), { stage: 'blocked', reasons: ['pause'] });
    assert.deepEqual(refusal(decide(scenario({ market: { costBps: null, poolMinTrade: L(70_000_000n) } })).decision), { stage: 'sizing', reasons: ['sizing:below-minimum'] });
  });

  it('with other plan problems, plan:cost-above-rule is added last, the others unchanged (R5)', () => {
    const others = refusal(decide(scenario({ plan: { minOut: 1n, rentLamports: L(0n) } })).decision);
    assert.equal(others.stage, 'plan');
    const both = refusal(decide(scenario({ plan: { minOut: 1n, rentLamports: L(0n) }, market: { costBps: null } })).decision);
    assert.deepEqual(both, { stage: 'plan', reasons: [...others.reasons, 'plan:cost-above-rule'] });
  });

  it('only a buy plan reaches the figure: a sell plan is refused not-a-buy, whatever the figure', () => {
    assert.deepEqual(refusal(decide(scenario({ plan: { kind: 'sell' }, market: { costBps: null } })).decision), { stage: 'plan', reasons: ['plan:not-a-buy'] });
  });

  it('every strategy is held to it', () => {
    for (const strategy of STRATEGY_IDS) {
      const input = scenario({ market: { costBps: 501 } });
      const d = decide({ ...input, intent: { ...input.intent, strategy } }).decision;
      assert.deepEqual(refusal(d).reasons, ['plan:cost-above-rule'], strategy);
    }
  });
});

describe('3e-4 approveBuy reads the figure once, with quotedOut; previewBuy never (R7)', () => {
  it('approved: costBps read exactly once, as quotedOut (P: read twice)', () => {
    const { input, reads } = countingMarket(scenario(), [450]);
    assert.equal(decide(input).decision.approved, true);
    assert.deepEqual(reads, { costBps: 1, quotedOut: 1 });
  });

  it('refused at the plan: once', () => {
    const { input, reads } = countingMarket(scenario({ plan: { minOut: 1n } }), [450]);
    assert.equal(refusal(decide(input).decision).stage, 'plan');
    assert.deepEqual(reads, { costBps: 1, quotedOut: 1 });
  });

  it('refused by the blocks or by sizing: as many reads as quotedOut (none today)', () => {
    for (const patch of [{ flags: { kill: true } }, { market: { poolMinTrade: L(70_000_000n) } }] as Patch[]) {
      const { input, reads } = countingMarket(scenario(patch), [450]);
      assert.notEqual(refusal(decide(input).decision).stage, 'plan');
      assert.equal(reads.costBps, reads.quotedOut, show(patch));
      assert.ok(reads.costBps <= 1);
    }
  });

  it('the one value read is the one judged: a figure that changes after its first read cannot pass (TOCTOU)', () => {
    const late = countingMarket(scenario(), [10_000, 450]);
    assert.deepEqual(refusal(decide(late.input).decision).reasons, ['plan:cost-above-rule']);
    assert.equal(late.reads.costBps, 1);
    const early = countingMarket(scenario(), [450, 10_000]);
    assert.equal(decide(early.input).decision.approved, true);
    assert.equal(early.reads.costBps, 1);
  });

  it('a getter that throws makes approveBuy throw (a throw is a refusal), never approve', () => {
    const input = scenario();
    const market = { ...input.market };
    Object.defineProperty(market, 'costBps', { enumerable: true, get: () => { throw new Error('hostile'); } });
    const { a, minted } = authority();
    assert.throws(() => approveBuy({ ...input, market }, a.issuer));
    assert.equal(minted(), 0);
  });

  it('previewBuy does not read it: a throwing getter, a missing field or any value gives the same preview (P: previewBuy reads it)', () => {
    const base = scenario();
    const { plan: _p, ...rest } = base;
    void _p;
    const good = previewBuy(rest);
    assert.equal(good.ok, true);
    let reads = 0;
    const market = { ...base.market };
    Object.defineProperty(market, 'costBps', {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error('previewBuy must not read the cost figure');
      },
    });
    assert.deepEqual(previewBuy({ ...rest, market }), good);
    assert.equal(reads, 0);
    const { costBps: _c, ...without } = base.market;
    void _c;
    assert.deepEqual(previewBuy({ ...rest, market: without as BuyApprovalInput['market'] }), good);
    for (const costBps of [null, 501, 10_000, ...NOT_A_FIGURE]) {
      assert.deepEqual(previewBuy({ ...rest, market: { ...base.market, costBps: costBps as number | null } }), good, show(costBps));
    }
    // and it sizes the same under any rule: the rule is the re-check's, not sizing's
    assert.deepEqual(previewBuy({ ...rest, caps: { ...rest.caps, plan: { ...CAPS, costRuleBps: bps(200) } } }), good);
  });
});
