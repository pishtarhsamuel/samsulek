// The sell probe's transactions (PHASE3_DESIGN s.19.1 and s.19.3; account lists and data VERIFIED_FACTS s.18): an
// unsigned v0 `sell_v3` or `sell_v2` on a pump.fun curve, or a PumpSwap `sell` between an ATA CreateIdempotent and a
// CloseAccount of the seller's WSOL account. Nothing is ever signed: one signature of 64 zero bytes and a zero
// blockhash (the node replaces it, `replaceRecentBlockhash`). RESTRICTED (A4): only safety/probe.ts imports this
// file. Pure, never throws on any input (a refusal instead); probeKeys alone throws a TypeError on a bad argument, as
// venues/pda.ts's helpers do. D13: the seller, recipients and creator stay inside the probe's call (s.19.12).
import { base58Exact } from '../core/encode.ts';
import type { Address } from '../core/solana.ts';
import type { TokenUnits } from '../core/units.ts';
import type { TokenProgram } from '../venues/spl.ts';
import {
  ataPda,
  coinCreatorVaultAuthorityPda,
  creatorVaultPda,
  curvePda,
  eventAuthorityPda,
  feeConfigPda,
  poolV2Pda,
  pumpGlobalPda,
  sharingConfigPda,
  swapGlobalConfigPda,
  userVolumeAccumulatorPda,
} from '../venues/pda.ts';
import { PROGRAMS, WSOL } from '../venues/programs.ts';

export type SellKind = 'sell-v3' | 'sell-v2' | 'swap-sell';

/**
 * A curve sell. `curve` is the vet's pool, which must be the mint's curve PDA (s.19.3 row 5; reading R1); `mayhem`
 * the pre-read's flag (R2); `expectedCreator` the context's creator, which `creator` must equal on `sell_v2` (R3).
 */
export interface CurveSell {
  readonly kind: 'sell-v3' | 'sell-v2';
  readonly mint: Address;
  readonly curve: Address;
  readonly tokenProgram: TokenProgram;
  readonly seller: Address;
  readonly sellerTokenAccount: Address;
  readonly buybackRecipient: Address;
  /** sell_v2 only (null on sell_v3): Global's fee recipient. */
  readonly feeRecipient: Address | null;
  /** sell_v2 only (null on sell_v3): the curve's creator, the creator vault's seed. */
  readonly creator: Address | null;
  readonly expectedCreator: Address;
  readonly mayhem: boolean;
  readonly amount: TokenUnits;
}

/** A PumpSwap sell on the vet's canonical pool; `coinCreator` must equal `expectedCreator` (R3). */
export interface SwapSell {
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

export interface ProbeTx {
  /** The whole unsigned transaction: a fresh copy on every read. */
  readonly bytes: Uint8Array;
  /** The message's account keys, in order (the payer at 0). */
  readonly keys: readonly Address[];
  /** The sell's top-level instruction index: 0 on a curve, 1 on PumpSwap (after the ATA create). */
  readonly sellIndex: 0 | 1;
  readonly sellerTokenIndex: number;
  /** PumpSwap: the seller's WSOL ATA's key index; null on a curve. */
  readonly helperIndex: number | null;
  /** Key indexes that must already exist (the accumulator; on a cashback pool, the accumulator and its WSOL ATA). */
  readonly watched: readonly number[];
  readonly venueProgram: 'pump' | 'pumpswap';
  readonly kind: SellKind;
}

export type BuildRefusal = 'input' | 'mayhem' | 'creator' | 'signer' | 'program-writable' | 'size';
type Refused = { readonly refused: BuildRefusal };

const MAX_KEYS = 64;
const MAX_TX_BYTES = 1_232;
const V0_PREFIX = 0x80;
const MIN_OUT = 1n;
const U64_MAX = (1n << 64n) - 1n;

const DISC: Readonly<Record<SellKind, readonly number[]>> = Object.freeze({
  'sell-v3': hex('1c92de7726c469d5'),
  'sell-v2': hex('5df6823ce7e940b2'),
  'swap-sell': hex('33e685a4017f83ad'),
});
const ATA_CREATE_IDEMPOTENT = 0x01;
const CLOSE_ACCOUNT = 0x09;

function hex(h: string): readonly number[] {
  return Object.freeze(Array.from({ length: h.length / 2 }, (_v, i) => Number.parseInt(h.slice(2 * i, 2 * i + 2), 16)));
}

/** Solana's compact-u16: one byte below 128, else two (every count here is under 128; s.19.3). */
export function cu16(n: number): Uint8Array {
  return n < 0x80 ? Uint8Array.of(n) : Uint8Array.of((n & 0x7f) | 0x80, n >> 7);
}

const u64le = (v: bigint): number[] => Array.from({ length: 8 }, (_v, i) => Number((v >> BigInt(8 * i)) & 0xffn));

const tokenProgramId = (p: TokenProgram): Address => (p === 'spl' ? PROGRAMS['spl-token'] : PROGRAMS['token-2022']);
const wsolAta = (owner: Address): Address => ataPda(owner, PROGRAMS['spl-token'], WSOL);

/**
 * The pre-read's derived keys (s.19.4): the seller's token account (its ATA of the mint), its WSOL ATA, the venue's
 * volume accumulator and the accumulator's WSOL ATA. The builder takes the same derivations, so the two agree.
 */
export function probeKeys(
  venue: 'pump-curve' | 'pumpswap',
  seller: Address,
  mint: Address,
  tokenProgram: TokenProgram,
): { readonly tokenAccount: Address; readonly sellerWsol: Address; readonly accumulator: Address; readonly accumulatorWsol: Address } {
  if (venue !== 'pump-curve' && venue !== 'pumpswap') {
    throw new TypeError("the venue must be 'pump-curve' or 'pumpswap'");
  }
  if (tokenProgram !== 'spl' && tokenProgram !== 'token-2022') {
    throw new TypeError("the token program must be 'spl' or 'token-2022'");
  }
  const accumulator = userVolumeAccumulatorPda(venue === 'pump-curve' ? 'pump' : 'pumpswap', seller);
  return Object.freeze({
    tokenAccount: ataPda(seller, tokenProgramId(tokenProgram), mint),
    sellerWsol: wsolAta(seller),
    accumulator,
    accumulatorWsol: wsolAta(accumulator),
  });
}

// ---- reading the input: each field once (R5), every type checked (R4); a throw while reading is 'input'

const isAddress = (v: unknown): v is Address => typeof v === 'string' && base58Exact(v, 32) !== null;
/** The zero key (a checked address; an unreadable one counts as zero, so it is refused). */
const isZeroKey = (a: Address): boolean => (base58Exact(a, 32) ?? new Uint8Array(1)).every((b) => b === 0);
const isAmount = (v: unknown): v is TokenUnits => typeof v === 'bigint' && v >= 1n && v <= U64_MAX;
const isTokenProgram = (v: unknown): v is TokenProgram => v === 'spl' || v === 'token-2022';

/** A curve sell as read: sell_v3's fee recipient, creator and expected creator are not read (null). */
type CurveSnap = Omit<CurveSell, 'expectedCreator'> & { readonly expectedCreator: Address | null };
type Snap = CurveSnap | SwapSell;
type Keys = ReturnType<typeof probeKeys>;

/** A plain snapshot of the fields the form uses, or null when one is missing or of the wrong type. */
function snapshot(input: unknown): Snap | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null;
  }
  const o = input as Readonly<Record<string, unknown>>;
  const kind = o['kind'];
  if (kind !== 'sell-v3' && kind !== 'sell-v2' && kind !== 'swap-sell') {
    return null;
  }
  const mint = o['mint'];
  const tokenProgram = o['tokenProgram'];
  const seller = o['seller'];
  const sellerTokenAccount = o['sellerTokenAccount'];
  const buybackRecipient = o['buybackRecipient'];
  const mayhem = o['mayhem'];
  const amount = o['amount'];
  if (!isAddress(mint) || !isTokenProgram(tokenProgram) || !isAddress(seller) || !isAddress(sellerTokenAccount) || !isAddress(buybackRecipient) || typeof mayhem !== 'boolean' || !isAmount(amount)) {
    return null;
  }
  const common = { mint, tokenProgram, seller, sellerTokenAccount, buybackRecipient, mayhem, amount };
  if (kind === 'swap-sell') {
    const pool = o['pool'];
    const baseVault = o['baseVault'];
    const quoteVault = o['quoteVault'];
    const coinCreator = o['coinCreator'];
    const expectedCreator = o['expectedCreator'];
    const protocolFeeRecipient = o['protocolFeeRecipient'];
    const cashback = o['cashback'];
    if (!isAddress(pool) || !isAddress(baseVault) || !isAddress(quoteVault) || !isAddress(coinCreator) || !isAddress(expectedCreator) || !isAddress(protocolFeeRecipient) || typeof cashback !== 'boolean') {
      return null;
    }
    return { kind, ...common, pool, baseVault, quoteVault, coinCreator, expectedCreator, protocolFeeRecipient, cashback };
  }
  const curve = o['curve'];
  if (!isAddress(curve)) {
    return null;
  }
  if (kind === 'sell-v3') {
    // sell_v3 names no fee recipient and no creator: those fields are not read (R3)
    return { kind, ...common, curve, feeRecipient: null, creator: null, expectedCreator: null };
  }
  const feeRecipient = o['feeRecipient'];
  const creator = o['creator'];
  const expectedCreator = o['expectedCreator'];
  if (!isAddress(feeRecipient) || !isAddress(creator) || !isAddress(expectedCreator)) {
    return null;
  }
  return { kind, ...common, curve, feeRecipient, creator, expectedCreator };
}

// ---- the accounts of each form (s.19.3's tables, in order)

interface Meta {
  readonly key: Address;
  readonly w: boolean;
  readonly s: boolean;
}
interface Ix {
  readonly program: Address;
  readonly accounts: readonly Meta[];
  readonly data: readonly number[];
}

const ro = (key: Address): Meta => ({ key, w: false, s: false });
const rw = (key: Address): Meta => ({ key, w: true, s: false });
const payer = (key: Address): Meta => ({ key, w: true, s: true });
const sellData = (kind: SellKind, amount: bigint): number[] => [...DISC[kind], ...u64le(amount), ...u64le(MIN_OUT)];

function curveSellIx(s: CurveSnap, keys: Keys): Ix {
  const base = tokenProgramId(s.tokenProgram);
  const spl = PROGRAMS['spl-token'];
  const head = [ro(pumpGlobalPda()), ro(s.mint), ro(WSOL), ro(base), ro(spl)];
  const curveAccounts = [rw(s.curve), rw(ataPda(s.curve, base, s.mint)), rw(wsolAta(s.curve))];
  const tail = [ro(PROGRAMS.system), ro(eventAuthorityPda('pump')), ro(PROGRAMS.pump)];
  if (s.kind === 'sell-v3') {
    return {
      program: PROGRAMS.pump,
      accounts: [
        ...head,
        ...curveAccounts,
        payer(s.seller),
        rw(s.sellerTokenAccount),
        rw(keys.sellerWsol),
        rw(keys.accumulator),
        ro(feeConfigPda(PROGRAMS.pump)),
        rw(s.buybackRecipient),
        ...tail,
      ],
      data: sellData(s.kind, s.amount),
    };
  }
  const feeRecipient = s.feeRecipient as Address; // checked by snapshot for sell_v2
  const vault = creatorVaultPda(s.creator as Address);
  return {
    program: PROGRAMS.pump,
    accounts: [
      ...head,
      ro(PROGRAMS.ata),
      rw(feeRecipient),
      rw(wsolAta(feeRecipient)),
      rw(s.buybackRecipient),
      rw(wsolAta(s.buybackRecipient)),
      ...curveAccounts,
      payer(s.seller),
      rw(s.sellerTokenAccount),
      rw(keys.sellerWsol),
      rw(vault),
      rw(wsolAta(vault)),
      ro(sharingConfigPda(s.mint)),
      rw(keys.accumulator),
      rw(keys.accumulatorWsol),
      ro(feeConfigPda(PROGRAMS.pump)),
      ro(PROGRAMS['pump-fees']),
      ...tail,
    ],
    data: sellData(s.kind, s.amount),
  };
}

function swapIxs(s: SwapSell, keys: Keys): readonly Ix[] {
  const spl = PROGRAMS['spl-token'];
  const vaultAuthority = coinCreatorVaultAuthorityPda(s.coinCreator);
  const create: Ix = {
    program: PROGRAMS.ata,
    accounts: [payer(s.seller), rw(keys.sellerWsol), ro(s.seller), ro(WSOL), ro(PROGRAMS.system), ro(spl)],
    data: [ATA_CREATE_IDEMPOTENT],
  };
  const sell: Ix = {
    program: PROGRAMS.pumpswap,
    accounts: [
      rw(s.pool),
      payer(s.seller),
      ro(swapGlobalConfigPda()),
      ro(s.mint),
      ro(WSOL),
      rw(s.sellerTokenAccount),
      rw(keys.sellerWsol),
      rw(s.baseVault),
      rw(s.quoteVault),
      ro(s.protocolFeeRecipient),
      rw(wsolAta(s.protocolFeeRecipient)),
      ro(tokenProgramId(s.tokenProgram)),
      ro(spl),
      ro(PROGRAMS.system),
      ro(PROGRAMS.ata),
      ro(eventAuthorityPda('pumpswap')),
      ro(PROGRAMS.pumpswap),
      rw(wsolAta(vaultAuthority)),
      ro(vaultAuthority),
      ro(feeConfigPda(PROGRAMS.pumpswap)),
      ro(PROGRAMS['pump-fees']),
      // remaining accounts: the cashback pair in the SDK's order (P81), then pool_v2, the buyback recipient, its ATA
      ...(s.cashback ? [rw(keys.accumulatorWsol), rw(keys.accumulator)] : []),
      ro(poolV2Pda(s.mint)),
      ro(s.buybackRecipient),
      rw(wsolAta(s.buybackRecipient)),
    ],
    data: sellData(s.kind, s.amount),
  };
  const close: Ix = {
    program: spl,
    accounts: [rw(keys.sellerWsol), rw(s.seller), { key: s.seller, w: false, s: true }],
    data: [CLOSE_ACCOUNT],
  };
  return [create, sell, close];
}

// ---- compiling the message (s.19.3: keys by first appearance, flags merged by OR)

interface Compiled {
  readonly bytes: Uint8Array;
  readonly keys: readonly Address[];
}

function compile(payerKey: Address, ixs: readonly Ix[]): Compiled | Refused {
  const flags = new Map<Address, { w: boolean; s: boolean }>([[payerKey, { w: true, s: true }]]);
  const order: Address[] = [payerKey];
  const use = (m: Meta): void => {
    const f = flags.get(m.key);
    if (f === undefined) {
      flags.set(m.key, { w: m.w, s: m.s });
      order.push(m.key);
    } else {
      f.w ||= m.w;
      f.s ||= m.s;
    }
  };
  for (const ix of ixs) {
    ix.accounts.forEach(use);
    use(ro(ix.program));
  }
  if (order.some((k) => k !== payerKey && flags.get(k)?.s === true)) {
    return Object.freeze({ refused: 'signer' });
  }
  if (ixs.some((ix) => flags.get(ix.program)?.w === true)) {
    return Object.freeze({ refused: 'program-writable' });
  }
  const rest = order.slice(1);
  const keys = [payerKey, ...rest.filter((k) => flags.get(k)?.w === true), ...rest.filter((k) => flags.get(k)?.w !== true)];
  if (keys.length > MAX_KEYS) {
    return Object.freeze({ refused: 'size' });
  }
  const index = new Map(keys.map((k, i) => [k, i]));
  const at = (k: Address): number => index.get(k) ?? 0; // every key is listed above
  const parts: number[] = [1, ...new Uint8Array(64), V0_PREFIX, 1, 0, rest.filter((k) => flags.get(k)?.w !== true).length, ...cu16(keys.length)];
  for (const k of keys) {
    parts.push(...(base58Exact(k, 32) ?? new Uint8Array(32)));
  }
  parts.push(...new Uint8Array(32), ...cu16(ixs.length));
  for (const ix of ixs) {
    parts.push(at(ix.program), ...cu16(ix.accounts.length), ...ix.accounts.map((m) => at(m.key)), ...cu16(ix.data.length), ...ix.data);
  }
  parts.push(...cu16(0));
  if (parts.length > MAX_TX_BYTES) {
    return Object.freeze({ refused: 'size' });
  }
  return { bytes: Uint8Array.from(parts), keys: Object.freeze(keys) };
}

/** The unsigned v0 sell for one holder, or a refusal (s.19.3); never a throw. */
export function buildSellTx(input: CurveSell | SwapSell): ProbeTx | Refused {
  try {
    return build(input);
  } catch {
    return Object.freeze({ refused: 'input' });
  }
}

function build(input: unknown): ProbeTx | Refused {
  const s = snapshot(input);
  if (s === null) {
    return Object.freeze({ refused: 'input' });
  }
  if (s.mayhem) {
    return Object.freeze({ refused: 'mayhem' });
  }
  if (s.kind !== 'sell-v3') {
    const creator = s.kind === 'swap-sell' ? s.coinCreator : s.creator;
    if (creator === null || isZeroKey(creator) || creator !== s.expectedCreator) {
      return Object.freeze({ refused: 'creator' });
    }
  }
  const keys = probeKeys(s.kind === 'swap-sell' ? 'pumpswap' : 'pump-curve', s.seller, s.mint, s.tokenProgram);
  if (s.sellerTokenAccount !== keys.tokenAccount || (s.kind !== 'swap-sell' && s.curve !== curvePda(s.mint))) {
    return Object.freeze({ refused: 'input' });
  }
  const ixs = s.kind === 'swap-sell' ? swapIxs(s, keys) : [curveSellIx(s, keys)];
  const c = compile(s.seller, ixs);
  if ('refused' in c) {
    return c;
  }
  const indexOf = (k: Address): number => c.keys.indexOf(k);
  const raw = c.bytes;
  const watched =
    s.kind === 'swap-sell' ? (s.cashback ? [indexOf(keys.accumulatorWsol), indexOf(keys.accumulator)] : []) : [indexOf(keys.accumulator)];
  return Object.freeze({
    get bytes(): Uint8Array {
      return raw.slice();
    },
    keys: c.keys,
    sellIndex: s.kind === 'swap-sell' ? 1 : 0,
    sellerTokenIndex: indexOf(s.sellerTokenAccount),
    helperIndex: s.kind === 'swap-sell' ? indexOf(keys.sellerWsol) : null,
    watched: Object.freeze(watched),
    venueProgram: s.kind === 'swap-sell' ? 'pumpswap' : 'pump',
    kind: s.kind,
  });
}
