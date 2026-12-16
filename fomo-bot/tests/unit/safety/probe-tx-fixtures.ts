// A test-side encoder and decoder of the sell probe's unsigned v0 transactions (step 3f-2, PHASE3_DESIGN s.19.3),
// written by the test-engineer from s.19.3's tables and VERIFIED_FACTS s.18 alone, before safety/probe-tx.ts existed
// and without reading it (D14): an independent check of the builder, never a copy of it.
// - The three sells (`sell_v3` 17 accounts, `sell_v2` 26, PumpSwap `sell` 24 or 26 with its remaining accounts) and the
//   wSOL helper (ATA CreateIdempotent `01`, SPL Token CloseAccount `09`) as tables of {name, key, w, s}, one row per
//   s.19.3 row, in the table's order.
// - compile(): s.19.3's key rule (the payer first, then every account of every instruction in instruction order, each
//   instruction's program id after its accounts; deduplicated, flags merged by OR; writable signers, readonly signers,
//   writable non-signers and readonly non-signers, each group in first-appearance order).
// - encodeTx(): s.19.3's byte layout (one 64-zero-byte signature, the 0x80 prefix, header [1, 0, R], cu16 counts, a zero
//   blockhash, the address-table-lookup count 0).
// - decodeTx(): a strict parser of that layout, so a test can name the account, flag or byte that differs.
// - The hand-written key orders of the four Token-2022 forms (worked out on paper from the tables), which compile()
//   must reproduce: a check of this file itself.
// Program ids and protocol PDAs are literals on the fixture scan's allowlist (VERIFIED_FACTS s.3, s.14, s.18); every
// mint, seller, recipient, creator, pool and vault is synthetic, made at run time from bytes (keyOf, D13). The per-user
// and per-mint PDAs come from src/venues/pda.ts (3f-1, tested against its own reference in tests/unit/venues/).
import assert from 'node:assert/strict';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import {
  ataPda,
  coinCreatorVaultAuthorityPda,
  creatorVaultPda,
  curvePda,
  poolV2Pda,
  sharingConfigPda,
  userVolumeAccumulatorPda,
} from '../../../src/venues/pda.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { PROGRAM, WSOL, hexBytes, keyOf, leBytes } from '../venues/layouts.ts';

// ---------------------------------------------------------------- public ids (VERIFIED_FACTS s.3, s.14, s.18)

const A = (s: string): Address => address(s);
export const ATA_PROGRAM = A('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const GLOBAL = A('4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
export const GLOBAL_CONFIG = A('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');
export const EVENT_AUTHORITY_PUMP = A('Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1');
export const EVENT_AUTHORITY_SWAP = A('GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR');
export const FEE_CONFIG_CURVE = A('8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt');
export const FEE_CONFIG_SWAP = A('5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');
export { PROGRAM, WSOL };
/** The zero key (32 zero bytes): a "zero creator" (s.19.3). Its base58 is the System program's id. */
export const ZERO_KEY: Address = address(base58Of(new Uint8Array(32)));

/** s.19.3's instruction data table (discriminators VERIFIED_FACTS s.11 and s.18). */
export const DISC = Object.freeze({ 'sell-v3': '1c92de7726c469d5', 'sell-v2': '5df6823ce7e940b2', 'swap-sell': '33e685a4017f83ad' });
export const ATA_CREATE_IDEMPOTENT = 0x01;
export const CLOSE_ACCOUNT = 0x09;
export const U64_MAX = (1n << 64n) - 1n;

// ---------------------------------------------------------------- the inputs (s.19.1, with readings R1 to R3)

/**
 * s.19.1's CurveSell as the tests read it. `curve` (R1: ctx request.pool, s.19.3 row 5), `expectedCreator` (R3: ctx
 * creator, for the "differing creator" refusal) and `mayhem` (R2: the pre-read's flag) are the fields s.19.3's
 * refusals need and s.19.1's interface does not list.
 */
export interface CurveIn {
  readonly kind: 'sell-v3' | 'sell-v2';
  readonly mint: Address;
  readonly curve: Address;
  readonly tokenProgram: TokenProgram;
  readonly seller: Address;
  readonly sellerTokenAccount: Address;
  readonly buybackRecipient: Address;
  readonly feeRecipient: Address | null;
  readonly creator: Address | null;
  readonly expectedCreator: Address;
  readonly mayhem: boolean;
  readonly amount: TokenUnits;
}

/** s.19.1's SwapSell as the tests read it, with `expectedCreator` (R3) and `mayhem` (R2). */
export interface SwapIn {
  readonly kind: 'swap-sell';
  readonly pool: Address;
  readonly mint: Address;
  readonly tokenProgram: TokenProgram;
  readonly seller: Address;
  readonly sellerTokenAccount: Address;
  readonly baseVault: Address;
  readonly quoteVault: Address;
  readonly coinCreator: Address;
  readonly expectedCreator: Address;
  readonly protocolFeeRecipient: Address;
  readonly buybackRecipient: Address;
  readonly cashback: boolean;
  readonly mayhem: boolean;
  readonly amount: TokenUnits;
}

export type SellIn = CurveIn | SwapIn;

/** The synthetic cast of the fixtures (D13): every person-like key made from bytes. */
export const K = Object.freeze({
  mint: keyOf(101),
  seller: keyOf(102),
  buyback: keyOf(103),
  feeRecipient: keyOf(104),
  creator: keyOf(105),
  pool: keyOf(106),
  baseVault: keyOf(107),
  quoteVault: keyOf(108),
  protocolFee: keyOf(109),
  other: keyOf(110),
  otherMint: keyOf(111),
});

/** An amount whose eight bytes all differ, so little- and big-endian differ (s.19.3: u64 little-endian). */
export const AMOUNT = 0x0102_0304_0506_0708n as TokenUnits;

export const tokenProgramId = (p: TokenProgram): Address => (p === 'spl' ? PROGRAM.splToken : PROGRAM.token2022);
/** An owner's WSOL ATA: ataPda(owner, SPL Token, WSOL) (s.19.3's quote ATAs). */
export const wsolAta = (owner: Address): Address => ataPda(owner, PROGRAM.splToken, WSOL);

/** A valid curve sell: Token-2022 by default (every account a different key), sell_v2's fields only on sell_v2. */
export function curveIn(kind: 'sell-v3' | 'sell-v2', over: Partial<CurveIn> = {}): CurveIn {
  const mint = over.mint ?? K.mint;
  const seller = over.seller ?? K.seller;
  const tokenProgram = over.tokenProgram ?? 'token-2022';
  return Object.freeze({
    kind,
    mint,
    curve: curvePda(mint),
    tokenProgram,
    seller,
    sellerTokenAccount: ataPda(seller, tokenProgramId(tokenProgram), mint),
    buybackRecipient: K.buyback,
    feeRecipient: kind === 'sell-v2' ? K.feeRecipient : null,
    creator: kind === 'sell-v2' ? K.creator : null,
    expectedCreator: K.creator,
    mayhem: false,
    amount: AMOUNT,
    ...over,
  });
}

/** A valid PumpSwap sell (24 accounts; 26 with `cashback`). */
export function swapIn(cashback: boolean, over: Partial<SwapIn> = {}): SwapIn {
  const mint = over.mint ?? K.mint;
  const seller = over.seller ?? K.seller;
  const tokenProgram = over.tokenProgram ?? 'token-2022';
  return Object.freeze({
    kind: 'swap-sell' as const,
    pool: K.pool,
    mint,
    tokenProgram,
    seller,
    sellerTokenAccount: ataPda(seller, tokenProgramId(tokenProgram), mint),
    baseVault: K.baseVault,
    quoteVault: K.quoteVault,
    coinCreator: K.creator,
    expectedCreator: K.creator,
    protocolFeeRecipient: K.protocolFee,
    buybackRecipient: K.buyback,
    cashback,
    mayhem: false,
    amount: AMOUNT,
    ...over,
  });
}

/** The four forms, each named. */
export type FormName = 'sell_v3' | 'sell_v2' | 'swap 24' | 'swap 26';
export const FORMS: readonly FormName[] = ['sell_v3', 'sell_v2', 'swap 24', 'swap 26'];
export function formIn(f: FormName, tokenProgram: TokenProgram = 'token-2022'): SellIn {
  switch (f) {
    case 'sell_v3':
      return curveIn('sell-v3', { tokenProgram });
    case 'sell_v2':
      return curveIn('sell-v2', { tokenProgram });
    case 'swap 24':
      return swapIn(false, { tokenProgram });
    case 'swap 26':
      return swapIn(true, { tokenProgram });
  }
}

// ---------------------------------------------------------------- the tables of s.19.3

export interface Meta {
  readonly name: string;
  readonly key: Address;
  readonly w: boolean;
  readonly s: boolean;
}
export interface Ix {
  readonly name: string;
  readonly program: Address;
  /** The name the program id takes when it first appears as this instruction's program (s.19.3: after its accounts). */
  readonly programName: string;
  readonly accounts: readonly Meta[];
  readonly data: Uint8Array;
}

const m = (name: string, key: Address, w = false, s = false): Meta => Object.freeze({ name, key, w, s });

/** `disc ++ u64le(amount) ++ u64le(1)` (24 B): minimum out 1, never 0 (s.19.3). */
export function sellData(kind: SellIn['kind'], amount: bigint): Uint8Array {
  const out = new Uint8Array(24);
  out.set(hexBytes(DISC[kind]), 0);
  out.set(leBytes(amount, 8), 8);
  out.set(leBytes(1n, 8), 16);
  return out;
}

/** `sell_v3`: 17 accounts (s.19.3's table; VERIFIED_FACTS s.18 U23). */
export function sellV3Accounts(i: CurveIn): Meta[] {
  const base = tokenProgramId(i.tokenProgram);
  const curve = curvePda(i.mint);
  return [
    m('global', GLOBAL),
    m('base_mint', i.mint),
    m('quote_mint', WSOL),
    m('base_token_program', base),
    m('quote_token_program', PROGRAM.splToken),
    m('bonding_curve', curve, true),
    m('associated_base_bonding_curve', ataPda(curve, base, i.mint), true),
    m('associated_quote_bonding_curve', wsolAta(curve), true),
    m('user', i.seller, true, true),
    m('associated_base_user', i.sellerTokenAccount, true),
    m('associated_quote_user', wsolAta(i.seller), true),
    m('user_volume_accumulator', userVolumeAccumulatorPda('pump', i.seller), true),
    m('fee_config', FEE_CONFIG_CURVE),
    m('buyback_fee_recipient', i.buybackRecipient, true),
    m('system_program', PROGRAM.system),
    m('event_authority', EVENT_AUTHORITY_PUMP),
    m('program', PROGRAM.pump),
  ];
}

/** `sell_v2`: 26 accounts (s.19.3's table; VERIFIED_FACTS s.18 U23). */
export function sellV2Accounts(i: CurveIn): Meta[] {
  const base = tokenProgramId(i.tokenProgram);
  const curve = curvePda(i.mint);
  const fee = i.feeRecipient ?? assert.fail('sell_v2 needs a fee recipient');
  const creator = i.creator ?? assert.fail('sell_v2 needs a creator');
  const vault = creatorVaultPda(creator);
  const acc = userVolumeAccumulatorPda('pump', i.seller);
  return [
    m('global', GLOBAL),
    m('base_mint', i.mint),
    m('quote_mint', WSOL),
    m('base_token_program', base),
    m('quote_token_program', PROGRAM.splToken),
    m('associated_token_program', ATA_PROGRAM),
    m('fee_recipient', fee, true),
    m('associated_quote_fee_recipient', wsolAta(fee), true),
    m('buyback_fee_recipient', i.buybackRecipient, true),
    m('associated_quote_buyback_fee_recipient', wsolAta(i.buybackRecipient), true),
    m('bonding_curve', curve, true),
    m('associated_base_bonding_curve', ataPda(curve, base, i.mint), true),
    m('associated_quote_bonding_curve', wsolAta(curve), true),
    m('user', i.seller, true, true),
    m('associated_base_user', i.sellerTokenAccount, true),
    m('associated_quote_user', wsolAta(i.seller), true),
    m('creator_vault', vault, true),
    m('associated_creator_vault', wsolAta(vault), true),
    m('sharing_config', sharingConfigPda(i.mint)),
    m('user_volume_accumulator', acc, true),
    m('associated_user_volume_accumulator', wsolAta(acc), true),
    m('fee_config', FEE_CONFIG_CURVE),
    m('fee_program', PROGRAM.pumpFees),
    m('system_program', PROGRAM.system),
    m('event_authority', EVENT_AUTHORITY_PUMP),
    m('program', PROGRAM.pump),
  ];
}

/** PumpSwap `sell`: 21 IDL accounts, then [the cashback pair,] pool_v2, the buyback recipient and its WSOL ATA. */
export function swapSellAccounts(i: SwapIn): Meta[] {
  const base = tokenProgramId(i.tokenProgram);
  const authority = coinCreatorVaultAuthorityPda(i.coinCreator);
  const acc = userVolumeAccumulatorPda('pumpswap', i.seller);
  return [
    m('pool', i.pool, true),
    m('user', i.seller, true, true),
    m('global_config', GLOBAL_CONFIG),
    m('base_mint', i.mint),
    m('quote_mint', WSOL),
    m('user_base_token_account', i.sellerTokenAccount, true),
    m('user_quote_token_account', wsolAta(i.seller), true),
    m('pool_base_token_account', i.baseVault, true),
    m('pool_quote_token_account', i.quoteVault, true),
    m('protocol_fee_recipient', i.protocolFeeRecipient),
    m('protocol_fee_recipient_token_account', wsolAta(i.protocolFeeRecipient), true),
    m('base_token_program', base),
    m('quote_token_program', PROGRAM.splToken),
    m('system_program', PROGRAM.system),
    m('associated_token_program', ATA_PROGRAM),
    m('event_authority', EVENT_AUTHORITY_SWAP),
    m('program', PROGRAM.pumpswap),
    m('coin_creator_vault_ata', wsolAta(authority), true),
    m('coin_creator_vault_authority', authority),
    m('fee_config', FEE_CONFIG_SWAP),
    m('fee_program', PROGRAM.pumpFees),
    ...(i.cashback ? [m('accumulator_wsol_ata', wsolAta(acc), true), m('user_volume_accumulator', acc, true)] : []),
    m('pool_v2', poolV2Pda(i.mint)),
    m('buyback_recipient', i.buybackRecipient),
    m('buyback_ata', wsolAta(i.buybackRecipient), true),
  ];
}

/** ix 0: ATA CreateIdempotent [funding = payer (w, s), the ATA (w), wallet = payer, WSOL, System, SPL Token], `01`. */
export function ataCreateIx(seller: Address): Ix {
  return Object.freeze({
    name: 'ata_create_idempotent',
    program: ATA_PROGRAM,
    programName: 'associated_token_program',
    accounts: [
      m('funding', seller, true, true),
      m('wsol_ata', wsolAta(seller), true),
      m('wallet', seller),
      m('wsol_mint', WSOL),
      m('system_program', PROGRAM.system),
      m('spl_token', PROGRAM.splToken),
    ],
    data: Uint8Array.of(ATA_CREATE_IDEMPOTENT),
  });
}

/** ix 2: SPL Token CloseAccount [account = the ATA (w), destination = payer (w), owner = payer (s)], `09`. */
export function closeIx(seller: Address): Ix {
  return Object.freeze({
    name: 'close_account',
    program: PROGRAM.splToken,
    programName: 'spl_token',
    accounts: [m('wsol_ata', wsolAta(seller), true), m('destination', seller, true), m('owner', seller, false, true)],
    data: Uint8Array.of(CLOSE_ACCOUNT),
  });
}

/** The sell instruction of an input. */
export function sellIx(i: SellIn): Ix {
  switch (i.kind) {
    case 'sell-v3':
      return Object.freeze({ name: 'sell_v3', program: PROGRAM.pump, programName: 'program', accounts: sellV3Accounts(i), data: sellData(i.kind, i.amount) });
    case 'sell-v2':
      return Object.freeze({ name: 'sell_v2', program: PROGRAM.pump, programName: 'program', accounts: sellV2Accounts(i), data: sellData(i.kind, i.amount) });
    case 'swap-sell':
      return Object.freeze({ name: 'swap_sell', program: PROGRAM.pumpswap, programName: 'program', accounts: swapSellAccounts(i), data: sellData(i.kind, i.amount) });
  }
}

/** The transaction's instructions: one on a curve; [create, sell, close] on PumpSwap (s.19.3). */
export function expectedIxs(i: SellIn): Ix[] {
  return i.kind === 'swap-sell' ? [ataCreateIx(i.seller), sellIx(i), closeIx(i.seller)] : [sellIx(i)];
}

// ---------------------------------------------------------------- s.19.3's key rule

export interface Compiled {
  readonly keys: readonly Address[];
  /** Each key's name: the name of its first appearance. */
  readonly names: readonly string[];
  readonly header: readonly [number, number, number];
  readonly writable: readonly boolean[];
  readonly signer: readonly boolean[];
  /** Some instruction's program id ended up writable (the builder refuses 'program-writable'). */
  readonly programWritable: boolean;
  readonly ixs: readonly { readonly programIndex: number; readonly accounts: readonly number[]; readonly data: Uint8Array }[];
}

export function compile(payer: Address, ixs: readonly Ix[]): Compiled {
  const order: Address[] = [];
  const info = new Map<Address, { name: string; w: boolean; s: boolean }>();
  const see = (key: Address, name: string, w: boolean, s: boolean): void => {
    const e = info.get(key);
    if (e === undefined) {
      info.set(key, { name, w, s });
      order.push(key);
    } else {
      e.w ||= w; // OR, never AND
      e.s ||= s;
    }
  };
  see(payer, 'payer', true, true);
  for (const ix of ixs) {
    for (const a of ix.accounts) {
      see(a.key, a.name, a.w, a.s);
    }
    see(ix.program, ix.programName, false, false);
  }
  const flag = (k: Address): { name: string; w: boolean; s: boolean } => info.get(k) ?? assert.fail('a key without flags');
  const group = (s: boolean, w: boolean): Address[] => order.filter((k) => flag(k).s === s && flag(k).w === w);
  const ws = group(true, true);
  const rs = group(true, false);
  const wn = group(false, true);
  const rn = group(false, false);
  const keys = [...ws, ...rs, ...wn, ...rn];
  const at = (k: Address): number => keys.indexOf(k);
  return Object.freeze({
    keys,
    names: keys.map((k) => flag(k).name),
    header: [ws.length + rs.length, rs.length, rn.length] as const,
    writable: keys.map((k) => flag(k).w),
    signer: keys.map((k) => flag(k).s),
    programWritable: ixs.some((ix) => flag(ix.program).w),
    ixs: ixs.map((ix) => ({ programIndex: at(ix.program), accounts: ix.accounts.map((a) => at(a.key)), data: ix.data })),
  });
}

// ---------------------------------------------------------------- s.19.3's byte layout

/** s.19.3: `n < 128 ? [n] : [(n & 0x7f) | 0x80, n >> 7]`, n < 16,384. */
export function cu16(n: number): number[] {
  assert.ok(Number.isInteger(n) && n >= 0 && n < 16_384, 'cu16 of 0 to 16,383');
  return n < 128 ? [n] : [(n & 0x7f) | 0x80, n >> 7];
}

const keyBytes = (k: Address): Uint8Array => base58Exact(k, 32) ?? assert.fail('a key is 32 bytes');

export function encodeTx(c: Compiled): Uint8Array {
  const out: number[] = [1, ...new Array<number>(64).fill(0)];
  out.push(0x80, ...c.header, ...cu16(c.keys.length));
  for (const k of c.keys) {
    out.push(...keyBytes(k));
  }
  out.push(...new Array<number>(32).fill(0)); // the zero blockhash
  out.push(...cu16(c.ixs.length));
  for (const ix of c.ixs) {
    out.push(ix.programIndex, ...cu16(ix.accounts.length), ...ix.accounts, ...cu16(ix.data.length), ...ix.data);
  }
  out.push(...cu16(0)); // no address table lookups
  return Uint8Array.from(out);
}

/** What buildSellTx must answer for this input: the bytes and every ProbeTx field (s.19.1). */
export interface Expected {
  readonly bytes: Uint8Array;
  readonly compiled: Compiled;
  readonly keys: readonly Address[];
  readonly sellIndex: 0 | 1;
  readonly sellerTokenIndex: number;
  readonly helperIndex: number | null;
  /** Sorted (the order of `watched` is not pinned, reading R9). */
  readonly watched: readonly number[];
  readonly venueProgram: 'pump' | 'pumpswap';
  readonly kind: SellIn['kind'];
}

export function expected(i: SellIn, ixs: readonly Ix[] = expectedIxs(i)): Expected {
  const c = compile(i.seller, ixs);
  const at = (k: Address): number => {
    const n = c.keys.indexOf(k);
    assert.ok(n >= 0, 'a key the builder must list');
    return n;
  };
  const swap = i.kind === 'swap-sell';
  const venue = swap ? 'pumpswap' : 'pump';
  const acc = userVolumeAccumulatorPda(venue, i.seller);
  const watched = swap ? (i.cashback ? [at(wsolAta(acc)), at(acc)] : []) : [at(acc)];
  return Object.freeze({
    bytes: encodeTx(c),
    compiled: c,
    keys: c.keys,
    sellIndex: swap ? 1 : 0,
    sellerTokenIndex: at(i.sellerTokenAccount),
    helperIndex: swap ? at(wsolAta(i.seller)) : null,
    watched: [...watched].sort((a, b) => a - b),
    venueProgram: venue,
    kind: i.kind,
  });
}

/** The same transaction with the sell's (or another instruction's) accounts `a` and `a + 1` swapped. */
export function withSwapped(i: SellIn, ixIndex: number, a: number): Uint8Array {
  const ixs = expectedIxs(i).map((ix, n) => {
    if (n !== ixIndex) {
      return ix;
    }
    const accounts = [...ix.accounts];
    const x = accounts[a] ?? assert.fail('no account a');
    const y = accounts[a + 1] ?? assert.fail('no account a + 1');
    accounts[a] = y;
    accounts[a + 1] = x;
    return { ...ix, accounts };
  });
  return encodeTx(compile(i.seller, ixs));
}

// ---------------------------------------------------------------- the hand-written orders (Token-2022)

/** sell_v3, Token-2022: the payer; 7 writable in first-appearance order; 9 readonly. Header [1, 0, 9]. */
export const ORDER_V3: readonly string[] = [
  'payer',
  'bonding_curve',
  'associated_base_bonding_curve',
  'associated_quote_bonding_curve',
  'associated_base_user',
  'associated_quote_user',
  'user_volume_accumulator',
  'buyback_fee_recipient',
  'global',
  'base_mint',
  'quote_mint',
  'base_token_program',
  'quote_token_program',
  'fee_config',
  'system_program',
  'event_authority',
  'program',
];

/** sell_v2, Token-2022: the payer; 13 writable; 12 readonly. Header [1, 0, 12]. */
export const ORDER_V2: readonly string[] = [
  'payer',
  'fee_recipient',
  'associated_quote_fee_recipient',
  'buyback_fee_recipient',
  'associated_quote_buyback_fee_recipient',
  'bonding_curve',
  'associated_base_bonding_curve',
  'associated_quote_bonding_curve',
  'associated_base_user',
  'associated_quote_user',
  'creator_vault',
  'associated_creator_vault',
  'user_volume_accumulator',
  'associated_user_volume_accumulator',
  'global',
  'base_mint',
  'quote_mint',
  'base_token_program',
  'quote_token_program',
  'associated_token_program',
  'sharing_config',
  'fee_config',
  'fee_program',
  'system_program',
  'event_authority',
  'program',
];

/**
 * PumpSwap, Token-2022, [create, sell, close]: the payer; writable: the WSOL ATA (first named by the create), then the
 * sell's writable accounts; readonly: WSOL, System and SPL Token as the create names them, the ATA program (the
 * create's program id, after its accounts), then the sell's new readonly accounts. Header [1, 0, 15].
 */
export function orderSwap(cashback: boolean): readonly string[] {
  return [
    'payer',
    'wsol_ata',
    'pool',
    'user_base_token_account',
    'pool_base_token_account',
    'pool_quote_token_account',
    'protocol_fee_recipient_token_account',
    'coin_creator_vault_ata',
    ...(cashback ? ['accumulator_wsol_ata', 'user_volume_accumulator'] : []),
    'buyback_ata',
    'wsol_mint',
    'system_program',
    'spl_token',
    'associated_token_program',
    'global_config',
    'base_mint',
    'protocol_fee_recipient',
    'base_token_program',
    'event_authority',
    'program',
    'coin_creator_vault_authority',
    'fee_config',
    'fee_program',
    'pool_v2',
    'buyback_recipient',
  ];
}

export function handOrder(f: FormName): readonly string[] {
  switch (f) {
    case 'sell_v3':
      return ORDER_V3;
    case 'sell_v2':
      return ORDER_V2;
    case 'swap 24':
      return orderSwap(false);
    case 'swap 26':
      return orderSwap(true);
  }
}

// ---------------------------------------------------------------- a strict parser of s.19.3's layout

export interface DecodedIx {
  readonly programIndex: number;
  readonly accounts: readonly number[];
  readonly data: Uint8Array;
}
export interface Decoded {
  readonly signatureCount: number;
  readonly signatures: Uint8Array;
  /** Byte offsets: the message (its 0x80 prefix), the blockhash. */
  readonly messageAt: number;
  readonly blockhashAt: number;
  readonly prefix: number;
  readonly header: readonly [number, number, number];
  readonly keys: readonly Address[];
  readonly blockhash: Uint8Array;
  readonly ixs: readonly DecodedIx[];
  readonly lookupCount: number;
  /** Every cu16 count read, with its encoded length in bytes. */
  readonly counts: readonly { readonly value: number; readonly bytes: number }[];
}

/** Parses the bytes as s.19.3 lays them out; any deviation is an assertion failure naming it. */
export function decodeTx(b: Uint8Array): Decoded {
  let at = 0;
  const counts: { value: number; bytes: number }[] = [];
  const byte = (what: string): number => {
    const v = b[at];
    assert.ok(v !== undefined, `the transaction ends inside ${what}`);
    at += 1;
    return v;
  };
  const take = (n: number, what: string): Uint8Array => {
    assert.ok(at + n <= b.length, `the transaction ends inside ${what}`);
    const out = b.slice(at, at + n);
    at += n;
    return out;
  };
  const readCu16 = (what: string): number => {
    const first = byte(what);
    if (first < 0x80) {
      counts.push({ value: first, bytes: 1 });
      return first;
    }
    const second = byte(what);
    assert.ok(second < 0x80, `${what}: s.19.3's cu16 has at most two bytes`);
    const v = (first & 0x7f) | (second << 7);
    assert.ok(v >= 128, `${what}: the two-byte form only from 128 on (the one-byte form below)`);
    counts.push({ value: v, bytes: 2 });
    return v;
  };
  const signatureCount = readCu16('the signature count');
  const signatures = take(64 * signatureCount, 'the signatures');
  const messageAt = at;
  const prefix = byte('the version prefix');
  const header = [byte('the header'), byte('the header'), byte('the header')] as const;
  const n = readCu16('the key count');
  const keys: Address[] = [];
  for (let i = 0; i < n; i += 1) {
    keys.push(address(base58Of(take(32, 'the keys'))));
  }
  const blockhashAt = at;
  const blockhash = take(32, 'the blockhash');
  const ixCount = readCu16('the instruction count');
  const ixs: DecodedIx[] = [];
  for (let i = 0; i < ixCount; i += 1) {
    const programIndex = byte('a program index');
    const m2 = readCu16('an account count');
    const accounts = [...take(m2, 'the account indexes')];
    const d = readCu16('a data length');
    ixs.push({ programIndex, accounts, data: take(d, 'the data') });
  }
  const lookupCount = readCu16('the address-table-lookup count');
  assert.equal(at, b.length, 'nothing after the address-table-lookup count');
  return { signatureCount, signatures, messageAt, blockhashAt, prefix, header, keys, blockhash, ixs, lookupCount, counts };
}

/** A key's flags as the header says (the runtime's rule). */
export function isSignerAt(d: Decoded, i: number): boolean {
  return i < d.header[0];
}
export function isWritableAt(d: Decoded, i: number): boolean {
  const [signers, readonlySigners, readonlyUnsigned] = d.header;
  return i < signers ? i < signers - readonlySigners : i < d.keys.length - readonlyUnsigned;
}
