// Synthetic worlds and injected fakes for the 3f-3 tests of safety/probe.ts (PHASE3_DESIGN s.19.2 to s.19.12), written
// from the design text before the code exists (D14). A probe world is one vet world of tests/unit/safety/vet-fixtures.ts
// (a pump.fun curve or a canonical PumpSwap pool, SPL Token or Token-2022, the cashback flag set or not), a holder list
// of the shape holdersOf gives (largest first, ranks by owner: ten big owners, the creator at rank 11, then the
// candidates), and the accounts the pre-read may ask for, per owner: the wallet, its ATA of the mint, its WSOL ATA, the
// venue's user volume accumulator and that accumulator's WSOL ATA. The fakes record every argument: the client
// (`accounts` from the map, `simulate` scripted per test, by default a successful sell whose logs, balances, token
// lists and event are made from the transaction the probe sent, decoded with probe-tx-fixtures.ts's decodeTx), the
// rent, a scripted pricer, the random source, the monotonic clock and the notes.
//
// D13: every wallet, account, holder, creator and recipient here is a synthetic key made at run time from bytes
// (pool-fixtures.ts's synthBytes with the salts of PSALT, layouts.ts's keyBytes for the Global and GlobalConfig
// recipients); program ids come from src/venues/programs.ts and PDAs from src/venues/pda.ts. Log lines are built from
// the grammar of ingest/logs.ts (as tests/unit/ingest/logs.test.ts does) and decoded by chain/decode.ts, the only
// maker of UntrustedText. Amounts, rents and slots are made up (the rents are s.19.4's "today" values).
//
// The pricer is scripted, never paper-model's: a buy answers PLANNED (plannedTokens); a sell answers QUOTE when its
// read is the vet's PoolRead with exactly s.19.7's reserve fields replaced by the last built event's pre-trade
// reserves, and QPRE for any other read (so a quote taken on the pre-read's reserves, on post-trade reserves or with
// the pre-read Pool's virtual quote shows as a 204-bps loss, never a pass).
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { ReadClient } from '../../../src/chain/client.ts';
import { decodeLogsResult, type Account, type SimResult, type TokenBalance, type TxError, type UntrustedText } from '../../../src/chain/decode.ts';
import type { ChainFailure, ChainResult } from '../../../src/chain/rpc.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { base58Of, base64Of, hexOf } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { address, slot, type Address } from '../../../src/core/solana.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import type { PoolRead } from '../../../src/execution/paper-model.ts';
import type { HolderAccount } from '../../../src/safety/holders.ts';
import type { CheckResult } from '../../../src/safety/policy.ts';
import { PROBE_RULES, createProbe } from '../../../src/safety/probe.ts';
import type { ProbeContext, ProbeSummary } from '../../../src/safety/vet.ts';
import { ataPda, isOnCurve, pumpGlobalPda, swapGlobalConfigPda, userVolumeAccumulatorPda } from '../../../src/venues/pda.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import { acct, synthBytes, synthKey } from '../ingest/pool-fixtures.ts';
import { buildSellEvent, buildTradeEvent, type SellFields, type TradeFields } from '../venues/event-layouts.ts';
import {
  GLOBAL_CONFIG_DEFAULTS,
  GLOBAL_DEFAULTS,
  addrOrNull,
  buildPumpGlobal,
  buildSwapGlobalConfig,
  buildTokenAccount,
  type GlobalConfigFields,
  type GlobalFields,
} from '../venues/layouts.ts';
import { DISC, decodeTx, type Decoded } from './probe-tx-fixtures.ts';
import { bytesOf, readOf, world, type Program, type World } from './vet-fixtures.ts';

export { PROBE_RULES, createProbe };
export type Probe = ReturnType<typeof createProbe>;
export type ProbeDepsT = Parameters<typeof createProbe>[0];
export type PVenue = 'pump-curve' | 'pumpswap';
export type Outcome = { readonly check: CheckResult; readonly summary: ProbeSummary };

/** The salts of synthBytes used here (pool-fixtures 1 to 4, holder-fixtures 20 to 24, mint-fixtures 40 to 42, vet-fixtures 60 to 65, deploy 71, metaplex 90 and 91). */
export const PSALT = Object.freeze({ cand: 150, top: 151, creator: 152, off: 153, other: 154, stranger: 155, extra: 156 });

/** The scripted buy quote: plannedTokens, the tokens of HARD_CAPS.positionLamports at the vet's reserves (s.5.7). */
export const PLANNED = 2_000_000_000_000n;
/** A candidate's balance (above PLANNED). */
export const HOLD = 5_000_000_000_000n;
/** The scripted sell quote on the event's reserves: 1 bp is BP lamports. */
export const QUOTE = 50_000_000n;
export const BP = QUOTE / 10_000n;
/** The scripted sell quote on every other read: moveBps = ceil((QPRE - QUOTE) x 10,000 / QUOTE) = 200. */
export const QPRE = 51_000_000n;
export const MOVE_BPS = 200;
/** The default payout: 12 bps below QUOTE. */
export const LOSS_BPS = 12;
export const PROCEEDS = QUOTE - BigInt(LOSS_BPS) * BP;
export const FEE = 5_000n;
/** The pre-read's context slot (s0) and the simulation's (s1): 7 slots apart (live: 7 and 11). */
export const S0 = 2_000n;
export const S1 = 2_007n;
export const WALLET = 10_000_000_000n;
/** s.19.4's rents today: rent(0) and rent(165); the floors 334,600 (curve) and 1,089,075 (PumpSwap). */
export const RENT0 = 329_600n;
export const RENT165 = 754_475n;
export const CURVE_FLOOR = RENT0 + 5_000n;
export const SWAP_FLOOR = CURVE_FLOOR + RENT165;
assert.equal(CURVE_FLOOR, 334_600n);
assert.equal(SWAP_FLOOR, 1_089_075n);
export const ACC_LAMPORTS = 1_500_000n;
export const NOW = 50_000_000;
/** The curve event's pre-trade reserves (vq, vt) and its fee parts. */
export const EVQ = 40_000_000_000n;
export const EVT = 700_000_000_000_000n;
export const EV_FEE = 500_000n;
export const EV_CREATOR_FEE = 150_000n;
export const EV_CASHBACK = 100_000n;
/** The pool event's pre-trade reserves: B, the quote vault QB and its own virtual quote V (Q = QB + V = 87.5 SOL, unlike
 *  the vet's 88 SOL and unlike QB plus the pre-read Pool's 3 SOL). */
export const EB = 200_000_000_000_123n;
export const EQB = 84_500_000_000n;
export const EV = 3_000_000_000n + 1_000_000_000n;
export const OTHER_PROGRAM: Address = synthKey(1, PSALT.other);
export const ZERO_OVERLAY_FIELDS = Object.freeze({ quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });
export const P1_SAFETY = Object.freeze({ priority: 'P1', feature: 'safety' });
export const NONE_SUMMARY: ProbeSummary = Object.freeze({ method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null });
const U64 = (1n << 64n) - 1n;

/** The first `count` synthBytes(i, salt) on (or off) the ed25519 curve, from index `from`. */
export function keysOnCurve(count: number, salt: number, onCurve = true, from = 0): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = from; out.length < count; i += 1) {
    assert.ok(i < 100_000, 'enough synthetic keys');
    const b = synthBytes(i, salt);
    if (isOnCurve(b) === onCurve) {
      out.push(b);
    }
  }
  return out;
}
const asAddress = (b: Uint8Array): Address => address(base58Of(b));

export interface Holder {
  readonly owner: Address;
  readonly ownerBytes: Uint8Array;
  readonly account: Address;
  readonly amount: bigint;
  readonly rank: number;
}

export interface PWorldSpec {
  readonly venue?: PVenue;
  readonly program?: Program;
  readonly cashback?: boolean;
  readonly index?: number;
  /** The qualified holders after the top 10 and the creator (default 3). */
  readonly candidates?: number;
}

export interface PW {
  readonly venue: PVenue;
  readonly program: Program;
  readonly cashback: boolean;
  readonly w: World;
  readonly read: PoolRead;
  readonly mint: Address;
  readonly pool: Address;
  readonly creator: Address;
  readonly creatorBytes: Uint8Array;
  readonly tokenProgramId: Address;
  readonly top: readonly Holder[];
  readonly creatorHolder: Holder;
  readonly cands: readonly Holder[];
  readonly holders: readonly HolderAccount[];
  readonly venueAccount: Account;
  readonly configKey: Address;
  readonly config: Account;
  /** Every fee, protocol and buyback recipient of the default Global or GlobalConfig. */
  readonly recipients: readonly Address[];
}

export const tokenProgramIdOf = (p: Program): Address => (p === 'spl' ? PROGRAMS['spl-token'] : PROGRAMS['token-2022']);
export const holderAccountsOf = (hs: readonly Holder[]): readonly HolderAccount[] =>
  Object.freeze(hs.map((h) => Object.freeze({ account: h.account, owner: h.owner, amount: h.amount as TokenUnits, rank: h.rank })));

/** A holder of `ownerBytes`: its account the ATA of the mint unless given. */
export function holderOf(pw: { readonly mint: Address; readonly tokenProgramId: Address }, ownerBytes: Uint8Array, amount: bigint, rank: number, account?: Address): Holder {
  const owner = asAddress(ownerBytes);
  return Object.freeze({ owner, ownerBytes, account: account ?? ataPda(owner, pw.tokenProgramId, pw.mint), amount, rank });
}

const WORLDS = new Map<string, PW>();

/** A probe world (cached: everything in it is frozen or copied by the harness). */
export function pworld(spec: PWorldSpec = {}): PW {
  const venue = spec.venue ?? 'pump-curve';
  const program = spec.program ?? 'token-2022';
  const cashback = spec.cashback ?? false;
  const index = spec.index ?? 0;
  const count = spec.candidates ?? 3;
  const key = `${venue}/${program}/${String(cashback)}/${String(index)}/${String(count)}`;
  const cached = WORLDS.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const creatorBytes = keysOnCurve(1, PSALT.creator, true, index * 10)[0] ?? assert.fail('a creator key');
  const flag = cashback ? 1 : 0;
  const w = world({ venue, program, index, creator: creatorBytes, curve: { cashback: flag }, pool: { cashback: flag } });
  const read = readOf(w);
  const venueAccount = w.chain.get(w.pool) ?? assert.fail('the venue account');
  const tokenProgramId = tokenProgramIdOf(program);
  const base = { mint: w.mint, tokenProgramId };
  const top = keysOnCurve(10, PSALT.top, true, index * 20).map((b, j) => holderOf(base, b, 100_000_000_000_000n - BigInt(j) * 1_000_000_000_000n, j + 1));
  const creatorHolder = holderOf(base, creatorBytes, 20_000_000_000_000n, 11);
  const cands = keysOnCurve(count, PSALT.cand, true, index * 100).map((b, i) => holderOf(base, b, HOLD, 12 + i));
  const configKey = venue === 'pump-curve' ? pumpGlobalPda() : swapGlobalConfigPda();
  const config = venue === 'pump-curve' ? acct(PROGRAMS.pump, buildPumpGlobal()) : acct(PROGRAMS.pumpswap, buildSwapGlobalConfig());
  const recipients = [
    GLOBAL_DEFAULTS.feeRecipient,
    ...GLOBAL_DEFAULTS.feeRecipients,
    ...GLOBAL_DEFAULTS.buybackFeeRecipients,
    ...GLOBAL_CONFIG_DEFAULTS.protocolFeeRecipients,
    ...GLOBAL_CONFIG_DEFAULTS.buybackFeeRecipients,
  ]
    .map(addrOrNull)
    .filter((a): a is Address => a !== null);
  const pw: PW = Object.freeze({
    venue,
    program,
    cashback,
    w,
    read,
    mint: w.mint,
    pool: w.pool,
    creator: asAddress(creatorBytes),
    creatorBytes,
    tokenProgramId,
    top: Object.freeze(top),
    creatorHolder,
    cands: Object.freeze(cands),
    holders: holderAccountsOf([...top, creatorHolder, ...cands]),
    venueAccount,
    configKey,
    config,
    recipients: Object.freeze(recipients),
  });
  WORLDS.set(key, pw);
  return pw;
}

/** The accounts the pre-read asks about one owner (s.19.4), derived from the design text. */
export interface SeatKeys {
  readonly wallet: Address;
  readonly token: Address;
  readonly wsol: Address;
  readonly acc: Address;
  readonly accWsol: Address;
}
export function seatKeys(pw: PW, owner: Address): SeatKeys {
  const acc = userVolumeAccumulatorPda(pw.venue === 'pump-curve' ? 'pump' : 'pumpswap', owner);
  return Object.freeze({
    wallet: owner,
    token: ataPda(owner, pw.tokenProgramId, pw.mint),
    wsol: ataPda(owner, PROGRAMS['spl-token'], WSOL),
    acc,
    accWsol: ataPda(acc, PROGRAMS['spl-token'], WSOL),
  });
}
/** The pre-read keys of s.19.4's table for one owner, in order. */
export function preKeys(pw: PW, owner: Address): readonly Address[] {
  const k = seatKeys(pw, owner);
  return pw.venue === 'pump-curve' ? [pw.pool, pw.configKey, k.wallet, k.token, k.acc] : [pw.pool, pw.configKey, k.wallet, k.token, k.wsol, k.acc, k.accWsol];
}

export function walletAccount(lamports: bigint = WALLET, over: Partial<Account> = {}): Account {
  return Object.freeze({ lamports: lamports as Lamports, owner: PROGRAMS.system, executable: false, rentEpoch: U64, space: 0, data: new Uint8Array(0), ...over });
}
export function tokenAccount(pw: PW, ownerBytes: Uint8Array, amount: bigint, o: { readonly program?: Program; readonly mint?: Address; readonly state?: number; readonly len?: number } = {}): Account {
  const program = o.program ?? pw.program;
  const len = o.len ?? (program === 'spl' ? 165 : 170);
  return acct(tokenProgramIdOf(program), buildTokenAccount(len, { mint: bytesOf(o.mint ?? pw.mint), owner: ownerBytes, amount, state: o.state ?? 1 }, 2), 2_039_280n);
}
export function accumulatorAccount(pw: PW, owner: Address = pw.venue === 'pump-curve' ? PROGRAMS.pump : PROGRAMS.pumpswap): Account {
  return acct(owner, new Uint8Array(pw.venue === 'pump-curve' ? 136 : 128).fill(3), ACC_LAMPORTS);
}
export function wsolAccount(holderBytes: Uint8Array, programOwner: Address = PROGRAMS['spl-token']): Account {
  return acct(programOwner, buildTokenAccount(165, { mint: bytesOf(WSOL), owner: holderBytes, amount: 0n }, 2), 2_039_280n);
}

export interface Seat {
  readonly wallet?: Account | null;
  readonly token?: Account | null;
  readonly wsol?: Account | null;
  readonly acc?: Account | null;
  readonly accWsol?: Account | null;
}

/** Puts one owner's accounts in the map: a funded system wallet, its ATA holding `h.amount` (or `balance`), no WSOL
 *  ATA, the venue's accumulator and the accumulator's WSOL ATA; then `patch`. */
export function seatInto(chain: Map<string, Account | null>, pw: PW, h: Holder, patch: Seat = {}, balance: bigint = h.amount): void {
  const k = seatKeys(pw, h.owner);
  chain.set(k.wallet, patch.wallet === undefined ? walletAccount() : patch.wallet);
  chain.set(k.token, patch.token === undefined ? tokenAccount(pw, h.ownerBytes, balance) : patch.token);
  chain.set(k.wsol, patch.wsol === undefined ? null : patch.wsol);
  chain.set(k.acc, patch.acc === undefined ? accumulatorAccount(pw) : patch.acc);
  chain.set(k.accWsol, patch.accWsol === undefined ? wsolAccount(bytesOf(k.acc)) : patch.accWsol);
}

// ---------------------------------------------------------------- log lines (ingest/logs.ts's grammar)

const SIG = base58Of(new Uint8Array(64).fill(9));
/** Log lines as chain/decode.ts makes them (the only maker of UntrustedText). */
export function linesOf(texts: readonly string[]): readonly UntrustedText[] {
  const d = decodeLogsResult(parseLossless(`{"context":{"slot":5},"value":{"signature":"${SIG}","err":null,"logs":${JSON.stringify(texts)}}}`));
  assert.ok(d.ok, 'the test lines decode');
  return d.value.logs;
}
export type FailProgram = 'pump' | 'pumpswap' | 'pump-fees' | 'spl-token' | 'token-2022' | 'system' | 'ata' | 'other';
export const idOf = (p: FailProgram): Address => (p === 'other' ? OTHER_PROGRAM : PROGRAMS[p]);
export const venueId = (pw: PW): Address => (pw.venue === 'pump-curve' ? PROGRAMS.pump : PROGRAMS.pumpswap);
export const dataLine = (payload: Uint8Array): string => `Program data: ${base64Of(payload)}`;
export const failText = (code: number | null, text = 'invalid account data for instruction'): string => (code === null ? text : `custom program error: 0x${code.toString(16)}`);

/** The ATA create's lines before a PumpSwap sell (top-level 0), nothing on a curve. */
export function prefixLines(pw: PW): string[] {
  return pw.venue === 'pumpswap' ? [`Program ${PROGRAMS.ata} invoke [1]`, `Program ${PROGRAMS.ata} success`] : [];
}
/** The close's lines after a PumpSwap sell (top-level 2), nothing on a curve. */
export function suffixLines(pw: PW): string[] {
  return pw.venue === 'pumpswap' ? [`Program ${PROGRAMS['spl-token']} invoke [1]`, `Program ${PROGRAMS['spl-token']} success`] : [];
}
/** A successful sell frame with `inner` lines inside it (after one token transfer). */
export function sellLines(pw: PW, inner: readonly string[]): string[] {
  const v = venueId(pw);
  const t = pw.tokenProgramId;
  return [
    ...prefixLines(pw),
    `Program ${v} invoke [1]`,
    'Program log: Instruction: Sell',
    `Program ${t} invoke [2]`,
    `Program ${t} success`,
    ...inner,
    `Program ${v} consumed 40000 of 200000 compute units`,
    `Program ${v} success`,
    ...suffixLines(pw),
  ];
}
/** A failed sell: the failing frame `program` (the venue itself at depth 1, else a CPI at depth 2; with `hook`, a CPI at
 *  depth 3 inside a Token-2022 frame), the error propagated to the top. */
export function failLines(pw: PW, program: FailProgram, code: number | null, o: { readonly hook?: boolean; readonly text?: string } = {}): string[] {
  const v = venueId(pw);
  const p = idOf(program);
  const e = failText(code, o.text);
  if (o.hook === true) {
    const t = PROGRAMS['token-2022'];
    return [...prefixLines(pw), `Program ${v} invoke [1]`, `Program ${t} invoke [2]`, `Program ${p} invoke [3]`, `Program ${p} failed: ${e}`, `Program ${t} failed: ${e}`, `Program ${v} failed: ${e}`];
  }
  if (p === v) {
    return [...prefixLines(pw), `Program ${v} invoke [1]`, 'Program log: Instruction: Sell', `Program ${v} failed: ${e}`];
  }
  return [...prefixLines(pw), `Program ${v} invoke [1]`, `Program ${p} invoke [2]`, `Program ${p} failed: ${e}`, `Program ${v} failed: ${e}`];
}

// ---------------------------------------------------------------- the transaction the probe sent

export interface SentTx {
  readonly bytes: Uint8Array;
  readonly d: Decoded;
  readonly keys: readonly Address[];
  readonly seller: Address;
  readonly kind: 'sell-v3' | 'sell-v2' | 'swap-sell' | 'unknown';
  readonly sellIndex: 0 | 1;
  /** The sell instruction's accounts, as addresses, in order. */
  readonly sellAccounts: readonly Address[];
  readonly amount: bigint;
  readonly minOut: bigint;
  readonly sellerTokenIndex: number;
  readonly helperIndex: number | null;
  readonly watched: readonly number[];
}

function u64At(b: Uint8Array, at: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    v = (v << 8n) | BigInt(b[at + i] ?? 0);
  }
  return v;
}

export function sentTx(pw: PW, bytes: Uint8Array): SentTx {
  const d = decodeTx(bytes);
  const sellIndex: 0 | 1 = pw.venue === 'pumpswap' ? 1 : 0;
  const ix = d.ixs[sellIndex] ?? assert.fail('the sell instruction');
  const disc = hexOf(ix.data.subarray(0, 8));
  const kind = disc === DISC['sell-v3'] ? 'sell-v3' : disc === DISC['sell-v2'] ? 'sell-v2' : disc === DISC['swap-sell'] ? 'swap-sell' : 'unknown';
  const seller = d.keys[0] ?? assert.fail('a payer');
  const k = seatKeys(pw, seller);
  const keys = d.keys;
  const watched = pw.venue === 'pump-curve' ? [keys.indexOf(k.acc)] : ix.accounts.length === 26 ? [keys.indexOf(k.accWsol), keys.indexOf(k.acc)] : [];
  return Object.freeze({
    bytes,
    d,
    keys,
    seller,
    kind,
    sellIndex,
    sellAccounts: ix.accounts.map((i) => keys[i] ?? assert.fail('an account index')),
    amount: u64At(ix.data, 8),
    minOut: u64At(ix.data, 16),
    sellerTokenIndex: keys.indexOf(k.token),
    helperIndex: pw.venue === 'pumpswap' ? keys.indexOf(k.wsol) : null,
    watched,
  });
}

// ---------------------------------------------------------------- simulation answers

export type EventR = { readonly kind: 'curve'; readonly vq: bigint; readonly vt: bigint } | { readonly kind: 'pool'; readonly B: bigint; readonly Q: bigint; readonly qr: bigint };

/** A simulation answer being built (every field writable; `logs` as text until the end). */
export interface SimDraft {
  err: TxError | null;
  executed: boolean;
  logs: string[];
  /** Hand the logs over as plain strings, not UntrustedText (J6). */
  rawLogs: boolean;
  unitsConsumed: bigint;
  fee: bigint | null;
  balances: { pre: bigint[]; post: bigint[] } | null;
  tokens: { pre: TokenBalance[] | null; post: TokenBalance[] | null };
  s1: bigint | null;
  judged: unknown;
}

export interface PassOpts {
  /** What reaches the payer net of the fee (default PROCEEDS). */
  readonly proceeds?: bigint;
  /** The event's payout (default: proceeds). */
  readonly netOut?: bigint;
  readonly fee?: bigint;
  /** The seller's token decrease (default plannedTokens). */
  readonly decrease?: bigint;
  readonly trade?: Partial<TradeFields>;
  readonly sell?: Partial<SellFields>;
  readonly reserves?: { readonly vq: bigint; readonly vt: bigint } | { readonly B: bigint; readonly QB: bigint; readonly V: bigint };
  /** The payloads written in the sell frame (default: [the event]). */
  readonly payloads?: (event: Uint8Array) => readonly Uint8Array[];
  /** The whole log, from the payload lines (default: sellLines). */
  readonly lines?: (payloadLines: readonly string[]) => readonly string[];
  readonly edit?: (s: SimDraft, tx: SentTx) => void;
}

const tb = (pw: PW, i: number, amount: bigint, owner: Address | null, mint: Address = pw.mint): TokenBalance =>
  Object.freeze({ accountIndex: i, mint, amount: amount as TokenUnits, decimals: 6, owner, programId: pw.tokenProgramId });

/** The event of a successful sell of `tx` paying `netOut`; records its pre-trade reserves in `h.eventR`. */
export function eventFor(h: Harness, tx: SentTx, netOut: bigint, o: PassOpts = {}): Uint8Array {
  const pw = h.pw;
  if (pw.venue === 'pump-curve') {
    const r = o.reserves !== undefined && 'vq' in o.reserves ? o.reserves : { vq: EVQ, vt: EVT };
    const cashback = pw.cashback ? EV_CASHBACK : 0n;
    const solAmount = netOut + EV_FEE + EV_CREATOR_FEE + cashback;
    h.eventR = { kind: 'curve', vq: r.vq, vt: r.vt };
    return buildTradeEvent({
      mint: bytesOf(pw.mint),
      user: bytesOf(tx.seller),
      isBuy: 0,
      tokenAmount: h.planned,
      solAmount,
      virtualSolReserves: r.vq - solAmount,
      virtualTokenReserves: r.vt + h.planned,
      fee: EV_FEE,
      creatorFee: EV_CREATOR_FEE,
      cashback,
      creator: pw.creatorBytes,
      ...o.trade,
    });
  }
  const r = o.reserves !== undefined && 'B' in o.reserves ? o.reserves : { B: EB, QB: EQB, V: EV };
  const q = r.QB + r.V;
  h.eventR = { kind: 'pool', B: r.B, Q: q, qr: q < pw.read.quoteReserve ? q : pw.read.quoteReserve };
  return buildSellEvent({
    pool: bytesOf(pw.pool),
    user: bytesOf(tx.seller),
    baseAmountIn: h.planned,
    poolBaseTokenReserves: r.B,
    poolQuoteTokenReserves: r.QB,
    virtualQuoteReserves: r.V,
    userQuoteAmountOut: netOut,
    coinCreator: pw.creatorBytes,
    ...o.sell,
  });
}

/** A draft of a successful sell (s.19.8's shape): balances as long as the keys, the fee, one token entry each side. */
export function passDraft(h: Harness, tx: SentTx, o: PassOpts = {}): SimDraft {
  const pw = h.pw;
  const fee = o.fee ?? FEE;
  const proceeds = o.proceeds ?? PROCEEDS;
  const event = eventFor(h, tx, o.netOut ?? proceeds, o);
  h.payloads.push(event);
  const payloads = o.payloads === undefined ? [event] : o.payloads(event);
  const dataLines = payloads.map(dataLine);
  const n = tx.keys.length;
  const pre: bigint[] = Array.from({ length: n }, () => 2_000_000n);
  pre[0] = WALLET;
  for (const i of tx.watched) {
    pre[i] = ACC_LAMPORTS;
  }
  if (tx.helperIndex !== null && tx.helperIndex >= 0) {
    pre[tx.helperIndex] = 0n;
  }
  const post = [...pre];
  post[0] = WALLET - fee + proceeds;
  const hold = HOLD;
  return {
    err: null,
    executed: true,
    logs: [...(o.lines === undefined ? sellLines(pw, dataLines) : o.lines(dataLines))],
    rawLogs: false,
    unitsConsumed: 60_000n,
    fee,
    balances: { pre, post },
    tokens: { pre: [tb(pw, tx.sellerTokenIndex, hold, tx.seller)], post: [tb(pw, tx.sellerTokenIndex, hold - (o.decrease ?? h.planned), tx.seller)] },
    s1: S1,
    judged: true,
  };
}
/** A draft of a failed sell: `err`, the lines, the fee charged, no token lists. */
export function failDraft(h: Harness, tx: SentTx, err: TxError, lines: readonly string[]): SimDraft {
  const n = tx.keys.length;
  const pre: bigint[] = Array.from({ length: n }, () => 2_000_000n);
  pre[0] = WALLET;
  const post = [...pre];
  post[0] = WALLET - FEE;
  return { err, executed: true, logs: [...lines], rawLogs: false, unitsConsumed: 30_000n, fee: FEE, balances: { pre, post }, tokens: { pre: null, post: null }, s1: S1, judged: true };
}
export const ixErr = (index: number, custom: number | null): TxError => Object.freeze({ kind: 'instruction', index, custom, name: null });

/** The ChainResult of a draft. */
export function answerOf(s: SimDraft): ChainResult<SimResult> {
  const value: SimResult = Object.freeze({
    err: s.err,
    executed: s.executed,
    logs: s.rawLogs ? (s.logs as unknown as readonly UntrustedText[]) : linesOf(s.logs),
    unitsConsumed: s.unitsConsumed,
    fee: s.fee as Lamports | null,
    balances: s.balances === null ? null : Object.freeze({ pre: Object.freeze([...s.balances.pre]) as readonly Lamports[], post: Object.freeze([...s.balances.post]) as readonly Lamports[] }),
    tokens: Object.freeze({ pre: s.tokens.pre, post: s.tokens.post }),
    returnData: null,
  });
  return Object.freeze({ ok: true, value, contextSlot: s.s1 === null ? null : slot(s.s1), latencyMs: 3, judged: s.judged as boolean });
}
export const failure = (f: ChainFailure): ChainResult<never> => Object.freeze({ ok: false, failure: f });
export function okAccounts(value: readonly (Account | null)[], contextSlot: bigint | null = S0, judged: unknown = true): ChainResult<readonly (Account | null)[]> {
  return Object.freeze({ ok: true, value: Object.freeze([...value]), contextSlot: contextSlot === null ? null : slot(contextSlot), latencyMs: 2, judged: judged as boolean });
}

// ---------------------------------------------------------------- the harness

export interface PricerCall {
  readonly side: unknown;
  readonly amount: unknown;
  readonly read: unknown;
  readonly overlay: unknown;
}
export interface Script {
  /** The pre-read answer (default: the map, at S0). */
  accounts?: (keys: readonly Address[], n: number) => unknown;
  /** The simulation answer (default: a successful sell). */
  simulate?: (tx: SentTx, n: number) => unknown;
  planned?: () => unknown;
  /** A sell quote (default: QUOTE on the event's reserves, QPRE otherwise). */
  quote?: (read: unknown, n: number) => unknown;
  random?: () => unknown;
  rent?: (bytes: unknown) => unknown;
  mono?: () => unknown;
  builderSuspect?: () => void;
  sellDisabled?: () => void;
}
export interface Harness {
  readonly pw: PW;
  readonly chain: Map<string, Account | null>;
  readonly pre: { readonly keys: readonly Address[]; readonly opts: unknown; readonly argc: number }[];
  readonly sims: { readonly bytes: Uint8Array; readonly opts: unknown; readonly tx: SentTx | null }[];
  readonly quotes: PricerCall[];
  readonly rents: unknown[][];
  readonly randoms: unknown[][];
  readonly notes: { readonly name: string; readonly args: unknown[] }[];
  /** Event payloads built (none may appear in an output, C87). */
  readonly payloads: Uint8Array[];
  /** Fixture-side errors (an undecodable transaction): every test expects none. */
  readonly errors: string[];
  readonly script: Script;
  readonly planned: bigint;
  now: unknown;
  eventR: EventR | null;
  holders: readonly HolderAccount[];
  readonly probe: Probe;
  run(over?: CtxOver): Promise<Outcome>;
  seat(holder: Holder, patch?: Seat, balance?: bigint): void;
}
export type CtxOver = { readonly [K in keyof ProbeContext]?: unknown } & { readonly tokenProgram?: unknown; readonly maxLossBps?: unknown };

/** The context of s.19.1 (with 3f-3's two fields): the world's request, read, holders and creator. */
export function ctxOf(pw: PW, holders: readonly HolderAccount[], over: CtxOver = {}): ProbeContext {
  return Object.freeze({ request: pw.w.request, read: pw.read, holders, creator: pw.creator, tokenProgram: pw.program, maxLossBps: 100, ...over }) as unknown as ProbeContext;
}

const cloneAccount = (a: Account | null): Account | null => (a === null ? null : Object.freeze({ ...a, data: a.data.slice() }));

function isEventRead(h: Harness, read: unknown): boolean {
  const r = read as PoolRead;
  const e = h.eventR;
  const v = h.pw.read;
  if (e === null || typeof r !== 'object' || r === null) {
    return false;
  }
  if (e.kind === 'curve') {
    if (r.curve === null || r.curve === undefined || v.curve === null) {
      return false;
    }
    const strip = (x: PoolRead): unknown => ({ ...x, curve: { ...x.curve, virtualQuote: 0n, virtualToken: 0n } });
    return r.curve.virtualQuote === e.vq && r.curve.virtualToken === e.vt && isDeepStrictEqual(strip(r), strip(v));
  }
  const strip = (x: PoolRead): unknown => ({ ...x, tokenReserve: 0n, effectiveQuote: 0n, quoteReserve: 0n });
  return r.tokenReserve === e.B && r.effectiveQuote === e.Q && r.quoteReserve === e.qr && isDeepStrictEqual(strip(r), strip(v));
}

/** The default sell quote: QUOTE on the last event's reserves, QPRE on any other read. */
export function defaultSellQuote(h: Harness, read: unknown): unknown {
  return Object.freeze({ out: isEventRead(h, read) ? QUOTE : QPRE, venueFee: 0n });
}

export interface HarnessOpts {
  readonly holders?: readonly Holder[];
  readonly planned?: bigint;
  readonly script?: Script;
}

/** A probe with fakes over `pw`: every holder of the world (top 10, creator, candidates) seated. */
export function harness(pw: PW, o: HarnessOpts = {}): Harness {
  const chain = new Map<string, Account | null>();
  chain.set(pw.pool, pw.venueAccount);
  chain.set(pw.configKey, pw.config);
  const script: Script = { ...o.script };
  const planned = o.planned ?? PLANNED;
  const h: Harness = {
    pw,
    chain,
    pre: [],
    sims: [],
    quotes: [],
    rents: [],
    randoms: [],
    notes: [],
    payloads: [],
    errors: [],
    script,
    planned,
    now: NOW,
    eventR: null,
    holders: o.holders === undefined ? pw.holders : holderAccountsOf(o.holders),
    probe: undefined as unknown as Probe,
    run: async (over: CtxOver = {}) => h.probe.run(ctxOf(pw, h.holders, over)),
    seat: (holder, patch = {}, balance = holder.amount) => seatInto(chain, pw, holder, patch, balance),
  };
  for (const x of [...pw.top, pw.creatorHolder, ...pw.cands, ...(o.holders ?? [])]) {
    seatInto(chain, pw, x);
  }
  const client = {
    accounts(keys: readonly Address[], opts: unknown, ...rest: unknown[]): Promise<ChainResult<readonly (Account | null)[]>> {
      const n = h.pre.length;
      h.pre.push({ keys: [...keys], opts, argc: 2 + rest.length });
      if (script.accounts !== undefined) {
        return script.accounts(keys, n) as Promise<ChainResult<readonly (Account | null)[]>>;
      }
      return Promise.resolve(okAccounts(keys.map((k) => cloneAccount(chain.get(k) ?? null))));
    },
    simulate(bytes: Uint8Array, opts: unknown): Promise<ChainResult<SimResult>> {
      const n = h.sims.length;
      let tx: SentTx | null = null;
      try {
        tx = sentTx(pw, bytes.slice());
      } catch (e) {
        h.errors.push(`the sent transaction does not decode: ${String(e)}`);
      }
      h.sims.push({ bytes: bytes.slice(), opts, tx });
      if (tx === null) {
        return Promise.resolve(failure({ kind: 'transport' }));
      }
      if (script.simulate !== undefined) {
        return script.simulate(tx, n) as Promise<ChainResult<SimResult>>;
      }
      return Promise.resolve(answerOf(passDraft(h, tx)));
    },
  } as unknown as Pick<ReadClient, 'accounts' | 'simulate'>;
  const deps = {
    client,
    rent: {
      rentFor(...args: unknown[]): Lamports | null {
        h.rents.push(args);
        if (script.rent !== undefined) {
          return script.rent(args[0]) as Lamports | null;
        }
        return (args[0] === 0 ? RENT0 : args[0] === 165 ? RENT165 : null) as Lamports | null;
      },
    },
    pricer: {
      exactQuote(side: unknown, amount: unknown, read: unknown, overlay: unknown): unknown {
        const n = h.quotes.length;
        h.quotes.push({ side, amount, read, overlay });
        if (side === 'buy') {
          return script.planned !== undefined ? script.planned() : Object.freeze({ out: planned, venueFee: 0n });
        }
        if (script.quote !== undefined) {
          return script.quote(read, n);
        }
        return defaultSellQuote(h, read);
      },
    },
    random: {
      unitInterval(...args: unknown[]): number {
        h.randoms.push(args);
        return (script.random !== undefined ? script.random() : 0) as number;
      },
    },
    mono: {
      nowMs(): number {
        return (script.mono !== undefined ? script.mono() : h.now) as number;
      },
    },
    notes: {
      builderSuspect(...args: unknown[]): void {
        h.notes.push({ name: 'builderSuspect', args });
        script.builderSuspect?.();
      },
      sellDisabled(...args: unknown[]): void {
        h.notes.push({ name: 'sellDisabled', args });
        script.sellDisabled?.();
      },
    },
  } as unknown as ProbeDepsT;
  (h as { probe: Probe }).probe = createProbe(deps);
  return h;
}

/** A pass answer for `tx` with options (for script.simulate). */
export const passWith =
  (h: Harness, o: PassOpts = {}) =>
  (tx: SentTx): Promise<ChainResult<SimResult>> => {
    const d = passDraft(h, tx, o);
    o.edit?.(d, tx);
    return Promise.resolve(answerOf(d));
  };
/** A failed-sell answer for `tx`: `err` at the sell's index with `code`, the failing frame `program`. */
export const failWith =
  (h: Harness, program: FailProgram, code: number | null, o: { readonly hook?: boolean; readonly index?: number; readonly errCustom?: number | null; readonly lines?: readonly string[] } = {}) =>
  (tx: SentTx): Promise<ChainResult<SimResult>> =>
    Promise.resolve(answerOf(failDraft(h, tx, ixErr(o.index ?? tx.sellIndex, o.errCustom === undefined ? code : o.errCustom), o.lines ?? failLines(h.pw, program, code, o.hook === undefined ? {} : { hook: o.hook }))));

// ---------------------------------------------------------------- checking outcomes

export const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? `bytes(${x.length})` : x));

/** The check's name, result and code, and the listed numbers (a subset; `undefined` asserts the key is absent). */
export function expectCheck(o: Outcome, result: CheckResult['result'], code: CheckResult['code'], numbers: Readonly<Record<string, number | string | undefined>> = {}): void {
  assert.equal(o.check.name, 'sell-probe', show(o));
  assert.equal(o.check.result, result, show(o));
  assert.equal(o.check.code, code, show(o));
  for (const [k, v] of Object.entries(numbers)) {
    if (v === undefined) {
      assert.ok(!Object.hasOwn(o.check.numbers, k), `${k} absent: ${show(o)}`);
    } else {
      assert.equal(o.check.numbers[k], v, `${k}: ${show(o)}`);
    }
  }
}
export function expectInternal(o: Outcome, why?: string | readonly string[]): void {
  expectCheck(o, 'error', 'internal');
  if (why !== undefined) {
    const whys = typeof why === 'string' ? [why] : why;
    assert.ok(whys.includes(String(o.check.numbers['why'])), show(o));
  }
}
export function expectNoneSummary(o: Outcome): void {
  assert.deepEqual({ ...o.summary }, { ...NONE_SUMMARY }, show(o));
}
/** Every address and payload the fixture made that must never leave the probe (C87). */
export function secretsOf(h: Harness): readonly string[] {
  const pw = h.pw;
  const out = new Set<string>([pw.creator, ...pw.recipients]);
  for (const x of h.holders) {
    out.add(x.owner);
    out.add(x.account);
    const k = seatKeys(pw, x.owner);
    out.add(k.wsol);
    out.add(k.acc);
    out.add(k.accWsol);
  }
  for (const p of h.payloads) {
    out.add(base64Of(p));
    out.add(hexOf(p));
    out.add(hexOf(p.subarray(8, 40)));
    out.add(base64Of(p.subarray(8, 56)));
    out.add(Array.from(p.subarray(8, 40)).join(','));
  }
  return [...out];
}
/** The secrets found in `v` (its JSON, bigints as text). */
export function leaksIn(h: Harness, v: unknown): string[] {
  const text = show(v);
  return secretsOf(h).filter((s) => s.length > 0 && text.includes(s));
}
/** Every value the probe handed out: the outcome, and the arguments of the notes, rent and random deps. */
export const outputsOf = (h: Harness, o: unknown): unknown => ({ o, notes: h.notes, rents: h.rents, randoms: h.randoms });

export const sellNotes = (h: Harness): number => h.notes.filter((n) => n.name === 'sellDisabled').length;
export const suspectNotes = (h: Harness): number => h.notes.filter((n) => n.name === 'builderSuspect').length;
export const HARD_POSITION = HARD_CAPS.positionLamports;
