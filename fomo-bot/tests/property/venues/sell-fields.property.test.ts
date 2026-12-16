// Property tests of step 3f-1's new decoder fields (PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18): any 256 bytes in a
// buyback list's range (643..899 in the PumpSwap GlobalConfig, 741..997 in pump.fun's Global) decode without a throw
// to exactly the non-zero 32-byte slots, in order, frozen, the protocol list untouched; any value of the pool's byte 244
// gives cashback false (0), true (1) or the whole pool null (2..255), never a throw, at any pool length. Synthetic bytes
// only (D13). fast-check prints the seed and the shrunk case on failure. Written before the code (D14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of } from '../../../src/core/encode.ts';
import { decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import { PROGRAM, buildPumpGlobal, buildSwapGlobalConfig, buildSwapPool, expectPumpGlobal, expectSwapGlobalConfig, expectSwapPool, isDeepFrozen, isZero, show, withByte, withBytes } from '../../unit/venues/layouts.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

/** A 32-byte slot: zero, one non-zero byte anywhere, or random bytes. */
const slot: fc.Arbitrary<Uint8Array> = fc.oneof(
  fc.constant(new Uint8Array(32)),
  fc.tuple(fc.integer({ min: 0, max: 31 }), fc.integer({ min: 1, max: 255 })).map(([at, v]) => {
    const k = new Uint8Array(32);
    k[at] = v;
    return k;
  }),
  fc.uint8Array({ minLength: 32, maxLength: 32 }),
);
const list = fc.array(slot, { minLength: 8, maxLength: 8 });
const joined = (slots: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(32 * slots.length);
  slots.forEach((s, i) => out.set(s, 32 * i));
  return out;
};
const expected = (slots: readonly Uint8Array[]): string[] => slots.filter((s) => !isZero(s)).map((s) => base58Of(s));

/** Runs a decoder, turning a throw into a failure that names it. */
function noThrow<T>(what: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    assert.fail(`${what} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}

describe('buyback lists: any 256 bytes in the range read back as the non-zero slots, in order', () => {
  it('SwapGlobalConfig.buybackRecipients over bytes 643..899', () => {
    fc.assert(
      fc.property(list, (slots) => {
        const g = noThrow('decodeSwapGlobalConfig', () => decodeSwapGlobalConfig(PROGRAM.pumpswap, withBytes(buildSwapGlobalConfig(), 643, joined(slots))));
        assert.ok(g !== null && g !== 'newer', `decoded: ${show(g)}`);
        assert.deepEqual(g.buybackRecipients, expected(slots));
        assert.ok(g.buybackRecipients.length <= 8);
        assert.deepEqual(g.protocolFeeRecipients, (expectSwapGlobalConfig() as { protocolFeeRecipients: unknown }).protocolFeeRecipients, 'the protocol list is untouched');
        assert.ok(isDeepFrozen(g) && Object.isFrozen(g.buybackRecipients));
      }),
    );
  });

  it('PumpGlobal.buybackRecipients over bytes 741..997', () => {
    fc.assert(
      fc.property(list, (slots) => {
        const g = noThrow('decodePumpGlobal', () => decodePumpGlobal(PROGRAM.pump, withBytes(buildPumpGlobal(), 741, joined(slots))));
        assert.ok(g !== null && g !== 'newer', `decoded: ${show(g)}`);
        assert.deepEqual(g.buybackRecipients, expected(slots));
        assert.ok(g.buybackRecipients.length <= 8);
        assert.deepEqual(g.feeRecipients, (expectPumpGlobal() as { feeRecipients: unknown }).feeRecipients, 'the fee recipient list is untouched');
        assert.ok(isDeepFrozen(g) && Object.isFrozen(g.buybackRecipients));
      }),
    );
  });

  it('the bytes around each range (the bool before at 0 or 1, any u64 after) never change the list', () => {
    fc.assert(
      fc.property(list, fc.constantFrom(0, 1), fc.uint8Array({ minLength: 8, maxLength: 8 }), (slots, flag, after) => {
        const swap = withBytes(withByte(withBytes(buildSwapGlobalConfig(), 643, joined(slots)), 642, flag), 899, after);
        const pump = withBytes(withByte(withBytes(buildPumpGlobal(), 741, joined(slots)), 740, flag), 997, after);
        const g = noThrow('decodeSwapGlobalConfig', () => decodeSwapGlobalConfig(PROGRAM.pumpswap, swap));
        const p = noThrow('decodePumpGlobal', () => decodePumpGlobal(PROGRAM.pump, pump));
        assert.ok(g !== null && g !== 'newer' && p !== null && p !== 'newer');
        assert.deepEqual(g.buybackRecipients, expected(slots));
        assert.deepEqual(p.buybackRecipients, expected(slots));
      }),
      { numRuns: 300 },
    );
  });
});

describe('SwapPool.cashback: any value at byte 244, any pool length', () => {
  it('0 reads false, 1 reads true (all else as the contract maps it), 2..255 make the pool null; never a throw', () => {
    fc.assert(
      fc.property(fc.integer({ min: 287, max: 301 }), fc.integer({ min: 0, max: 255 }), fc.constantFrom(0, 1), (len, v, mayhem) => {
        const p = noThrow('decodeSwapPool', () => decodeSwapPool(PROGRAM.pumpswap, withByte(buildSwapPool(len, { mayhem }), 244, v)));
        if (v >= 2) {
          assert.equal(p, null, `byte 244 = ${v}`);
          return;
        }
        assert.deepEqual(p, { ...expectSwapPool(len, { mayhem }), cashback: v === 1 });
      }),
    );
  });
});
