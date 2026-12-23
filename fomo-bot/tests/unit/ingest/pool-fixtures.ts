// Synthetic pool worlds for the 3c-3 tests (ingest/pools.ts and app/pool-reader.ts; PHASE3_DESIGN s.16.3): the account
// objects a getMultipleAccounts answer would carry for a pump.fun curve read [curve, curve FeeConfig, Global] and a
// PumpSwap read [pool, base vault, quote vault, base mint, PumpSwap FeeConfig, GlobalConfig], built from
// tests/unit/venues/layouts.ts. Every mint, vault and creator key is synthetic (made from bytes at run time); the
// PDAs of a synthetic mint are computed by venues/pda.ts (3c-2, reviewed vectors). The only literals are the public
// protocol PDAs the contract names (on the fixture scan's allowlist, VERIFIED_FACTS s.14). Reserve values are
// made up, round and different from each other; none is a real trade's.
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import type { ReadTarget } from '../../../src/execution/paper-model.ts';
import { canonicalPoolPda, curvePda, poolAuthorityPda } from '../../../src/venues/pda.ts';
import {
  PROGRAM,
  SWAP_FEE_CONFIG,
  WSOL,
  buildCurve,
  buildFeeConfig,
  buildMint,
  buildPumpGlobal,
  buildSwapGlobalConfig,
  buildSwapPool,
  buildTokenAccount,
  type CurveFields,
  type FeeConfigFields,
  type GlobalConfigFields,
  type GlobalFields,
  type MintFields,
  type PoolFields,
  type TokenAccountFields,
} from '../venues/layouts.ts';

/** VERIFIED_FACTS s.14 (C67): the protocol PDAs the reads name. */
export const CURVE_FEE_CONFIG_PDA: Address = address('8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt');
export const SWAP_FEE_CONFIG_PDA: Address = address('5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');
export const PUMP_GLOBAL_PDA: Address = address('4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
export const SWAP_GLOBAL_CONFIG_PDA: Address = address('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');

/** The 32 bytes of an address. */
export function bytesOf(a: string): Uint8Array {
  const b = base58Exact(a, 32);
  assert.ok(b !== null, 'an address');
  return b;
}

/** A synthetic key for (index, salt): 32 bytes, the index in bytes 0..2 and the salt in byte 3, never zero. */
export function synthBytes(i: number, salt: number): Uint8Array {
  assert.ok(Number.isInteger(i) && i >= 0 && i < 1 << 24 && Number.isInteger(salt) && salt >= 0 && salt < 256);
  const b = Uint8Array.from({ length: 32 }, (_v, j) => ((j * 29 + salt * 53 + 17) % 251) + 1);
  b[0] = i & 0xff;
  b[1] = (i >>> 8) & 0xff;
  b[2] = (i >>> 16) & 0xff;
  b[3] = salt;
  return b;
}
export const synthKey = (i: number, salt: number): Address => address(base58Of(synthBytes(i, salt)));

/** The salts of synthKey. */
export const SALT = Object.freeze({ mint: 1, baseVault: 2, quoteVault: 3, other: 4 });

/** The default mint of the tests (index 0). */
export const MINT: Address = synthKey(0, SALT.mint);
export const mintOf = (i: number): Address => synthKey(i, SALT.mint);

export function acct(owner: Address, data: Uint8Array, lamports = 2_039_280n): Account {
  return Object.freeze({ lamports: lamports as Lamports, owner, executable: false, rentEpoch: (1n << 64n) - 1n, space: data.length, data });
}

// ---------------------------------------------------------------- the curve

export interface CurveOpts {
  readonly mint?: Address;
  readonly curve?: Partial<CurveFields>;
  readonly curveLen?: number;
  readonly curveOwner?: Address;
  readonly fee?: Partial<FeeConfigFields>;
  readonly feeLen?: number;
  readonly global?: Partial<GlobalFields>;
  readonly globalLen?: number;
}

export interface CurveWorld {
  readonly want: ReadTarget;
  readonly keys: readonly Address[];
  readonly accounts: readonly (Account | null)[];
}

/** A valid SOL curve read (quote mint the zero key) unless the options say otherwise. layouts.ts's other defaults. */
export function curveWorld(o: CurveOpts = {}): CurveWorld {
  const mint = o.mint ?? MINT;
  const pool = curvePda(mint);
  return {
    want: Object.freeze({ venue: 'pump-curve', pool, mint }),
    keys: [pool, CURVE_FEE_CONFIG_PDA, PUMP_GLOBAL_PDA],
    accounts: [
      acct(o.curveOwner ?? PROGRAM.pump, buildCurve(o.curveLen ?? 206, { quoteMint: null, ...o.curve })),
      acct(PROGRAM.pumpFees, buildFeeConfig(o.fee ?? {}, o.feeLen)),
      acct(PROGRAM.pump, buildPumpGlobal(o.global ?? {}, o.globalLen)),
    ],
  };
}

/** What pump.fun leaves of a curve whose coin moved to PumpSwap (P157): complete, all four reserves 0, the rest as it was. */
export const EMPTIED: Readonly<Partial<CurveFields>> = Object.freeze({ complete: 1, virtualToken: 0n, virtualQuote: 0n, realToken: 0n, realQuote: 0n });

// ---------------------------------------------------------------- PumpSwap

/** The default reserves (synthetic): Q = 85 SOL + 3 SOL virtual = 88 SOL; waiting fees 0.2 SOL. */
export const SWAP = Object.freeze({
  vault: 85_000_000_000n,
  virtual: 3_000_000_000n,
  protocolFees: 120_000_000n,
  creatorFees: 80_000_000n,
  base: 200_000_000_000_000n,
  supply: 999_000_000_000_000n,
  creatorFeeBps: 50n,
});

export interface Learned {
  readonly pool: Address;
  readonly baseMint: Address;
  readonly quoteMint: Address;
  readonly baseVault: Address;
  readonly quoteVault: Address;
}

export interface SwapOpts {
  /** The index of the synthetic mint and vaults (one world per index). */
  readonly index?: number;
  readonly mint?: Address;
  /** want.pool (default: the canonical pool of the mint). */
  readonly wantPool?: Address;
  readonly pool?: Partial<PoolFields>;
  readonly poolLen?: number;
  readonly poolOwner?: Address;
  readonly baseVault?: Partial<TokenAccountFields>;
  readonly baseVaultProgram?: Address;
  readonly quoteVault?: Partial<TokenAccountFields>;
  readonly quoteVaultProgram?: Address;
  readonly baseMint?: Partial<MintFields>;
  readonly mintProgram?: Address;
  readonly mintLen?: number;
  readonly fee?: Partial<FeeConfigFields>;
  readonly feeLen?: number;
  readonly globalConfig?: Partial<GlobalConfigFields>;
  readonly globalConfigLen?: number;
}

export interface SwapWorld {
  readonly want: ReadTarget;
  readonly learned: Learned;
  /** The full read's keys, in poolKeys' order. */
  readonly keys: readonly Address[];
  readonly accounts: readonly (Account | null)[];
}

/**
 * A canonical WSOL pool of the mint (creator = its pool authority, index 0, at canonicalPoolPda), vaults owned by the
 * pool, SPL Token everywhere, the PumpSwap FeeConfig of layouts.ts (25 tiers), disable_flags 0; then the options.
 */
export function swapWorld(o: SwapOpts = {}): SwapWorld {
  const i = o.index ?? 0;
  const mint = o.mint ?? mintOf(i);
  const pool = o.wantPool ?? canonicalPoolPda(mint, WSOL);
  const baseVault = synthKey(i, SALT.baseVault);
  const quoteVault = synthKey(i, SALT.quoteVault);
  const poolFields: Partial<PoolFields> = {
    index: 0,
    creator: bytesOf(poolAuthorityPda(mint)),
    baseMint: bytesOf(mint),
    quoteMint: bytesOf(WSOL),
    baseVault: bytesOf(baseVault),
    quoteVault: bytesOf(quoteVault),
    virtualQuoteReserves: SWAP.virtual,
    protocolFees: SWAP.protocolFees,
    creatorFees: SWAP.creatorFees,
    creatorFeeBps: SWAP.creatorFeeBps,
    mayhem: 0,
    ...o.pool,
  };
  const learned: Learned = Object.freeze({ pool, baseMint: mint, quoteMint: WSOL, baseVault, quoteVault });
  return {
    want: Object.freeze({ venue: 'pumpswap', pool, mint }),
    learned,
    keys: [pool, baseVault, quoteVault, mint, SWAP_FEE_CONFIG_PDA, SWAP_GLOBAL_CONFIG_PDA],
    accounts: [
      acct(o.poolOwner ?? PROGRAM.pumpswap, buildSwapPool(o.poolLen ?? 301, poolFields)),
      acct(o.baseVaultProgram ?? PROGRAM.splToken, buildTokenAccount(165, { mint: bytesOf(mint), owner: bytesOf(pool), amount: SWAP.base, ...o.baseVault })),
      acct(o.quoteVaultProgram ?? PROGRAM.splToken, buildTokenAccount(165, { mint: bytesOf(WSOL), owner: bytesOf(pool), amount: SWAP.vault, ...o.quoteVault })),
      acct(o.mintProgram ?? PROGRAM.splToken, buildMint(o.mintLen ?? 82, { supply: SWAP.supply, ...o.baseMint })),
      acct(PROGRAM.pumpFees, buildFeeConfig({ ...SWAP_FEE_CONFIG, ...o.fee }, o.feeLen)),
      acct(PROGRAM.pumpswap, buildSwapGlobalConfig(o.globalConfig ?? {}, o.globalConfigLen)),
    ],
  };
}

/** The accounts with entry `i` replaced. */
export function replaced(list: readonly (Account | null)[], i: number, a: Account | null): (Account | null)[] {
  assert.ok(i >= 0 && i < list.length);
  const out = [...list];
  out[i] = a;
  return out;
}

/** The PoolRefusal codes of the contract. */
export const REFUSALS = Object.freeze([
  'venue-unsupported',
  'missing',
  'newer',
  'malformed',
  'quote-not-sol',
  'fee-unexpected',
  'not-canonical',
  'wrong-mint',
  'venue-disabled',
  'curve-complete', // P157
] as const);
