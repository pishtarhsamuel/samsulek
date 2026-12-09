// A stand-in for node:crypto's createHash, swapped into venues/pda.ts ONLY, ONLY by tests/unit/venues/pda-bumps.test.ts
// (a module resolve hook in that test's own process). It lets the test choose which bumps give an off-curve candidate,
// which no real hash can do, so findPda's bump order (255 down to 1), its "never bump 0" rule and its "no bump found:
// Error" rule (the contract, CHANGED 2026-12-08; VERIFIED_FACTS s.14 "PDA rules in the runtime") can be tested.
// The digest is 32 bytes encoding y = 1 (on the curve, x = 0) or y = 2 (off the curve, s.14 "Off-curve vectors").
// Each digest records the bump it was asked for: the byte 54 from the end (seeds || bump || program 32 ||
// "ProgramDerivedAddress" 21). No code is made from text; nothing here reaches src/ outside that one test.
import { Buffer } from 'node:buffer';

const MARKER = 'ProgramDerivedAddress';

export const control = {
  /** Bumps whose candidate is OFF the curve; every other bump's candidate is on it. */
  offCurve: new Set<number>(),
  /** The bump of every digest taken, in order. */
  seen: [] as number[],
  /** A digest whose input did not end with 32 bytes and the marker (counted, so the test can fail clearly). */
  malformed: 0,
};

export function reset(offCurve: readonly number[]): void {
  control.offCurve = new Set(offCurve);
  control.seen = [];
  control.malformed = 0;
}

interface FakeHash {
  update(data: string | Uint8Array, encoding?: BufferEncoding): FakeHash;
  digest(encoding?: BufferEncoding): Buffer | string;
}

export function createHash(algorithm: string): FakeHash {
  if (algorithm.toLowerCase() !== 'sha256') {
    throw new Error(`the fake hash is sha256 only, not ${algorithm}`);
  }
  const parts: Buffer[] = [];
  const hash: FakeHash = {
    update(data, encoding) {
      parts.push(typeof data === 'string' ? Buffer.from(data, encoding ?? 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      return hash;
    },
    digest(encoding) {
      const all = Buffer.concat(parts);
      if (all.length < 54 || all.subarray(all.length - MARKER.length).toString('latin1') !== MARKER) {
        control.malformed += 1;
      }
      const bump = all[all.length - 54] ?? -1;
      control.seen.push(bump);
      const out = Buffer.alloc(32);
      out[0] = control.offCurve.has(bump) ? 2 : 1;
      return encoding === undefined ? out : out.toString(encoding);
    },
  };
  return hash;
}
