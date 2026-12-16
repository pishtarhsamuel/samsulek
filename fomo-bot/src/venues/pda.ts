// Program derived addresses (PHASE3_DESIGN s.16.2): the chain's rule, so the pool reader can bind a curve to its mint
// and know a canonical PumpSwap pool without trusting an account's say-so. Pure: bigint for the ed25519 test, node's
// createHash for sha256 (rule A1 allows it in venues/); no new dependency.
import { createHash } from 'node:crypto';
import { base58Exact, base58Of } from '../core/encode.ts';
import type { Address } from '../core/solana.ts';
import { PROGRAMS } from './programs.ts';

/** The upgradeable BPF loader: a program's ProgramData is the PDA of its id under it, and that account's owner. */
export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111' as Address;

const P = (1n << 255n) - 19n;

function powMod(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = base % P;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % P;
    }
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}

/** d = -121665 / 121666 mod p (RFC 8032 s.5.1). */
const D = (((P - 121_665n) % P) * powMod(121_666n, P - 2n)) % P;

/**
 * Whether 32 bytes are the encoding of an ed25519 point by the runtime's rule (VERIFIED_FACTS s.14: the syscall uses
 * curve25519-dalek, which reads y as the low 255 bits reduced mod p and ignores the sign bit): a point exists when
 * x^2 = (y^2 - 1) / (d y^2 + 1) mod p is a square, 0 included. RFC 8032 s.5.1.3 would also refuse y >= p; the two
 * differ on 26 encodings a sha256 output never lands on in practice, and a PDA must be the chain's, so the runtime's
 * rule it is. d is not a square, so the divisor is never 0. A PDA is a hash that is NOT a point.
 */
export function isOnCurve(key: Uint8Array): boolean {
  if (!(key instanceof Uint8Array)) {
    throw new TypeError('isOnCurve takes exactly 32 bytes');
  }
  const k = new Uint8Array(key); // copied first, then its own length checked (R2 part 2, security 2)
  if (k.length !== 32) {
    throw new TypeError('isOnCurve takes exactly 32 bytes');
  }
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    y = (y << 8n) | BigInt(k[i] ?? 0);
  }
  y = (y & ((1n << 255n) - 1n)) % P; // a non-canonical y (p to 2^255 - 1) is read as y - p, as the runtime does
  const y2 = (y * y) % P;
  const u = (y2 + P - 1n) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * powMod(v, P - 2n)) % P;
  return x2 === 0n || powMod(x2, (P - 1n) / 2n) === 1n; // Euler's criterion
}

const MARKER = new TextEncoder().encode('ProgramDerivedAddress');
/** The chain's MAX_SEEDS is 16 with the bump seed, so 15 of ours; MAX_SEED_LEN is 32. */
const MAX_SEEDS = 15;
const MAX_SEED_BYTES = 32;

function keyBytes(what: string, a: unknown): Uint8Array {
  const bytes = typeof a === 'string' ? base58Exact(a, 32) : null;
  if (bytes === null) {
    throw new TypeError(`${what} must be an address`);
  }
  return bytes;
}

/**
 * find_program_address: for bump 255 down to 1 (never 0: the runtime's syscall and the SDKs stop at 1, VERIFIED_FACTS
 * s.14), sha256(seeds || [bump] || program || "ProgramDerivedAddress"); the first that is not an ed25519 point. At
 * most 15 seeds of at most 32 bytes each, else a TypeError.
 */
export function findPda(seeds: readonly Uint8Array[], program: Address): { readonly address: Address; readonly bump: number } {
  const list: readonly unknown[] = Array.isArray(seeds) ? [...(seeds as readonly unknown[])] : [];
  if (!Array.isArray(seeds) || list.length > MAX_SEEDS) {
    throw new TypeError(`at most ${MAX_SEEDS} seeds`);
  }
  const copies = list.map((s: unknown) => {
    if (!(s instanceof Uint8Array)) {
      throw new TypeError(`a seed is a Uint8Array of at most ${MAX_SEED_BYTES} bytes`);
    }
    const copy = new Uint8Array(s); // copied first, then the copy's own length checked (R2 part 2, security 2)
    if (copy.length > MAX_SEED_BYTES) {
      throw new TypeError(`a seed is a Uint8Array of at most ${MAX_SEED_BYTES} bytes`);
    }
    return copy;
  });
  const id = keyBytes('the program', program);
  for (let bump = 255; bump >= 1; bump -= 1) {
    const h = createHash('sha256');
    for (const s of copies) {
      h.update(s);
    }
    h.update(Uint8Array.of(bump));
    h.update(id);
    h.update(MARKER);
    const hash = new Uint8Array(h.digest());
    if (!isOnCurve(hash)) {
      return Object.freeze({ address: base58Of(hash) as Address, bump });
    }
  }
  throw new Error('no program derived address for these seeds');
}

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/** The pump.fun bonding curve of a mint: ["bonding-curve", mint] under pump.fun. */
export function curvePda(mint: Address): Address {
  return findPda([text('bonding-curve'), keyBytes('the mint', mint)], PROGRAMS.pump).address;
}

/** The canonical pool's creator: ["pool-authority", mint] under pump.fun. */
export function poolAuthorityPda(mint: Address): Address {
  return findPda([text('pool-authority'), keyBytes('the mint', mint)], PROGRAMS.pump).address;
}

/** The canonical PumpSwap pool: ["pool", u16 LE 0, pool authority, mint, quote] under PumpSwap. */
export function canonicalPoolPda(mint: Address, quote: Address): Address {
  const authority = poolAuthorityPda(mint);
  return findPda([text('pool'), Uint8Array.of(0, 0), keyBytes('the authority', authority), keyBytes('the mint', mint), keyBytes('the quote mint', quote)], PROGRAMS.pumpswap).address;
}

/** A program's FeeConfig: ["fee_config", program] under the pump fees program. */
export function feeConfigPda(program: Address): Address {
  return findPda([text('fee_config'), keyBytes('the program', program)], PROGRAMS['pump-fees']).address;
}

// ---- The sell probe's accounts (PHASE3_DESIGN s.19.1 and s.19.3; seeds and values VERIFIED_FACTS s.18, s.14).

/** The two venues whose own PDAs the sells name. */
type SellVenue = 'pump' | 'pumpswap';

function venueProgram(p: unknown): Address {
  if (p === 'pump') {
    return PROGRAMS.pump;
  }
  if (p === 'pumpswap') {
    return PROGRAMS.pumpswap;
  }
  throw new TypeError("the venue must be 'pump' or 'pumpswap'");
}

/** An associated token account: [wallet, token program, mint] under the ATA program (a PDA wallet too). */
export function ataPda(wallet: Address, tokenProgram: Address, mint: Address): Address {
  return findPda([keyBytes('the wallet', wallet), keyBytes('the token program', tokenProgram), keyBytes('the mint', mint)], PROGRAMS.ata).address;
}

/** pump.fun's Global: ["global"] under pump.fun. */
export function pumpGlobalPda(): Address {
  return findPda([text('global')], PROGRAMS.pump).address;
}

/** PumpSwap's GlobalConfig: ["global_config"] under PumpSwap. */
export function swapGlobalConfigPda(): Address {
  return findPda([text('global_config')], PROGRAMS.pumpswap).address;
}

/** A venue's Anchor event authority: ["__event_authority"] under that venue. */
export function eventAuthorityPda(p: SellVenue): Address {
  return findPda([text('__event_authority')], venueProgram(p)).address;
}

/** A user's volume accumulator: ["user_volume_accumulator", user] under that venue (each venue has its own). */
export function userVolumeAccumulatorPda(p: SellVenue, user: Address): Address {
  const program = venueProgram(p);
  return findPda([text('user_volume_accumulator'), keyBytes('the user', user)], program).address;
}

/** A pump.fun creator's vault: ["creator-vault", creator] under pump.fun (a hyphen). */
export function creatorVaultPda(creator: Address): Address {
  return findPda([text('creator-vault'), keyBytes('the creator', creator)], PROGRAMS.pump).address;
}

/** A PumpSwap coin creator's vault authority: ["creator_vault", coin creator] under PumpSwap (an underscore). */
export function coinCreatorVaultAuthorityPda(coinCreator: Address): Address {
  return findPda([text('creator_vault'), keyBytes('the coin creator', coinCreator)], PROGRAMS.pumpswap).address;
}

/** A mint's fee sharing config: ["sharing-config", mint] under the pump fees program. */
export function sharingConfigPda(mint: Address): Address {
  return findPda([text('sharing-config'), keyBytes('the mint', mint)], PROGRAMS['pump-fees']).address;
}

/** A mint's pool_v2 account: ["pool-v2", mint] under PumpSwap. */
export function poolV2Pda(mint: Address): Address {
  return findPda([text('pool-v2'), keyBytes('the mint', mint)], PROGRAMS.pumpswap).address;
}

/** A program's ProgramData: [program] under the upgradeable BPF loader. */
export function programDataPda(program: Address): Address {
  return findPda([keyBytes('the program', program)], UPGRADEABLE_LOADER).address;
}
