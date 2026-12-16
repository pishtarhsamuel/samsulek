// Property tests of step 3f-1's PDA helpers (PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18): on random 32-byte keys each
// per-user and per-mint helper equals the independent reference (tests/unit/venues/pda-ref.ts) over its documented
// seeds and program; ataPda for any token program id. Hostile input: an argument that is not an address gives a
// TypeError, as curvePda does, and nothing else (no other error, no non-string answer); an unknown venue name is a
// TypeError. Random keys only (D13). Written before the code (D14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import {
  ataPda,
  coinCreatorVaultAuthorityPda,
  creatorVaultPda,
  curvePda,
  eventAuthorityPda,
  poolV2Pda,
  sharingConfigPda,
  userVolumeAccumulatorPda,
} from '../../../src/venues/pda.ts';
import { PROGRAM } from '../../unit/venues/layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from '../../unit/venues/pda-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'); // VERIFIED_FACTS s.18
const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
const anAddress: fc.Arbitrary<Address> = bytes32.map((b) => address(base58Of(b)));
const tokenProgram = fc.oneof(fc.constantFrom(PROGRAM.splToken, PROGRAM.token2022), anAddress);
const ref = (seeds: readonly Uint8Array[], program: Address): Address => refFindPda(seeds, program).address;
const k = keyBytesOf;

/** Anything that is not a 32-byte base58 address: other strings, base58 of other lengths, non-strings. */
const notAnAddress: fc.Arbitrary<unknown> = fc
  .oneof(
    fc.string({ maxLength: 60 }),
    fc.uint8Array({ maxLength: 64 }).filter((b) => b.length !== 32).map((b) => base58Of(b)),
    fc.integer(),
    fc.constant(undefined),
    fc.constant(null),
    fc.uint8Array({ minLength: 32, maxLength: 32 }),
    fc.constant({}),
    fc.bigInt(),
  )
  .filter((v) => typeof v !== 'string' || base58Exact(v, 32) === null);

/** The TypeError the existing helpers give, or the failure that names what came instead. */
function assertTypeError(what: string, f: () => unknown): void {
  let got: unknown;
  try {
    got = f();
  } catch (e) {
    assert.ok(e instanceof TypeError, `${what}: a TypeError, not ${e instanceof Error ? e.name : typeof e}`);
    return;
  }
  assert.fail(`${what}: no TypeError, returned ${String(got)}`);
}

describe('the per-user and per-mint helpers equal the reference on random keys', () => {
  it('userVolumeAccumulatorPda (both venues), creatorVaultPda, coinCreatorVaultAuthorityPda, sharingConfigPda, poolV2Pda', () => {
    fc.assert(
      fc.property(anAddress, (a) => {
        assert.equal(userVolumeAccumulatorPda('pump', a), ref([utf8('user_volume_accumulator'), k(a)], PROGRAM.pump));
        assert.equal(userVolumeAccumulatorPda('pumpswap', a), ref([utf8('user_volume_accumulator'), k(a)], PROGRAM.pumpswap));
        assert.equal(creatorVaultPda(a), ref([utf8('creator-vault'), k(a)], PROGRAM.pump));
        assert.equal(coinCreatorVaultAuthorityPda(a), ref([utf8('creator_vault'), k(a)], PROGRAM.pumpswap));
        assert.equal(sharingConfigPda(a), ref([utf8('sharing-config'), k(a)], PROGRAM.pumpFees));
        assert.equal(poolV2Pda(a), ref([utf8('pool-v2'), k(a)], PROGRAM.pumpswap));
      }),
      { numRuns: 200 },
    );
  });

  it('ataPda(wallet, program, mint) = [wallet, program, mint] under the ATA program, for any token program id', () => {
    fc.assert(
      fc.property(anAddress, tokenProgram, anAddress, (wallet, program, mint) => {
        assert.equal(ataPda(wallet, program, mint), ref([k(wallet), k(program), k(mint)], ATA_PROGRAM));
      }),
      { numRuns: 300 },
    );
  });
});

describe('hostile input: a TypeError, as curvePda gives, and nothing else', () => {
  it('curvePda (the rule) and every address argument of every new helper, for anything that is not an address', () => {
    fc.assert(
      fc.property(notAnAddress, anAddress, (bad, ok) => {
        const b = bad as Address;
        assertTypeError('curvePda(bad)', () => curvePda(b));
        assertTypeError('ataPda(bad, program, mint)', () => ataPda(b, PROGRAM.splToken, ok));
        assertTypeError('ataPda(wallet, bad, mint)', () => ataPda(ok, b, ok));
        assertTypeError('ataPda(wallet, program, bad)', () => ataPda(ok, PROGRAM.token2022, b));
        assertTypeError("userVolumeAccumulatorPda('pump', bad)", () => userVolumeAccumulatorPda('pump', b));
        assertTypeError("userVolumeAccumulatorPda('pumpswap', bad)", () => userVolumeAccumulatorPda('pumpswap', b));
        assertTypeError('creatorVaultPda(bad)', () => creatorVaultPda(b));
        assertTypeError('coinCreatorVaultAuthorityPda(bad)', () => coinCreatorVaultAuthorityPda(b));
        assertTypeError('sharingConfigPda(bad)', () => sharingConfigPda(b));
        assertTypeError('poolV2Pda(bad)', () => poolV2Pda(b));
      }),
      { numRuns: 300 },
    );
  });

  it("a venue name other than 'pump' or 'pumpswap' is a TypeError (eventAuthorityPda, userVolumeAccumulatorPda)", () => {
    const venue = fc.oneof(fc.string({ maxLength: 12 }), fc.integer(), fc.constant(undefined), fc.constant(null)).filter((v) => v !== 'pump' && v !== 'pumpswap');
    fc.assert(
      fc.property(venue, anAddress, (v, ok) => {
        assertTypeError(`eventAuthorityPda(${String(v)})`, () => eventAuthorityPda(v as 'pump'));
        assertTypeError(`userVolumeAccumulatorPda(${String(v)}, user)`, () => userVolumeAccumulatorPda(v as 'pump', ok));
      }),
      { numRuns: 300 },
    );
  });
});
