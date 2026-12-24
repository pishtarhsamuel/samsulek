// The sell probe (PHASE3_DESIGN s.19.1, s.19.2, s.19.4 to s.19.12; step 3f-3): stage G of the vet. It picks up to
// three random ordinary holders of the vet's list, reads each one's wallet and token account (one getMultipleAccounts
// at P1 'safety'), builds an unsigned sell of `plannedTokens` (safety/probe-tx.ts), simulates it (at most two per
// probe) and judges the answer: a pass, a token reject, the next holder, or an error. Pure apart from its injected
// reads: no clock of its own, no timer, no node: module. D13 (s.19.12): the holder list, every candidate's owner and
// token account, the pre-read accounts, the recipients, the creator, the transaction, the simulation result, the
// parse and the decoded event stay in this call's locals; only a CheckResult (codes, program names, numbers and our
// own planned sale's amounts) and a ProbeSummary leave it, both scanned (P80). A throw's message is never kept.
import type { ReadClient } from '../chain/client.ts';
import { HARD_CAPS } from '../config/caps.ts';
import type { MonoClock } from '../core/clock.ts';
import { base58Exact } from '../core/encode.ts';
import { assertNoAddress } from '../core/redact.ts';
import type { Address, Slot } from '../core/solana.ts';
import { toText, type TokenUnits } from '../core/units.ts';
import type { Overlay, PoolRead } from '../execution/paper-model.ts';
import { parseLogs, type Frame, type ParsedLogs } from '../ingest/logs.ts';
import { decodeCurveTradeEvent, decodeSwapSellEvent } from '../venues/events.ts';
import { ataPda, isOnCurve, pumpGlobalPda, swapGlobalConfigPda } from '../venues/pda.ts';
import { PROGRAMS, WSOL } from '../venues/programs.ts';
import { decodeCurve, decodePumpGlobal, type CurveAccount, type PumpGlobal } from '../venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool, type SwapGlobalConfig, type SwapPool } from '../venues/pumpswap.ts';
import { decodeTokenAccountBase, type TokenProgram } from '../venues/spl.ts';
import type { Pricer } from './cost.ts';
import { checkResult, failureWord, type CheckResult, type RejectCode } from './policy.ts';
import { buildSellTx, probeKeys, type CurveSell, type ProbeTx, type SellKind, type SwapSell } from './probe-tx.ts';
import type { ProbeContext, ProbeOutcome, ProbeStep, ProbeSummary, RentSource } from './vet.ts';

export type ProbeVenue = 'pump-curve' | 'pumpswap';

/** What a failed simulation's code means (s.19.6's F7 classes); anything not listed is 'code'. */
type Judged = 'honeypot' | 'balance' | 'holder-guard' | 'probe-wrong' | 'curve-complete' | 'zero-out' | 'venue-disabled' | 'liquidity';
interface JudgeRow {
  /** The Custom codes of the row; empty when the row is a range. */
  readonly codes: readonly number[];
  /** A range of codes, both ends included; null for a list. */
  readonly range: readonly [number, number] | null;
  readonly then: Judged;
}

const row = (codes: readonly number[], then: Judged): JudgeRow => Object.freeze({ codes: Object.freeze([...codes]), range: null, then });
const span = (from: number, to: number, then: Judged): JudgeRow => Object.freeze({ codes: Object.freeze([]), range: Object.freeze([from, to] as const), then });

/**
 * s.19.6's F7 table as data (P79: part of ruleVersionOf), by the first `failed` line's program, rows in order; the
 * codes are VERIFIED_FACTS s.11 and s.18's. A program or code not listed is inconclusive {why: 'code'}.
 */
const JUDGE_TABLE = Object.freeze({
  'token-2022': Object.freeze([row([17, 37, 67], 'honeypot'), row([1], 'balance'), row([42], 'holder-guard'), row([3, 4, 11, 18], 'probe-wrong')]),
  'spl-token': Object.freeze([row([17], 'honeypot'), row([1], 'balance'), row([3, 4, 11, 18], 'probe-wrong'), row([37, 42, 67], 'probe-wrong')]),
  pump: Object.freeze([
    row([6005], 'curve-complete'),
    row([6023], 'balance'),
    row([6003], 'zero-out'),
    row([6094], 'probe-wrong'),
    row([6022, 6057, 6062, 6072, 6073, 6074], 'probe-wrong'),
    span(100, 5_999, 'probe-wrong'),
  ]),
  pumpswap: Object.freeze([
    row([6021], 'venue-disabled'),
    row([6004], 'zero-out'),
    row([6063], 'liquidity'),
    row([6001, 6013, 6053, 6058, 6059, 6060, 6061, 6062, 6079, 6080], 'probe-wrong'),
    span(100, 5_999, 'probe-wrong'),
  ]),
  'pump-fees': Object.freeze([span(0, 0xffff_ffff, 'probe-wrong')]),
});

/** The probe's fixed rules (s.19.1): part of ruleVersionOf (P79, C108). */
export const PROBE_RULES = Object.freeze({
  maxExamined: 64,
  maxPreReads: 3,
  maxSimulations: 2,
  slotWindow: 25,
  top: 10,
  signatureFee: 5_000n,
  minOut: 1n,
  minPoolBytes: 300,
  maxLossBpsHard: 500,
  selfTest: Object.freeze({ windowMs: 1_800_000, errors: 5 }),
  judge: JUDGE_TABLE,
});

/** core/rng.ts's unitInterval, handed in by app/ (A4: only app/ and cli/ may import it). */
export interface UnitInterval {
  unitInterval(): number;
}

/** 3h maps them (C103); each is called in its own try/catch, with a venue name only. */
export interface ProbeNotes {
  /** Five results that say our builder is wrong in 30 minutes, with no pass since. */
  builderSuspect(venue: ProbeVenue): void;
  /** A 6021 or set disable flags: the venue-disabled alert. */
  sellDisabled(venue: 'pumpswap'): void;
}

export interface ProbeDeps {
  /** The only value outside chain/ whose type holds simulate (C60). */
  readonly client: Pick<ReadClient, 'accounts' | 'simulate'>;
  /** rentFor(0) and rentFor(165): the node's rent (C8's cache). */
  readonly rent: RentSource;
  /** createSafety fixes paper-model's exactQuote (P50). */
  readonly pricer: Pricer;
  readonly random: UnitInterval;
  readonly mono: MonoClock;
  readonly notes: ProbeNotes;
}

/** What safety/held.ts hands in: a vet's context, and the tokens of the position in place of the planned buy's. */
export interface HeldContext extends Omit<ProbeContext, 'request'> {
  readonly request: { readonly venue: ProbeVenue; readonly mint: Address; readonly pool: Address };
  /** Sold in the simulation, exactly. */
  readonly tokens: bigint;
  /** Asked before each request; anything but true, or a throw: no further one, and 'read-failed'. */
  mayAsk(): boolean;
}

export interface ProbeService extends ProbeStep {
  /** The held probe's `honeypot` counts only while this is green (C104). */
  selfTest(venue: ProbeVenue): 'green' | 'not-green';
  /** One sale of the tokens held (s.24.24). Never throws; a context it cannot read, or a fault of ours: 'inconclusive'. */
  held(c: HeldContext): Promise<ProbeOutcome>;
}

// ---------------------------------------------------------------- results

type Numbers = Record<string, number | string>;

/** A result that ends the probe. */
interface Final {
  readonly result: 'pass' | 'reject' | 'error';
  readonly code: RejectCode | null;
  readonly numbers: Numbers;
  readonly outcome: ProbeOutcome;
  readonly lossBps: number | null;
}

/** A holder's attempt that goes on to the next holder: its why and extra numbers. */
interface Next {
  readonly next: true;
  readonly numbers: Numbers;
}

class Internal {
  readonly why: string;
  constructor(why: string) {
    this.why = why;
  }
}

const P1 = Object.freeze({ priority: 'P1', feature: 'safety' } as const);
const ZERO_OVERLAY: Overlay = Object.freeze({ quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });
const U64_MAX = (1n << 64n) - 1n;
const NONE_SUMMARY: ProbeSummary = Object.freeze({ method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null });

const isAddress = (v: unknown): v is Address => typeof v === 'string' && base58Exact(v, 32) !== null;
const isU64 = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;
const tokenProgramId = (p: TokenProgram): Address => (p === 'spl' ? PROGRAMS['spl-token'] : PROGRAMS['token-2022']);
const nextOf = (numbers: Numbers): Next => ({ next: true, numbers });
const final = (result: Final['result'], code: RejectCode | null, numbers: Numbers, outcome: ProbeOutcome, lossBps: number | null = null): Final => ({ result, code, numbers, outcome, lossBps });

/** ceil(n / d) for d > 0 and any sign of n (the truncated quotient is the ceiling of a negative). */
const ceilSigned = (n: bigint, d: bigint): bigint => (n > 0n ? (n + d - 1n) / d : n / d);

// ---------------------------------------------------------------- the context (s.19.2 step 1)

interface Ctx {
  readonly venue: ProbeVenue;
  readonly mint: Address;
  readonly pool: Address;
  readonly read: PoolRead;
  readonly holders: readonly unknown[];
  readonly creator: Address;
  readonly tokenProgram: TokenProgram;
  readonly bound: number;
}

/** Each field read once; null when any is not what the vet hands in. */
function contextOf(c: unknown): Ctx | null {
  if (typeof c !== 'object' || c === null) {
    return null;
  }
  const { request, read, holders, creator, tokenProgram, maxLossBps } = c as Record<string, unknown>;
  if (typeof request !== 'object' || request === null || typeof read !== 'object' || read === null) {
    return null;
  }
  const { venue, mint, pool } = request as Record<string, unknown>;
  if (venue !== 'pump-curve' && venue !== 'pumpswap') {
    return null;
  }
  if (tokenProgram !== 'spl' && tokenProgram !== 'token-2022') {
    return null;
  }
  if (typeof maxLossBps !== 'number' || !Number.isSafeInteger(maxLossBps) || maxLossBps < 0 || maxLossBps > PROBE_RULES.maxLossBpsHard) {
    return null;
  }
  if (!Array.isArray(holders) || !isAddress(creator) || !isAddress(mint) || !isAddress(pool)) {
    return null;
  }
  return {
    venue,
    mint,
    pool,
    read: read as PoolRead,
    holders: Array.from(holders as readonly unknown[]),
    creator,
    tokenProgram,
    bound: Math.min(maxLossBps, PROBE_RULES.maxLossBpsHard),
  };
}

// ---------------------------------------------------------------- the planned sale (step 2) and the quotes

/** The pricer's `out`, a u64; null for a non-quote, a throw or anything else. */
function quoteOut(pricer: Pricer, side: 'buy' | 'sell', amount: bigint, read: PoolRead): bigint | null {
  try {
    const q: unknown = pricer.exactQuote(side, amount, read, ZERO_OVERLAY);
    if (typeof q !== 'object' || q === null) {
      return null;
    }
    const { out } = q as { readonly out?: unknown };
    return isU64(out) ? out : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- candidates (s.19.4)

interface Candidate {
  readonly account: Address;
  readonly owner: Address;
}

/** The cheap filter over the whole list: enough tokens, outside the top 10, not the creator. */
function filtered(c: Ctx, planned: bigint): Candidate[] {
  const out: Candidate[] = [];
  for (const h of c.holders) {
    if (typeof h !== 'object' || h === null) {
      continue;
    }
    const { account, owner, amount, rank } = h as Record<string, unknown>; // each read once
    if (typeof amount !== 'bigint' || typeof rank !== 'number' || !isAddress(owner) || !isAddress(account)) {
      continue;
    }
    if (amount >= planned && rank > PROBE_RULES.top && owner !== c.creator) {
      out.push({ account, owner });
    }
  }
  return out;
}

/** A candidate's examination without a read (P65): an on-curve wallet holding its ATA; else the unfit why. */
function examine(c: Ctx, k: Candidate): 'off-curve' | 'not-ata' | null {
  const bytes = base58Exact(k.owner, 32);
  if (bytes === null || !isOnCurve(bytes)) {
    return 'off-curve';
  }
  return k.account === ataPda(k.owner, tokenProgramId(c.tokenProgram), c.mint) ? null : 'not-ata';
}

// ---------------------------------------------------------------- reading an answer (s.18.2's order)

type Read<T> = { readonly slot: Slot; readonly value: T };

/** The judgement of a read's answer, each failure an error that ends the probe. */
function answerOf(r: unknown, read: 'pre' | 'sim'): Read<unknown> | Final {
  if (typeof r !== 'object' || r === null) {
    return final('error', 'read-failed', { read, why: 'shape' }, 'read-failed');
  }
  const { ok } = r as { readonly ok?: unknown };
  if (ok !== true) {
    const { failure } = r as { readonly failure?: unknown };
    const { kind } = (typeof failure === 'object' && failure !== null ? failure : {}) as { readonly kind?: unknown };
    if (kind === 'stale') {
      return final('error', 'stale-read', { read, why: 'stale' }, 'read-failed');
    }
    return final('error', 'read-failed', { read, why: failureWord(kind) }, 'read-failed');
  }
  const { judged, contextSlot, value } = r as { readonly judged?: unknown; readonly contextSlot?: unknown; readonly value?: unknown };
  if (judged !== true) {
    return final('error', 'stale-read', { read, why: 'unjudged' }, 'read-failed');
  }
  if (typeof contextSlot !== 'bigint') {
    return final('error', 'read-failed', { read, why: 'no-context' }, 'read-failed');
  }
  return { slot: contextSlot as Slot, value };
}

const isFinal = (x: object): x is Final => 'result' in x;

/** One account of a pre-read: null for a missing one; its fields read once. */
interface Acc {
  readonly owner: Address;
  readonly lamports: bigint;
  readonly space: number;
  readonly executable: boolean;
  readonly data: Uint8Array;
}
function accOf(a: unknown): Acc | null {
  if (typeof a !== 'object' || a === null) {
    return null;
  }
  const { owner, lamports, space, executable, data } = a as Record<string, unknown>;
  if (!isAddress(owner) || typeof lamports !== 'bigint' || typeof space !== 'number' || typeof executable !== 'boolean' || !(data instanceof Uint8Array)) {
    return null;
  }
  return { owner, lamports, space, executable, data };
}

// ---------------------------------------------------------------- the self-test (s.19.11)

interface VenueState {
  times: number[];
  lastPass: number | null;
  noted: boolean;
}

/** One probe's run (all its state in locals). */
interface RunState {
  readonly c: Ctx;
  readonly d: ProbeDeps;
  /** What the simulation sells: the planned buy's tokens for a vet, the position's for a held probe. */
  readonly planned: bigint;
  /** Whether another request may go out: always, for a vet. */
  readonly mayAsk: () => boolean;
  preReads: number;
  sims: number;
  simSlot: Slot | null;
  kind: SellKind;
  /** On a curve false until a pre-read's curve was decoded (the cashback flag is known only then; R3 risk 1). */
  kindKnown: boolean;
  built: SellKind | null;
  counted: number;
  sellDisabled: boolean;
}

// ---------------------------------------------------------------- the probe

export function createProbe(d: ProbeDeps): ProbeService {
  const states: Record<ProbeVenue, VenueState> = {
    'pump-curve': { times: [], lastPass: null, noted: false },
    pumpswap: { times: [], lastPass: null, noted: false },
  };

  const nowMs = (): number | null => {
    try {
      const t: unknown = d.mono.nowMs();
      return typeof t === 'number' && Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  };

  /** A result marked "self-test: yes": counted, and the note once when five are in the window (s.19.11). */
  const count = (venue: ProbeVenue): void => {
    const s = states[venue];
    const now = nowMs();
    if (now === null) {
      return;
    }
    const window = PROBE_RULES.selfTest.windowMs;
    s.times = s.times.filter((t) => now - t < window && (s.lastPass === null || t >= s.lastPass));
    s.times.push(now);
    if (s.times.length >= PROBE_RULES.selfTest.errors && !s.noted) {
      s.noted = true;
      try {
        d.notes.builderSuspect(venue);
      } catch {
        // a throwing note changes nothing
      }
    }
  };

  const passed = (venue: ProbeVenue): void => {
    const s = states[venue];
    const now = nowMs();
    s.times = [];
    s.noted = false;
    s.lastPass = now;
  };

  const selfTest = (venue: ProbeVenue): 'green' | 'not-green' => {
    try {
      if (venue !== 'pump-curve' && venue !== 'pumpswap') {
        return 'not-green';
      }
      const { lastPass } = states[venue];
      const now = nowMs();
      return lastPass !== null && now !== null && now >= lastPass && now - lastPass < PROBE_RULES.selfTest.windowMs ? 'green' : 'not-green';
    } catch {
      return 'not-green';
    }
  };

  /** One probe and its booking, a vet's and a held one's alike: `tokens` null sells what the planned buy would give. */
  const booked = async (c: Ctx, tokens: bigint | null, mayAsk: () => boolean): Promise<{ readonly f: Final; readonly st: RunState } | Internal> => {
    const out = await probe(c, tokens, mayAsk);
    if (out instanceof Internal) {
      return out;
    }
    const { f, st } = out;
    for (let i = 0; i < st.counted; i += 1) {
      count(c.venue);
    }
    if (f.outcome === 'pass') {
      passed(c.venue);
    }
    if (st.sellDisabled) {
      try {
        d.notes.sellDisabled('pumpswap');
      } catch {
        // a throwing note changes nothing
      }
    }
    return out;
  };

  const run = async (ctx: ProbeContext): Promise<{ readonly check: CheckResult; readonly summary: ProbeSummary }> => {
    try {
      const c = contextOf(ctx);
      if (c === null) {
        return internal('context');
      }
      const out = await booked(c, null, () => true);
      if (out instanceof Internal) {
        return internal(out.why);
      }
      const { f, st } = out;
      const check = checkResult('sell-probe', f.result, f.code, f.numbers);
      const summary: ProbeSummary = Object.freeze({
        method: 'holder-sim',
        instruction: st.built ?? (st.kindKnown ? st.kind : null),
        outcome: f.outcome,
        attempts: st.sims as 0 | 1 | 2,
        lossBps: f.outcome === 'pass' || f.outcome === 'loss-high' ? f.lossBps : null,
        simSlot: st.simSlot,
      });
      try {
        assertNoAddress(check, [], 'probe-check');
        assertNoAddress(summary, [], 'probe-summary');
      } catch {
        return internal('address');
      }
      return Object.freeze({ check, summary });
    } catch {
      return internal('probe-throw');
    }
  };

  const held = async (ctx: HeldContext): Promise<ProbeOutcome> => {
    try {
      const c = contextOf(ctx);
      const { tokens } = ctx;
      if (c === null || !isU64(tokens) || tokens === 0n || typeof (ctx.mayAsk as unknown) !== 'function') {
        return 'inconclusive';
      }
      const mayAsk = (): boolean => {
        try {
          return (ctx.mayAsk() as unknown) === true;
        } catch {
          return false;
        }
      };
      const out = await booked(c, tokens, mayAsk);
      return out instanceof Internal ? 'inconclusive' : out.f.outcome;
    } catch {
      return 'inconclusive';
    }
  };

  /** Steps 2 to 5. */
  const probe = async (c: Ctx, tokens: bigint | null, mayAsk: () => boolean): Promise<{ readonly f: Final; readonly st: RunState } | Internal> => {
    const { pricer, random } = d;
    const planned = tokens ?? quoteOut(pricer, 'buy', HARD_CAPS.positionLamports, c.read);
    const st: RunState = {
      c,
      d,
      planned: planned ?? 0n,
      mayAsk,
      preReads: 0,
      sims: 0,
      simSlot: null,
      kind: c.venue === 'pumpswap' ? 'swap-sell' : 'sell-v3',
      kindKnown: c.venue === 'pumpswap',
      built: null,
      counted: 0,
      sellDisabled: false,
    };
    if (planned === null || planned === 0n) {
      return { f: final('reject', 'probe-inconclusive', { why: 'planned' }, 'inconclusive'), st };
    }
    const list = filtered(c, planned);
    if (list.length === 0) {
      return { f: final('reject', 'probe-no-holder', { why: 'none', examined: 0, tried: 0 }, 'no-holder'), st };
    }
    const unfit: Record<string, number> = {};
    const unfitAdd = (why: string): void => {
      unfit[why] = (unfit[why] ?? 0) + 1;
    };
    let k = 0;
    let examined = 0;
    let last: Next | null = null;
    while (st.preReads < PROBE_RULES.maxPreReads && st.sims < PROBE_RULES.maxSimulations) {
      // the lazy Fisher-Yates: one draw per candidate needed, each examined before any read
      let cand: Candidate | null = null;
      while (cand === null && k < list.length && examined < PROBE_RULES.maxExamined) {
        const u: unknown = random.unitInterval();
        if (typeof u !== 'number' || !Number.isFinite(u) || u < 0 || u >= 1) {
          return new Internal('random');
        }
        const i = k + Math.floor(u * (list.length - k));
        const drawn = list[i] as Candidate;
        list[i] = list[k] as Candidate;
        list[k] = drawn;
        k += 1;
        examined += 1;
        const why = examine(c, drawn);
        if (why === null) {
          cand = drawn;
        } else {
          unfitAdd(why);
        }
      }
      if (cand === null) {
        break;
      }
      const attempt = await tryHolder(st, cand);
      if (attempt instanceof Internal) {
        return attempt;
      }
      if ('unfit' in attempt) {
        unfitAdd(attempt.unfit);
        continue;
      }
      if ('next' in attempt) {
        last = attempt;
        continue;
      }
      return { f: withCounts(attempt, st), st };
    }
    if (st.sims === 0 || last === null) {
      return { f: final('reject', 'probe-no-holder', { why: 'unfit', examined, tried: st.preReads, ...unfit }, 'no-holder'), st };
    }
    return { f: final('reject', 'probe-inconclusive', { ...last.numbers, attempts: st.sims, tried: st.preReads }, 'inconclusive'), st };
  };

  return Object.freeze({ run, selfTest, held });
}

/** The 'internal' error: NOT_BUILT's summary shape (the vet makes it {why: 'probe'}). */
function internal(why: string): { readonly check: CheckResult; readonly summary: ProbeSummary } {
  return Object.freeze({ check: checkResult('sell-probe', 'error', 'internal', { why }), summary: NONE_SUMMARY });
}

/** s.19.9: rejects of a judged attempt carry attempts and tried, except venue-disabled and build. */
function withCounts(f: Final, st: RunState): Final {
  if (f.result !== 'reject' || f.outcome === 'venue-disabled' || f.outcome === 'build-failed') {
    return f;
  }
  return { ...f, numbers: { ...f.numbers, attempts: st.sims, tried: st.preReads } };
}

type Attempt = Final | Next | { readonly unfit: string } | Internal;

/** One holder: the pre-read, the venue's stops, the holder's fitness, the build, the simulation and the judgement. */
async function tryHolder(st: RunState, cand: Candidate): Promise<Attempt> {
  const { c, d } = st;
  const keys = probeKeys(c.venue, cand.owner, c.mint, c.tokenProgram);
  const want: Address[] =
    c.venue === 'pump-curve'
      ? [c.pool, pumpGlobalPda(), cand.owner, keys.tokenAccount, keys.accumulator]
      : [c.pool, swapGlobalConfigPda(), cand.owner, keys.tokenAccount, keys.sellerWsol, keys.accumulator, keys.accumulatorWsol];
  if (!st.mayAsk()) {
    return final('error', 'read-failed', { read: 'pre', why: 'late' }, 'read-failed');
  }
  st.preReads += 1;
  let answer: unknown;
  try {
    answer = await d.client.accounts(Object.freeze(want), P1);
  } catch {
    return final('error', 'read-failed', { read: 'pre', why: 'throw' }, 'read-failed');
  }
  const got = answerOf(answer, 'pre');
  if (isFinal(got)) {
    return got;
  }
  if (!Array.isArray(got.value) || got.value.length !== want.length) {
    return final('error', 'read-failed', { read: 'pre', why: 'length' }, 'read-failed');
  }
  const accs = Array.from(got.value as readonly unknown[], accOf);
  const s0 = got.slot;
  const venueAcc = accs[0] ?? null;
  const configAcc = accs[1] ?? null;
  const wallet = accs[2] ?? null;
  const tokenAcc = accs[3] ?? null;

  // the venue's accounts: each failure a stop (s.19.4's first table)
  let curve: CurveAccount | null = null;
  let pool: SwapPool | null = null;
  if (c.venue === 'pump-curve') {
    const v = venueAcc === null ? null : decodeCurve(venueAcc.owner, venueAcc.data);
    if (v === null || v === 'newer') {
      st.counted += 1;
      return final('reject', 'probe-inconclusive', { why: 'venue-read' }, 'inconclusive');
    }
    curve = v;
    st.kind = v.cashback ? 'sell-v2' : 'sell-v3';
    st.kindKnown = true;
    if (v.complete) {
      return final('reject', 'curve-complete', {}, 'curve-complete');
    }
    if (v.mayhem) {
      return final('reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' }, 'build-failed');
    }
    if (v.creator === null || v.creator !== c.creator) {
      return final('reject', 'probe-inconclusive', { why: 'creator-moved' }, 'inconclusive');
    }
  } else {
    const v = venueAcc === null ? null : decodeSwapPool(venueAcc.owner, venueAcc.data);
    if (v === null || v === 'newer') {
      st.counted += 1;
      return final('reject', 'probe-inconclusive', { why: 'venue-read' }, 'inconclusive');
    }
    pool = v;
    if (v.mayhem) {
      return final('reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' }, 'build-failed');
    }
    if (v.coinCreator === null || v.coinCreator !== c.creator) {
      return final('reject', 'probe-inconclusive', { why: 'creator-moved' }, 'inconclusive');
    }
    if (v.baseMint !== c.mint || v.quoteMint !== WSOL) {
      st.counted += 1;
      return final('reject', 'probe-inconclusive', { why: 'venue-read' }, 'inconclusive');
    }
    if (v.bytes < PROBE_RULES.minPoolBytes) {
      return final('reject', 'probe-inconclusive', { why: 'pool-short' }, 'inconclusive');
    }
  }
  let pumpGlobal: PumpGlobal | null = null;
  let config: SwapGlobalConfig | null = null;
  if (c.venue === 'pump-curve') {
    const g = configAcc === null ? null : decodePumpGlobal(configAcc.owner, configAcc.data);
    if (g === null || g === 'newer') {
      st.counted += 1;
      return final('reject', 'probe-inconclusive', { why: 'config' }, 'inconclusive');
    }
    pumpGlobal = g;
  } else {
    const g = configAcc === null ? null : decodeSwapGlobalConfig(configAcc.owner, configAcc.data);
    if (g === null || g === 'newer') {
      st.counted += 1;
      return final('reject', 'probe-inconclusive', { why: 'config' }, 'inconclusive');
    }
    config = g;
    if (g.disableFlags !== 0) {
      st.sellDisabled = true;
      return final('reject', 'probe-venue-disabled', { why: 'flags' }, 'venue-disabled');
    }
  }
  const buyback = pumpGlobal !== null ? pumpGlobal.buybackRecipients[0] : config?.buybackRecipients[0];
  const feeRecipient = pumpGlobal !== null ? pumpGlobal.feeRecipients[0] : config?.protocolFeeRecipients[0];
  const needsFee = c.venue === 'pumpswap' || st.kind === 'sell-v2';
  if (buyback === undefined || (needsFee && feeRecipient === undefined)) {
    st.counted += 1;
    return final('reject', 'probe-inconclusive', { why: 'recipients' }, 'inconclusive');
  }

  // the holder: each failure an unfit candidate (s.19.4's second table)
  if (wallet === null) {
    return { unfit: 'wallet-missing' };
  }
  if (wallet.owner !== PROGRAMS.system || wallet.space !== 0 || wallet.executable) {
    return { unfit: 'wallet-kind' };
  }
  const rent0 = d.rent.rentFor(0);
  const rent165 = c.venue === 'pumpswap' ? d.rent.rentFor(165) : 0n;
  if (!isU64(rent0) || !isU64(rent165)) {
    return final('error', 'read-failed', { why: 'rent' }, 'read-failed');
  }
  if (wallet.lamports < rent0 + PROBE_RULES.signatureFee + rent165) {
    return { unfit: 'wallet-floor' };
  }
  const base = tokenAcc === null ? null : decodeTokenAccountBase(tokenAcc.owner, tokenAcc.data);
  if (base === null || base.program !== c.tokenProgram || base.mint !== c.mint || base.owner !== cand.owner) {
    return { unfit: 'account-unfit' };
  }
  if (base.amount < st.planned) {
    return { unfit: 'balance' };
  }
  if (c.venue === 'pump-curve') {
    const acc = accs[4] ?? null;
    if (acc === null || acc.owner !== PROGRAMS.pump) {
      return { unfit: 'accumulator' };
    }
  } else {
    if ((got.value as readonly unknown[])[4] !== null) {
      return { unfit: 'wsol-exists' };
    }
    if (pool?.cashback === true) {
      const acc = accs[5] ?? null;
      const accWsol = accs[6] ?? null;
      if (acc === null || acc.owner !== PROGRAMS.pumpswap || accWsol === null || accWsol.owner !== PROGRAMS['spl-token']) {
        return { unfit: 'cashback-accounts' };
      }
    }
  }

  // the build (s.19.3)
  const amount = st.planned as TokenUnits;
  const input: CurveSell | SwapSell =
    curve !== null
      ? {
          kind: st.kind as 'sell-v3' | 'sell-v2',
          mint: c.mint,
          curve: c.pool,
          tokenProgram: c.tokenProgram,
          seller: cand.owner,
          sellerTokenAccount: cand.account,
          buybackRecipient: buyback,
          feeRecipient: st.kind === 'sell-v2' ? (feeRecipient as Address) : null,
          creator: st.kind === 'sell-v2' ? curve.creator : null,
          expectedCreator: c.creator,
          mayhem: curve.mayhem,
          amount,
        }
      : {
          kind: 'swap-sell',
          pool: c.pool,
          mint: c.mint,
          tokenProgram: c.tokenProgram,
          seller: cand.owner,
          sellerTokenAccount: cand.account,
          baseVault: (pool as SwapPool).baseVault,
          quoteVault: (pool as SwapPool).quoteVault,
          coinCreator: (pool as SwapPool).coinCreator as Address,
          expectedCreator: c.creator,
          protocolFeeRecipient: feeRecipient as Address,
          buybackRecipient: buyback,
          cashback: (pool as SwapPool).cashback,
          mayhem: (pool as SwapPool).mayhem,
          amount,
        };
  const tx = buildSellTx(input);
  if ('refused' in tx) {
    st.counted += 1;
    return final('reject', 'probe-inconclusive', { why: 'build', refused: tx.refused }, 'build-failed');
  }
  st.built = tx.kind;

  // the simulation (s.19.5)
  if (!st.mayAsk()) {
    return final('error', 'read-failed', { read: 'sim', why: 'late' }, 'read-failed');
  }
  st.sims += 1;
  let sim: unknown;
  try {
    sim = await d.client.simulate(tx.bytes, P1);
  } catch {
    return final('error', 'read-failed', { read: 'sim', why: 'throw' }, 'read-failed');
  }
  if (typeof sim === 'object' && sim !== null && (sim as { readonly ok?: unknown }).ok !== true) {
    const { failure } = sim as { readonly failure?: unknown };
    const { kind, code } = (typeof failure === 'object' && failure !== null ? failure : {}) as { readonly kind?: unknown; readonly code?: unknown };
    if (kind === 'bad-response' && code === 'lines') {
      return final('reject', 'probe-log-flood', {}, 'log-flood');
    }
  }
  const simGot = answerOf(sim, 'sim');
  if (isFinal(simGot)) {
    return simGot;
  }
  const s1 = simGot.slot;
  st.simSlot = s1;
  if (typeof simGot.value !== 'object' || simGot.value === null) {
    return final('error', 'read-failed', { read: 'sim', why: 'shape' }, 'read-failed');
  }
  const { err, executed, logs, fee, balances, tokens } = simGot.value as Record<string, unknown>; // each read once
  if (executed !== true) {
    return nextOf({ why: 'not-executed' });
  }
  let parsed: ParsedLogs;
  try {
    parsed = parseLogs(logs as Parameters<typeof parseLogs>[0]);
  } catch {
    return new Internal('logs');
  }
  if (parsed.broken) {
    return nextOf({ why: 'logs-broken' });
  }
  if (parsed.truncated) {
    return nextOf({ why: 'logs-truncated' });
  }
  if (err !== null) {
    return judgeFailure(st, tx, err, parsed);
  }
  return judgeSuccess(st, tx, { s0, s1, fee, balances, tokens, parsed, curve, pool });
}

// ---------------------------------------------------------------- a failed simulation (s.19.6)

const NAMED: ReadonlySet<string> = new Set(['spl-token', 'token-2022', 'pump', 'pumpswap', 'pump-fees', 'system', 'ata']);

function judgeFailure(st: RunState, tx: ProbeTx, err: unknown, parsed: ParsedLogs): Final | Next {
  const { kind, index, custom } = (typeof err === 'object' && err !== null ? err : {}) as { readonly kind?: unknown; readonly index?: unknown; readonly custom?: unknown };
  if (kind !== 'instruction') {
    return nextOf({ why: 'tx-error' });
  }
  const first = parsed.firstFailure;
  if (first === null) {
    return nextOf({ why: 'no-failed-line' });
  }
  if (first.topIndex !== index || first.custom !== (custom ?? null)) {
    return nextOf({ why: 'attribution' });
  }
  if (index !== tx.sellIndex) {
    return nextOf({ why: 'helper', index: typeof index === 'number' ? index : -1 });
  }
  if (first.insideToken2022) {
    return final('reject', 'probe-honeypot', { why: 'hook' }, 'honeypot');
  }
  const code = first.custom;
  if (code === null) {
    return nextOf({ why: 'non-custom' });
  }
  const program = NAMED.has(first.program) ? first.program : 'other';
  const rows: readonly JudgeRow[] = Object.hasOwn(JUDGE_TABLE, program) ? JUDGE_TABLE[program as keyof typeof JUDGE_TABLE] : [];
  const hit = rows.find((r) => r.codes.includes(code) || (r.range !== null && code >= r.range[0] && code <= r.range[1]));
  switch (hit?.then) {
    case 'honeypot':
      return final('reject', 'probe-honeypot', { why: 'token', code }, 'honeypot');
    case 'balance':
      return nextOf({ why: 'balance' });
    case 'holder-guard':
      return nextOf({ why: 'holder-guard' });
    case 'liquidity':
      return nextOf({ why: 'liquidity' });
    case 'probe-wrong':
      st.counted += 1;
      return nextOf({ why: 'probe-wrong', program, code });
    case 'curve-complete':
      return final('reject', 'curve-complete', {}, 'curve-complete');
    case 'zero-out':
      return final('reject', 'probe-loss-high', { why: 'zero-out' }, 'loss-high');
    case 'venue-disabled':
      st.sellDisabled = true;
      return final('reject', 'probe-venue-disabled', { why: 'sell' }, 'venue-disabled');
    default:
      return nextOf({ why: 'code', program, code });
  }
}

// ---------------------------------------------------------------- a successful simulation (s.19.7, s.19.8)

interface Success {
  readonly s0: Slot;
  readonly s1: Slot;
  readonly fee: unknown;
  readonly balances: unknown;
  readonly tokens: unknown;
  readonly parsed: ParsedLogs;
  readonly curve: CurveAccount | null;
  readonly pool: SwapPool | null;
}

/** The one token-balance entry at `index` of a list, or null for none, several or a malformed one. */
function entryAt(list: readonly unknown[], index: number): { readonly mint: unknown; readonly owner: unknown; readonly amount: unknown } | null | 'several' {
  let found: { readonly mint: unknown; readonly owner: unknown; readonly amount: unknown } | null = null;
  for (const e of list) {
    if (typeof e !== 'object' || e === null) {
      return 'several';
    }
    const { accountIndex, mint, owner, amount } = e as Record<string, unknown>;
    if (accountIndex === index) {
      if (found !== null) {
        return 'several';
      }
      found = { mint, owner, amount };
    }
  }
  return found;
}

function judgeSuccess(st: RunState, tx: ProbeTx, s: Success): Final | Next {
  const { c, d } = st;
  // S1: the slot window
  const gap = s.s1 - s.s0;
  if (gap < 0n || gap > BigInt(PROBE_RULES.slotWindow)) {
    return nextOf({ why: 'slot', slots: Number(gap) });
  }
  // S2: the shape
  if (typeof s.balances !== 'object' || s.balances === null || typeof s.tokens !== 'object' || s.tokens === null || typeof s.fee !== 'bigint') {
    return nextOf({ why: 'shape' });
  }
  const { pre, post } = s.balances as { readonly pre?: unknown; readonly post?: unknown };
  const { pre: tpre, post: tpost } = s.tokens as { readonly pre?: unknown; readonly post?: unknown };
  const n = tx.keys.length;
  if (!Array.isArray(pre) || !Array.isArray(post) || pre.length !== n || post.length !== n || !Array.isArray(tpre) || !Array.isArray(tpost)) {
    return nextOf({ why: 'shape' });
  }
  const lam = (list: readonly unknown[], i: number): bigint | null => {
    const v: unknown = list[i];
    return typeof v === 'bigint' ? v : null;
  };
  // S3: the seller's decrease, exactly plannedTokens
  const a = entryAt(tpre as readonly unknown[], tx.sellerTokenIndex);
  const b = entryAt(tpost as readonly unknown[], tx.sellerTokenIndex);
  if (
    a === null ||
    b === null ||
    a === 'several' ||
    b === 'several' ||
    a.mint !== c.mint ||
    b.mint !== c.mint ||
    a.owner !== tx.keys[0] ||
    b.owner !== tx.keys[0] ||
    typeof a.amount !== 'bigint' ||
    typeof b.amount !== 'bigint' ||
    a.amount - b.amount !== st.planned
  ) {
    return final('reject', 'probe-mismatch', { why: 'decrease' }, 'mismatch');
  }
  // S4: the watched accounts existed; the WSOL helper came and went
  for (const i of tx.watched) {
    const v = lam(pre as readonly unknown[], i);
    if (v === null || v <= 0n) {
      return nextOf({ why: 'accumulator' });
    }
  }
  let helper = 0n;
  if (tx.helperIndex !== null) {
    const hp = lam(pre as readonly unknown[], tx.helperIndex);
    const hq = lam(post as readonly unknown[], tx.helperIndex);
    const posted = entryAt(tpost as readonly unknown[], tx.helperIndex);
    if (hp !== 0n || hq !== 0n || posted !== null) {
      return nextOf({ why: 'helper' });
    }
    helper = hq - hp;
  }
  // proceeds: the payer's change plus the fee (and the helper's change, 0 by S4; C107)
  const p0 = lam(pre as readonly unknown[], 0);
  const q0 = lam(post as readonly unknown[], 0);
  if (p0 === null || q0 === null) {
    return nextOf({ why: 'shape' });
  }
  const proceeds = q0 - p0 + s.fee + helper;
  // S5
  if (proceeds <= 0n) {
    return final('reject', 'probe-loss-high', { why: 'zero-out' }, 'loss-high');
  }
  // S6, S7: the event (s.19.7 steps 1 to 6)
  const frames = s.parsed.frames.filter((f: Frame) => f.depth === 1 && f.topIndex === tx.sellIndex);
  const frame = frames.length === 1 ? (frames[0] as Frame) : null;
  if (frame === null || frame.program !== tx.venueProgram) {
    st.counted += 1;
    return nextOf({ why: 'event', at: 'frame' });
  }
  if (frame.data.length !== 1 || frame.oddData !== 0) {
    st.counted += 1;
    return nextOf({ why: 'event', at: 'payload' });
  }
  const payload = frame.data[0] as Uint8Array;
  let reserves: PoolRead;
  let payout: bigint;
  let preRead: PoolRead | null;
  const read = c.read;
  if (s.curve !== null) {
    const e = decodeCurveTradeEvent(payload);
    if (!e.ok) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'decode' });
    }
    const ev = e.event;
    if (ev.mint !== c.mint || ev.user !== tx.keys[0] || ev.isBuy || ev.tokenAmount !== st.planned) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'bind' });
    }
    const vq = ev.virtualSolAfter + ev.solAmount;
    const vt = ev.virtualTokenAfter - ev.tokenAmount;
    if (vt < 1n) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'reserves' });
    }
    payout = ev.netOut;
    const curveRead = read.curve;
    reserves = curveRead === null ? read : { ...read, curve: { ...curveRead, virtualQuote: vq as typeof curveRead.virtualQuote, virtualToken: vt as typeof curveRead.virtualToken } };
    preRead = curveRead === null ? null : { ...read, curve: { ...curveRead, virtualQuote: s.curve.virtualQuote, virtualToken: s.curve.virtualToken } };
  } else {
    const e = decodeSwapSellEvent(payload);
    if (!e.ok) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'decode' });
    }
    const ev = e.event;
    if (ev.pool !== c.pool || ev.user !== tx.keys[0] || ev.baseAmountIn !== st.planned) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'bind' });
    }
    const B = ev.poolBaseBefore;
    const Q = ev.poolQuoteBefore + ev.virtualQuote;
    if (B <= 0n || Q <= 0n) {
      st.counted += 1;
      return nextOf({ why: 'event', at: 'reserves' });
    }
    payout = ev.userQuoteOut;
    const minQ = (x: bigint, y: bigint): bigint => (x < y ? x : y);
    reserves = { ...read, tokenReserve: B as PoolRead['tokenReserve'], effectiveQuote: Q as NonNullable<PoolRead['effectiveQuote']>, quoteReserve: minQ(read.quoteReserve, Q) as PoolRead['quoteReserve'] };
    const qPre = ev.poolQuoteBefore + (s.pool as SwapPool).virtualQuoteReserves;
    preRead =
      qPre > 0n
        ? { ...read, tokenReserve: B as PoolRead['tokenReserve'], effectiveQuote: qPre as NonNullable<PoolRead['effectiveQuote']>, quoteReserve: minQ(read.quoteReserve, qPre) as PoolRead['quoteReserve'] }
        : null;
  }
  if (payout !== proceeds) {
    return final('reject', 'probe-mismatch', { why: 'event-net' }, 'mismatch');
  }
  // S8: the quote on the event's pre-trade reserves
  const quote = quoteOut(d.pricer, 'sell', st.planned, reserves);
  if (quote === null || quote === 0n) {
    st.counted += 1;
    return nextOf({ why: 'quote' });
  }
  const qPre = preRead === null ? null : quoteOut(d.pricer, 'sell', st.planned, preRead);
  // S9: the loss
  const lossBps = Number(ceilSigned((quote - proceeds) * 10_000n, quote));
  const bound = c.bound;
  if (lossBps > bound) {
    return final('reject', 'probe-loss-high', { lossBps, bound }, 'loss-high', lossBps);
  }
  if (lossBps < -bound) {
    st.counted += 1;
    return nextOf({ why: 'above-quote', lossBps, bound });
  }
  const numbers: Numbers = {
    instruction: tx.kind,
    attempts: st.sims,
    tried: st.preReads,
    lossBps,
    slots: Number(gap),
    quote: toText(quote),
    proceeds: toText(proceeds),
  };
  if (qPre !== null) {
    numbers['moveBps'] = Number(ceilSigned((qPre - quote) * 10_000n, quote));
  }
  return final('pass', null, numbers, 'pass', lossBps);
}
