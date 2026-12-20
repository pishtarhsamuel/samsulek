// Byte reading for the venue account decoders (PHASE3_DESIGN s.16.2; layouts VERIFIED_FACTS s.13): little-endian
// integers, strict bools, 32-byte keys. Pure. A decoder copies the account bytes once (`accountBytes`), so nothing a
// caller hands in can answer one thing to a check and another to a read, then checks lengths before any read: every
// reader here assumes its bytes are inside the data.
import { base58Of } from '../core/encode.ts';
import type { Address } from '../core/solana.ts';

/** A decoded account: the value, 'newer' (a layout we do not know: fail closed, s.5.4) or null (malformed, or not this account). */
export type Decoded<T> = T | 'newer' | null;

/**
 * A frozen-shape copy of the account bytes, or null when they are not a Uint8Array or cannot be copied (a detached or
 * out-of-bounds view, a Proxy of a Uint8Array: review R2 part 2, security 1). Never throws: the `instanceof` check is
 * inside the `try` too, as a Proxy's getPrototypeOf trap can throw (review R2 part 4, security 1). `ArrayBuffer.isView`
 * first: a Proxy, or an object made from Uint8Array.prototype, has no view slot, so one whose traps supply their own
 * iterator or length is refused, not copied from what it chose to show (review R3, security 2).
 */
export function accountBytes(data: unknown): Uint8Array | null {
  try {
    return ArrayBuffer.isView(data) && data instanceof Uint8Array ? new Uint8Array(data) : null;
  } catch {
    return null;
  }
}

/** The 8-byte Anchor discriminator from its hex text (a constant of each decoder). */
export function discriminatorOf(hex: string): Uint8Array {
  if (!/^[0-9a-f]{16}$/.test(hex)) {
    throw new TypeError('a discriminator is 16 lowercase hex digits');
  }
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
}

/** The data starts with the discriminator (and so is at least 8 bytes long). */
export function startsWith(d: Uint8Array, disc: Uint8Array): boolean {
  if (d.length < disc.length) {
    return false;
  }
  for (let i = 0; i < disc.length; i += 1) {
    if (d[i] !== disc[i]) {
      return false;
    }
  }
  return true;
}

const at = (d: Uint8Array, i: number): number => d[i] ?? 0; // in range by the decoder's length check

export function u8(d: Uint8Array, i: number): number {
  return at(d, i);
}

export function u16(d: Uint8Array, i: number): number {
  return at(d, i) | (at(d, i + 1) << 8);
}

export function u32(d: Uint8Array, i: number): number {
  return (at(d, i) | (at(d, i + 1) << 8) | (at(d, i + 2) << 16)) + at(d, i + 3) * 0x1000000;
}

export function u64(d: Uint8Array, i: number): bigint {
  let v = 0n;
  for (let k = 7; k >= 0; k -= 1) {
    v = (v << 8n) | BigInt(at(d, i + k));
  }
  return v;
}

export function u128(d: Uint8Array, i: number): bigint {
  return (u64(d, i + 8) << 64n) | u64(d, i);
}

/** A signed 128-bit integer, two's complement, little-endian: -2^127 to 2^127 - 1. */
export function i128(d: Uint8Array, i: number): bigint {
  const v = u128(d, i);
  return v >= 1n << 127n ? v - (1n << 128n) : v;
}

/** Borsh is strict: 0 is false, 1 is true, anything else is no bool (the decoder returns null). */
export function bool(d: Uint8Array, i: number): boolean | null {
  const b = at(d, i);
  return b === 0 ? false : b === 1 ? true : null;
}

/** Every listed byte is a bool (0 or 1), the fields a decoder returns and those it skips alike. */
export function boolsOk(d: Uint8Array, offsets: readonly number[]): boolean {
  return offsets.every((i) => bool(d, i) !== null);
}

/** The bytes from `from` to `to` (exclusive) are all 0. */
export function zeroFrom(d: Uint8Array, from: number, to: number = d.length): boolean {
  for (let i = from; i < to; i += 1) {
    if (at(d, i) !== 0) {
      return false;
    }
  }
  return true;
}

/** A 32-byte key as its base58 address (canonical for exactly 32 bytes). */
export function key(d: Uint8Array, i: number): Address {
  return base58Of(d.subarray(i, i + 32)) as Address;
}

/** A 32-byte key, or null for the zero key (s.16.2: "a zero key reads as null"). */
export function keyOrNull(d: Uint8Array, i: number): Address | null {
  return zeroFrom(d, i, i + 32) ? null : key(d, i);
}

/** A bps field stored as a u64: at most 10,000 (100%), else null (a field out of range). */
export function bpsField(d: Uint8Array, i: number): number | null {
  const v = u64(d, i);
  return v <= 10_000n ? Number(v) : null;
}
