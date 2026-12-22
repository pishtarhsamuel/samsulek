// The read client (docs/CHAIN_DESIGN.md s.3, s.4, s.5 and s.8, step 7e): the paper bot's only way to read
// the chain, and it has no way to send: no send or sign member, no generic rpc(method), and the encoder
// takes only read methods. Each call:
// - waits for the genesis lock: until getGenesisHash has said mainnet-beta, every call is `unverified`;
//   any other hash latches `wrong-cluster` until a restart (one event);
// - writes its request through the call builders (commitment `confirmed`, encoding `base64`, the
//   minContextSlot mark) and refuses one over the size cap as our bug before the budget is asked;
// - asks the budget, posts, and settles in `finally` (a body 429 is settled as status 429, so the method
//   closes as it does for the status);
// - reads the envelope, decodes strictly, and refuses an answer whose slot is below the minContextSlot
//   sent (`went-back`) or more than 150 slots behind the feed (`stale`); only then is the slot reported
//   to the feed, on 'http' (never 'http-2', R4).
// The minContextSlot mark rises only with slots the feed accepts: by at most feed.currentSlot(), never
// by a raw answer alone, so one wild answer cannot make every honest node look behind (review X, risk 1).
// An answer far ahead of the feed is refused but reported, so the feed's agreement rule sees it, and
// three of them within 30 s recycle the stream: a stream on a lagging node cannot hold the feed, and
// with it every read, behind the chain (review AA, risk 1).
// The clock and expiry reads (7g) are the two finalized ones: chainTime (the finalized slot, then its
// block time) and finalizedBlockHeight (no slot at all). chainTime's slot is judged like any other's
// and never moves the mark; it is reported only when it is ahead of the feed, as every read's is (a
// finalized slot is not a reading of the tip). chainTime reads only next to a feed that knows the slot,
// and takes a finalized slot only within 75 slots of it, so a lagging node gives no reading, never a
// false 60 s skew, which would be a halt only the owner lifts (review AB, risk 1 and security 1).
// The 7h reads (s.30.3, step 7h-3): simulate and programAccounts carry a context and are judged and
// reported as getMultipleAccounts is; recentSignatures and transaction have none, so they are never
// reported and never move the mark, and a transaction slot far above a known feed is refused all the same.
// A builder's refusal (a signed transaction, a query that is not narrow, a bad limit or signature) is the
// `our-bug` result, code 0, with one event, before the budget is asked (review AD, risk 5). apiVersion fires
// on the first sight of each new version, at most API_VERSION_EVENTS in a process: one endpoint mixes
// versions (s.30.4b).
// chain/ never retries (R5). Events carry codes only, and a failing sink never stops a read.
// Step 3h-1 (PHASE3_DESIGN s.21.2): one outcome per request made or refused, the failure the caller got, for the
// health side to count; a wrapper would need `simulate`, which only the probe may name (A3).
import type { MonoClock, WallClock } from '../core/clock.ts';
import type { Json } from '../core/json.ts';
import type { Address, BlockHeight, Signature, Slot } from '../core/solana.ts';
import type { Lamports } from '../core/units.ts';
import type { BudgetGovernor, Settlement } from './budget.ts';
import {
  decodeAccounts,
  decodeBlockHeight,
  decodeBlockTime,
  decodeGenesisHash,
  decodePriorityFees,
  decodeProgramAccounts,
  decodeRent,
  decodeSignatures,
  decodeSimulation,
  decodeSlot,
  decodeTransaction,
  rentFormula,
  type Account,
  type Decoded,
  type FeeEntry,
  type KeyedAccount,
  type RpcContext,
  type SigEntry,
  type SimResult,
  type TxLookup,
} from './decode.ts';
import type { ChainEvent, ChainEventCode, ChainEvents } from './events.ts';
import type { HttpOutcome, HttpTransport } from './http.ts';
import { MAX_REQUEST_BYTES, METHOD_TABLE, PRIORITIES, type Priority, type ProviderId, type ReadMethod } from './limits.ts';
import { MAINNET_GENESIS_HASH, type ProviderEndpoint } from './providers.ts';
import { calls, checkProgramQuery, checkSignaturesQuery, encodeRequest, readEnvelope, type ChainFailure, type ChainResult, type DataSlice, type Envelope, type ProgramQuery, type RpcCall, type SignaturesQuery } from './rpc.ts';
import { toChainTime, type ChainTimeReading } from './time.ts';

/** A context this many slots behind the feed is stale (ARCHITECTURE s.12; plans keep their own 25). */
export const STALE_SLOTS = 150n;
/**
 * An answer this many slots above a known feed slot is refused: a fresh feed is within a few slots of the
 * chain, so it is a wild node, and its slot would give a negative age (review Z, risk 4). The feed's own
 * agreeSlots is the same 150.
 */
export const AHEAD_SLOTS = 150n;
/**
 * This many answers ahead of the feed within windowMs: the feed is behind the chain, most likely held
 * there by a stream on a lagging node, so the stream is recycled, at most once per everyMs (review AA,
 * risk 1). A wild HTTP node can cause a recycle too: it costs the stream a reconnect, never a slot.
 */
export const AHEAD_RULES = Object.freeze({ count: 3, windowMs: 30_000, everyMs: 60_000 });
/**
 * chainTime takes a finalized slot at most this far below the feed: about 30 s at 400 ms a slot, half of
 * D16's 60 s, so the block's own age cannot use up the skew budget (review AB, risk 1).
 */
export const CLOCK_LAG_SLOTS = 75n;
/** apiVersion events in one process, at most: one per new version, so a mixed pool cannot flap (s.30.4b). */
export const API_VERSION_EVENTS = 8;
/** The cluster check is due again after this long (s.8). */
const CLUSTER_RECHECK_MS = 3_600_000;
/** apiVersion goes into an event only in this form (s.3; review Y, security 8). */
const PLAIN_VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){2}$/;
const ENCODER = new TextEncoder();

/** What a read is for: the budget's reports and the logs (s.3). */
export const FEATURES = Object.freeze([
  'boot',
  'exit-marks',
  'plan-reread',
  'slot',
  'expiry',
  'clock',
  'fees',
  'rent',
  'safety',
  'anchors',
  'audit',
  'launch',
  'crowdflow',
  'momentum',
  'twins',
] as const);
export type Feature = (typeof FEATURES)[number];

export interface CallOpts {
  readonly priority: Priority;
  readonly feature: Feature;
}

/** app/slots.ts's feed fits both (chain/ cannot import app/). */
export interface SlotReporter {
  report(channel: 'stream' | 'http' | 'http-2', slot: unknown): void;
}
export interface SlotView {
  currentSlot(): bigint | null;
}
/** chain/ws.ts's stream client fits (its recycle never throws; a throw here is caught all the same). */
export interface StreamRecycler {
  recycle(): void;
}

/**
 * What the app does with each failure kind (review Y, risk 8): a breaker of RISK_POLICY s.8 or a named
 * latch, so no kind can be added without one. RPC_ERRORS (errors over 20% in 2 min, all entries off)
 * counts a denial only for P0, as s.8 says; DATA_STALE stops all entries; PROVIDER_BLOCKED stops all
 * entries until the block lifts; CLUSTER keeps entries off until the lock opens (a wrong cluster stays
 * latched, with its alert); BUG is the entry latch 'bug' until a restart; STOPPING is the bot shutting down.
 */
export type FailureRule = 'RPC_ERRORS' | 'DATA_STALE' | 'PROVIDER_BLOCKED' | 'CLUSTER' | 'BUG' | 'STOPPING';
export const FAILURE_RULES: Readonly<Record<ChainFailure['kind'], FailureRule>> = Object.freeze({
  unverified: 'CLUSTER',
  'wrong-cluster': 'CLUSTER',
  blocked: 'PROVIDER_BLOCKED',
  shutdown: 'STOPPING',
  timeout: 'RPC_ERRORS',
  transport: 'RPC_ERRORS',
  'too-large': 'RPC_ERRORS',
  denied: 'RPC_ERRORS',
  'rate-limited': 'RPC_ERRORS',
  http: 'RPC_ERRORS',
  'bad-response': 'RPC_ERRORS',
  'our-bug': 'BUG',
  'node-behind': 'DATA_STALE',
  'not-readable': 'RPC_ERRORS',
  stale: 'DATA_STALE',
  rpc: 'RPC_ERRORS',
});

/** What a failure means for the call that met it (step 3a; PHASE3_DESIGN s.3, C6, C29, C49). */
export type FailureClass = FailureRule | 'TOKEN' | 'UNCOUNTED';

/**
 * 'BUG' for our own bug at any priority; 'UNCOUNTED' for every other P3 and P4 result (a shadow's or a crowd-flow
 * read never feeds a breaker, venue health, staleness or an error counter: C49); 'TOKEN' (a refusal of this token,
 * never a breaker) exactly for simulateTransaction or getTransaction refused for 'lines', and getProgramAccounts
 * 'too-large' for the safety checks (a token with very many holders); else FAILURE_RULES. The app's counting
 * client (3h) counts only what is a FailureRule.
 */
export function classifyFailure(f: ChainFailure, call: { readonly method: ReadMethod; readonly feature: Feature; readonly priority: Priority }): FailureClass {
  if (f === null || typeof f !== 'object' || typeof f.kind !== 'string' || !Object.hasOwn(FAILURE_RULES, f.kind)) {
    throw new TypeError('a failure of a kind the client makes');
  }
  if (call === null || typeof call !== 'object' || !Object.hasOwn(METHOD_TABLE, call.method) || !(FEATURES as readonly string[]).includes(call.feature) || !PRIORITIES.includes(call.priority)) {
    throw new TypeError('a call is a read method, a feature and a priority');
  }
  if (f.kind === 'our-bug') {
    return 'BUG';
  }
  if (call.priority === 'P3' || call.priority === 'P4') {
    return 'UNCOUNTED';
  }
  const lines = f.kind === 'bad-response' && f.code === 'lines' && (call.method === 'simulateTransaction' || call.method === 'getTransaction');
  const holders = f.kind === 'too-large' && call.method === 'getProgramAccounts' && call.feature === 'safety';
  return lines || holders ? 'TOKEN' : FAILURE_RULES[f.kind];
}

/** The paper client: reads only. */
export interface ReadClient {
  readonly provider: ProviderId;
  /** getGenesisHash at P0; every other call waits for it. */
  verifyCluster(): Promise<ChainResult<'mainnet-beta'>>;
  /** True before the lock opens and an hour after the last good check; false once latched wrong. */
  needsClusterCheck(): boolean;
  /** confirmed; reported to the feed as 'http'. */
  slot(o: CallOpts): Promise<ChainResult<Slot>>;
  blockHeight(o: CallOpts): Promise<ChainResult<BlockHeight>>;
  /** 1 to 100 distinct keys, answered in their order; null is a missing account, never a zero one. */
  accounts(keys: readonly Address[], o: CallOpts & { readonly slice?: DataSlice }): Promise<ChainResult<readonly (Account | null)[]>>;
  /** By slot; an empty list is no reading, never a fee of 0. */
  priorityFees(writable: Address, o: CallOpts): Promise<ChainResult<readonly FeeEntry[]>>;
  /** The chain's value, even when it differs from the formula (then chain-rent-formula fires). */
  rentExemptMinimum(dataBytes: number, o: CallOpts): Promise<ChainResult<Lamports>>;
  /** The finalized slot, then its block time (s.8): a reading, or no reading with why; never a guess. */
  chainTime(o: CallOpts): Promise<ChainTimeReading>;
  /** finalized, for provablyExpired only (chain/expiry.ts); never reported, no context. */
  finalizedBlockHeight(o: CallOpts): Promise<ChainResult<BlockHeight>>;
  /** getSignaturesForAddress, newest first (1 to 1,000); no context, so never reported (s.30.3). */
  recentSignatures(of: Address, q: SignaturesQuery, o: CallOpts): Promise<ChainResult<readonly SigEntry[]>>;
  /** getTransaction for this signature: `found: false` is "unknown, ask later", never "did not land". */
  transaction(of: Signature, o: CallOpts): Promise<ChainResult<TxLookup>>;
  /** An unsigned legacy or v0 transaction only; judged and reported like getMultipleAccounts. */
  simulate(tx: Uint8Array, o: CallOpts): Promise<ChainResult<SimResult>>;
  /** One narrow query; never P0; judged and reported like getMultipleAccounts. */
  programAccounts(q: ProgramQuery, o: CallOpts & { readonly priority: 'P1' | 'P2' | 'P3' | 'P4' }): Promise<ChainResult<readonly KeyedAccount[]>>;
}

/** One request made or refused, as its caller got it (s.21.2). */
export interface ReadOutcome {
  readonly method: ReadMethod;
  readonly feature: Feature;
  readonly priority: Priority;
  /** null: answered. */
  readonly failure: ChainFailure | null;
  /** The decoded bytes settled; 0 when nothing was sent. */
  readonly bytes: number;
}

export interface OutcomeSink {
  outcome(o: ReadOutcome): void;
}

export interface ReadClientOptions {
  readonly endpoint: ProviderEndpoint;
  readonly transport: HttpTransport;
  readonly budget: BudgetGovernor;
  readonly mono: MonoClock;
  readonly slots: SlotReporter & SlotView;
  /** The clock chainTime reads on receipt: the one the time guard watches (app/time-guard.ts). */
  readonly wall: WallClock;
  /** The stream that feeds the same slot feed, recycled when HTTP keeps answering ahead of it. */
  readonly stream: StreamRecycler;
  readonly events: ChainEvents;
  /** Told of every request once its caller's answer is settled; a sink that throws changes nothing. */
  readonly outcomes?: OutcomeSink;
  /** Only tighter than MAX_REQUEST_BYTES (a test reaches the size check with it); production passes none. */
  readonly tighten?: { readonly maxRequestBytes?: number };
}

type ClusterState = 'unverified' | 'verified' | 'wrong-cluster';

/** A decoder's refusal. */
type Refusal = Extract<Decoded<never>, { readonly ok: false }>;

/** What a decoded answer still has to pass: a slot the feed may judge and the client may report. */
interface Checked<T> {
  readonly value: T;
  /** The answer's slot (a context slot, or getSlot's result), or null when it has none. */
  readonly slot: Slot | null;
  readonly apiVersion: string | null;
}

export function createReadClient(o: ReadClientOptions): ReadClient {
  const maxRequestBytes = o.tighten?.maxRequestBytes ?? MAX_REQUEST_BYTES;
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes < 1 || maxRequestBytes > MAX_REQUEST_BYTES) {
    throw new TypeError(`the request cap may only be tightened: a whole number from 1 to ${MAX_REQUEST_BYTES}`);
  }
  const provider = o.endpoint.id;
  let cluster: ClusterState = 'unverified';
  let verifiedAtMs = Number.NEGATIVE_INFINITY;
  let nextId = 1n;
  let mark = 0n as Slot;
  /** The versions seen; the first is kept silently, each later new one fires once, at most API_VERSION_EVENTS. */
  const versions = new Set<string>();
  let versionEvents = 0;
  let aheadAt: number[] = [];
  let recycledAtMs = Number.NEGATIVE_INFINITY;

  const emit = (code: ChainEventCode, method: ReadMethod, extra: { readonly apiVersion?: string } = {}): void => {
    const e: ChainEvent = Object.freeze({ code, provider, method, ...extra });
    try {
      o.events.event(e);
    } catch {
      // the sink's failure is the sink's: a read never stops for it
    }
  };

  const fail = <T>(failure: ChainFailure): ChainResult<T> => Object.freeze({ ok: false, failure: Object.freeze(failure) });
  /** The one outcome of a request, sent with the result its caller gets; returns that result. */
  const told = <T>(method: ReadMethod, asked: CallOpts, r: ChainResult<T>, bytes = 0, skips = false): ChainResult<T> => {
    const failure = r.ok || (skips && r.failure.kind === 'not-readable') ? null : r.failure;
    const x: ReadOutcome = Object.freeze({ method, feature: asked.feature, priority: asked.priority, failure, bytes });
    try {
      o.outcomes?.outcome(x);
    } catch {
      // the sink's failure is the sink's: a read never stops for it
    }
    return r;
  };
  /** A builder refused the request: code 0 is "refused here, never sent". */
  const OUR_BUG: ChainFailure = Object.freeze({ kind: 'our-bug', code: 0 });

  const checkOpts = (opts: unknown): void => {
    const c = opts as Partial<CallOpts> | null;
    if (typeof c !== 'object' || c === null || !PRIORITIES.includes(c.priority as Priority) || !(FEATURES as readonly string[]).includes(c.feature as string)) {
      throw new TypeError('call options are a priority P0 to P4 and a known feature');
    }
  };

  const settlementOf = (out: HttpOutcome | null, env: Envelope | null): Settlement => {
    if (out === null) {
      return { decodedBytes: 0, status: null, rate: null };
    }
    if (out.kind !== 'response') {
      return { decodedBytes: out.bytes, status: null, rate: null };
    }
    // a body 429 is the limiter's answer, as the status is: the method closes the same way (s.20)
    const status = env !== null && !env.ok && env.failure.kind === 'rate-limited' ? 429 : out.status;
    return { decodedBytes: out.bytes, status, rate: out.rate };
  };

  /** The envelope's failures that the owner should hear of (went-back and stale are the client's own, below). */
  const eventFor = (f: ChainFailure, method: ReadMethod): void => {
    if (f.kind === 'our-bug') {
      emit('chain-our-bug', method);
    } else if (f.kind === 'bad-response') {
      emit('chain-shape', method);
    }
  };

  const noteApiVersion = (v: string | null, method: ReadMethod): void => {
    if (v === null || versions.has(v)) {
      return;
    }
    if (versions.size === 0) {
      versions.add(v); // the first one is kept
      return;
    }
    if (versionEvents >= API_VERSION_EVENTS) {
      return; // no more events, and the set grows no further
    }
    versions.add(v);
    versionEvents += 1;
    emit('chain-api-version', method, PLAIN_VERSION.test(v) ? { apiVersion: v } : {});
  };

  /**
   * A builder's refusal is our bug: never sent, so the budget is never asked (review AD, risk 5). Null then,
   * with one event; the caller answers OUR_BUG.
   */
  const built = <T>(method: ReadMethod, make: () => T): T | null => {
    try {
      return make();
    } catch (e) {
      if (!(e instanceof TypeError)) {
        throw e;
      }
      emit('chain-our-bug', method);
      return null;
    }
  };

  /** An answer ahead of the feed: the third within the window recycles the stream (review AA, risk 1). */
  const noteAhead = (): void => {
    const now = o.mono.nowMs();
    aheadAt = aheadAt.filter((t) => now - t < AHEAD_RULES.windowMs);
    aheadAt.push(now);
    // everyMs is at least windowMs, so the answers before one recycle have aged out by the next
    if (aheadAt.length < AHEAD_RULES.count || now - recycledAtMs < AHEAD_RULES.everyMs) {
      return;
    }
    recycledAtMs = now;
    try {
      o.stream.recycle();
    } catch {
      // the stream's failure is the stream's: a read never stops for it
    }
  };

  /**
   * One request: the size check, the budget, the post, the settle, the envelope, the decoder, the slot
   * checks. `tip` is false for the finalized reads: their slot is judged, but not reported or marked.
   * `settled` hears the decoded bytes once the budget has them.
   */
  const attempt = async <T>(call: RpcCall, opts: CallOpts, check: (result: Json) => Refusal | Checked<T>, minSent: Slot | null, tip: boolean, settled: (bytes: number) => void): Promise<ChainResult<T>> => {
    const method = call.method;
    const rule = METHOD_TABLE[method];
    const id = nextId;
    nextId += 1n;
    const bodyText = encodeRequest(id, method, call.params);
    if (ENCODER.encode(bodyText).byteLength > maxRequestBytes) {
      emit('chain-our-bug', method);
      return fail({ kind: 'our-bug', code: 413 }); // never sent, so the budget is never spent on it
    }
    const grant = o.budget.acquire(method, opts.priority);
    if (!grant.ok) {
      return fail({ kind: 'denied', reason: grant.reason, retryAtMs: grant.retryAtMs });
    }
    const startedMs = o.mono.nowMs();
    let out: HttpOutcome | null = null;
    let env: Envelope | null = null;
    try {
      out = await o.transport.post({ bodyText, timeoutMs: rule.timeoutMs, maxBytes: rule.maxResponseBytes });
      env = readEnvelope(out, id, o.mono.nowMs());
    } finally {
      const s = settlementOf(out, env);
      settled(s.decodedBytes);
      o.budget.settle(grant.ticket, s);
    }
    const took = o.mono.nowMs() - startedMs;
    const latencyMs = Number.isFinite(took) && took > 0 ? took : 0;
    if (!env.ok) {
      eventFor(env.failure, method);
      return fail(env.failure);
    }
    const checked = check(env.result);
    if ('ok' in checked) {
      emit('chain-shape', method);
      return fail({ kind: 'bad-response', code: checked.code });
    }
    const s = checked.slot;
    /** The feed's slot the answer was judged against (step 3a, C2): null when it had no slot or the feed knew none. */
    let judgedBy: bigint | null = null;
    if (s !== null) {
      if (minSent !== null && s < minSent) {
        emit('chain-stale', method);
        return fail({ kind: 'bad-response', code: 'went-back' }); // the node ignored our minContextSlot
      }
      const feed = o.slots.currentSlot();
      judgedBy = feed;
      if (feed !== null && s + STALE_SLOTS < feed) {
        emit('chain-stale', method);
        return fail({ kind: 'stale', contextSlot: s });
      }
      if (feed !== null && s > feed + AHEAD_SLOTS) {
        emit('chain-stale', method);
        // never used and never marked; reported, so a stream that agrees with it can be adopted, and
        // counted, so a feed held behind by a lagging stream recovers (review AA, risk 1)
        o.slots.report('http', s);
        noteAhead();
        return fail({ kind: 'bad-response', code: 'ahead' });
      }
      if (!tip) {
        return Object.freeze({ ok: true, value: checked.value, contextSlot: null, latencyMs, judged: feed !== null }); // a bare slot: no apiVersion
      }
      o.slots.report('http', s);
      // the mark rises only as far as the feed has accepted (review X, risk 1)
      const accepted = o.slots.currentSlot();
      if (accepted !== null) {
        const bound = s < accepted ? s : accepted;
        if (bound > mark) {
          mark = bound as Slot;
        }
      }
    }
    noteApiVersion(checked.apiVersion, method);
    return Object.freeze({ ok: true, value: checked.value, contextSlot: s, latencyMs, judged: s !== null && judgedBy !== null });
  };

  /**
   * One request and its one outcome: `judge` is the caller's own last check, so the outcome is what the caller gets.
   * `skips` for chainTime only: a skipped or missing block is no reading there and no failure (review Z, risk 7).
   */
  const run = async <T, U = T>(
    call: RpcCall,
    opts: CallOpts,
    check: (result: Json) => Refusal | Checked<T>,
    minSent: Slot | null,
    judge: (r: ChainResult<T>) => ChainResult<U>,
    how: { readonly tip?: boolean; readonly skips?: boolean } = {},
  ): Promise<ChainResult<U>> => {
    const asked: CallOpts = { priority: opts.priority, feature: opts.feature };
    let bytes = 0;
    const r = await attempt(call, asked, check, minSent, how.tip ?? true, (n) => {
      bytes = n;
    });
    return told(call.method, asked, judge(r), bytes, how.skips);
  };
  const asIs = <T>(r: ChainResult<T>): ChainResult<T> => r;

  /** A decoded bare value: no slot to check, no apiVersion. */
  const bare = <T>(decoded: Decoded<T>): Refusal | Checked<T> => (decoded.ok ? { value: decoded.value, slot: null, apiVersion: null } : decoded);
  /** A decoded answer with a context: its slot and apiVersion are checked and noted. */
  const withContext = <T>(decoded: Decoded<T>): Refusal | Checked<T> => {
    if (!decoded.ok) {
      return decoded;
    }
    const c = decoded.context as RpcContext; // the decoders that take a context always return one
    return { value: decoded.value, slot: c.slot, apiVersion: c.apiVersion };
  };

  /** getSlot's answer: its own slot is the one to judge. */
  const slotOf = (x: Json): Refusal | Checked<Slot> => {
    const d = decodeSlot(x);
    return d.ok ? { value: d.value, slot: d.value, apiVersion: null } : d;
  };

  /**
   * The minContextSlot to send now: never above the feed's slot, and 0 while the feed has none, so a mark
   * raised on a wrongly anchored feed comes down with the feed and honest nodes are never kept looking
   * behind (review Z, risk 3). The mark means something only next to a feed that knows the slot.
   */
  const markNow = (): Slot => {
    const feed = o.slots.currentSlot();
    if (feed === null) {
      mark = 0n as Slot;
    } else if (feed < mark) {
      mark = feed as Slot;
    }
    return mark;
  };

  /** A wall clock that throws reads as NaN: no reading, never a guess. */
  const readWall = (): number => {
    try {
      return o.wall.now();
    } catch {
      return Number.NaN;
    }
  };

  /** No reading, before or instead of asking for the block time. */
  const timeNone = (why: 'unjudged' | 'lagging' | 'ahead-of-feed'): ChainTimeReading => {
    emit('chain-time-none', 'getBlockTime');
    return Object.freeze({ kind: 'none', why });
  };

  /** A failed read as no reading: a skipped or missing block is no RPC error (review Z, risk 7). */
  const noReading = (f: ChainFailure): ChainTimeReading => Object.freeze(f.kind === 'not-readable' ? { kind: 'none', why: 'not-readable' } : { kind: 'none', why: 'failed', failure: f });

  /** Closed until the cluster is verified; a refusal here is an outcome of `method` too. */
  const gate = <T>(method: ReadMethod, opts: CallOpts): ChainResult<T> | null => {
    checkOpts(opts);
    return cluster === 'verified' ? null : told(method, opts, fail<T>({ kind: cluster }));
  };

  /** Read through a call, so the check after an await sees what another check may have set meanwhile. */
  const isWrongCluster = (): boolean => cluster === 'wrong-cluster';

  /** The genesis hash judged: only MAINNET's opens the gate, and another one latches it shut. */
  const judgeGenesis = (r: ChainResult<string>): ChainResult<'mainnet-beta'> => {
    if (isWrongCluster()) {
      // another check latched while this one was in flight: its answer cannot undo the latch (review Z,
      // security 1; the real governor allows one check per 10 s, so this guards the code, not the timing)
      return fail({ kind: 'wrong-cluster' });
    }
    if (!r.ok) {
      return r;
    }
    if (r.value !== MAINNET_GENESIS_HASH) {
      cluster = 'wrong-cluster';
      emit('chain-wrong-cluster', 'getGenesisHash');
      return fail({ kind: 'wrong-cluster' });
    }
    cluster = 'verified';
    verifiedAtMs = o.mono.nowMs();
    return Object.freeze({ ok: true, value: 'mainnet-beta', contextSlot: null, latencyMs: r.latencyMs, judged: false });
  };

  const verifyCluster = async (): Promise<ChainResult<'mainnet-beta'>> => {
    const boot: CallOpts = { priority: 'P0', feature: 'boot' };
    if (isWrongCluster()) {
      return told('getGenesisHash', boot, fail({ kind: 'wrong-cluster' })); // latched until a restart: nothing is asked again
    }
    return run(calls.genesisHash(), boot, (x) => bare(decodeGenesisHash(x)), null, judgeGenesis);
  };

  const needsClusterCheck = (): boolean => {
    if (cluster === 'wrong-cluster') {
      return false;
    }
    const since = o.mono.nowMs() - verifiedAtMs;
    return cluster === 'unverified' || !(since < CLUSTER_RECHECK_MS);
  };

  const client: ReadClient = {
    provider,
    verifyCluster,
    needsClusterCheck,
    slot: async (opts) => {
      const closed = gate<Slot>('getSlot', opts);
      if (closed !== null) {
        return closed;
      }
      const sent = markNow();
      return run(calls.slot(sent), opts, slotOf, sent, asIs);
    },
    blockHeight: async (opts) => gate<BlockHeight>('getBlockHeight', opts) ?? run(calls.blockHeight(markNow()), opts, (x) => bare(decodeBlockHeight(x)), null, asIs),
    accounts: async (keys, opts) => {
      const closed = gate<readonly (Account | null)[]>('getMultipleAccounts', opts);
      if (closed !== null) {
        return closed;
      }
      const slice = opts.slice ?? null;
      const sent = markNow();
      return run(calls.accounts(keys, slice, sent), opts, (x) => withContext(decodeAccounts(x, keys.length, slice)), sent, asIs);
    },
    priorityFees: async (writable, opts) => gate<readonly FeeEntry[]>('getRecentPrioritizationFees', opts) ?? run(calls.priorityFees(writable), opts, (x) => bare(decodePriorityFees(x)), null, asIs),
    rentExemptMinimum: async (dataBytes, opts) => {
      const closed = gate<Lamports>('getMinimumBalanceForRentExemption', opts);
      if (closed !== null) {
        return closed;
      }
      const r = await run(calls.rentExemptMinimum(dataBytes), opts, (x) => bare(decodeRent(x)), null, asIs);
      if (r.ok && r.value !== rentFormula(dataBytes)) {
        emit('chain-rent-formula', 'getMinimumBalanceForRentExemption'); // the chain is the truth (s.5)
      }
      return r;
    },
    chainTime: async (opts) => {
      const closed = gate<Slot>('getSlot', opts);
      if (closed !== null && !closed.ok) {
        return noReading(closed.failure);
      }
      if (o.slots.currentSlot() === null) {
        return timeNone('unjudged'); // nothing to judge an answer against: nothing is asked
      }
      const s = await run(calls.finalizedSlot(), opts, slotOf, null, asIs, { tip: false, skips: true });
      if (!s.ok) {
        return noReading(s.failure);
      }
      const feed = o.slots.currentSlot();
      if (feed === null) {
        return timeNone('unjudged');
      }
      if (s.value + CLOCK_LAG_SLOTS < feed) {
        return timeNone('lagging');
      }
      if (s.value > feed) {
        return timeNone('ahead-of-feed'); // a finalized slot above the confirmed feed is no reading (step 3a, C16)
      }
      const t = await run(calls.blockTime(s.value), opts, (x) => bare(decodeBlockTime(x)), null, asIs, { skips: true });
      const wallAtMs = readWall(); // on receipt
      const monoAtMs = o.mono.nowMs();
      const reading = t.ok ? toChainTime(s.value, t.value, wallAtMs, monoAtMs) : noReading(t.failure);
      if (reading.kind === 'none' && reading.why !== 'failed') {
        emit('chain-time-none', 'getBlockTime');
      }
      return reading;
    },
    finalizedBlockHeight: async (opts) => gate<BlockHeight>('getBlockHeight', opts) ?? run(calls.finalizedBlockHeight(), opts, (x) => bare(decodeBlockHeight(x)), null, asIs),
    recentSignatures: async (of, q, opts) => {
      const closed = gate<readonly SigEntry[]>('getSignaturesForAddress', opts);
      if (closed !== null) {
        return closed;
      }
      // the query read once: what is sent is what the answer is checked against (review AE, risk 2)
      const b = built('getSignaturesForAddress', () => {
        const asked = checkSignaturesQuery(q);
        return { call: calls.signatures(of, asked, markNow()), asked };
      });
      return b === null ? told('getSignaturesForAddress', opts, fail(OUR_BUG)) : run(b.call, opts, (x) => bare(decodeSignatures(x, b.asked)), null, asIs);
    },
    transaction: async (of, opts) => {
      const closed = gate<TxLookup>('getTransaction', opts);
      if (closed !== null) {
        return closed;
      }
      const c = built('getTransaction', () => calls.transaction(of));
      if (c === null) {
        return told('getTransaction', opts, fail(OUR_BUG));
      }
      return run(c, opts, (x) => bare(decodeTransaction(x, of)), null, (r) => {
        const feed = o.slots.currentSlot();
        if (r.ok && r.value.found && feed !== null && r.value.slot > feed + AHEAD_SLOTS) {
          emit('chain-stale', 'getTransaction');
          return fail({ kind: 'bad-response', code: 'ahead' }); // never reported: not a reading of the tip
        }
        return r;
      });
    },
    simulate: async (tx, opts) => {
      const closed = gate<SimResult>('simulateTransaction', opts);
      if (closed !== null) {
        return closed;
      }
      const sent = markNow();
      const c = built('simulateTransaction', () => calls.simulate(tx, sent));
      return c === null ? told('simulateTransaction', opts, fail(OUR_BUG)) : run(c, opts, (x) => withContext(decodeSimulation(x)), sent, asIs);
    },
    programAccounts: async (q, opts) => {
      const closed = gate<readonly KeyedAccount[]>('getProgramAccounts', opts);
      if (closed !== null) {
        return closed;
      }
      const sent = markNow();
      // the query read once: what is sent is what each account is checked against (review AE, security 4)
      const b = built('getProgramAccounts', () => {
        const asked = checkProgramQuery(q);
        return { call: calls.programAccounts(asked, sent), asked };
      });
      return b === null ? told('getProgramAccounts', opts, fail(OUR_BUG)) : run(b.call, opts, (x) => withContext(decodeProgramAccounts(x, b.asked)), sent, asIs);
    },
  };
  return Object.freeze(client);
}
