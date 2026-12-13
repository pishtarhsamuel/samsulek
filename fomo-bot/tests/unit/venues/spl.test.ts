// venues/spl.ts (PHASE3_DESIGN s.16.2, step 3c-2): decodeMintBase and decodeTokenAccountBase, the base layouts of a
// mint (82 B) and a token account (165 B) under SPL Token and Token-2022 (whose extended accounts carry the AccountType
// at byte 165: 1 Mint, 2 Account). Never 'newer'. Synthetic bytes from the standard layouts (tests/unit/venues/layouts.ts):
// mint authority COption 0..36, supply 36..44, decimals 44, is_initialized 45, freeze authority COption 46..82; account
// mint 0..32, owner 32..64, amount 64..72, delegate COption 72..108, state 108, is_native COption<u64> 109..121,
// delegated_amount 121..129, close authority COption 129..165. Written before the code, without reading it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { decodeMintBase, decodeTokenAccountBase } from '../../../src/venues/spl.ts';
import {
  MINT_LEN,
  MINT_OFF,
  MINT_SPECS,
  PROGRAM,
  TOKEN_ACCOUNT_DEFAULTS,
  TOKEN_ACCOUNT_LEN,
  TOKEN_ACCOUNT_OFF,
  TOKEN_ACCOUNT_SPECS,
  U64_MAX,
  assertTiles,
  buildMint,
  buildTokenAccount,
  expectTokenAccount,
  hexBytes,
  isDeepFrozen,
  keyBytes,
  keyOf,
  withByte,
  withBytes,
} from './layouts.ts';

const SPL = PROGRAM.splToken;
const T22 = PROGRAM.token2022;
/** Synthetic TLV bytes after the AccountType (their meaning is 3d's): a type, a length, some data. */
const TLV = Uint8Array.from([18, 0, 4, 0, 1, 2, 3, 4, 19, 0, 2, 0, 9, 9]);
const COPTION_BAD: readonly (readonly [string, Uint8Array])[] = [
  ['2', hexBytes('02000000')],
  ['256 (byte 1 set: a one-byte read sees 0)', hexBytes('00010000')],
  ['2^24 (byte 3 set)', hexBytes('00000001')],
  ['257 (a one-byte read sees 1)', hexBytes('01010000')],
  ['2^32 - 1', hexBytes('ffffffff')],
];
const OTHER_OWNERS: readonly (readonly [string, Address])[] = [
  ['the system program', PROGRAM.system],
  ['pump.fun', PROGRAM.pump],
  ['PumpSwap', PROGRAM.pumpswap],
  ['a synthetic key', keyOf(203)],
];

describe('the builders follow the standard SPL layouts (a check of the test helper itself)', () => {
  it('the mint table tiles 0..82, the account table 0..165, with the offsets the contract names', () => {
    assertTiles(MINT_SPECS, 0, MINT_LEN, 'Mint');
    assert.deepEqual([MINT_OFF.supply, MINT_OFF.decimals, MINT_OFF.isInitialized, MINT_OFF.freezeAuthorityTag], [36, 44, 45, 46]);
    assertTiles(TOKEN_ACCOUNT_SPECS, 0, TOKEN_ACCOUNT_LEN, 'Account');
    assert.deepEqual(
      [TOKEN_ACCOUNT_OFF.owner, TOKEN_ACCOUNT_OFF.amount, TOKEN_ACCOUNT_OFF.delegateTag, TOKEN_ACCOUNT_OFF.state, TOKEN_ACCOUNT_OFF.isNativeTag, TOKEN_ACCOUNT_OFF.closeAuthorityTag],
      [32, 64, 72, 108, 109, 129],
    );
  });
});

describe('decodeMintBase: lengths and owners (SPL exactly 82 B; Token-2022 82 B, or 166 B and more with byte 165 = 1)', () => {
  it('SPL Token, 82 B: { program: spl, supply, decimals }', () => {
    assert.deepEqual(decodeMintBase(SPL, buildMint(82)), { program: 'spl', supply: 1_000_000_000_000_000n, decimals: 6 });
  });

  it('Token-2022, 82 B (no extensions): program token-2022', () => {
    assert.deepEqual(decodeMintBase(T22, buildMint(82)), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals: 6 });
  });

  it('Token-2022, 166 B and 180 B with byte 165 = 1 (a Mint) and extension bytes after it: decodes the base', () => {
    assert.deepEqual(decodeMintBase(T22, buildMint(166, {}, 1)), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals: 6 });
    assert.deepEqual(decodeMintBase(T22, buildMint(180, {}, 1, TLV)), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals: 6 });
    assert.deepEqual(decodeMintBase(T22, buildMint(5_000, {}, 1, TLV)), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals: 6 });
  });

  it('Token-2022 with byte 165 = 2 (an Account), 0 (Uninitialized) or 3 is null, at 166 and 180 B', () => {
    for (const t of [2, 0, 3, 0xff]) {
      assert.equal(decodeMintBase(T22, buildMint(166, {}, t)), null, `166 B, type ${t}`);
      assert.equal(decodeMintBase(T22, buildMint(180, {}, t, TLV)), null, `180 B, type ${t}`);
    }
  });

  it('Token-2022 at 81, 83, 120, 164 and 165 B is null (165: no AccountType byte; neither 82 nor 166 and more)', () => {
    for (const len of [0, 81, 83, 120, 164, 165]) {
      assert.equal(decodeMintBase(T22, buildMint(len)), null, `${len} B`);
    }
  });

  it('Token-2022 at exactly 355 B (Multisig::LEN, R2 risk 1) is null even with byte 165 = 1; 354, 356 and 357 B decode', () => {
    assert.equal(decodeMintBase(T22, buildMint(355, {}, 1, TLV)), null);
    for (const len of [354, 356, 357]) {
      assert.deepEqual(decodeMintBase(T22, buildMint(len, {}, 1, TLV)), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals: 6 }, `${len} B`);
    }
  });

  it('SPL Token at 81, 83, 165 and 166 B (byte 165 = 1 too) is null: only exactly 82', () => {
    for (const len of [0, 81, 83, 165]) {
      assert.equal(decodeMintBase(SPL, buildMint(len)), null, `${len} B`);
    }
    assert.equal(decodeMintBase(SPL, buildMint(166, {}, 1)), null, '166 B, type 1');
  });

  for (const [what, owner] of OTHER_OWNERS) {
    it(`an owner of ${what} is null (82 and 166 B)`, () => {
      assert.equal(decodeMintBase(owner, buildMint(82)), null);
      assert.equal(decodeMintBase(owner, buildMint(166, {}, 1)), null);
    });
  }

  it('a token account is not a mint: an SPL 165 B account and a Token-2022 170 B account are null', () => {
    assert.equal(decodeMintBase(SPL, buildTokenAccount(165)), null);
    assert.equal(decodeMintBase(T22, buildTokenAccount(170, {}, 2)), null);
  });
});

describe('decodeMintBase: fields', () => {
  it('supply is a whole little-endian u64 at 36..44 (2^64 - 1, 0x0807060504030201, 1) and a bigint; decimals the byte at 44', () => {
    for (const supply of [U64_MAX, 0x0807060504030201n, 1n, 2n ** 53n + 1n]) {
      assert.deepEqual(decodeMintBase(SPL, buildMint(82, { supply })), { program: 'spl', supply, decimals: 6 });
    }
    for (const decimals of [0, 6, 9]) {
      assert.deepEqual(decodeMintBase(T22, buildMint(82, { decimals })), { program: 'token-2022', supply: 1_000_000_000_000_000n, decimals });
    }
  });

  it('supply 0 is null (SPL and Token-2022)', () => {
    assert.equal(decodeMintBase(SPL, buildMint(82, { supply: 0n })), null);
    assert.equal(decodeMintBase(T22, buildMint(166, { supply: 0n }, 1)), null);
  });

  it('is_initialized (45) must be 1: 0 and 2 are null', () => {
    for (const v of [0, 2, 0xff]) {
      assert.equal(decodeMintBase(SPL, buildMint(82, { isInitialized: v })), null, `is_initialized ${v}`);
      assert.equal(decodeMintBase(T22, buildMint(166, { isInitialized: v }, 1)), null, `Token-2022, is_initialized ${v}`);
    }
  });

  it('the authorities: tag 0 (revoked) or 1 (set, with a key) decode, in any mix; the authorities are not returned', () => {
    const want = { program: 'spl', supply: 1_000_000_000_000_000n, decimals: 6 };
    assert.deepEqual(decodeMintBase(SPL, buildMint(82, { mintAuthorityTag: 1, mintAuthority: keyBytes(120) })), want);
    assert.deepEqual(decodeMintBase(SPL, buildMint(82, { freezeAuthorityTag: 1, freezeAuthority: keyBytes(121) })), want);
    assert.deepEqual(decodeMintBase(SPL, buildMint(82, { mintAuthorityTag: 1, mintAuthority: keyBytes(120), freezeAuthorityTag: 1, freezeAuthority: keyBytes(121) })), want);
  });

  for (const [what, tag] of COPTION_BAD) {
    it(`a COption tag of ${what} is null: the mint authority (0..4) and the freeze authority (46..50)`, () => {
      assert.equal(decodeMintBase(SPL, withBytes(buildMint(82), 0, tag)), null, 'mint authority');
      assert.equal(decodeMintBase(SPL, withBytes(buildMint(82), 46, tag)), null, 'freeze authority');
      assert.equal(decodeMintBase(T22, withBytes(buildMint(166, {}, 1), 46, tag)), null, 'Token-2022 freeze authority');
    });
  }

  it("never 'newer', never throws: random-looking long accounts are null or a base", () => {
    for (const len of [0, 1, 82, 165, 166, 4_096]) {
      const b = Uint8Array.from({ length: len }, (_v, i) => (i * 131 + 7) & 255);
      for (const owner of [SPL, T22]) {
        const d = decodeMintBase(owner, b);
        assert.ok(d === null || (typeof d === 'object' && Object.isFrozen(d)), `${len} B`);
      }
    }
  });

  it('non-Uint8Array data and a non-string owner are null; the result is frozen', () => {
    assert.equal(decodeMintBase(SPL, [...buildMint(82)] as unknown as Uint8Array), null);
    assert.equal(decodeMintBase(undefined as unknown as Address, buildMint(82)), null);
    const m = decodeMintBase(SPL, buildMint(82));
    assert.ok(m !== null && Object.isFrozen(m) && isDeepFrozen(m));
  });
});

describe('decodeTokenAccountBase: lengths and owners (SPL exactly 165 B; Token-2022 165 B, or more with byte 165 = 2)', () => {
  it('SPL Token, 165 B: { program: spl, mint, owner, amount }', () => {
    assert.deepEqual(decodeTokenAccountBase(SPL, buildTokenAccount(165)), expectTokenAccount('spl'));
    assert.deepEqual(decodeTokenAccountBase(SPL, buildTokenAccount(165)), {
      program: 'spl',
      mint: keyOf(110),
      owner: keyOf(111),
      amount: TOKEN_ACCOUNT_DEFAULTS.amount,
    });
  });

  it('Token-2022: 165 B; 166 B and 170 B (an ImmutableOwner-shaped TLV) with byte 165 = 2', () => {
    assert.deepEqual(decodeTokenAccountBase(T22, buildTokenAccount(165)), expectTokenAccount('token-2022'));
    assert.deepEqual(decodeTokenAccountBase(T22, buildTokenAccount(166, {}, 2)), expectTokenAccount('token-2022'));
    assert.deepEqual(decodeTokenAccountBase(T22, buildTokenAccount(170, {}, 2, hexBytes('07000000'))), expectTokenAccount('token-2022'));
    assert.deepEqual(decodeTokenAccountBase(T22, buildTokenAccount(300, {}, 2, TLV)), expectTokenAccount('token-2022'));
  });

  it('Token-2022 longer than 165 B with byte 165 = 1 (a Mint), 0 or 3 is null', () => {
    for (const t of [1, 0, 3, 0xff]) {
      assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(166, {}, t)), null, `166 B, type ${t}`);
      assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(170, {}, t, hexBytes('07000000'))), null, `170 B, type ${t}`);
    }
  });

  it('Token-2022 at exactly 355 B (Multisig::LEN, R2 risk 1) is null even with byte 165 = 2; 354, 356 and 357 B decode', () => {
    assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(355, {}, 2, TLV)), null);
    for (const len of [354, 356, 357]) {
      assert.deepEqual(decodeTokenAccountBase(T22, buildTokenAccount(len, {}, 2, TLV)), expectTokenAccount('token-2022'), `${len} B`);
    }
  });

  it('SPL Token at 164 and 166 B (byte 165 = 2 too) is null; Token-2022 at 82 and 164 B is null', () => {
    assert.equal(decodeTokenAccountBase(SPL, buildTokenAccount(164)), null);
    assert.equal(decodeTokenAccountBase(SPL, buildTokenAccount(166, {}, 2)), null);
    assert.equal(decodeTokenAccountBase(SPL, buildTokenAccount(0)), null);
    assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(82)), null);
    assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(164)), null);
  });

  for (const [what, owner] of OTHER_OWNERS) {
    it(`an owner of ${what} is null (165 and 170 B)`, () => {
      assert.equal(decodeTokenAccountBase(owner, buildTokenAccount(165)), null);
      assert.equal(decodeTokenAccountBase(owner, buildTokenAccount(170, {}, 2)), null);
    });
  }

  it('a mint is not a token account: SPL 82 B and a Token-2022 166 B mint are null', () => {
    assert.equal(decodeTokenAccountBase(SPL, buildMint(82)), null);
    assert.equal(decodeTokenAccountBase(T22, buildMint(166, {}, 1)), null);
  });
});

describe('decodeTokenAccountBase: fields', () => {
  it('amount is a whole little-endian u64 at 64..72 (0, 1, 2^64 - 1, 0x0807060504030201) and a bigint', () => {
    for (const amount of [0n, 1n, U64_MAX, 0x0807060504030201n]) {
      assert.deepEqual(decodeTokenAccountBase(SPL, buildTokenAccount(165, { amount })), expectTokenAccount('spl', { amount }));
    }
  });

  it('a zero mint or a zero owner makes the account null (SPL and Token-2022)', () => {
    for (const f of [{ mint: null }, { owner: null }]) {
      assert.equal(decodeTokenAccountBase(SPL, buildTokenAccount(165, f)), null);
      assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(170, f, 2)), null);
    }
  });

  it('state (108) must be 1: 0 (uninitialized), 2 (frozen: a frozen vault cannot trade) and 3 are null', () => {
    for (const state of [0, 2, 3, 0xff]) {
      assert.equal(decodeTokenAccountBase(SPL, buildTokenAccount(165, { state })), null, `state ${state}`);
      assert.equal(decodeTokenAccountBase(T22, buildTokenAccount(170, { state }, 2)), null, `Token-2022, state ${state}`);
    }
  });

  it('COption tags 1 with values decode: a delegate, a wrapped-SOL is_native with its reserve, a close authority', () => {
    const fields = {
      delegateTag: 1,
      delegate: keyBytes(122),
      delegatedAmount: 5n,
      isNativeTag: 1,
      isNative: 2_039_280n,
      closeAuthorityTag: 1,
      closeAuthority: keyBytes(123),
    };
    assert.deepEqual(decodeTokenAccountBase(SPL, buildTokenAccount(165, fields)), expectTokenAccount('spl', fields));
  });

  for (const [what, tag] of COPTION_BAD) {
    it(`a COption tag of ${what} is null: delegate (72), is_native (109), close authority (129)`, () => {
      for (const at of [72, 109, 129]) {
        assert.equal(decodeTokenAccountBase(SPL, withBytes(buildTokenAccount(165), at, tag)), null, `SPL, tag at ${at}`);
        assert.equal(decodeTokenAccountBase(T22, withBytes(buildTokenAccount(170, {}, 2), at, tag)), null, `Token-2022, tag at ${at}`);
      }
    });
  }

  it("never 'newer', never throws: patterned bytes are null or a base", () => {
    for (const len of [0, 1, 165, 166, 170, 4_096]) {
      const b = Uint8Array.from({ length: len }, (_v, i) => (i * 97 + 3) & 255);
      for (const owner of [SPL, T22]) {
        const d = decodeTokenAccountBase(owner, b);
        assert.ok(d === null || (typeof d === 'object' && Object.isFrozen(d)), `${len} B`);
      }
    }
  });

  it('non-Uint8Array data and a non-string owner are null; a view at byteOffset 3 decodes; the result is frozen', () => {
    const b = buildTokenAccount(165);
    assert.equal(decodeTokenAccountBase(SPL, [...b] as unknown as Uint8Array), null);
    assert.equal(decodeTokenAccountBase(42 as unknown as Address, b), null);
    const big = new Uint8Array(3 + 165).fill(9);
    big.set(b, 3);
    assert.deepEqual(decodeTokenAccountBase(SPL, big.subarray(3)), expectTokenAccount('spl'));
    const t = decodeTokenAccountBase(SPL, b);
    assert.ok(t !== null && Object.isFrozen(t) && isDeepFrozen(t));
  });

  it('a state byte written by withByte reads the same as by the builder (a check that 108 is the state)', () => {
    assert.equal(decodeTokenAccountBase(SPL, withByte(buildTokenAccount(165), 108, 2)), null);
    assert.deepEqual(decodeTokenAccountBase(SPL, withByte(buildTokenAccount(165, { state: 2 }), 108, 1)), expectTokenAccount('spl'));
  });
});
