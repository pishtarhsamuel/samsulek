// venues/pumpswap.ts (PHASE3_DESIGN s.16.2, step 3c-2): decodeSwapPool (287 to 301 B, the tail from 287 zero) and
// decodeSwapGlobalConfig (exactly 949 B), on synthetic bytes built from VERIFIED_FACTS s.13's "U21: PumpSwap Pool
// layout" and "PumpSwap GlobalConfig layout" (tests/unit/venues/layouts.ts). Written before the code, without reading it
// (an independent check). Covers each length at its edges, each field at its offset, the signed i128
// virtual_quote_reserves (a read that is unsigned, big-endian or 8 bytes long fails), the strict bools, the zero keys
// (a field to null, or the whole account to null), the bps bound, owner, discriminator, inputs and frozen results.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import {
  GLOBAL_CONFIG_BOOLS,
  GLOBAL_CONFIG_LEN,
  GLOBAL_CONFIG_OFF,
  GLOBAL_CONFIG_SPECS,
  I128_MAX,
  I128_MIN,
  POOL_BOOLS,
  POOL_LEN,
  POOL_MAX,
  POOL_OFF,
  POOL_SPECS,
  PROGRAM,
  U64_MAX,
  assertTiles,
  buildCurve,
  buildSwapGlobalConfig,
  buildSwapPool,
  decoded,
  discBytes,
  expectSwapGlobalConfig,
  expectSwapPool,
  isDeepFrozen,
  keyBytes,
  keyOf,
  keysFrom,
  leBytes,
  withByte,
  withBytes,
} from './layouts.ts';

const SWAP = PROGRAM.pumpswap;
const pool = (data: Uint8Array): ReturnType<typeof decodeSwapPool> => decodeSwapPool(SWAP, data);
const gc = (data: Uint8Array): ReturnType<typeof decodeSwapGlobalConfig> => decodeSwapGlobalConfig(SWAP, data);
const WRONG_OWNERS: readonly (readonly [string, Address])[] = [
  ['pump.fun', PROGRAM.pump],
  ['pump fees', PROGRAM.pumpFees],
  ['SPL Token', PROGRAM.splToken],
  ['a synthetic key', keyOf(202)],
];

describe('the builders follow VERIFIED_FACTS s.13 (a check of the test helper itself)', () => {
  it('the pool table tiles 8..287 with the contract offsets; the GlobalConfig table tiles 8..949', () => {
    assertTiles(POOL_SPECS, 8, POOL_LEN, 'Pool');
    assert.deepEqual(
      [POOL_OFF.index, POOL_OFF.creator, POOL_OFF.baseMint, POOL_OFF.quoteMint, POOL_OFF.baseVault, POOL_OFF.quoteVault, POOL_OFF.coinCreator],
      [9, 11, 43, 75, 139, 171, 211],
    );
    assert.deepEqual(
      [POOL_OFF.mayhem, POOL_OFF.virtualQuoteReserves, POOL_OFF.creatorFeeBps, POOL_OFF.protocolFees, POOL_OFF.creatorFees],
      [243, 245, 261, 271, 279],
    );
    assertTiles(GLOBAL_CONFIG_SPECS, 8, GLOBAL_CONFIG_LEN, 'GlobalConfig');
    assert.deepEqual([GLOBAL_CONFIG_OFF.disableFlags, GLOBAL_CONFIG_OFF.protocolFeeRecipients], [56, 57]);
    assert.deepEqual([...buildSwapPool().subarray(0, 8)], [...discBytes('pool')]);
  });
});

describe('decodeSwapPool: every field at its offset (VERIFIED_FACTS s.13 "U21: PumpSwap Pool layout")', () => {
  it('a 301 B pool (the common live size) decodes to exactly the contract fields, each a different value', () => {
    const fields = { index: 513 };
    assert.deepEqual(pool(buildSwapPool(301, fields)), expectSwapPool(301, fields));
    assert.deepEqual(pool(buildSwapPool(301, fields)), {
      index: 513,
      creator: keyOf(60),
      baseMint: keyOf(61),
      quoteMint: keyOf(62),
      baseVault: keyOf(64),
      quoteVault: keyOf(65),
      coinCreator: keyOf(66),
      mayhem: false,
      cashback: false, // step 3f-1 (PHASE3_DESIGN s.19.1): the new field, byte 244
      virtualQuoteReserves: -1_234_567_890_123n,
      creatorFeeBps: 30,
      protocolFees: 111_222_333n,
      creatorFees: 444_555_666n,
      bytes: 301,
    });
  });

  it('pool_bump, lp_mint and lp_supply are not returned and hold anything (lp_mint zero too)', () => {
    assert.deepEqual(pool(buildSwapPool(287, { poolBump: 0, lpMint: null, lpSupply: U64_MAX })), expectSwapPool(287));
    assert.deepEqual(pool(buildSwapPool(287, { poolBump: 255, lpMint: keyBytes(240), lpSupply: 0n })), expectSwapPool(287));
  });

  it('index is a little-endian u16: 0, 1, 258 (0x0102) and 65,535 read back as numbers', () => {
    for (const index of [0, 1, 258, 65_535]) {
      const p = decoded(pool(buildSwapPool(287, { index })));
      assert.equal(p.index, index);
      assert.equal(typeof p.index, 'number');
    }
  });

  it('protocolFees and creatorFees are whole u64s (2^64 - 1, 0x0807060504030201, 2^53 + 1) and bigints', () => {
    for (const v of [U64_MAX, 0x0807060504030201n, 2n ** 53n + 1n, 0n]) {
      assert.deepEqual(pool(buildSwapPool(287, { protocolFees: v })), expectSwapPool(287, { protocolFees: v }));
      assert.deepEqual(pool(buildSwapPool(287, { creatorFees: v })), expectSwapPool(287, { creatorFees: v }));
    }
  });

  // step 3f-1 (PHASE3_DESIGN s.19.1): is_cashback_coin (244) is now returned as `cashback`; the rest of this test is as reviewed
  it('mayhem (243) alone set reads true; is_cashback_coin (244) alone reads cashback true; can_edit (269), is_holder_reward (270) at 1 change nothing', () => {
    const base = expectSwapPool(287);
    assert.deepEqual(pool(buildSwapPool(287, { mayhem: 1 })), { ...base, mayhem: true });
    assert.deepEqual(pool(buildSwapPool(287, { cashback: 1 })), { ...base, cashback: true });
    assert.deepEqual(pool(buildSwapPool(287, { canEditCreatorFee: 1, isHolderReward: 1 })), base);
  });

  it('creatorFeeBps 0, 30, 300 and 10,000 decode as numbers; 10,001, 2^32 + 30 and 2^64 - 1 make the account null', () => {
    for (const v of [0n, 30n, 300n, 10_000n]) {
      assert.equal(decoded(pool(buildSwapPool(287, { creatorFeeBps: v }))).creatorFeeBps, Number(v));
    }
    for (const v of [10_001n, 2n ** 32n + 30n, U64_MAX]) {
      assert.equal(pool(buildSwapPool(287, { creatorFeeBps: v })), null, `creator_fee_bps ${v}`);
    }
  });
});

describe('decodeSwapPool: virtual_quote_reserves is a signed i128 (16 bytes, little-endian, two complement)', () => {
  const cases: readonly (readonly [string, bigint])[] = [
    ['0', 0n],
    ['1', 1n],
    ['-1 (all 16 bytes 0xff: unsigned would read 2^128 - 1, an 8-byte signed read would also get -1)', -1n],
    ['a positive live-like value (27 SOL, a boosted canonical pool)', 27_000_000_000n],
    ['a negative live-like value (fees waiting in the vault)', -1_234_567_890n],
    ['-2^127 (the smallest)', I128_MIN],
    ['2^127 - 1 (the largest)', I128_MAX],
    ['2^64 + 5 (the high 8 bytes matter: an 8-byte read sees 5)', 2n ** 64n + 5n],
    ['-(2^64) - 5 (negative with the high bytes set apart from the sign)', -(2n ** 64n) - 5n],
    ['2^64 - 1 (an 8-byte signed read sees -1)', U64_MAX],
    ['2^63 (an 8-byte signed read sees -2^63)', 2n ** 63n],
    ['0x0102 (big-endian would read 0x0201 x 2^112)', 0x0102n],
  ];
  for (const [what, v] of cases) {
    it(`${what} reads back exactly`, () => {
      const p = decoded(pool(buildSwapPool(287, { virtualQuoteReserves: v })));
      assert.equal(p.virtualQuoteReserves, v);
      assert.equal(typeof p.virtualQuoteReserves, 'bigint');
    });
  }

  it('the bytes themselves: 0xff x 16 is -1, 0x80 in the top byte alone is -2^127, 0x7f then 0xff x 15 (top first) is 2^127 - 1', () => {
    const at = POOL_OFF.virtualQuoteReserves;
    const ff = new Uint8Array(16).fill(0xff);
    assert.equal(decoded(pool(withBytes(buildSwapPool(), at, ff))).virtualQuoteReserves, -1n);
    const min = new Uint8Array(16);
    min[15] = 0x80;
    assert.equal(decoded(pool(withBytes(buildSwapPool(), at, min))).virtualQuoteReserves, I128_MIN);
    const max = new Uint8Array(16).fill(0xff);
    max[15] = 0x7f;
    assert.equal(decoded(pool(withBytes(buildSwapPool(), at, max))).virtualQuoteReserves, I128_MAX);
    assert.deepEqual([...leBytes(-1n, 16)], [...ff], 'the builder agrees');
  });
});

describe('decodeSwapPool: zero keys (s.3: creator and coin_creator to null; the mints and vaults null the whole account)', () => {
  it('a zero creator reads as null (simply not canonical); a zero coin_creator reads as null', () => {
    const base = expectSwapPool(287);
    assert.deepEqual(pool(buildSwapPool(287, { creator: null })), { ...base, creator: null });
    assert.deepEqual(pool(buildSwapPool(287, { coinCreator: null })), { ...base, coinCreator: null });
  });

  for (const name of ['baseMint', 'quoteMint', 'baseVault', 'quoteVault'] as const) {
    it(`a zero ${name} makes the whole account null (at 287 and at 301 B)`, () => {
      assert.equal(pool(buildSwapPool(287, { [name]: null })), null);
      assert.equal(pool(buildSwapPool(301, { [name]: null })), null);
    });
  }

  it('a key with only its last byte non-zero is not the zero key (baseMint, quoteVault)', () => {
    const k = new Uint8Array(32);
    k[31] = 1;
    assert.notEqual(pool(buildSwapPool(287, { baseMint: k, quoteVault: k })), null);
  });
});

describe('decodeSwapPool: strict bools', () => {
  for (const at of POOL_BOOLS) {
    it(`byte ${at} = 2 or 0xff is null (at 287 and 301 B); 1 decodes`, () => {
      for (const len of [287, 301]) {
        for (const v of [2, 0xff]) {
          assert.equal(pool(withByte(buildSwapPool(len), at, v)), null, `${len} B, byte ${at} = ${v}`);
        }
        const one = pool(withByte(buildSwapPool(len), at, 1));
        assert.ok(one !== null && one !== 'newer', `${len} B, byte ${at} = 1`);
      }
    });
  }
});

describe("decodeSwapPool: lengths (287 to 301 B with a zero tail decode; data in the tail or past 301 B is 'newer')", () => {
  it('every length 0..286 (a valid pool cut short) is null', () => {
    const full = buildSwapPool(301);
    for (let len = 0; len < 287; len += 1) {
      assert.equal(pool(full.slice(0, len)), null, `${len} B`);
    }
  });

  it('every length 287..301 with a zero tail decodes (bytes = the length)', () => {
    for (let len = 287; len <= POOL_MAX; len += 1) {
      assert.deepEqual(pool(buildSwapPool(len)), expectSwapPool(len), `${len} B`);
    }
  });

  it("every length 288..301 with a non-zero first (287) or last tail byte is 'newer'", () => {
    for (let len = 288; len <= POOL_MAX; len += 1) {
      assert.equal(pool(withByte(buildSwapPool(len), 287, 1)), 'newer', `${len} B, byte 287`);
      assert.equal(pool(withByte(buildSwapPool(len), len - 1, 0x80)), 'newer', `${len} B, last byte`);
    }
  });

  it("300 B (the docs' pool): a zero tail decodes; a byte at 287 or 299 is 'newer'. 301 B: a byte at 300 is 'newer'", () => {
    assert.deepEqual(pool(buildSwapPool(300)), expectSwapPool(300));
    assert.equal(pool(withByte(buildSwapPool(300), 287, 1)), 'newer');
    assert.equal(pool(withByte(buildSwapPool(300), 299, 1)), 'newer');
    assert.deepEqual(pool(buildSwapPool(301)), expectSwapPool(301));
    assert.equal(pool(withByte(buildSwapPool(301), 300, 1)), 'newer');
  });

  it("302 B is 'newer' with a zero tail and with a non-zero one; so are 400 and 10,000 B", () => {
    assert.equal(pool(buildSwapPool(302)), 'newer');
    assert.equal(pool(withByte(buildSwapPool(302), 301, 1)), 'newer');
    for (const len of [400, 10_000]) {
      assert.equal(pool(buildSwapPool(len)), 'newer', `${len} B`);
    }
  });

  it('the last field (creator_fees, 279..287) is content, not tail: its top byte set reads a u64, not newer', () => {
    const p = decoded(pool(withByte(buildSwapPool(287), 286, 1)));
    assert.equal(p.creatorFees, 444_555_666n + 2n ** 56n);
  });
});

describe('decodeSwapPool: owner, discriminator, inputs, frozen', () => {
  for (const [what, owner] of WRONG_OWNERS) {
    it(`an owner of ${what} is null at 287, 301 and 302 B (null, not 'newer')`, () => {
      for (const len of [287, 301, 302]) {
        assert.equal(decodeSwapPool(owner, buildSwapPool(len)), null, `${len} B`);
      }
    });
  }

  it("each discriminator byte changed is null (287 and 302 B); GlobalConfig's discriminator is null", () => {
    for (const len of [287, 302]) {
      const b = buildSwapPool(len);
      for (let i = 0; i < 8; i += 1) {
        for (const x of [0x01, 0xff]) {
          assert.equal(pool(withByte(b, i, (b[i] as number) ^ x)), null, `${len} B, byte ${i} xor ${x}`);
        }
      }
    }
    assert.equal(pool(withBytes(buildSwapPool(), 0, discBytes('globalConfig'))), null);
  });

  it('a curve and a GlobalConfig are not pools', () => {
    assert.equal(pool(buildCurve(206)), null);
    assert.equal(pool(buildSwapGlobalConfig()), null);
  });

  it('non-Uint8Array data and a non-string owner are null; a view at byteOffset 9 decodes as its bytes; input unchanged', () => {
    const b = buildSwapPool(301);
    assert.equal(decodeSwapPool(SWAP, [...b] as unknown as Uint8Array), null);
    assert.equal(decodeSwapPool(SWAP, b.buffer as unknown as Uint8Array), null);
    assert.equal(decodeSwapPool(7 as unknown as Address, b), null);
    const big = new Uint8Array(9 + 301 + 4).fill(0x55);
    big.set(b, 9);
    assert.deepEqual(pool(big.subarray(9, 9 + 301)), expectSwapPool(301));
    const before = b.slice();
    pool(b);
    assert.deepEqual(b, before);
  });

  it('the result is frozen', () => {
    const p = decoded(pool(buildSwapPool(301)));
    assert.ok(Object.isFrozen(p) && isDeepFrozen(p));
    assert.throws(() => {
      (p as { bytes: number }).bytes = 0;
    }, TypeError);
  });
});

// ---------------------------------------------------------------- GlobalConfig

describe('decodeSwapGlobalConfig (VERIFIED_FACTS s.13 "PumpSwap GlobalConfig layout")', () => {
  // step 3f-1 (PHASE3_DESIGN s.19.1): buybackRecipients (643..899) added to the exact shape; the rest as reviewed
  it('949 B decodes to exactly { disableFlags, protocolFeeRecipients, buybackRecipients }: 0 and the 8 recipients of each list in order', () => {
    assert.deepEqual(gc(buildSwapGlobalConfig()), expectSwapGlobalConfig());
    assert.deepEqual(gc(buildSwapGlobalConfig()), {
      disableFlags: 0,
      protocolFeeRecipients: [71, 72, 73, 74, 75, 76, 77, 78].map(keyOf),
      buybackRecipients: [89, 90, 91, 92, 93, 94, 95, 96].map(keyOf),
    });
  });

  it('disableFlags is the u8 at 56: 0, 1, 0x1f and 255 read back as numbers', () => {
    for (const v of [0, 1, 0x1f, 255]) {
      const g = decoded(gc(buildSwapGlobalConfig({ disableFlags: v })));
      assert.equal(g.disableFlags, v);
      assert.equal(typeof g.disableFlags, 'number');
    }
  });

  it('zero recipients are dropped and the order kept (slots 0, 3 and 7 zero); all zero gives []', () => {
    const holes = keysFrom(71, 8).map((k, i) => (i === 0 || i === 3 || i === 7 ? null : k));
    assert.deepEqual(decoded(gc(buildSwapGlobalConfig({ protocolFeeRecipients: holes }))).protocolFeeRecipients, [72, 73, 75, 76, 77].map(keyOf));
    const none = decoded(gc(buildSwapGlobalConfig({ protocolFeeRecipients: Array.from({ length: 8 }, () => null) })));
    assert.deepEqual(none.protocolFeeRecipients, []);
  });

  it('the neighbours are not recipients: admin, reserved and buyback recipients, the authorities, boost authority', () => {
    const g = decoded(gc(buildSwapGlobalConfig()));
    for (const tag of [70, 79, 80, 81, ...Array.from({ length: 7 }, (_v, i) => 82 + i), ...Array.from({ length: 8 }, (_v, i) => 89 + i), 97]) {
      assert.ok(!g.protocolFeeRecipients.includes(keyOf(tag)), `key ${tag}`);
    }
  });

  it('the fee rates and the other u64s are not returned and not range-checked (lp 20, protocol 5, max 300, 2^64 - 1)', () => {
    const g = buildSwapGlobalConfig({ lpFeeBasisPoints: U64_MAX, protocolFeeBasisPoints: U64_MAX, coinCreatorFeeBasisPoints: U64_MAX, buybackBasisPoints: U64_MAX, maxConfigurableCreatorFeeBps: U64_MAX });
    assert.deepEqual(gc(g), expectSwapGlobalConfig());
  });

  for (const at of GLOBAL_CONFIG_BOOLS) {
    it(`byte ${at} = 2 or 0xff is null; 0 decodes`, () => {
      for (const v of [2, 0xff]) {
        assert.equal(gc(withByte(buildSwapGlobalConfig(), at, v)), null, `byte ${at} = ${v}`);
      }
      assert.deepEqual(gc(withByte(buildSwapGlobalConfig(), at, 0)), expectSwapGlobalConfig());
    });
  }

  it("lengths: 0..8 and 948 are null; 949 decodes; 950 (zero or non-zero tail) and 2,000 are 'newer'", () => {
    for (let len = 0; len <= 8; len += 1) {
      assert.equal(gc(buildSwapGlobalConfig({}, len)), null, `${len} B`);
    }
    assert.equal(gc(buildSwapGlobalConfig({}, 948)), null);
    assert.deepEqual(gc(buildSwapGlobalConfig({}, 949)), expectSwapGlobalConfig());
    assert.equal(gc(buildSwapGlobalConfig({}, 950)), 'newer');
    assert.equal(gc(withByte(buildSwapGlobalConfig({}, 950), 949, 1)), 'newer');
    assert.equal(gc(buildSwapGlobalConfig({}, 2_000)), 'newer');
  });

  for (const [what, owner] of WRONG_OWNERS) {
    it(`an owner of ${what} is null (949 and 950 B)`, () => {
      assert.equal(decodeSwapGlobalConfig(owner, buildSwapGlobalConfig()), null);
      assert.equal(decodeSwapGlobalConfig(owner, buildSwapGlobalConfig({}, 950)), null);
    });
  }

  it("each discriminator byte changed is null (949 and 950 B); the pool's discriminator is null; a pool is not a GlobalConfig", () => {
    for (const len of [949, 950]) {
      const b = buildSwapGlobalConfig({}, len);
      for (let i = 0; i < 8; i += 1) {
        assert.equal(gc(withByte(b, i, (b[i] as number) ^ 0x01)), null, `${len} B, byte ${i}`);
      }
    }
    assert.equal(gc(withBytes(buildSwapGlobalConfig(), 0, discBytes('pool'))), null);
    assert.equal(gc(buildSwapPool(301)), null);
  });

  it('non-Uint8Array data and a non-string owner are null', () => {
    assert.equal(decodeSwapGlobalConfig(SWAP, [...buildSwapGlobalConfig()] as unknown as Uint8Array), null);
    assert.equal(decodeSwapGlobalConfig(undefined as unknown as Address, buildSwapGlobalConfig()), null);
  });

  it('the result and its recipients array are frozen', () => {
    const g = decoded(gc(buildSwapGlobalConfig()));
    assert.ok(Object.isFrozen(g) && Object.isFrozen(g.protocolFeeRecipients) && isDeepFrozen(g));
  });
});
