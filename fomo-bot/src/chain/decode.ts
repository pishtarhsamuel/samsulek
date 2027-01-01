// The strict decoders of the Phase 2 answers (docs/CHAIN_DESIGN.md s.5, R7 and R8): written by hand, no
// zod. They take what chain/rpc.ts's readEnvelope returns as `result` (parsed losslessly: integers as
// bigints, frozen) and give a typed value or a refusal, never a default and never part of an answer:
// - an integer field is a bigint in range: u64 up to 2^64 - 1, a slot up to 2^63 - 1, a size up to
//   10 MiB; `1e3`, `1.0`, `-0` and strings are refused, because the parser kept them JS numbers;
// - the small fixed shapes have exactly their keys, no missing and no extra one: the envelope's result
//   `{context, value}`, `context` = `{apiVersion, slot}`, the account `{data, executable, lamports,
//   owner, rentEpoch, space}`, `data` = `[base64, "base64"]`, the fee entry `{slot, prioritizationFee}`;
// - account data is canonical base64 of exactly the expected length: `space`, or with a slice
//   `min(length, max(0, space - offset))` (the node reports the full `space` even with a slice);
// - a batch has exactly one answer per key, in request order ('count'); fees at most 150 entries with
//   distinct slots, sorted here (their order is UNVERIFIED, U13).
// Step 7h-1 (s.30.3): the shared TransactionError (a unit name, an InstructionError with its index and a
// name or a custom code, or any other one-key object by its key); getSignaturesForAddress, each entry
// exactly its 7 keys, the memo only as "has one" (its text can carry anything), newest first with
// distinct signatures; getProgramAccounts with its context, each account matching the query: owner, size,
// the slice, and the memcmp bytes the slice can see (a node that ignored a filter is refused).
// Step 7h-2 (s.30.3): getTransaction (null is "not found", an answer, never "did not land"; the version
// agrees with the first bytes; meta's always-present keys required, its optional ones absent or set but
// never null, other keys ignored, R7; token amounts exact digits, uiAmount checked but never returned) and
// simulateTransaction (its 14 value keys required, `accounts` and `innerInstructions` null since we ask
// for neither, and `executed` false when the run proves nothing: no fee, or no units and no logs).
// Step 7h-4 (s.30.5): a logsNotification's result, exactly `{context: {slot}, value: {signature, err, logs}}`,
// its log lines untrusted text. Step 3k-15 (PHASE3_DESIGN s.24.39): a blockNotification's result, one such reading for
// each of its transactions, the signature taken from the bytes.
// What a refusal means for the caller (a 'chain-shape' event, nothing used) is the client's (7e). Pure.
import type { Json } from '../core/json.ts';
import { base58Exact, base58Upto, base64Strict } from '../core/encode.ts';
import { address, blockHeight, signature, slot, type Address, type BlockHeight, type Signature, type Slot } from '../core/solana.ts';
import { lamports, microLamportsPerCu, tokenUnits, U64_MAX, type Lamports, type MicroLamportsPerCu, type TokenUnits } from '../core/units.ts';
import { readWire, versionHolds } from './tx-wire.ts';
import { checkProgramQuery, MAX_ACCOUNT_BYTES, MAX_KEYS, MAX_SIGNATURES, MAX_SIM_TX_BYTES, type DataSlice, type ProgramQuery, type SignaturesQuery } from './rpc.ts';

/** getRecentPrioritizationFees gives one entry per cached slot, at most 150 (MAX_NUM_RECENT_BLOCKS). */
export const MAX_FEE_ENTRIES = 150;
/**
 * The rent-exempt minimum per byte, with the 128 bytes of account overhead (VERIFIED_FACTS s.17, live 2026-12-14: the
 * Rent sysvar's 2,575 per byte-year at threshold 1.0; 5,080 until late 2026-11). Only compared: the chain's value wins.
 */
const RENT_LAMPORTS_PER_BYTE = 2_575n;
const ACCOUNT_OVERHEAD_BYTES = 128n;
/** apiVersion is text of at most this many characters ("4.4.0" today); events take it only in its plain form. */
const MAX_API_VERSION_LENGTH = 64;
const I63_MAX = (1n << 63n) - 1n;
/** A memo is read only to say there is one; a longer one is not an answer (s.30.3). */
const MAX_MEMO_LENGTH = 8_192;
const U32_MAX = 4_294_967_295n;
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
/** A TransactionError's variant name: a plain identifier, never free text. */
const ERROR_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
/**
 * The names a decoded error may carry (review AD, security 1): the variants of solana-transaction-error
 * 4.0.0's TransactionError (40) and solana-instruction-error 3.0.0's InstructionError (55), both crates
 * sha256-equal to agave v4.4.0's Cargo.lock (VERIFIED_FACTS s.10). Any other identifier reads as 'unknown',
 * so a node cannot plant an address or a message in a name.
 */
export const TX_ERROR_NAMES: readonly string[] = Object.freeze([
  'AccountInUse', 'AccountLoadedTwice', 'AccountNotFound', 'ProgramAccountNotFound', 'InsufficientFundsForFee',
  'InvalidAccountForFee', 'AlreadyProcessed', 'BlockhashNotFound', 'InstructionError', 'CallChainTooDeep',
  'MissingSignatureForFee', 'InvalidAccountIndex', 'SignatureFailure', 'InvalidProgramForExecution', 'SanitizeFailure',
  'ClusterMaintenance', 'AccountBorrowOutstanding', 'WouldExceedMaxBlockCostLimit', 'UnsupportedVersion', 'InvalidWritableAccount',
  'WouldExceedMaxAccountCostLimit', 'WouldExceedAccountDataBlockLimit', 'TooManyAccountLocks', 'AddressLookupTableNotFound', 'InvalidAddressLookupTableOwner',
  'InvalidAddressLookupTableData', 'InvalidAddressLookupTableIndex', 'InvalidRentPayingAccount', 'WouldExceedMaxVoteCostLimit', 'WouldExceedAccountDataTotalLimit',
  'DuplicateInstruction', 'InsufficientFundsForRent', 'MaxLoadedAccountsDataSizeExceeded', 'InvalidLoadedAccountsDataSizeLimit', 'ResanitizationNeeded',
  'ProgramExecutionTemporarilyRestricted', 'UnbalancedTransaction', 'ProgramCacheHitMaxLimit', 'CommitCancelled', 'BailOut',
]);
export const IX_ERROR_NAMES: readonly string[] = Object.freeze([
  'GenericError', 'InvalidArgument', 'InvalidInstructionData', 'InvalidAccountData', 'AccountDataTooSmall',
  'InsufficientFunds', 'IncorrectProgramId', 'MissingRequiredSignature', 'AccountAlreadyInitialized', 'UninitializedAccount',
  'UnbalancedInstruction', 'ModifiedProgramId', 'ExternalAccountLamportSpend', 'ExternalAccountDataModified', 'ReadonlyLamportChange',
  'ReadonlyDataModified', 'DuplicateAccountIndex', 'ExecutableModified', 'RentEpochModified', 'NotEnoughAccountKeys',
  'AccountDataSizeChanged', 'AccountNotExecutable', 'AccountBorrowFailed', 'AccountBorrowOutstanding', 'DuplicateAccountOutOfSync',
  'Custom', 'InvalidError', 'ExecutableDataModified', 'ExecutableLamportChange', 'ExecutableAccountNotRentExempt',
  'UnsupportedProgramId', 'CallDepth', 'MissingAccount', 'ReentrancyNotAllowed', 'MaxSeedLengthExceeded',
  'InvalidSeeds', 'InvalidRealloc', 'ComputationalBudgetExceeded', 'PrivilegeEscalation', 'ProgramEnvironmentSetupFailure',
  'ProgramFailedToComplete', 'ProgramFailedToCompile', 'Immutable', 'IncorrectAuthority', 'BorshIoError',
  'AccountNotRentExempt', 'InvalidAccountOwner', 'ArithmeticOverflow', 'UnsupportedSysvar', 'IllegalOwner',
  'MaxAccountsDataAllocationsExceeded', 'MaxAccountsExceeded', 'MaxInstructionTraceLengthExceeded', 'BuiltinProgramsMustConsumeComputeUnits', 'BailOut',
]);
const UNKNOWN = 'unknown';
const txName = (n: string): string => (TX_ERROR_NAMES.includes(n) ? n : UNKNOWN);
const ixName = (n: string): string => (IX_ERROR_NAMES.includes(n) ? n : UNKNOWN);
/** A version 1 transaction's limit (solana_message::v1::MAX_TRANSACTION_SIZE, VERIFIED_FACTS s.10). */
const MAX_TX_BYTES = 4_096;
/** Account keys, balances and token balances per transaction, at most (an index is a u8). */
const MAX_TX_ACCOUNTS = 256;
/** A program's return data, at most (MAX_RETURN_DATA). */
const MAX_RETURN_DATA = 1_024;
/** An inner instruction's data, at most (base58; a longer one is not read). */
const MAX_INNER_DATA = 4_096;
/**
 * The base58 text of all inner instructions' data in one transaction, at most (about 16 KiB of data): the
 * decode's cost grows faster than its text, so a hostile answer cannot block the event loop (review AD,
 * security 3).
 */
export const MAX_INNER_TEXT = 22_400;
/**
 * Log lines in one transaction, simulation or logs notification, at most: a node with agave's default log
 * limit writes at most about 770 (10,000 bytes, every line 13 or more; VERIFIED_FACTS s.10), and a node may
 * raise that limit. More is not an answer: each line costs memory and time, whatever its length.
 */
export const MAX_LOG_LINES = 2_048;
/** A token amount: canonical digits of a u64 (no leading zero, at most 20 digits). */
const AMOUNT = /^(0|[1-9][0-9]{0,19})$/;

export interface RpcContext {
  readonly slot: Slot;
  readonly apiVersion: string;
}

export interface Account {
  readonly lamports: Lamports;
  readonly owner: Address;
  readonly executable: boolean;
  readonly rentEpoch: bigint;
  /** The account's full data length, even when only a slice was read. */
  readonly space: number;
  /** A fresh copy for each decode (a typed array cannot be frozen). */
  readonly data: Uint8Array;
}

export interface FeeEntry {
  readonly slot: Slot;
  readonly fee: MicroLamportsPerCu;
}

/** A transaction's error (serde, externally tagged; the enum is non_exhaustive). Any non-null one is a failure. */
export type TxError =
  | { readonly kind: 'unit'; readonly name: string }
  | { readonly kind: 'instruction'; readonly index: number; readonly custom: number | null; readonly name: string | null }
  | { readonly kind: 'other'; readonly name: string };

export interface SigEntry {
  readonly signature: Signature;
  readonly slot: Slot;
  readonly err: TxError | null;
  readonly hasMemo: boolean;
  readonly blockTimeSec: number | null;
  readonly status: 'confirmed' | 'finalized';
  readonly txIndex: number;
}

export interface KeyedAccount {
  readonly pubkey: Address;
  readonly account: Account;
}

/** A type-only brand: no value of it exists at run time. */
declare const UNTRUSTED: unique symbol;
/**
 * Text a node wrote (a log line): it may carry another person's address or anything else, so it is no
 * string. No event, log or alert writer takes it by type, and JSON prints it as `{}` (review AD, security
 * 5). The object holds nothing: its text lives in a module-private WeakMap, so util.inspect (hidden fields
 * shown too), a spread, an assign and its own keys show nothing either (review AE, security 2; the port of
 * 2026-11-30). Only parsing code reads it, with untrustedText.
 */
export interface UntrustedText {
  readonly [UNTRUSTED]: true;
}

const TEXTS = new WeakMap<UntrustedText, string>();
/**
 * Every log line's prototype, frozen and module-private: a line is no plain data, so the storage codec and the
 * lossless JSON writer refuse it rather than store `{}` (review AF), while JSON and String() still print nothing.
 */
const LINE: object = Object.freeze(Object.create(Object.prototype) as object);

const untrusted = (text: string): UntrustedText => {
  const u = Object.freeze(Object.create(LINE) as object) as UntrustedText;
  TEXTS.set(u, text);
  return u;
};

/**
 * The text itself, for parsing only: never for an event, a log, an alert, the AI review or the database. A
 * value decode.ts did not make (a forged wrapper, a structured clone) is a TypeError.
 */
export function untrustedText(u: UntrustedText): string {
  const text = TEXTS.get(u);
  if (text === undefined) {
    throw new TypeError('not a log line read by chain/decode.ts');
  }
  return text;
}

export interface TokenBalance {
  readonly accountIndex: number;
  readonly mint: Address;
  readonly amount: TokenUnits;
  readonly decimals: number;
  readonly owner: Address | null;
  readonly programId: Address | null;
}

export interface InnerInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  readonly data: Uint8Array;
  readonly stackHeight: number | null;
}

export interface InnerSet {
  readonly index: number;
  readonly instructions: readonly InnerInstruction[];
}

/** Lamports per account key, before and after: equal lengths. */
export interface Balances {
  readonly pre: readonly Lamports[];
  readonly post: readonly Lamports[];
}

export interface TokenBalances {
  readonly pre: readonly TokenBalance[] | null;
  readonly post: readonly TokenBalance[] | null;
}

export type ReturnData = { readonly programId: Address; readonly data: Uint8Array } | null;

export interface TxMeta {
  readonly err: TxError | null;
  readonly fee: Lamports;
  readonly balances: Balances;
  readonly tokens: TokenBalances;
  readonly logs: readonly UntrustedText[] | null;
  readonly inner: readonly InnerSet[] | null;
  readonly computeUnits: bigint | null;
  readonly loaded: { readonly writable: readonly Address[]; readonly readonly: readonly Address[] };
  readonly costUnits: bigint | null;
  readonly returnData: ReturnData;
}

/** `found: false` is "unknown, ask later": never "did not land" (a double buy in Phase 8). */
export type TxLookup =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly slot: Slot;
      readonly version: 'legacy' | 0 | 1;
      readonly bytes: Uint8Array;
      readonly txIndex: number | null;
      readonly blockTimeSec: number | null;
      readonly meta: TxMeta;
    };

export interface SimResult {
  readonly err: TxError | null;
  /** False when the run proves nothing: no fee (the payer was refused), or no units and no logs. */
  readonly executed: boolean;
  readonly logs: readonly UntrustedText[];
  readonly unitsConsumed: bigint;
  readonly fee: Lamports | null;
  readonly balances: Balances | null;
  readonly tokens: TokenBalances;
  readonly returnData: ReturnData;
}

/** 'lines': a transaction or a simulation otherwise whole, with more than MAX_LOG_LINES log lines (step 3a, C29). */
export type Decoded<T> = { readonly ok: true; readonly value: T; readonly context: RpcContext | null } | { readonly ok: false; readonly code: 'shape' | 'count' | 'lines' };

type Obj = Readonly<Record<string, Json>>;

const SHAPE: Decoded<never> = Object.freeze({ ok: false, code: 'shape' });
const COUNT: Decoded<never> = Object.freeze({ ok: false, code: 'count' });
const LINES: Decoded<never> = Object.freeze({ ok: false, code: 'lines' });
/** A list of more log lines than MAX_LOG_LINES: never read, the answer otherwise checked (step 3a). */
const overLines = (v: Json | undefined): boolean => isList(v) && v.length > MAX_LOG_LINES;
const ok = <T>(value: T, context: RpcContext | null = null): Decoded<T> => Object.freeze({ ok: true, value, context });

function isList(v: Json | undefined): v is readonly Json[] {
  return Array.isArray(v);
}

/** The object when it has exactly these keys, else null. */
function exact(v: Json | undefined, keys: readonly string[]): Obj | null {
  if (typeof v !== 'object' || v === null || isList(v)) {
    return null;
  }
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k)) ? v : null;
}

const isU64 = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U64_MAX;
const isU63 = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= I63_MAX;
const isAddress = (v: Json | undefined): v is string => typeof v === 'string' && base58Exact(v, 32) !== null;

function checkedSlice(slice: DataSlice | null): DataSlice | null {
  if (slice === null) {
    return null;
  }
  const whole = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_ACCOUNT_BYTES;
  if (!whole(slice.offset) || !whole(slice.length)) {
    throw new TypeError(`a data slice is whole numbers of bytes from 0 to ${MAX_ACCOUNT_BYTES}`);
  }
  return slice;
}

function readContext(v: Json | undefined): RpcContext | null {
  const c = exact(v, ['apiVersion', 'slot']);
  if (c === null) {
    return null;
  }
  const apiVersion = c['apiVersion'];
  const s = c['slot'];
  if (typeof apiVersion !== 'string' || apiVersion.length < 1 || apiVersion.length > MAX_API_VERSION_LENGTH || !isU63(s)) {
    return null;
  }
  return Object.freeze({ slot: slot(s), apiVersion });
}

/** One account, or null when it is not exactly an account (a missing account is JSON null, handled by the caller). */
function readAccount(v: Json, slice: DataSlice | null): Account | null {
  const a = exact(v, ['data', 'executable', 'lamports', 'owner', 'rentEpoch', 'space']);
  if (a === null) {
    return null;
  }
  const lam = a['lamports'];
  const owner = a['owner'];
  const executable = a['executable'];
  const rentEpoch = a['rentEpoch'];
  const space = a['space'];
  const data = a['data'];
  if (!isU64(lam) || !isAddress(owner) || typeof executable !== 'boolean' || !isU64(rentEpoch) || typeof space !== 'bigint' || space < 0n || space > BigInt(MAX_ACCOUNT_BYTES)) {
    return null;
  }
  if (!isList(data) || data.length !== 2 || data[1] !== 'base64' || typeof data[0] !== 'string') {
    return null;
  }
  const full = Number(space);
  const expected = slice === null ? full : Math.min(slice.length, Math.max(0, full - slice.offset));
  const bytes = base64Strict(data[0], expected);
  if (bytes === null || bytes.length !== expected) {
    return null;
  }
  return Object.freeze({ lamports: lamports(lam), owner: address(owner), executable, rentEpoch, space: full, data: bytes });
}

const isName = (v: unknown): v is string => typeof v === 'string' && ERROR_NAME.test(v);

/** One TransactionError, or null when it is none of the three forms. */
function readTxError(v: Json): TxError | null {
  if (isName(v)) {
    const name = txName(v);
    return Object.freeze(name === UNKNOWN ? { kind: 'other', name } : { kind: 'unit', name });
  }
  if (typeof v !== 'object' || v === null || isList(v)) {
    return null;
  }
  const keys = Object.keys(v);
  const name = keys[0];
  if (keys.length !== 1 || !isName(name)) {
    return null;
  }
  if (name !== 'InstructionError') {
    return Object.freeze({ kind: 'other', name: txName(name) }); // its value unread
  }
  const pair = v[name];
  if (!isList(pair) || pair.length !== 2) {
    return null;
  }
  const [index, inner] = pair;
  if (typeof index !== 'bigint' || index < 0n || index > 255n) {
    return null;
  }
  if (isName(inner)) {
    return Object.freeze({ kind: 'instruction', index: Number(index), custom: null, name: ixName(inner) });
  }
  if (typeof inner !== 'object' || inner === null || isList(inner)) {
    return null;
  }
  const innerKeys = Object.keys(inner);
  const innerName = innerKeys[0];
  if (innerKeys.length !== 1 || !isName(innerName)) {
    return null;
  }
  if (innerName !== 'Custom') {
    return Object.freeze({ kind: 'instruction', index: Number(index), custom: null, name: ixName(innerName) });
  }
  const code = inner[innerName];
  return typeof code === 'bigint' && code >= 0n && code <= U32_MAX ? Object.freeze({ kind: 'instruction', index: Number(index), custom: Number(code), name: null }) : null;
}

/** A transaction's `err` when it is not null (null means no error and is the caller's to read). */
export function decodeTxError(r: Json): Decoded<TxError> {
  const e = readTxError(r);
  return e === null ? SHAPE : ok(e);
}

export function decodeGenesisHash(r: Json): Decoded<string> {
  return isAddress(r) ? ok(r) : SHAPE;
}

export function decodeSlot(r: Json): Decoded<Slot> {
  return isU63(r) ? ok(slot(r)) : SHAPE;
}

export function decodeBlockHeight(r: Json): Decoded<BlockHeight> {
  return isU63(r) ? ok(blockHeight(r)) : SHAPE;
}

const I64_MIN = -(1n << 63n);

/** getBlockTime: i64 Unix seconds, or null for a rooted block with no recorded time; chain/time.ts judges it. */
export function decodeBlockTime(r: Json): Decoded<bigint | null> {
  if (r === null) {
    return ok(null);
  }
  return typeof r === 'bigint' && r >= I64_MIN && r <= I63_MAX ? ok(r) : SHAPE;
}

export function decodeRent(r: Json): Decoded<Lamports> {
  return isU64(r) ? ok(lamports(r)) : SHAPE;
}

/** What the rent should be by the recorded formula: the client compares, and the chain's value wins (s.5). */
export function rentFormula(dataBytes: number): Lamports {
  if (typeof dataBytes !== 'number' || !Number.isSafeInteger(dataBytes) || dataBytes < 0 || dataBytes > MAX_ACCOUNT_BYTES) {
    throw new TypeError(`an account size is a whole number of bytes from 0 to ${MAX_ACCOUNT_BYTES}`);
  }
  return lamports((ACCOUNT_OVERHEAD_BYTES + BigInt(dataBytes)) * RENT_LAMPORTS_PER_BYTE);
}

/** getMultipleAccounts for keyCount keys (1 to 100), read with this slice or none: one answer per key, in order. */
export function decodeAccounts(r: Json, keyCount: number, slice: DataSlice | null): Decoded<readonly (Account | null)[]> {
  if (typeof keyCount !== 'number' || !Number.isInteger(keyCount) || keyCount < 1 || keyCount > MAX_KEYS) {
    throw new TypeError(`a batch has 1 to ${MAX_KEYS} keys`);
  }
  const s = checkedSlice(slice);
  const top = exact(r, ['context', 'value']);
  if (top === null) {
    return SHAPE;
  }
  const context = readContext(top['context']);
  const value = top['value'];
  if (context === null || !isList(value)) {
    return SHAPE;
  }
  if (value.length !== keyCount) {
    return COUNT;
  }
  const out: (Account | null)[] = [];
  for (const v of value) {
    if (v === null) {
      out.push(null);
    } else {
      const account = readAccount(v, s);
      if (account === null) {
        return SHAPE;
      }
      out.push(account);
    }
  }
  return ok(Object.freeze(out), context);
}

/** getRecentPrioritizationFees: at most 150 entries, each slot once, returned by slot (ascending). */
export function decodePriorityFees(r: Json): Decoded<readonly FeeEntry[]> {
  if (!isList(r)) {
    return SHAPE;
  }
  if (r.length > MAX_FEE_ENTRIES) {
    return COUNT;
  }
  const out: FeeEntry[] = [];
  const seen = new Set<bigint>();
  for (const v of r) {
    const e = exact(v, ['slot', 'prioritizationFee']);
    if (e === null) {
      return SHAPE;
    }
    const s = e['slot'];
    const fee = e['prioritizationFee'];
    if (!isU63(s) || !isU64(fee) || seen.has(s)) {
      return SHAPE;
    }
    seen.add(s);
    out.push(Object.freeze({ slot: slot(s), fee: microLamportsPerCu(fee) }));
  }
  out.sort((a, b) => (a.slot < b.slot ? -1 : 1)); // distinct slots: never equal
  return ok(Object.freeze(out));
}

const SIG_ENTRY_KEYS = ['signature', 'slot', 'err', 'memo', 'blockTime', 'confirmationStatus', 'transactionIndex'] as const;

function readSigEntry(v: Json): SigEntry | null {
  const e = exact(v, SIG_ENTRY_KEYS);
  if (e === null) {
    return null;
  }
  const sig = e['signature'];
  const s = e['slot'];
  const errText = e['err'];
  const memo = e['memo'];
  const blockTime = e['blockTime'];
  const status = e['confirmationStatus'];
  const index = e['transactionIndex'];
  if (typeof sig !== 'string' || base58Exact(sig, 64) === null || !isU63(s)) {
    return null;
  }
  const err = errText === null ? null : readTxError(errText as Json);
  if (errText !== null && err === null) {
    return null;
  }
  if (memo !== null && (typeof memo !== 'string' || memo.length > MAX_MEMO_LENGTH)) {
    return null;
  }
  if (blockTime !== null && (typeof blockTime !== 'bigint' || blockTime < 0n || blockTime > SAFE_MAX)) {
    return null;
  }
  if (status !== 'confirmed' && status !== 'finalized') {
    return null;
  }
  if (typeof index !== 'bigint' || index < 0n || index > U32_MAX) {
    return null;
  }
  return Object.freeze({
    signature: signature(sig),
    slot: slot(s),
    err,
    hasMemo: memo !== null,
    blockTimeSec: blockTime === null ? null : Number(blockTime),
    status,
    txIndex: Number(index),
  });
}

/**
 * getSignaturesForAddress asked with this query: at most `limit` (1 to 1,000) entries, newest first, and never
 * the `before` or `until` signature asked with (a node repeating a page would make paging go round; review
 * AD, risk 6).
 */
export function decodeSignatures(r: Json, q: SignaturesQuery): Decoded<readonly SigEntry[]> {
  const limit = typeof q === 'object' && q !== null ? q.limit : undefined;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_SIGNATURES) {
    throw new TypeError(`a signatures limit is a whole number from 1 to ${MAX_SIGNATURES}`);
  }
  const bounds = new Set<string>([q.before, q.until].filter((x) => x !== undefined).map((x) => signature(x)));
  if (!isList(r)) {
    return SHAPE;
  }
  if (r.length > limit) {
    return COUNT;
  }
  const out: SigEntry[] = [];
  const seen = new Set<string>();
  for (const v of r) {
    const e = readSigEntry(v);
    const previous = out.at(-1);
    if (e === null || seen.has(e.signature) || bounds.has(e.signature) || (previous !== undefined && e.slot > previous.slot)) {
      return SHAPE; // paging with `before` relies on the order
    }
    seen.add(e.signature);
    out.push(e);
  }
  return ok(Object.freeze(out));
}

/** Whether the account's sliced data shows each memcmp's bytes where the slice and the memcmp overlap. */
function memcmpHolds(q: ProgramQuery, data: Uint8Array): boolean {
  const { offset: from, length } = q.slice;
  for (const m of q.memcmp) {
    const start = Math.max(from, m.offset);
    const end = Math.min(from + length, m.offset + m.bytes.length);
    for (let at = start; at < end; at += 1) {
      if (data[at - from] !== m.bytes[at - m.offset]) {
        return false;
      }
    }
  }
  return true;
}

/** getProgramAccounts with withContext, for this query: every account must match it (s.30.3). */
export function decodeProgramAccounts(r: Json, query: ProgramQuery): Decoded<readonly KeyedAccount[]> {
  const q = checkProgramQuery(query);
  const top = exact(r, ['context', 'value']);
  if (top === null) {
    return SHAPE;
  }
  const context = readContext(top['context']);
  const value = top['value'];
  if (context === null || !isList(value)) {
    return SHAPE;
  }
  const out: KeyedAccount[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    const k = exact(v, ['pubkey', 'account']);
    const pubkey = k === null ? undefined : k['pubkey'];
    const raw = k === null ? undefined : k['account'];
    if (!isAddress(pubkey) || raw === undefined || raw === null || seen.has(pubkey)) {
      return SHAPE;
    }
    const account = readAccount(raw, q.slice);
    const sized = 'dataSize' in q ? account?.space === q.dataSize : (account?.space ?? 0) >= q.minBytes; // step 3a: the extended accounts query
    if (account === null || account.owner !== q.program || !sized || account.data.length !== q.slice.length || !memcmpHolds(q, account.data)) {
      return SHAPE; // a node that ignored a filter, or answered for another query
    }
    seen.add(pubkey);
    out.push(Object.freeze({ pubkey: address(pubkey), account }));
  }
  return ok(Object.freeze(out), context);
}

// ---- step 7h-2: getTransaction and simulateTransaction

const isU8 = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= 255n;
const isU32 = (v: Json | undefined): v is bigint => typeof v === 'bigint' && v >= 0n && v <= U32_MAX;

/** The object with these keys (each required) and maybe these, any other key ignored (R7), else null. */
function withKeys(v: Json | undefined, required: readonly string[]): Obj | null {
  if (typeof v !== 'object' || v === null || isList(v)) {
    return null;
  }
  return required.every((k) => Object.hasOwn(v, k)) ? v : null;
}

/** Each item through `read`, or null when the list is not one or any item fails; at most `max` items. */
function listOf<T>(v: Json | undefined, max: number, read: (item: Json) => T | null): readonly T[] | null {
  if (!isList(v) || v.length > max) {
    return null;
  }
  const out: T[] = [];
  for (const item of v) {
    const r = read(item);
    if (r === null) {
      return null;
    }
    out.push(r);
  }
  return Object.freeze(out);
}

const readLamports = (v: Json): Lamports | null => (isU64(v) ? lamports(v) : null);
const readAddressText = (v: Json): Address | null => (isAddress(v) ? address(v) : null);
const readLogLine = (v: Json): UntrustedText | null => (typeof v === 'string' ? untrusted(v) : null);
const readU8 = (v: Json): number | null => (isU8(v) ? Number(v) : null);

/** Pre and post balances: equal lengths, 1 to 256 each. */
function readBalances(pre: Json | undefined, post: Json | undefined): Balances | null {
  const a = listOf(pre, MAX_TX_ACCOUNTS, readLamports);
  const b = listOf(post, MAX_TX_ACCOUNTS, readLamports);
  return a === null || b === null || a.length === 0 || a.length !== b.length ? null : Object.freeze({ pre: a, post: b });
}

/** {accountIndex, mint, uiTokenAmount, owner?, programId?}: the amount from its exact digits only. */
function readTokenBalance(v: Json): TokenBalance | null {
  if (typeof v !== 'object' || v === null || isList(v)) {
    return null;
  }
  const keys = Object.keys(v);
  const optional = ['owner', 'programId'];
  if (!['accountIndex', 'mint', 'uiTokenAmount'].every((k) => Object.hasOwn(v, k)) || !keys.every((k) => ['accountIndex', 'mint', 'uiTokenAmount', ...optional].includes(k))) {
    return null;
  }
  const index = v['accountIndex'];
  const mint = v['mint'];
  const ui = exact(v['uiTokenAmount'], ['amount', 'decimals', 'uiAmount', 'uiAmountString']);
  const owner = Object.hasOwn(v, 'owner') ? v['owner'] : undefined;
  const programId = Object.hasOwn(v, 'programId') ? v['programId'] : undefined;
  if (!isU8(index) || !isAddress(mint) || ui === null || (owner !== undefined && !isAddress(owner)) || (programId !== undefined && !isAddress(programId))) {
    return null;
  }
  const amount = ui['amount'];
  const decimals = ui['decimals'];
  const uiAmount = ui['uiAmount'];
  if (typeof amount !== 'string' || !AMOUNT.test(amount) || BigInt(amount) > U64_MAX || !isU8(decimals)) {
    return null;
  }
  if ((uiAmount !== null && typeof uiAmount !== 'number' && typeof uiAmount !== 'bigint') || typeof ui['uiAmountString'] !== 'string') {
    return null; // checked, never returned: the float is not an amount
  }
  return Object.freeze({
    accountIndex: Number(index),
    mint: address(mint),
    amount: tokenUnits(BigInt(amount)),
    decimals: Number(decimals),
    owner: owner === undefined ? null : address(owner),
    programId: programId === undefined ? null : address(programId),
  });
}

/** A token list: each account once, each index below the key count when it is known (review AD, risk 1). */
function readTokenList(v: Json | undefined, keyCount: number | null): readonly TokenBalance[] | null {
  const list = listOf(v, MAX_TX_ACCOUNTS, readTokenBalance);
  if (list === null) {
    return null;
  }
  const seen = new Set<number>();
  for (const t of list) {
    if (seen.has(t.accountIndex) || (keyCount !== null && t.accountIndex >= keyCount)) {
      return null;
    }
    seen.add(t.accountIndex);
  }
  return list;
}

/** Both token lists, or neither: one null and one list is no answer. */
function readTokens(pre: Json | undefined, post: Json | undefined, keyCount: number | null): TokenBalances | null {
  if (pre === null && post === null) {
    return Object.freeze({ pre: null, post: null });
  }
  const a = readTokenList(pre, keyCount);
  const b = readTokenList(post, keyCount);
  return a === null || b === null ? null : Object.freeze({ pre: a, post: b });
}

function readReturnData(v: Json | undefined): ReturnData | undefined {
  if (v === null) {
    return null;
  }
  const r = exact(v, ['programId', 'data']);
  const programId = r === null ? undefined : r['programId'];
  const data = r === null ? undefined : r['data'];
  if (!isAddress(programId) || !isList(data) || data.length !== 2 || data[1] !== 'base64' || typeof data[0] !== 'string') {
    return undefined;
  }
  const bytes = base64Strict(data[0], MAX_RETURN_DATA);
  return bytes === null ? undefined : Object.freeze({ programId: address(programId), data: bytes });
}

function readLoaded(v: Json | undefined): TxMeta['loaded'] | null {
  const l = exact(v, ['writable', 'readonly']);
  const writable = l === null ? null : listOf(l['writable'], MAX_TX_ACCOUNTS, readAddressText);
  const readonly = l === null ? null : listOf(l['readonly'], MAX_TX_ACCOUNTS, readAddressText);
  return writable === null || readonly === null ? null : Object.freeze({ writable, readonly });
}

/** What is left of one transaction's inner-data text (MAX_INNER_TEXT). */
interface TextBudget {
  left: number;
}

function readInnerInstruction(v: Json, budget: TextBudget): InnerInstruction | null {
  const i = exact(v, ['programIdIndex', 'accounts', 'data', 'stackHeight']);
  if (i === null) {
    return null;
  }
  const program = i['programIdIndex'];
  const accounts = listOf(i['accounts'], MAX_TX_ACCOUNTS, readU8);
  const data = i['data'];
  const height = i['stackHeight'];
  if (typeof data !== 'string' || data.length > budget.left) {
    return null;
  }
  budget.left -= data.length;
  const bytes = base58Upto(data, MAX_INNER_DATA);
  if (!isU8(program) || accounts === null || bytes === null || (height !== null && !isU32(height))) {
    return null;
  }
  return Object.freeze({ programIdIndex: Number(program), accounts, data: bytes, stackHeight: height === null ? null : Number(height) });
}

function readInnerSet(v: Json, budget: TextBudget): InnerSet | null {
  const s = exact(v, ['index', 'instructions']);
  const index = s === null ? undefined : s['index'];
  const instructions = s === null ? null : listOf(s['instructions'], MAX_TX_ACCOUNTS, (i) => readInnerInstruction(i, budget));
  return isU8(index) && instructions !== null ? Object.freeze({ index: Number(index), instructions }) : null;
}

/** An `err` that is null or a TxError; undefined when it is neither (the key is required by the caller). */
function readErr(v: Json): TxError | null | undefined {
  return v === null ? null : (readTxError(v) ?? undefined);
}

const sameErr = (a: TxError, b: TxError): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Optional u64 fields: absent is null, present must be a u64, never JSON null. */
function optionalU64(m: Obj, k: string): bigint | null | undefined {
  if (!Object.hasOwn(m, k)) {
    return null;
  }
  const v = m[k];
  return isU64(v) ? v : undefined;
}

const META_KEYS = ['err', 'status', 'fee', 'preBalances', 'postBalances', 'innerInstructions', 'logMessages', 'preTokenBalances', 'postTokenBalances', 'rewards', 'loadedAddresses'] as const;

function readMeta(v: Json | undefined): TxMeta | 'lines' | null {
  const m = withKeys(v, META_KEYS);
  if (m === null) {
    return null;
  }
  const err = readErr(m['err'] as Json);
  const status = m['status'];
  const ok = exact(status, ['Ok']);
  const failed = exact(status, ['Err']);
  const statusAgrees = err === null ? ok !== null && ok['Ok'] === null : err !== undefined && failed !== null && sameErr(readTxError(failed['Err'] as Json) ?? { kind: 'other', name: '' }, err);
  const fee = m['fee'];
  const balances = readBalances(m['preBalances'], m['postBalances']);
  const tokens = balances === null ? null : readTokens(m['preTokenBalances'], m['postTokenBalances'], balances.pre.length);
  const innerRaw = m['innerInstructions'];
  const budget: TextBudget = { left: MAX_INNER_TEXT };
  const inner = innerRaw === null ? null : listOf(innerRaw, MAX_TX_ACCOUNTS, (set) => readInnerSet(set, budget));
  const logsRaw = m['logMessages'];
  const logs = logsRaw === null ? null : listOf(logsRaw, MAX_LOG_LINES, readLogLine);
  const rewards = m['rewards'];
  const loaded = readLoaded(m['loadedAddresses']);
  const computeUnits = optionalU64(m, 'computeUnitsConsumed');
  const costUnits = optionalU64(m, 'costUnits');
  const returnData = Object.hasOwn(m, 'returnData') ? (m['returnData'] === null ? undefined : readReturnData(m['returnData'])) : null;
  const tooMany = overLines(logsRaw);
  if (err === undefined || !statusAgrees || !isU64(fee) || balances === null || tokens === null || (innerRaw !== null && inner === null) || (logsRaw !== null && logs === null && !tooMany)) {
    return null;
  }
  if ((rewards !== null && !isList(rewards)) || loaded === null || computeUnits === undefined || costUnits === undefined || returnData === undefined) {
    return null;
  }
  if (tooMany) {
    return 'lines';
  }
  return Object.freeze({ err, fee: lamports(fee), balances, tokens, logs, inner, computeUnits, loaded, costUnits, returnData });
}

/**
 * getTransaction (version 1, base64) for the signature asked with: null is `{found: false}`, an answer.
 * The transaction must be that one: a legacy or v0 transaction (at most 1,232 bytes) whose first signature
 * is `asked`. A version 1 transaction is `shape` until its signature layout is recorded (U18): nothing ties
 * it to the signature asked for (review AD, risk 2).
 */
export function decodeTransaction(r: Json, asked: Signature): Decoded<TxLookup> {
  const want = typeof asked === 'string' ? base58Exact(asked, 64) : null;
  if (want === null) {
    throw new TypeError('decodeTransaction takes the signature it was asked with');
  }
  if (r === null) {
    return ok(Object.freeze({ found: false }));
  }
  if (typeof r !== 'object' || isList(r)) {
    return SHAPE;
  }
  const keys = ['slot', 'transaction', 'meta', 'blockTime', 'version'];
  const t = Object.hasOwn(r, 'transactionIndex') ? exact(r, [...keys, 'transactionIndex']) : exact(r, keys);
  if (t === null) {
    return SHAPE;
  }
  const s = t['slot'];
  const wire = t['transaction'];
  const blockTime = t['blockTime'];
  const version = t['version'];
  const index = Object.hasOwn(t, 'transactionIndex') ? t['transactionIndex'] : null;
  if (!isU63(s) || !isList(wire) || wire.length !== 2 || wire[1] !== 'base64' || typeof wire[0] !== 'string') {
    return SHAPE;
  }
  const bytes = base64Strict(wire[0], MAX_TX_BYTES);
  if (bytes === null || bytes.length < 1 || (version !== 'legacy' && version !== 0n && version !== 1n)) {
    return SHAPE;
  }
  const v = version === 'legacy' ? 'legacy' : version === 0n ? 0 : 1;
  if (v === 1 || bytes.length > MAX_SIM_TX_BYTES || !want.every((b, i) => bytes[1 + i] === b)) {
    return SHAPE; // U18; the legacy and v0 limit; another transaction than the one asked for
  }
  if (!versionHolds(bytes, v) || (blockTime !== null && (typeof blockTime !== 'bigint' || blockTime < 0n || blockTime > SAFE_MAX)) || (index !== null && !isU32(index))) {
    return SHAPE;
  }
  const meta = readMeta(t['meta']);
  if (meta === null) {
    return SHAPE;
  }
  if (meta === 'lines') {
    return LINES;
  }
  return ok(
    Object.freeze({
      found: true,
      slot: slot(s),
      version: v,
      bytes,
      txIndex: index === null ? null : Number(index),
      blockTimeSec: blockTime === null ? null : Number(blockTime),
      meta,
    }),
  );
}

const SIM_KEYS = ['err', 'logs', 'accounts', 'unitsConsumed', 'loadedAccountsDataSize', 'returnData', 'innerInstructions', 'replacementBlockhash', 'fee', 'preBalances', 'postBalances', 'preTokenBalances', 'postTokenBalances', 'loadedAddresses'] as const;

function blockhashHolds(v: Json | undefined): boolean {
  if (v === null) {
    return true;
  }
  const b = exact(v, ['blockhash', 'lastValidBlockHeight']);
  return b !== null && isAddress(b['blockhash']) && isU64(b['lastValidBlockHeight']);
}

/** simulateTransaction: the 14 value keys required, others ignored (R7); its context. */
export function decodeSimulation(r: Json): Decoded<SimResult> {
  const top = exact(r, ['context', 'value']);
  if (top === null) {
    return SHAPE;
  }
  const context = readContext(top['context']);
  const value = withKeys(top['value'], SIM_KEYS);
  if (context === null || value === null) {
    return SHAPE;
  }
  const err = readErr(value['err'] as Json);
  const logs = listOf(value['logs'], MAX_LOG_LINES, readLogLine);
  const units = value['unitsConsumed'];
  const fee = value['fee'];
  const pre = value['preBalances'];
  const post = value['postBalances'];
  const balances = pre === null && post === null ? null : readBalances(pre, post);
  const tokens = readTokens(value['preTokenBalances'], value['postTokenBalances'], balances === null ? null : balances.pre.length);
  const returnData = readReturnData(value['returnData']);
  const tooMany = overLines(value['logs']);
  if (err === undefined || (logs === null && !tooMany) || !isU64(units) || (fee !== null && !isU64(fee)) || (balances === null && !(pre === null && post === null)) || tokens === null || returnData === undefined) {
    return SHAPE;
  }
  if (value['accounts'] !== null || value['innerInstructions'] !== null || !isU32(value['loadedAccountsDataSize']) || !blockhashHolds(value['replacementBlockhash']) || readLoaded(value['loadedAddresses']) === null) {
    return SHAPE; // we ask for neither accounts nor inner instructions
  }
  if (logs === null) {
    return LINES; // only the count of lines was wrong
  }
  const executed = fee !== null && (units > 0n || logs.length > 0);
  return ok(Object.freeze({ err, executed, logs, unitsConsumed: units, fee: fee === null ? null : lamports(fee), balances, tokens, returnData }), context);
}

// ---- step 7h-4: the logs subscription's notification (chain/ws.ts reads the envelope around it)

/** One logsNotification's result: the transaction's slot (not the tip), its signature, err and log lines. */
export interface LogsResult {
  readonly slot: Slot;
  readonly signature: Signature;
  readonly err: TxError | null;
  readonly logs: readonly UntrustedText[];
}

/**
 * A logsNotification's `params.result`: exactly `{context: {slot}, value: {signature, err, logs}}` (VERIFIED_FACTS
 * s.9: no apiVersion there), the slot at most 2^63 - 1, the signature 64 bytes, err null or a TxError, at most
 * MAX_LOG_LINES log lines, each text (untrusted). No context is returned: a transaction's slot is no reading of
 * the tip.
 */
export function decodeLogsResult(r: Json): Decoded<LogsResult> {
  const top = exact(r, ['context', 'value']);
  const context = top === null ? null : exact(top['context'], ['slot']);
  const value = top === null ? null : exact(top['value'], ['signature', 'err', 'logs']);
  if (context === null || value === null) {
    return SHAPE;
  }
  const s = context['slot'];
  const sig = value['signature'];
  const err = readErr(value['err'] as Json);
  const logs = listOf(value['logs'], MAX_LOG_LINES, readLogLine);
  if (!isU63(s) || typeof sig !== 'string' || base58Exact(sig, 64) === null || err === undefined || logs === null) {
    return SHAPE;
  }
  return ok(Object.freeze({ slot: slot(s), signature: signature(sig), err, logs }));
}

// ---- step 3k-15: the block subscription's notification (chain/ws.ts reads the envelope around it)

/** The most trades of one note that are read; the most seen in one slot is 33 (PHASE3_DESIGN s.24.39). */
export const MAX_BLOCK_TRADES = 256;

/** One transaction of a block note, or null when it is not in the recorded shape or does not hold the marker. */
function readBlockTrade(v: Json, at: Slot, marker: Address, markerBytes: Uint8Array): LogsResult | null {
  const t = exact(v, ['transaction', 'meta', 'version']);
  const wire = t === null ? null : t['transaction'];
  const meta = t === null ? null : withKeys(t['meta'], ['err', 'logMessages', 'loadedAddresses']);
  if (t === null || meta === null || !isList(wire) || wire.length !== 2 || wire[1] !== 'base64' || typeof wire[0] !== 'string') {
    return null;
  }
  const told = t['version'];
  const version = told === 'legacy' ? 'legacy' : told === 0n ? 0 : told === 1n ? 1 : null;
  const bytes = version === null ? null : base64Strict(wire[0], version === 1 ? MAX_TX_BYTES : MAX_SIM_TX_BYTES);
  const tx = version === null || bytes === null ? null : readWire(bytes, version, markerBytes);
  const err = readErr(meta['err'] as Json);
  const logs = listOf(meta['logMessages'], MAX_LOG_LINES, readLogLine);
  const loaded = readLoaded(meta['loadedAddresses']);
  if (tx === null || err === undefined || logs === null || loaded === null) {
    return null;
  }
  // a node that ignored our filter; a key out of a lookup table counts, or anybody could make gaps with one
  if (!tx.names && !loaded.writable.includes(marker) && !loaded.readonly.includes(marker)) {
    return null;
  }
  return Object.freeze({ slot: at, signature: tx.signature, err, logs });
}

/**
 * A blockNotification's `params.result`: exactly `{context: {slot}, value: {slot, block, err}}` (VERIFIED_FACTS s.2), err
 * null, of the block its `transactions` only, at most MAX_BLOCK_TRADES. Each that reads is a LogsResult, and each that
 * does not is null in its place, so the caller can count it as lost and keep the others. Nothing else of a transaction
 * leaves this file (D13). No context is returned: a trade's slot is no reading of the tip.
 */
export function decodeBlockResult(r: Json, marker: Address): Decoded<readonly (LogsResult | null)[]> {
  const markerBytes = typeof marker === 'string' ? base58Exact(marker, 32) : null;
  if (markerBytes === null) {
    throw new TypeError('decodeBlockResult takes the address it was asked with');
  }
  const top = exact(r, ['context', 'value']);
  const context = top === null ? null : exact(top['context'], ['slot']);
  const value = top === null ? null : exact(top['value'], ['slot', 'block', 'err']);
  const block = value === null ? null : withKeys(value['block'], ['transactions']);
  if (context === null || value === null || block === null || value['err'] !== null) {
    return SHAPE;
  }
  const s = value['slot'];
  const transactions = block['transactions'];
  if (!isU63(context['slot']) || !isU63(s) || !isList(transactions) || transactions.length > MAX_BLOCK_TRADES) {
    return SHAPE;
  }
  const at = slot(s);
  return ok(Object.freeze(transactions.map((t) => readBlockTrade(t, at, marker, markerBytes))));
}
