// Synthetic worlds for the 3e-3 tests (safety/vet.ts, safety/cache.ts, app/data-plane.ts; PHASE3_DESIGN s.18.1 to
// s.18.9), written from the design text before the code exists (D14). A world is one token on one venue: a pump.fun
// curve or a canonical PumpSwap pool, an SPL Token mint (the legacy pump shape, with an immutable Metaplex account at
// its PDA) or a Token-2022 mint (the create_v2 shape `18:64 19:n`, nothing at its Metaplex PDA), and the holder answers
// of its holder queries. Everything is built at run time from the existing builders: tests/unit/ingest/pool-fixtures.ts
// (curve and pool reads, from tests/unit/venues/layouts.ts), tests/unit/safety/mint-fixtures.ts (mints),
// tests/unit/venues/metaplex-ref.ts (Metaplex bytes) and tests/unit/safety/holder-fixtures.ts (holder answers). Every
// mint, creator, vault, holder account and owner is a synthetic key (pool-fixtures.ts's synthKey with the salts of
// VSALT); the only literals are the public program ids and protocol PDAs those files already hold (the fixture scan's
// allowlist). Fees, reserves and slots are made up: the default world is built so that, with a stub pass probe, a
// fixed first-seen and a kept rent of 0 (the test seam, R1 of vet-reads.test.ts), every check passes, on both venues
// and both token programs. Amounts are round and made up; none is a real trade's.
//
// The kept-rent seam (R1, a question for the main session): s.18.1's VetDeps has no input for the kept rent, and
// cost.ts's COST_RULES.keptRentLamports is null on both venues (C93), so with the design as written no vet can pass the
// cost rule, and stages F and G (the holder reads and the probe) are never reached. The tests read VetDeps as carrying
// one more dep, `keptRent: { keptRentFor(venue) }`, which createSafety fixes to COST_RULES.keptRentLamports[venue] (never
// handed in, as the pricer, P50) and the tests set to 0n to reach the pass path. Only vetDeps() below names it.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { ReadClient } from '../../../src/chain/client.ts';
import type { Account, KeyedAccount } from '../../../src/chain/decode.ts';
import type { ChainResult, ProgramQuery } from '../../../src/chain/rpc.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import { lamports, type Lamports, type TokenUnits } from '../../../src/core/units.ts';
import { exactQuote, type PoolRead } from '../../../src/execution/paper-model.ts';
import { learnPoolKeys, poolReadOf, type PoolKeysLearned, type PoolRefusal } from '../../../src/ingest/pools.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import { DEPLOY_RULES, DEPLOY_SLOTS, type DeployProgram, type DeployWatch } from '../../../src/safety/deploy.ts';
import { holdersOf, type HolderAccount, type HoldersOutcome } from '../../../src/safety/holders.ts';
import { checkResult, type CheckResult, type SafetyCheck } from '../../../src/safety/policy.ts';
import type { ProbeContext, ProbeStep, ProbeSummary, RuleSnapshot, VetDeps, VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import { METAPLEX_PROGRAM, metadataPda } from '../../../src/venues/metaplex.ts';
import { UPGRADEABLE_LOADER, programDataPda } from '../../../src/venues/pda.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import {
  CURVE_FEE_CONFIG_PDA,
  PUMP_GLOBAL_PDA,
  SWAP_FEE_CONFIG_PDA,
  SWAP_GLOBAL_CONFIG_PDA,
  acct,
  curveWorld,
  swapWorld,
  synthBytes,
  synthKey,
} from '../ingest/pool-fixtures.ts';
import type { CurveFields, FeeConfigFields, GlobalConfigFields, Parts, PoolFields, Tier } from '../venues/layouts.ts';
import { buildMetaplex, type MetaSpec } from '../venues/metaplex-ref.ts';
import { keyedHolder, okAnswer, type Holding } from './holder-fixtures.ts';
import { buildMint, createV2Spec, mintAccount, type MintSpec } from './mint-fixtures.ts';

/** The salts of synthKey used here (pool-fixtures 1 to 4, holder-fixtures 20 to 24, mint-fixtures 40 to 42, deploy.test 71, metaplex-ref 90 and 91). */
export const VSALT = Object.freeze({ mint: 60, creator: 61, account: 62, owner: 63, other: 64, programData: 65 });

export const SOL = 1_000_000_000n;
/** pump.fun's total supply (VERIFIED_FACTS s.11): every default mint has it. */
export const SUPPLY = 1_000_000_000_000_000n;
/** The batch's context slot; the holder answers' are 1 and 2 above it. Low, so the entry step's slot (1,005) is near. */
export const CONTEXT_SLOT = 1_000n;
/** Today's rents (PHASE3_DESIGN s.18.14, read 2026-12-14): 165 B and 170 B. */
export const RENT_165 = lamports(754_475n);
export const RENT_170 = lamports(767_350n);
/** The monotonic time of the default first-seen, and the default monotonic "now": an hour later. */
export const FIRST_SEEN = 10_000_000;
export const MONO_NOW = FIRST_SEEN + 3_600_000;
/** The default wall clock (UTC ms). */
export const WALL_NOW = 1_765_000_000_000;
/** The rule version the default snapshot carries. */
export const VERSION = 'r1-0123456789abcdef';

/** The 13 names of s.18.1's VET_CHECKS, written out here from the text. */
export const NAMES: readonly SafetyCheck[] = Object.freeze([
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
]);

export const mintOf = (i: number): Address => synthKey(i, VSALT.mint);
export const creatorBytesOf = (i: number): Uint8Array => synthBytes(i, VSALT.creator);
export const creatorOf = (i: number): Address => synthKey(i, VSALT.creator);
export const holderAccountOf = (i: number): Address => synthKey(i, VSALT.account);
export const holderOwnerOf = (i: number): Address => synthKey(i, VSALT.owner);

export function bytesOf(a: string): Uint8Array {
  const b = base58Exact(a, 32);
  assert.ok(b !== null, 'an address');
  return b;
}

/** A curve whose fees and reserves let the cost rule pass from about 0.02 SOL (25 bps a side, 30 SOL real reserve). */
const CURVE_PARTS: Parts = [0n, 20n, 5n];
const CURVE_TIER: Tier = [0n, 0n, 20n, 5n];
export const CHEAP_CURVE_FEES: Partial<FeeConfigFields> = Object.freeze({ flat: CURVE_PARTS, tiers: [CURVE_TIER], stable: [CURVE_TIER], exotic: CURVE_PARTS });
/** One PumpSwap tier of 30 bps a side (lp 20, protocol 5, creator 5). */
const SWAP_TIER: Tier = [0n, 20n, 5n, 5n];
export const CHEAP_SWAP_FEES: Partial<FeeConfigFields> = Object.freeze({ tiers: [SWAP_TIER] });

export type Program = 'spl' | 'token-2022';
export type VetVenue = 'pump-curve' | 'pumpswap';

export interface WorldSpec {
  readonly venue?: VetVenue;
  readonly program?: Program;
  /** The world's index: its mint, creator, vaults and holders are synthKey(index, ...). */
  readonly index?: number;
  /** The mint's spec, merged over the default (SPL: the legacy shape; Token-2022: create_v2 for this mint). */
  readonly mint?: Partial<MintSpec>;
  /** The mint account, replacing the built one (null: no account). */
  readonly mintAccount?: Account | null;
  /** The curve's fields over the default (30 SOL real, 27.76% sold, no creator fee, no creation slot). */
  readonly curve?: Partial<CurveFields>;
  readonly curveLen?: number;
  readonly curveFee?: Partial<FeeConfigFields>;
  /** The pool's fields over the default (canonical, 30 bps, no creator fee). */
  readonly pool?: Partial<PoolFields>;
  readonly poolLen?: number;
  readonly swapFee?: Partial<FeeConfigFields>;
  readonly globalConfig?: Partial<GlobalConfigFields>;
  /** The quote vault's amount (85 SOL by default; Q adds the pool's virtual 3 SOL). */
  readonly quoteVault?: bigint;
  /** The creator's 32 bytes (the curve's `creator` or the pool's `coinCreator`); null: the zero key. */
  readonly creator?: Uint8Array | null;
  /** The Metaplex PDA's account: 'absent', a spec over the immutable default, or an account. Default: SPL a valid
   *  immutable one, Token-2022 none. */
  readonly metaplex?: 'absent' | Partial<MetaSpec> | Account;
  /** The holdings; by default the passing set (the venue 70%, the creator 0.2%, 20 holders 1.49% each). */
  readonly holdings?: readonly Holding[];
  readonly contextSlot?: bigint;
}

export interface World {
  readonly spec: WorldSpec;
  readonly venue: VetVenue;
  readonly program: Program;
  readonly mint: Address;
  readonly pool: Address;
  readonly request: VetRequest;
  readonly creator: Address | null;
  readonly creatorBytes: Uint8Array | null;
  readonly supply: bigint;
  /** Every account the vet may read, by address (the ProgramData PDAs included). */
  readonly chain: Map<string, Account | null>;
  /** PumpSwap: [pool], the first read. */
  readonly poolKeys: readonly Address[] | null;
  /** The batch, exactly as s.18.2 step 4 lists it. */
  readonly batchKeys: readonly Address[];
  readonly learned: PoolKeysLearned | null;
  /** poolReadOf over the same accounts (what the vet should see). */
  readonly read: PoolRead | PoolRefusal;
  /** The holder answers by query: 1 (SizedQuery) and 2 (Token-2022's extended query). */
  readonly holderAnswers: { readonly 1: ChainResult<readonly KeyedAccount[]>; readonly 2: ChainResult<readonly KeyedAccount[]> | null };
  /** Every holder account and owner address in the answers (none may appear in a verdict, C87). */
  readonly holderAddresses: readonly Address[];
  readonly contextSlot: bigint;
}

/** The default holdings of a world: the venue's own account 70%, the creator 0.2%, 20 holders sharing the rest. */
export function defaultHoldings(pool: Address, creator: Address | null, index: number, supply = SUPPLY, program: Program = 'token-2022'): Holding[] {
  const venueShare = (supply * 7n) / 10n;
  const creatorShare = creator === null ? 0n : supply / 500n;
  const rest = supply - venueShare - creatorShare;
  const each = rest / 20n;
  const last = rest - each * 19n;
  const two = program === 'token-2022';
  const out: Holding[] = [{ owner: pool, amount: venueShare, pubkey: holderAccountOf(index * 100 + 99), query: 1 }];
  if (creator !== null) {
    out.push({ owner: creator, amount: creatorShare, pubkey: holderAccountOf(index * 100 + 98), query: two ? 2 : 1, ...(two ? { space: 170 } : {}) });
  }
  for (let j = 0; j < 20; j += 1) {
    const q: 1 | 2 = two && j % 2 === 1 ? 2 : 1;
    out.push({ owner: holderOwnerOf(index * 100 + j), amount: j === 19 ? last : each, pubkey: holderAccountOf(index * 100 + j), query: q, ...(q === 2 ? { space: 170 } : {}) });
  }
  return out;
}

function holderAnswersOf(program: Program, mint: Address, holdings: readonly Holding[], contextSlot: bigint): World['holderAnswers'] {
  const id = program === 'spl' ? PROGRAMS['spl-token'] : PROGRAMS['token-2022'];
  const lists: KeyedAccount[][] = [[], []];
  holdings.forEach((h, i) => {
    const q = program === 'spl' ? 1 : (h.query ?? 1);
    lists[q - 1]?.push(keyedHolder(id, mint, h.pubkey ?? holderAccountOf(5_000 + i), h, h.space ?? (q === 1 ? 165 : 170)));
  });
  return {
    1: okAnswer(lists[0] ?? [], contextSlot + 1n),
    2: program === 'spl' ? null : okAnswer(lists[1] ?? [], contextSlot + 2n),
  };
}

/** The ProgramData account a {0, 45} slice returns for a program: tag 3, its deploy slot (or `slotOf`), a set authority (synthetic body). */
export function programDataAccount(p: DeployProgram, slotOf: bigint = DEPLOY_SLOTS[p]): Account {
  const d = new Uint8Array(45);
  const view = new DataView(d.buffer);
  view.setUint32(0, 3, true);
  view.setBigUint64(4, slotOf, true);
  d[12] = 1;
  d.set(synthBytes(DEPLOY_RULES.order.indexOf(p), VSALT.programData), 13);
  return Object.freeze({ lamports: 1_141_440n as Lamports, owner: UPGRADEABLE_LOADER, executable: false, rentEpoch: (1n << 64n) - 1n, space: 1_000_000, data: d });
}
export const PROGRAM_DATA_KEYS: readonly Address[] = Object.freeze(DEPLOY_RULES.order.map((p) => programDataPda(PROGRAMS[p])));

/** The world (s.18.2's reads, in a map), its request, its batch and what the vet should see. */
export function world(spec: WorldSpec = {}): World {
  const venue = spec.venue ?? 'pump-curve';
  const program = spec.program ?? 'token-2022';
  const index = spec.index ?? 0;
  const mint = mintOf(index);
  const creatorBytes = spec.creator === undefined ? creatorBytesOf(index) : spec.creator;
  const creatorKeyBytes = creatorBytes ?? new Uint8Array(32);
  const creator = creatorBytes === null ? null : (base58Of(creatorBytes) as Address);
  const contextSlot = spec.contextSlot ?? CONTEXT_SLOT;
  const baseSpec: MintSpec =
    program === 'spl' ? { program: 'spl', tlv: null, supply: SUPPLY } : { ...createV2Spec({ pointer: { address: mint }, metadata: { mint } }), supply: SUPPLY };
  const mintSpec: MintSpec = { ...baseSpec, ...spec.mint };
  const supply = mintSpec.supply ?? SUPPLY;
  const mintAcct = spec.mintAccount === undefined ? mintAccount(buildMint(mintSpec), mintSpec.program ?? 'token-2022') : spec.mintAccount;
  const chain = new Map<string, Account | null>();
  DEPLOY_RULES.order.forEach((p, i) => chain.set(PROGRAM_DATA_KEYS[i] as string, programDataAccount(p)));
  let pool: Address;
  let venueKeys: readonly Address[];
  let venueAccounts: readonly (Account | null)[];
  let learned: PoolKeysLearned | null = null;
  let poolKeys: readonly Address[] | null = null;
  if (venue === 'pump-curve') {
    const w = curveWorld({
      mint,
      curve: { realQuote: 30n * SOL, creatorFeeBps: 0n, createdAtSlot: 0n, creator: creatorKeyBytes, mayhem: 0, complete: 0, supply: SUPPLY, ...spec.curve },
      ...(spec.curveLen === undefined ? {} : { curveLen: spec.curveLen }),
      fee: { ...CHEAP_CURVE_FEES, ...spec.curveFee },
    });
    pool = w.want.pool as Address;
    venueKeys = w.keys;
    venueAccounts = w.accounts;
  } else {
    const w = swapWorld({
      index,
      mint,
      pool: { creatorFeeBps: 0n, coinCreator: creatorKeyBytes, ...spec.pool },
      ...(spec.poolLen === undefined ? {} : { poolLen: spec.poolLen }),
      fee: { ...CHEAP_SWAP_FEES, ...spec.swapFee },
      ...(program === 'token-2022' ? { baseVaultProgram: PROGRAMS['token-2022'] } : {}),
      ...(spec.globalConfig === undefined ? {} : { globalConfig: spec.globalConfig }),
      ...(spec.quoteVault === undefined ? {} : { quoteVault: { amount: spec.quoteVault } }),
    });
    pool = w.want.pool as Address;
    venueKeys = w.keys;
    venueAccounts = w.accounts.map((a, i) => (i === 3 ? mintAcct : a));
    poolKeys = Object.freeze([pool]);
    const l = learnPoolKeys(w.want, venueAccounts[0] ?? null);
    learned = typeof l === 'string' ? null : l;
  }
  venueKeys.forEach((k, i) => chain.set(k, venueAccounts[i] ?? null));
  chain.set(mint, mintAcct);
  const pda = metadataPda(mint);
  const mx = spec.metaplex ?? (program === 'spl' ? {} : 'absent');
  chain.set(pda, mx === 'absent' ? null : isAccount(mx) ? mx : acct(METAPLEX_PROGRAM, buildMetaplex({ mint: bytesOf(mint), ...mx }).data, 5_616_720n));
  const batchKeys: readonly Address[] = Object.freeze(venue === 'pump-curve' ? [...venueKeys, mint, pda] : [...venueKeys, pda]);
  const want = Object.freeze({ venue, pool, mint });
  const venueSlice = venueKeys.map((k) => chain.get(k) ?? null);
  const read = poolReadOf(want, slot(contextSlot), venueSlice, learned);
  const holdings = spec.holdings ?? defaultHoldings(pool, creator, index, supply, program);
  const holderAnswers = holderAnswersOf(program, mint, holdings, contextSlot);
  const holderAddresses = [...new Set(holdings.flatMap((h, i) => [h.owner, h.pubkey ?? holderAccountOf(5_000 + i)]))].filter((a) => a !== pool && a !== mint);
  return {
    spec,
    venue,
    program,
    mint,
    pool,
    request: Object.freeze({ mint, venue, pool, priority: 'P1', feature: 'safety' }) as VetRequest,
    creator,
    creatorBytes,
    supply,
    chain,
    poolKeys,
    batchKeys,
    learned,
    read,
    holderAnswers,
    holderAddresses: Object.freeze(holderAddresses),
    contextSlot,
  };
}

function isAccount(v: unknown): v is Account {
  return typeof v === 'object' && v !== null && 'data' in v && 'owner' in v;
}

/** The PoolRead of a world (asserted to be one). */
export function readOf(w: World): PoolRead {
  assert.ok(typeof w.read !== 'string', `the world's read is a refusal: ${String(w.read)}`);
  return w.read;
}

/** holdersOf over a world's own answers: the holder list the probe must get (s.18.4 stage F). */
export function holdersOfWorld(w: World): HoldersOutcome {
  const answers = w.program === 'spl' ? [w.holderAnswers[1]] : [w.holderAnswers[1], w.holderAnswers[2] as ChainResult<readonly KeyedAccount[]>];
  return holdersOf({ mint: w.mint, program: w.program, supply: w.supply as TokenUnits, excludeOwner: w.pool, creator: w.creator, answers });
}

// ---------------------------------------------------------------- the recording client (C59)

export type CallKind = 'deploy' | 'pool' | 'batch' | 'holders-1' | 'holders-2';

export interface Call {
  readonly kind: CallKind;
  readonly method: 'accounts' | 'programAccounts';
  readonly keys: readonly Address[] | null;
  readonly query: ProgramQuery | null;
  readonly opts: Readonly<Record<string, unknown>>;
}

type Answer<T> = ChainResult<T>;
/** A scripted answer: a value (resolved), a function of the call (its result resolved; a throw is a thrown call). */
export type Scripted = unknown;

export interface Recorder {
  readonly client: Pick<ReadClient, 'accounts' | 'programAccounts'>;
  readonly calls: Call[];
  /** The most calls that were in flight at once (C59: 1). */
  readonly maxInFlight: () => number;
  /** Per kind, a scripted answer used in place of the world's for every call of that kind ('throw' throws, 'reject' rejects). */
  readonly script: Partial<Record<CallKind, (c: Call) => unknown>>;
  /** Called at the start of every call (a test moves a clock here). */
  onCall: ((c: Call) => void) | null;
  /** The world the default answers come from (a test may switch it). */
  w: World;
}

const sameKeys = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Answers every call from the world after a macrotask (so two calls not awaited one by one overlap and are seen). */
export function recorder(w: World): Recorder {
  const calls: Call[] = [];
  let inFlight = 0;
  let max = 0;
  const r: Recorder = {
    client: undefined as unknown as Pick<ReadClient, 'accounts' | 'programAccounts'>,
    calls,
    maxInFlight: () => max,
    script: {},
    onCall: null,
    w,
  };
  const run = async <T>(c: Call, dflt: () => Answer<T>): Promise<Answer<T>> => {
    calls.push(c);
    r.onCall?.(c);
    inFlight += 1;
    max = Math.max(max, inFlight);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const s = r.script[c.kind];
      if (s !== undefined) {
        return (await s(c)) as Answer<T>;
      }
      return dflt();
    } finally {
      inFlight -= 1;
    }
  };
  const accounts = (keys: readonly Address[], opts: unknown): Promise<Answer<readonly (Account | null)[]>> => {
    const list = [...keys];
    const kind: CallKind = sameKeys(list, PROGRAM_DATA_KEYS) ? 'deploy' : list.length === 1 ? 'pool' : 'batch';
    const c: Call = { kind, method: 'accounts', keys: Object.freeze(list), query: null, opts: Object.freeze({ ...(opts as object) }) };
    return run(c, () => okAccounts(list.map((k) => r.w.chain.get(k) ?? null), kind === 'deploy' ? 481_447_988n : r.w.contextSlot));
  };
  const programAccounts = (q: ProgramQuery, opts: unknown): Promise<Answer<readonly KeyedAccount[]>> => {
    const kind: CallKind = 'dataSize' in q ? 'holders-1' : 'holders-2';
    const c: Call = { kind, method: 'programAccounts', keys: null, query: q, opts: Object.freeze({ ...(opts as object) }) };
    return run(c, () => {
      const a = kind === 'holders-1' ? r.w.holderAnswers[1] : r.w.holderAnswers[2];
      assert.ok(a !== null, 'an SPL world has no second holder query');
      return a;
    });
  };
  (r as { client: unknown }).client = { accounts, programAccounts };
  return r;
}

export function okAccounts(value: readonly (Account | null)[], contextSlot: bigint | null, judged: unknown = true): Answer<readonly (Account | null)[]> {
  return { ok: true, value: Object.freeze([...value]), contextSlot: contextSlot as Slot | null, latencyMs: 7, judged } as Answer<readonly (Account | null)[]>;
}

// ---------------------------------------------------------------- the other deps

/** A deploy watch that passes every check with no read (s.18.3's pass), recording the venues asked. */
export function passingDeploy(result: CheckResult = checkResult('deploy', 'pass', null, { programs: 3 })): DeployWatch & { readonly venues: string[] } {
  const venues: string[] = [];
  return {
    venues,
    check: (venue) => {
      venues.push(venue);
      return Promise.resolve(result);
    },
    latched: () => Object.freeze([]),
  };
}

const TAG_KEY = Uint8Array.from({ length: 32 }, (_v, i) => (i * 37 + 11) % 256);

/** s.3's tag: base64url of the first 16 bytes of HMAC-SHA256(key, domain || 0x00 || bytes); 22 characters. */
export function tagOf(domain: TagDomain, bytes: Uint8Array): Tag {
  const h = createHmac('sha256', TAG_KEY);
  h.update(new TextEncoder().encode(domain));
  h.update(Uint8Array.of(0));
  h.update(bytes);
  return h.digest().subarray(0, 16).toString('base64url') as Tag;
}

export interface TestTagger extends Tagger {
  readonly calls: { readonly domain: TagDomain; readonly bytes: Uint8Array }[];
}

export function testTagger(f: (domain: TagDomain, bytes: Uint8Array) => Tag = tagOf): TestTagger {
  const calls: { domain: TagDomain; bytes: Uint8Array }[] = [];
  return {
    calls,
    tag: (domain, bytes) => {
      calls.push({ domain, bytes: Uint8Array.from(bytes) });
      return f(domain, bytes);
    },
  };
}

export const PASS_SUMMARY: ProbeSummary = Object.freeze({ method: 'holder-sim', instruction: 'sell-v3', outcome: 'pass', attempts: 1, lossBps: 12, simSlot: slot(1_003n) });

export interface StubProbe extends ProbeStep {
  readonly contexts: ProbeContext[];
}

/** A stub probe (P57: tests only, to reach the pass path): a 'sell-probe' pass and a passing summary, unless given. */
export function stubProbe(answer: () => unknown = () => ({ check: checkResult('sell-probe', 'pass', null, { attempts: 1 }), summary: PASS_SUMMARY })): StubProbe {
  const contexts: ProbeContext[] = [];
  return {
    contexts,
    run: (c) => {
      contexts.push(c);
      return Promise.resolve(answer()) as ReturnType<ProbeStep['run']>;
    },
  };
}

export interface Clocks {
  mono: number;
  wall: number;
}

export interface DepsRecord {
  readonly firstSeen: string[];
  readonly rent: unknown[];
  readonly notes: unknown[][];
  readonly voids: unknown[][];
  readonly keptRent: unknown[];
}

export interface DepsOpts {
  readonly deploy?: DeployWatch;
  readonly firstSeen?: (mint: Address) => number | null;
  readonly rent?: (bytes: number) => Lamports | null;
  readonly tagger?: Tagger;
  readonly probe?: ProbeStep;
  readonly keptRent?: (venue: Venue) => Lamports | null;
  readonly layoutNewer?: (venue: Venue) => void;
  readonly voidVenues?: (venues: readonly Venue[]) => void;
  readonly clocks?: Clocks;
  readonly mono?: { nowMs(): number };
  readonly wall?: { now(): number };
}

export interface Deps {
  readonly deps: VetDeps;
  readonly rec: Recorder;
  readonly seen: DepsRecord;
  readonly clocks: Clocks;
  readonly tagger: Tagger;
  readonly probe: ProbeStep;
}

/**
 * VetDeps over a recording client of the world: a deploy watch that passes, first seen an hour ago, today's rents, the
 * test tagger, the stub pass probe, the real pricer (paper-model's exactQuote) and a kept rent of 0 (R1): the pass path.
 */
export function vetDeps(w: World, o: DepsOpts = {}, rec: Recorder = recorder(w)): Deps {
  const clocks = o.clocks ?? { mono: MONO_NOW, wall: WALL_NOW };
  const seen: DepsRecord = { firstSeen: [], rent: [], notes: [], voids: [], keptRent: [] };
  const tagger = o.tagger ?? testTagger();
  const probe = o.probe ?? stubProbe();
  const deps = {
    client: rec.client,
    deploy: o.deploy ?? passingDeploy(),
    firstSeen: {
      firstSeenMono: (mint: Address): number | null => {
        seen.firstSeen.push(mint);
        return o.firstSeen === undefined ? FIRST_SEEN : o.firstSeen(mint);
      },
    },
    mono: o.mono ?? { nowMs: (): number => clocks.mono },
    wall: o.wall ?? { now: (): number => clocks.wall },
    rent: {
      rentFor: (bytes: number): Lamports | null => {
        seen.rent.push(bytes);
        return o.rent === undefined ? (bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) : o.rent(bytes);
      },
    },
    tagger,
    notes: {
      layoutNewer: (venue: Venue): void => {
        seen.notes.push([venue]);
        o.layoutNewer?.(venue);
      },
    },
    voidVenues: (venues: readonly Venue[]): void => {
      seen.voids.push([...venues]);
      o.voidVenues?.(venues);
    },
    probe,
    pricer: { exactQuote },
    keptRent: {
      keptRentFor: (venue: Venue): Lamports | null => {
        seen.keptRent.push(venue);
        return o.keptRent === undefined ? lamports(0n) : o.keptRent(venue);
      },
    },
  } as VetDeps;
  return { deps, rec, seen, clocks, tagger, probe };
}

/** A rule snapshot: the default tunables (or the given ones) and VERSION. */
export const rules = (tunables: Tunables = DEFAULT_TUNABLES, version = VERSION): RuleSnapshot => Object.freeze({ version, tunables });

/** Tunables with some values replaced by hand (no bounds check: hostile or out-of-bounds values reach the vet). */
export function tunablesWith(patch: { readonly [G in keyof Tunables]?: Partial<Record<keyof Tunables[G], unknown>> }): Tunables {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [g, values] of Object.entries(DEFAULT_TUNABLES)) {
    out[g] = { ...(values as Record<string, unknown>), ...((patch as Record<string, Record<string, unknown> | undefined>)[g] ?? {}) };
  }
  return out as unknown as Tunables;
}

// ---------------------------------------------------------------- verdicts by hand (the cache and entryVerdictOf)

export const passChecks = (): readonly CheckResult[] => Object.freeze(NAMES.map((n) => checkResult(n, 'pass', null, {})));

export const TAG: Tag = 'QUJDREVGR0hJSktMTU5PUA' as Tag;

/** A well-formed passing VetVerdict of a Token-2022 PumpSwap coin, checked at WALL_NOW, unless the patch says otherwise. */
export function verdictOf(patch: Partial<Record<keyof VetVerdict, unknown>> = {}, index = 0): VetVerdict {
  const mint = mintOf(index);
  const venue = (patch['venue'] as Venue | undefined) ?? 'pumpswap';
  const pool = (patch['pool'] as Address | undefined) ?? synthKey(index, VSALT.other);
  const checkedAt = (patch['checkedAt'] as number | undefined) ?? WALL_NOW;
  const base = {
    mint,
    venue,
    pool,
    verdict: 'pass',
    reason: null,
    busy: null,
    checkedAt,
    expiresAt: checkedAt + 60_000,
    ruleVersion: VERSION,
    slot: slot(CONTEXT_SLOT),
    checks: passChecks(),
    tokenProgram: 'token-2022',
    extensionTypes: Object.freeze([18, 19]),
    liquidityLamports: lamports(84_800_000_000n),
    poolMinTrade: lamports(13_604_020n),
    estCostBps: Object.freeze({ atMin: 500, atMax: 351 }),
    holders: Object.freeze({ accounts: 22, queries: 2, slotFrom: slot(1_001n), slotTo: slot(1_002n), excludedBps: 7_000, top10Bps: 1_490, creatorBps: 20, largestBps: 149, owners: 21 }),
    creatorKey: TAG,
    tokenAccountBytes: 170,
    probe: PASS_SUMMARY,
  };
  return Object.freeze({ ...base, ...patch }) as unknown as VetVerdict;
}

/** A reject verdict: the given check (default 'age' too-young) after passes, its TTL by s.18.9. */
export function rejectOf(code: 'too-young' | 'read-failed' | 'internal' = 'too-young', patch: Partial<Record<keyof VetVerdict, unknown>> = {}, index = 0): VetVerdict {
  const checkedAt = (patch['checkedAt'] as number | undefined) ?? WALL_NOW;
  const failing =
    code === 'too-young'
      ? checkResult('age', 'reject', 'too-young', { why: 'unseen', limitMs: 180_000 })
      : code === 'read-failed'
        ? checkResult('venue', 'error', 'read-failed', { read: 'batch', why: 'timeout' })
        : checkResult('deploy', 'error', 'internal', {});
  const upTo = code === 'too-young' ? NAMES.indexOf('age') : code === 'read-failed' ? 1 : 0;
  const checks = Object.freeze([...NAMES.slice(0, upTo).map((n) => checkResult(n, 'pass', null, {})), failing]);
  const ttl = code === 'too-young' ? 300_000 : 30_000;
  return verdictOf(
    {
      verdict: 'reject',
      reason: code,
      checks,
      expiresAt: checkedAt + ttl,
      poolMinTrade: null,
      estCostBps: Object.freeze({ atMin: null, atMax: null }),
      holders: null,
      creatorKey: null,
      probe: Object.freeze({ method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null }),
      ...patch,
    },
    index,
  );
}

// ---------------------------------------------------------------- small helpers

export const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : x));
  } catch {
    return typeof v;
  }
};

/** The results' names, in order. */
export const namesOf = (checks: readonly CheckResult[]): string[] => checks.map((c) => c.name);
export const checkNamed = (v: VetVerdict, name: SafetyCheck): CheckResult | undefined => v.checks.find((c) => c.name === name);

/** Every string anywhere in a value (keys included), for the C87 scans. */
export function stringsIn(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20) {
    return out;
  }
  if (typeof v === 'string') {
    out.push(v);
  } else if (typeof v === 'bigint') {
    out.push(v.toString());
  } else if (typeof v === 'object' && v !== null) {
    for (const k of Object.getOwnPropertyNames(v)) {
      out.push(k);
      stringsIn((v as Record<string, unknown>)[k], out, depth + 1);
    }
  }
  return out;
}

/** True when an object and everything inside it is frozen. */
export function deepFrozen(v: unknown, depth = 0): boolean {
  if (typeof v !== 'object' || v === null || depth > 20) {
    return true;
  }
  if (!Object.isFrozen(v)) {
    return false;
  }
  return Object.getOwnPropertyNames(v).every((k) => deepFrozen((v as Record<string, unknown>)[k], depth + 1));
}

export { DEFAULT_TUNABLES, SWAP_FEE_CONFIG_PDA, SWAP_GLOBAL_CONFIG_PDA, CURVE_FEE_CONFIG_PDA, PUMP_GLOBAL_PDA, type HolderAccount };
