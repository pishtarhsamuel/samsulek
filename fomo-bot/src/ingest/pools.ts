// Decoded venue accounts to step 8's PoolRead (PHASE3_DESIGN s.16.3, s.5.10; ENGINE_DESIGN s.4). Pure: the reader
// (app/pool-reader.ts) does the reads; this file says which accounts to read and what they mean.
// - A curve is read with the curve FeeConfig and Global, and only at its mint's PDA (a curve does not name its mint).
//   quoteReserve is its REAL SOL (C38), the payout cap and the cost rule's input; the price is the virtual reserves.
// - A PumpSwap pool is read only when it is the canonical WSOL pool of the mint (by address, creator and index),
//   with its two vaults (learned from the pool itself, never derived: whether they are ATAs is UNVERIFIED), the base
//   mint (its live supply sets the fee tier), the PumpSwap FeeConfig and GlobalConfig. It prices on
//   Q = quote vault + virtual_quote_reserves (signed), and pays out at most min(Q, vault - waiting fees) (P15).
// Nothing here throws: every input the chain or a caller could send gives a PoolRead or a refusal. No account of a
// person leaves a call (D13): creators and coin creators are compared and dropped.
import type { Account } from '../chain/decode.ts';
import { address, slot, type Address, type Slot } from '../core/solana.ts';
import { U64_MAX, type Lamports, type TokenUnits } from '../core/units.ts';
import type { PoolRead, ReadTarget } from '../execution/paper-model.ts';
import { decodeFeeConfig } from '../venues/fee-config.ts';
import { curveFeeCandidates, swapFeeCandidates } from '../venues/fees.ts';
import { curveState, marketCapLamports, type CurveState } from '../venues/math.ts';
import { canonicalPoolPda, curvePda, feeConfigPda, findPda, poolAuthorityPda } from '../venues/pda.ts';
import { PROGRAMS } from '../venues/programs.ts';
import { decodeCurve, decodePumpGlobal } from '../venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../venues/pumpswap.ts';
import { decodeMintBase, decodeTokenAccountBase } from '../venues/spl.ts';

export const POOL_READ_RULES = Object.freeze({
  /** One read, both calls of a pool's first read included, ends after this long on the monotonic timers (C45). */
  boundMs: 6_000,
  /** Pools whose vault keys the reader keeps in memory (program accounts only, never stored). */
  keyCache: 256,
  /** Pools whose last accepted context slot the reader remembers (C2: never a lower one for the same pool). */
  slotMemory: 4_096,
});

export type PoolRefusal =
  | 'venue-unsupported'
  | 'missing'
  | 'newer'
  | 'malformed'
  | 'quote-not-sol'
  | 'fee-unexpected'
  | 'not-canonical'
  | 'wrong-mint'
  | 'venue-disabled'
  /** A finished curve whose reserves moved to the coin's pool (P157); one that still has them is read. */
  | 'curve-complete';

/** A PumpSwap pool's keys, from the pool account itself: memory only (s.16.3, point P20). */
export interface PoolKeysLearned {
  readonly pool: Address;
  readonly baseMint: Address;
  readonly quoteMint: Address;
  readonly baseVault: Address;
  readonly quoteVault: Address;
}

const ENCODER = new TextEncoder();
/** Wrapped SOL: the only quote read (C75). */
const WSOL = address('So11111111111111111111111111111111111111112');
const PUMP_GLOBAL = findPda([ENCODER.encode('global')], PROGRAMS.pump).address;
const SWAP_GLOBAL_CONFIG = findPda([ENCODER.encode('global_config')], PROGRAMS.pumpswap).address;
const CURVE_FEE_CONFIG = feeConfigPda(PROGRAMS.pump);
const SWAP_FEE_CONFIG = feeConfigPda(PROGRAMS.pumpswap);

interface Target {
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly pool: Address;
  readonly mint: Address;
}

/** The target read once: a venue this file reads, and a pool and a mint that are addresses. */
function targetOf(want: ReadTarget): Target | 'venue-unsupported' | 'wrong-mint' {
  try {
    const { venue, pool, mint } = want; // each read once
    if (venue !== 'pump-curve' && venue !== 'pumpswap') {
      return 'venue-unsupported';
    }
    return { venue, pool: address(pool), mint: address(mint) };
  } catch {
    return 'wrong-mint';
  }
}

/**
 * The accounts one read asks for, in the order poolReadOf takes them. A curve not at its mint's PDA is 'wrong-mint',
 * a pool not at its mint's canonical WSOL pool 'not-canonical', both before any read. A pool whose keys are not yet
 * learned: the pool alone (its first read learns the vaults).
 */
export function poolKeys(want: ReadTarget, learned: PoolKeysLearned | null): readonly Address[] | 'wrong-mint' | 'not-canonical' | 'venue-unsupported' {
  const t = targetOf(want);
  if (typeof t === 'string') {
    return t;
  }
  try {
    if (t.venue === 'pump-curve') {
      return t.pool === curvePda(t.mint) ? Object.freeze([t.pool, CURVE_FEE_CONFIG, PUMP_GLOBAL]) : 'wrong-mint';
    }
    if (t.pool !== canonicalPoolPda(t.mint, WSOL)) {
      return 'not-canonical';
    }
    if (learned === null) {
      return Object.freeze([t.pool]);
    }
    const { pool, baseMint, baseVault, quoteVault } = learned; // each read once
    if (pool !== t.pool || baseMint !== t.mint) {
      return 'wrong-mint';
    }
    return Object.freeze([t.pool, address(baseVault), address(quoteVault), t.mint, SWAP_FEE_CONFIG, SWAP_GLOBAL_CONFIG]);
  } catch {
    return 'wrong-mint';
  }
}

/** An account's owner and bytes, each read once; null when the account itself is null. */
function partsOf(a: Account | null): { readonly owner: Address; readonly data: Uint8Array } | null {
  if (a === null) {
    return null;
  }
  const { owner, data } = a; // each read once
  return { owner, data };
}

/** A pool's first read: the keys it names, when it is a WSOL pool of the wanted mint. */
export function learnPoolKeys(want: ReadTarget, account: Account | null): PoolKeysLearned | PoolRefusal {
  try {
    const t = targetOf(want);
    if (typeof t === 'string') {
      return t;
    }
    if (t.venue !== 'pumpswap') {
      return 'venue-unsupported';
    }
    const a = partsOf(account);
    if (a === null) {
      return 'missing';
    }
    const pool = decodeSwapPool(a.owner, a.data);
    if (pool === 'newer' || pool === null) {
      return pool ?? 'malformed';
    }
    if (pool.baseMint !== t.mint) {
      return 'wrong-mint';
    }
    if (pool.quoteMint !== WSOL) {
      return 'quote-not-sol';
    }
    return Object.freeze({ pool: t.pool, baseMint: pool.baseMint, quoteMint: pool.quoteMint, baseVault: pool.baseVault, quoteVault: pool.quoteVault });
  } catch {
    return 'malformed';
  }
}

/** The accounts as a plain list of exactly n, each read once; null when there are not exactly n. */
function listOf(accounts: readonly (Account | null)[], n: number): readonly (Account | null)[] | null {
  if (!Array.isArray(accounts)) {
    return null;
  }
  const list: (Account | null)[] = accounts.slice();
  return list.length === n ? list : null;
}

/**
 * What one read means (s.16.3): a PoolRead that passes checkedRead, or the first refusal in the order of the 3c-3
 * contract. `learned` is the pool's cached keys (null for a curve), re-checked against the pool account in this read.
 */
export function poolReadOf(want: ReadTarget, contextSlot: Slot, accounts: readonly (Account | null)[], learned: PoolKeysLearned | null): PoolRead | PoolRefusal {
  try {
    const t = targetOf(want);
    if (typeof t === 'string') {
      return t;
    }
    const at = slot(contextSlot); // a bigint from 0 to 2^63 - 1, as checkedRead takes it; else the catch: 'malformed'
    return t.venue === 'pump-curve' ? curveReadOf(t, at, accounts) : swapReadOf(t, at, accounts, learned);
  } catch {
    return 'malformed';
  }
}

function curveReadOf(t: Target, contextSlot: Slot, accounts: readonly (Account | null)[]): PoolRead | PoolRefusal {
  if (t.pool !== curvePda(t.mint)) {
    return 'wrong-mint';
  }
  const list = listOf(accounts, 3);
  if (list === null) {
    return 'malformed';
  }
  const [a, f, g] = list.map(partsOf);
  if (a == null || f == null || g == null) {
    return 'missing';
  }
  const curve = decodeCurve(a.owner, a.data);
  const config = decodeFeeConfig(f.owner, f.data);
  const pumpGlobal = decodePumpGlobal(g.owner, g.data);
  if (curve === 'newer' || config === 'newer' || pumpGlobal === 'newer') {
    return 'newer';
  }
  if (curve === null || config === null || pumpGlobal === null) {
    return 'malformed';
  }
  if (curve.quoteMint !== null) {
    return 'quote-not-sol';
  }
  if (curve.complete && [curve.virtualQuote, curve.virtualToken, curve.realQuote, curve.realToken].every((v) => v === 0n)) {
    return 'curve-complete';
  }
  let state: CurveState;
  try {
    state = curveState({ virtualQuote: curve.virtualQuote, virtualToken: curve.virtualToken, realToken: curve.realToken, complete: curve.complete });
  } catch {
    return 'malformed';
  }
  const fees = curveFeeCandidates(config, curve, pumpGlobal, contextSlot);
  if (fees === 'fee-unexpected') {
    return fees;
  }
  return Object.freeze({
    venue: 'pump-curve',
    pool: t.pool,
    mint: t.mint,
    contextSlot,
    quoteReserve: curve.realQuote,
    effectiveQuote: null,
    tokenReserve: curve.realToken,
    fees,
    feeConfigSlot: contextSlot,
    curve: state,
  });
}

function swapReadOf(t: Target, contextSlot: Slot, accounts: readonly (Account | null)[], learned: PoolKeysLearned | null): PoolRead | PoolRefusal {
  const list = listOf(accounts, 6);
  if (list === null || learned === null) {
    return 'malformed';
  }
  const [p, bv, qv, m, f, g] = list.map(partsOf);
  if (p == null || bv == null || qv == null || m == null || f == null || g == null) {
    return 'missing';
  }
  const pool = decodeSwapPool(p.owner, p.data);
  const baseVault = decodeTokenAccountBase(bv.owner, bv.data);
  const quoteVault = decodeTokenAccountBase(qv.owner, qv.data);
  const mint = decodeMintBase(m.owner, m.data);
  const config = decodeFeeConfig(f.owner, f.data);
  const swapConfig = decodeSwapGlobalConfig(g.owner, g.data);
  if (pool === 'newer' || config === 'newer' || swapConfig === 'newer') {
    return 'newer';
  }
  if (pool === null || baseVault === null || quoteVault === null || mint === null || config === null || swapConfig === null) {
    return 'malformed';
  }
  const k = learned; // the cached keys must still be the pool's own (a change: the cache entry is dropped)
  if (k.pool !== t.pool || k.baseMint !== pool.baseMint || k.quoteMint !== pool.quoteMint || k.baseVault !== pool.baseVault || k.quoteVault !== pool.quoteVault) {
    return 'malformed';
  }
  if (pool.baseMint !== t.mint) {
    return 'wrong-mint';
  }
  if (pool.quoteMint !== WSOL) {
    return 'quote-not-sol';
  }
  if (pool.creator !== poolAuthorityPda(pool.baseMint) || pool.index !== 0 || t.pool !== canonicalPoolPda(pool.baseMint, WSOL)) {
    return 'not-canonical';
  }
  if (swapConfig.disableFlags !== 0) {
    return 'venue-disabled';
  }
  const baseOk = baseVault.mint === pool.baseMint && baseVault.owner === t.pool && baseVault.program === mint.program;
  const quoteOk = quoteVault.mint === WSOL && quoteVault.owner === t.pool && quoteVault.program === 'spl';
  if (!baseOk || !quoteOk) {
    return 'malformed';
  }
  const vault: bigint = quoteVault.amount;
  const q = vault + pool.virtualQuoteReserves;
  const waiting = pool.protocolFees + pool.creatorFees;
  const base: bigint = baseVault.amount;
  // A base vault of 0 is refused by marketCapLamports below (a token reserve must be positive): its AmountError is
  // 'malformed' through this function's catch, so it is not checked twice here.
  if (q < 1n || q > U64_MAX || vault < waiting) {
    return 'malformed';
  }
  const payable = vault - waiting;
  const fees = swapFeeCandidates(config, pool, marketCapLamports(q, base, mint.supply));
  if (fees === 'fee-unexpected') {
    return fees;
  }
  return Object.freeze({
    venue: 'pumpswap',
    pool: t.pool,
    mint: t.mint,
    contextSlot,
    quoteReserve: (payable < q ? payable : q) as Lamports,
    effectiveQuote: q as Lamports,
    tokenReserve: base as TokenUnits,
    fees,
    feeConfigSlot: contextSlot,
    curve: null,
  });
}
