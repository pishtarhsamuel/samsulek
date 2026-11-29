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
// What a refusal means for the caller (a 'chain-shape' event, nothing used) is the client's (7e). Pure.
import type { Json } from '../core/json.ts';
import { base58Exact, base64Strict } from '../core/encode.ts';
import { address, blockHeight, signature, slot, type Address, type BlockHeight, type Signature, type Slot } from '../core/solana.ts';
import { lamports, microLamportsPerCu, U64_MAX, type Lamports, type MicroLamportsPerCu } from '../core/units.ts';
import { checkProgramQuery, MAX_ACCOUNT_BYTES, MAX_KEYS, MAX_SIGNATURES, type DataSlice, type ProgramQuery } from './rpc.ts';

/** getRecentPrioritizationFees gives one entry per cached slot, at most 150 (MAX_NUM_RECENT_BLOCKS). */
export const MAX_FEE_ENTRIES = 150;
/** The rent-exempt minimum per byte, with the 128 bytes of account overhead (VERIFIED_FACTS s.3, live). */
const RENT_LAMPORTS_PER_BYTE = 5_080n;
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

export type Decoded<T> = { readonly ok: true; readonly value: T; readonly context: RpcContext | null } | { readonly ok: false; readonly code: 'shape' | 'count' };

type Obj = Readonly<Record<string, Json>>;

const SHAPE: Decoded<never> = Object.freeze({ ok: false, code: 'shape' });
const COUNT: Decoded<never> = Object.freeze({ ok: false, code: 'count' });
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
    return Object.freeze({ kind: 'unit', name: v });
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
    return Object.freeze({ kind: 'other', name }); // its value unread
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
    return Object.freeze({ kind: 'instruction', index: Number(index), custom: null, name: inner });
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
    return Object.freeze({ kind: 'instruction', index: Number(index), custom: null, name: innerName });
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

/** getSignaturesForAddress asked with this limit (1 to 100): at most that many entries, newest first. */
export function decodeSignatures(r: Json, limit: number): Decoded<readonly SigEntry[]> {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_SIGNATURES) {
    throw new TypeError(`a signatures limit is a whole number from 1 to ${MAX_SIGNATURES}`);
  }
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
    if (e === null || seen.has(e.signature) || (previous !== undefined && e.slot > previous.slot)) {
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
    if (account === null || account.owner !== q.program || account.space !== q.dataSize || account.data.length !== q.slice.length || !memcmpHolds(q, account.data)) {
      return SHAPE; // a node that ignored a filter, or answered for another query
    }
    seen.add(pubkey);
    out.push(Object.freeze({ pubkey: address(pubkey), account }));
  }
  return ok(Object.freeze(out), context);
}
