// Step 3f-1 (PHASE3_DESIGN s.19.1 and s.19.17; VERIFIED_FACTS s.18): the fields the sell probe needs from three
// reviewed 3c-2 decoders. SwapPool.cashback is is_cashback_coin, byte 244 (already one of the pool's strict bools);
// SwapGlobalConfig.buybackRecipients is buyback_fee_recipients[8] at 643..899, PumpGlobal.buybackRecipients the same
// list at 741..997: 8 x 32 bytes each, zero keys dropped, the rest in their order. Written before the code from s.19's
// and s.18's text (D14), on the synthetic builders of layouts.ts: every key is made at run time from bytes, so no
// person's address is in this file (D13). Each test names the s.19.17 planted bug it is aimed at ("P: ...").
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { base58Of } from '../../../src/core/encode.ts';
import type { Address } from '../../../src/core/solana.ts';
import { decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import {
  GLOBAL_CONFIG_OFF,
  GLOBAL_CONFIG_SPECS,
  GLOBAL_OFF,
  GLOBAL_SPECS,
  POOL_BOOLS,
  POOL_OFF,
  PROGRAM,
  U64_MAX,
  buildPumpGlobal,
  buildSwapGlobalConfig,
  buildSwapPool,
  decoded,
  endOf,
  expectPumpGlobal,
  expectSwapGlobalConfig,
  expectSwapPool,
  isDeepFrozen,
  keyBytes,
  keyOf,
  keysFrom,
  withByte,
  type Key,
} from './layouts.ts';

const pool = (data: Uint8Array): ReturnType<typeof decodeSwapPool> => decodeSwapPool(PROGRAM.pumpswap, data);
const gc = (data: Uint8Array): ReturnType<typeof decodeSwapGlobalConfig> => decodeSwapGlobalConfig(PROGRAM.pumpswap, data);
const global = (data: Uint8Array): ReturnType<typeof decodePumpGlobal> => decodePumpGlobal(PROGRAM.pump, data);
const tags = (first: number, n: number): Address[] => Array.from({ length: n }, (_v, i) => keyOf(first + i));
const zeros = (n: number): Key[] => Array.from({ length: n }, () => null);
/** A key whose only non-zero byte is `at` (so a read one byte off sees zero, or another key). */
function lonelyByte(at: number, v = 1): Uint8Array {
  const k = new Uint8Array(32);
  k[at] = v;
  return k;
}
const POOL_LENGTHS = [287, 300, 301] as const;

// ---------------------------------------------------------------- SwapPool.cashback

describe('SwapPool.cashback: is_cashback_coin at byte 244 (VERIFIED_FACTS s.18; s.19.1)', () => {
  it('the builder puts is_cashback_coin at 244, between is_mayhem_mode (243) and virtual_quote_reserves (245) (a check of the test helper)', () => {
    assert.deepEqual([POOL_OFF.mayhem, POOL_OFF.cashback, POOL_OFF.virtualQuoteReserves], [243, 244, 245]);
    assert.ok(POOL_BOOLS.includes(244), 'byte 244 is one of the strict bools the reviewed decoder already checks');
  });

  it('byte 244 = 0 reads cashback false and 1 reads true, a boolean, at 287, 300 and 301 B', () => {
    for (const len of POOL_LENGTHS) {
      const off = decoded(pool(buildSwapPool(len, { cashback: 0 })), `${len} B, byte 244 = 0`);
      const on = decoded(pool(buildSwapPool(len, { cashback: 1 })), `${len} B, byte 244 = 1`);
      assert.equal(off.cashback, false, `${len} B, byte 244 = 0`);
      assert.equal(on.cashback, true, `${len} B, byte 244 = 1`);
      assert.equal(typeof on.cashback, 'boolean');
    }
  });

  it("byte 244 = 2 makes the whole pool null: the decoder's existing malformed-bool answer, the same as 2 at 243, 269 or 270", () => {
    for (const len of POOL_LENGTHS) {
      assert.equal(pool(withByte(buildSwapPool(len), 244, 2)), null, `${len} B, byte 244 = 2`);
      for (const other of POOL_BOOLS.filter((b) => b !== 244)) {
        assert.equal(pool(withByte(buildSwapPool(len), other, 2)), null, `${len} B, byte ${other} = 2: the same answer`);
      }
    }
  });

  it('byte 244 = 3, 0x80 and 0xff are null too (no cashback value is guessed from a malformed byte)', () => {
    for (const v of [3, 0x80, 0xff]) {
      assert.equal(pool(withByte(buildSwapPool(301), 244, v)), null, `byte 244 = ${v}`);
    }
  });

  it('P: read at 243 (the mayhem byte): mayhem 1 with cashback 0 reads cashback false, mayhem 0 with cashback 1 reads true, both set both true', () => {
    for (const len of POOL_LENGTHS) {
      const mayhemOnly = decoded(pool(buildSwapPool(len, { mayhem: 1, cashback: 0 })));
      assert.deepEqual([mayhemOnly.mayhem, mayhemOnly.cashback], [true, false], `${len} B, mayhem only`);
      const cashbackOnly = decoded(pool(buildSwapPool(len, { mayhem: 0, cashback: 1 })));
      assert.deepEqual([cashbackOnly.mayhem, cashbackOnly.cashback], [false, true], `${len} B, cashback only`);
      const both = decoded(pool(buildSwapPool(len, { mayhem: 1, cashback: 1 })));
      assert.deepEqual([both.mayhem, both.cashback], [true, true], `${len} B, both`);
    }
  });

  it('a read at 245 (the low byte of virtual_quote_reserves) is caught: low byte 1 with cashback 0 reads false; low byte 0 with cashback 1 reads true', () => {
    const lowOne = decoded(pool(buildSwapPool(301, { cashback: 0, virtualQuoteReserves: 1n })));
    assert.equal(lowOne.cashback, false);
    const lowZero = decoded(pool(buildSwapPool(301, { cashback: 1, virtualQuoteReserves: 256n })));
    assert.equal(lowZero.cashback, true);
  });

  it('cashback moves nothing else: the pool with byte 244 at 1 equals the pool at 0 but for cashback (each length)', () => {
    for (const len of POOL_LENGTHS) {
      const off = decoded(pool(buildSwapPool(len, { cashback: 0 })));
      const on = decoded(pool(buildSwapPool(len, { cashback: 1 })));
      assert.deepEqual(on, { ...off, cashback: true }, `${len} B`);
      assert.deepEqual(on, { ...expectSwapPool(len), cashback: true }, `${len} B, the contract's shape`);
    }
  });

  it('the result stays deeply frozen with the new field', () => {
    const p = decoded(pool(buildSwapPool(301, { cashback: 1 })));
    assert.equal(p.cashback, true);
    assert.ok(Object.isFrozen(p) && isDeepFrozen(p));
    assert.throws(() => {
      (p as { cashback: boolean }).cashback = false;
    }, TypeError);
  });
});

// ---------------------------------------------------------------- the two buyback lists

interface BuybackCase {
  readonly name: string;
  /** Where the list starts and ends (VERIFIED_FACTS s.18). */
  readonly from: number;
  readonly to: number;
  /** The neighbour bytes: the bool just before the list and the u64 just after it. */
  readonly boolBefore: number;
  /** Decodes an account built from these list fields; the list read back, and the protocol list read back. */
  readonly read: (fields: { buyback?: readonly Key[]; protocol?: readonly Key[] }) => { buyback: readonly Address[]; protocol: readonly Address[] };
  /** The decoded value of the default account (for frozen checks and malformed-account checks). */
  readonly decodeDefault: () => { readonly buybackRecipients: readonly Address[] } & object;
  /** The default buyback and protocol tags (layouts.ts). */
  readonly defaultBuyback: readonly Address[];
  readonly defaultProtocol: readonly Address[];
  /** The other key lists and keys in the account (none of them is a buyback recipient). */
  readonly others: readonly Address[];
  /** The account with the list zero, every neighbour byte set: the bool before at 1, the u64 after at 2^64 - 1. */
  readonly zeroListLoudNeighbours: () => readonly Address[];
  /** The protocol list the planted bug would read instead. */
  readonly protocolName: string;
}

const SWAP_CASE: BuybackCase = {
  name: 'SwapGlobalConfig.buybackRecipients (PumpSwap GlobalConfig, buyback_fee_recipients[8] at 643..899)',
  from: 643,
  to: 899,
  boolBefore: 642,
  read: (f) => {
    const g = decoded(gc(buildSwapGlobalConfig({ ...(f.buyback ? { buybackFeeRecipients: f.buyback } : {}), ...(f.protocol ? { protocolFeeRecipients: f.protocol } : {}) })));
    return { buyback: g.buybackRecipients, protocol: g.protocolFeeRecipients };
  },
  decodeDefault: () => decoded(gc(buildSwapGlobalConfig())),
  defaultBuyback: tags(89, 8),
  defaultProtocol: tags(71, 8),
  others: [70, ...Array.from({ length: 8 }, (_v, i) => 71 + i), 79, 80, 81, ...Array.from({ length: 7 }, (_v, i) => 82 + i), 97].map(keyOf),
  zeroListLoudNeighbours: () =>
    decoded(gc(buildSwapGlobalConfig({ buybackFeeRecipients: zeros(8), isCashbackEnabled: 1, buybackBasisPoints: U64_MAX, boostAuthority: keyBytes(97) }))).buybackRecipients,
  protocolName: 'protocol_fee_recipients[8] (57..313)',
};

const PUMP_CASE: BuybackCase = {
  name: 'PumpGlobal.buybackRecipients (pump.fun Global, buyback_fee_recipients[8] at 741..997)',
  from: 741,
  to: 997,
  boolBefore: 740,
  read: (f) => {
    // the "protocol list" of Global is fee_recipient (41..73) then fee_recipients[7] (162..386): 8 keys in all
    const protocol = f.protocol === undefined ? {} : { feeRecipient: f.protocol[0] ?? null, feeRecipients: f.protocol.slice(1) };
    const g = decoded(global(buildPumpGlobal({ ...(f.buyback ? { buybackFeeRecipients: f.buyback } : {}), ...protocol })));
    return { buyback: g.buybackRecipients, protocol: g.feeRecipients };
  },
  decodeDefault: () => decoded(global(buildPumpGlobal())),
  defaultBuyback: tags(31, 8),
  defaultProtocol: [keyOf(11), ...tags(13, 7)],
  others: [10, 11, ...Array.from({ length: 7 }, (_v, i) => 13 + i), 12, 20, 21, 22, 23, ...Array.from({ length: 7 }, (_v, i) => 24 + i), 39, 40].map(keyOf),
  zeroListLoudNeighbours: () =>
    decoded(global(buildPumpGlobal({ buybackFeeRecipients: zeros(8), isCashbackEnabled: 1, buybackBasisPoints: U64_MAX, initialVirtualQuoteReserves: U64_MAX }))).buybackRecipients,
  protocolName: 'fee_recipient (41..73) and fee_recipients[7] (162..386)',
};

describe('the builders put each buyback list where VERIFIED_FACTS s.18 says (a check of the test helper itself)', () => {
  it('GlobalConfig: buyback_fee_recipients is 8 keys from 643 to 899, after is_cashback_enabled (642), before buyback_basis_points (899)', () => {
    const spec = GLOBAL_CONFIG_SPECS.find((s) => s.name === 'buybackFeeRecipients');
    assert.ok(spec !== undefined);
    assert.deepEqual([spec.off, spec.count, endOf(spec)], [643, 8, 899]);
    assert.deepEqual([GLOBAL_CONFIG_OFF.isCashbackEnabled, GLOBAL_CONFIG_OFF.buybackBasisPoints, GLOBAL_CONFIG_OFF.protocolFeeRecipients], [642, 899, 57]);
  });

  it('Global: buyback_fee_recipients is 8 keys from 741 to 997, after is_cashback_enabled (740), before buyback_basis_points (997)', () => {
    const spec = GLOBAL_SPECS.find((s) => s.name === 'buybackFeeRecipients');
    assert.ok(spec !== undefined);
    assert.deepEqual([spec.off, spec.count, endOf(spec)], [741, 8, 997]);
    assert.deepEqual([GLOBAL_OFF.isCashbackEnabled, GLOBAL_OFF.buybackBasisPoints, GLOBAL_OFF.feeRecipients], [740, 997, 162]);
  });
});

for (const c of [SWAP_CASE, PUMP_CASE]) {
  describe(c.name, () => {
    it('the default account reads its eight buyback recipients in order, and the expected shape (layouts.ts) agrees', () => {
      assert.deepEqual(c.read({}).buyback, c.defaultBuyback);
      assert.deepEqual(c.decodeDefault(), c === SWAP_CASE ? expectSwapGlobalConfig() : expectPumpGlobal());
    });

    it(`P: off by 32 either way: eight fresh keys (tags 150..157) read back as exactly those eight, first to last`, () => {
      const got = c.read({ buyback: keysFrom(150, 8) }).buyback;
      assert.deepEqual(got, tags(150, 8));
      assert.equal(got[0], keyOf(150), `slot 0 is bytes ${c.from}..${c.from + 32}`);
      assert.equal(got[7], keyOf(157), `slot 7 is bytes ${c.to - 32}..${c.to}`);
    });

    it('the order is the account\'s: the eight keys written in reverse read back in reverse (never sorted)', () => {
      const reversed = keysFrom(150, 8).reverse();
      assert.deepEqual(c.read({ buyback: reversed }).buyback, tags(150, 8).reverse());
    });

    it(`P: the protocol list read instead (${c.protocolName}): protocol keys all zero and the buyback list set gives the buyback list; the buyback list zero and the protocol keys set gives []`, () => {
      assert.deepEqual(c.read({ buyback: keysFrom(150, 8), protocol: zeros(8) }).buyback, tags(150, 8));
      assert.deepEqual(c.read({ buyback: zeros(8), protocol: keysFrom(170, 8) }).buyback, []);
      const both = c.read({ buyback: keysFrom(150, 8), protocol: keysFrom(170, 8) });
      assert.deepEqual(both.buyback, tags(150, 8));
      assert.deepEqual(both.protocol, tags(170, 8), 'the protocol list is unchanged by the new field');
    });

    it('no other key of the account is a buyback recipient (the protocol, reserved and authority keys of layouts.ts)', () => {
      const got = c.read({}).buyback;
      for (const k of c.others) {
        assert.ok(!got.includes(k), `${k} is not a buyback recipient`);
      }
      assert.deepEqual(c.read({}).protocol, c.defaultProtocol, 'and the protocol list is still the protocol list');
    });

    it('P: zero keys kept: slots 0, 3 and 7 zero give the other five, in order', () => {
      const holes = keysFrom(150, 8).map((k, i) => (i === 0 || i === 3 || i === 7 ? null : k));
      assert.deepEqual(c.read({ buyback: holes }).buyback, [151, 152, 154, 155, 156].map(keyOf));
    });

    it('zero keys between non-zero ones keep the order of the rest: slots 1, 2 and 5 zero; only slot 7 set; only slot 0 set', () => {
      const between = keysFrom(150, 8).map((k, i) => (i === 1 || i === 2 || i === 5 ? null : k));
      assert.deepEqual(c.read({ buyback: between }).buyback, [150, 153, 154, 156, 157].map(keyOf));
      assert.deepEqual(c.read({ buyback: [...zeros(7), keyBytes(157)] }).buyback, [keyOf(157)]);
      assert.deepEqual(c.read({ buyback: [keyBytes(150), ...zeros(7)] }).buyback, [keyOf(150)]);
    });

    it('a single non-zero key in any one of the eight slots reads as exactly that key', () => {
      for (let slot = 0; slot < 8; slot += 1) {
        const list = zeros(8);
        list[slot] = keyBytes(160 + slot);
        assert.deepEqual(c.read({ buyback: list }).buyback, [keyOf(160 + slot)], `slot ${slot}`);
      }
    });

    it('an all-zero list is [] (an empty, frozen array)', () => {
      const got = c.read({ buyback: zeros(8) }).buyback;
      assert.deepEqual(got, []);
      assert.ok(Array.isArray(got) && Object.isFrozen(got));
    });

    it(`the range is exactly ${c.from}..${c.to}: the list zero with the bool before it at 1 and the u64 after it at 2^64 - 1 gives []`, () => {
      assert.deepEqual(c.zeroListLoudNeighbours(), []);
    });

    it(`a key whose only non-zero byte is its first (byte ${c.from}) or its last (byte ${c.to - 1}) is a key, not zero`, () => {
      const first = lonelyByte(0);
      const last = lonelyByte(31, 0x80);
      assert.deepEqual(c.read({ buyback: [first, ...zeros(7)] }).buyback, [base58Of(first)]);
      assert.deepEqual(c.read({ buyback: [...zeros(7), last] }).buyback, [base58Of(last)]);
    });

    it('only zero keys are dropped: a key written twice appears twice, in its places', () => {
      const twice = [keyBytes(150), null, keyBytes(151), keyBytes(150), ...zeros(4)];
      assert.deepEqual(c.read({ buyback: twice }).buyback, [keyOf(150), keyOf(151), keyOf(150)]);
    });

    it('the list and the result are deeply frozen; the list cannot be pushed to', () => {
      const g = c.decodeDefault();
      assert.ok(Array.isArray(g.buybackRecipients) && g.buybackRecipients.length === 8, 'the list is there');
      assert.ok(Object.isFrozen(g) && Object.isFrozen(g.buybackRecipients) && isDeepFrozen(g));
      assert.throws(() => {
        (g.buybackRecipients as Address[]).push(keyOf(1));
      }, TypeError);
    });
  });
}

describe('the new fields add no new answer to a malformed account (the reviewed rules stand)', () => {
  it("GlobalConfig: 948 B and a bad bool are still null, 950 B still 'newer'", () => {
    assert.equal(gc(buildSwapGlobalConfig({}, 948)), null);
    assert.equal(gc(withByte(buildSwapGlobalConfig(), 642, 2)), null);
    assert.equal(gc(buildSwapGlobalConfig({}, 950)), 'newer');
  });

  it("Global: 1,103 B and a bad bool are still null, 1,105 B still 'newer'", () => {
    assert.equal(global(buildPumpGlobal({}, 1_103)), null);
    assert.equal(global(withByte(buildPumpGlobal(), 740, 2)), null);
    assert.equal(global(buildPumpGlobal({}, 1_105)), 'newer');
  });
});

describe('venues/pumpswap.ts: runtime imports unchanged (s.19.1)', () => {
  it('its runtime imports are still exactly ./bytes.ts and ./programs.ts (types are free); no dynamic import, no re-export', () => {
    const src = readFileSync(new URL('../../../src/venues/pumpswap.ts', import.meta.url), 'utf8');
    const runtime = [...src.matchAll(/^import\s+(?!type\b)[^;]*?\sfrom\s+'([^']+)'/gm)].map((m) => m[1]).sort();
    assert.deepEqual(runtime, ['./bytes.ts', './programs.ts']);
    assert.doesNotMatch(src, /\bimport\s*\(/, 'no dynamic import');
    assert.doesNotMatch(src, /^export\s+(?:\*|\{[^}]*\})\s+from\s/m, 'no re-export');
  });
});
