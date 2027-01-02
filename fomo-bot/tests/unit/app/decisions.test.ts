// Step 8b, part 2 (docs/ENGINE_DESIGN.md s.6): the decision lines of T1's outcomes and of an order, and the
// writer that turns the log's outcomes into alerts and the entry latch. D13: mint and pool only from a plan
// (checked when approved); inputs only as whole numbers or booleans, the rest counted; every line the
// builders make is written whole by the real log. Every address and id below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { base58Of } from '../../../src/core/encode.ts';
import { bps, lamports, microLamportsPerCu } from '../../../src/core/units.ts';
import { createDecisionLog, type DecisionInput, type DecisionLog } from '../../../src/ops/decision-log.ts';
import { planHash, type OrderPlan } from '../../../src/risk/plan.ts';
import type { CheckedPlan } from '../../../src/risk/recheck.ts';
import type { EntryOutcome, EntryRequest, ExitOutcome, ExitRequest } from '../../../src/app/approve-tx.ts';
import * as decisionsFile from '../../../src/app/decisions.ts';
import { createDecisionWriter, entryLines, exitLines, orderLine, ownerLine, paperRefusalLine, reconcileLine, settleLines, telegramLine } from '../../../src/app/decisions.ts';
import { TUNABLE_PATHS } from '../../../src/config/tunables.ts';
import type { PaperFill } from '../../../src/execution/paper-model.ts';
import { createEntryLatch, type Alert } from '../../../src/app/faults.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';

const AT = Date.UTC(2026, 10, 30, 12, 0, 0);
/** Every code a reconcile line can carry (portfolio/reconcile.ts's problems and app/reconcile-tx.ts's own two). */
const RECONCILE_CODES = ['conservation', 'cost-lines', 'fill-not-approved', 'opening-with-fill', 'order-fill', 'plan-unreadable', 'position-fills', 'restart-failed', 'settle-refused', 'shadow-fill'];
const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const OTHER_MINT = base58Of(new Uint8Array(32).fill(8));
const INTENT = `en_${'a'.repeat(40)}`;
const POSITION = `ps_${'1'.repeat(32)}`;
const ORDER = `or_${'2'.repeat(32)}`;

const PLAN: OrderPlan = {
  orderId: ORDER,
  intentId: INTENT,
  positionId: POSITION,
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: MINT,
  pool: POOL,
  tokenAccount: base58Of(new Uint8Array(32).fill(3)),
  wallet: base58Of(new Uint8Array(32).fill(4)),
  inAmount: 55_000_000n,
  expectedOut: 1_000_000_000n,
  minOut: 980_000_000n,
  slippageBps: bps(200),
  feeBps: bps(125),
  feeConfigSlot: 990n,
  cuLimit: 300_000,
  cuPrice: microLamportsPerCu(200_000n),
  tip: { path: 'none', lamports: lamports(0n) },
  rentLamports: lamports(2_039_280n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 1_000n,
  lastValidBlockHeight: null,
};
const CHECKED = PLAN as CheckedPlan; // the builders only read it

const entry = (o: Partial<EntryRequest> = {}): EntryRequest =>
  ({
    strategy: 'crowdflow',
    mode: 'paper',
    mint: MINT,
    creator: base58Of(new Uint8Array(32).fill(5)), // never logged
    sizeHint: 'normal',
    windowStartMs: AT - 60_000,
    positionId: POSITION,
    confidenceBps: 7_000,
    inputsAsOf: AT - 2_000,
    reasons: ['flow:buyers-up', 'flow:new-wallets'],
    inputs: { buyers: 12, volume: 3_000_000_000n, fresh: true, ratio: 1.5, note: 'text', gone: null },
    plan: PLAN,
    market: {},
    ...o,
  }) as unknown as EntryRequest;

const exit = (o: Partial<ExitRequest> = {}): ExitRequest =>
  ({
    positionId: POSITION,
    fractionBps: 5_000,
    urgency: 'protective',
    reasons: ['exit:stop-loss'],
    inputs: { drawdownBps: 2_500 },
    inputsAsOf: AT - 1_000,
    origin: { kind: 'automatic', sellSimPassed: true },
    plan: { ...PLAN, kind: 'sell' },
    market: {},
    ...o,
  }) as unknown as ExitRequest;

const approved: EntryOutcome = { kind: 'approved', intentId: INTENT, positionId: POSITION, token: {} as never, plan: CHECKED };

describe('the decision builders (step 8b)', () => {
  it('exports the builders and the writer, and nothing else', () => {
    // step 8e adds T3's lines and the paper step's refusal line
    // step 3k-7b (PHASE3_DESIGN s.24.26, 4.1) adds the boot line and the health line (log-wiring.test.ts)
    // step 3k-15d (s.24.40) adds the lines of the feed's counts (feed-counts.test.ts)
    assert.deepEqual(Object.keys(decisionsFile).sort(), ['bootLine', 'createDecisionWriter', 'entryLines', 'exitLines', 'feedLines', 'healthLine', 'orderLine', 'ownerLine', 'paperRefusalLine', 'reconcileLine', 'settleLines', 'telegramLine']);
  });

  it('an order line: the plan\'s amounts, fees and limits, its hash prefix, its own mint and pool', () => {
    assert.deepEqual(orderLine(CHECKED, AT), {
      at: AT,
      kind: 'order',
      mode: 'paper',
      ref: { intentId: INTENT, positionId: POSITION, orderId: ORDER },
      codes: ['order:buy', 'venue:pumpswap', 'urgency:normal', 'tip:none', `plan:${planHash(PLAN).slice(0, 16)}`],
      nums: {
        inAmount: 55_000_000n,
        expectedOut: 1_000_000_000n,
        minOut: 980_000_000n,
        slippageBps: 200,
        feeBps: 125,
        cuLimit: 300_000,
        cuPrice: 200_000n,
        tip: 0n,
        rent: 2_039_280n,
        attempts: 3,
        quoteSlot: 1_000n,
        closeAfter: false,
      },
      mint: MINT,
      pool: POOL,
    });
  });

  it('an approved entry: the intent (its codes and whole-number inputs, the rest counted), the decision and the order', () => {
    const [intent, decision, order] = entryLines(entry(), approved, AT);
    assert.deepEqual(intent, {
      at: AT,
      kind: 'intent',
      mode: 'paper',
      ref: { intentId: INTENT, positionId: POSITION },
      codes: ['flow:buyers-up', 'flow:new-wallets'],
      nums: { buyers: 12, volume: 3_000_000_000n, fresh: true, inputsLeftOut: 3, inputsAsOf: AT - 2_000 },
      strategy: 'crowdflow',
      mint: MINT,
      pool: POOL,
    });
    assert.deepEqual(decision, { at: AT, kind: 'decision', mode: 'paper', ref: { intentId: INTENT, positionId: POSITION }, codes: ['entry:approved'], nums: {}, strategy: 'crowdflow', mint: MINT, pool: POOL });
    assert.deepEqual(order, orderLine(CHECKED, AT));
    assert.equal(entryLines(entry(), approved, AT).length, 3);
  });

  it('mint and pool only from the plan: a request whose mint is not its plan\'s names neither', () => {
    const [intent, decision] = entryLines(entry({ mint: OTHER_MINT }), approved, AT);
    for (const l of [intent, decision]) {
      assert.ok(l !== undefined && !('mint' in l) && !('pool' in l));
    }
    const refused: EntryOutcome = { kind: 'refused', intentId: INTENT, stage: 'sizing', reasons: ['sizing:below-min'] };
    // a refusal names neither, even when its unchecked plan agrees (review AG, security 6)
    const [ri, rd] = entryLines(entry(), refused, AT);
    assert.ok(ri !== undefined && !('mint' in ri) && !('pool' in ri) && rd !== undefined && !('mint' in rd) && !('pool' in rd));
    // nothing names the creator
    for (const l of [...entryLines(entry(), approved, AT), ...entryLines(entry(), refused, AT)]) {
      assert.ok(!JSON.stringify(l, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)).includes(base58Of(new Uint8Array(32).fill(5))));
    }
  });

  it('a refused entry: the intent and the decision with the stage and the reasons', () => {
    const refused: EntryOutcome = { kind: 'refused', intentId: INTENT, stage: 'plan', reasons: ['plan:fee-config-stale', 'plan:min-out'] };
    const lines = entryLines(entry(), refused, AT);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[1]?.codes, ['entry:refused', 'stage:plan', 'plan:fee-config-stale', 'plan:min-out']);
    assert.equal(lines[0]?.kind, 'intent');
  });

  it('a duplicate, a latched entry and an error: one refusal line each', () => {
    assert.deepEqual(entryLines(entry(), { kind: 'duplicate', intentId: INTENT }, AT), [
      { at: AT, kind: 'refusal', mode: 'paper', ref: { intentId: INTENT }, codes: ['entry:duplicate'], nums: {}, strategy: 'crowdflow' },
    ]);
    assert.deepEqual(entryLines(entry(), { kind: 'not-run', latched: ['storage', 'decision-log'] }, AT)[0]?.codes, ['entry:not-run', 'latch:storage', 'latch:decision-log']);
    assert.deepEqual(entryLines(entry(), { kind: 'error', code: 'storage-busy', scope: 'intent', recorded: false }, AT)[0], {
      at: AT,
      kind: 'refusal',
      mode: 'paper',
      ref: {},
      codes: ['entry:error', 'storage-busy', 'scope:intent'],
      nums: { recorded: false },
      strategy: 'crowdflow',
    });
  });

  it('at most 16 codes: the first 15 and more-codes; a code that is not one is bad-code', () => {
    const reasons = Array.from({ length: 20 }, (_v, i) => `r${i}`);
    const [intent] = entryLines(entry({ reasons }), approved, AT);
    assert.deepEqual(intent?.codes, [...reasons.slice(0, 15), 'more-codes']);
    const [bad] = entryLines(entry({ reasons: ['Free Text', 'ok:code'] }), approved, AT);
    assert.deepEqual(bad?.codes, ['bad-code', 'ok:code']);
    assert.deepEqual(entryLines(entry({ reasons: Array.from({ length: 16 }, (_v, i) => `r${i}`) }), approved, AT)[0]?.codes.length, 16);
  });

  it('inputs: at most 28 kept, under number keys not used by the builders; the rest counted', () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_v, i) => [`n${i}`, i]));
    const odd = { Bad_key: 1, inputsAsOf: 5, exitSeq: 1, fractionBps: 1, big: 1n << 64n, small: -(1n << 64n), edge: (1n << 64n) - 1n };
    const [intent] = entryLines(entry({ inputs: { ...odd, ...many } }), approved, AT);
    const nums = intent?.nums ?? {};
    assert.equal(Object.keys(nums).length, 30); // 28 inputs, inputsLeftOut, inputsAsOf
    assert.equal(nums['edge'], (1n << 64n) - 1n);
    assert.ok(!('big' in nums) && !('small' in nums) && !('Bad_key' in nums) && nums['exitSeq'] === undefined && nums['fractionBps'] === undefined);
    assert.equal(nums['inputsLeftOut'], 6 + 13); // the six odd ones, and 13 of the 40 past the 28 kept
    assert.equal(nums['inputsAsOf'], AT - 2_000);
    const [none] = entryLines(entry({ inputs: {}, inputsAsOf: null }), approved, AT);
    assert.deepEqual(none?.nums, { inputsLeftOut: 0 });
  });

  it('exits: approved (the decision with the exit number, then the order), refused, not run, error', () => {
    const sellPlan = { ...PLAN, kind: 'sell' } as CheckedPlan;
    const ok: ExitOutcome = { kind: 'approved', intentId: `ex_${'b'.repeat(40)}`, exitSeq: 4, token: {} as never, plan: sellPlan };
    const [d, o] = exitLines(exit(), ok, AT);
    assert.deepEqual(d, {
      at: AT,
      kind: 'decision',
      mode: 'paper',
      ref: { intentId: `ex_${'b'.repeat(40)}`, positionId: POSITION },
      codes: ['exit:approved', 'urgency:protective', 'origin:automatic', 'exit:stop-loss'], // the origin after the urgency (step 3k-3)
      nums: { fractionBps: 5_000, drawdownBps: 2_500, inputsLeftOut: 0, inputsAsOf: AT - 1_000, exitSeq: 4 },
      mint: MINT,
      pool: POOL,
    });
    assert.deepEqual(o, orderLine(sellPlan, AT));
    const refused = exitLines(exit(), { kind: 'refused', intentId: `ex_${'b'.repeat(40)}`, exitSeq: 4, problems: ['not-an-exit'] }, AT);
    assert.equal(refused.length, 1);
    assert.deepEqual(refused[0]?.codes, ['exit:refused', 'not-an-exit', 'urgency:protective', 'origin:automatic', 'exit:stop-loss']);
    assert.ok(refused[0] !== undefined && !('mint' in refused[0]));
    assert.deepEqual(exitLines(exit(), { kind: 'not-run', code: 'auto-exits-stopped' }, AT)[0]?.codes, ['exit:not-run', 'auto-exits-stopped']);
    assert.deepEqual(exitLines(exit(), { kind: 'error', code: 'storage', scope: 'latch', recorded: true }, AT)[0]?.nums, { recorded: true });
    // 40 inputs still make at most 32 numbers
    const many = Object.fromEntries(Array.from({ length: 40 }, (_v, i) => [`n${i}`, i]));
    assert.ok(Object.keys(exitLines(exit({ inputs: many }), ok, AT)[0]?.nums ?? {}).length <= 32);
  });

  it("an owner's exit says origin:owner in the approved and the refused line, never the request's number, and no other line has an origin (step 3k-3; P: the number in the code)", () => {
    const own = exit({ origin: { kind: 'owner', requestId: 987_654 } });
    const intentId = `ex_${'b'.repeat(40)}`;
    const answers: readonly ExitOutcome[] = [
      { kind: 'approved', intentId, exitSeq: 4, token: {} as never, plan: { ...PLAN, kind: 'sell' } as CheckedPlan },
      { kind: 'refused', intentId, exitSeq: 4, problems: ['not-an-exit'] },
      { kind: 'not-run', code: 'error:owner-order-over' },
      { kind: 'error', code: 'error:risk', scope: 'intent', recorded: true },
    ];
    const lines = answers.map((o) => exitLines(own, o, AT));
    assert.deepEqual(lines.map((l) => l[0]?.codes), [
      ['exit:approved', 'urgency:protective', 'origin:owner', 'exit:stop-loss'],
      ['exit:refused', 'not-an-exit', 'urgency:protective', 'origin:owner', 'exit:stop-loss'],
      ['exit:not-run', 'error:owner-order-over'],
      ['exit:error', 'error:risk', 'scope:intent'],
    ]);
    const text = JSON.stringify(lines, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    assert.ok(!text.includes('987654'), text);
  });

  it('every line the builders make is written whole by the real log: no stub', () => {
    const dir = tempDir('fomo-dec-');
    try {
      const log = createDecisionLog({ dir });
      const many = Object.fromEntries(Array.from({ length: 40 }, (_v, i) => [`n${i}`, BigInt(i) * 10n ** 18n]));
      const sellPlan = { ...PLAN, kind: 'sell' } as CheckedPlan;
      const lines: DecisionInput[] = [
        ...entryLines(entry({ inputs: many, reasons: Array.from({ length: 30 }, (_v, i) => `r${i}`) }), approved, AT),
        ...entryLines(entry(), { kind: 'refused', intentId: INTENT, stage: 'blocked', reasons: ['blocked:paused'] }, AT),
        ...entryLines(entry(), { kind: 'duplicate', intentId: INTENT }, AT),
        ...entryLines(entry(), { kind: 'not-run', latched: ['bug'] }, AT),
        ...exitLines(exit({ inputs: many }), { kind: 'approved', intentId: `ex_${'b'.repeat(40)}`, exitSeq: 4, token: {} as never, plan: sellPlan }, AT),
        ...exitLines(exit(), { kind: 'refused', intentId: `ex_${'b'.repeat(40)}`, exitSeq: 4, problems: ['not-an-exit'] }, AT),
        // the reconciler's three shapes (review AI, security 3): every problem code at once, and the boot's
        reconcileLine(['reconcile:boot'], { restarted: 3 }, AT),
        reconcileLine(['reconcile:ok'], { orders: 9, fills: 8, positions: 4, problems: 0, restarted: 1 }, AT),
        reconcileLine(['reconcile:boot', 'reconcile:mismatch', ...RECONCILE_CODES], { restarted: 0 }, AT),
        reconcileLine(['reconcile:mismatch', ...RECONCILE_CODES], { orders: 9, fills: 8, positions: 4, problems: 11, restarted: 0 }, AT),
      ];
      for (const l of lines) {
        assert.equal(log.write(l), 'ok', JSON.stringify(l.codes));
      }
      log.close();
      const text = readFileSync(path.join(dir, 'decisions-2026-11-30.jsonl'), 'utf8');
      assert.equal(text.split('\n').filter((x) => x !== '').length, lines.length);
      assert.ok(!text.includes(base58Of(new Uint8Array(32).fill(5))), 'never the creator');
    } finally {
      removeDir(dir);
    }
  });
});

describe('app/decisions.ts reconcileLine: the reconciler\'s line (step 8f; review AI, security 3)', () => {
  it('codes and counts only: no ref, paper, the kind reconcile, a copy of the counts', () => {
    const nums = { orders: 1, fills: 2, positions: 3, problems: 4, restarted: 5 };
    const l = reconcileLine(['reconcile:ok'], nums, AT);
    assert.deepEqual(l, { at: AT, kind: 'reconcile', mode: 'paper', ref: {}, codes: ['reconcile:ok'], nums });
    assert.notEqual(l.nums, nums);
    assert.deepEqual(reconcileLine(['Not A Code'], { restarted: 0 }, AT).codes, ['bad-code'], 'codes pass the same filter as every line');
  });
});

describe('app/decisions.ts telegramLine: the Telegram loop\'s line (s.6; step 8h part 3)', () => {
  it('codes and counts only: no ref, paper, the kind telegram, a copy of the counts; codes through the common filter', () => {
    const counts = { dropped: 3 };
    const l = telegramLine(['telegram-dropped'], counts, AT);
    assert.deepEqual(l, { at: AT, kind: 'telegram', mode: 'paper', ref: {}, codes: ['telegram-dropped'], nums: { dropped: 3 } });
    assert.notEqual(l.nums, counts);
    assert.deepEqual(telegramLine(['Not A Code'], {}, AT).codes, ['bad-code']);
  });
});

describe('app/decisions.ts ownerLine: an owner command\'s line (s.6; step 8h part 2)', () => {
  it('the command and its outcome as codes; /set\'s tunable in lower case and its value as a number; no ref, never a text, id or nonce', () => {
    assert.deepEqual(ownerLine('status', 'ok', AT), { at: AT, kind: 'owner', mode: 'paper', ref: {}, codes: ['cmd:status', 'ok'], nums: {} });
    assert.deepEqual(ownerLine('set', 'confirm-open', AT, { path: 'risk.entriesPerDay', value: 4n }), {
      at: AT,
      kind: 'owner',
      mode: 'paper',
      ref: {},
      codes: ['cmd:set', 'confirm-open', 'path:risk.entriesperday'],
      nums: { value: 4n },
    });
    assert.deepEqual(ownerLine('set', 'Bad Outcome', AT, { path: 'Not A Path', value: 2n ** 70n }).codes, ['cmd:set', 'bad-code', 'bad-code']);
    assert.deepEqual(ownerLine('set', 'ok', AT, { path: 'risk.entriesPerDay', value: 2n ** 70n }).nums, {}, 'a value past u64 is left out');
  });

  it('every tunable\'s name stays distinct in lower case, so the line names exactly one', () => {
    const lower = TUNABLE_PATHS.map((p) => p.toLowerCase());
    assert.equal(new Set(lower).size, TUNABLE_PATHS.length);
  });

  it('the real log takes it', () => {
    const dir = tempDir();
    try {
      const log = createDecisionLog({ dir });
      assert.equal(log.write(ownerLine('set', 'tap:confirmed', AT, { path: 'exits.trailBps', value: 2_500n })), 'ok');
      log.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('the decision writer: the log\'s outcomes become alerts and the entry latch', () => {
  const fakeLog = (outcomes: readonly ('ok' | 'stub' | 'failed' | 'throw')[]): DecisionLog => {
    let i = 0;
    return {
      write: () => {
        const o = outcomes[i] ?? 'ok';
        i += 1;
        if (o === 'throw') {
          throw new Error('the log broke its promise');
        }
        return o;
      },
      close: () => undefined,
    };
  };
  const one = orderLine(CHECKED, AT);

  it('ok: no alert, no latch; a stub: one bug alert per process; a failure: the decision-log latch and one alert', () => {
    const alerts: Alert[] = [];
    const latch = createEntryLatch();
    const w = createDecisionWriter({ log: fakeLog(['ok', 'stub', 'stub', 'failed', 'failed', 'ok']), latch, alerts: { alert: (a) => alerts.push(a) } });
    w.write([one, one]);
    assert.deepEqual(alerts.map((a) => a.code), ['decision-line-refused']);
    assert.deepEqual(latch.blocked(), []);
    w.write([one, one, one, one]);
    assert.deepEqual(alerts, [
      { code: 'decision-line-refused', severity: 'bug' },
      { code: 'decision-log-failed', severity: 'warn' },
    ]);
    assert.deepEqual(latch.blocked(), ['decision-log']);
  });

  it('never throws: a log that throws is a failure; an alert sink that throws latches a bug', () => {
    const latch = createEntryLatch();
    const w = createDecisionWriter({
      log: fakeLog(['throw', 'stub']),
      latch,
      alerts: {
        alert: () => {
          throw new Error('sink');
        },
      },
    });
    assert.doesNotThrow(() => w.write([one, one]));
    assert.deepEqual([...latch.blocked()].sort(), ['bug', 'decision-log']);
  });

  it('counts the stub lines per kind for /status (S13, step 8h part 2): a frozen copy, kinds with none left out', () => {
    const w = createDecisionWriter({ log: fakeLog(['stub', 'ok', 'stub', 'stub', 'failed', 'stub']), latch: createEntryLatch(), alerts: { alert: () => undefined } });
    assert.deepEqual(w.stubs(), {});
    const fill: DecisionInput = { ...one, kind: 'fill' };
    w.write([one, one, fill, one, fill]);
    const counts = w.stubs();
    assert.deepEqual(counts, { order: 2, fill: 1 });
    assert.ok(Object.isFrozen(counts));
    w.write([one]);
    assert.deepEqual(counts, { order: 2, fill: 1 }, 'a copy: later stubs do not change it');
    assert.deepEqual(w.stubs(), { order: 3, fill: 1 });
  });

  it('writes every line, in order, even after a failure (exits never wait for the log)', () => {
    const seen: string[] = [];
    const log: DecisionLog = {
      write: (l) => (seen.push(l.kind), seen.length === 1 ? 'failed' : 'ok'),
      close: () => undefined,
    };
    createDecisionWriter({ log, latch: createEntryLatch(), alerts: { alert: () => undefined } }).write(entryLines(entry(), approved, AT));
    assert.deepEqual(seen, ['intent', 'decision', 'order']);
  });
});

describe("T3's lines and the paper step's refusal line (step 8e)", () => {
  const plan = {
    orderId: `or_${'1'.repeat(32)}`,
    intentId: `en_${'a'.repeat(40)}`,
    positionId: `ps_${'2'.repeat(32)}`,
    mint: base58Of(new Uint8Array(32).fill(7)),
    pool: base58Of(new Uint8Array(32).fill(9)),
  } as unknown as OrderPlan;
  const fill: PaperFill = Object.freeze({
    orderId: plan.orderId,
    positionId: plan.positionId,
    kind: 'buy',
    status: 'failed',
    attempts: Object.freeze([
      Object.freeze({ n: 1, at: AT, readSlot: null, outcome: 'gate-closed', baseFee: lamports(0n), priorityFee: lamports(0n), quotedOut: 0n, rollBps: null, pFailBps: 0 }),
    ]) as PaperFill['attempts'],
    inAmount: 0n,
    outAmount: 0n,
    venueFee: lamports(0n),
    networkFee: lamports(0n),
    tip: lamports(0n),
    rentPaid: lamports(0n),
    rentRefunded: lamports(0n),
    fillSlot: null,
    latencyMs: 3_000,
    seed: `sd_${'3'.repeat(32)}`,
    costMultiplier: 1,
    at: AT,
  });

  it('an attempt with no read slot and no roll leaves both out; the fill and the settlement name what happened', () => {
    const lines = settleLines(plan, fill, { kind: 'halted', code: 'error:ledger', halt: 'set' }, AT);
    assert.deepEqual(
      lines.map((l) => [l.kind, l.codes]),
      [
        ['attempt', ['attempt:gate-closed']],
        ['fill', ['fill:failed', 'order:buy']],
        ['settle', ['settle:halted', 'error:ledger']],
      ],
    );
    assert.deepEqual(Object.keys(lines[0]?.nums ?? {}).sort(), ['baseFee', 'n', 'pFailBps', 'priorityFee', 'quotedOut']);
    assert.ok(!('fillSlot' in (lines[1]?.nums ?? {})));
    assert.deepEqual(lines[2]?.ref, { intentId: plan.intentId, positionId: plan.positionId, orderId: plan.orderId });
    assert.equal(lines[2]?.mint, plan.mint);
    assert.equal(lines[2]?.pool, plan.pool);
    assert.ok(!JSON.stringify(lines, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)).includes(fill.seed), 'never the seed');
    assert.deepEqual(settleLines(plan, fill, { kind: 'error', code: 'error:storage-busy', scope: 'intent', busy: true }, AT).at(-1)?.codes, ['settle:error', 'error:storage-busy']);
    assert.deepEqual(settleLines(plan, fill, { kind: 'duplicate', orderId: plan.orderId }, AT).at(-1)?.codes, ['settle:duplicate']);
    const landed = settleLines(plan, { ...fill, status: 'landed', fillSlot: 1_008n as PaperFill['fillSlot'] }, { kind: 'settled', orderId: plan.orderId, fill: 'landed', status: 'open', realized: -5n as never, sol: 7n as never }, AT);
    assert.deepEqual(landed.at(-1)?.nums, { realized: -5n, sol: 7n });
    assert.equal(landed[1]?.nums['fillSlot'], 1_008n);
  });

  it('the refusal line: its codes and refs, no numbers', () => {
    assert.deepEqual(paperRefusalLine({ positionId: plan.positionId }, ['redeem:refused', 'expired'], AT), {
      at: AT,
      kind: 'refusal',
      mode: 'paper',
      ref: { positionId: plan.positionId },
      codes: ['redeem:refused', 'expired'],
      nums: {},
    });
  });
});
