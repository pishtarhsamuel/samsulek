// The JSON-RPC layer (docs/CHAIN_DESIGN.md s.3, s.4 and s.5): what a request says and what an answer's
// outer layer means. Pure.
// - Requests: only read methods (never a refused or unknown one), a positive id, params as a list, written
//   losslessly (bigints as digits). getTransaction always carries maxSupportedTransactionVersion 1,
//   written here whatever the caller passed. The call builders fix the commitment (`confirmed`, R6, but
//   `finalized` for the clock's slot and the expiry height, which no exit reads) and
//   the encoding (`base64`) and refuse what a node would refuse: 0 or more than 100 keys, a key twice, a
//   data slice or a size outside an account's 10 MiB. Step 7h-1 (s.30.3): getSignaturesForAddress always
//   with a limit of 1 to 1,000 and never `withContext`; getProgramAccounts always narrow, `dataSize` plus 1
//   to 3 memcmp (the node takes 4 filters at most, s.30.4c), one of 32 bytes or more, each memcmp and the
//   slice within `dataSize`. Step 7h-2: getTransaction always version 1 in base64 and never minContextSlot
//   (4.4 only, s.30.4b); simulateTransaction only for an unsigned legacy or v0 transaction (1 to 1,232
//   bytes, a signature count of 1 to 127 that the message header repeats, every signature byte zero, R10),
//   with sigVerify false, replaceRecentBlockhash true and innerInstructions false, never `accounts`.
// - Answers: every transport outcome, status and node error maps to exactly one failure kind (s.4's
//   table), never to a default value. The envelope is exact: `jsonrpc` "2.0", our id, and exactly one of
//   `result` and `error`. No failure carries the node's message: it may echo our parameters.
// chain/ never retries (R5): a failure goes back with the time to retry at, where known.
import { base64Of, base64Strict } from '../core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../core/json.ts';
import { address, signature, slot, type Address, type Signature, type Slot } from '../core/solana.ts';
import type { DenyReason, RateHeaders } from './budget.ts';
import type { HttpOutcome } from './http.ts';
import { BUDGET_RULES, METHOD_TABLE, REFUSED_METHODS, type ReadMethod } from './limits.ts';

/** Every read is `confirmed` (R6): at least as fresh as the stream, and no caller chooses. */
export const COMMITMENT = 'confirmed';
/**
 * The one exception, written only by the two builders below (7g): the clock reads a finalized block's
 * recorded time, and provable expiry needs the finalized height (s.8). Neither is an exit read.
 */
export const FINALIZED = 'finalized';
/** The most keys getMultipleAccounts takes (the node's setting, VERIFIED_FACTS s.9). */
export const MAX_KEYS = 100;
/** The largest account (MAX_PERMITTED_DATA_LENGTH): every size and slice bound. */
export const MAX_ACCOUNT_BYTES = 10 * 1024 * 1024;
/** The most signatures one getSignaturesForAddress asks for: the node's own default and maximum (D24, for the stream audit). */
export const MAX_SIGNATURES = 1_000;
/** A memcmp's bytes, at most (the node's own limit is 128). */
export const MEMCMP_MAX_BYTES = 128;
/** A query is narrow only with a memcmp of at least this many bytes (an address). */
const MEMCMP_NARROW_BYTES = 32;
/** The legacy and v0 packet limit: the largest transaction simulate takes (a v1 one is refused, s.30.3). */
export const MAX_SIM_TX_BYTES = 1_232;
const SIGNATURE_BYTES = 64;
/** A v0 message starts with this byte; a legacy one with its header's signer count, below it. */
const V0_PREFIX = 0x80;
/** The longest error message read (it is never logged; a longer one is not an answer). */
const MAX_MESSAGE_LENGTH = 1_024;
const I32_MIN = -(2n ** 31n);
const I32_MAX = 2n ** 31n - 1n;
const I63_MAX = (1n << 63n) - 1n;

/**
 * 'went-back' and 'ahead' are the read client's (an answer below the slot sent, or far above the feed); 'lines' a
 * transaction or simulation with more than MAX_LOG_LINES log lines (step 3a: a refusal of the token, classifyFailure).
 */
export type BadResponseCode = 'content-type' | 'utf8' | 'json' | 'envelope' | 'id' | 'shape' | 'count' | 'went-back' | 'ahead' | 'lines';
export type NotReadableCode = -32001 | -32004 | -32007 | -32009 | -32011 | -32014 | -32019;

export type ChainFailure =
  | { readonly kind: 'unverified' | 'wrong-cluster' | 'blocked' | 'shutdown' | 'timeout' | 'transport' | 'too-large' }
  | { readonly kind: 'denied'; readonly reason: DenyReason; readonly retryAtMs: number }
  /** retryAtMs on the monotonic clock, as the governor's. */
  | { readonly kind: 'rate-limited'; readonly retryAtMs: number }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'bad-response'; readonly code: BadResponseCode }
  /** A JSON-RPC code of s.4's table, or the HTTP status 400, 405, 413 or 415. */
  | { readonly kind: 'our-bug'; readonly code: number }
  | { readonly kind: 'node-behind'; readonly code: -32016 | -32005; readonly nodeSlot: Slot | null }
  | { readonly kind: 'not-readable'; readonly code: NotReadableCode; readonly permanent: boolean }
  | { readonly kind: 'stale'; readonly contextSlot: Slot }
  | { readonly kind: 'rpc'; readonly code: number };

export type ChainResult<T> =
  /** judged: the answer had a context slot and the feed knew a slot it was judged against (step 3a, C2); else its age is unknown. */
  | { readonly ok: true; readonly value: T; readonly contextSlot: Slot | null; readonly latencyMs: number; readonly judged: boolean }
  | { readonly ok: false; readonly failure: ChainFailure };

/** An answer's outer layer: the result exactly as parsed (frozen, integers as bigints), or a failure. */
export type Envelope = { readonly ok: true; readonly result: Json } | { readonly ok: false; readonly failure: ChainFailure };

/** A method with its params, as the builders below write them. */
export interface RpcCall {
  readonly method: ReadMethod;
  readonly params: readonly Json[];
}

export interface DataSlice {
  readonly offset: number;
  readonly length: number;
}

export interface Memcmp {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/** getProgramAccounts' one query shape (s.30.2): `dataSize` and 1 to 3 memcmp make at most 4 filters. */
/** The Token-2022 program (VERIFIED_FACTS, the token programs row): the only program a query without dataSize may name. */
export const TOKEN_2022_PROGRAM: Address = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

/** Every account of the program of exactly dataSize bytes that matches the memcmps. */
export interface SizedQuery {
  readonly program: Address;
  readonly dataSize: number;
  readonly slice: DataSlice;
  readonly memcmp: readonly [Memcmp] | readonly [Memcmp, Memcmp] | readonly [Memcmp, Memcmp, Memcmp];
}

/**
 * Step 3a (PHASE3_DESIGN s.5.6): the Token-2022 token accounts of one mint that carry extensions (166 bytes and more),
 * which no dataSize can name: the mint at 0 and AccountType::Account ([2]) at 165, the slice 0..72. Only this exact
 * shape; the decoder checks the owner, the size and the mint inside the slice of every account.
 */
export interface ExtendedAccountsQuery {
  readonly program: Address;
  readonly minBytes: 166;
  readonly slice: DataSlice;
  readonly memcmp: readonly [Memcmp, Memcmp];
}

export type ProgramQuery = SizedQuery | ExtendedAccountsQuery;

export interface SignaturesQuery {
  readonly limit: number;
  readonly before?: Signature;
  readonly until?: Signature;
}

function isObject(v: unknown): v is Readonly<Record<string, Json>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPlainObject(v: unknown): v is Readonly<Record<string, Json>> {
  if (!isObject(v)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isReadMethod(m: unknown): m is ReadMethod {
  return typeof m === 'string' && Object.hasOwn(METHOD_TABLE, m) && !REFUSED_METHODS.includes(m);
}

/** getTransaction's config with maxSupportedTransactionVersion 1, whatever was passed (s.5). */
function withVersion1(params: readonly Json[]): readonly Json[] {
  if (params.length < 1 || params.length > 2) {
    throw new TypeError('getTransaction takes a signature and an optional config');
  }
  const config = params.length === 2 ? params[1] : {};
  if (!isPlainObject(config)) {
    throw new TypeError("getTransaction's config is a plain object");
  }
  return [params[0] as Json, { ...config, maxSupportedTransactionVersion: 1n }];
}

/** The request text: a read method only, the id a bigint from 1 to 2^63 - 1, params a list. */
export function encodeRequest(id: bigint, method: ReadMethod, params: readonly Json[]): string {
  if (!isReadMethod(method)) {
    throw new TypeError('only the read methods of chain/limits.ts are encoded');
  }
  if (typeof id !== 'bigint' || id < 1n || id > I63_MAX) {
    throw new TypeError('a request id is a bigint from 1 to 2^63 - 1');
  }
  if (!Array.isArray(params)) {
    throw new TypeError('params are a list');
  }
  const sent = method === 'getTransaction' ? withVersion1(params) : method === 'simulateTransaction' ? checkedSimulateParams(params) : params;
  return stringifyLossless({ jsonrpc: '2.0', id, method, params: sent });
}

const SIMULATE_CONFIG_KEYS = ['encoding', 'commitment', 'sigVerify', 'replaceRecentBlockhash', 'innerInstructions', 'minContextSlot'];

/**
 * simulateTransaction's params checked again here, whoever built them (review AD, security 4): the bytes
 * are canonical base64 of an unsigned legacy or v0 transaction (checkedUnsigned), and the config is
 * exactly calls.simulate's, so a hand-built call cannot sign-verify, ask for accounts or skip the check.
 * Each value is read once, and what is sent is built here from the checked values, never the caller's
 * objects, so a value that changes between reads cannot slip through (the review AD re-check).
 */
function checkedSimulateParams(params: readonly Json[]): readonly Json[] {
  const count = params.length;
  const [text, config] = params;
  if (count !== 2 || typeof text !== 'string' || !isPlainObject(config)) {
    throw new TypeError('simulateTransaction takes the base64 bytes and its one config');
  }
  const bytes = base64Strict(text, MAX_SIM_TX_BYTES);
  if (bytes === null) {
    throw new TypeError('a simulated transaction is canonical base64 of at most 1,232 bytes');
  }
  const checked = checkedUnsigned(bytes);
  const keys = Object.keys(config);
  if (keys.length !== SIMULATE_CONFIG_KEYS.length || !SIMULATE_CONFIG_KEYS.every((k) => Object.hasOwn(config, k))) {
    throw new TypeError("simulateTransaction's config is exactly calls.simulate's");
  }
  const [encoding, commitment, sigVerify, replace, inner, minContextSlot] = SIMULATE_CONFIG_KEYS.map((k) => config[k]);
  if (encoding !== 'base64' || commitment !== COMMITMENT || sigVerify !== false || replace !== true || inner !== false) {
    throw new TypeError("simulateTransaction's config is exactly calls.simulate's");
  }
  return frozen([base64Of(checked), frozen({ encoding: 'base64', commitment: COMMITMENT, sigVerify: false, replaceRecentBlockhash: true, innerInstructions: false, minContextSlot: slot(minContextSlot) })]);
}

const frozen = <T extends object>(o: T): T => Object.freeze(o);
const fail = (failure: ChainFailure): Envelope => frozen({ ok: false, failure: frozen(failure) });
const bad = (code: BadResponseCode): Envelope => fail({ kind: 'bad-response', code });

/** As the governor reads Retry-After (chain/budget.ts): missing gives 60 s, under 10 s gives 10 s, more than 600 s gives 600 s. */
function rateLimited(rate: RateHeaders, monoNowMs: number): ChainFailure {
  const after = rate.retryAfterSec;
  const waitMs =
    typeof after === 'number' && Number.isInteger(after) && after >= 0
      ? Math.min(Math.max(after * 1_000, BUDGET_RULES.retryAfterMinMs), BUDGET_RULES.retryAfterMaxMs)
      : BUDGET_RULES.retryAfterDefaultMs;
  return { kind: 'rate-limited', retryAtMs: monoNowMs + waitMs };
}

function statusFailure(status: number, rate: RateHeaders, monoNowMs: number): ChainFailure {
  switch (status) {
    case 429:
      return rateLimited(rate, monoNowMs);
    case 403:
      return { kind: 'blocked' };
    case 400:
    case 405:
    case 413:
    case 415:
      return { kind: 'our-bug', code: status };
    default:
      return { kind: 'http', status };
  }
}

interface NodeError {
  readonly code: number;
  readonly data: Json | undefined;
}

/** `{code, message, data?}` exactly; the code an integer in the 32-bit range, the message at most 1 KiB (then dropped). */
function readError(e: Json | undefined): NodeError | null {
  if (!isObject(e)) {
    return null;
  }
  const hasData = Object.hasOwn(e, 'data');
  if (Object.keys(e).length !== (hasData ? 3 : 2) || !Object.hasOwn(e, 'code') || !Object.hasOwn(e, 'message')) {
    return null;
  }
  const code = e['code'];
  const message = e['message'];
  if (typeof code !== 'bigint' || code < I32_MIN || code > I32_MAX || typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH) {
    return null;
  }
  return { code: Number(code), data: hasData ? e['data'] : undefined };
}

/** -32016's `data.contextSlot` when it is a slot, else none (it is reported, never used as data). */
function contextSlotOf(data: Json | undefined): Slot | null {
  if (!isObject(data)) {
    return null;
  }
  const s = data['contextSlot'];
  return typeof s === 'bigint' && s >= 0n && s <= I63_MAX ? slot(s) : null;
}

function notReadable(code: number): ChainFailure | null {
  switch (code) {
    case -32001:
    case -32004:
    case -32011:
    case -32014:
    case -32019:
      return { kind: 'not-readable', code, permanent: false };
    case -32007:
    case -32009:
      return { kind: 'not-readable', code, permanent: true };
    default:
      return null;
  }
}

/** s.4's table; a body code 429 is the limiter's answer, as the status is. */
function classify(e: NodeError, rate: RateHeaders, monoNowMs: number): ChainFailure {
  switch (e.code) {
    case 429:
      return rateLimited(rate, monoNowMs);
    case -32700:
    case -32600:
    case -32601:
    case -32602:
    case -32015:
      return { kind: 'our-bug', code: e.code };
    case -32016:
      return { kind: 'node-behind', code: -32016, nodeSlot: contextSlotOf(e.data) };
    case -32005:
      return { kind: 'node-behind', code: -32005, nodeSlot: null };
    default:
      return notReadable(e.code) ?? { kind: 'rpc', code: e.code };
  }
}

function readBody(text: string, id: bigint, rate: RateHeaders, monoNowMs: number): Envelope {
  let parsed: Json;
  try {
    parsed = parseLossless(text);
  } catch {
    return bad('json'); // the parser's message quotes the text
  }
  if (!isObject(parsed)) {
    return bad('envelope');
  }
  const hasResult = Object.hasOwn(parsed, 'result');
  if (Object.keys(parsed).length !== 3 || !Object.hasOwn(parsed, 'jsonrpc') || !Object.hasOwn(parsed, 'id') || hasResult === Object.hasOwn(parsed, 'error')) {
    return bad('envelope');
  }
  if (parsed['jsonrpc'] !== '2.0') {
    return bad('envelope');
  }
  if (hasResult) {
    return parsed['id'] === id ? frozen({ ok: true, result: parsed['result'] as Json }) : bad('id');
  }
  const e = readError(parsed['error']);
  if (e === null) {
    return bad('envelope');
  }
  // JSON-RPC 2.0: the id is null when the node could not read ours (a parse error or an invalid request)
  const idOk = parsed['id'] === id || (parsed['id'] === null && (e.code === -32700 || e.code === -32600));
  return idOk ? fail(classify(e, rate, monoNowMs)) : bad('id');
}

/** What an HTTP outcome says, for the request with this id; monoNowMs dates a Retry-After. */
export function readEnvelope(o: HttpOutcome, id: bigint, monoNowMs: number): Envelope {
  switch (o.kind) {
    case 'timeout':
    case 'shutdown':
    case 'transport':
    case 'too-large':
      return fail({ kind: o.kind });
    case 'content-type':
    case 'utf8':
      return bad(o.kind);
    case 'request-too-large':
      return fail({ kind: 'our-bug', code: 413 });
    case 'response':
      if (o.status !== 200) {
        return fail(statusFailure(o.status, o.rate, monoNowMs));
      }
      return o.bodyText === null ? bad('json') : readBody(o.bodyText, id, o.rate, monoNowMs);
  }
}

// ---- the call builders (s.5): commitment and encoding fixed here, never by a caller

function wholeBytes(what: string, n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > MAX_ACCOUNT_BYTES) {
    throw new TypeError(`${what} is a whole number of bytes from 0 to ${MAX_ACCOUNT_BYTES}`);
  }
  return n;
}

function exactKeys(v: unknown, required: readonly string[], optional: readonly string[] = []): v is Readonly<Record<string, unknown>> {
  if (!isPlainObject(v)) {
    return false;
  }
  const own = Object.keys(v);
  return required.every((k) => Object.hasOwn(v, k)) && own.every((k) => required.includes(k) || optional.includes(k));
}

/**
 * A signatures query checked field by field, each read once, as a frozen copy: the client sends it and
 * decodes with it, never the caller's object again (review AE, risk 2). A bad query is a TypeError.
 */
export function checkSignaturesQuery(q: SignaturesQuery): SignaturesQuery {
  if (!exactKeys(q, ['limit'], ['before', 'until'])) {
    throw new TypeError('a signatures query is {limit, before?, until?}');
  }
  const limit = q['limit'];
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_SIGNATURES) {
    throw new TypeError(`a signatures limit is a whole number from 1 to ${MAX_SIGNATURES}`);
  }
  const out: { limit: number; before?: Signature; until?: Signature } = { limit };
  if (Object.hasOwn(q, 'before')) {
    out.before = signature(q['before']);
  }
  if (Object.hasOwn(q, 'until')) {
    out.until = signature(q['until']);
  }
  return Object.freeze(out);
}

/**
 * A query checked field by field, as a frozen copy (the bytes copied too, so the caller's array cannot
 * change it later). The client sends it and decodes each answer against the same copy (review AE,
 * security 4). A bad query is a TypeError.
 */
export function checkProgramQuery(q: ProgramQuery): ProgramQuery {
  if (exactKeys(q, ['program', 'minBytes', 'slice', 'memcmp'])) {
    return checkedExtendedQuery(q);
  }
  if (!exactKeys(q, ['program', 'dataSize', 'slice', 'memcmp'])) {
    throw new TypeError('a program query is exactly {program, dataSize, slice, memcmp}');
  }
  const program = address(q['program']);
  const dataSize = wholeBytes('a dataSize', q['dataSize']);
  const rawSlice = q['slice'];
  if (!exactKeys(rawSlice, ['offset', 'length'])) {
    throw new TypeError('a data slice is {offset, length}');
  }
  const slice = frozen({ offset: wholeBytes('a slice offset', rawSlice['offset']), length: wholeBytes('a slice length', rawSlice['length']) });
  if (slice.offset + slice.length > dataSize) {
    throw new TypeError('a slice lies within dataSize');
  }
  const rawMemcmp = q['memcmp'];
  if (!Array.isArray(rawMemcmp) || rawMemcmp.length < 1 || rawMemcmp.length > 3) {
    throw new TypeError('a query has 1 to 3 memcmp (with dataSize, the node\'s 4 filters at most)');
  }
  const memcmp = rawMemcmp.map((m: unknown): Memcmp => {
    if (!exactKeys(m, ['offset', 'bytes'])) {
      throw new TypeError('a memcmp is exactly {offset, bytes}');
    }
    const offset = wholeBytes('a memcmp offset', m['offset']);
    const bytes = m['bytes'];
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > MEMCMP_MAX_BYTES) {
      throw new TypeError(`a memcmp compares 1 to ${MEMCMP_MAX_BYTES} bytes`);
    }
    if (offset + bytes.length > dataSize) {
      throw new TypeError('a memcmp lies within dataSize');
    }
    return frozen({ offset, bytes: bytes.slice() });
  });
  const inSlice = (m: Memcmp): boolean => m.offset >= slice.offset && m.offset + m.bytes.length <= slice.offset + slice.length;
  if (!memcmp.some((m) => m.bytes.length >= MEMCMP_NARROW_BYTES && inSlice(m))) {
    // narrow, and checkable: the decoder can compare every answer with it (review AD, risk 3)
    throw new TypeError(`a query is narrow only with a memcmp of ${MEMCMP_NARROW_BYTES} bytes or more inside the slice`);
  }
  return frozen({ program, dataSize, slice, memcmp: frozen(memcmp) as unknown as ProgramQuery['memcmp'] });
}

const EXTENDED_MIN_BYTES = 166;
const ACCOUNT_TYPE_OFFSET = 165;
const ACCOUNT_TYPE_ACCOUNT = 2;
const HOLDER_SLICE = 72;

/** The one query without dataSize (step 3a), in its exact shape, frozen and copied; anything else a TypeError. */
function checkedExtendedQuery(q: Readonly<Record<string, unknown>>): ProgramQuery {
  const fail = (): never => {
    throw new TypeError('a query without dataSize is only the Token-2022 extended accounts query, exactly');
  };
  const slice = q['slice'];
  const memcmp = q['memcmp'];
  if (q['program'] !== TOKEN_2022_PROGRAM || q['minBytes'] !== EXTENDED_MIN_BYTES || !exactKeys(slice, ['offset', 'length']) || slice['offset'] !== 0 || slice['length'] !== HOLDER_SLICE) {
    return fail();
  }
  if (!Array.isArray(memcmp) || memcmp.length !== 2) {
    return fail();
  }
  const [mint, type] = memcmp as unknown[];
  if (!exactKeys(mint, ['offset', 'bytes']) || !exactKeys(type, ['offset', 'bytes'])) {
    return fail();
  }
  const mintBytes = mint['bytes'];
  const typeBytes = type['bytes'];
  if (mint['offset'] !== 0 || !(mintBytes instanceof Uint8Array) || mintBytes.length !== MEMCMP_NARROW_BYTES) {
    return fail();
  }
  if (type['offset'] !== ACCOUNT_TYPE_OFFSET || !(typeBytes instanceof Uint8Array) || typeBytes.length !== 1 || typeBytes[0] !== ACCOUNT_TYPE_ACCOUNT) {
    return fail();
  }
  return frozen({
    program: TOKEN_2022_PROGRAM,
    minBytes: EXTENDED_MIN_BYTES,
    slice: frozen({ offset: 0, length: HOLDER_SLICE }),
    memcmp: frozen([frozen({ offset: 0, bytes: mintBytes.slice() }), frozen({ offset: ACCOUNT_TYPE_OFFSET, bytes: typeBytes.slice() })]) as unknown as ExtendedAccountsQuery['memcmp'],
  });
}

/**
 * A copy of `tx` when it is an unsigned legacy or v0 transaction, else a TypeError (our own mistake, never
 * sent): 1 to 1,232 bytes; the first byte is the signature count n, 1 to 127 (a v1 transaction starts with
 * 0x81, whose signature layout is not recorded, so its zeroes cannot be checked); the n x 64 signature bytes
 * are all zero (R10); the message is legacy (its first byte, the signer count, below 0x80) or v0 (0x80, then
 * the signer count), and the signer count is n.
 */
function checkedUnsigned(tx: Uint8Array): Uint8Array {
  if (!(tx instanceof Uint8Array) || tx.length < 1 || tx.length > MAX_SIM_TX_BYTES) {
    throw new TypeError(`a simulated transaction is 1 to ${MAX_SIM_TX_BYTES} bytes`);
  }
  const bytes = tx.slice();
  const n = Number(bytes[0]); // the length is at least 1
  if (!(n >= 1 && n < V0_PREFIX)) {
    throw new TypeError('a simulated transaction has 1 to 127 signatures (legacy or v0)');
  }
  const messageAt = 1 + n * SIGNATURE_BYTES;
  if (bytes.length <= messageAt) {
    throw new TypeError('a simulated transaction has a message after its signatures');
  }
  for (let i = 1; i < messageAt; i += 1) {
    if (bytes[i] !== 0) {
      throw new TypeError('a simulated transaction is unsigned: every signature byte is zero');
    }
  }
  const first = Number(bytes[messageAt]); // within the length, checked above
  const signers = first === V0_PREFIX ? bytes[messageAt + 1] : first < V0_PREFIX ? first : undefined;
  if (signers !== n) {
    throw new TypeError('a simulated transaction is legacy or v0, its header naming as many signers as it has signatures');
  }
  return bytes;
}

const call = (method: ReadMethod, params: readonly Json[]): RpcCall => frozen({ method, params: frozen(params) });
const commitmentAndMin = (minContextSlot: Slot): Json => frozen({ commitment: COMMITMENT, minContextSlot: slot(minContextSlot) });

export const calls = Object.freeze({
  genesisHash: (): RpcCall => call('getGenesisHash', []),
  slot: (minContextSlot: Slot): RpcCall => call('getSlot', [commitmentAndMin(minContextSlot)]),
  blockHeight: (minContextSlot: Slot): RpcCall => call('getBlockHeight', [commitmentAndMin(minContextSlot)]),
  /** The clock's slot (s.8): no minContextSlot, since the mark is a confirmed slot, above the finalized one. */
  finalizedSlot: (): RpcCall => call('getSlot', [frozen({ commitment: FINALIZED })]),
  /** For provablyExpired only (s.8). */
  finalizedBlockHeight: (): RpcCall => call('getBlockHeight', [frozen({ commitment: FINALIZED })]),
  /** A slot only: getBlockTime takes no commitment (VERIFIED_FACTS s.9). */
  blockTime: (of: Slot): RpcCall => call('getBlockTime', [slot(of)]),
  /** 1 to 100 distinct keys, in the order their answers come back. */
  accounts: (keys: readonly Address[], slice: DataSlice | null, minContextSlot: Slot): RpcCall => {
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_KEYS) {
      throw new TypeError(`getMultipleAccounts takes 1 to ${MAX_KEYS} keys`);
    }
    const checked = keys.map((k: unknown) => address(k));
    if (new Set(checked).size !== checked.length) {
      throw new TypeError('getMultipleAccounts takes each key once');
    }
    const config: Record<string, Json> = { commitment: COMMITMENT, encoding: 'base64' };
    if (slice !== null) {
      if (!isObject(slice) || Object.keys(slice).length !== 2) {
        throw new TypeError('a data slice is {offset, length}');
      }
      config['dataSlice'] = frozen({ offset: wholeBytes('a slice offset', slice.offset), length: wholeBytes('a slice length', slice.length) });
    }
    config['minContextSlot'] = slot(minContextSlot);
    return call('getMultipleAccounts', [frozen(checked), frozen(config)]);
  },
  /** One writable account: the fee floor for transactions that lock it (VERIFIED_FACTS s.9). */
  priorityFees: (writable: Address): RpcCall => call('getRecentPrioritizationFees', [frozen([address(writable)])]),
  rentExemptMinimum: (dataBytes: number): RpcCall => call('getMinimumBalanceForRentExemption', [wholeBytes('an account size', dataBytes), frozen({ commitment: COMMITMENT })]),
  /** Newest first, always with a limit of 1 to 1,000, never withContext (the node ignores it; s.30.3). */
  signatures: (of: Address, q: SignaturesQuery, minContextSlot: Slot): RpcCall => {
    const c = checkSignaturesQuery(q);
    const config: Record<string, Json> = { commitment: COMMITMENT, limit: c.limit, minContextSlot: slot(minContextSlot) };
    if (c.before !== undefined) {
      config['before'] = c.before;
    }
    if (c.until !== undefined) {
      config['until'] = c.until;
    }
    return call('getSignaturesForAddress', [address(of), frozen(config)]);
  },
  /** Version 1, base64; no minContextSlot, which only 4.4 reads (s.30.4b). */
  transaction: (of: Signature): RpcCall => call('getTransaction', [signature(of), frozen({ commitment: COMMITMENT, encoding: 'base64', maxSupportedTransactionVersion: 1n })]),
  /** An unsigned legacy or v0 transaction only (checkedUnsigned), never with `accounts` (s.30.3). */
  simulate: (tx: Uint8Array, minContextSlot: Slot): RpcCall => {
    const bytes = checkedUnsigned(tx);
    const config = frozen({
      encoding: 'base64',
      commitment: COMMITMENT,
      sigVerify: false,
      replaceRecentBlockhash: true,
      innerInstructions: false,
      minContextSlot: slot(minContextSlot),
    });
    return call('simulateTransaction', [base64Of(bytes), config]);
  },
  /** One narrow query (checkProgramQuery), always with its context (s.30.3). */
  programAccounts: (q: ProgramQuery, minContextSlot: Slot): RpcCall => {
    const c = checkProgramQuery(q);
    // the extended accounts query alone has no dataSize (step 3a): its two memcmps are its filters
    const filters: Json[] = 'dataSize' in c ? [frozen({ dataSize: c.dataSize })] : [];
    for (const m of c.memcmp) {
      filters.push(frozen({ memcmp: frozen({ offset: m.offset, bytes: base64Of(m.bytes), encoding: 'base64' }) }));
    }
    const config = frozen({
      commitment: COMMITMENT,
      encoding: 'base64',
      filters: frozen(filters),
      dataSlice: frozen({ offset: c.slice.offset, length: c.slice.length }),
      withContext: true,
      minContextSlot: slot(minContextSlot),
    });
    return call('getProgramAccounts', [c.program, config]);
  },
});
