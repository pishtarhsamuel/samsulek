// Changing the tunables (RISK_POLICY.md s.12; ARCHITECTURE.md s.8; TEST_PLAN.md s.3 item 5 and s.6
// "Live loosening by /rollback"): /set, AI proposals and their approval, /rollback, versions and the
// 24-hour wait of a live loosening, each rule at its boundary; and the fixes of review M (exit values
// wait while live, no command makes the paper model less pessimistic, stored rows and versions are
// checked strictly). Written before the engine that stores the versions and the pending rows.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  AI_COOLDOWN_MS,
  LOOSENING_DELAY_MS,
  applyDuePending,
  checkAiProposals,
  firstVersion,
  nextVersion,
  planAiApproval,
  planCancel,
  planRollback,
  planSet,
  type ChangeContext,
  type ConfigVersion,
  type PendingChange,
  type PlanResult,
  type RollbackResult,
} from '../../../src/config/changes.ts';
import { ConfigError, DEFAULT_TUNABLES, boundsOf, withValue, type TunablePath, type TunableValue, type Tunables } from '../../../src/config/tunables.ts';

const NOW = Date.UTC(2026, 10, 12, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const D = DEFAULT_TUNABLES;
const PAPER: ChangeContext = { now: NOW, liveArmed: false, liveStrategies: [] };
const LIVE: ChangeContext = { now: NOW, liveArmed: true, liveStrategies: ['crowdflow'] };
const at = (ctx: ChangeContext, now: number): ChangeContext => ({ ...ctx, now });

function ok<T extends PlanResult | RollbackResult>(result: T): Extract<T, { ok: true }> {
  assert.equal(result.ok, true, result.ok ? '' : `refused: ${result.reason}`);
  return result as Extract<T, { ok: true }>;
}

const set = (values: Tunables, path: string, value: unknown, ctx = PAPER, pending: readonly PendingChange[] = []) => planSet(values, path, value, ctx, pending);
const tweak = (changes: ReadonlyArray<readonly [TunablePath, TunableValue]>, base: Tunables = D): Tunables =>
  changes.reduce((values, [path, value]) => withValue(values, path, value), base);
/** A pending row due at `applyAt`, asked for exactly 24 hours before. */
const row = (path: TunablePath, from: TunableValue, to: TunableValue, applyAt: number, source: PendingChange['source'] = 'owner'): PendingChange => ({
  path,
  from,
  to,
  source,
  requestedAt: applyAt - LOOSENING_DELAY_MS,
  applyAt,
});

const V1 = firstVersion(D, NOW - 30 * DAY);

describe('/set', () => {
  it('in paper any value inside the bounds applies at once, either way; risk values restart no gate', () => {
    const down = ok(set(D, 'risk.tradePctBps', '500'));
    assert.deepEqual(down.applied, [{ path: 'risk.tradePctBps', from: 1_000, to: 500, safety: 'safer' }]);
    assert.equal(down.values.risk.tradePctBps, 500);
    assert.deepEqual([down.pending, down.cancelled, down.kept, down.demote, down.restartGate], [[], [], [], [], []]);
    const up = ok(set(down.values, 'risk.tradePctBps', '1000'));
    assert.deepEqual(up.applied, [{ path: 'risk.tradePctBps', from: 500, to: 1_000, safety: 'riskier' }]);
    assert.ok(Object.isFrozen(up) && Object.isFrozen(up.values) && Object.isFrozen(up.applied));
  });

  it('refuses names that are not tunables: modes, hard caps, addresses, the AI model, wrong case', () => {
    for (const name of ['crowdflow.mode', 'mode', 'risk.positionLamports', 'withdrawAddress', 'ai.model', 'risk.tradepctbps', '', 42, null]) {
      assert.deepEqual(set(D, name as string, '1'), { ok: false, reason: 'unknown-parameter' }, String(name));
    }
  });

  it('refuses a value that is not digits, or outside the bounds, or the value it already has', () => {
    assert.deepEqual(set(D, 'risk.tradePctBps', 'ten'), { ok: false, reason: 'not-a-number' });
    assert.deepEqual(set(D, 'risk.tradePctBps', '5.5'), { ok: false, reason: 'not-a-number' });
    assert.deepEqual(set(D, 'risk.tradePctBps', '1001'), { ok: false, reason: 'out-of-bounds' });
    assert.deepEqual(set(D, 'risk.tradePctBps', '99'), { ok: false, reason: 'out-of-bounds' });
    assert.deepEqual(set(D, 'risk.tradePctBps', '1000'), { ok: false, reason: 'no-change' });
    assert.equal(ok(set(D, 'momentum.minLiquidityLamports', '20000000000')).values.momentum.minLiquidityLamports, 20_000_000_000n);
  });

  it('the paper model only becomes more pessimistic', () => {
    const raised = ok(set(D, 'paper.pFailBps', '3000')).values;
    assert.deepEqual(set(raised, 'paper.pFailBps', '2500'), { ok: false, reason: 'paper-only-more-pessimistic' });
    assert.equal(ok(set(raised, 'paper.pFailBps', '3500')).values.paper.pFailBps, 3_500);
    assert.deepEqual(set(D, 'paper.competitionBpsPerLeg', '40'), { ok: false, reason: 'out-of-bounds' }); // below its floor
  });
});

describe('a live loosening waits 24 hours (RISK_POLICY.md s.12)', () => {
  const half = withValue(D, 'risk.tradePctBps', 500);

  it('a riskier risk value waits; nothing changes now; the owner is told by the engine', () => {
    const plan = ok(set(half, 'risk.tradePctBps', '1000', LIVE));
    assert.deepEqual(plan.applied, []);
    assert.equal(plan.values.risk.tradePctBps, 500);
    assert.deepEqual(plan.pending, [{ path: 'risk.tradePctBps', from: 500, to: 1_000, source: 'owner', requestedAt: NOW, applyAt: NOW + LOOSENING_DELAY_MS }]);
  });

  it('a safer risk value applies at once', () => {
    assert.equal(ok(set(D, 'risk.tradePctBps', '500', LIVE)).values.risk.tradePctBps, 500);
  });

  it('armed with no strategy live yet, or a strategy live without the flag: live either way', () => {
    assert.equal(ok(set(half, 'risk.tradePctBps', '1000', { ...LIVE, liveStrategies: [] })).pending.length, 1);
    assert.equal(ok(set(half, 'risk.tradePctBps', '1000', { ...LIVE, liveArmed: false })).pending.length, 1);
    assert.equal(ok(set(half, 'risk.tradePctBps', '1000', PAPER)).pending.length, 0);
  });

  it('every riskier risk value waits: stops, slippage, entries, positions, the landing spend, the token age', () => {
    const tight = tweak([
      ['risk.dailyStopBps', 1_000],
      ['risk.buySlippageBps', 100],
      ['risk.entriesPerDay', 4],
      ['risk.openPositions', 2],
      ['risk.landingSpendBps', 10],
      ['risk.tokenAgeMs', 600_000],
    ]);
    for (const [path, value] of [
      ['risk.dailyStopBps', '3000'],
      ['risk.buySlippageBps', '300'],
      ['risk.entriesPerDay', '12'],
      ['risk.openPositions', '4'],
      ['risk.landingSpendBps', '30'],
      ['risk.tokenAgeMs', '180000'],
    ] as const) {
      const plan = ok(set(tight, path, value, LIVE));
      assert.deepEqual([plan.applied.length, plan.pending.length], [0, 1], path);
    }
  });

  it('a looser shared exit value waits too, and so does any move of an exit value with no safer way: open live positions follow them (review M, risk finding 1)', () => {
    const stop = ok(set(D, 'exits.hardStopBps', '4000', LIVE)); // a wider stop: riskier
    assert.deepEqual([stop.applied, stop.pending.map((p) => [p.path, p.to]), stop.demote], [[], [['exits.hardStopBps', 4_000]], []]);
    for (const [path, value] of [['exits.timeStopMin', '240'], ['exits.takeProfitBps', '20000'], ['exits.trailBps', '1000']] as const) {
      const plan = ok(set(D, path, value, LIVE));
      assert.deepEqual([plan.applied.length, plan.pending.length], [0, 1], path);
    }
    // a tighter stop applies at once, and still demotes every live strategy (their gate used the old exits)
    const tighter = ok(set(D, 'exits.hardStopBps', '3000', { ...LIVE, liveStrategies: ['crowdflow', 'launch'] }));
    assert.deepEqual([tighter.applied.length, tighter.demote, tighter.restartGate], [1, ['crowdflow', 'launch'], ['crowdflow', 'momentum', 'launch']]);
    // in paper every exit value applies at once
    assert.equal(ok(set(D, 'exits.hardStopBps', '4000', PAPER)).applied.length, 1);
  });

  it("a live strategy's own signal value applies at once and demotes it; a paper strategy's restarts only its count", () => {
    const own = ok(set(D, 'crowdflow.minDistinctBuyers5m', '5', LIVE)); // looser, but crowdflow goes back to paper
    assert.equal(own.values.crowdflow.minDistinctBuyers5m, 5);
    assert.deepEqual([own.pending, own.demote, own.restartGate], [[], ['crowdflow'], ['crowdflow']]);
    const other = ok(set(D, 'launch.minHolders', '100', LIVE));
    assert.deepEqual([other.demote, other.restartGate], [[], ['launch']]);
  });

  it('the paper model applies at once, restarts every count and demotes none', () => {
    const paper = ok(set(D, 'paper.pFailBps', '2500', LIVE));
    assert.deepEqual([paper.applied.length, paper.pending, paper.demote, paper.restartGate], [1, [], [], ['crowdflow', 'momentum', 'launch']]);
  });

  it("the owner's latest word wins: a new /set of a value replaces its pending change, even back to the current value", () => {
    const first = ok(set(half, 'risk.tradePctBps', '1000', LIVE));
    const back = ok(set(half, 'risk.tradePctBps', '500', LIVE, first.pending));
    assert.deepEqual([back.applied, back.pending, back.cancelled], [[], [], first.pending]);
    const again = ok(set(half, 'risk.tradePctBps', '800', LIVE, first.pending));
    assert.deepEqual([again.pending.map((p) => p.to), again.cancelled], [[800], first.pending]);
    // a pending change of another value is left alone
    const pool = ok(set(withValue(half, 'risk.poolShareBps', 30), 'risk.poolShareBps', '50', LIVE)).pending;
    assert.deepEqual(ok(set(half, 'risk.tradePctBps', '600', LIVE, pool)).cancelled, []);
  });
});

describe('AI proposals (RISK_POLICY.md s.12; BUILD_PROMPT s.13)', () => {
  const review = (proposals: unknown, history: readonly ConfigVersion[] = [V1], pending: readonly PendingChange[] = [], values = D) => checkAiProposals(values, proposals, history, pending, NOW);
  const p = (param: string, current: unknown, proposed: unknown) => ({ param, current, proposed });

  it('a valid proposal: a marked tunable, the safer way, at most a quarter of the current value', () => {
    assert.deepEqual(review([p('risk.tradePctBps', 1_000, 800)]), { valid: [{ param: 'risk.tradePctBps', current: 1_000, proposed: 800 }], dropped: [] });
    assert.equal(review([p('momentum.minLiquidityLamports', '50000000000', '60000000000')]).valid.length, 1); // raise only, +20%
    assert.equal(review([p('crowdflow.maxRun15mBps', 10_000, 12_000)]).valid.length, 1); // either way
    assert.equal(review([p('crowdflow.maxRun15mBps', 10_000, 7_500)]).valid.length, 1);
  });

  it('never a tunable the policy does not mark for the AI, and never the paper model', () => {
    for (const [param, from, to] of [['paper.pFailBps', 2_000, 2_400], ['risk.tokenAgeMs', 180_000, 200_000], ['risk.curveProgressBps', 9_000, 8_000]] as const) {
      assert.deepEqual(review([p(param, from, to)]).dropped, [{ index: 0, reason: 'not-ai-tunable' }], param);
    }
    assert.deepEqual(review([p('crowdflow.mode', 'paper', 'live')]).dropped, [{ index: 0, reason: 'unknown-parameter' }]);
  });

  it('risk, safety and anti-sybil values and the hard stop only the safer way', () => {
    for (const [param, from, to] of [
      ['risk.entriesPerDay', 8, 9],
      ['risk.landingSpendBps', 20, 20],
      ['crowdflow.minDistinctBuyers5m', 10, 9],
      ['crowdflow.maxTopBuyerShareBps', 3_000, 3_300],
      ['momentum.minAgeMs', 86_400_000, 86_400_000],
      ['launch.minHolders', 50, 45],
      ['exits.hardStopBps', 3_500, 3_800],
    ] as const) {
      const expected = from === to ? 'no-change' : 'wrong-direction';
      assert.deepEqual(review([p(param, from, to)]).dropped, [{ index: 0, reason: expected }], param);
    }
    assert.equal(review([p('risk.landingSpendBps', 20, 25)]).valid.length, 1); // "yes": either way
  });

  it('at most a quarter of the current value, exactly; nothing from zero', () => {
    assert.equal(review([p('risk.tradePctBps', 1_000, 750)]).valid.length, 1); // 250 x 4 = 1,000
    assert.deepEqual(review([p('risk.tradePctBps', 1_000, 749)]).dropped, [{ index: 0, reason: 'change-too-large' }]);
    assert.deepEqual(review([p('momentum.minLiquidityLamports', '50000000000', '62500000001')]).dropped, [{ index: 0, reason: 'change-too-large' }]);
    assert.equal(review([p('momentum.minLiquidityLamports', '50000000000', '62500000000')]).valid.length, 1);
    const zero = withValue(D, 'crowdflow.minAccelerationBps', 0);
    assert.deepEqual(review([p('crowdflow.minAccelerationBps', 0, 1)], [V1], [], zero).dropped, [{ index: 0, reason: 'change-too-large' }]);
  });

  it('the AI must have seen the numbers the bot runs with', () => {
    assert.deepEqual(review([p('risk.tradePctBps', 900, 800)]).dropped, [{ index: 0, reason: 'stale-current' }]);
    assert.deepEqual(review([p('risk.tradePctBps', 'x', 800)]).dropped, [{ index: 0, reason: 'stale-current' }]);
  });

  it("once in 7 days per tunable, counting approved AI versions and AI changes still pending, not the owner's", () => {
    const changed = withValue(D, 'risk.tradePctBps', 900);
    const aiVersion = (when: number): ConfigVersion => ({ ...nextVersion(V1, changed, 'ai-approved', when) });
    const recent = review([p('risk.tradePctBps', 900, 800)], [V1, aiVersion(NOW - AI_COOLDOWN_MS + 1)], [], changed);
    assert.deepEqual(recent.dropped, [{ index: 0, reason: 'changed-recently' }]);
    assert.equal(review([p('risk.tradePctBps', 900, 800)], [V1, aiVersion(NOW - AI_COOLDOWN_MS)], [], changed).valid.length, 1);
    const owner = { ...nextVersion(V1, changed, 'owner', NOW - HOUR) };
    assert.equal(review([p('risk.tradePctBps', 900, 800)], [V1, owner], [], changed).valid.length, 1);
    const pendingAi = row('risk.tradePctBps', 900, 1_000, NOW + HOUR, 'ai-approved'); // asked for 23 hours ago
    assert.deepEqual(review([p('risk.tradePctBps', 900, 800)], [V1], [pendingAi], changed).dropped, [{ index: 0, reason: 'changed-recently' }]);
  });

  it('at most 3 per review and one per tunable; anything malformed is dropped, never thrown', () => {
    const many = review([p('risk.tradePctBps', 1_000, 900), p('risk.tradePctBps', 1_000, 800), null, p('risk.poolShareBps', 50, 40), p('risk.costRuleBps', 500, 400)]);
    assert.deepEqual(many.valid.map((x) => x.param), ['risk.tradePctBps']);
    assert.deepEqual(many.dropped, [
      { index: 1, reason: 'duplicate-parameter' },
      { index: 2, reason: 'malformed' },
      { index: 3, reason: 'too-many' },
      { index: 4, reason: 'too-many' },
    ]);
    assert.deepEqual(review('drop everything'), { valid: [], dropped: [{ index: 0, reason: 'malformed' }] });
    for (const bad of [800.5, -800, '8e2', '0800', null, 10n]) {
      assert.deepEqual(review([p('risk.tradePctBps', 1_000, bad)]).dropped, [{ index: 0, reason: 'not-a-number' }], String(bad));
    }
    assert.deepEqual(review([p('risk.tradePctBps', 1_000, 50)]).dropped, [{ index: 0, reason: 'out-of-bounds' }]);
  });

  it('approval re-checks every rule against the values and history at approval time', () => {
    const proposal = review([p('risk.tradePctBps', 1_000, 800)]).valid[0]!;
    const approved = ok(planAiApproval(D, proposal, [V1], PAPER, []));
    assert.deepEqual(approved.applied, [{ path: 'risk.tradePctBps', from: 1_000, to: 800, safety: 'safer' }]);
    // the owner changed it in between: the AI's numbers are stale
    assert.deepEqual(planAiApproval(withValue(D, 'risk.tradePctBps', 900), proposal, [V1], PAPER, []), { ok: false, reason: 'stale-current' });
    // a riskier "either" risk value from the AI waits 24 hours like the owner's
    const landing = review([p('risk.landingSpendBps', 20, 25)]).valid[0]!;
    const waiting = ok(planAiApproval(D, landing, [V1], LIVE, []));
    assert.deepEqual([waiting.applied, waiting.pending.map((x) => [x.path, x.to, x.source])], [[], [['risk.landingSpendBps', 25, 'ai-approved']]]);
  });
});

describe('versions', () => {
  it('the first is the default; each next one changes something, later, and undoes to the one before', () => {
    assert.deepEqual(V1, { id: 1, createdAt: NOW - 30 * DAY, author: 'default', values: D, changed: [], undoTo: null });
    const v2 = nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'owner', NOW);
    assert.deepEqual([v2.id, v2.author, v2.changed, v2.undoTo], [2, 'owner', ['risk.tradePctBps'], 1]);
    assert.ok(Object.isFrozen(v2) && Object.isFrozen(v2.changed));
    assert.throws(() => nextVersion(V1, D, 'owner', NOW), ConfigError); // changes nothing
    assert.throws(() => nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'owner', V1.createdAt - 1), ConfigError); // older
    assert.throws(() => nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'default' as 'owner', NOW), ConfigError);
    assert.throws(() => nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'owner', NOW, 2), ConfigError); // undo to itself or later
    assert.throws(() => firstVersion(D, Number.NaN), ConfigError);
  });

  it('a stored history must agree with itself (review M, risk finding 4): exact changes, no gaps, one default version, first', () => {
    const v2 = nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'owner', NOW);
    const roll = (history: unknown[]) => planRollback(history as ConfigVersion[], 2, PAPER, []);
    assert.equal(roll([V1, v2]).ok, true);
    for (const bad of [
      [V1, { ...v2, changed: ['risk.poolShareBps'] }], // says it changed another tunable
      [V1, { ...v2, changed: [] }],
      [V1, { ...v2, changed: ['risk.tradePctBps', 'risk.poolShareBps'] }],
      [V1, { ...v2, values: D, changed: [] }], // changed nothing at all
      [V1, { ...v2, id: 3 }], // a gap
      [V1, { ...v2, author: 'default' }], // only the first version is the default one
      [{ ...V1, author: 'owner' }, v2],
      [{ ...V1, changed: ['risk.tradePctBps'] }, v2],
      [{ ...V1, undoTo: 1 }, v2],
      [V1, { ...v2, createdAt: V1.createdAt - 1 }], // made before the one before it
      [V1, { ...v2, extra: 1 }], // an extra field
      [V1, Object.assign(Object.create({ evil: 1 }), v2)], // another prototype
    ]) {
      assert.throws(() => roll(bad), ConfigError);
    }
    // a gap is refused even when everything else about the versions agrees
    assert.throws(() => planRollback([V1, { ...v2, id: 3 }], 3, PAPER, []), /without gaps/);
  });
});

describe('/rollback, field by field (TEST_PLAN.md s.6)', () => {
  // v2: the owner tightened sizes and slippage and the daily stop, and raised the entries per day
  const v2Values = tweak([
    ['risk.tradePctBps', 500],
    ['risk.poolShareBps', 30],
    ['risk.buySlippageBps', 100],
    ['risk.dailyStopBps', 2_000],
    ['risk.entriesPerDay', 12],
    ['crowdflow.minDistinctBuyers5m', 20],
  ]);
  const v2 = nextVersion(V1, v2Values, 'owner', NOW - DAY);

  it('in paper, everything goes back at once', () => {
    const plan = ok(planRollback([V1, v2], 2, PAPER, []));
    assert.deepEqual(plan.values, V1.values);
    assert.deepEqual([plan.target, plan.undoTo, plan.pending, plan.kept], [1, null, [], []]);
  });

  it("live: each looser risk value waits 24 hours, the safer ones apply at once, a live strategy's value demotes it", () => {
    const plan = ok(planRollback([V1, v2], 2, LIVE, []));
    assert.deepEqual(plan.pending.map((x) => [x.path, x.from, x.to, x.source]), [
      ['risk.tradePctBps', 500, 1_000, 'rollback'],
      ['risk.poolShareBps', 30, 50, 'rollback'],
      ['risk.dailyStopBps', 2_000, 3_000, 'rollback'],
      ['risk.buySlippageBps', 100, 200, 'rollback'],
    ]);
    // the strategy value is looser too, but it applies at once because crowdflow goes back to paper
    assert.deepEqual(plan.applied.map((x) => [x.path, x.safety]), [['risk.entriesPerDay', 'safer'], ['crowdflow.minDistinctBuyers5m', 'riskier']]);
    assert.deepEqual(plan.demote, ['crowdflow']);
    // 24 hours later the pending rows apply, and the values equal the target's exactly (invariant 11)
    const v3 = nextVersion(v2, plan.values, 'rollback', NOW, plan.undoTo);
    const due = applyDuePending(v3.values, plan.pending, at(LIVE, NOW + LOOSENING_DELAY_MS));
    assert.deepEqual([due.stale, due.waiting, due.demote], [[], [], []]);
    assert.deepEqual(due.steps.at(-1)!.values, V1.values);
    assert.equal(applyDuePending(v3.values, plan.pending, at(LIVE, NOW + LOOSENING_DELAY_MS - 1)).steps.length, 0);
  });

  it('a second /rollback goes one step further back, then there is nothing left to undo', () => {
    const v3 = nextVersion(v2, withValue(v2Values, 'risk.costRuleBps', 300), 'owner', NOW);
    const back1 = ok(planRollback([V1, v2, v3], 3, PAPER, []));
    assert.deepEqual([back1.target, back1.values], [2, v2Values]);
    const v4 = nextVersion(v3, back1.values, 'rollback', NOW, back1.undoTo);
    assert.equal(v4.undoTo, 1);
    const back2 = ok(planRollback([V1, v2, v3, v4], 4, PAPER, []));
    assert.deepEqual([back2.target, back2.values], [1, D]);
    const v5 = nextVersion(v4, back2.values, 'rollback', NOW, back2.undoTo);
    assert.deepEqual(planRollback([V1, v2, v3, v4, v5], 5, PAPER, []), { ok: false, reason: 'nothing-to-roll-back' });
  });

  it('it never makes the paper model less pessimistic: such a value stays, and is reported (review M)', () => {
    const pessimistic = nextVersion(V1, tweak([['paper.pFailBps', 5_000], ['risk.tradePctBps', 500]]), 'owner', NOW - HOUR);
    for (const ctx of [PAPER, LIVE]) {
      const plan = ok(planRollback([V1, pessimistic], 2, ctx, []));
      assert.deepEqual(plan.kept, ['paper.pFailBps']);
      assert.equal(plan.values.paper.pFailBps, 5_000);
      assert.equal(plan.applied.some((x) => x.path === 'paper.pFailBps') || plan.pending.some((x) => x.path === 'paper.pFailBps'), false);
    }
    // a rollback that would only lower the paper model is refused, as /set refuses it
    const onlyPaper = nextVersion(V1, withValue(D, 'paper.pFailBps', 5_000), 'owner', NOW - HOUR);
    assert.deepEqual(planRollback([V1, onlyPaper], 2, PAPER, []), { ok: false, reason: 'paper-only-more-pessimistic' });
    // making it MORE pessimistic by rollback is fine
    const loose = nextVersion(nextVersion(V1, withValue(D, 'paper.pFailBps', 5_000), 'owner', NOW - 2 * HOUR), D, 'owner', NOW - HOUR);
    void loose; // (unreachable through /set: lowering it was refused) the target values are what count:
    const raised = nextVersion(V1, withValue(D, 'risk.tradePctBps', 500), 'owner', NOW - HOUR);
    assert.deepEqual(ok(planRollback([V1, raised], 2, PAPER, [])).kept, []);
  });

  it('it addresses every tunable, so it replaces every pending change', () => {
    const pending = [row('risk.costRuleBps', 500, 500, NOW + HOUR)];
    const plan = ok(planRollback([V1, v2], 2, PAPER, pending));
    assert.deepEqual(plan.cancelled, pending);
  });

  it('a history that cannot be right fails closed', () => {
    assert.throws(() => planRollback([V1, v2], 3, PAPER, []), ConfigError); // the active version is missing
    assert.throws(() => planRollback([v2], 2, PAPER, []), ConfigError); // the target is missing
    assert.throws(() => planRollback([v2, V1], 2, PAPER, []), ConfigError); // out of order
    assert.throws(() => planRollback([], 1, PAPER, []), ConfigError);
    assert.throws(() => planRollback([{ ...V1, id: 0 }, v2], 2, PAPER, []), ConfigError);
    assert.throws(() => planRollback([V1, { ...v2, id: 2.5 }], 2.5, PAPER, []), ConfigError);
    assert.throws(() => planRollback([V1, { ...v2, author: 'someone' as 'owner' }], 2, PAPER, []), ConfigError);
    assert.throws(() => planRollback([V1, { ...v2, undoTo: 2 }], 2, PAPER, []), ConfigError);
    assert.throws(() => planRollback([V1, { ...v2, values: { ...v2.values, modes: {} } as unknown as Tunables }], 2, PAPER, []), ConfigError);
    assert.throws(() => planRollback([V1, { ...v2, changed: ['risk.mode' as TunablePath] }], 2, PAPER, []), ConfigError);
  });
});

describe('pending rows', () => {
  it('apply when due, in the order they fall due; the rest keep waiting', () => {
    const base = tweak([['risk.tradePctBps', 500], ['risk.poolShareBps', 30]]);
    const a = row('risk.poolShareBps', 30, 50, NOW - 1);
    const b = row('risk.tradePctBps', 500, 1_000, NOW - 2);
    const c = row('risk.costRuleBps', 500, 400, NOW + 1);
    const due = applyDuePending(base, [a, b, c], PAPER);
    assert.deepEqual(due.steps.map((s) => s.change), [b, a]);
    assert.deepEqual([due.steps.at(-1)!.values.risk.tradePctBps, due.steps.at(-1)!.values.risk.poolShareBps], [1_000, 50]);
    assert.deepEqual(due.waiting, [c]);
  });

  it('a due exit value demotes every live strategy when it applies, and restarts every count', () => {
    const stop = row('exits.hardStopBps', 3_500, 4_000, NOW);
    const due = applyDuePending(D, [stop], { ...LIVE, liveStrategies: ['crowdflow', 'momentum'] });
    assert.deepEqual([due.steps.length, due.demote, due.restartGate], [1, ['crowdflow', 'momentum'], ['crowdflow', 'momentum', 'launch']]);
    assert.deepEqual(applyDuePending(D, [row('risk.costRuleBps', 500, 400, NOW)], LIVE).demote, []); // a risk value demotes none
  });

  it('a row whose value changed since, or that falls outside the bounds now, is stale and dropped', () => {
    const moved = applyDuePending(D, [row('risk.tradePctBps', 500, 1_000, NOW)], PAPER);
    assert.deepEqual([moved.steps.length, moved.stale.length], [0, 1]);
    const outside = applyDuePending(D, [row('risk.tradePctBps', 1_000, 2_000, NOW)], PAPER);
    assert.deepEqual([outside.steps.length, outside.stale.length], [0, 1]);
  });

  it('rows that cannot be right fail closed (review M, security findings 2 and 3)', () => {
    const good = row('risk.tradePctBps', 500, 1_000, NOW);
    for (const bad of [
      [good, good], // two for one tunable
      [{ ...good, path: 'risk.mode' }],
      [{ ...good, source: 'ai' }],
      [{ ...good, applyAt: good.requestedAt + LOOSENING_DELAY_MS - 1 }], // waits less than 24 hours
      [{ ...good, applyAt: good.requestedAt }],
      [{ ...good, requestedAt: NOW + 1, applyAt: NOW + 1 + LOOSENING_DELAY_MS }], // asked for after now
      [{ ...good, from: 500n }],
      [{ ...row('momentum.minLiquidityLamports', 50_000_000_000n, 40_000_000_000n, NOW), to: 40_000_000_000 }],
      [{ ...good, extra: 1 }],
      [Object.assign(Object.create({ evil: 1 }), good)],
      [null],
      'none',
    ]) {
      assert.throws(() => applyDuePending(D, bad as unknown as PendingChange[], PAPER), ConfigError, JSON.stringify(bad, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)));
    }
    // a getter is refused and never run
    let reads = 0;
    const getter = { ...good } as Record<string, unknown>;
    Object.defineProperty(getter, 'applyAt', { get: () => ((reads += 1), NOW), enumerable: true });
    assert.throws(() => applyDuePending(D, [getter] as unknown as PendingChange[], PAPER), /plain value/);
    assert.equal(reads, 0);
    // inherited fields do not count
    const inherited = Object.create(good) as PendingChange;
    assert.throws(() => applyDuePending(D, [inherited], PAPER), ConfigError);
  });
});

describe('/cancel: planCancel (6e-3, STORAGE_DESIGN s.17.4)', () => {
  const waiting = row('risk.dailyStopBps', D.risk.dailyStopBps, 2_000, NOW + HOUR);
  it("returns the tunable's waiting loosening, the rest untouched", () => {
    const other = row('exits.hardStopBps', D.exits.hardStopBps, 500, NOW + 2 * HOUR);
    assert.deepEqual(planCancel([waiting, other], 'risk.dailyStopBps', LIVE), { ok: true, cancelled: waiting });
  });
  it('refuses an unknown tunable and one with nothing waiting', () => {
    assert.deepEqual(planCancel([waiting], 'risk.noSuchThing', LIVE), { ok: false, reason: 'unknown-parameter' });
    assert.deepEqual(planCancel([waiting], 42, LIVE), { ok: false, reason: 'unknown-parameter' });
    assert.deepEqual(planCancel([waiting], 'exits.hardStopBps', LIVE), { ok: false, reason: 'nothing-to-cancel' });
    assert.deepEqual(planCancel([], 'risk.dailyStopBps', PAPER), { ok: false, reason: 'nothing-to-cancel' });
  });
  it('malformed rows and a malformed context throw, as every planner does', () => {
    assert.throws(() => planCancel([{ ...waiting, path: 'risk.noSuchThing' as TunablePath }], 'risk.dailyStopBps', LIVE), ConfigError);
    assert.throws(() => planCancel([waiting, waiting], 'risk.dailyStopBps', LIVE), ConfigError);
    assert.throws(() => planCancel([waiting], 'risk.dailyStopBps', { ...LIVE, now: Number.NaN }), ConfigError);
    assert.throws(() => planCancel([{ ...waiting, requestedAt: NOW + 1 }], 'risk.dailyStopBps', LIVE), ConfigError); // asked for after now
  });
});

describe('the context fails closed too', () => {
  it('a bad clock, flag or strategy list throws', () => {
    for (const ctx of [{ ...PAPER, now: Number.NaN }, { ...PAPER, liveArmed: 'no' }, { ...PAPER, liveStrategies: ['copy'] }, { ...PAPER, liveStrategies: 'crowdflow' }, { ...PAPER, extra: 1 }, null]) {
      assert.throws(() => planSet(D, 'risk.tradePctBps', '500', ctx as unknown as ChangeContext, []), ConfigError);
    }
    assert.throws(() => checkAiProposals(D, [], [V1], [], Number.NaN), ConfigError);
    assert.throws(() => planSet({ ...D, modes: {} } as unknown as Tunables, 'risk.tradePctBps', '500', PAPER, []), ConfigError);
  });

  it('lists are plain too: no getter, hole, extra field or other prototype in a list of strategies or rows', () => {
    let reads = 0;
    const getter: string[] = [];
    Object.defineProperty(getter, '0', { get: () => ((reads += 1), 'crowdflow'), enumerable: true, configurable: true });
    const hole = ['crowdflow', 'launch'];
    delete hole[0];
    const extra = Object.assign(['crowdflow'], { more: 1 });
    class Strategies extends Array<string> {}
    for (const list of [getter, hole, extra, Strategies.from(['crowdflow'])]) {
      assert.throws(() => planSet(D, 'risk.tradePctBps', '500', { ...PAPER, liveStrategies: list as ChangeContext['liveStrategies'] }, []), /plain list/);
    }
    assert.equal(reads, 0);
  });
});

// Phase 3 step 3d-1, P38 (PHASE3_DESIGN s.17.5 and s.17.8; RISK_POLICY.md s.12 "How the code applies
// this"): while live trading is possible, a safety-check threshold that moves any way but the safer one
// waits 24 hours, exactly as a risk value does; it demotes no strategy and restarts no go-live count.
// P: the safety group missing from the 24-hour wait.
describe('safety values (3d-1, P38): a live loosening waits 24 hours like a risk value', () => {
  const SOL = 1_000_000_000n;
  const ALL_LIVE: ChangeContext = { now: NOW, liveArmed: true, liveStrategies: ['crowdflow', 'momentum', 'launch'] };
  const LIVE_CONTEXTS: ReadonlyArray<readonly [string, ChangeContext]> = [
    ['armed, crowdflow live', LIVE],
    ['armed, no strategy live', { ...LIVE, liveStrategies: [] }],
    ['not armed, a strategy live', { ...LIVE, liveArmed: false, liveStrategies: ['launch'] }],
    ['armed, every strategy live', ALL_LIVE],
  ];
  type SafetyPath = 'safety.maxTop10ShareBps' | 'safety.maxCreatorShareBps' | 'safety.minLiquidityLamports' | 'safety.maxProbeLossBps';
  /** [path, typed value, the value it becomes]: one step and the far end, from the defaults (3,000 / 500 / 5 SOL / 100). */
  const RISKIER: ReadonlyArray<readonly [SafetyPath, string, TunableValue]> = [
    ['safety.maxTop10ShareBps', '3001', 3_001],
    ['safety.maxTop10ShareBps', '5000', 5_000],
    ['safety.maxCreatorShareBps', '501', 501],
    ['safety.maxCreatorShareBps', '1000', 1_000],
    ['safety.minLiquidityLamports', '4999999999', 5n * SOL - 1n],
    ['safety.minLiquidityLamports', '1000000000', 1n * SOL],
    ['safety.maxProbeLossBps', '101', 101],
    ['safety.maxProbeLossBps', '500', 500],
  ];
  const SAFER: ReadonlyArray<readonly [SafetyPath, string, TunableValue]> = [
    ['safety.maxTop10ShareBps', '2999', 2_999],
    ['safety.maxTop10ShareBps', '1000', 1_000],
    ['safety.maxCreatorShareBps', '499', 499],
    ['safety.maxCreatorShareBps', '0', 0],
    ['safety.minLiquidityLamports', '5000000001', 5n * SOL + 1n],
    ['safety.minLiquidityLamports', '2000000000000', 2_000n * SOL],
    ['safety.maxProbeLossBps', '99', 99],
    ['safety.maxProbeLossBps', '0', 0],
  ];
  const current = (path: SafetyPath, values: Tunables = D): TunableValue => values.safety[path.slice('safety.'.length) as keyof Tunables['safety']];

  it('while live, a riskier safety value waits 24 hours: a pending row, nothing changes now, no demotion, no restart', () => {
    for (const [label, ctx] of LIVE_CONTEXTS) {
      for (const [path, typed, to] of RISKIER) {
        const plan = ok(set(D, path, typed, ctx));
        const what = `${label}: ${path} -> ${typed}`;
        assert.deepEqual(plan.applied, [], what);
        assert.deepEqual(plan.values, D, what);
        assert.deepEqual(plan.pending, [{ path, from: current(path), to, source: 'owner', requestedAt: NOW, applyAt: NOW + LOOSENING_DELAY_MS }], what);
        assert.deepEqual([plan.demote, plan.restartGate, plan.cancelled, plan.kept], [[], [], [], []], what);
      }
    }
  });

  it('while live, a safer safety value applies at once, demotes none and restarts no count', () => {
    for (const [label, ctx] of LIVE_CONTEXTS) {
      for (const [path, typed, to] of SAFER) {
        const plan = ok(set(D, path, typed, ctx));
        const what = `${label}: ${path} -> ${typed}`;
        assert.deepEqual(plan.applied, [{ path, from: current(path), to, safety: 'safer' }], what);
        assert.equal(current(path, plan.values), to, what);
        assert.deepEqual([plan.pending, plan.demote, plan.restartGate, plan.cancelled], [[], [], [], []], what);
      }
    }
  });

  it('when not live, both ways apply at once, with no demotion and no restart', () => {
    for (const [path, typed, to] of [...RISKIER, ...SAFER]) {
      const plan = ok(set(D, path, typed, PAPER));
      assert.equal(plan.applied.length, 1, `${path} -> ${typed}`);
      assert.equal(plan.applied[0]!.to, to);
      assert.equal(current(path, plan.values), to);
      assert.deepEqual([plan.pending, plan.demote, plan.restartGate], [[], [], []], `${path} -> ${typed}`);
    }
  });

  it('the same effects as a risk value, in every context and either way (mirror of the risk tests)', () => {
    const halfRisk = withValue(D, 'risk.tradePctBps', 500);
    for (const ctx of [PAPER, LIVE, ALL_LIVE]) {
      const riskierRisk = ok(set(halfRisk, 'risk.tradePctBps', '1000', ctx));
      const saferRisk = ok(set(D, 'risk.tradePctBps', '500', ctx));
      const riskierSafety = ok(set(D, 'safety.minLiquidityLamports', '1000000000', ctx));
      const saferSafety = ok(set(D, 'safety.maxTop10ShareBps', '2000', ctx));
      const shape = (plan: Extract<PlanResult, { ok: true }>) => [plan.applied.length, plan.pending.length, plan.demote, plan.restartGate];
      assert.deepEqual(shape(riskierSafety), shape(riskierRisk), JSON.stringify(ctx));
      assert.deepEqual(shape(saferSafety), shape(saferRisk), JSON.stringify(ctx));
    }
  });

  it('a waiting safety loosening applies when due (not a millisecond before), demoting none; /cancel and a new /set replace it', () => {
    for (const [path, typed, to] of RISKIER) {
      const waiting = ok(set(D, path, typed, ALL_LIVE)).pending;
      assert.equal(waiting.length, 1, path);
      const early = applyDuePending(D, waiting, at(ALL_LIVE, NOW + LOOSENING_DELAY_MS - 1));
      assert.deepEqual([early.steps.length, early.waiting, early.stale], [0, waiting, []], path);
      const due = applyDuePending(D, waiting, at(ALL_LIVE, NOW + LOOSENING_DELAY_MS));
      assert.deepEqual([due.steps.length, due.waiting, due.stale, due.demote, due.restartGate], [1, [], [], [], []], path);
      assert.equal(current(path, due.steps.at(-1)!.values), to, path);
      assert.deepEqual(planCancel(waiting, path, ALL_LIVE), { ok: true, cancelled: waiting[0] }, path);
      // the owner's latest word wins: setting the current value again cancels the waiting change
      const back = ok(set(D, path, String(current(path)), ALL_LIVE, waiting));
      assert.deepEqual([back.applied, back.pending, back.cancelled], [[], [], waiting], path);
    }
  });

  it('a /set of a safety value either way, inside the bounds, in any context (property)', () => {
    const lowerIsSafer = ['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.maxProbeLossBps'] as const;
    const numberMoves = lowerIsSafer.map((path) => {
      const [min, max] = boundsOf(path) as readonly [number, number];
      return fc.tuple(fc.constant<SafetyPath>(path), fc.integer({ min, max }), fc.integer({ min, max })).map(([p, a, b]): readonly [SafetyPath, TunableValue, TunableValue] => [p, a, b]);
    });
    const lamportMove = fc
      .tuple(fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }), fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }))
      .map(([a, b]): readonly [SafetyPath, TunableValue, TunableValue] => ['safety.minLiquidityLamports', a, b]);
    const move = fc.oneof(...numberMoves, lamportMove).filter(([, a, b]) => a !== b);
    const context = fc.constantFrom<ChangeContext>(PAPER, ...LIVE_CONTEXTS.map(([, ctx]) => ctx));
    fc.assert(
      fc.property(move, context, ([path, from, to], ctx) => {
        const base = withValue(D, path, from);
        const plan = ok(set(base, path, String(to), ctx));
        const safer = path === 'safety.minLiquidityLamports' ? to > from : to < from;
        const live = ctx.liveArmed || ctx.liveStrategies.length > 0;
        if (live && !safer) {
          assert.deepEqual(plan.applied, []);
          assert.deepEqual(plan.values, base);
          assert.deepEqual(plan.pending, [{ path, from, to, source: 'owner', requestedAt: NOW, applyAt: NOW + LOOSENING_DELAY_MS }]);
        } else {
          assert.deepEqual(plan.applied, [{ path, from, to, safety: safer ? 'safer' : 'riskier' }]);
          assert.equal(current(path, plan.values), to);
          assert.deepEqual(plan.pending, []);
        }
        assert.deepEqual([plan.demote, plan.restartGate], [[], []]);
      }),
      { numRuns: 400 },
    );
  });

  describe('AI proposals on a safety value: only the safer way, at most a quarter of the current value', () => {
    const review = (param: string, cur: unknown, proposed: unknown, values: Tunables = D) =>
      checkAiProposals(values, [{ param, current: cur, proposed }], [V1], [], NOW);
    const dropped = (reason: string) => [{ index: 0, reason }];

    it('the safer way, up to a quarter exactly, is valid; one past the quarter is too large', () => {
      assert.equal(review('safety.maxTop10ShareBps', 3_000, 2_250).valid.length, 1); // 750 x 4 = 3,000
      assert.deepEqual(review('safety.maxTop10ShareBps', 3_000, 2_249).dropped, dropped('change-too-large'));
      assert.equal(review('safety.maxCreatorShareBps', 500, 375).valid.length, 1);
      assert.deepEqual(review('safety.maxCreatorShareBps', 500, 374).dropped, dropped('change-too-large'));
      assert.equal(review('safety.maxProbeLossBps', 100, 75).valid.length, 1);
      assert.deepEqual(review('safety.maxProbeLossBps', 100, 74).dropped, dropped('change-too-large'));
      assert.equal(review('safety.minLiquidityLamports', '5000000000', '6250000000').valid.length, 1); // +25%
      assert.deepEqual(review('safety.minLiquidityLamports', '5000000000', '6250000001').dropped, dropped('change-too-large'));
    });

    it('the riskier way is the wrong direction, however small; the same value is no change', () => {
      assert.deepEqual(review('safety.maxTop10ShareBps', 3_000, 3_001).dropped, dropped('wrong-direction'));
      assert.deepEqual(review('safety.maxCreatorShareBps', 500, 501).dropped, dropped('wrong-direction'));
      assert.deepEqual(review('safety.maxProbeLossBps', 100, 101).dropped, dropped('wrong-direction'));
      assert.deepEqual(review('safety.minLiquidityLamports', '5000000000', '4999999999').dropped, dropped('wrong-direction'));
      assert.deepEqual(review('safety.maxTop10ShareBps', 3_000, 3_000).dropped, dropped('no-change'));
      assert.deepEqual(review('safety.minLiquidityLamports', '5000000000', '5000000000').dropped, dropped('no-change'));
      // far the riskier way: never valid, whichever rule refuses it first
      assert.equal(review('safety.maxTop10ShareBps', 3_000, 5_000).valid.length, 0);
      assert.equal(review('safety.minLiquidityLamports', '5000000000', '1000000000').valid.length, 0);
      // at 0 nothing moves, not even to 1
      const zero = withValue(D, 'safety.maxProbeLossBps', 0);
      assert.equal(review('safety.maxProbeLossBps', 0, 1, zero).valid.length, 0);
    });

    it('an approved safer safety proposal applies at once while live, demoting none and restarting no count', () => {
      const proposal = review('safety.maxTop10ShareBps', 3_000, 2_500).valid[0]!;
      const approved = ok(planAiApproval(D, proposal, [V1], ALL_LIVE, []));
      assert.deepEqual(approved.applied, [{ path: 'safety.maxTop10ShareBps', from: 3_000, to: 2_500, safety: 'safer' }]);
      assert.deepEqual([approved.pending, approved.demote, approved.restartGate], [[], [], []]);
      const liquidity = review('safety.minLiquidityLamports', '5000000000', '6000000000').valid[0]!;
      const raised = ok(planAiApproval(D, liquidity, [V1], ALL_LIVE, []));
      assert.deepEqual(raised.applied, [{ path: 'safety.minLiquidityLamports', from: 5n * SOL, to: 6n * SOL, safety: 'safer' }]);
      assert.deepEqual([raised.pending, raised.demote, raised.restartGate], [[], [], []]);
    });

    it('valid exactly when safer and within a quarter (property)', () => {
      const lowerIsSafer = ['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.maxProbeLossBps'] as const;
      fc.assert(
        fc.property(fc.constantFrom(...lowerIsSafer), fc.nat(), fc.nat(), (path, a, b) => {
          const [min, max] = boundsOf(path) as readonly [number, number];
          const from = min + (a % (max - min + 1));
          const to = min + (b % (max - min + 1));
          const result = review(path, from, to, withValue(D, path, from));
          const expectValid = to < from && (from - to) * 4 <= from;
          assert.equal(result.valid.length, expectValid ? 1 : 0, `${path} ${from} -> ${to}`);
          if (to > from && (to - from) * 4 <= from) {
            assert.deepEqual(result.dropped, dropped('wrong-direction'));
          }
        }),
        { numRuns: 400 },
      );
      fc.assert(
        fc.property(fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }), fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }), (from, to) => {
          const result = review('safety.minLiquidityLamports', String(from), String(to), withValue(D, 'safety.minLiquidityLamports', from));
          const expectValid = to > from && (to - from) * 4n <= from;
          assert.equal(result.valid.length, expectValid ? 1 : 0, `${from} -> ${to}`);
          if (to < from && (from - to) * 4n <= from) {
            assert.deepEqual(result.dropped, dropped('wrong-direction'));
          }
        }),
        { numRuns: 400 },
      );
    });
  });

  describe('/rollback compares the safety fields the same way', () => {
    // v2: the owner tightened the top-10 share and the liquidity floor, and loosened the creator share and the probe loss
    const v2Values = tweak([
      ['safety.maxTop10ShareBps', 2_000],
      ['safety.maxCreatorShareBps', 1_000],
      ['safety.minLiquidityLamports', 10n * SOL],
      ['safety.maxProbeLossBps', 300],
    ]);
    const v2 = nextVersion(V1, v2Values, 'owner', NOW - DAY);
    const byPath = <T extends { readonly path: TunablePath }>(list: readonly T[]): T[] => [...list].sort((x, y) => x.path.localeCompare(y.path));

    it('live: each looser safety field waits 24 hours, each safer one applies at once; no demotion, no restart', () => {
      const plan = ok(planRollback([V1, v2], 2, ALL_LIVE, []));
      assert.deepEqual(byPath(plan.pending), byPath([
        { path: 'safety.maxTop10ShareBps', from: 2_000, to: 3_000, source: 'rollback', requestedAt: NOW, applyAt: NOW + LOOSENING_DELAY_MS },
        { path: 'safety.minLiquidityLamports', from: 10n * SOL, to: 5n * SOL, source: 'rollback', requestedAt: NOW, applyAt: NOW + LOOSENING_DELAY_MS },
      ]));
      assert.deepEqual(byPath(plan.applied), byPath([
        { path: 'safety.maxCreatorShareBps', from: 1_000, to: 500, safety: 'safer' },
        { path: 'safety.maxProbeLossBps', from: 300, to: 100, safety: 'safer' },
      ]));
      assert.deepEqual({ ...plan.values.safety }, { maxTop10ShareBps: 2_000, maxCreatorShareBps: 500, minLiquidityLamports: 10n * SOL, maxProbeLossBps: 100 });
      assert.deepEqual([plan.demote, plan.restartGate, plan.kept], [[], [], []]);
      // 24 hours later the waiting fields apply and the values are the target's exactly
      const due = applyDuePending(plan.values, plan.pending, at(ALL_LIVE, NOW + LOOSENING_DELAY_MS));
      assert.deepEqual([due.stale, due.waiting, due.demote, due.restartGate], [[], [], [], []]);
      assert.deepEqual(due.steps.at(-1)!.values, V1.values);
    });

    it('not live: everything goes back at once', () => {
      const plan = ok(planRollback([V1, v2], 2, PAPER, []));
      assert.deepEqual(plan.values, V1.values);
      assert.deepEqual([plan.pending, plan.demote, plan.restartGate], [[], [], []]);
      assert.equal(plan.applied.length, 4);
    });
  });
});
