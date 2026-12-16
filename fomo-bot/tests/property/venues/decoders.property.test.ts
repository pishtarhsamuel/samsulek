// Property tests of the 3c-2 decoders (PHASE3_DESIGN s.16.2; the contract's "no throw on any account bytes: the value,
// 'newer' or null", "every decoded object frozen, arrays too"): decodeCurve, decodePumpGlobal, decodeFeeConfig,
// decodeSwapPool, decodeSwapGlobalConfig, decodeMintBase and decodeTokenAccountBase. Never a throw on random bytes of
// 0 to 5,000 B under any owner, nor with the right discriminator at lengths near each layout, nor on a valid account
// with one byte changed; every answer null, 'newer' (never for spl.ts) or deeply frozen. Every field read back from
// random values (round trips through tests/unit/venues/layouts.ts), the i128 over its whole range, every strict bool,
// every tail rule and the wrong owner, on random cases. fast-check prints the seed and the shrunk case on failure.
// Written before the code, without reading it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Address } from '../../../src/core/solana.ts';
import { decodeFeeConfig } from '../../../src/venues/fee-config.ts';
import { decodeCurve, decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import { decodeMintBase, decodeTokenAccountBase } from '../../../src/venues/spl.ts';
import {
  CURVE_BOOLS,
  GLOBAL_BOOLS,
  GLOBAL_CONFIG_BOOLS,
  I128_MAX,
  I128_MIN,
  I63_MAX,
  POOL_BOOLS,
  PROGRAM,
  U64_MAX,
  buildCurve,
  buildFeeConfig,
  buildMint,
  buildPumpGlobal,
  buildSwapGlobalConfig,
  buildSwapPool,
  buildTokenAccount,
  curveLayoutOf,
  discBytes,
  expectCurve,
  expectFeeConfig,
  expectPumpGlobal,
  expectSwapGlobalConfig,
  expectSwapPool,
  expectTokenAccount,
  feeConfigEnd,
  isAllowedAnswer,
  isZero,
  keyOf,
  show,
  withByte,
  type CurveFields,
  type DiscName,
  type GlobalConfigFields,
  type GlobalFields,
  type Key,
  type PoolFields,
  type Tier,
  type TokenAccountFields,
} from '../../unit/venues/layouts.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

type Decode = (owner: Address, data: Uint8Array) => unknown;
interface Decoder {
  readonly name: string;
  readonly decode: Decode;
  readonly owners: readonly Address[];
  readonly disc: DiscName | null;
  readonly sizes: readonly number[];
  readonly mayBeNewer: boolean;
  /** The shortest length that can decode: anything shorter is null. */
  readonly min: number;
}
const DECODERS: readonly Decoder[] = [
  { name: 'decodeCurve', decode: decodeCurve, owners: [PROGRAM.pump], disc: 'curve', sizes: [149, 150, 151, 165, 166, 167, 205, 206, 207], mayBeNewer: true, min: 150 },
  { name: 'decodePumpGlobal', decode: decodePumpGlobal, owners: [PROGRAM.pump], disc: 'global', sizes: [1_096, 1_103, 1_104, 1_105], mayBeNewer: true, min: 1_104 },
  { name: 'decodeFeeConfig', decode: decodeFeeConfig, owners: [PROGRAM.pumpFees], disc: 'feeConfig', sizes: [177, 2_097, 4_096, 4_097, 4_098], mayBeNewer: true, min: 4_097 },
  { name: 'decodeSwapPool', decode: decodeSwapPool, owners: [PROGRAM.pumpswap], disc: 'pool', sizes: [286, 287, 288, 300, 301, 302], mayBeNewer: true, min: 287 },
  { name: 'decodeSwapGlobalConfig', decode: decodeSwapGlobalConfig, owners: [PROGRAM.pumpswap], disc: 'globalConfig', sizes: [948, 949, 950], mayBeNewer: true, min: 949 },
  { name: 'decodeMintBase', decode: decodeMintBase, owners: [PROGRAM.splToken, PROGRAM.token2022], disc: null, sizes: [81, 82, 83, 165, 166, 170], mayBeNewer: false, min: 82 },
  { name: 'decodeTokenAccountBase', decode: decodeTokenAccountBase, owners: [PROGRAM.splToken, PROGRAM.token2022], disc: null, sizes: [164, 165, 166, 170], mayBeNewer: false, min: 165 },
];
const ALL_OWNERS: readonly Address[] = [PROGRAM.pump, PROGRAM.pumpswap, PROGRAM.pumpFees, PROGRAM.splToken, PROGRAM.token2022, PROGRAM.system, keyOf(204)];

/** Runs a decoder, turning a throw into a failure that names it. */
function answer(d: Decoder, owner: Address, data: Uint8Array): unknown {
  try {
    return d.decode(owner, data);
  } catch (e) {
    assert.fail(`${d.name} threw on ${data.length} B under ${owner}: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}
function assertAllowed(d: Decoder, owner: Address, data: Uint8Array): void {
  const a = answer(d, owner, data);
  assert.ok(isAllowedAnswer(a, d.mayBeNewer), `${d.name}, ${data.length} B: ${typeof a === 'string' ? a : show(a)} is not null, ${d.mayBeNewer ? "'newer' " : ''}or a deeply frozen object`);
}

// ---------------------------------------------------------------- arbitraries

const u64 = fc.bigInt({ min: 0n, max: U64_MAX });
const bool = fc.constantFrom(0, 1);
const bps = fc.bigInt({ min: 0n, max: 10_000n });
const someKey = fc.uint8Array({ minLength: 32, maxLength: 32 }).filter((b) => !isZero(b));
const key: fc.Arbitrary<Key> = fc.oneof(fc.constant(null), someKey);
const bytesOfLength = (min: number, max: number): fc.Arbitrary<Uint8Array> =>
  fc.integer({ min, max }).chain((len) => fc.uint8Array({ minLength: len, maxLength: len }));

const curveFields: fc.Arbitrary<Partial<CurveFields>> = fc.record({
  virtualToken: u64,
  virtualQuote: u64,
  realToken: u64,
  realQuote: u64,
  supply: u64,
  complete: bool,
  creator: key,
  mayhem: bool,
  cashback: bool,
  quoteMint: key,
  creatorFeeBps: bps,
  canEditCreatorFee: bool,
  isHolderReward: bool,
  creatorFee: u64,
  protocolFees: u64,
  depth: fc.integer({ min: 0, max: 255 }),
  initialVirtualQuote: u64,
  postCompleteBaseOut: u64,
  postCompleteQuoteIn: u64,
  createdAtSlot: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: I63_MAX })),
  taxExemptCreator: key,
});
const keys = (n: number): fc.Arbitrary<Key[]> => fc.array(key, { minLength: n, maxLength: n });
const globalFields: fc.Arbitrary<Partial<GlobalFields>> = fc.record({
  feeRecipient: key,
  feeRecipients: keys(7),
  authority: key,
  reservedFeeRecipients: keys(7),
  buybackFeeRecipients: keys(8),
  block0TaxBps: bps,
  enableMigrate: bool,
  createV2Enabled: bool,
  mayhemModeEnabled: bool,
  isCashbackEnabled: bool,
  creatorFeeConfigurable: bool,
  isHolderRewardEnabled: bool,
  poolMigrationFee: u64,
  maxCurveDepth: fc.integer({ min: 0, max: 255 }),
});
const tier: fc.Arbitrary<Tier> = fc.tuple(u64, bps, bps, bps);
/** Two Vecs whose tiers fit in 4,097 B (at most 64 each, at most 100 together). */
const tierVecs = fc
  .integer({ min: 0, max: 64 })
  .chain((t) => fc.tuple(fc.array(tier, { minLength: t, maxLength: t }), fc.array(tier, { minLength: 0, maxLength: Math.min(64, 100 - t) })));
const parts = fc.tuple(bps, bps, bps);
const poolFields: fc.Arbitrary<Partial<PoolFields>> = fc.record({
  poolBump: fc.integer({ min: 0, max: 255 }),
  index: fc.integer({ min: 0, max: 65_535 }),
  creator: key,
  baseMint: someKey,
  quoteMint: someKey,
  lpMint: key,
  baseVault: someKey,
  quoteVault: someKey,
  lpSupply: u64,
  coinCreator: key,
  mayhem: bool,
  cashback: bool,
  virtualQuoteReserves: fc.bigInt({ min: I128_MIN, max: I128_MAX }),
  creatorFeeBps: bps,
  canEditCreatorFee: bool,
  isHolderReward: bool,
  protocolFees: u64,
  creatorFees: u64,
});
const globalConfigFields: fc.Arbitrary<Partial<GlobalConfigFields>> = fc.record({
  disableFlags: fc.integer({ min: 0, max: 255 }),
  protocolFeeRecipients: keys(8),
  reservedFeeRecipients: keys(7),
  buybackFeeRecipients: keys(8), // step 3f-1 (PHASE3_DESIGN s.19.1): the round trip covers the new buybackRecipients
  mayhemModeEnabled: bool,
  isCashbackEnabled: bool,
  boostEnabled: bool,
  creatorFeeConfigurable: bool,
  lpFeeBasisPoints: u64,
});
const tokenAccountFields: fc.Arbitrary<Partial<TokenAccountFields>> = fc.record({
  mint: someKey,
  owner: someKey,
  amount: u64,
  delegateTag: bool,
  delegate: key,
  isNativeTag: bool,
  isNative: u64,
  delegatedAmount: u64,
  closeAuthorityTag: bool,
  closeAuthority: key,
});

/** A valid account of each kind, for the one-byte-changed property. */
const VALID: readonly (readonly [Decoder, Address, Uint8Array])[] = [
  [DECODERS[0] as Decoder, PROGRAM.pump, buildCurve(206)],
  [DECODERS[0] as Decoder, PROGRAM.pump, buildCurve(150)],
  [DECODERS[0] as Decoder, PROGRAM.pump, buildCurve(166)],
  [DECODERS[1] as Decoder, PROGRAM.pump, buildPumpGlobal()],
  [DECODERS[2] as Decoder, PROGRAM.pumpFees, buildFeeConfig()],
  [DECODERS[3] as Decoder, PROGRAM.pumpswap, buildSwapPool(301)],
  [DECODERS[4] as Decoder, PROGRAM.pumpswap, buildSwapGlobalConfig()],
  [DECODERS[5] as Decoder, PROGRAM.splToken, buildMint(82)],
  [DECODERS[5] as Decoder, PROGRAM.token2022, buildMint(200, {}, 1, Uint8Array.of(1, 2, 3, 4))],
  [DECODERS[6] as Decoder, PROGRAM.splToken, buildTokenAccount(165)],
  [DECODERS[6] as Decoder, PROGRAM.token2022, buildTokenAccount(170, {}, 2, Uint8Array.of(7, 0, 0, 0))],
];

// ---------------------------------------------------------------- never a throw, every answer allowed

describe('every decoder: no throw on any bytes, every answer null, newer or deeply frozen', () => {
  it('random bytes of 0 to 5,000 B under any owner (each of the seven decoders)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5_000 }), fc.constantFrom(...ALL_OWNERS), (data, owner) => {
        for (const d of DECODERS) {
          assertAllowed(d, owner, data);
        }
      }),
    );
  });

  it('the right owner and discriminator, random bodies at lengths near each layout and at random lengths', () => {
    for (const d of DECODERS) {
      fc.assert(
        fc.property(
          fc.oneof(fc.constantFrom(...d.sizes), fc.integer({ min: 0, max: 5_000 })).chain((len) => fc.uint8Array({ minLength: len, maxLength: len })),
          fc.constantFrom(...d.owners),
          fc.integer({ min: 0, max: 3 }),
          (data, owner, accountType) => {
            const b = data.slice();
            if (d.disc !== null && b.length >= 8) {
              b.set(discBytes(d.disc), 0);
            }
            if (d.disc === null && b.length > 165) {
              b[165] = accountType; // reach the Token-2022 paths too
            }
            assertAllowed(d, owner, b);
          },
        ),
        { numRuns: 300 },
      );
    }
  });

  it('a valid account with one byte changed (any position, any value): no throw, an allowed answer', () => {
    fc.assert(
      fc.property(fc.constantFrom(...VALID), fc.nat(), fc.integer({ min: 0, max: 255 }), ([d, owner, data], at, v) => {
        assertAllowed(d, owner, withByte(data, at % data.length, v));
      }),
    );
  });

  it('a valid account cut to any shorter length: no throw, an allowed answer, and null below its shortest layout', () => {
    // half of the cuts land in the 16 lengths just below the shortest layout, where a zero-padding decoder would decode
    const cutCase = fc
      .constantFrom(...VALID)
      .chain((v) => fc.tuple(fc.constant(v), fc.oneof(fc.integer({ min: 0, max: v[2].length - 1 }), fc.integer({ min: Math.max(0, v[0].min - 16), max: v[0].min - 1 }))));
    fc.assert(
      fc.property(cutCase, ([[d, owner, data], len]) => {
        assertAllowed(d, owner, data.slice(0, len));
        if (len < d.min) {
          assert.equal(d.decode(owner, data.slice(0, len)), null, `${d.name}: ${len} B is below ${d.min} B`);
        }
      }),
    );
  });

  it('non-Uint8Array data (arrays, ArrayBuffers, strings, numbers, objects) and non-string owners are null, no throw', () => {
    const notData = fc.oneof(
      fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 300 }),
      fc.string(),
      fc.integer(),
      fc.constant(undefined),
      fc.constant(null),
      fc.constant({ length: 206 }),
      fc.uint8Array({ maxLength: 300 }).map((u) => u.buffer),
    );
    const notOwner = fc.oneof(fc.constant(undefined), fc.constant(null), fc.integer(), fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constant({}));
    fc.assert(
      fc.property(notData, notOwner, (data, owner) => {
        for (const d of DECODERS) {
          assert.equal(d.decode(d.owners[0] as Address, data as unknown as Uint8Array), null, `${d.name}: data ${typeof data}`);
          assert.equal(d.decode(owner as unknown as Address, buildCurve(206)), null, `${d.name}: owner ${typeof owner}`);
        }
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------- round trips

describe('round trips: random field values read back as the contract maps them', () => {
  it('decodeCurve: any length 150..206 (zero tail past its layout), any field values', () => {
    fc.assert(
      fc.property(fc.integer({ min: 150, max: 206 }), curveFields, (len, fields) => {
        assert.deepEqual(decodeCurve(PROGRAM.pump, buildCurve(len, fields)), expectCurve(len, fields));
      }),
    );
  });

  it('decodePumpGlobal: any recipients (zero keys dropped, order kept), tax 0..10,000, any flags', () => {
    fc.assert(
      fc.property(globalFields, (fields) => {
        assert.deepEqual(decodePumpGlobal(PROGRAM.pump, buildPumpGlobal(fields)), expectPumpGlobal(fields));
      }),
    );
  });

  it('decodeFeeConfig: any Vec sizes that fit (0..64 each, at most 100), thresholds 0..2^64 - 1, parts 0..10,000', () => {
    fc.assert(
      fc.property(tierVecs, parts, parts, fc.integer({ min: 0, max: 255 }), ([tiers, stable], flat, exotic, bump) => {
        const f = { bump, tiers, stable, flat, exotic };
        assert.deepEqual(decodeFeeConfig(PROGRAM.pumpFees, buildFeeConfig(f)), expectFeeConfig(f));
      }),
      { numRuns: 300 },
    );
  });

  it('decodeSwapPool: any length 287..301 (zero tail), any fields, the i128 over its whole range', () => {
    fc.assert(
      fc.property(fc.integer({ min: 287, max: 301 }), poolFields, (len, fields) => {
        assert.deepEqual(decodeSwapPool(PROGRAM.pumpswap, buildSwapPool(len, fields)), expectSwapPool(len, fields));
      }),
    );
  });

  it('decodeSwapPool: virtual_quote_reserves round-trips for every i128, with the bytes around it random', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: I128_MIN, max: I128_MAX }), u64, u64, (v, before, after) => {
        const p = decodeSwapPool(PROGRAM.pumpswap, buildSwapPool(287, { virtualQuoteReserves: v, lpSupply: before, protocolFees: after }));
        assert.ok(p !== null && p !== 'newer');
        assert.equal(p.virtualQuoteReserves, v);
      }),
    );
  });

  it('decodeSwapGlobalConfig: any disable flags, any recipients (zero keys dropped, order kept)', () => {
    fc.assert(
      fc.property(globalConfigFields, (fields) => {
        assert.deepEqual(decodeSwapGlobalConfig(PROGRAM.pumpswap, buildSwapGlobalConfig(fields)), expectSwapGlobalConfig(fields));
      }),
    );
  });

  it('decodeMintBase: SPL 82 B and Token-2022 82 B or longer with byte 165 = 1; any supply above 0, any decimals, tags 0 or 1', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'spl' | 'token-2022'>('spl', 'token-2022'),
        fc.integer({ min: 166, max: 1_000 }),
        fc.boolean(),
        fc.bigInt({ min: 1n, max: U64_MAX }),
        fc.integer({ min: 0, max: 255 }),
        bool,
        bool,
        (program, longLen, long, supply, decimals, mintTag, freezeTag) => {
          const len = program === 'token-2022' && long ? longLen : 82;
          const owner = program === 'spl' ? PROGRAM.splToken : PROGRAM.token2022;
          const b = buildMint(len, { supply, decimals, mintAuthorityTag: mintTag, freezeAuthorityTag: freezeTag }, 1, Uint8Array.of(9, 9, 9));
          // review R2 (3c-2 risk 1): a 355-byte Token-2022 account (Multisig::LEN) is never a mint
          assert.deepEqual(decodeMintBase(owner, b), len === 355 ? null : { program, supply, decimals });
        },
      ),
    );
  });

  it('decodeTokenAccountBase: SPL 165 B and Token-2022 165 B or longer with byte 165 = 2; any amounts and tags 0 or 1', () => {
    fc.assert(
      fc.property(fc.constantFrom<'spl' | 'token-2022'>('spl', 'token-2022'), fc.integer({ min: 165, max: 1_000 }), tokenAccountFields, (program, t22Len, fields) => {
        const len = program === 'spl' ? 165 : t22Len;
        const owner = program === 'spl' ? PROGRAM.splToken : PROGRAM.token2022;
        // review R2 (3c-2 risk 1): a 355-byte Token-2022 account (Multisig::LEN) is never a token account
        assert.deepEqual(decodeTokenAccountBase(owner, buildTokenAccount(len, fields, 2, Uint8Array.of(7, 0, 0, 0))), len === 355 ? null : expectTokenAccount(program, fields));
      }),
    );
  });
});

// ---------------------------------------------------------------- the refusals, on random cases

describe('refusals on random cases', () => {
  it('a strict bool of 2..255 makes the account null (curve at any length 150..206, Global, pool 287..301, GlobalConfig)', () => {
    const byte = fc.integer({ min: 2, max: 255 });
    fc.assert(
      fc.property(fc.integer({ min: 150, max: 206 }), fc.constantFrom(...CURVE_BOOLS), byte, (len, at, v) => {
        assert.equal(decodeCurve(PROGRAM.pump, withByte(buildCurve(len), at, v)), null);
      }),
    );
    fc.assert(
      fc.property(fc.constantFrom(...GLOBAL_BOOLS), byte, (at, v) => {
        assert.equal(decodePumpGlobal(PROGRAM.pump, withByte(buildPumpGlobal(), at, v)), null);
      }),
      { numRuns: 200 },
    );
    fc.assert(
      fc.property(fc.integer({ min: 287, max: 301 }), fc.constantFrom(...POOL_BOOLS), byte, (len, at, v) => {
        assert.equal(decodeSwapPool(PROGRAM.pumpswap, withByte(buildSwapPool(len), at, v)), null);
      }),
    );
    fc.assert(
      fc.property(fc.constantFrom(...GLOBAL_CONFIG_BOOLS), byte, (at, v) => {
        assert.equal(decodeSwapGlobalConfig(PROGRAM.pumpswap, withByte(buildSwapGlobalConfig(), at, v)), null);
      }),
      { numRuns: 200 },
    );
  });

  it('a curve of 151..165 or 167..205 B with any non-zero byte past its layout is null (a part of a field)', () => {
    const len = fc.oneof(fc.integer({ min: 151, max: 165 }), fc.integer({ min: 167, max: 205 }));
    fc.assert(
      fc.property(len, fc.nat(), fc.integer({ min: 1, max: 255 }), (n, pos, v) => {
        const layout = curveLayoutOf(n) ?? 0;
        const at = layout + (pos % (n - layout));
        assert.equal(decodeCurve(PROGRAM.pump, withByte(buildCurve(n), at, v)), null, `${n} B, byte ${at}`);
      }),
    );
  });

  it("a pool of 288..301 B with any non-zero byte from 287 on is 'newer'", () => {
    fc.assert(
      fc.property(fc.integer({ min: 288, max: 301 }), fc.nat(), fc.integer({ min: 1, max: 255 }), (n, pos, v) => {
        const at = 287 + (pos % (n - 287));
        assert.equal(decodeSwapPool(PROGRAM.pumpswap, withByte(buildSwapPool(n), at, v)), 'newer', `${n} B, byte ${at}`);
      }),
    );
  });

  it("a FeeConfig with any non-zero byte after its content (any Vec sizes that fit) is 'newer'", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 64 }), fc.integer({ min: 0, max: 35 }), fc.nat(), fc.integer({ min: 1, max: 255 }), (t, s, pos, v) => {
        const f = { tiers: Array.from({ length: t }, (_v, i): Tier => [BigInt(i), 1n, 2n, 3n]), stable: Array.from({ length: s }, (_v, i): Tier => [BigInt(i), 4n, 5n, 6n]) };
        const end = feeConfigEnd(t, s);
        const at = end + (pos % (4_097 - end));
        assert.equal(decodeFeeConfig(PROGRAM.pumpFees, withByte(buildFeeConfig(f), at, v)), 'newer', `${t} + ${s} tiers, byte ${at}`);
      }),
      { numRuns: 300 },
    );
  });

  it("an Anchor account longer than its newest layout is 'newer' (curve > 206, pool > 301, Global > 1,104, GlobalConfig > 949, FeeConfig > 4,097)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3_000 }), fc.integer({ min: 0, max: 255 }), (extra, tailByte) => {
        const grow = (b: Uint8Array): Uint8Array => {
          const out = new Uint8Array(b.length + extra);
          out.set(b);
          out[out.length - 1] = tailByte;
          return out;
        };
        assert.equal(decodeCurve(PROGRAM.pump, grow(buildCurve(206))), 'newer');
        assert.equal(decodeSwapPool(PROGRAM.pumpswap, grow(buildSwapPool(301))), 'newer');
        assert.equal(decodePumpGlobal(PROGRAM.pump, grow(buildPumpGlobal())), 'newer');
        assert.equal(decodeSwapGlobalConfig(PROGRAM.pumpswap, grow(buildSwapGlobalConfig())), 'newer');
        assert.equal(decodeFeeConfig(PROGRAM.pumpFees, grow(buildFeeConfig())), 'newer');
      }),
      { numRuns: 300 },
    );
  });

  it('a valid account under any other owner is null (never newer), at every length', () => {
    const longer: readonly (readonly [Decoder, Address, Uint8Array])[] = [
      [DECODERS[0] as Decoder, PROGRAM.pump, buildCurve(300)],
      [DECODERS[3] as Decoder, PROGRAM.pumpswap, buildSwapPool(400)],
    ];
    fc.assert(
      fc.property(fc.constantFrom(...VALID, ...longer), fc.constantFrom(...ALL_OWNERS), ([d, right, data], owner) => {
        fc.pre(owner !== right && !(d.disc === null && d.owners.includes(owner)));
        assert.equal(d.decode(owner, data), null);
      }),
      { numRuns: 300 },
    );
  });

  it('a wrong discriminator (any change of the first 8 bytes) is null for the Anchor layouts', () => {
    const anchors = VALID.filter(([d]) => d.disc !== null);
    fc.assert(
      fc.property(fc.constantFrom(...anchors), fc.integer({ min: 0, max: 7 }), fc.integer({ min: 1, max: 255 }), ([d, owner, data], at, x) => {
        assert.equal(d.decode(owner, withByte(data, at, (data[at] as number) ^ x)), null);
      }),
    );
  });
});
