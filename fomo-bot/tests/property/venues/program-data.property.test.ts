// Property tests of venues/program-data.ts, step 3e-2 (PHASE3_DESIGN s.18.3's decodeProgramData rule; VERIFIED_FACTS
// s.14 and s.17). Written from the design text before the code exists (D14). (1) Every 45-byte account with the tag u32
// 3 and an Option tag 0 or 1, under the loader, with `space` at least 45, decodes to the u64 little-endian at 4..12
// (layout above 2^63 - 1, program-data.test.ts R2) and the authority by the tag byte alone, whatever the 32 bytes after
// it; (2) on random bytes, random owners and random spaces the decoder agrees with the reference written here (the rule
// of s.18.3 in order), never throws, and returns a frozen result of the contract's shape with no address. fast-check
// prints the seed and the shrunk case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Account } from '../../../src/chain/decode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import { decodeProgramData, type ProgramDataParse } from '../../../src/venues/program-data.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const LOADER_TEXT = 'BPFLoaderUpgradeab1e11111111111111111111111';
const I63_MAX = (1n << 63n) - 1n;

const account = (data: Uint8Array, owner: string, space: unknown): Account =>
  Object.freeze({ lamports: 1n as Lamports, owner: owner as Address, executable: false, rentEpoch: 0n, space: space as number, data });

/** s.18.3's rule in order (readings R1 and R2 of program-data.test.ts). */
function refProgramData(d: Uint8Array, owner: string, space: unknown): ProgramDataParse {
  if (owner !== LOADER_TEXT) {
    return { ok: false, why: 'owner' };
  }
  if (d.length !== 45 || typeof space !== 'number' || !Number.isSafeInteger(space) || space < 45) {
    return { ok: false, why: 'layout' };
  }
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  if (view.getUint32(0, true) !== 3 || (d[12] !== 0 && d[12] !== 1)) {
    return { ok: false, why: 'layout' };
  }
  const slot = view.getBigUint64(4, true);
  if (slot > I63_MAX) {
    return { ok: false, why: 'layout' };
  }
  return { ok: true, slot: slot as Slot, authority: d[12] === 0 ? 'none' : 'set' };
}

function decode(a: Account): ProgramDataParse {
  let r: ProgramDataParse | undefined;
  assert.doesNotThrow(() => {
    r = decodeProgramData(a);
  });
  assert.ok(r !== undefined && Object.isFrozen(r));
  assert.deepEqual(Object.keys(r).sort(), r.ok ? ['authority', 'ok', 'slot'] : ['ok', 'why']);
  assert.doesNotThrow(() => assertNoAddress(r, [], 'program-data'));
  return r;
}

describe('decodeProgramData: the slot little-endian, the authority by its tag byte (s.18.3)', () => {
  it('a 45-byte account, tag 3, Option tag 0 or 1, any slot and any body', () => {
    let passes = 0;
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), fc.constantFrom(0, 1), fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.integer({ min: 45, max: 10_485_760 }), (slot, option, body, space) => {
        const d = new Uint8Array(45);
        const view = new DataView(d.buffer);
        view.setUint32(0, 3, true);
        view.setBigUint64(4, slot, true);
        d[12] = option;
        d.set(body, 13);
        const r = decode(account(d, LOADER_TEXT, space));
        if (slot <= I63_MAX) {
          passes += 1;
          assert.deepEqual(r, { ok: true, slot, authority: option === 0 ? 'none' : 'set' });
        } else {
          assert.deepEqual(r, { ok: false, why: 'layout' });
        }
      }),
    );
    assert.ok(passes >= 300, `the pass path: ${passes}`);
  });

  it('random bytes, owners and spaces: the reference, never a throw', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.uint8Array({ minLength: 45, maxLength: 45 }), fc.uint8Array({ maxLength: 100 })),
        fc.boolean(),
        fc.constantFrom(LOADER_TEXT, PROGRAMS.system, PROGRAMS.pump, PROGRAMS['spl-token']),
        fc.oneof(fc.integer({ min: -2, max: 20_000_000 }), fc.constantFrom<unknown>(45, '45', Number.NaN, 45n, 45.5, Number.POSITIVE_INFINITY, null)),
        fc.constantFrom(0, 1, 2, 255),
        (raw, tag3, owner, space, option) => {
          const d = raw.slice();
          if (tag3 && d.length >= 13) {
            d.set([3, 0, 0, 0], 0);
            d[12] = option;
          }
          const r = decode(account(d, owner, space));
          assert.deepEqual(r, refProgramData(d, owner, space));
        },
      ),
    );
  });
});
