// Synthetic holder answers for the 3d-2 tests (safety/holders.ts and policy.ts's holderChecks; PHASE3_DESIGN s.17.4,
// s.17.6): the KeyedAccount lists a getProgramAccounts answer carries for holderQueries' queries. Each account is a
// 72-byte slice (the mint at 0..32, the owner at 32..64, the amount u64 little-endian at 64..72) with the account's
// full size in `space`, owned by the query's token program. Sizes are the live shapes recorded in VERIFIED_FACTS s.11
// (2026-11-30), named here in words only: an SPL Token account is 165 bytes; a Token-2022 account is 165 bytes plain,
// or 170 (ImmutableOwner), 174, 175 and 182 bytes with account extensions. Every mint, account, owner, pool and
// creator key is synthetic, made from bytes at run time by pool-fixtures.ts's synthKey (no person's address, no real
// mint); the program ids come from venues/programs.ts. Amounts and slots are made up.
import assert from 'node:assert/strict';
import type { Account, KeyedAccount } from '../../../src/chain/decode.ts';
import type { ChainFailure, ChainResult } from '../../../src/chain/rpc.ts';
import { base58Exact } from '../../../src/core/encode.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import type { HoldersInput } from '../../../src/safety/holders.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { synthKey } from '../ingest/pool-fixtures.ts';
import type { RefAccount, RefWorld } from './holder-ref.ts';

export const U64_MAX = (1n << 64n) - 1n;
export const I63_MAX = (1n << 63n) - 1n;
/** pump.fun's total supply (1e15 base units, 6 decimals; VERIFIED_FACTS s.11): the shape of a pump coin's holders. */
export const PUMP_SUPPLY = 1_000_000_000_000_000n;

/** The salts of synthKey used here (pool-fixtures.ts uses 1 to 4). */
export const HSALT = Object.freeze({ mint: 20, account: 21, owner: 22, pool: 23, creator: 24 });

export const MINT: Address = synthKey(0, HSALT.mint);
export const OTHER_MINT: Address = synthKey(1, HSALT.mint);
/** The request's pool: the curve PDA or the PumpSwap pool, the owner of the venue's token accounts (excludeOwner). */
export const POOL: Address = synthKey(0, HSALT.pool);
export const CREATOR: Address = synthKey(0, HSALT.creator);
export const ownerKey = (i: number): Address => synthKey(i, HSALT.owner);
export const accountKey = (i: number): Address => synthKey(i, HSALT.account);

export const SPL_ID: Address = PROGRAMS['spl-token'];
export const T22_ID: Address = PROGRAMS['token-2022'];
export const programIdOf = (p: TokenProgram): Address => (p === 'spl' ? SPL_ID : T22_ID);

/** VERIFIED_FACTS s.11's live Token-2022 account sizes with extensions (query (b) answers). */
export const EXTENDED_SIZES: readonly number[] = Object.freeze([170, 174, 175, 182]);

const KEY_BYTES = new Map<string, Uint8Array>();

/** The 32 bytes of an address (a fresh copy each call). */
export function keyBytes(a: string): Uint8Array {
  let b = KEY_BYTES.get(a);
  if (b === undefined) {
    const d = base58Exact(a, 32);
    assert.ok(d !== null, 'an address');
    KEY_BYTES.set(a, d);
    b = d;
  }
  return b.slice();
}

/** A holder slice: the mint at 0..32, the owner at 32..64, the amount (u64 little-endian) at 64..72. */
export function holderSlice(mint: Address, owner: Address, amount: bigint): Uint8Array {
  assert.ok(amount >= 0n && amount <= U64_MAX, 'a u64 amount');
  const d = new Uint8Array(72);
  d.set(keyBytes(mint), 0);
  d.set(keyBytes(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  return d;
}

/** One holding of a world: the token account's owner and amount, and where it is read. */
export interface Holding {
  readonly owner: Address;
  readonly amount: bigint;
  /** 1 or 2 (Token-2022's query (b)); by default 1 when the space is 165 or not given, else 2. */
  readonly query?: 1 | 2;
  /** The account's full size; by default 165 in answer 1, 170 in answer 2. */
  readonly space?: number;
  /** The account's address; by default accountKey(its index in the world). */
  readonly pubkey?: Address;
  /** The program that owns the account; by default the query's (holders.ts's step 4 re-checks it). */
  readonly program?: Address;
  /** The mint written in the slice; by default the world's mint. */
  readonly sliceMint?: Address;
  /** The bytes returned instead of the 72-byte slice. */
  readonly data?: Uint8Array;
}

export function keyedHolder(program: Address, mint: Address, pubkey: Address, h: Holding, space: number): KeyedAccount {
  const data = h.data ?? holderSlice(h.sliceMint ?? mint, h.owner, h.amount);
  const account: Account = Object.freeze({
    lamports: 2_039_280n as Lamports,
    owner: h.program ?? program,
    executable: false,
    rentEpoch: U64_MAX,
    space,
    data,
  });
  return Object.freeze({ pubkey, account });
}

/** An ok answer of the client, as ReadClient.programAccounts returns it. */
export function okAnswer(accounts: readonly KeyedAccount[], slot: bigint | null): ChainResult<readonly KeyedAccount[]> {
  return Object.freeze({ ok: true, value: Object.freeze([...accounts]), contextSlot: slot as Slot | null, latencyMs: 12, judged: true });
}

/**
 * s.17.6's buildHolderAnswer: one answer for query `query` of `program`. Accounts get accountKey(firstKey + j) unless
 * they name a pubkey; the space defaults to 165 in answer 1 and 170 in answer 2.
 */
export function buildHolderAnswer(o: {
  readonly program: TokenProgram;
  readonly query: 1 | 2;
  readonly accounts: readonly Holding[];
  readonly slot?: bigint | null;
  readonly mint?: Address;
  readonly firstKey?: number;
}): ChainResult<readonly KeyedAccount[]> {
  const mint = o.mint ?? MINT;
  const first = o.firstKey ?? (o.query === 1 ? 0 : 10_000);
  const list = o.accounts.map((h, j) => keyedHolder(programIdOf(o.program), mint, h.pubkey ?? accountKey(first + j), h, h.space ?? (o.query === 1 ? 165 : 170)));
  return okAnswer(list, o.slot === undefined ? 100n : o.slot);
}

/** One well-formed failure of each ChainFailure kind (chain/rpc.ts). */
export const FAILURES = Object.freeze({
  unverified: { kind: 'unverified' },
  'wrong-cluster': { kind: 'wrong-cluster' },
  blocked: { kind: 'blocked' },
  shutdown: { kind: 'shutdown' },
  timeout: { kind: 'timeout' },
  transport: { kind: 'transport' },
  'too-large': { kind: 'too-large' },
  denied: { kind: 'denied', reason: 'method-cap', retryAtMs: 5_000 },
  'rate-limited': { kind: 'rate-limited', retryAtMs: 60_000 },
  http: { kind: 'http', status: 502 },
  'bad-response': { kind: 'bad-response', code: 'shape' },
  'our-bug': { kind: 'our-bug', code: -32602 },
  'node-behind': { kind: 'node-behind', code: -32016, nodeSlot: null },
  'not-readable': { kind: 'not-readable', code: -32007, permanent: true },
  stale: { kind: 'stale', contextSlot: 99n as Slot },
  rpc: { kind: 'rpc', code: -32000 },
} satisfies { readonly [K in ChainFailure['kind']]: ChainFailure & { readonly kind: K } });

export type FailureKind = keyof typeof FAILURES;
export const FAILURE_KINDS: readonly FailureKind[] = Object.freeze(Object.keys(FAILURES) as FailureKind[]);

/** s.17.6's holderFailure: a failed answer of this kind. */
export function holderFailure(kind: FailureKind): ChainResult<readonly KeyedAccount[]> {
  return Object.freeze({ ok: false, failure: Object.freeze({ ...FAILURES[kind] }) as ChainFailure });
}

// ---------------------------------------------------------------- worlds

export interface WorldSpec {
  readonly program?: TokenProgram;
  readonly mint?: Address;
  /** By default the sum of the amounts (the exact sum holds). */
  readonly supply?: bigint;
  readonly excludeOwner?: Address;
  readonly creator?: Address | null;
  readonly holdings: readonly Holding[];
  /** The context slot of each answer; by default 100 and 101. */
  readonly slots?: readonly bigint[];
}

export interface World {
  readonly input: HoldersInput;
  /** The same world for holder-ref.ts. */
  readonly ref: RefWorld;
}

const queryOf = (program: TokenProgram, h: Holding): 1 | 2 =>
  program === 'spl' ? 1 : (h.query ?? (h.space === undefined || h.space === 165 ? 1 : 2));

/** A complete, well-formed holdersOf input: every answer came back (SPL one, Token-2022 two). */
export function world(spec: WorldSpec): World {
  const program = spec.program ?? 'spl';
  const mint = spec.mint ?? MINT;
  const n = program === 'spl' ? 1 : 2;
  const id = programIdOf(program);
  const lists: KeyedAccount[][] = [[], []];
  const refLists: RefAccount[][] = [[], []];
  spec.holdings.forEach((h, i) => {
    const q = queryOf(program, h);
    const pubkey = h.pubkey ?? accountKey(i);
    lists[q - 1]?.push(keyedHolder(id, mint, pubkey, h, h.space ?? (q === 1 ? 165 : 170)));
    refLists[q - 1]?.push({ pubkey, owner: h.owner, amount: h.amount });
  });
  const slots = (spec.slots ?? [100n, 101n]).slice(0, n);
  let sum = 0n;
  for (const h of spec.holdings) {
    sum += h.amount;
  }
  const supply = spec.supply ?? sum;
  const excludeOwner = spec.excludeOwner ?? POOL;
  const creator = spec.creator === undefined ? CREATOR : spec.creator;
  const answers = slots.map((s, q) => okAnswer(lists[q] ?? [], s));
  return {
    input: Object.freeze({ mint, program, supply: supply as TokenUnits, excludeOwner, creator, answers: Object.freeze(answers) }),
    ref: { supply, excludeOwner, creator, queries: n, slots, answers: refLists.slice(0, n) },
  };
}

/** The input with some fields replaced (the answers too); a test's hostile values are typed as the field. */
export function withInput(input: HoldersInput, patch: Readonly<Record<string, unknown>>): HoldersInput {
  return { ...input, ...patch } as HoldersInput;
}

/** `n` distinct accounts of one owner holding 1 each, in one answer (step 3's bound), the keys built once. */
const manyKeys: Address[] = [];
export function manyAccounts(program: TokenProgram, query: 1 | 2, count: number, from = 0): KeyedAccount[] {
  while (manyKeys.length < from + count) {
    manyKeys.push(accountKey(manyKeys.length));
  }
  const id = programIdOf(program);
  const slice = holderSlice(MINT, ownerKey(1), 1n);
  const space = query === 1 ? 165 : 170;
  const out: KeyedAccount[] = [];
  for (let j = 0; j < count; j += 1) {
    out.push(keyedHolder(id, MINT, manyKeys[from + j] as Address, { owner: ownerKey(1), amount: 1n, data: slice }, space));
  }
  return out;
}

/** An object whose `name` getter throws (a hostile input). */
export function throwingAt<T extends object>(base: T, name: string): T {
  const copy: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  delete copy[name];
  Object.defineProperty(copy, name, {
    enumerable: true,
    get(): never {
      throw new Error('a hostile getter');
    },
  });
  return copy as T;
}

/** A proxy whose every trap throws. */
export function throwingProxy<T extends object>(target: T): T {
  const boom = (): never => {
    throw new Error('a hostile proxy');
  };
  return new Proxy(target, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom });
}
