// The PumpSwap accounts the pool reader needs (PHASE3_DESIGN s.16.2; layouts VERIFIED_FACTS s.13): a Pool and the
// GlobalConfig. Pure, never throws. D13: a pool's `coin_creator` is a person's key; it stays inside the reader's call.
import type { Address } from '../core/solana.ts';
import type { Bps } from '../core/units.ts';
import { accountBytes, bool, boolsOk, bpsField, discriminatorOf, i128, key, keyOrNull, startsWith, u16, u64, u8, zeroFrom, type Decoded } from './bytes.ts';
import { PROGRAMS } from './programs.ts';

const POOL = discriminatorOf('f19a6d0411b16dbc');
const GLOBAL_CONFIG = discriminatorOf('95089ccaa0fcb0d9');

const POOL_BYTES = 287; // the IDL's layout
const POOL_MAX_BYTES = 301; // the longest pool seen live (s.13: 287, 300 and 301 B, the tail 0 on all)
const POOL_BOOLS = [243, 244, 269, 270] as const; // mayhem, cashback, can_edit_creator_fee, is_holder_reward

export interface SwapPool {
  readonly index: number;
  /** Canonical when it is the pool-authority PDA of the base mint; null for the zero key (never canonical). */
  readonly creator: Address | null;
  readonly baseMint: Address;
  readonly quoteMint: Address;
  readonly baseVault: Address;
  readonly quoteVault: Address;
  /** A person's key (D13: never stored); null for the zero key (creator fee 0, s.13 rule 6). */
  readonly coinCreator: Address | null;
  readonly mayhem: boolean;
  /** is_cashback_coin, byte 244 (VERIFIED_FACTS s.18): the sell takes two more remaining accounts (PHASE3 s.19.3). */
  readonly cashback: boolean;
  /** Signed i128 (s.13): Q = the quote vault's amount + this. */
  readonly virtualQuoteReserves: bigint;
  readonly creatorFeeBps: Bps;
  /** Fees waiting in the quote vault, not payable to a seller. */
  readonly protocolFees: bigint;
  readonly creatorFees: bigint;
  /** The account's length, 287 to 301. */
  readonly bytes: number;
}

/**
 * A pool: 287 to 301 B with every byte from 287 on 0 decode (no public layout has a field there; s.16.2 "Why").
 * Shorter: null. Data from byte 287 on, or longer than 301 B: 'newer'. A zero base mint, quote mint or vault: null.
 */
export function decodeSwapPool(owner: Address, data: Uint8Array): Decoded<SwapPool> {
  const d = accountBytes(data);
  if (d === null || owner !== PROGRAMS.pumpswap || !startsWith(d, POOL)) {
    return null;
  }
  if (d.length > POOL_MAX_BYTES) {
    return 'newer';
  }
  if (d.length < POOL_BYTES) {
    return null;
  }
  if (!zeroFrom(d, POOL_BYTES)) {
    return 'newer';
  }
  const creatorFeeBps = bpsField(d, 261);
  if (!boolsOk(d, POOL_BOOLS) || creatorFeeBps === null || [43, 75, 139, 171].some((i) => zeroFrom(d, i, i + 32))) {
    return null;
  }
  return Object.freeze({
    index: u16(d, 9),
    creator: keyOrNull(d, 11),
    baseMint: key(d, 43),
    quoteMint: key(d, 75),
    baseVault: key(d, 139),
    quoteVault: key(d, 171),
    coinCreator: keyOrNull(d, 211),
    mayhem: bool(d, 243) === true,
    cashback: bool(d, 244) === true,
    virtualQuoteReserves: i128(d, 245),
    creatorFeeBps: creatorFeeBps as Bps,
    protocolFees: u64(d, 271),
    creatorFees: u64(d, 279),
    bytes: d.length,
  });
}

export interface SwapGlobalConfig {
  /** Any bit set refuses the venue ('venue-disabled', s.16.3): which bit means what is UNVERIFIED. */
  readonly disableFlags: number;
  /** protocol_fee_recipients[8], zero keys dropped: protocol accounts (C76). */
  readonly protocolFeeRecipients: readonly Address[];
  /** buyback_fee_recipients[8] at 643..899, zero keys dropped, in order (VERIFIED_FACTS s.18): every sell names one. */
  readonly buybackRecipients: readonly Address[];
}

/** The non-zero 32-byte keys of `count` slots from `from`, in their order. */
function nonZeroKeys(d: Uint8Array, from: number, count: number): readonly Address[] {
  const keys: Address[] = [];
  for (let i = from; i < from + count * 32; i += 32) {
    if (!zeroFrom(d, i, i + 32)) {
      keys.push(key(d, i));
    }
  }
  return Object.freeze(keys);
}

const GLOBAL_CONFIG_BYTES = 949;
const GLOBAL_CONFIG_BOOLS = [417, 642, 939, 940] as const;

/** The PumpSwap GlobalConfig: exactly 949 B; longer: 'newer'; shorter or a bad bool: null. */
export function decodeSwapGlobalConfig(owner: Address, data: Uint8Array): Decoded<SwapGlobalConfig> {
  const d = accountBytes(data);
  if (d === null || owner !== PROGRAMS.pumpswap || !startsWith(d, GLOBAL_CONFIG)) {
    return null;
  }
  if (d.length > GLOBAL_CONFIG_BYTES) {
    return 'newer';
  }
  if (d.length < GLOBAL_CONFIG_BYTES || !boolsOk(d, GLOBAL_CONFIG_BOOLS)) {
    return null;
  }
  return Object.freeze({
    disableFlags: u8(d, 56),
    protocolFeeRecipients: nonZeroKeys(d, 57, 8),
    buybackRecipients: nonZeroKeys(d, 643, 8),
  });
}
