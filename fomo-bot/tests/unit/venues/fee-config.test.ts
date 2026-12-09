// venues/fee-config.ts (PHASE3_DESIGN s.16.2, step 3c-2): decodeFeeConfig for both FeeConfigs (owner pump fees,
// exactly 4,097 B), on synthetic bytes built from VERIFIED_FACTS s.13's "FeeConfig layout" (tests/unit/venues/layouts.ts).
// Written before the code, without reading it (an independent check). Covers the live shapes (curve: one tier each,
// end 177; PumpSwap: 25 tiers each, end 2,097), each part at its place, the Vec counts (0, 1, 25, 64, 65, 2^32 - 1),
// content passing the end, the u128 threshold, the bps bound, the tail rule ('newer'), lengths, owner, discriminator and
// frozen results. Ordering is NOT checked here (fees.ts, 3c-3), so out-of-order tables decode as written.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { decodeFeeConfig } from '../../../src/venues/fee-config.ts';
import {
  CURVE_FEE_CONFIG,
  FEE_CONFIG_LEN,
  PROGRAM,
  SWAP_FEE_CONFIG,
  SWAP_STABLE_TIERS,
  SWAP_TIERS,
  U64_MAX,
  buildFeeConfig,
  decoded,
  discBytes,
  exoticAt,
  expectFeeConfig,
  feeConfigEnd,
  isDeepFrozen,
  keyOf,
  leBytes,
  stableAt,
  withByte,
  withBytes,
  type FeeConfigFields,
  type Parts,
  type Tier,
} from './layouts.ts';

const FEES = PROGRAM.pumpFees;
const fc = (data: Uint8Array): ReturnType<typeof decodeFeeConfig> => decodeFeeConfig(FEES, data);
/** n tiers with rising thresholds and parts that differ per tier. */
const tiersOf = (n: number, seed = 0): Tier[] =>
  Array.from({ length: n }, (_v, i): Tier => [BigInt(i) * 1_000_000_000n + BigInt(seed), BigInt((i + seed) % 7), BigInt(10 + ((i + seed) % 90)), BigInt(i % 31)]);

describe('the builder follows VERIFIED_FACTS s.13 (a check of the test helper itself)', () => {
  it('the live offsets: curve shape 65 / 109 / 153, end 177; PumpSwap shape 65 / 1,069 / 2,073, end 2,097', () => {
    assert.deepEqual([stableAt(1), exoticAt(1, 1), feeConfigEnd(1, 1)], [109, 153, 177]);
    assert.deepEqual([stableAt(25), exoticAt(25, 25), feeConfigEnd(25, 25)], [1_069, 2_073, 2_097]);
    const b = buildFeeConfig(SWAP_FEE_CONFIG);
    assert.equal(b.length, 4_097);
    assert.deepEqual([...b.subarray(65, 69)], [25, 0, 0, 0], 'fee_tiers count');
    assert.deepEqual([...b.subarray(1_069, 1_073)], [25, 0, 0, 0], 'stable_fee_tiers count');
    assert.deepEqual([...b.subarray(2_073, 2_097)], [...leBytes(20n, 8), ...leBytes(5n, 8), ...leBytes(5n, 8)], 'exotic 20/5/5');
    assert.ok(b.subarray(2_097).every((x) => x === 0), 'zero after the content');
    assert.deepEqual([...b.subarray(0, 8)], [...discBytes('feeConfig')]);
  });
});

describe('decodeFeeConfig: the live shapes (VERIFIED_FACTS s.13)', () => {
  it('the curve FeeConfig: flat, one tier, one stable tier and exotic, all 0/95/30, content ending at 177', () => {
    const want = {
      flat: { lpBps: 0, protocolBps: 95, creatorBps: 30 },
      tiers: [{ thresholdLamports: 0n, lpBps: 0, protocolBps: 95, creatorBps: 30 }],
      stableTiers: [{ thresholdLamports: 0n, lpBps: 0, protocolBps: 95, creatorBps: 30 }],
      exotic: { lpBps: 0, protocolBps: 95, creatorBps: 30 },
    };
    assert.deepEqual(fc(buildFeeConfig(CURVE_FEE_CONFIG)), want);
  });

  it('the PumpSwap FeeConfig: 25 tiers and 25 stable tiers in order, flat 25/5/0, exotic 20/5/5, content ending at 2,097', () => {
    const f = decoded(fc(buildFeeConfig(SWAP_FEE_CONFIG)));
    assert.deepEqual(f, expectFeeConfig(SWAP_FEE_CONFIG));
    assert.deepEqual(f.flat, { lpBps: 25, protocolBps: 5, creatorBps: 0 });
    assert.deepEqual(f.exotic, { lpBps: 20, protocolBps: 5, creatorBps: 5 });
    assert.equal(f.tiers.length, 25);
    assert.equal(f.stableTiers.length, 25);
    assert.deepEqual(f.tiers[24], { thresholdLamports: SWAP_TIERS[24]?.[0], lpBps: 2, protocolBps: 21, creatorBps: 6 });
    assert.deepEqual(f.stableTiers[0], { thresholdLamports: 0n, lpBps: 1, protocolBps: 90, creatorBps: 25 });
    assert.equal(f.stableTiers[24]?.thresholdLamports, SWAP_STABLE_TIERS[24]?.[0]);
  });

  it('the types: thresholds are bigints, parts are numbers', () => {
    const f = decoded(fc(buildFeeConfig(SWAP_FEE_CONFIG)));
    for (const t of [...f.tiers, ...f.stableTiers]) {
      assert.equal(typeof t.thresholdLamports, 'bigint');
      assert.equal(typeof t.lpBps, 'number');
    }
    assert.equal(typeof f.flat.protocolBps, 'number');
  });

  it('bump (8) and admin (9..41) are not returned and hold anything', () => {
    for (const bump of [0, 253, 255]) {
      assert.deepEqual(fc(buildFeeConfig({ ...CURVE_FEE_CONFIG, bump })), expectFeeConfig(CURVE_FEE_CONFIG));
    }
    assert.deepEqual(fc(buildFeeConfig({ ...CURVE_FEE_CONFIG, admin: null })), expectFeeConfig(CURVE_FEE_CONFIG));
  });
});

describe('decodeFeeConfig: each part at its place (lp, protocol, creator; flat, tiers, stable, exotic)', () => {
  it('every part a different value: flat 1/2/3, tier 7: 4/5/6, stable 11: 8/9/10, exotic 12/13/14', () => {
    const fields: Partial<FeeConfigFields> = { flat: [1n, 2n, 3n], tiers: [[7n, 4n, 5n, 6n]], stable: [[11n, 8n, 9n, 10n]], exotic: [12n, 13n, 14n] };
    assert.deepEqual(fc(buildFeeConfig(fields)), {
      flat: { lpBps: 1, protocolBps: 2, creatorBps: 3 },
      tiers: [{ thresholdLamports: 7n, lpBps: 4, protocolBps: 5, creatorBps: 6 }],
      stableTiers: [{ thresholdLamports: 11n, lpBps: 8, protocolBps: 9, creatorBps: 10 }],
      exotic: { lpBps: 12, protocolBps: 13, creatorBps: 14 },
    });
  });

  it("the stable Vec starts after a 25-tier fee Vec (1,069) and exotic after it (2,073): a decoder that skips the stable Vec reads exotic wrong", () => {
    const fields: Partial<FeeConfigFields> = { tiers: tiersOf(25, 1), stable: tiersOf(3, 2), exotic: [11n, 22n, 33n] };
    assert.deepEqual(fc(buildFeeConfig(fields)), expectFeeConfig(fields));
    const f = decoded(fc(buildFeeConfig(fields)));
    assert.deepEqual(f.exotic, { lpBps: 11, protocolBps: 22, creatorBps: 33 });
    assert.equal(f.stableTiers.length, 3);
  });

  it('an empty fee Vec: the stable Vec starts at 69, exotic after it; both empty: exotic at 73', () => {
    const a: Partial<FeeConfigFields> = { tiers: [], stable: tiersOf(2, 5), exotic: [1n, 2n, 3n] };
    assert.deepEqual(fc(buildFeeConfig(a)), expectFeeConfig(a));
    const b: Partial<FeeConfigFields> = { tiers: [], stable: [], exotic: [4n, 5n, 6n] };
    assert.deepEqual(fc(buildFeeConfig(b)), { flat: { lpBps: 0, protocolBps: 95, creatorBps: 30 }, tiers: [], stableTiers: [], exotic: { lpBps: 4, protocolBps: 5, creatorBps: 6 } });
  });

  it('ordering is not checked here: descending thresholds, a first threshold above 0, duplicates and totals of 300% decode as written', () => {
    const fields: Partial<FeeConfigFields> = {
      tiers: [[9n, 10_000n, 10_000n, 10_000n], [5n, 1n, 1n, 1n], [5n, 2n, 2n, 2n]],
      stable: [[100n, 0n, 0n, 0n]],
      flat: [10_000n, 10_000n, 10_000n],
    };
    assert.deepEqual(fc(buildFeeConfig(fields)), expectFeeConfig(fields));
  });
});

describe('decodeFeeConfig: Vec counts and content passing the end', () => {
  it('counts 0, 1, 25 and 64 decode (each Vec)', () => {
    for (const n of [0, 1, 25, 64]) {
      assert.equal(decoded(fc(buildFeeConfig({ tiers: tiersOf(n), stable: [] }))).tiers.length, n, `fee_tiers ${n}`);
      assert.equal(decoded(fc(buildFeeConfig({ tiers: [], stable: tiersOf(n) }))).stableTiers.length, n, `stable ${n}`);
    }
  });

  it('a count of 65 is null, in either Vec (the tiers written fit in the data)', () => {
    assert.equal(fc(buildFeeConfig({ tiers: tiersOf(65), stable: [] })), null);
    assert.equal(fc(buildFeeConfig({ tiers: [], stable: tiersOf(65) })), null);
  });

  it('a count of 2^32 - 1 is null (no loop over it, no throw), in either Vec; so are 2^31 and 256', () => {
    for (const count of [2 ** 32 - 1, 2 ** 31, 256]) {
      assert.equal(fc(buildFeeConfig({ tiers: tiersOf(1), tierCount: count })), null, `fee_tiers count ${count}`);
      assert.equal(fc(buildFeeConfig({ stable: tiersOf(1), stableCount: count })), null, `stable count ${count}`);
    }
  });

  it('64 + 36 tiers end exactly at 4,097 and decode; 64 + 37 and 37 + 64 pass the end and are null', () => {
    assert.equal(feeConfigEnd(64, 36), 4_097);
    const exact = decoded(fc(buildFeeConfig({ tiers: tiersOf(64, 1), stable: tiersOf(36, 2) })));
    assert.equal(exact.tiers.length + exact.stableTiers.length, 100);
    assert.deepEqual(exact, expectFeeConfig({ tiers: tiersOf(64, 1), stable: tiersOf(36, 2) }));
    assert.equal(fc(buildFeeConfig({ tiers: tiersOf(64), stable: tiersOf(37) })), null);
    assert.equal(fc(buildFeeConfig({ tiers: tiersOf(37), stable: tiersOf(64) })), null);
    assert.equal(fc(buildFeeConfig({ tiers: tiersOf(64), stable: tiersOf(64) })), null);
  });

  it('a count of 64 whose tiers are not written (zero tiers) still decodes when they fit: the count is what is read', () => {
    const zeros = buildFeeConfig({ tiers: [], stable: [], exotic: [0n, 0n, 0n] }); // zero from 69 on
    const f = decoded(fc(withBytes(zeros, 65, leBytes(64n, 4))));
    assert.equal(f.tiers.length, 64);
    assert.deepEqual(f.tiers[63], { thresholdLamports: 0n, lpBps: 0, protocolBps: 0, creatorBps: 0 });
    assert.deepEqual([f.stableTiers, f.exotic], [[], { lpBps: 0, protocolBps: 0, creatorBps: 0 }]);
  });
});

describe('decodeFeeConfig: the u128 threshold and the bps bound', () => {
  it('a threshold of 2^64 - 1 decodes (as a bigint); 2^64, 2^64 + 1, 2^127 and 2^128 - 1 are null (in fee and in stable tiers)', () => {
    assert.equal(decoded(fc(buildFeeConfig({ tiers: [[U64_MAX, 1n, 2n, 3n]] }))).tiers[0]?.thresholdLamports, U64_MAX);
    assert.equal(decoded(fc(buildFeeConfig({ stable: [[U64_MAX, 1n, 2n, 3n]] }))).stableTiers[0]?.thresholdLamports, U64_MAX);
    for (const t of [U64_MAX + 1n, U64_MAX + 2n, 2n ** 127n, 2n ** 128n - 1n]) {
      assert.equal(fc(buildFeeConfig({ tiers: [[t, 1n, 2n, 3n]] })), null, `fee tier threshold ${t}`);
      assert.equal(fc(buildFeeConfig({ stable: [[t, 1n, 2n, 3n]] })), null, `stable tier threshold ${t}`);
    }
  });

  it('the threshold is read as all 16 bytes: 2^64 + 7 is not 7 (an 8-byte read would see 7 and decode)', () => {
    assert.equal(fc(buildFeeConfig({ tiers: [[2n ** 64n + 7n, 1n, 2n, 3n]] })), null);
  });

  it('the threshold is little-endian: 0x0102 reads as 258', () => {
    assert.equal(decoded(fc(buildFeeConfig({ tiers: [[0x0102n, 1n, 2n, 3n]] }))).tiers[0]?.thresholdLamports, 258n);
  });

  const places: readonly (readonly [string, (v: bigint) => Partial<FeeConfigFields>])[] = [
    ['flat lp', (v) => ({ flat: [v, 0n, 0n] })],
    ['flat protocol', (v) => ({ flat: [0n, v, 0n] })],
    ['flat creator', (v) => ({ flat: [0n, 0n, v] })],
    ['tier lp', (v) => ({ tiers: [[0n, v, 0n, 0n]] })],
    ['tier protocol', (v) => ({ tiers: [[0n, 0n, v, 0n]] })],
    ['tier creator', (v) => ({ tiers: [[0n, 0n, 0n, v]] })],
    ['stable lp', (v) => ({ stable: [[0n, v, 0n, 0n]] })],
    ['stable protocol', (v) => ({ stable: [[0n, 0n, v, 0n]] })],
    ['stable creator', (v) => ({ stable: [[0n, 0n, 0n, v]] })],
    ['exotic lp', (v) => ({ exotic: [v, 0n, 0n] as Parts })],
    ['exotic protocol', (v) => ({ exotic: [0n, v, 0n] as Parts })],
    ['exotic creator', (v) => ({ exotic: [0n, 0n, v] as Parts })],
  ];
  for (const [where, put] of places) {
    it(`${where}: 10,000 decodes; 10,001, 2^32 + 5 and 2^64 - 1 are null`, () => {
      assert.deepEqual(fc(buildFeeConfig(put(10_000n))), expectFeeConfig(put(10_000n)));
      for (const v of [10_001n, 2n ** 32n + 5n, U64_MAX]) {
        assert.equal(fc(buildFeeConfig(put(v))), null, `${where} = ${v}`);
      }
    });
  }
});

describe("decodeFeeConfig: the tail after the content ('newer' when not zero) and the length (exactly 4,097)", () => {
  it("a non-zero byte right after the content (177 on the curve shape) or at the last byte (4,096) is 'newer'", () => {
    const b = buildFeeConfig(CURVE_FEE_CONFIG);
    assert.equal(fc(withByte(b, 177, 1)), 'newer');
    assert.equal(fc(withByte(b, 4_096, 1)), 'newer');
    assert.equal(fc(withByte(b, 2_000, 0x80)), 'newer');
  });

  it("the PumpSwap shape: a non-zero byte at 2,097 or 4,096 is 'newer'", () => {
    const b = buildFeeConfig(SWAP_FEE_CONFIG);
    assert.equal(fc(withByte(b, 2_097, 1)), 'newer');
    assert.equal(fc(withByte(b, 4_096, 1)), 'newer');
  });

  it("the last content byte is content, not tail: byte 176 (curve shape) or 2,096 (PumpSwap) set to 1 makes exotic's creator part 2^56 + x: null, not 'newer'", () => {
    assert.equal(fc(withByte(buildFeeConfig(CURVE_FEE_CONFIG), 176, 1)), null);
    assert.equal(fc(withByte(buildFeeConfig(SWAP_FEE_CONFIG), 2_096, 1)), null);
  });

  it("the content end moves with the counts: 2 fee tiers and 1 stable end at 217; byte 216 is content (null when set high), 217 is tail ('newer')", () => {
    const two = buildFeeConfig({ tiers: tiersOf(2), stable: tiersOf(1, 3) });
    assert.equal(feeConfigEnd(2, 1), 217);
    assert.deepEqual(fc(two), expectFeeConfig({ tiers: tiersOf(2), stable: tiersOf(1, 3) }));
    assert.equal(fc(withByte(two, 216, 1)), null, 'the last byte of exotic, set high: a part above 10,000');
    assert.equal(fc(withByte(two, 217, 1)), 'newer', 'the first byte after the content');
  });

  it("lengths: 0..8, 177 (only the content), 2,097 and 4,096 are null; 4,097 decodes; 4,098 (zero tail) and 8,192 are 'newer'", () => {
    for (let len = 0; len <= 8; len += 1) {
      assert.equal(fc(buildFeeConfig(CURVE_FEE_CONFIG, len)), null, `${len} B`);
    }
    assert.equal(fc(buildFeeConfig(CURVE_FEE_CONFIG, 177)), null, '177 B');
    assert.equal(fc(buildFeeConfig(SWAP_FEE_CONFIG, 2_097)), null, '2,097 B');
    assert.equal(fc(buildFeeConfig(CURVE_FEE_CONFIG, 4_096)), null, '4,096 B');
    assert.deepEqual(fc(buildFeeConfig(CURVE_FEE_CONFIG, FEE_CONFIG_LEN)), expectFeeConfig(CURVE_FEE_CONFIG));
    assert.equal(fc(buildFeeConfig(CURVE_FEE_CONFIG, 4_098)), 'newer', '4,098 B');
    assert.equal(fc(buildFeeConfig(CURVE_FEE_CONFIG, 8_192)), 'newer', '8,192 B');
  });
});

describe('decodeFeeConfig: owner, discriminator, inputs, frozen', () => {
  const wrong: readonly (readonly [string, Address])[] = [
    ['pump.fun', PROGRAM.pump],
    ['PumpSwap', PROGRAM.pumpswap],
    ['the system program', PROGRAM.system],
    ['a synthetic key', keyOf(201)],
  ];
  for (const [what, owner] of wrong) {
    it(`an owner of ${what} is null (at 4,097 and 4,098 B)`, () => {
      assert.equal(decodeFeeConfig(owner, buildFeeConfig()), null);
      assert.equal(decodeFeeConfig(owner, buildFeeConfig({}, 4_098)), null);
    });
  }

  it('each discriminator byte changed is null (4,097 and 4,098 B); the pool discriminator is null', () => {
    for (const len of [4_097, 4_098]) {
      const b = buildFeeConfig({}, len);
      for (let i = 0; i < 8; i += 1) {
        assert.equal(fc(withByte(b, i, (b[i] as number) ^ 0x01)), null, `${len} B, byte ${i}`);
      }
    }
    assert.equal(fc(withBytes(buildFeeConfig(), 0, discBytes('pool'))), null);
  });

  it('non-Uint8Array data and a non-string owner are null; a view at byteOffset 5 decodes as its bytes', () => {
    const b = buildFeeConfig(SWAP_FEE_CONFIG);
    assert.equal(decodeFeeConfig(FEES, [...b] as unknown as Uint8Array), null);
    assert.equal(decodeFeeConfig(null as unknown as Address, b), null);
    const big = new Uint8Array(5 + b.length + 3).fill(0x77);
    big.set(b, 5);
    assert.deepEqual(fc(big.subarray(5, 5 + b.length)), expectFeeConfig(SWAP_FEE_CONFIG));
  });

  it('the result, flat, exotic, both arrays and every tier are frozen', () => {
    const f = decoded(fc(buildFeeConfig(SWAP_FEE_CONFIG)));
    assert.ok(isDeepFrozen(f));
    for (const o of [f, f.flat, f.exotic, f.tiers, f.stableTiers, ...f.tiers, ...f.stableTiers]) {
      assert.ok(Object.isFrozen(o));
    }
    assert.throws(() => {
      (f.tiers as unknown[]).pop();
    }, TypeError);
  });
});
