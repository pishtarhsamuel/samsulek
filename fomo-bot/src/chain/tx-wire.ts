// A transaction's own signature, and whether it names a key, read from its bytes (PHASE3_DESIGN s.24.39). A block note
// carries the whole transaction and no signature beside it. Version 1 (SIMD-0385; VERIFIED_FACTS s.11, U18) has its
// signatures at the end with no count before them, so the message is walked and must end exactly where they begin:
// nothing else shows that they were taken from the right place. Legacy and version 0 have them first.
// No signature is verified here: a node can lie. The audit (D24) finds only what it kept back, not what it made up (C192). Pure.
import { base58Of } from '../core/encode.ts';
import { signature, type Signature } from '../core/solana.ts';

export type WireVersion = 'legacy' | 0 | 1;

export interface WireTx {
  /** The first signature: the transaction's id. */
  readonly signature: Signature;
  /** Whether the wanted key is among the keys in the bytes; those of a lookup table are not there. */
  readonly names: boolean;
}

const SIG = 64;
const KEY = 32;
/** The first byte of a version 1 transaction, and the message prefix of version 0. */
const V1_FIRST = 0x81;
const V0_PREFIX = 0x80;
/** SIMD-0385: where version 1's fixed part ends, and its limits. */
const V1_FIXED = 42;
const V1_MAX = Object.freeze({ signatures: 12, keys: 64, instructions: 64 });
/** The config bits known: the price takes bits 0 and 1 together; 2, 3 and 4 are one value each. Each bit is 4 bytes. */
const V1_MASK_MAX = 31;
const V1_PRICE = 3;

/**
 * Whether the first bytes say this version: a signature count of 1 to 127, then the message's prefix,
 * legacy (below 0x80) or 0 (exactly 0x80). A version 1 transaction (0x81 first) is neither.
 */
export function versionHolds(bytes: Uint8Array, version: 'legacy' | 0): boolean {
  const first = bytes[0] ?? 0;
  if (!(first >= 1 && first < V0_PREFIX)) {
    return false;
  }
  const prefix = bytes[1 + first * SIG];
  if (prefix === undefined) {
    return false;
  }
  return prefix === V0_PREFIX ? version === 0 : prefix < V0_PREFIX && version === 'legacy';
}

/** The keys from `from` on, `count` of them; the caller checked that they are all there. */
function namesKey(b: Uint8Array, from: number, count: number, wanted: Uint8Array): boolean {
  for (let k = 0; k < count; k += 1) {
    const at = from + k * KEY;
    if (wanted.every((v, i) => b[at + i] === v)) {
      return true;
    }
  }
  return false;
}

const found = (b: Uint8Array, sigAt: number, keysAt: number, keys: number, wanted: Uint8Array): WireTx =>
  Object.freeze({ signature: signature(base58Of(b.subarray(sigAt, sigAt + SIG))), names: namesKey(b, keysAt, keys, wanted) });

function readV1(b: Uint8Array, wanted: Uint8Array): WireTx | null {
  if (b.length < V1_FIXED || b[0] !== V1_FIRST) {
    return null;
  }
  const at = (i: number): number => b[i] as number; // below: only where the length was checked
  const [signatures, instructions, keys] = [at(1), at(40), at(41)];
  const mask = at(4) + at(5) * 2 ** 8 + at(6) * 2 ** 16 + at(7) * 2 ** 24;
  const price = mask & V1_PRICE;
  if (signatures < 1 || signatures > V1_MAX.signatures || keys < signatures || keys > V1_MAX.keys || instructions > V1_MAX.instructions || mask > V1_MASK_MAX || (price !== 0 && price !== V1_PRICE)) {
    return null;
  }
  let values = 0;
  for (let bits = mask; bits > 0; bits >>= 1) {
    values += bits & 1;
  }
  const heads = V1_FIXED + keys * KEY + values * 4;
  let end = heads + instructions * 4;
  if (end > b.length) {
    return null;
  }
  for (let head = heads; head < heads + instructions * 4; head += 4) {
    end += at(head + 1) + at(head + 2) + at(head + 3) * 2 ** 8; // the accounts' indexes, then the data
  }
  return end === b.length - signatures * SIG ? found(b, end, V1_FIXED, keys, wanted) : null;
}

function readOld(b: Uint8Array, version: 'legacy' | 0, wanted: Uint8Array): WireTx | null {
  if (!versionHolds(b, version)) {
    return null;
  }
  const count = 1 + (b[0] as number) * SIG + (version === 0 ? 1 : 0) + 3; // the signatures, the prefix, the header
  const keys = b[count] ?? 0;
  // below 0x80 the count is one byte, and 1,232 bytes hold no 128 keys
  return keys >= 1 && keys < 0x80 && count + 1 + keys * KEY <= b.length ? found(b, 1, count + 1, keys, wanted) : null;
}

/** Null when the bytes are not a whole transaction of this version, as far as they have to be read. */
export function readWire(bytes: Uint8Array, version: WireVersion, wanted: Uint8Array): WireTx | null {
  return version === 1 ? readV1(bytes, wanted) : readOld(bytes, version, wanted);
}
