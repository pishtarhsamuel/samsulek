// The decision lines of the money path (docs/ENGINE_DESIGN.md s.6; step 8b): pure builders from what T1
// (app/approve-tx.ts) was asked and answered, and from a frozen plan, to the log's input; and the writer
// that turns the log's outcomes into alerts and the entry latch (ops/ cannot reach app/'s sinks).
// - D13: `mint` and `pool` come only from the plan T1 checked (an approved outcome's plan); a request's
//   own mint is named only when it equals its plan's, and a pool only from a checked plan. Every other
//   field is a code or a number: intent inputs that are text, null or not whole numbers are left out and
//   counted (`inputsLeftOut`), never written.
// - At most 16 codes a line: beyond, the first 15 and `more-codes`; an input under a key that is not a
//   number key, or under one a builder adds itself, is left out and counted too.
// - The writer: a stub line raises a `bug` alert (`decision-line-refused`); a line the log could not
//   write latches entries (`decision-log`) and alerts `decision-log-failed`, each alert once per process
//   (the latch is sticky until the restart anyway). Exits never wait for the log, and nothing here throws.
// T3's lines (attempts, fill, settlement) come with step 8e.
import type { StrategyId } from '../core/ids.ts';
import type { DecisionInput, DecisionLog } from '../ops/decision-log.ts';
import { planHash, type OrderPlan } from '../risk/plan.ts';
import type { CheckedPlan } from '../risk/recheck.ts';
import type { IntentInputs } from '../storage/repo-orders.ts';
import type { EntryOutcome, EntryRequest, ExitOutcome, ExitRequest } from './approve-tx.ts';
import type { AlertSink, EntryLatch } from './faults.ts';

const MAX_CODES = 16;
/** Inputs kept a line: 32 numbers a line, less the four a builder may add (fractionBps, inputsLeftOut, inputsAsOf, exitSeq). */
const MAX_INPUTS = 28;
const CODE = /^[a-z0-9:._-]{1,64}$/;
const NUM_KEY = /^[a-z][A-Za-z0-9]{0,31}$/;
const RESERVED = new Set(['fractionBps', 'inputsLeftOut', 'inputsAsOf', 'exitSeq']);
const U64_MAX = (1n << 64n) - 1n;

/** At most 16 codes, each a code (anything else becomes `bad-code`, which the log then accepts). */
function codesOf(codes: readonly string[]): string[] {
  const out = codes.map((c) => (typeof c === 'string' && CODE.test(c) ? c : 'bad-code'));
  return out.length > MAX_CODES ? [...out.slice(0, MAX_CODES - 1), 'more-codes'] : out;
}

/** The whole-number (bigints within +-(2^64 - 1)) and true-or-false inputs under a number key, at most 28; the rest counted, never written. */
function inputNums(inputs: IntentInputs): Record<string, bigint | number | boolean> {
  const out: Record<string, bigint | number | boolean> = {};
  let left = 0;
  for (const [k, v] of Object.entries(inputs)) {
    const kept =
      NUM_KEY.test(k) &&
      !RESERVED.has(k) &&
      ((typeof v === 'bigint' && v >= -U64_MAX && v <= U64_MAX) || typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v)));
    if (kept && Object.keys(out).length < MAX_INPUTS) {
      out[k] = v;
    } else {
      left += 1;
    }
  }
  out['inputsLeftOut'] = left;
  return out;
}

const time = (v: number | null): Record<string, number> => (v === null ? {} : { inputsAsOf: v });

/** The order an approved plan makes: its amounts, fees and limits; mint and pool from the plan itself. */
export function orderLine(plan: CheckedPlan | OrderPlan, at: number): DecisionInput {
  return {
    at,
    kind: 'order',
    mode: 'paper',
    ref: { intentId: plan.intentId, positionId: plan.positionId, orderId: plan.orderId },
    codes: codesOf([`order:${plan.kind}`, `venue:${plan.venue}`, `urgency:${plan.urgency}`, `tip:${plan.tip.path}`, `plan:${planHash(plan).slice(0, 16)}`]),
    nums: {
      inAmount: plan.inAmount,
      expectedOut: plan.expectedOut,
      minOut: plan.minOut,
      slippageBps: plan.slippageBps,
      feeBps: plan.feeBps,
      cuLimit: plan.cuLimit,
      cuPrice: plan.cuPrice,
      tip: plan.tip.lamports,
      rent: plan.rentLamports,
      attempts: plan.attempts,
      quoteSlot: plan.quoteSlot,
      closeAfter: plan.closeAccountAfter,
    },
    mint: plan.mint,
    pool: plan.pool,
  };
}

/** The lines of one entry: its intent and T1's decision (and the order when approved), or one refusal line. */
export function entryLines(req: EntryRequest, out: EntryOutcome, at: number): readonly DecisionInput[] {
  const strategy: StrategyId = req.strategy;
  switch (out.kind) {
    case 'approved': {
      const plan = out.plan;
      const mint = plan.mint === req.mint ? { mint: plan.mint, pool: plan.pool } : {};
      const ref = { intentId: out.intentId, positionId: out.positionId };
      return [
        { at, kind: 'intent', mode: 'paper', ref, codes: codesOf(req.reasons), nums: { ...inputNums(req.inputs), ...time(req.inputsAsOf) }, strategy, ...mint },
        { at, kind: 'decision', mode: 'paper', ref, codes: ['entry:approved'], nums: {}, strategy, ...mint },
        orderLine(plan, at),
      ];
    }
    case 'refused': {
      const mint = req.plan.mint === req.mint ? { mint: req.mint } : {};
      const ref = { intentId: out.intentId, positionId: req.positionId };
      return [
        { at, kind: 'intent', mode: 'paper', ref, codes: codesOf(req.reasons), nums: { ...inputNums(req.inputs), ...time(req.inputsAsOf) }, strategy, ...mint },
        { at, kind: 'decision', mode: 'paper', ref, codes: codesOf(['entry:refused', `stage:${out.stage}`, ...out.reasons]), nums: {}, strategy, ...mint },
      ];
    }
    case 'duplicate':
      return [{ at, kind: 'refusal', mode: 'paper', ref: { intentId: out.intentId }, codes: ['entry:duplicate'], nums: {}, strategy }];
    case 'not-run':
      return [{ at, kind: 'refusal', mode: 'paper', ref: {}, codes: codesOf(['entry:not-run', ...out.latched.map((r) => `latch:${r}`)]), nums: {}, strategy }];
    case 'error':
      return [{ at, kind: 'refusal', mode: 'paper', ref: {}, codes: codesOf(['entry:error', out.code, `scope:${out.scope}`]), nums: { recorded: out.recorded }, strategy }];
  }
}

/** The lines of one exit request: T1's decision with the exit's own numbers (and the order when approved). */
export function exitLines(req: ExitRequest, out: ExitOutcome, at: number): readonly DecisionInput[] {
  const asked = { fractionBps: req.fractionBps, ...inputNums(req.inputs), ...time(req.inputsAsOf) };
  const codes = [`urgency:${req.urgency}`, ...req.reasons];
  switch (out.kind) {
    case 'approved': {
      const ref = { intentId: out.intentId, positionId: req.positionId };
      return [
        { at, kind: 'decision', mode: 'paper', ref, codes: codesOf(['exit:approved', ...codes]), nums: { ...asked, exitSeq: out.exitSeq }, mint: out.plan.mint, pool: out.plan.pool },
        orderLine(out.plan, at),
      ];
    }
    case 'refused':
      return [{ at, kind: 'decision', mode: 'paper', ref: { intentId: out.intentId, positionId: req.positionId }, codes: codesOf(['exit:refused', ...out.problems, ...codes]), nums: { ...asked, exitSeq: out.exitSeq } }];
    case 'not-run':
      return [{ at, kind: 'refusal', mode: 'paper', ref: { positionId: req.positionId }, codes: codesOf(['exit:not-run', out.code]), nums: {} }];
    case 'error':
      return [{ at, kind: 'refusal', mode: 'paper', ref: { positionId: req.positionId }, codes: codesOf(['exit:error', out.code, `scope:${out.scope}`]), nums: { recorded: out.recorded } }];
  }
}

export interface DecisionWriter {
  /** Writes each line in order; never throws. */
  write(lines: readonly DecisionInput[]): void;
}

export function createDecisionWriter(deps: { readonly log: DecisionLog; readonly latch: EntryLatch; readonly alerts: AlertSink }): DecisionWriter {
  const alerted = new Set<string>();
  const once = (code: 'decision-line-refused' | 'decision-log-failed'): void => {
    if (alerted.has(code)) {
      return;
    }
    alerted.add(code);
    try {
      deps.alerts.alert({ code, severity: code === 'decision-log-failed' ? 'warn' : 'bug' });
    } catch {
      deps.latch.set('bug'); // an alert sink must never throw (s.16.14 risk 9)
    }
  };
  return Object.freeze({
    write(lines: readonly DecisionInput[]): void {
      for (const l of lines) {
        let outcome: string;
        try {
          outcome = deps.log.write(l);
        } catch {
          outcome = 'failed'; // the log never throws; if it does, the same as a failed write
        }
        if (outcome === 'stub') {
          once('decision-line-refused');
        } else if (outcome !== 'ok') {
          deps.latch.set('decision-log');
          once('decision-log-failed');
        }
      }
    },
  });
}
