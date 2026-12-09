// A test-only reference for venues/pda.ts (PHASE3_DESIGN s.16.2; the contract as CHANGED 2026-12-08 to the runtime's
// rules, VERIFIED_FACTS s.14 "PDA rules in the runtime" and "The runtime's on-curve rule is laxer than RFC 8032"),
// written by the test-engineer from that text without reading pda.ts. It imports node:crypto's sha256 and the core
// base58 helpers only. The tests check it against s.14's recorded addresses and bumps (outside data), so a mistake here
// shows up as a failure of the reference itself, not as a silent pass. In scratch (not in git) its on-curve rule was
// also compared with Go 1.25.1's crypto/ed25519 public-key decoding on 21,238 encodings: 0 differences.
import { createHash } from 'node:crypto';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';

/** p = 2^255 - 19. */
export const P = (1n << 255n) - 19n;
const mod = (a: bigint): bigint => ((a % P) + P) % P;

export function powMod(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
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

/** d = -121665 / 121666 mod p. */
export const D = mod(-121_665n * powMod(121_666n, P - 2n));

/** The 32-byte encoding of y (little-endian), with the sign bit (bit 255) set when asked. */
export function encodeY(y: bigint, sign = false): Uint8Array {
  const out = new Uint8Array(32);
  let v = y;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (sign) {
    out[31] = (out[31] as number) | 0x80;
  }
  return out;
}

/** The 255 low bits of the encoding, as a number (not reduced). */
export function yBits(key: Uint8Array): bigint {
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    y = (y << 8n) | BigInt(key[i] as number);
  }
  return y & ((1n << 255n) - 1n);
}

/** Whether (y^2 - 1) / (d y^2 + 1) is a square mod p (0 counts), by Euler's criterion. */
export function isSquareRatio(y: bigint): boolean {
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n); // never 0: -1/d is not a square mod p
  const x2 = mod(u * powMod(v, P - 2n));
  return x2 === 0n || powMod(x2, (P - 1n) / 2n) === 1n;
}

/** The runtime's rule (curve25519-dalek decompress): y = the 255 low bits mod p; the sign bit never matters. */
export function refOnCurve(key: Uint8Array): boolean {
  return isSquareRatio(mod(yBits(key)));
}

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export function keyBytesOf(a: string): Uint8Array {
  const b = base58Exact(a, 32);
  if (b === null) {
    throw new TypeError('not an address');
  }
  return b;
}

/** sha256(seeds || [bump] || program || "ProgramDerivedAddress"): the candidate at one bump (on the curve or not). */
export function refCandidate(seeds: readonly Uint8Array[], bump: number, program: string): Uint8Array {
  const h = createHash('sha256');
  for (const s of seeds) {
    h.update(s);
  }
  h.update(Uint8Array.of(bump));
  h.update(keyBytesOf(program));
  h.update(utf8('ProgramDerivedAddress'));
  return new Uint8Array(h.digest());
}

/** The first off-curve candidate from bump 255 down to 1 (never 0). */
export function refFindPda(seeds: readonly Uint8Array[], program: string): { address: Address; bump: number } {
  for (let bump = 255; bump >= 1; bump -= 1) {
    const c = refCandidate(seeds, bump, program);
    if (!refOnCurve(c)) {
      return { address: address(base58Of(c)), bump };
    }
  }
  throw new Error('no bump from 255 to 1 gives an off-curve address');
}
