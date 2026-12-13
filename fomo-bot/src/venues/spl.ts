// The base layouts of an SPL Token or Token-2022 mint and token account (PHASE3_DESIGN s.16.2): what the pool reader
// needs (a mint's supply, a vault's mint, owner and amount). Pure, never throws, never 'newer': Token-2022 extensions
// are 3d's (safety/mint.ts parses the TLV after these base bytes). A token account's owner can be a person's key
// (D13: it stays inside the caller's call).
import type { Address } from '../core/solana.ts';
import type { TokenUnits } from '../core/units.ts';
import { accountBytes, key, u32, u64, u8, zeroFrom } from './bytes.ts';
import { PROGRAMS } from './programs.ts';

const MINT_BYTES = 82;
const ACCOUNT_BYTES = 165;
/** Token-2022: the account type byte after the 165 base bytes (1 a mint, 2 a token account), before the extensions. */
const ACCOUNT_TYPE_AT = 165;
/**
 * Multisig::LEN: the token programs refuse an account of exactly this length as a mint or a token account
 * (check_min_len_and_not_multisig; review R2 part 2, risk 1), so a Token-2022 account of 355 bytes is neither.
 */
const MULTISIG_BYTES = 355;

export type TokenProgram = 'spl' | 'token-2022';

function programOf(owner: Address): TokenProgram | null {
  return owner === PROGRAMS['spl-token'] ? 'spl' : owner === PROGRAMS['token-2022'] ? 'token-2022' : null;
}

/** A COption tag (u32): 0 (None) or 1 (Some); the token programs refuse any other. */
const tagOk = (d: Uint8Array, i: number): boolean => {
  const t = u32(d, i);
  return t === 0 || t === 1;
};

export interface MintBase {
  readonly program: TokenProgram;
  readonly supply: TokenUnits;
  readonly decimals: number;
}

/**
 * A mint's base layout. SPL Token: exactly 82 B. Token-2022: 82 B, or 166 B and more (never 355) with the account type byte 1.
 * `is_initialized` 1, both COption tags 0 or 1, a supply above 0; anything else null.
 */
export function decodeMintBase(owner: Address, data: Uint8Array): MintBase | null {
  const d = accountBytes(data);
  const program = programOf(owner);
  if (d === null || program === null) {
    return null;
  }
  const sized = d.length === MINT_BYTES || (program === 'token-2022' && d.length > ACCOUNT_TYPE_AT && d.length !== MULTISIG_BYTES && u8(d, ACCOUNT_TYPE_AT) === 1);
  if (!sized || !tagOk(d, 0) || !tagOk(d, 46) || u8(d, 45) !== 1) {
    return null;
  }
  const supply = u64(d, 36);
  if (supply === 0n) {
    return null;
  }
  return Object.freeze({ program, supply: supply as TokenUnits, decimals: u8(d, 44) });
}

export interface TokenAccountBase {
  readonly program: TokenProgram;
  readonly mint: Address;
  /** The account's owner: for a pool vault the pool, for a holder a person (D13). */
  readonly owner: Address;
  readonly amount: TokenUnits;
}

/**
 * A token account's base layout. SPL Token: exactly 165 B. Token-2022: 165 B, or more (never 355) with the account type byte 2.
 * State 1 (initialized; a frozen account, state 2, cannot trade), the three COption tags 0 or 1, a mint and an owner
 * other than the zero key; anything else null.
 */
export function decodeTokenAccountBase(owner: Address, data: Uint8Array): TokenAccountBase | null {
  const d = accountBytes(data);
  const program = programOf(owner);
  if (d === null || program === null) {
    return null;
  }
  const sized = d.length === ACCOUNT_BYTES || (program === 'token-2022' && d.length > ACCOUNT_TYPE_AT && d.length !== MULTISIG_BYTES && u8(d, ACCOUNT_TYPE_AT) === 2);
  if (!sized || u8(d, 108) !== 1 || !tagOk(d, 72) || !tagOk(d, 109) || !tagOk(d, 129) || zeroFrom(d, 0, 32) || zeroFrom(d, 32, 64)) {
    return null;
  }
  return Object.freeze({ program, mint: key(d, 0), owner: key(d, 32), amount: u64(d, 64) as TokenUnits });
}
