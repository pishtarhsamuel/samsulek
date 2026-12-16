// venues/pump-curve.ts (PHASE3_DESIGN s.16.2, step 3c-2): decodeCurve (BondingCurve, 150 / 166 / 206 B) and
// decodePumpGlobal (Global, exactly 1,104 B), on synthetic bytes built from VERIFIED_FACTS s.13's offsets
// (tests/unit/venues/layouts.ts). Written before the code, without reading it (an independent check). Covers each
// length at its edges, each field at its offset (every field a different value), the strict bools, the zero keys,
// the bps and slot ranges, the owner and each discriminator byte, the input types, and frozen results. Each test name
// says which rule of the contract a failure breaks (s.16.2's planted-bug targets).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import type { Address } from '../../../src/core/solana.ts';
import { decodeCurve, decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import {
  CURVE_BOOLS,
  CURVE_DEFAULTS,
  CURVE_OFF,
  CURVE_SPECS,
  GLOBAL_BOOLS,
  GLOBAL_DEFAULTS,
  GLOBAL_LEN,
  GLOBAL_OFF,
  GLOBAL_SPECS,
  I63_MAX,
  PROGRAM,
  U64_MAX,
  assertTiles,
  buildCurve,
  buildPumpGlobal,
  decoded,
  discBytes,
  expectCurve,
  expectPumpGlobal,
  isDeepFrozen,
  keyBytes,
  keyOf,
  keysFrom,
  leBytes,
  withByte,
  withBytes,
  type CurveFields,
} from './layouts.ts';

const PUMP = PROGRAM.pump;
const curve = (data: Uint8Array): ReturnType<typeof decodeCurve> => decodeCurve(PUMP, data);
const global = (data: Uint8Array): ReturnType<typeof decodePumpGlobal> => decodePumpGlobal(PUMP, data);
const WRONG_OWNERS: readonly (readonly [string, Address])[] = [
  ['PumpSwap', PROGRAM.pumpswap],
  ['pump fees', PROGRAM.pumpFees],
  ['the system program', PROGRAM.system],
  ['SPL Token', PROGRAM.splToken],
  ['a synthetic key', keyOf(200)],
];

describe('the builders follow VERIFIED_FACTS s.13 (a check of the test helper itself)', () => {
  it('the curve table tiles 8..206 and puts the contract offsets where s.13 says', () => {
    assertTiles(CURVE_SPECS, 8, 206, 'BondingCurve');
    assert.deepEqual(
      [CURVE_OFF.complete, CURVE_OFF.creator, CURVE_OFF.mayhem, CURVE_OFF.cashback, CURVE_OFF.quoteMint, CURVE_OFF.creatorFeeBps],
      [48, 49, 81, 82, 83, 115],
    );
    assert.deepEqual([CURVE_OFF.canEditCreatorFee, CURVE_OFF.isHolderReward, CURVE_OFF.initialVirtualQuote], [123, 124, 142]);
    assert.deepEqual([CURVE_OFF.postCompleteBaseOut, CURVE_OFF.postCompleteQuoteIn, CURVE_OFF.createdAtSlot, CURVE_OFF.taxExemptCreator], [150, 158, 166, 174]);
    assert.deepEqual([...buildCurve(206).subarray(0, 8)], [...discBytes('curve')]);
  });

  it('the Global table tiles 8..1,104 and puts block0_tax_bps at 1,096 and fee_recipients at 162', () => {
    assertTiles(GLOBAL_SPECS, 8, GLOBAL_LEN, 'Global');
    assert.deepEqual([GLOBAL_OFF.feeRecipient, GLOBAL_OFF.feeRecipients, GLOBAL_OFF.block0TaxBps, GLOBAL_OFF.initialized], [41, 162, 1_096, 8]);
    assert.equal(buildPumpGlobal().length, 1_104);
  });
});

describe('decodeCurve: every field at its offset (VERIFIED_FACTS s.13 "U20: BondingCurve layout")', () => {
  it('a 206 B curve decodes to exactly the contract fields, each a different value (a swapped or shifted offset fails)', () => {
    assert.deepEqual(curve(buildCurve(206)), expectCurve(206));
    assert.deepEqual(curve(buildCurve(206)), {
      virtualToken: 1_002_345_678_901_234n,
      virtualQuote: 32_109_876_543n,
      realToken: 722_445_678_901_234n,
      realQuote: 2_109_876_543n,
      supply: 1_000_000_000_000_000n,
      complete: false,
      creator: keyOf(1),
      mayhem: false,
      cashback: false,
      quoteMint: keyOf(2),
      creatorFeeBps: 77,
      createdAtSlot: 478_988_515n,
      bytes: 206,
    });
  });

  it('the amounts are bigints and creatorFeeBps a number', () => {
    const c = decoded(curve(buildCurve(206)));
    for (const v of [c.virtualToken, c.virtualQuote, c.realToken, c.realQuote, c.supply, c.createdAtSlot]) {
      assert.equal(typeof v, 'bigint');
    }
    assert.equal(typeof c.creatorFeeBps, 'number');
    assert.equal(typeof c.bytes, 'number');
  });

  const U64_FIELDS = ['virtualToken', 'virtualQuote', 'realToken', 'realQuote', 'supply'] as const;
  for (const name of U64_FIELDS) {
    it(`${name} is a whole little-endian u64: 2^64 - 1, 0x0807060504030201 and 2^53 + 1 read back exactly, the others unchanged`, () => {
      for (const v of [U64_MAX, 0x0807060504030201n, 2n ** 53n + 1n, 0n, 1n]) {
        assert.deepEqual(curve(buildCurve(206, { [name]: v })), expectCurve(206, { [name]: v }), `${name} = ${v}`);
      }
    });
  }

  it('each bool alone: only byte 48 set is complete, 81 mayhem, 82 cashback; 123 and 124 (not returned) change nothing', () => {
    const base = expectCurve(206);
    assert.deepEqual(curve(buildCurve(206, { complete: 1 })), { ...base, complete: true });
    assert.deepEqual(curve(buildCurve(206, { mayhem: 1 })), { ...base, mayhem: true });
    assert.deepEqual(curve(buildCurve(206, { cashback: 1 })), { ...base, cashback: true });
    assert.deepEqual(curve(buildCurve(206, { canEditCreatorFee: 1 })), base);
    assert.deepEqual(curve(buildCurve(206, { isHolderReward: 1 })), base);
    assert.deepEqual(curve(buildCurve(206, { complete: 1, mayhem: 1, cashback: 1, canEditCreatorFee: 1, isHolderReward: 1 })), {
      ...base,
      complete: true,
      mayhem: true,
      cashback: true,
    });
  });

  it('a zero creator reads as null, a zero quote_mint as null (SOL); the other fields are unchanged', () => {
    const base = expectCurve(206);
    assert.deepEqual(curve(buildCurve(206, { creator: null })), { ...base, creator: null });
    assert.deepEqual(curve(buildCurve(206, { quoteMint: null })), { ...base, quoteMint: null });
    assert.deepEqual(curve(buildCurve(206, { creator: null, quoteMint: null })), { ...base, creator: null, quoteMint: null });
  });

  it('a key with one non-zero byte is not the zero key (the first or the last byte of creator and of quote_mint)', () => {
    for (const at of [0, 31]) {
      const k = new Uint8Array(32);
      k[at] = 1;
      const c = decoded(curve(buildCurve(206, { creator: k, quoteMint: k })));
      assert.equal(c.creator, base58Of(k));
      assert.equal(c.quoteMint, base58Of(k));
    }
  });

  it('the fields not returned hold anything (creator_fee, protocol_fees, depth, initial quote, post-complete, tax_exempt_creator)', () => {
    const busy: Partial<CurveFields> = {
      creatorFee: U64_MAX,
      protocolFees: U64_MAX,
      depth: 255,
      initialVirtualQuote: U64_MAX,
      postCompleteBaseOut: U64_MAX,
      postCompleteQuoteIn: U64_MAX,
      taxExemptCreator: keyBytes(250),
    };
    assert.deepEqual(curve(buildCurve(206, busy)), expectCurve(206));
    assert.deepEqual(curve(buildCurve(206, { ...busy, taxExemptCreator: null })), expectCurve(206));
  });

  it('creatorFeeBps 0, 30, 100 and 10,000 decode; 10,001 and 2^64 - 1 make the account null', () => {
    for (const v of [0n, 30n, 100n, 10_000n]) {
      assert.equal(decoded(curve(buildCurve(206, { creatorFeeBps: v }))).creatorFeeBps, Number(v));
    }
    for (const v of [10_001n, 65_535n, U64_MAX]) {
      assert.equal(curve(buildCurve(206, { creatorFeeBps: v })), null, `creator_fee_bps ${v}`);
    }
  });

  it('creatorFeeBps is read as all 8 bytes: 2^32 + 30 and 2^56 + 30 (low bytes 30) make the account null', () => {
    assert.equal(curve(buildCurve(206, { creatorFeeBps: 2n ** 32n + 30n })), null);
    assert.equal(curve(buildCurve(206, { creatorFeeBps: 2n ** 56n + 30n })), null);
    assert.equal(curve(buildCurve(150, { creatorFeeBps: 2n ** 32n + 30n })), null, 'on the 150 B layout too');
  });

  it('createdAtSlot (206 B only): 0 reads as null (no tax); 1 and 2^63 - 1 read back; 2^63 and 2^64 - 1 make the account null', () => {
    assert.equal(decoded(curve(buildCurve(206, { createdAtSlot: 0n }))).createdAtSlot, null);
    assert.equal(decoded(curve(buildCurve(206, { createdAtSlot: 1n }))).createdAtSlot, 1n);
    assert.equal(decoded(curve(buildCurve(206, { createdAtSlot: I63_MAX }))).createdAtSlot, I63_MAX);
    assert.equal(curve(buildCurve(206, { createdAtSlot: I63_MAX + 1n })), null);
    assert.equal(curve(buildCurve(206, { createdAtSlot: U64_MAX })), null);
  });

  it('createdAtSlot is null on the 150 and 166 B layouts (and on lengths that use them)', () => {
    for (const len of [150, 151, 165, 166, 167, 205]) {
      assert.equal(decoded(curve(buildCurve(len)), `${len} B`).createdAtSlot, null, `${len} B`);
    }
  });
});

describe('decodeCurve: lengths (s.16.2: the longest of 150, 166, 206 B that fits, every byte past it 0; past 206 newer)', () => {
  it('every length from 0 to 149 (a valid curve cut short) is null', () => {
    const full = buildCurve(206);
    for (let len = 0; len < 150; len += 1) {
      assert.equal(curve(full.slice(0, len)), null, `${len} B`);
    }
  });

  it('150 B decodes as the 150 B layout (bytes 150, no slot)', () => {
    assert.deepEqual(curve(buildCurve(150)), expectCurve(150));
    assert.equal(decoded(curve(buildCurve(150))).bytes, 150);
  });

  it('151 B with byte 150 = 0 decodes as the 150 B layout (bytes 151); with byte 150 = 1 it is null (a part of a field)', () => {
    const c151 = buildCurve(151);
    assert.deepEqual(curve(c151), expectCurve(151));
    assert.equal(curve(withByte(c151, 150, 1)), null);
    assert.equal(curve(withByte(c151, 150, 0x80)), null);
  });

  it('every length 151..165: a zero tail decodes (150 B layout); a non-zero first or last tail byte is null', () => {
    for (let len = 151; len <= 165; len += 1) {
      const c = buildCurve(len);
      assert.deepEqual(curve(c), expectCurve(len), `${len} B, zero tail`);
      assert.equal(curve(withByte(c, 150, 1)), null, `${len} B, byte 150`);
      assert.equal(curve(withByte(c, len - 1, 1)), null, `${len} B, last byte`);
    }
  });

  it('165 B with a whole post_complete_base_out (150..158) is null: 158..165 is still a part of the next field', () => {
    const c = withBytes(buildCurve(165), 150, leBytes(5_555_555n, 8));
    assert.equal(curve(c), null);
  });

  it('166 B decodes as the 166 B layout, its post-complete fields (150..166) holding data', () => {
    const c = buildCurve(166, { postCompleteBaseOut: U64_MAX, postCompleteQuoteIn: 1n });
    assert.deepEqual(curve(c), expectCurve(166));
    assert.equal(decoded(curve(c)).bytes, 166);
  });

  it('167 B with byte 166 = 0 decodes as the 166 B layout (bytes 167); with byte 166 non-zero it is null', () => {
    const c167 = buildCurve(167);
    assert.deepEqual(curve(c167), expectCurve(167));
    assert.equal(curve(withByte(c167, 166, 1)), null);
    assert.equal(curve(withByte(c167, 166, 0xff)), null);
  });

  it('every length 167..205: a zero tail decodes (166 B layout); a non-zero first or last tail byte is null', () => {
    for (let len = 167; len <= 205; len += 1) {
      const c = buildCurve(len);
      assert.deepEqual(curve(c), expectCurve(len), `${len} B, zero tail`);
      assert.equal(curve(withByte(c, 166, 1)), null, `${len} B, byte 166`);
      assert.equal(curve(withByte(c, len - 1, 1)), null, `${len} B, last byte`);
    }
  });

  it('205 B holding a created_at_slot at 166..174 is null (tax_exempt_creator cut short): never read as a 206 B layout', () => {
    const c = withBytes(buildCurve(205), 166, leBytes(478_988_515n, 8));
    assert.equal(curve(c), null);
  });

  it('206 B decodes as the 206 B layout (bytes 206, the slot read)', () => {
    assert.deepEqual(curve(buildCurve(206)), expectCurve(206));
    assert.equal(decoded(curve(buildCurve(206))).createdAtSlot, CURVE_DEFAULTS.createdAtSlot);
  });

  it("207 B is 'newer', with a zero tail and with a non-zero one; so are 208, 300 and 10,000 B", () => {
    assert.equal(curve(buildCurve(207)), 'newer');
    assert.equal(curve(withByte(buildCurve(207), 206, 1)), 'newer');
    for (const len of [208, 300, 10_000]) {
      assert.equal(curve(buildCurve(len)), 'newer', `${len} B`);
    }
  });
});

describe('decodeCurve: strict bools (Borsh: a byte other than 0 or 1 makes the account null)', () => {
  for (const at of CURVE_BOOLS) {
    it(`byte ${at} = 2, 0x80 or 0xff is null on every layout (150, 166, 206 B); 1 decodes`, () => {
      for (const len of [150, 166, 206]) {
        const c = buildCurve(len);
        for (const v of [2, 0x80, 0xff]) {
          assert.equal(curve(withByte(c, at, v)), null, `${len} B, byte ${at} = ${v}`);
        }
        assert.notEqual(curve(withByte(c, at, 1)), null, `${len} B, byte ${at} = 1`);
        assert.notEqual(curve(withByte(c, at, 1)), 'newer');
      }
    });
  }
});

describe('decodeCurve: owner, discriminator, input types', () => {
  for (const [what, owner] of WRONG_OWNERS) {
    it(`an owner of ${what} is null at 150, 166, 206 B and at 207 B (null, not 'newer')`, () => {
      for (const len of [150, 166, 206, 207]) {
        assert.equal(decodeCurve(owner, buildCurve(len)), null, `${len} B`);
      }
    });
  }

  it("each discriminator byte changed (xor 0x01, xor 0x80, xor 0xff) is null, at 206 B and at 207 B (not 'newer')", () => {
    for (const len of [206, 207]) {
      const c = buildCurve(len);
      for (let i = 0; i < 8; i += 1) {
        for (const x of [0x01, 0x80, 0xff]) {
          assert.equal(curve(withByte(c, i, (c[i] as number) ^ x)), null, `${len} B, byte ${i} xor ${x}`);
        }
      }
    }
  });

  it("another pump account's discriminator (Global's) on curve bytes is null", () => {
    assert.equal(curve(withBytes(buildCurve(206), 0, discBytes('global'))), null);
  });

  it('data that is not a Uint8Array is null (an array, an ArrayBuffer, a DataView, a string, undefined, null)', () => {
    const c = buildCurve(206);
    for (const d of [[...c], c.buffer, new DataView(c.buffer), base58Of(c), undefined, null]) {
      assert.equal(decodeCurve(PUMP, d as unknown as Uint8Array), null, Object.prototype.toString.call(d));
    }
  });

  it("an owner that is not a string is null (undefined, null, a number, the owner's bytes)", () => {
    for (const o of [undefined, null, 42, keyBytes(1)]) {
      assert.equal(decodeCurve(o as unknown as Address, buildCurve(206)), null, String(o));
    }
  });

  it('a Buffer and a view into a larger buffer (byteOffset 13) decode as the bytes themselves', () => {
    const c = buildCurve(206);
    assert.deepEqual(curve(Buffer.from(c)), expectCurve(206));
    const big = new Uint8Array(13 + 206 + 7).fill(0xee);
    big.set(c, 13);
    assert.deepEqual(curve(big.subarray(13, 13 + 206)), expectCurve(206));
  });

  it('the input bytes are not changed', () => {
    const c = buildCurve(206);
    const before = c.slice();
    curve(c);
    assert.deepEqual(c, before);
  });
});

describe('decodeCurve: the result is frozen', () => {
  it('on every layout; writing a field throws (ES modules are strict)', () => {
    for (const len of [150, 166, 206]) {
      const c = decoded(curve(buildCurve(len)));
      assert.ok(Object.isFrozen(c) && isDeepFrozen(c), `${len} B`);
      assert.throws(() => {
        (c as { bytes: number }).bytes = 1;
      }, TypeError);
    }
  });
});

// ---------------------------------------------------------------- Global

describe('decodePumpGlobal: fields (VERIFIED_FACTS s.13 "U20: Global layout")', () => {
  // step 3f-1 (PHASE3_DESIGN s.19.1): buybackRecipients (741..997) added to the exact shape; the rest as reviewed
  it('1,104 B decodes to exactly { block0TaxBps, feeRecipients, buybackRecipients }: 100 bps and the 8 recipients of each list in order', () => {
    assert.deepEqual(global(buildPumpGlobal()), expectPumpGlobal());
    assert.deepEqual(global(buildPumpGlobal()), {
      block0TaxBps: 100,
      feeRecipients: [keyOf(11), ...keysFrom(13, 7).map((k) => base58Of(k))],
      buybackRecipients: keysFrom(31, 8).map((k) => base58Of(k)),
    });
  });

  it('feeRecipients: fee_recipient (41..73) first, then fee_recipients[0..6] (162..386) in their order', () => {
    const g = decoded(global(buildPumpGlobal({ feeRecipient: keyBytes(150), feeRecipients: keysFrom(151, 7) })));
    assert.deepEqual(g.feeRecipients, [keyOf(150), keyOf(151), keyOf(152), keyOf(153), keyOf(154), keyOf(155), keyOf(156), keyOf(157)]);
  });

  it('zero keys are dropped and the order kept: fee_recipient zero; fee_recipients[2] and [6] zero; all zero gives []', () => {
    assert.deepEqual(decoded(global(buildPumpGlobal({ feeRecipient: null }))).feeRecipients, keysFrom(13, 7).map((k) => base58Of(k)));
    const holes = keysFrom(13, 7).map((k, i) => (i === 2 || i === 6 ? null : k));
    assert.deepEqual(decoded(global(buildPumpGlobal({ feeRecipients: holes }))).feeRecipients, [keyOf(11), keyOf(13), keyOf(14), keyOf(16), keyOf(17), keyOf(18)]);
    const none = decoded(global(buildPumpGlobal({ feeRecipient: null, feeRecipients: Array.from({ length: 7 }, () => null) })));
    assert.deepEqual(none.feeRecipients, []);
  });

  it('the neighbours are not recipients: authority, withdraw, reserved and buyback recipients, the quote mint, authorities', () => {
    const g = decoded(global(buildPumpGlobal()));
    const others = [10, 12, 20, 21, 22, 23, ...Array.from({ length: 7 }, (_v, i) => 24 + i), ...Array.from({ length: 8 }, (_v, i) => 31 + i), 39, 40].map(keyOf);
    for (const k of others) {
      assert.ok(!g.feeRecipients.includes(k), 'not a fee recipient');
    }
    assert.equal(g.feeRecipients.length, 8);
  });

  it('block0TaxBps 0, 100 and 10,000 decode (numbers); 10,001, 2^32 + 100 and 2^64 - 1 make the account null', () => {
    for (const v of [0n, 100n, 10_000n]) {
      const g = decoded(global(buildPumpGlobal({ block0TaxBps: v })));
      assert.equal(g.block0TaxBps, Number(v));
      assert.equal(typeof g.block0TaxBps, 'number');
    }
    for (const v of [10_001n, 2n ** 32n + 100n, U64_MAX]) {
      assert.equal(global(buildPumpGlobal({ block0TaxBps: v })), null, `block0_tax_bps ${v}`);
    }
  });

  it('initialized (byte 8) must be 1: 0 and 2 are null', () => {
    assert.equal(global(buildPumpGlobal({ initialized: 0 })), null);
    assert.equal(global(buildPumpGlobal({ initialized: 2 })), null);
    assert.notEqual(global(buildPumpGlobal({ initialized: 1 })), null);
  });

  it('the other u64 fields are not bps and are not range-checked (migration fee 15,000,001, supply 1e15, 2^64 - 1)', () => {
    const g = buildPumpGlobal({ poolMigrationFee: U64_MAX, feeBasisPoints: U64_MAX, buybackBasisPoints: U64_MAX, maxCurveDepth: 255 });
    assert.deepEqual(global(g), expectPumpGlobal());
  });
});

describe('decodePumpGlobal: strict bools, lengths, owner, discriminator, frozen', () => {
  for (const at of GLOBAL_BOOLS) {
    it(`byte ${at} = 2 or 0xff is null${at === 8 ? ' (initialized)' : ''}`, () => {
      for (const v of [2, 0xff]) {
        assert.equal(global(withByte(buildPumpGlobal(), at, v)), null, `byte ${at} = ${v}`);
      }
    });
  }

  it('the six flags at 0 decode (only initialized must be 1)', () => {
    const flagsOff = {
      enableMigrate: 0,
      createV2Enabled: 0,
      mayhemModeEnabled: 0,
      isCashbackEnabled: 0,
      creatorFeeConfigurable: 0,
      isHolderRewardEnabled: 0,
    };
    assert.deepEqual(global(buildPumpGlobal(flagsOff)), expectPumpGlobal());
  });

  it("lengths: 0..8, 1,096 (the old layout: the tax would read 0) and 1,103 are null; 1,104 decodes; 1,105 is 'newer'", () => {
    for (let len = 0; len <= 8; len += 1) {
      assert.equal(global(buildPumpGlobal({}, len)), null, `${len} B`);
    }
    assert.equal(global(buildPumpGlobal({}, 1_096)), null, '1,096 B');
    assert.equal(global(buildPumpGlobal({}, 1_103)), null, '1,103 B');
    assert.deepEqual(global(buildPumpGlobal({}, 1_104)), expectPumpGlobal());
    assert.equal(global(buildPumpGlobal({}, 1_105)), 'newer', '1,105 B, zero tail');
    assert.equal(global(withByte(buildPumpGlobal({}, 1_105), 1_104, 1)), 'newer', '1,105 B, non-zero tail');
    assert.equal(global(buildPumpGlobal({}, 2_048)), 'newer', '2,048 B');
  });

  for (const [what, owner] of WRONG_OWNERS) {
    it(`an owner of ${what} is null (at 1,104 and 1,105 B)`, () => {
      assert.equal(decodePumpGlobal(owner, buildPumpGlobal()), null);
      assert.equal(decodePumpGlobal(owner, buildPumpGlobal({}, 1_105)), null);
    });
  }

  it("each discriminator byte changed is null (1,104 and 1,105 B); the curve's discriminator is null", () => {
    for (const len of [1_104, 1_105]) {
      const g = buildPumpGlobal({}, len);
      for (let i = 0; i < 8; i += 1) {
        assert.equal(global(withByte(g, i, (g[i] as number) ^ 0x01)), null, `${len} B, byte ${i}`);
      }
    }
    assert.equal(global(withBytes(buildPumpGlobal(), 0, discBytes('curve'))), null);
  });

  it('a curve is not a Global and a Global is not a curve', () => {
    assert.equal(global(buildCurve(206)), null);
    assert.equal(curve(buildPumpGlobal()), null);
  });

  it('non-Uint8Array data and a non-string owner are null', () => {
    assert.equal(decodePumpGlobal(PUMP, [...buildPumpGlobal()] as unknown as Uint8Array), null);
    assert.equal(decodePumpGlobal(undefined as unknown as Address, buildPumpGlobal()), null);
  });

  it('the result and its feeRecipients array are frozen', () => {
    const g = decoded(global(buildPumpGlobal()));
    assert.ok(Object.isFrozen(g) && Object.isFrozen(g.feeRecipients) && isDeepFrozen(g));
    assert.throws(() => {
      (g.feeRecipients as Address[]).push(keyOf(1));
    }, TypeError);
  });
});
