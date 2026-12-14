// The holder check's reads and numbers (PHASE3_DESIGN s.5.6, s.17.4; CHAIN_DESIGN s.30.4c; C17). Pure: the vet (3e)
// reads, this file only builds the queries and judges the answers. Every token account of the mint is listed (one
// query for SPL Token, two for Token-2022: plain 165-byte accounts, and every extended one by its AccountType byte), the
// balances must add up to the supply exactly, and the shares are taken by owner against the whole supply, rounded up,
// the venue's own accounts (owned by the curve or the pool) left out. Only numbers leave the vet; the holder list,
// which holds other people's addresses, stays in memory for 3f's sell probe in the same call (D13).
import type { KeyedAccount } from '../chain/decode.ts';
import type { ChainResult, ProgramQuery } from '../chain/rpc.ts';
import { base58Exact } from '../core/encode.ts';
import { address, slot, type Address, type Slot } from '../core/solana.ts';
import type { Bps, TokenUnits } from '../core/units.ts';
import { accountBytes, key, u64 } from '../venues/bytes.ts';
import { PROGRAMS } from '../venues/programs.ts';
import type { TokenProgram } from '../venues/spl.ts';

export const HOLDER_RULES = Object.freeze({
  slice: 72,
  plainBytes: 165,
  extendedMinBytes: 166,
  accountTypeAt: 165,
  accountType: 2,
  maxAccounts: 20_000,
  top: 10,
});

const U64_MAX = (1n << 64n) - 1n;
/** Multisig::LEN: never a token account (the programs refuse it; review R2 part 2, risk 1). */
const MULTISIG_BYTES = 355;
const BPS_ONE = 10_000n;

/** The program id each token program's queries name. */
const PROGRAM_ID: Readonly<Record<TokenProgram, Address>> = Object.freeze({ spl: PROGRAMS['spl-token'], 'token-2022': PROGRAMS['token-2022'] });

/** The 32 bytes of an address, or null when it is not one. */
function keyBytes(a: unknown): Uint8Array | null {
  return typeof a === 'string' ? base58Exact(a, 32) : null;
}

const sliceAll = (): ProgramQuery['slice'] => Object.freeze({ offset: 0, length: HOLDER_RULES.slice });

/**
 * The holder queries of a mint, in the order the vet sends them (s.17.4): SPL Token one, every account exactly 165
 * bytes; Token-2022 two, (a) the same under Token-2022 and (b) every extended account (166 bytes and more, AccountType
 * 2 at 165). Each is a query chain/rpc.ts's checkProgramQuery accepts. Null when the mint is not an address or the
 * program is not a token program. Fresh bytes each call.
 */
export function holderQueries(mint: Address, program: TokenProgram): readonly ProgramQuery[] | null {
  try {
    const m = keyBytes(mint);
    if (m === null || (program !== 'spl' && program !== 'token-2022')) {
      return null;
    }
    const plain: ProgramQuery = Object.freeze({
      program: PROGRAM_ID[program],
      dataSize: HOLDER_RULES.plainBytes,
      slice: sliceAll(),
      memcmp: Object.freeze([Object.freeze({ offset: 0, bytes: m.slice() })] as const),
    });
    if (program === 'spl') {
      return Object.freeze([plain]);
    }
    const extended: ProgramQuery = Object.freeze({
      program: PROGRAM_ID['token-2022'],
      minBytes: HOLDER_RULES.extendedMinBytes,
      slice: sliceAll(),
      memcmp: Object.freeze([
        Object.freeze({ offset: 0, bytes: m.slice() }),
        Object.freeze({ offset: HOLDER_RULES.accountTypeAt, bytes: Uint8Array.of(HOLDER_RULES.accountType) }),
      ] as const),
    });
    return Object.freeze([plain, extended]);
  } catch {
    return null;
  }
}

export interface HoldersInput {
  readonly mint: Address;
  readonly program: TokenProgram;
  /** MintFacts.supply: the denominator of every share and what the balances must add up to. */
  readonly supply: TokenUnits;
  /** The request's pool: the curve PDA (a curve) or the pool (PumpSwap); it owns the venue's own token accounts. */
  readonly excludeOwner: Address;
  /** The curve's `creator` or the pool's `coinCreator`; null: the zero key, unreadable (C31). */
  readonly creator: Address | null;
  /** holderQueries' order, up to and including the first failure. */
  readonly answers: readonly ChainResult<readonly KeyedAccount[]>[];
}

export interface HolderAccount {
  readonly account: Address;
  readonly owner: Address;
  readonly amount: TokenUnits;
  /** The owner's rank by summed balance, 1 = largest; every account of one owner shares it. */
  readonly rank: number;
}

export interface HolderStats {
  readonly accounts: number;
  readonly queries: 1 | 2;
  readonly slotFrom: Slot;
  readonly slotTo: Slot;
  readonly excludedBps: Bps;
  readonly top10Bps: Bps;
  readonly creatorBps: Bps | null;
  readonly largestBps: Bps;
  /** Distinct owners with a positive balance, the excluded owner left out. */
  readonly owners: number;
}

export type HoldersCode = 'holders-too-many' | 'holders-sum-mismatch' | 'stale-read' | 'read-failed' | 'internal';

export type HoldersOutcome =
  | { readonly ok: true; readonly stats: HolderStats; readonly holders: readonly HolderAccount[] }
  | {
      readonly ok: false;
      readonly result: 'reject' | 'error';
      readonly code: HoldersCode;
      /** Which answer (1 or 2), when one is meant. */
      readonly query: 1 | 2 | null;
      /** A mismatch: the sum above the supply; null for a pubkey seen twice and for every other code. */
      readonly over: boolean | null;
      /** A mismatch: every account in the answers and how many answers; null otherwise. */
      readonly accounts: number | null;
      readonly queries: 1 | 2 | null;
    };

const refused = (
  result: 'reject' | 'error',
  code: HoldersCode,
  query: 1 | 2 | null = null,
  mismatch: { readonly over: boolean | null; readonly accounts: number; readonly queries: 1 | 2 } | null = null,
): HoldersOutcome =>
  Object.freeze({
    ok: false as const,
    result,
    code,
    query,
    over: mismatch === null ? null : mismatch.over,
    accounts: mismatch === null ? null : mismatch.accounts,
    queries: mismatch === null ? null : mismatch.queries,
  });

const INTERNAL = refused('error', 'internal');

/** A thrown contract breach of the vet's input: `internal` (caught in holdersOf). */
class Breach extends Error {}
const breach = (): never => {
  throw new Breach('holders input');
};

/** ceil(part x 10,000 / supply) as a bps number (part <= supply, so at most 10,000). */
const ceilBps = (part: bigint, supply: bigint): Bps => Number((part * BPS_ONE + supply - 1n) / supply) as Bps;
const floorBps = (part: bigint, supply: bigint): Bps => Number((part * BPS_ONE) / supply) as Bps;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The holders of a mint from its query answers (s.17.4 steps 1 to 9). Never throws: a breach of its input is `internal`. */
export function holdersOf(i: HoldersInput): HoldersOutcome {
  try {
    return judge(i);
  } catch {
    return INTERNAL;
  }
}

function judge(i: HoldersInput): HoldersOutcome {
  // 1. the input, each field read once
  const { mint, program, supply, excludeOwner, creator, answers } = i;
  const mintBytes = keyBytes(mint);
  if (mintBytes === null || keyBytes(excludeOwner) === null || (creator !== null && keyBytes(creator) === null)) {
    return breach();
  }
  if ((program !== 'spl' && program !== 'token-2022') || typeof supply !== 'bigint' || supply < 1n || supply > U64_MAX) {
    return breach();
  }
  const list: readonly ChainResult<readonly KeyedAccount[]>[] = Array.isArray(answers) ? [...(answers as readonly ChainResult<readonly KeyedAccount[]>[])] : breach();
  const n: 1 | 2 = program === 'spl' ? 1 : 2;
  if (list.length < 1 || list.length > n || list.slice(0, -1).some((a) => a.ok !== true)) {
    return breach();
  }
  const last = list[list.length - 1] as ChainResult<readonly KeyedAccount[]>;
  if (list.length < n && last.ok === true) {
    return breach();
  }
  // 2. the last answer failed
  if (last.ok !== true) {
    const query = list.length as 1 | 2;
    const kind = last.failure.kind;
    return kind === 'too-large' ? refused('reject', 'holders-too-many', query) : refused('error', kind === 'stale' ? 'stale-read' : 'read-failed', query);
  }
  // 3. every answer's slot, then the memory bound over the answers together
  const slots: Slot[] = [];
  const sets: (readonly KeyedAccount[])[] = [];
  for (const a of list) {
    if (a.ok !== true) {
      return breach();
    }
    slots.push(slot(a.contextSlot));
    sets.push(Array.isArray(a.value) ? [...(a.value as readonly KeyedAccount[])] : breach());
  }
  let count = 0;
  for (const [index, value] of sets.entries()) {
    count += value.length;
    if (count > HOLDER_RULES.maxAccounts) {
      return refused('reject', 'holders-too-many', (index + 1) as 1 | 2);
    }
  }
  // 4. each account against its own query, read once
  const programId = PROGRAM_ID[program];
  const accounts: { readonly account: Address; readonly owner: Address; readonly amount: bigint }[] = [];
  for (const [index, value] of sets.entries()) {
    const extended = program === 'token-2022' && index === 1;
    for (const k of value) {
      const { pubkey, account } = k;
      const { owner, space, data } = account;
      // (b): 166 bytes and more, never 355 (Multisig::LEN, never a token account: review R2 part 2, risk 1)
      const okSpace = extended
        ? typeof space === 'number' && Number.isSafeInteger(space) && space >= HOLDER_RULES.extendedMinBytes && space !== MULTISIG_BYTES
        : space === HOLDER_RULES.plainBytes;
      // read once, from a copy made before any check reads it: the caller's slice() or length getter decides nothing
      // (review R2 part 4, security 2; accountBytes copies the typed array's own bytes, or gives null)
      const d = accountBytes(data);
      if (owner !== programId || !okSpace || d === null || d.length !== HOLDER_RULES.slice) {
        return breach();
      }
      if (!mintBytes.every((b, j) => d[j] === b)) {
        return breach();
      }
      accounts.push({ account: address(pubkey), owner: key(d, 32), amount: u64(d, 64) });
    }
  }
  // 5. each pubkey once, across the answers too (an account can grow between query (a) and query (b))
  if (new Set(accounts.map((a) => a.account)).size !== accounts.length) {
    return refused('reject', 'holders-sum-mismatch', null, { over: null, accounts: count, queries: n });
  }
  // 6. the exact sum (C17)
  const sum = accounts.reduce((s, a) => s + a.amount, 0n);
  if (sum !== supply) {
    return refused('reject', 'holders-sum-mismatch', null, { over: sum > supply, accounts: count, queries: n });
  }
  // 7. the shares, by owner, of the whole supply
  let excluded = 0n;
  let creatorSum = 0n;
  const byOwner = new Map<Address, bigint>();
  for (const a of accounts) {
    if (creator !== null && a.owner === creator) {
      creatorSum += a.amount; // the creator's accounts summed, excluded or not (stricter)
    }
    if (a.owner === excludeOwner) {
      excluded += a.amount;
    } else {
      byOwner.set(a.owner, (byOwner.get(a.owner) ?? 0n) + a.amount);
    }
  }
  const ranked = [...byOwner.entries()].sort(([oa, sa], [ob, sb]) => (sa > sb ? -1 : sa < sb ? 1 : byText(oa, ob)));
  const rank = new Map<Address, number>(ranked.map(([o], r) => [o, r + 1]));
  const top = ranked.slice(0, HOLDER_RULES.top).reduce((s, [, v]) => s + v, 0n);
  const largest = ranked[0]?.[1] ?? 0n;
  // 8. the numbers
  const stats: HolderStats = Object.freeze({
    accounts: count,
    queries: n,
    slotFrom: slots.reduce((a, b) => (b < a ? b : a)),
    slotTo: slots.reduce((a, b) => (b > a ? b : a)),
    excludedBps: floorBps(excluded, supply),
    top10Bps: ceilBps(top, supply),
    creatorBps: creator === null ? null : ceilBps(creatorSum, supply),
    largestBps: ceilBps(largest, supply),
    owners: ranked.filter(([, v]) => v > 0n).length,
  });
  // 9. the holder list: memory only, for the probe in the same call
  const holders = accounts
    .filter((a) => a.owner !== excludeOwner && a.amount > 0n)
    .sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : byText(a.account, b.account)))
    .map((a): HolderAccount => Object.freeze({ account: a.account, owner: a.owner, amount: a.amount as TokenUnits, rank: rank.get(a.owner) ?? 0 }));
  return Object.freeze({ ok: true as const, stats, holders: Object.freeze(holders) });
}
