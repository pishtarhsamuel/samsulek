// The vet (PHASE3_DESIGN s.18.1, s.18.2, s.18.4, s.18.6, s.18.8): one token's safety checks, read one call at a time
// at P1 'safety', in s.18.4's stages, to a VetVerdict of codes and numbers. Pure apart from its injected reads: no
// clock of its own, no timer, no node: module. Only CheckResults, counts, HolderStats, a Tag and the request's own
// mint and pool leave it (C87): the holder list and the creator's address live in this call's locals and reach only
// holdersOf, the tagger (bytes) and the probe. A throw's message is never kept. In 3e every vet rejects on purpose:
// the probe is NOT_BUILT and the first-seen source (3g) is not wired.
import type { Account, KeyedAccount } from '../chain/decode.ts';
import type { ReadClient } from '../chain/client.ts';
import type { ChainResult } from '../chain/rpc.ts';
import { HARD_CAPS, TUNABLE_BOUNDS } from '../config/caps.ts';
import type { Tunables } from '../config/tunables.ts';
import type { MonoClock, WallClock } from '../core/clock.ts';
import { base58Exact } from '../core/encode.ts';
import { assertNoAddress } from '../core/redact.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { Tag, Tagger } from '../core/tags.ts';
import { toText, type Lamports } from '../core/units.ts';
import type { PoolRead } from '../execution/paper-model.ts';
import { learnPoolKeys, poolKeys, poolReadOf, type PoolKeysLearned, type PoolRefusal } from '../ingest/pools.ts';
import type { Venue } from '../risk/plan.ts';
import { decodeMetaplexMetadata, metadataPda, type MetaplexRead } from '../venues/metaplex.ts';
import { decodeCurve } from '../venues/pump-curve.ts';
import { decodeSwapPool } from '../venues/pumpswap.ts';
import { poolCost, type Pricer } from './cost.ts';
import type { DeployWatch } from './deploy.ts';
import { holderQueries, holdersOf, type HolderAccount, type HolderStats } from './holders.ts';
import { parseMint, type MintFacts } from './mint.ts';
import { accountBytesFor, checkResult, failureWord, holderChecks, mayhemCheck, metadataCheck, mintChecks, type CheckResult, type RejectCode, type SafetyCheck } from './policy.ts';

export interface VetRequest {
  readonly mint: Address;
  readonly venue: Venue;
  readonly pool: Address;
  readonly priority: 'P1';
  readonly feature: 'safety';
}

export type ProbeOutcome = 'pass' | 'honeypot' | 'mismatch' | 'loss-high' | 'inconclusive' | 'no-holder' | 'log-flood' | 'venue-disabled' | 'curve-complete' | 'build-failed' | 'read-failed';

/** s.3's probe summary: persisted; never the holder, the result or a log line. */
export interface ProbeSummary {
  readonly method: 'holder-sim' | 'none';
  readonly instruction: 'sell-v3' | 'sell-v2' | 'swap-sell' | null;
  readonly outcome: ProbeOutcome;
  readonly attempts: 0 | 1 | 2 | 3;
  readonly lossBps: number | null;
  readonly simSlot: Slot | null;
}

export interface VetVerdict {
  readonly mint: Address;
  readonly venue: Venue;
  readonly pool: Address;
  readonly verdict: 'pass' | 'reject';
  /** The code of the first result in run order that is not a pass; 'busy' for busy; null exactly on a pass. */
  readonly reason: RejectCode | null;
  readonly busy: 'queue-full' | 'voided' | null;
  readonly checkedAt: number;
  readonly expiresAt: number;
  readonly ruleVersion: string;
  /** The batch's context slot; null when the vet ended before it. */
  readonly slot: Slot | null;
  /** Run order, each name at most once. */
  readonly checks: readonly CheckResult[];
  readonly tokenProgram: 'spl' | 'token-2022' | null;
  readonly extensionTypes: readonly number[];
  readonly liquidityLamports: Lamports | null;
  readonly poolMinTrade: Lamports | null;
  readonly estCostBps: { readonly atMin: number | null; readonly atMax: number | null };
  readonly holders: HolderStats | null;
  /** null when the creator was unreadable or the vet ended before it. */
  readonly creatorKey: Tag | null;
  readonly tokenAccountBytes: 165 | 170 | null;
  readonly probe: ProbeSummary;
}

/** Read once per vet: the thresholds and the version they make agree. */
export interface RuleSnapshot {
  readonly version: string;
  readonly tunables: Tunables;
}
export interface RuleSource {
  snapshot(): RuleSnapshot;
}
/** 3g; 3e wires NEVER_SEEN (always null). */
export interface FirstSeen {
  firstSeenMono(mint: Address): number | null;
}
/** app/entry-step.ts's AccountRent fits. */
export interface RentSource {
  rentFor(bytes: number): Lamports | null;
}
/** app/pool-reader.ts's VenueNotes fits. */
export interface VenueNotes {
  layoutNewer(venue: Venue): void;
}
export interface ProbeContext {
  readonly request: VetRequest;
  readonly read: PoolRead;
  readonly holders: readonly HolderAccount[];
  readonly creator: Address;
  /** The vet's own mint parse (facts.program; P72). */
  readonly tokenProgram: 'spl' | 'token-2022';
  /** tunables.safety.maxProbeLossBps from the vet's one rule snapshot (P72). */
  readonly maxLossBps: number;
}
export interface ProbeStep {
  run(c: ProbeContext): Promise<{ readonly check: CheckResult; readonly summary: ProbeSummary }>;
}
/** The rent a venue keeps per entry (U36, C93): createSafety fixes it to COST_RULES.keptRentLamports; tests set 0n. */
export interface KeptRentSource {
  keptRentFor(venue: 'pump-curve' | 'pumpswap'): Lamports | null;
}
export interface VetDeps {
  readonly client: Pick<ReadClient, 'accounts' | 'programAccounts'>;
  readonly deploy: DeployWatch;
  readonly firstSeen: FirstSeen;
  readonly mono: MonoClock;
  readonly wall: WallClock;
  readonly rent: RentSource;
  readonly tagger: Tagger;
  readonly notes: VenueNotes;
  voidVenues(venues: readonly Venue[]): void;
  readonly probe: ProbeStep;
  readonly pricer: Pricer;
  readonly keptRent: KeptRentSource;
}

/** The 13 names in run order (s.18.1). */
export const VET_CHECKS: readonly SafetyCheck[] = Object.freeze([
  'deploy',
  'venue',
  'token-program',
  'extensions',
  'authorities',
  'metadata',
  'mayhem',
  'age',
  'liquidity',
  'cost-rule',
  'holders',
  'creator',
  'sell-probe',
] as const);

/** No probe yet (3e): a reject, never a pass (s.18.4 stage G). */
const NOT_BUILT_SUMMARY: ProbeSummary = Object.freeze({ method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null });
export const NOT_BUILT: ProbeStep = Object.freeze({
  run: (): Promise<{ readonly check: CheckResult; readonly summary: ProbeSummary }> =>
    Promise.resolve(Object.freeze({ check: checkResult('sell-probe', 'reject', 'probe-inconclusive', { why: 'not-built' }), summary: NOT_BUILT_SUMMARY })),
});

/** C88: each of the 13 names exactly once, each a pass with a null code. Never throws. */
export function passed(checks: readonly CheckResult[]): boolean {
  try {
    if (!Array.isArray(checks)) {
      return false;
    }
    const list: readonly unknown[] = checks.slice();
    if (list.length !== VET_CHECKS.length) {
      return false;
    }
    // 13 entries naming all 13 checks: a name seen twice would leave one of them out, so no repeat test is needed
    const seen = new Set<unknown>();
    for (const c of list) {
      const { name, result, code } = c as { readonly name?: unknown; readonly result?: unknown; readonly code?: unknown };
      if (result !== 'pass' || code !== null) {
        return false;
      }
      seen.add(name);
    }
    return VET_CHECKS.every((n) => seen.has(n));
  } catch {
    return false;
  }
}

const REQUEST_VENUES: readonly Venue[] = Object.freeze(['pump-curve', 'pumpswap', 'raydium-cpmm'] as const);

const isAddress = (v: unknown): v is Address => typeof v === 'string' && base58Exact(v, 32) !== null;

/** s.18.2 step 1: a request of canonical addresses, a known venue, P1 'safety'; a frozen copy, or null. Never throws. */
function requestOf(r: unknown): VetRequest | null {
  try {
    if (typeof r !== 'object' || r === null) {
      return null;
    }
    const { mint, venue, pool, priority, feature } = r as Record<string, unknown>; // each read once
    if (!isAddress(mint) || !isAddress(pool) || !REQUEST_VENUES.includes(venue as Venue) || priority !== 'P1' || feature !== 'safety') {
      return null;
    }
    return Object.freeze({ mint, venue: venue as Venue, pool, priority, feature });
  } catch {
    return null;
  }
}

/** The vet's mutable record while it runs; frozen into the verdict at the end. */
interface Run {
  readonly request: VetRequest;
  readonly checks: CheckResult[];
  current: SafetyCheck;
  slot: Slot | null;
  tokenProgram: 'spl' | 'token-2022' | null;
  extensionTypes: readonly number[];
  liquidityLamports: Lamports | null;
  poolMinTrade: Lamports | null;
  atMin: number | null;
  atMax: number | null;
  holders: HolderStats | null;
  creatorKey: Tag | null;
  tokenAccountBytes: 165 | 170 | null;
  probe: ProbeSummary;
}

const notPass = (c: CheckResult): boolean => c.result !== 'pass';

/**
 * s.18.9's TTLs (s.5.8), a private copy of safety/cache.ts's CACHE_RULES (cache.ts imports this file, so this file
 * cannot import it; R2 allows no other export): the vet sets expiresAt itself (s.18.8), and a test pins that cache.ts's
 * ttlOf gives the same life to every verdict the vet makes.
 */
const TTL = Object.freeze({ passMs: 60_000, rejectMs: 300_000, errorMs: 30_000 });

/** A dep's CheckResult made again through checkResult: of the expected name, else that name's internal error. */
function own(name: SafetyCheck, x: unknown): CheckResult {
  try {
    const { name: n, result, code, numbers } = x as { readonly name?: unknown; readonly result?: unknown; readonly code?: unknown; readonly numbers?: unknown };
    if (n !== name) {
      return checkResult(name, 'error', 'internal', {});
    }
    return checkResult(name, result as CheckResult['result'], code as RejectCode | null, numbers as Readonly<Record<string, number | string>>);
  } catch {
    return checkResult(name, 'error', 'internal', {});
  }
}

/** s.18.2's judgement of one answer of steps 3 and 4, in order: its entries, or the error on `name`. */
function entriesOf(name: 'venue', read: 'pool' | 'batch', r: unknown, keys: number): { readonly slot: Slot; readonly value: readonly (Account | null)[] } | CheckResult {
  const { ok } = r as { readonly ok?: unknown };
  if (ok !== true) {
    const { failure } = r as { readonly failure?: unknown };
    const { kind } = failure as { readonly kind?: unknown };
    if (kind === 'stale') {
      return checkResult(name, 'error', 'stale-read', { read, why: 'stale' });
    }
    return checkResult(name, 'error', 'read-failed', { read, why: failureWord(kind) });
  }
  const { judged, contextSlot, value } = r as { readonly judged?: unknown; readonly contextSlot?: unknown; readonly value?: unknown };
  if (judged !== true) {
    return checkResult(name, 'error', 'stale-read', { read, why: 'unjudged' });
  }
  if (contextSlot === null || contextSlot === undefined) {
    return checkResult(name, 'error', 'read-failed', { read, why: 'no-context' });
  }
  if (!Array.isArray(value) || value.length !== keys) {
    return checkResult(name, 'error', 'read-failed', { read, why: 'length' });
  }
  return { slot: contextSlot as Slot, value: Object.freeze([...(value as readonly (Account | null)[])]) };
}

/** s.18.6's table for a PoolRefusal. */
function refusalCheck(refusal: PoolRefusal, venue: Venue, d: VetDeps): CheckResult {
  switch (refusal) {
    case 'venue-unsupported':
    case 'not-canonical':
    case 'wrong-mint':
    case 'missing':
    case 'malformed':
      return checkResult('venue', 'reject', 'venue-unsupported', { why: refusal });
    case 'venue-disabled':
      return checkResult('venue', 'reject', 'venue-disabled', {});
    case 'newer':
      try {
        d.notes.layoutNewer(venue);
      } catch {
        // a throwing note changes nothing: the reject and the void still come
      }
      try {
        d.voidVenues([venue]);
      } catch {
        // the reject holds
      }
      return checkResult('venue', 'reject', 'layout-newer', {});
    case 'quote-not-sol':
    case 'fee-unexpected':
    case 'curve-complete':
      return checkResult('venue', 'reject', refusal, {});
    default:
      return checkResult('venue', 'error', 'internal', {});
  }
}

const BPS = 10_000n;
const minOf = (a: number, b: number): number => (a < b ? a : b);

const isLimitBps = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000;

/** One account's owner and bytes, each read once. */
function partsOf(a: unknown): { readonly owner: Address; readonly data: Uint8Array } {
  const { owner, data } = a as { readonly owner: Address; readonly data: Uint8Array };
  return { owner, data };
}

/** What poolReadOf drops, from index 0 decoded again (s.18.2 step 4): null when the decode fails. */
interface VenueExtra {
  readonly creator: Address | null;
  readonly mayhem: boolean;
  /** The curve's own supply (token_total_supply) and real token reserve; null on a pool. */
  readonly curve: { readonly supply: bigint; readonly realToken: bigint } | null;
}
function extraOf(venue: 'pump-curve' | 'pumpswap', account: unknown): VenueExtra | null {
  const { owner, data } = partsOf(account);
  if (venue === 'pump-curve') {
    const c = decodeCurve(owner, data);
    if (c === null || c === 'newer') {
      return null;
    }
    return { creator: c.creator, mayhem: c.mayhem, curve: { supply: c.supply, realToken: c.realToken } };
  }
  const p = decodeSwapPool(owner, data);
  if (p === null || p === 'newer') {
    return null;
  }
  return { creator: p.coinCreator, mayhem: p.mayhem, curve: null };
}

/** The 'venue' result of an accepted read (s.18.6), after the refusals. */
function venueCheck(read: PoolRead, extra: VenueExtra | null, tunables: Tunables): CheckResult {
  const { venue, curve, fees } = read; // each read once
  if (curve !== null && curve.complete) {
    return checkResult('venue', 'reject', 'curve-complete', {});
  }
  if (extra === null) {
    return checkResult('venue', 'error', 'internal', { why: 'decode' });
  }
  const sets = fees.near.length;
  if (venue !== 'pump-curve') {
    return checkResult('venue', 'pass', null, { venue, sets });
  }
  if (extra.curve === null) {
    return checkResult('venue', 'error', 'internal', { why: 'decode' });
  }
  const { supply, realToken } = extra.curve;
  if (supply <= 0n || realToken > supply) {
    return checkResult('venue', 'reject', 'curve-progress', { why: 'unreadable', mayhem: extra.mayhem ? 1 : 0 }); // C100
  }
  const tunable: unknown = tunables.risk.curveProgressBps;
  if (!isLimitBps(tunable)) {
    return checkResult('venue', 'error', 'internal', {});
  }
  const limit = minOf(tunable, HARD_CAPS.curveProgressMaxBps);
  const progressBps = Number(((supply - realToken) * BPS + supply - 1n) / supply);
  if (progressBps >= limit) {
    return checkResult('venue', 'reject', 'curve-progress', { progressBps, limit });
  }
  return checkResult('venue', 'pass', null, { venue, sets, progressBps });
}

/** 'age' (s.18.6): limit max(tunable, HARD); unseen or young rejects; a negative age is internal. */
function ageCheck(d: VetDeps, mint: Address, tunables: Tunables): CheckResult {
  try {
    const tunable: unknown = tunables.risk.tokenAgeMs;
    if (typeof tunable !== 'number' || !Number.isSafeInteger(tunable)) {
      return checkResult('age', 'error', 'internal', {});
    }
    const limitMs = tunable > HARD_CAPS.tokenAgeMinMs ? tunable : HARD_CAPS.tokenAgeMinMs;
    const first: unknown = d.firstSeen.firstSeenMono(mint);
    if (first === null) {
      return checkResult('age', 'reject', 'too-young', { why: 'unseen', limitMs });
    }
    const now: unknown = d.mono.nowMs();
    if (typeof first !== 'number' || typeof now !== 'number' || !Number.isFinite(first) || !Number.isFinite(now)) {
      return checkResult('age', 'error', 'internal', {});
    }
    const ageMs = now - first;
    if (ageMs < 0) {
      return checkResult('age', 'error', 'internal', {});
    }
    if (ageMs < limitMs) {
      return checkResult('age', 'reject', 'too-young', { why: 'young', ageMs, limitMs });
    }
    return checkResult('age', 'pass', null, { ageMs, limitMs });
  } catch {
    return checkResult('age', 'error', 'internal', {});
  }
}

/** 'liquidity' (s.18.6): the real payable SOL (quoteReserve, never effectiveQuote) at least max(tunable, HARD 1 SOL). */
function liquidityCheck(read: PoolRead, tunables: Tunables): CheckResult {
  try {
    const tunable: unknown = tunables.safety.minLiquidityLamports;
    const reserve: unknown = read.quoteReserve;
    if (typeof tunable !== 'bigint' || typeof reserve !== 'bigint') {
      return checkResult('liquidity', 'error', 'internal', {});
    }
    const floor = TUNABLE_BOUNDS.safety.minLiquidityLamports[0];
    const limit = tunable > floor ? tunable : floor;
    const numbers = { reserve: toText(reserve), limit: toText(limit) };
    return reserve >= limit ? checkResult('liquidity', 'pass', null, numbers) : checkResult('liquidity', 'reject', 'liquidity-low', numbers);
  } catch {
    return checkResult('liquidity', 'error', 'internal', {});
  }
}

const isRent = (v: unknown): v is Lamports => typeof v === 'bigint' && v >= 0n;

/** Stage E's 'cost-rule' (s.18.7, CPU only). */
function costCheck(d: VetDeps, read: PoolRead, facts: MintFacts, tunables: Tunables, run: Run): CheckResult {
  const bytes = accountBytesFor(facts);
  run.tokenAccountBytes = bytes;
  if (bytes === null) {
    return checkResult('cost-rule', 'error', 'internal', { why: 'bytes' });
  }
  let rent: unknown;
  try {
    rent = d.rent.rentFor(bytes);
  } catch {
    return checkResult('cost-rule', 'error', 'internal', {});
  }
  if (!isRent(rent)) {
    return checkResult('cost-rule', 'error', 'read-failed', { why: 'rent' });
  }
  const venue = read.venue === 'pump-curve' ? 'pump-curve' : 'pumpswap';
  let kept: unknown;
  try {
    kept = d.keptRent.keptRentFor(venue);
  } catch {
    return checkResult('cost-rule', 'error', 'internal', {});
  }
  const c = poolCost(read, {
    pFailBps: tunables.paper.pFailBps,
    costRuleBps: tunables.risk.costRuleBps,
    tokenAccountRent: rent,
    pricer: d.pricer,
    keptRentLamports: kept as Lamports | null,
  });
  run.atMin = c.atMin;
  run.atMax = c.atMax;
  if (c.poolMinTrade === null) {
    return checkResult('cost-rule', 'reject', 'cost-rule', c.atMax === null ? { why: c.why ?? 'none-passes' } : { why: c.why ?? 'none-passes', atMax: c.atMax });
  }
  run.poolMinTrade = c.poolMinTrade;
  const numbers: Record<string, number | string> = { poolMinTrade: toText(c.poolMinTrade) };
  if (c.atMin !== null) {
    numbers['atMin'] = c.atMin;
  }
  if (c.atMax !== null) {
    numbers['atMax'] = c.atMax;
  }
  return checkResult('cost-rule', 'pass', null, numbers);
}

const PROBE_METHODS = new Set<unknown>(['holder-sim', 'none']);
const PROBE_INSTRUCTIONS = new Set<unknown>(['sell-v3', 'sell-v2', 'swap-sell', null]);
const PROBE_OUTCOMES = new Set<unknown>(['pass', 'honeypot', 'mismatch', 'loss-high', 'inconclusive', 'no-holder', 'log-flood', 'venue-disabled', 'curve-complete', 'build-failed', 'read-failed']);

/** A probe's summary of s.3's shape, as a frozen copy; null when it is not one. */
function summaryOf(s: unknown): ProbeSummary | null {
  if (typeof s !== 'object' || s === null) {
    return null;
  }
  const { method, instruction, outcome, attempts, lossBps, simSlot } = s as Record<string, unknown>; // each read once
  const lossOk = lossBps === null || (typeof lossBps === 'number' && Number.isSafeInteger(lossBps));
  const slotOk = simSlot === null || (typeof simSlot === 'bigint' && simSlot >= 0n && simSlot < 1n << 63n);
  if (!PROBE_METHODS.has(method) || !PROBE_INSTRUCTIONS.has(instruction) || !PROBE_OUTCOMES.has(outcome) || (attempts !== 0 && attempts !== 1 && attempts !== 2 && attempts !== 3) || !lossOk || !slotOk) {
    return null;
  }
  return Object.freeze({ method, instruction, outcome, attempts, lossBps, simSlot } as ProbeSummary);
}

const PROBE_INTERNAL = (): CheckResult => checkResult('sell-probe', 'error', 'internal', { why: 'probe' });

/** Stage G: the probe's answer checked (s.18.4). */
async function probeStage(d: VetDeps, c: ProbeContext, run: Run): Promise<CheckResult> {
  let out: unknown;
  try {
    out = await d.probe.run(c);
  } catch {
    return PROBE_INTERNAL();
  }
  try {
    const { check, summary } = out as { readonly check?: unknown; readonly summary?: unknown };
    const result = own('sell-probe', check);
    const s = summaryOf(summary);
    if (s === null || (result.result === 'error' && result.code === 'internal')) {
      return PROBE_INTERNAL();
    }
    assertNoAddress(result, [], 'probe-check');
    assertNoAddress(s, [], 'probe-summary');
    run.probe = s;
    return result;
  } catch {
    return PROBE_INTERNAL();
  }
}

const NONE_SUMMARY: ProbeSummary = NOT_BUILT_SUMMARY;

/**
 * One vet (s.18.2, s.18.4): every read one call at a time, P1 'safety'; stages A to G, each run in full on what it
 * has and the vet stopped at the first stage with a result that is not a pass. Never throws: a throw is an `internal`
 * error on the check being run. The verdict's last act is assertNoAddress over [mint, pool] (P59). expiresAt is
 * checkedAt: the service sets the TTL when it caches (s.18.9).
 */
export async function vetOnce(d: VetDeps, r: VetRequest, rules: RuleSnapshot): Promise<VetVerdict> {
  let checkedAt = 0;
  try {
    const now: unknown = d.wall.now();
    checkedAt = typeof now === 'number' && Number.isFinite(now) ? now : 0;
  } catch {
    checkedAt = 0;
  }
  const request = requestOf(r);
  if (request === null) {
    // a request the service would have refused: no verdict can name it, so it is the internal reject of an empty vet
    return badVerdict(checkedAt);
  }
  let version = '';
  let tunables: Tunables | null = null;
  try {
    const { version: v, tunables: t } = rules; // each read once
    version = typeof v === 'string' ? v : '';
    tunables = typeof t === 'object' && t !== null ? t : null;
  } catch {
    tunables = null;
  }
  const run: Run = {
    request,
    checks: [],
    current: 'deploy',
    slot: null,
    tokenProgram: null,
    extensionTypes: Object.freeze([]),
    liquidityLamports: null,
    poolMinTrade: null,
    atMin: null,
    atMax: null,
    holders: null,
    creatorKey: null,
    tokenAccountBytes: null,
    probe: NONE_SUMMARY,
  };
  try {
    if (tunables === null) {
      run.checks.push(checkResult('deploy', 'error', 'internal', {}));
    } else {
      await stages(d, run, tunables);
    }
  } catch {
    const i = run.checks.findIndex((c) => c.name === run.current);
    const internal = checkResult(run.current, 'error', 'internal', {});
    if (i >= 0) {
      run.checks.splice(i, run.checks.length - i, internal);
    } else {
      run.checks.push(internal);
    }
  }
  return verdictOf(run, checkedAt, version);
}

function badVerdict(checkedAt: number): VetVerdict {
  return Object.freeze({
    mint: '' as Address,
    venue: 'pump-curve',
    pool: '' as Address,
    verdict: 'reject',
    reason: 'internal',
    busy: null,
    checkedAt,
    expiresAt: checkedAt,
    ruleVersion: '',
    slot: null,
    checks: Object.freeze([]),
    tokenProgram: null,
    extensionTypes: Object.freeze([]),
    liquidityLamports: null,
    poolMinTrade: null,
    estCostBps: Object.freeze({ atMin: null, atMax: null }),
    holders: null,
    creatorKey: null,
    tokenAccountBytes: null,
    probe: NONE_SUMMARY,
  });
}

/** The verdict from the run, scanned for addresses last (P59). */
function verdictOf(run: Run, checkedAt: number, ruleVersion: string): VetVerdict {
  const make = (): VetVerdict => {
    const checks = Object.freeze(run.checks.slice());
    const ok = passed(checks);
    const first = checks.find(notPass);
    const reason: RejectCode | null = ok ? null : (first?.code ?? 'internal');
    const error = reason === 'internal' || checks.some((c) => c.result === 'error');
    const ttl = ok ? TTL.passMs : error ? TTL.errorMs : TTL.rejectMs;
    return Object.freeze({
      mint: run.request.mint,
      venue: run.request.venue,
      pool: run.request.pool,
      verdict: ok ? 'pass' : 'reject',
      reason,
      busy: null,
      checkedAt,
      expiresAt: checkedAt + ttl,
      ruleVersion,
      slot: run.slot,
      checks,
      tokenProgram: run.tokenProgram,
      extensionTypes: run.extensionTypes,
      liquidityLamports: run.liquidityLamports,
      poolMinTrade: run.poolMinTrade,
      estCostBps: Object.freeze({ atMin: run.atMin, atMax: run.atMax }),
      holders: run.holders,
      creatorKey: run.creatorKey,
      tokenAccountBytes: run.tokenAccountBytes,
      probe: run.probe,
    });
  };
  const v = make();
  try {
    assertNoAddress(v, [run.request.mint, run.request.pool], 'vet-verdict');
    return v;
  } catch {
    // P59: a reject with 'internal' {why: 'address'} on the check that was running; what a dep handed in is dropped
    const i = run.checks.findIndex((c) => c.name === run.current);
    const internal = checkResult(run.current, 'error', 'internal', { why: 'address' });
    if (i >= 0) {
      run.checks.splice(i, run.checks.length - i, internal);
    } else {
      run.checks.push(internal);
    }
    run.creatorKey = null;
    run.holders = null;
    run.probe = NONE_SUMMARY;
    return make();
  }
}

const P1 = Object.freeze({ priority: 'P1', feature: 'safety' } as const);

/** The stages (s.18.4); each pushes its results and returns when the vet stops. */
async function stages(d: VetDeps, run: Run, tunables: Tunables): Promise<void> {
  const { mint, pool, venue } = run.request;
  const push = (c: CheckResult): boolean => {
    run.checks.push(c);
    return c.result === 'pass';
  };
  // A: the venue, then 'deploy'
  if (venue !== 'pump-curve' && venue !== 'pumpswap') {
    run.current = 'venue';
    run.checks.push(checkResult('venue', 'reject', 'venue-unsupported', { why: 'venue' }));
    return;
  }
  run.current = 'deploy';
  let deployResult: unknown;
  try {
    deployResult = await d.deploy.check(venue);
  } catch {
    deployResult = null;
  }
  if (!push(own('deploy', deployResult))) {
    return;
  }
  // B: PumpSwap's first read, judged as 'venue'
  run.current = 'venue';
  const want = Object.freeze({ venue, pool, mint });
  let learned: PoolKeysLearned | null = null;
  if (venue === 'pumpswap') {
    const keys = poolKeys(want, null);
    if (typeof keys === 'string') {
      push(refusalCheck(keys, venue, d));
      return;
    }
    let first: unknown;
    try {
      first = await d.client.accounts(keys, P1);
    } catch {
      push(checkResult('venue', 'error', 'read-failed', { read: 'pool', why: 'throw' }));
      return;
    }
    const got = entriesOf('venue', 'pool', first, 1);
    if ('name' in got) {
      push(got);
      return;
    }
    const l = learnPoolKeys(want, got.value[0] ?? null);
    if (typeof l === 'string') {
      push(refusalCheck(l, venue, d));
      return;
    }
    learned = l;
  }
  // C: the batch at one context slot, then 'venue'
  const venueKeys = poolKeys(want, learned);
  if (typeof venueKeys === 'string') {
    push(refusalCheck(venueKeys, venue, d));
    return;
  }
  const pda = metadataPda(mint);
  const batch = venue === 'pump-curve' ? [...venueKeys, mint, pda] : [...venueKeys, pda];
  const mintAt = 3;
  const pdaAt = batch.length - 1;
  let answer: unknown;
  try {
    answer = await d.client.accounts(Object.freeze(batch), P1);
  } catch {
    push(checkResult('venue', 'error', 'read-failed', { read: 'batch', why: 'throw' }));
    return;
  }
  const got = entriesOf('venue', 'batch', answer, batch.length);
  if ('name' in got) {
    push(got);
    return;
  }
  run.slot = got.slot;
  const slice = got.value.slice(0, venueKeys.length);
  const read = poolReadOf(want, got.slot, slice, learned);
  if (typeof read === 'string') {
    push(refusalCheck(read, venue, d));
    return;
  }
  let extra: VenueExtra | null;
  try {
    extra = extraOf(venue, slice[0]);
  } catch {
    extra = null;
  }
  if (!push(venueCheck(read, extra, tunables)) || extra === null) {
    return;
  }
  // D: the mint's checks, 'metadata' and 'mayhem' on a parse that is ok, 'age', 'liquidity': all run, then the stop
  run.current = 'token-program';
  const mintAccount = got.value[mintAt] ?? null;
  let facts: MintFacts | null = null;
  if (mintAccount === null) {
    run.checks.push(checkResult('token-program', 'reject', 'mint-malformed', { bytes: 0, why: 'missing' }));
  } else {
    const parse = parseMint(mintAccount, mint);
    run.checks.push(...mintChecks(parse));
    if (parse.ok) {
      facts = parse.facts;
      run.tokenProgram = facts.program;
      run.extensionTypes = Object.freeze(facts.extensions.map((e) => e.type));
      run.current = 'metadata';
      const at = got.value[pdaAt] ?? null;
      const metaplex: MetaplexRead = at === null ? 'absent' : decodeMetaplexMetadata(at, mint);
      run.checks.push(metadataCheck(facts, metaplex));
      run.current = 'mayhem';
      run.checks.push(mayhemCheck(facts, extra.mayhem));
    }
  }
  run.current = 'age';
  run.checks.push(ageCheck(d, mint, tunables));
  run.current = 'liquidity';
  run.liquidityLamports = read.quoteReserve;
  run.checks.push(liquidityCheck(read, tunables));
  if (run.checks.some(notPass) || facts === null) {
    return;
  }
  // E: creator null stops before any holder read (C31); else the creator's tag, then the cost rule (CPU only)
  run.current = 'creator';
  const creator = extra.creator;
  if (creator === null) {
    push(checkResult('creator', 'reject', 'creator-unreadable', {}));
    return;
  }
  const creatorKey = tagOf(d, creator);
  if (creatorKey === null) {
    push(checkResult('creator', 'error', 'internal', {}));
    return;
  }
  run.creatorKey = creatorKey;
  run.current = 'cost-rule';
  if (!push(costCheck(d, read, facts, tunables, run))) {
    return;
  }
  // F: the holder reads, one at a time, stopping at the first failure; then 'holders' and 'creator'
  run.current = 'holders';
  const queries = holderQueries(mint, facts.program);
  if (queries === null) {
    push(checkResult('holders', 'error', 'internal', {}));
    return;
  }
  const answers: ChainResult<readonly KeyedAccount[]>[] = [];
  for (let i = 0; i < queries.length; i += 1) {
    let a: ChainResult<readonly KeyedAccount[]>;
    try {
      a = await d.client.programAccounts(queries[i] as (typeof queries)[number], P1);
    } catch {
      push(checkResult('holders', 'error', 'read-failed', { why: 'throw', query: i + 1 }));
      return;
    }
    answers.push(a);
    if (a.ok !== true) {
      break;
    }
    if ((a.judged as unknown) !== true) {
      push(checkResult('holders', 'error', 'stale-read', { why: 'unjudged', query: i + 1 })); // holdersOf does not look (P284)
      return;
    }
  }
  const outcome = holdersOf({ mint, program: facts.program, supply: facts.supply, excludeOwner: pool, creator, answers });
  const held = holderChecks(outcome, tunables.safety);
  run.holders = outcome.ok ? outcome.stats : null;
  for (const c of held) {
    run.current = c.name;
    run.checks.push(c);
  }
  if (held.some(notPass) || !outcome.ok) {
    return;
  }
  // G: the probe
  run.current = 'sell-probe';
  run.checks.push(
    await probeStage(d, Object.freeze({ request: run.request, read, holders: outcome.holders, creator, tokenProgram: facts.program, maxLossBps: tunables.safety.maxProbeLossBps }), run),
  );
}

/** The creator's tag from its 32 bytes (s.18.6); null when the tagger throws or answers no text. */
function tagOf(d: VetDeps, creator: Address): Tag | null {
  try {
    const bytes = base58Exact(creator, 32);
    if (bytes === null) {
      return null;
    }
    const t: unknown = d.tagger.tag('creator', bytes);
    return typeof t === 'string' && t.length > 0 ? (t as Tag) : null;
  } catch {
    return null;
  }
}

