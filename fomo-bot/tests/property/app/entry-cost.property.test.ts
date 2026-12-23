// Properties of step 3e-4's figure in the entry step (PHASE3_DESIGN s.18.7 "The gap, and the least change (3e-4)",
// s.18.13's 3e-4 row; RISK_POLICY limit 14), each run on a fresh approval world (tx-world.ts) with the real T1:
// 1. whatever deps.cost answers (any value at all, or a throw), on a pool or a curve read, with the tunable anywhere in
//    its bounds [200, 500], the entry step never throws;
// 2. an answer is approved only when it is a safe integer from 0 to the tunable (the oracle, written out here); any
//    other answer is sent and refused at the plan with exactly 'plan:cost-above-rule', recorded, nothing minted;
// 3. a throw is 'step-error' with nothing recorded (tests/unit/app/entry-cost.test.ts R12);
// 4. the step calls deps.cost once per sent intent, at the plan's inAmount, and puts its answer in the market unchanged.
// Written from the design text before the 3e-4 code exists (D14). Every address below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { entryStep, type EntrySignal, type EntryStepDeps, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { firstVersion, nextVersion } from '../../../src/config/changes.ts';
import { DEFAULT_TUNABLES, withValue } from '../../../src/config/tunables.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import type { PoolRead } from '../../../src/execution/paper-model.ts';
import { writeOwnerConfig } from '../../../src/storage/repo-owner.ts';
import { WSOL } from '../../unit/risk/fixtures.ts';
import { recordingCost } from '../../unit/app/entry-cost-fixtures.ts';
import { WINDOW, txWorld, type TxWorld } from '../../unit/app/tx-world.ts';
import { T } from '../../unit/app/world.ts';

fc.configureGlobal({ numRuns: 200 }); // each run builds a database; TEST_PLAN.md s.4 (this file's process only)

const SET = Object.freeze({ lpBps: bps(25), protocolBps: bps(5), creatorBps: bps(95) });
const LOW_SET = Object.freeze({ lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) });
const CURVE_SETS = Object.freeze([Object.freeze({ lpBps: bps(0), protocolBps: bps(95), creatorBps: bps(30) }), Object.freeze({ lpBps: bps(0), protocolBps: bps(195), creatorBps: bps(30) })]);
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: Object.freeze([LOW_SET, SET]), all: Object.freeze([LOW_SET, SET]) }),
  feeConfigSlot: slot(995n),
  curve: null,
});
const CURVE_READ: PoolRead = Object.freeze({
  ...READ,
  venue: 'pump-curve',
  effectiveQuote: null,
  fees: Object.freeze({ near: CURVE_SETS, all: CURVE_SETS }),
  curve: Object.freeze({ virtualQuote: lamports(30_000_000_000n), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(793_100_000_000_000n), complete: false }),
});
const SIGNAL: EntrySignal = Object.freeze({
  strategy: 'momentum',
  mint: 'MintA',
  creator: 'CreatorA',
  sizeHint: 'normal',
  windowStartMs: WINDOW,
  confidenceBps: 7_500,
  inputsAsOf: T - 1_000,
  reasons: Object.freeze(['flow-up']),
  inputs: Object.freeze({ netFlowLamports: 123_456n }),
});
const verdictFor = (venue: 'pumpswap' | 'pump-curve'): SafetyVerdict =>
  Object.freeze({ pool: Object.freeze({ id: 'PoolA', venue, quoteMint: WSOL }), poolMinTrade: lamports(20_000_000n), newPositionP95ExitCost: lamports(125_000n), wsolHelper: false, tokenAccountBytes: 165 });

const passes = (figure: unknown, rule: number): boolean => typeof figure === 'number' && Number.isSafeInteger(figure) && figure >= 0 && figure <= rule;

function deps(w: TxWorld, read: PoolRead, cost: unknown): EntryStepDeps {
  let n = 0;
  return {
    engine: w.deps,
    pools: { read: () => Promise.resolve(read) },
    fees: { p75: () => microLamportsPerCu(100_000n) },
    accountRent: { rentFor: (b: number) => (b === 165 ? lamports(2_074_080n) : null) },
    cost,
    observe: () => undefined,
    ids: {
      positionId: () => `ps_${(n += 1).toString(16).padStart(32, '0')}`,
      orderId: () => `or_${(n += 1).toString(16).padStart(32, '0')}`,
    },
  } as EntryStepDeps;
}

const THROW = Symbol('throw');
const answerArb = (rule: number): fc.Arbitrary<unknown> =>
  fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: Math.max(0, rule - 3), max: rule + 3 }) },
    { weight: 2, arbitrary: fc.integer({ min: -1_000, max: 20_000 }) },
    { weight: 1, arbitrary: fc.oneof(fc.double(), fc.constant(null), fc.constant(undefined), fc.constant(2 ** 53), fc.bigInt({ min: 0n, max: 1_000n })) },
    { weight: 1, arbitrary: fc.anything() },
    { weight: 1, arbitrary: fc.constant(THROW) },
  );
const caseArb = fc
  .tuple(fc.oneof(fc.constantFrom(200, 201, 499, 500), fc.integer({ min: 200, max: 500 })), fc.boolean())
  .chain(([rule, curve]) => fc.tuple(fc.constant(rule), fc.constant(curve), answerArb(rule)));

describe('3e-4: the entry step\'s figure, whatever deps.cost answers', () => {
  it('never throws; approved only for a passing figure; any other answer refused for the cost rule alone and recorded; a throw a step-error', async () => {
    const seen = { approved: 0, refused: 0, thrown: 0 };
    await fc.assert(
      fc.asyncProperty(caseArb, async ([rule, curve, answer]) => {
        const w = txWorld();
        if (rule !== DEFAULT_TUNABLES.risk.costRuleBps) {
          const v1 = firstVersion(DEFAULT_TUNABLES, T);
          w.db.transaction((tx) => writeOwnerConfig(tx, T, 'owner-telegram', 'owner:set', { version: nextVersion(v1, withValue(DEFAULT_TUNABLES, 'risk.costRuleBps', rule), 'owner', T), pending: [], cancelled: [] }));
        }
        const { cost, calls } = recordingCost(() => {
          if (answer === THROW) {
            throw new Error('pricer broken');
          }
          return answer;
        });
        const out = await entryStep(deps(w, curve ? CURVE_READ : READ, cost), SIGNAL, verdictFor(curve ? 'pump-curve' : 'pumpswap'));
        const counted = (table: string): bigint => w.db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.['n'] as bigint;
        if (answer === THROW) {
          assert.deepEqual(out, { kind: 'not-run', code: 'step-error' });
          assert.equal(counted('intents'), 0n);
          seen.thrown += 1;
          return;
        }
        assert.equal(out.kind, 'sent');
        if (out.kind !== 'sent') {
          return;
        }
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.inAmount, out.request.plan.inAmount);
        assert.ok(Object.is(out.request.market.costBps, answer));
        if (passes(answer, rule)) {
          assert.equal(out.outcome.kind, 'approved', `rule ${rule} answer ${String(answer)}`);
          seen.approved += 1;
        } else {
          assert.deepEqual(out.outcome.kind === 'refused' ? [out.outcome.stage, out.outcome.reasons] : out.outcome.kind, ['plan', ['plan:cost-above-rule']], `rule ${rule}`);
          assert.equal(counted('approvals'), 0n);
          assert.equal(w.db.get('SELECT approved, stage FROM risk_decisions')?.['stage'], 'plan');
          seen.refused += 1;
        }
      }),
    );
    assert.ok(seen.approved >= 40 && seen.refused >= 60 && seen.thrown >= 5, JSON.stringify(seen));
  });
});
