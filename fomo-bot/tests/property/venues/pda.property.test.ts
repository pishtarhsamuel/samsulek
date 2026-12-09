// Property tests of venues/pda.ts (PHASE3_DESIGN s.16.2; the contract as CHANGED 2026-12-08 to the runtime's rules,
// VERIFIED_FACTS s.14): isOnCurve equals the test's reference (tests/unit/venues/pda-ref.ts, itself checked against
// s.14's vectors and, in scratch, Go's ed25519 decoder) on random encodings, ignores the sign bit, and reads y mod p;
// findPda and the named PDAs equal the reference on random seeds, mints and programs (so every bump above the one
// returned is on the curve and the one returned is off); bad inputs are TypeErrors. Written before the code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import { canonicalPoolPda, curvePda, feeConfigPda, findPda, isOnCurve, poolAuthorityPda, programDataPda } from '../../../src/venues/pda.ts';
import { PROGRAM } from '../../unit/venues/layouts.ts';
import { P, encodeY, keyBytesOf, refCandidate, refFindPda, refOnCurve, utf8, yBits } from '../../unit/venues/pda-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
const anAddress: fc.Arbitrary<Address> = bytes32.map((b) => address(base58Of(b)));
const program = fc.oneof(fc.constantFrom(PROGRAM.pump, PROGRAM.pumpswap, PROGRAM.pumpFees, PROGRAM.loader, PROGRAM.splToken), anAddress);
const seeds = fc.array(fc.uint8Array({ maxLength: 32 }), { maxLength: 15 });

describe('isOnCurve (the runtime rule)', () => {
  it('equals the reference on random 32-byte encodings', () => {
    fc.assert(
      fc.property(bytes32, (k) => {
        assert.equal(isOnCurve(k), refOnCurve(k));
      }),
    );
  });

  it('ignores the sign bit (bit 255)', () => {
    fc.assert(
      fc.property(bytes32, (k) => {
        const flipped = k.slice();
        flipped[31] = (flipped[31] as number) ^ 0x80;
        assert.equal(isOnCurve(flipped), isOnCurve(k));
      }),
    );
  });

  it('reads y mod p: every encoding from p to 2^255 - 1 equals the encoding of y - p', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: P, max: (1n << 255n) - 1n }), fc.boolean(), (y, sign) => {
        assert.equal(isOnCurve(encodeY(y, sign)), isOnCurve(encodeY(y - P)));
      }),
      { numRuns: 200 },
    );
  });

  it('a sha256 candidate is judged as the reference judges it (the shape findPda feeds it)', () => {
    fc.assert(
      fc.property(seeds, fc.integer({ min: 0, max: 255 }), program, (s, bump, prog) => {
        const c = refCandidate(s, bump, prog);
        assert.equal(isOnCurve(c), refOnCurve(c));
        assert.ok(yBits(c) < 1n << 255n);
      }),
    );
  });

  it('any length other than 32 is a TypeError', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }).filter((n) => n !== 32),
        (n) => {
          assert.throws(() => isOnCurve(new Uint8Array(n)), TypeError);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('findPda and the named PDAs', () => {
  it('findPda equals the reference (address and bump) on random seeds (0..15 of 0..32 bytes) and programs', () => {
    fc.assert(
      fc.property(seeds, program, (s, prog) => {
        assert.deepEqual(findPda(s, prog), refFindPda(s, prog));
      }),
    );
  });

  it('16 or more seeds, or any seed over 32 bytes, is a TypeError', () => {
    fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 32 }), { minLength: 16, maxLength: 40 }), program, (s, prog) => {
        assert.throws(() => findPda(s, prog), TypeError);
      }),
      { numRuns: 200 },
    );
    fc.assert(
      fc.property(seeds, fc.integer({ min: 33, max: 200 }), fc.nat(), program, (s, longLen, at, prog) => {
        const withLong = [...s];
        withLong.splice(at % (s.length + 1), 0, new Uint8Array(longLen));
        fc.pre(withLong.length <= 15);
        assert.throws(() => findPda(withLong, prog), TypeError);
      }),
      { numRuns: 200 },
    );
  });

  it('the named PDAs equal the reference over their documented seeds, for random mints, quotes and programs', () => {
    fc.assert(
      fc.property(anAddress, anAddress, (mint, quote) => {
        const authority = refFindPda([utf8('pool-authority'), keyBytesOf(mint)], PROGRAM.pump).address;
        assert.equal(curvePda(mint), refFindPda([utf8('bonding-curve'), keyBytesOf(mint)], PROGRAM.pump).address);
        assert.equal(poolAuthorityPda(mint), authority);
        assert.equal(
          canonicalPoolPda(mint, quote),
          refFindPda([utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(authority), keyBytesOf(mint), keyBytesOf(quote)], PROGRAM.pumpswap).address,
        );
        assert.equal(feeConfigPda(mint), refFindPda([utf8('fee_config'), keyBytesOf(mint)], PROGRAM.pumpFees).address);
        assert.equal(programDataPda(mint), refFindPda([keyBytesOf(mint)], PROGRAM.loader).address);
      }),
      { numRuns: 300 },
    );
  });
});

