// The decision lines of the money path (docs/ENGINE_DESIGN.md s.6; step 8b): pure builders from what T1
// (app/approve-tx.ts) was asked and answered, and from a frozen plan, to the log's input; and the writer
// that turns the log's outcomes into alerts and the entry latch (ops/ cannot reach app/'s sinks).
// - D13: `mint` and `pool` come only from the plan T1 checked (an approved outcome's plan), and only when
//   its mint is the request's; a refusal names neither (its plan was never checked: review AG, security 6). Every other
//   field is a code or a number: intent inputs that are text, null or not whole numbers are left out and
//   counted (`inputsLeftOut`), never written.
// - At most 16 codes a line: beyond, the first 15 and `more-codes`; an input under a key that is not a
//   number key, or under one a builder adds itself, is left out and counted too.
// - The writer: a stub line raises a `bug` alert (`decision-line-refused`); a line the log could not
//   write latches entries (`decision-log`) and alerts `decision-log-failed`, each alert once per process
//   (the latch is sticky until the restart anyway). Exits never wait for the log, and nothing here throws.
// T3's lines (attempts, fill, settlement) and the paper step's refusal line: step 8e (settleLines, paperRefusalLine).
import type { StrategyId } from '../core/ids.ts';
import type { PaperFill } from '../execution/paper-model.ts';
import type { DecisionInput, DecisionLog } from '../ops/decision-log.ts';
import { planHash, type OrderPlan } from '../risk/plan.ts';
import type { CheckedPlan } from '../risk/recheck.ts';
import type { IntentInputs } from '../storage/repo-orders.ts';
import type { EntryOutcome, EntryRequest, ExitOutcome, ExitRequest } from './approve-tx.ts';
import type { DataPlaneReport } from './data-plane.ts';
import type { AlertSink, EntryLatch } from './faults.ts';
import type { Lateness, ReadEnds } from './feed-counts.ts';
import type { HealthLog } from './health.ts';
import type { SettleOutcome } from './settle-tx.ts';
import type { BootReport } from './storage-boot.ts';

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
      const ref = { intentId: out.intentId, positionId: req.positionId };
      return [
        { at, kind: 'intent', mode: 'paper', ref, codes: codesOf(req.reasons), nums: { ...inputNums(req.inputs), ...time(req.inputsAsOf) }, strategy },
        { at, kind: 'decision', mode: 'paper', ref, codes: codesOf(['entry:refused', `stage:${out.stage}`, ...out.reasons]), nums: {}, strategy },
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
  const codes = [`urgency:${req.urgency}`, `origin:${req.origin.kind}`, ...req.reasons];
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

/**
 * T3's lines (step 8e): each attempt, the fill and the settlement, after T3's commit. Codes and numbers only; mint
 * and pool from the frozen plan T2 returned; never the seed (only the attempt and fill rows hold it: review AH).
 */
export function settleLines(plan: OrderPlan, fill: PaperFill, out: SettleOutcome, at: number): readonly DecisionInput[] {
  const ref = { intentId: plan.intentId, positionId: plan.positionId, orderId: plan.orderId };
  const where = { mint: plan.mint, pool: plan.pool };
  const lines: DecisionInput[] = fill.attempts.map((a) => ({
    at,
    kind: 'attempt',
    mode: 'paper',
    ref,
    codes: codesOf([`attempt:${a.outcome}`]),
    nums: {
      n: a.n,
      baseFee: a.baseFee,
      priorityFee: a.priorityFee,
      quotedOut: a.quotedOut,
      pFailBps: a.pFailBps,
      ...(a.readSlot === null ? {} : { readSlot: a.readSlot }),
      ...(a.rollBps === null ? {} : { rollBps: a.rollBps }),
    },
    ...where,
  }));
  lines.push({
    at,
    kind: 'fill',
    mode: 'paper',
    ref,
    codes: codesOf([`fill:${fill.status}`, `order:${fill.kind}`]),
    nums: {
      inAmount: fill.inAmount,
      outAmount: fill.outAmount,
      venueFee: fill.venueFee,
      networkFee: fill.networkFee,
      tip: fill.tip,
      rentPaid: fill.rentPaid,
      rentRefunded: fill.rentRefunded,
      latencyMs: fill.latencyMs,
      attempts: fill.attempts.length,
      ...(fill.fillSlot === null ? {} : { fillSlot: fill.fillSlot }),
    },
    ...where,
  });
  const settle =
    out.kind === 'settled'
      ? { codes: codesOf(['settle:settled', `position:${out.status}`]), nums: { realized: out.realized, sol: out.sol } }
      : { codes: codesOf([`settle:${out.kind}`, ...(out.kind === 'halted' || out.kind === 'error' ? [out.code] : [])]), nums: {} };
  lines.push({ at, kind: 'settle', mode: 'paper', ref, ...settle, ...where });
  return lines;
}

/** A paper order that stopped before its settlement: one refusal line of codes, with the refs known so far. */
export function paperRefusalLine(ref: { readonly intentId?: string; readonly positionId?: string; readonly orderId?: string }, codes: readonly string[], at: number): DecisionInput {
  return { at, kind: 'refusal', mode: 'paper', ref, codes: codesOf(codes), nums: {} };
}

/** The reconciler's counts (app/reconcile-tx.ts): the boot gives only what it failed. */
export interface ReconcileCounts {
  readonly orders?: number;
  readonly fills?: number;
  readonly positions?: number;
  readonly problems?: number;
  readonly restarted: number;
}

/** The reconciler's line (step 8f): codes and counts only, never a ref (review AG, security; review AI, security 3). */
export function reconcileLine(codes: readonly string[], counts: ReconcileCounts, at: number): DecisionInput {
  return { at, kind: 'reconcile', mode: 'paper', ref: {}, codes: codesOf(codes), nums: { ...counts } };
}

/**
 * An owner command's line (s.6; step 8h part 2): the command and its outcome as codes, and for /set the tunable's name
 * in lower case (a code; every name stays distinct so, a test holds it) and its value as a number. No ref and never a
 * text, an id or a nonce: the confirmation's nonce and the owner's id are not the log's business.
 */
export function ownerLine(command: string, outcome: string, at: number, set?: { readonly path: string; readonly value: bigint }): DecisionInput {
  const codes = [`cmd:${command}`, outcome, ...(set === undefined ? [] : [`path:${set.path.toLowerCase()}`])];
  const nums = set !== undefined && set.value >= 0n && set.value <= U64_MAX ? { value: set.value } : {};
  return { at, kind: 'owner', mode: 'paper', ref: {}, codes: codesOf(codes), nums };
}

/** The Telegram loop's line (s.6: Telegram events as counts; step 8h part 3): codes and counts only, never an id or a text. */
export function telegramLine(codes: readonly string[], counts: Readonly<Record<string, number>>, at: number): DecisionInput {
  return { at, kind: 'telegram', mode: 'paper', ref: {}, codes: codesOf(codes), nums: { ...counts } };
}

/** A breaker's change (PHASE3_DESIGN s.24.26; step 3k-7b): codes only. */
export function healthLine(c: Parameters<HealthLog['change']>[0], at: number): DecisionInput {
  const { breaker, venue, to, why } = c;
  const codes = [`breaker:${breaker.toLowerCase().replaceAll('_', '-')}`, `to:${to}`, `why:${why}`, ...(venue === null ? [] : [`venue:${venue}`])];
  return { at, kind: 'health', mode: 'paper', ref: {}, codes: codesOf(codes), nums: {} };
}

/** What the feed's lines are made of. */
export type FeedReport = Pick<DataPlaneReport, 'runMs' | 'health' | 'feed' | 'reads' | 'tip'>;

const upper = (s: string): string => `${s.slice(0, 1).toUpperCase()}${s.slice(1)}`;
const keyed = (name: string, l: Lateness): Record<string, number> =>
  Object.fromEntries(Object.entries(l).flatMap(([k, n]: [string, number | null]) => (n === null ? [] : [[`${name}${upper(k)}`, n]])));
/** `rate-limited` is no number key: rateLimited. */
const keyOf = (kind: string): string => kind.split('-').map((w, i) => (i === 0 ? w : upper(w))).join('');

/**
 * How the live feed and the reads did, totals since the start (PHASE3_DESIGN s.24.40; step 3k-15d, C188): one line for the
 * feed and one for each provider's reads. Counts only. `cut`: the ends of a live feed that were not the bot's own doing.
 */
export function feedLines(r: FeedReport, at: number): readonly DecisionInput[] {
  const { 'chain-ws-down': ends, 'chain-ws-stall': silent, 'chain-ws-recycle': renewed, 'chain-ws-share-recycle': overShare } = r.health.events;
  const { live, down, unknown, feed, trades } = r.feed;
  const line = (codes: readonly string[], nums: Readonly<Record<string, number>>): DecisionInput => ({ at, kind: 'feed', mode: 'paper', ref: {}, codes: codesOf(codes), nums });
  const reads = (node: string, { answered, failed }: ReadEnds): DecisionInput =>
    line(['feed:reads', `node:${node}`], { answered, ...Object.fromEntries(Object.entries(failed).map(([kind, n]) => [keyOf(kind), n])) });
  return [
    line(['feed:stream'], {
      runS: Math.floor(r.runMs / 1_000), live, down, unknown,
      cut: Math.max(0, ends - silent - renewed - overShare), silent, renewed, overShare,
      ...keyed('feed', feed), ...keyed('trades', trades),
    }),
    reads('first', r.reads),
    reads('second', r.tip),
  ];
}

/** The process's first line (C44): what the boot found, as codes and counts, never an id; what could not be told is a code. */
export function bootLine(r: BootReport, more: { readonly restarts: number | null; readonly futureDays: number | null }, at: number): DecisionInput {
  const { restarts, futureDays } = more;
  const codes = [
    'boot:paper',
    ...(restarts === null ? ['restarts-unknown'] : []),
    ...(futureDays === null ? ['log-days-unknown'] : []),
    ...r.warnings,
    ...r.halts.map((h) => `halt:${h}`),
  ];
  const nums = {
    schemaVersion: r.schemaVersion,
    kill: r.killOn,
    abandoned: r.abandoned.length,
    openingsWithOrders: r.openingsWithOrders.length,
    ...(restarts === null ? {} : { restarts }),
    ...(futureDays === null ? {} : { futureDays }),
  };
  return { at, kind: 'boot', mode: 'paper', ref: {}, codes: codesOf(codes), nums };
}

export interface DecisionWriter {
  /** Writes each line in order; never throws. */
  write(lines: readonly DecisionInput[]): void;
}

/** The process's one writer also counts its stub lines (S13: /status shows them). */
export interface CountingDecisionWriter extends DecisionWriter {
  /** The stub lines so far, per kind: a frozen copy. */
  stubs(): Readonly<Record<string, number>>;
}

export function createDecisionWriter(deps: { readonly log: DecisionLog; readonly latch: EntryLatch; readonly alerts: AlertSink }): CountingDecisionWriter {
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
  const stubs = new Map<string, number>();
  return Object.freeze({
    stubs: (): Readonly<Record<string, number>> => Object.freeze(Object.fromEntries(stubs)),
    write(lines: readonly DecisionInput[]): void {
      for (const l of lines) {
        let outcome: string;
        try {
          outcome = deps.log.write(l);
        } catch {
          outcome = 'failed'; // the log never throws; if it does, the same as a failed write
        }
        if (outcome === 'stub') {
          stubs.set(l.kind, (stubs.get(l.kind) ?? 0) + 1);
          once('decision-line-refused');
        } else if (outcome !== 'ok') {
          deps.latch.set('decision-log');
          once('decision-log-failed');
        }
      }
    },
  });
}
