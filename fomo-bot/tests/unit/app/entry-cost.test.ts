// Step 3e-4 (PHASE3_DESIGN s.18.7 "The gap, and the least change (3e-4)", s.18.1, s.18.13's 3e-4 row; RISK_POLICY
// limit 14): the cost rule's figure in the entry step. After quotedOut the entry step computes
// costBps = deps.cost.costBpsAt(read, inAmount, rent) on its own read at the plan's inAmount and puts it in the buy
// market; T1 refuses a buy whose figure is null or above min(the tunable, HARD 500) ('plan:cost-above-rule'), records
// the refusal and spends the window. exitPlanCapsOf carries the tunable as PlanCaps.costRuleBps. In production the
// kept rent is null (C93), so entryCostOf answers null and every real entry is refused here: intended until U36.
// Written from the design text before the 3e-4 code exists (D14), on the approval world of tx-world.ts. Every
// address below is fake ('PoolA', 'MintA') or made of the public fee sets of VERIFIED_FACTS s.13.
//
// Readings R1 to R8 are tests/unit/risk/cost-rule.test.ts's; this file adds (each the reading closest to the text,
// and the stricter one where the text is open):
// - R9  the entry step calls deps.cost.costBpsAt exactly once for an intent it sends to T1, with three arguments:
//       the checked read (the frozen copy the quote priced, from the step's one pool read), the plan's inAmount (the
//       preview's size; the pool minimum when the preview refused) and the token account's rent from the rent cache
//       (accountRent.rentFor(tokenAccountBytes)), never the wSOL helper's rent.
// - R10 the step judges nothing itself: deps.cost's answer goes into the request's market as costBps unchanged,
//       whatever it is, and T1 decides (refuses at 'plan', records the refusal, the window spent, nothing minted).
// - R11 the figure is computed after quotedOut, so no not-run calls deps.cost (latched, slot-unknown, bad-request,
//       duplicate, pool-read-failed, wrong-read, bad-read, rent-unknown, preview-error, stale-read, no-quote).
// - R12 a deps.cost that throws, is missing, or has no costBpsAt is 'step-error' with the file's existing fault
//       (error:unexpected, bug, t1-buy) and nothing recorded, as for a throwing fee or id source; it is never
//       turned into a null figure by the step.
// - R13 EntryCost is declared and exported in app/entry-step.ts; app/data-plane.ts declares none (it imports it).
// - R14 exitPlanCapsOf(t).costRuleBps is t.risk.costRuleBps (buyCapsOf's plan caps by way of it); T1's buy caps come
//       from the active config version, so a lowered tunable (200) applies to the next entry.
// - R15 the production wiring (entryCostOf with COST_RULES' kept rent, null) refuses every entry, pool or curve, at
//       T1 with exactly 'plan:cost-above-rule', recorded.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { entryIntentId } from '../../../src/app/approve-tx.ts';
import { buyCapsOf, exitPlanCapsOf } from '../../../src/app/caps.ts';
import { entryCostOf } from '../../../src/app/data-plane.ts';
import { entryStep, type EntryCost, type EntrySignal, type EntryStepDeps, type EntryStepOutcome, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { firstVersion, nextVersion } from '../../../src/config/changes.ts';
import { DEFAULT_TUNABLES, boundsOf, withValue, type Tunables } from '../../../src/config/tunables.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import { NO_OVERLAY, exactOut, exactQuote, type PoolRead } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { planProblems, type PlanContext } from '../../../src/risk/recheck.ts';
import { costAt, poolCost } from '../../../src/safety/cost.ts';
import { writeOwnerConfig } from '../../../src/storage/repo-owner.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refSwapBuyExactQuoteIn } from '../../reference/venue-chain.ts';
import { WSOL, passingContext } from '../risk/fixtures.ts';
import { LIVE_POOL, P30, RENT_170_NOW } from '../safety/cost-fixtures.ts';
import { KEPT_RENT_ZERO_COST, recordingCost, type CostCall } from './entry-cost-fixtures.ts';
import { SLOT, WINDOW, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: bps(lp), protocolBps: bps(protocol), creatorBps: bps(creator) });
const LOW = fp(20, 5, 75);
const HIGH = fp(25, 5, 95);
const POOL = Object.freeze({ id: 'PoolA', venue: 'pumpswap' as const, quoteMint: WSOL });
/** entry-step.test.ts's pool: 20 SOL, 10^15 tokens, fresh for SLOT 1,005. */
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: Object.freeze([LOW, HIGH]), all: Object.freeze([LOW, HIGH]) }),
  feeConfigSlot: slot(995n),
  curve: null,
});
const CURVE_SETS = Object.freeze([fp(0, 95, 30), fp(0, 195, 30)]);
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
const VERDICT: SafetyVerdict = Object.freeze({
  pool: POOL,
  poolMinTrade: lamports(20_000_000n),
  newPositionP95ExitCost: lamports(125_000n),
  wsolHelper: false,
  tokenAccountBytes: 165,
});
const ACCOUNT_RENT = lamports(2_074_080n); // the token account's; the wSOL helper's (tx-world's RENT) is 2,039,280
const INTENT = entryIntentId('momentum', 'MintA', WINDOW);

interface Rig {
  readonly w: TxWorld;
  readonly deps: EntryStepDeps;
  /** Every pool read the step asked for. */
  readonly reads: unknown[];
}

/** The entry step's deps on a tx world: `read` answers the pool reads in turn (the last one repeats). */
function rig(o: { readonly cost?: unknown; readonly reads?: readonly unknown[]; readonly bytes?: number; readonly rent?: Lamports | null; readonly w?: TxWorld } = {}): Rig {
  const w = o.w ?? txWorld();
  const answers = o.reads ?? [READ];
  const reads: unknown[] = [];
  const bytes = o.bytes ?? 165;
  const rent = o.rent === undefined ? ACCOUNT_RENT : o.rent;
  let n = 0;
  const deps = {
    engine: w.deps,
    pools: {
      read: (): Promise<PoolRead | null> => {
        const a = answers[Math.min(reads.length, answers.length - 1)];
        reads.push(a);
        return a === 'throw' ? Promise.reject(new Error('node down')) : Promise.resolve(a as PoolRead | null);
      },
    },
    fees: { p75: () => microLamportsPerCu(100_000n) },
    accountRent: { rentFor: (b: number) => (b === bytes ? rent : null) },
    ...('cost' in o ? { cost: o.cost } : { cost: { costBpsAt: () => 450 } }),
    observe: () => undefined,
    ids: {
      positionId: () => `ps_${(n += 1).toString(16).padStart(32, '0')}`,
      orderId: () => `or_${(n += 1).toString(16).padStart(32, '0')}`,
    },
  } as EntryStepDeps;
  return { w, deps, reads };
}

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
const count = (w: TxWorld, table: string): bigint => w.db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.['n'] as bigint;
const decisionOf = (w: TxWorld, intentId = INTENT): { approved: unknown; stage: unknown; reasons: unknown; size: unknown } | undefined => {
  const d = w.db.get('SELECT approved, stage, reasons_json, size FROM risk_decisions WHERE intent_id = ?', intentId);
  return d === undefined ? undefined : { approved: d['approved'], stage: d['stage'], reasons: JSON.parse(String(d['reasons_json'])) as unknown, size: d['size'] };
};

type Sent = Extract<EntryStepOutcome, { kind: 'sent' }>;
function sent(out: EntryStepOutcome): Sent {
  assert.equal(out.kind, 'sent', show(out));
  return out as Sent;
}

/** T1 refused this entry for the cost rule alone, recorded it, and minted nothing. */
function refusedForCost(r: Rig, out: EntryStepOutcome, label: string): Sent {
  const s = sent(out);
  assert.deepEqual(s.outcome, { kind: 'refused', intentId: INTENT, stage: 'plan', reasons: ['plan:cost-above-rule'] }, `${label}: ${show(s.outcome)}`);
  const d = decisionOf(r.w);
  assert.deepEqual([d?.approved, d?.stage, d?.reasons], [0n, 'plan', { reasons: ['plan:cost-above-rule'] }], label);
  assert.equal(count(r.w, 'intents'), 1n, `${label}: the window is spent`);
  assert.equal(count(r.w, 'approvals'), 0n, `${label}: nothing minted`);
  assert.equal(count(r.w, 'positions'), 0n, label);
  return s;
}

function approved(out: EntryStepOutcome, label: string): Sent {
  const s = sent(out);
  assert.equal(s.outcome.kind, 'approved', `${label}: ${show(s.outcome)}`);
  return s;
}

const tunablesAt = (rule: number): Tunables => withValue(DEFAULT_TUNABLES, 'risk.costRuleBps', rule);

/** The risk fixtures' passing buy (tests/unit/risk/cost-rule.test.ts's BUY). */
const BUY_PLAN: OrderPlan = Object.freeze({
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
  tip: Object.freeze({ path: 'jito' as const, lamports: lamports(1_000n) }),
  rentLamports: lamports(1_488_440n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 990n,
  lastValidBlockHeight: null,
});

/** The active config of the world, with the cost rule's tunable at `rule` (lower-only: an owner change applies now). */
function setRule(w: TxWorld, rule: number): void {
  const v1 = firstVersion(DEFAULT_TUNABLES, T); // setUpDb's version
  w.db.transaction((tx) => writeOwnerConfig(tx, T, 'owner-telegram', 'owner:set', { version: nextVersion(v1, tunablesAt(rule), 'owner', T), pending: [], cancelled: [] }));
}

// ---------------------------------------------------------------- caps and the type's home

describe('3e-4: the caps carry the cost rule (R14), and EntryCost lives in the entry step (R13)', () => {
  it('exitPlanCapsOf and buyCapsOf\'s plan caps carry t.risk.costRuleBps at every value of its bounds (P: a constant, the field missing)', () => {
    const [lo, hi] = boundsOf('risk.costRuleBps');
    assert.deepEqual([lo, hi], [200, 500]);
    for (const rule of [200, 201, 350, 499, 500]) {
      const t = tunablesAt(rule);
      assert.equal(exitPlanCapsOf(t).costRuleBps, rule, String(rule));
      assert.equal(buyCapsOf(t, lamports(2_039_280n)).plan.costRuleBps, rule, String(rule));
      assert.ok(exitPlanCapsOf(t).costRuleBps <= HARD_CAPS.costRuleBps);
    }
    assert.equal(exitPlanCapsOf(DEFAULT_TUNABLES).costRuleBps, DEFAULT_TUNABLES.risk.costRuleBps);
  });

  it('a buy re-checked with exitPlanCapsOf\'s rule meets the tunable: at the rule it passes, one above it is refused', () => {
    for (const rule of [200, 350, 500]) {
      const base = passingContext(BUY_PLAN);
      const ctx = (figure: number): PlanContext => ({ ...base, caps: { ...base.caps, costRuleBps: exitPlanCapsOf(tunablesAt(rule)).costRuleBps }, buy: { ...(base.buy as NonNullable<PlanContext['buy']>), costBps: figure } });
      assert.deepEqual(planProblems(BUY_PLAN, ctx(rule)), [], String(rule));
      assert.deepEqual(planProblems(BUY_PLAN, ctx(rule + 1)), ['cost-above-rule'], String(rule));
    }
  });

  it('EntryCost is declared in app/entry-step.ts (exported, costBpsAt with read, inAmount, rent) and nowhere in app/data-plane.ts', () => {
    const declared = (file: string): { exported: boolean; params: string[] }[] => {
      const p = path.resolve(import.meta.dirname, '../../../src/app', file);
      const source = ts.createSourceFile(file, readFileSync(p, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const out: { exported: boolean; params: string[] }[] = [];
      const walk = (n: ts.Node): void => {
        if ((ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name.text === 'EntryCost') {
          const exported = (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
          const params: string[] = [];
          if (ts.isInterfaceDeclaration(n)) {
            for (const m of n.members) {
              if ((ts.isMethodSignature(m) || ts.isPropertySignature(m)) && m.name.getText(source) === 'costBpsAt' && ts.isMethodSignature(m)) {
                params.push(...m.parameters.map((x) => x.name.getText(source)));
              }
            }
          }
          out.push({ exported, params });
        }
        ts.forEachChild(n, walk);
      };
      walk(source);
      return out;
    };
    assert.deepEqual(declared('entry-step.ts'), [{ exported: true, params: ['read', 'inAmount', 'tokenAccountRent'] }]);
    assert.deepEqual(declared('data-plane.ts'), []);
    // and entryCostOf's answer is an EntryCost of the entry step's (a compile-time fact; the call runs too)
    const c: EntryCost = entryCostOf(() => DEFAULT_TUNABLES);
    assert.equal(typeof c.costBpsAt, 'function');
  });
});

// ---------------------------------------------------------------- the figure's inputs

describe('3e-4: the entry step\'s figure, at the plan\'s inAmount on its own read (R9, R10)', () => {
  it('a passing preview: one call, at the plan\'s inAmount (the preview\'s size, not the pool minimum), the account\'s rent, the checked read (P: at poolMinTrade, the wSOL rent)', async () => {
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost });
    const s = approved(await entryStep(r.deps, SIGNAL, VERDICT), 'pass');
    const plan = s.outcome.kind === 'approved' ? s.outcome.plan : assert.fail('approved');
    assert.equal(calls.length, 1, show(calls));
    const [c] = calls as [CostCall];
    assert.equal(c.args, 3);
    assert.equal(c.inAmount, plan.inAmount);
    assert.equal(c.inAmount, s.request.plan.inAmount);
    assert.equal(String(c.inAmount), decisionOf(r.w)?.size, 'T1\'s own size');
    assert.notEqual(c.inAmount, VERDICT.poolMinTrade, 'not the pool minimum');
    assert.ok(c.inAmount > 20_000_000n);
    assert.equal(c.rent, ACCOUNT_RENT);
    assert.notEqual(c.rent, r.w.rent.value);
    // the read: the checked copy of the step's one read, the one the quote priced
    assert.equal(r.reads.length, 1);
    assert.ok(Object.isFrozen(c.read));
    assert.deepEqual({ ...c.read }, { ...READ });
    assert.equal(exactOut('buy', c.inAmount, c.read, NO_OVERLAY), plan.expectedOut);
    assert.equal(s.request.market.costBps, 450);
  });

  it('the read is the checked copy, never the raw object read again (a getter that changes its answer; P: the raw read, a second pool read)', async () => {
    let gets = 0;
    const raw = Object.defineProperty({ ...READ }, 'tokenReserve', {
      enumerable: true,
      get: () => ((gets += 1) === 1 ? tokenUnits(10n ** 15n) : tokenUnits(10n ** 14n)),
    });
    const second: PoolRead = { ...READ, tokenReserve: tokenUnits(10n ** 14n) }; // what a second pool read would see
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost, reads: [raw, second] });
    const s = approved(await entryStep(r.deps, SIGNAL, VERDICT), 'getter');
    assert.equal(r.reads.length, 1, 'one pool read');
    assert.equal(calls.length, 1);
    const read = (calls[0] as CostCall).read;
    assert.ok(Object.isFrozen(read));
    assert.notEqual(read, raw);
    assert.equal(read.tokenReserve, 10n ** 15n);
    assert.equal(read.tokenReserve, 10n ** 15n, 'and again: a plain field');
    // the plan was priced on the same 10^15 tokens
    const out = refSwapBuyExactQuoteIn(20_000_000_000n, 10n ** 15n, s.request.plan.inAmount, 25n, 5n, 95n).out;
    assert.equal(s.request.plan.expectedOut, out);
  });

  it('a refused preview (KILL): the figure at the pool minimum, the plan\'s inAmount; T1 refuses on its blocks first', async () => {
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost });
    r.w.sentinel.on = true;
    r.w.latch.markKill();
    const s = sent(await entryStep(r.deps, SIGNAL, VERDICT));
    assert.equal(s.previewed, false);
    assert.equal(s.outcome.kind === 'refused' ? s.outcome.stage : 'approved', 'blocked');
    assert.equal(calls.length, 1);
    assert.equal((calls[0] as CostCall).inAmount, 20_000_000n);
    assert.equal(s.request.plan.inAmount, 20_000_000n);
    assert.equal(s.request.market.costBps, 450);
  });

  it('a curve read: the figure on the curve read at the plan\'s size', async () => {
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost, reads: [CURVE_READ] });
    const s = sent(await entryStep(r.deps, SIGNAL, { ...VERDICT, pool: { ...POOL, venue: 'pump-curve' } }));
    assert.equal(calls.length, 1);
    const c = calls[0] as CostCall;
    assert.deepEqual([c.read.venue, c.read.curve?.virtualQuote, c.inAmount, c.rent], ['pump-curve', 30_000_000_000n, s.request.plan.inAmount, ACCOUNT_RENT]);
  });

  it('the figure follows the rent cache per account size: 170 bytes, 2,089,320 (P: a fixed rent)', async () => {
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost, bytes: 170, rent: lamports(2_089_320n) });
    approved(await entryStep(r.deps, SIGNAL, { ...VERDICT, tokenAccountBytes: 170 }), '170');
    assert.equal((calls[0] as CostCall).rent, 2_089_320n);
  });
});

// ---------------------------------------------------------------- T1 judges the figure

describe('3e-4: T1 judges the step\'s figure (R10, R14)', () => {
  it('at or under the rule (0, 1, 449, 450, 499, 500) the entry is approved, the figure in the request', async () => {
    for (const figure of [0, 1, 449, 450, 499, 500]) {
      const r = rig({ cost: { costBpsAt: () => figure } });
      const s = approved(await entryStep(r.deps, SIGNAL, VERDICT), String(figure));
      assert.equal(s.request.market.costBps, figure);
      assert.equal(decisionOf(r.w)?.approved, 1n);
    }
  });

  it('above the rule, null, or not a whole number of bps: sent, refused at the plan for the cost rule alone, recorded, the window spent (P: `<`, null passes)', async () => {
    const answers: readonly unknown[] = [501, 502, 1_000, 10_000, Number.MAX_SAFE_INTEGER, null, undefined, 450.5, 0.5, -1, -0, NaN, Infinity, -Infinity, '450', 450n, {}, [], true, Promise.resolve(450)];
    for (const answer of answers) {
      if (Object.is(answer, -0)) {
        continue; // -0 is a safe integer >= 0 (0): it passes; kept in the list to say so
      }
      const r = rig({ cost: { costBpsAt: () => answer } });
      const s = refusedForCost(r, await entryStep(r.deps, SIGNAL, VERDICT), show(answer) ?? String(answer));
      assert.ok(Object.is(s.request.market.costBps, answer), `R10: unchanged: ${String(answer)}`);
      assert.equal(s.previewed, true);
    }
  });

  it('the tunable lowered to 200 (the active config): 200 approved; 201 and 450 refused for the cost rule (P: the tunable ignored)', async () => {
    for (const [figure, pass] of [[200, true], [201, false], [450, false], [500, false]] as const) {
      const w = txWorld();
      setRule(w, 200);
      const r = rig({ w, cost: { costBpsAt: () => figure } });
      const out = await entryStep(r.deps, SIGNAL, VERDICT);
      if (pass) {
        approved(out, String(figure));
      } else {
        refusedForCost(r, out, String(figure));
      }
    }
  });

  it('a figure that changes between calls is read once: the step\'s one call decides (P: a second call)', async () => {
    let n = 0;
    const r = rig({ cost: { costBpsAt: () => ((n += 1) === 1 ? 450 : 10_000) } });
    approved(await entryStep(r.deps, SIGNAL, VERDICT), 'first 450');
    assert.equal(n, 1);
    let m = 0;
    const r2 = rig({ cost: { costBpsAt: () => ((m += 1) === 1 ? 10_000 : 450) } });
    refusedForCost(r2, await entryStep(r2.deps, SIGNAL, VERDICT), 'first 10,000');
    assert.equal(m, 1);
  });
});

// ---------------------------------------------------------------- when the figure is not computed

describe('3e-4: no not-run computes the figure; a broken cost source is a step error (R11, R12)', () => {
  it('latched, slot-unknown, bad-request, duplicate, a failed, wrong or bad read, an unknown rent, a preview error, a stale read, no quote: deps.cost never called', async () => {
    const cases: readonly [string, (r: Rig) => void, unknown?][] = [
      ['latched', (r) => r.w.latch.set('storage')],
      ['slot-unknown', (r) => void (r.w.slot.value = null)],
      ['bad-request', () => undefined, { ...SIGNAL, strategy: 'copy' }],
      ['pool-read-failed', () => undefined, 'read:null'],
      ['pool-read-failed', () => undefined, 'read:throw'],
      ['wrong-read', () => undefined, { ...READ, pool: 'PoolB' }],
      ['bad-read', () => undefined, { ...READ, fees: undefined }],
      ['rent-unknown', (r) => void (r.w.rent.value = null)],
      ['rent-unknown', () => undefined, 'rent:null'],
      ['preview-error', (r) => r.w.clock.advance(31_000)],
      ['stale-read', () => undefined, { ...READ, contextSlot: slot(SLOT - 24n) }],
      ['stale-read', () => undefined, { ...READ, contextSlot: slot(SLOT + 1n) }],
      ['no-quote', () => undefined, { ...READ, tokenReserve: tokenUnits(0n) }],
    ];
    for (const [code, set, extra] of cases) {
      const { cost, calls } = recordingCost(() => 450);
      const read = extra === 'read:null' ? null : extra === 'read:throw' ? 'throw' : typeof extra === 'object' && extra !== null && 'venue' in extra ? extra : READ;
      const r = rig({ cost, reads: [read], ...(extra === 'rent:null' ? { rent: null } : {}) });
      set(r);
      const signal = typeof extra === 'object' && extra !== null && 'strategy' in extra ? (extra as EntrySignal) : SIGNAL;
      assert.deepEqual(await entryStep(r.deps, signal, VERDICT), { kind: 'not-run', code }, code);
      assert.deepEqual(calls, [], code);
      assert.equal(count(r.w, 'intents'), 0n, code);
    }
    // the same window again: duplicate, and the second step does not price
    const { cost, calls } = recordingCost(() => 450);
    const r = rig({ cost });
    await entryStep(r.deps, SIGNAL, VERDICT);
    assert.equal(calls.length, 1);
    assert.deepEqual(await entryStep(r.deps, SIGNAL, VERDICT), { kind: 'duplicate', intentId: INTENT });
    assert.equal(calls.length, 1);
  });

  it('a cost source that throws, is missing, or has no costBpsAt: step-error, a bug fault at t1-buy, nothing recorded (P: a throw read as null and recorded)', async () => {
    const sources: readonly [string, unknown][] = [
      ['throws', { costBpsAt: (): never => { throw new Error('pricer broken'); } }],
      ['throws a TypeError', { costBpsAt: (): never => { throw new TypeError('bad'); } }],
      ['missing', undefined],
      ['no costBpsAt', {}],
      ['costBpsAt not a function', { costBpsAt: 450 }],
      ['a getter that throws', Object.defineProperty({}, 'costBpsAt', { get: (): never => { throw new Error('boom'); } })],
    ];
    for (const [name, cost] of sources) {
      const r = rig({ cost });
      assert.deepEqual(await entryStep(r.deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'step-error' }, name);
      assert.deepEqual(r.w.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [['error:unexpected', 'bug', ['t1-buy']]], name);
      assert.equal(count(r.w, 'intents'), 0n, name);
      assert.equal(count(r.w, 'risk_decisions'), 0n, name);
    }
  });
});

// ---------------------------------------------------------------- the real figure: the `all` switch, and production

/**
 * A PumpSwap pool where only the round trip's sell crosses the `all` switch (paper-model: a pool leg moving more than
 * 1% of the effective quote prices at the worst set of `all`): payable 2.15 SOL, effective quote 4.2 SOL, near [20/5/5]
 * (30 bps), all the five live sets (the worst 2/93/30, 125 bps). The hard pool share caps a trade at
 * 2 x 2.15 SOL x 0.5% = 21,500,000; at that size the sell moves 21.5M + its gross > 42M, at 20M it does not. Today's
 * rent for a 170 B account (VERIFIED_FACTS s.17), the tunables' p 2,000 and rule 500, kept rent 0.
 */
const SWITCH_READ: PoolRead = Object.freeze({
  ...READ,
  quoteReserve: lamports(2_150_000_000n),
  effectiveQuote: lamports(4_200_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: Object.freeze([P30]), all: LIVE_POOL }),
});
const NEAR_ONLY_READ: PoolRead = Object.freeze({ ...SWITCH_READ, fees: Object.freeze({ near: Object.freeze([P30]), all: Object.freeze([P30]) }) });
const COST_INPUTS = Object.freeze({ pFailBps: DEFAULT_TUNABLES.paper.pFailBps, costRuleBps: DEFAULT_TUNABLES.risk.costRuleBps, tokenAccountRent: RENT_170_NOW, pricer: { exactQuote }, keptRentLamports: lamports(0n) });
const SHARE_CAP = lamports(21_500_000n);

describe('3e-4: a PumpSwap size above the `all` switch is refused at T1 though the pool minimum passed (s.18.7)', () => {
  it('the geometry: the pool minimum and 20M pass; the plan\'s 21.5M fails only because the sell prices at `all`', () => {
    assert.equal((2n * 2_150_000_000n * BigInt(HARD_CAPS.poolShareBps)) / 10_000n, SHARE_CAP);
    const pc = poolCost(SWITCH_READ, COST_INPUTS);
    assert.equal(pc.why, null, show(pc));
    assert.equal(pc.poolMinTrade, 13_603_960n);
    assert.ok(pc.atMin !== null && pc.atMin <= 500);
    const at = (read: PoolRead, size: bigint): number => {
      const c = costAt(read, lamports(size), COST_INPUTS);
      assert.ok(c.ok, show(c));
      return c.costBps;
    };
    assert.equal(at(SWITCH_READ, 20_000_000n), 424);
    assert.equal(at(SWITCH_READ, SHARE_CAP), 507);
    assert.equal(at(NEAR_ONLY_READ, SHARE_CAP), 412);
    assert.equal(KEPT_RENT_ZERO_COST.costBpsAt(SWITCH_READ, SHARE_CAP, RENT_170_NOW), 507);
  });

  it('the entry step sizes 21.5M, prices it with the real rule (kept rent 0) and T1 refuses exactly plan:cost-above-rule; near-only, approved (P: the figure at poolMinTrade)', async () => {
    const verdict: SafetyVerdict = { ...VERDICT, poolMinTrade: lamports(13_603_960n), tokenAccountBytes: 170 };
    const r = rig({ cost: KEPT_RENT_ZERO_COST, reads: [SWITCH_READ], bytes: 170, rent: RENT_170_NOW });
    const s = refusedForCost(r, await entryStep(r.deps, SIGNAL, verdict), 'all switch');
    assert.equal(s.previewed, true);
    assert.equal(s.request.plan.inAmount, SHARE_CAP);
    assert.equal(s.request.market.costBps, 507);
    const control = rig({ cost: KEPT_RENT_ZERO_COST, reads: [NEAR_ONLY_READ], bytes: 170, rent: RENT_170_NOW });
    const ok = approved(await entryStep(control.deps, SIGNAL, verdict), 'near only');
    assert.equal(ok.request.plan.inAmount, SHARE_CAP);
    assert.equal(ok.request.market.costBps, 412);
  });
});

describe('3e-4: the production figure (entryCostOf, COST_RULES\' kept rent null: C93) refuses every entry (R15)', () => {
  it('a pool read and a curve read: sent, refused for the cost rule alone, recorded', async () => {
    const cost = entryCostOf(() => DEFAULT_TUNABLES);
    for (const [read, venue] of [[READ, 'pumpswap'], [CURVE_READ, 'pump-curve']] as const) {
      assert.equal(cost.costBpsAt(read, lamports(55_000_000n), ACCOUNT_RENT), null);
      const r = rig({ cost, reads: [read] });
      const s = refusedForCost(r, await entryStep(r.deps, SIGNAL, { ...VERDICT, pool: { ...POOL, venue } }), venue);
      assert.equal(s.request.market.costBps, null);
    }
  });
});
