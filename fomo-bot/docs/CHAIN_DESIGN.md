# Step 7 design: chain/ (the chain clients and the budget governor)

Architect, 2026-11-24. Design only, no code. Facts used: `docs/VERIFIED_FACTS.md` s.3, s.4, s.5 and
s.9 (`docs/research/phase2-chain.md`). Everything else is marked UNVERIFIED (s.12).

## 0. In plain English

This step builds the part of the bot that reads the Solana blockchain over the internet. It only reads:
it cannot send, and it never signs anything. A "budget governor" counts every request, so the bot stays
well under the free public server's limits. Requests for exits and prices always get through ahead of
everything else. Anything odd in an answer (wrong shape, too big, too old, the wrong network) is refused
and counts as "no data", never as a guess, and new buys stop. A live connection watches each new block;
if it goes quiet for 5 seconds, the bot reconnects. The bot also compares its own clock with the
chain's time. No owner decision is needed for this step.

## 1. Facts used

Every number below comes from VERIFIED_FACTS s.9 and its 13 design implications (limits, header
limits, the 429 body, HTTP 200 for every JSON-RPC answer, the error codes, the u64 digits and the
reviver, fetch and WebSocket without size caps, `close` that may never fire, the node never pinging, the
4,096-byte client frame limit, the commitment defaults, 100 keys per getMultipleAccounts, 150 fee floors,
the genesis hash). It also uses s.3 (rent: (128 + bytes) x 5,080 lamports), s.4 (a blockhash lives 150
blocks; expiry goes by block height) and s.5 (simulate with `sigVerify: false` needs only a funded fee
payer). The window behind the header limits is UNVERIFIED and assumed to be 10 s.

## 2. Files

| File | Holds | Rules |
|---|---|---|
| core/json.ts, core/solana.ts, core/encode.ts (+) | lossless parse and stringify; `Address`, `Signature`, `Slot`, `BlockHeight` brands; strict base58 and base64 decoders (canonical forms only) | pure (core) |
| core/clock.ts | `systemWall`, `systemMono`, `systemTimers` | the clock-exempt file; runtime import by cli/ only |
| chain/limits.ts, chain/providers.ts | `METHOD_TABLE` and our caps (frozen, pinned by a test); `PUBLIC_MAINNET`, `MAINNET_GENESIS_HASH` | pure |
| chain/budget.ts, chain/rpc.ts, chain/decode.ts | the governor; request encoding, envelope and error classification; one strict decoder per method | pure; injected `MonoClock` |
| chain/client.ts, chain/ws.ts | the paper `ReadClient` (given an `HttpTransport`); the stream state machine (given a `SocketFactory`) | pure |
| chain/time.ts, chain/expiry.ts | `toChainTime` (contract 8's reading, used by `chainTime`); `provablyExpired` | pure |
| chain/http.ts, chain/ws-socket.ts | the only file naming `fetch`; the only file naming `WebSocket`; both over the bot's own connections (core/connections.ts, PHASE3_DESIGN P302, P303) | network files |
| app/time-guard.ts | the production `TimeGuard` and the `GuardedClock` | app/ |

"Pure" means the existing PURE rules of `tests/architecture/import-graph.test.ts`: no timers, no
`process`, no clock, plain ECMAScript globals only. Timeouts, timers, jitter and clocks are passed in,
so every chain/ test is deterministic. Only the two network files touch the outside world.

## 3. Interfaces and types

Every field is `readonly` and every returned object frozen (left out below for width).

```ts
// ---- core/json.ts
export type Json = null | boolean | string | number | bigint | readonly Json[] | { [k: string]: Json };
/** JSON.parse with the source-text reviver: a number whose source matches /^-?(0|[1-9][0-9]*)$/ and is not
 *  "-0" becomes a bigint; any other number (1e3, 1.50, -0) stays a JS number, which no integer field accepts.
 *  Throws SyntaxError (a RangeError from deep nesting is rethrown as one). */
export function parseLossless(text: string): Json;
export function stringifyLossless(v: Json): string;   // bigint as digits through JSON.rawJSON

// ---- core/solana.ts (the makers throw TypeError and never echo the value)
export type Address = string & { __kind: 'address' };          // canonical base58 of exactly 32 bytes
export type Signature = string & { __kind: 'signature' };      // canonical base58 of exactly 64 bytes
export type Slot = bigint & { __unit: 'slot' };                // 0 .. 2^63 - 1
export type BlockHeight = bigint & { __unit: 'block-height' }; // never mixed with Slot (expiry vs tokens)
export function address(v: unknown): Address;  export function signature(v: unknown): Signature;
export function slot(v: unknown): Slot;        export function blockHeight(v: unknown): BlockHeight;

// ---- core/clock.ts (runtime import by cli/ only)
export interface WallClock { now(): number }   // UTC ms, the shape of app/slots.ts Clock
export interface MonoClock { nowMs(): number } // monotonic ms
export interface Timers { timeoutSignal(ms: number): AbortSignal; after(ms: number, fn: () => void): () => void }

// ---- chain/limits.ts and chain/providers.ts
export type ProviderId = 'public-mainnet';      // a code: the only provider name that reaches events
export type Priority = 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
export type ReadMethod = 'getGenesisHash' | 'getSlot' | 'getBlockHeight' | 'getBlockTime' | 'getMultipleAccounts'
  | 'getRecentPrioritizationFees' | 'getMinimumBalanceForRentExemption'
  | 'getSignaturesForAddress' | 'getTransaction' | 'simulateTransaction' | 'getProgramAccounts'; // last four: 7h
export interface MethodRule { capPer10s: number; p0Reserve: number; timeoutMs: number; maxResponseBytes: number;
  mostUrgent: Priority }                        // the most urgent priority allowed; getProgramAccounts: 'P1'
export const METHOD_TABLE: Readonly<Record<ReadMethod, MethodRule>>;   // s.5, pinned by a test
export const REFUSED_METHODS: readonly string[];                      // ['getTokenLargestAccounts']
export interface ProviderEndpoint { id: ProviderId; httpUrl: string; wsUrl: string;
  secretParts: readonly string[] }              // empty for the public endpoint (D3)
export const PUBLIC_MAINNET: ProviderEndpoint;  // https://api.mainnet-beta.solana.com, wss://api.mainnet-beta.solana.com/
export const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

// ---- chain/budget.ts
export type ShedLevel = 0 | 1 | 2 | 3;          // 1: P4 off; 2: + P3; 3: + P2. P0 and P1 are never shed
export type DenyReason = 'refused-method' | 'shed' | 'method-cap' | 'total-cap' | 'data-cap'
  | 'connections' | 'retry-after' | 'blocked';
export interface Ticket { __ticket: unique symbol }  // opaque, single use
export type Grant = { ok: true; ticket: Ticket } | { ok: false; reason: DenyReason; retryAtMs: number };
export interface RateHeaders {                  // parsed in chain/http.ts from digits only, else null
  methodLimit: number | null;                   // x-ratelimit-method-limit (the exact recorded name)
  methodRemaining: number | null;               // x-ratelimit-method-remaining (may be negative)
  retryAfterSec: number | null }                // retry-after, delta-seconds only
export interface BudgetGovernor {
  acquire(method: ReadMethod, p: Priority): Grant; // 1 request, 1 connection slot, maxResponseBytes reserved
  settle(t: Ticket, s: { decodedBytes: number; status: number | null; rate: RateHeaders | null }): void;
  chargeStream(bytes: number): void;            // WebSocket bytes, after receipt
  shedLevel(): ShedLevel; usage(): readonly BucketUsage[] }  // health, the 80% alert, the daily report
export function createBudgetGovernor(o: { provider: ProviderId; mono: MonoClock; events: ChainEvents }): BudgetGovernor;

// ---- chain/http.ts (network file); never throws, never rejects
export type HttpOutcome =
  | { kind: 'response'; status: number; rate: RateHeaders; bodyText: string | null; bytes: number } // text: 200 + JSON type
  | { kind: 'timeout' | 'shutdown' | 'transport' | 'too-large' | 'content-type' | 'utf8'; bytes: number };
export interface HttpTransport { post(r: { bodyText: string; timeoutMs: number; maxBytes: number }): Promise<HttpOutcome> }
export function createHttpTransport(o: { endpoint: ProviderEndpoint; timers: Timers; shutdown: AbortSignal }): HttpTransport;

// ---- chain/rpc.ts, chain/decode.ts, chain/client.ts
export type ChainFailure =
  | { kind: 'unverified' | 'wrong-cluster' | 'blocked' | 'shutdown' | 'timeout' | 'transport' | 'too-large' }
  | { kind: 'denied'; reason: DenyReason; retryAtMs: number } | { kind: 'rate-limited'; retryAtMs: number }
  | { kind: 'http'; status: number }
  | { kind: 'bad-response'; code: 'content-type' | 'utf8' | 'json' | 'envelope' | 'id' | 'shape' | 'count' | 'went-back' }
  | { kind: 'our-bug'; code: number }           // s.4's table; HTTP 400/405/413/415
  | { kind: 'node-behind'; code: -32016 | -32005; nodeSlot: Slot | null }
  | { kind: 'not-readable'; code: -32001 | -32004 | -32007 | -32009 | -32011 | -32014 | -32019; permanent: boolean }
  | { kind: 'stale'; contextSlot: Slot } | { kind: 'rpc'; code: number };
export type ChainResult<T> = { ok: true; value: T; contextSlot: Slot | null; latencyMs: number }
  | { ok: false; failure: ChainFailure };
export type Feature = 'boot' | 'exit-marks' | 'plan-reread' | 'slot' | 'expiry' | 'clock' | 'fees' | 'rent'
  | 'safety' | 'anchors' | 'audit' | 'launch' | 'crowdflow' | 'momentum' | 'twins';
export interface CallOpts { priority: Priority; feature: Feature }
export interface Account { lamports: Lamports; owner: Address; executable: boolean; rentEpoch: bigint;
  space: number /* the full length, even with a slice */; data: Uint8Array /* a fresh copy */ }
export interface ReadClient {                   // the paper client: no send, no sign, no generic rpc(method)
  readonly provider: ProviderId;
  verifyCluster(): Promise<ChainResult<'mainnet-beta'>>;                // every other call waits for it
  slot(o: CallOpts): Promise<ChainResult<Slot>>;                        // confirmed; reported as 'http'
  blockHeight(o: CallOpts): Promise<ChainResult<BlockHeight>>;          // confirmed
  finalizedBlockHeight(o: CallOpts): Promise<ChainResult<BlockHeight>>; // only for provablyExpired
  chainTime(o: CallOpts): Promise<ChainTimeReading>;                    // s.8
  accounts(keys: readonly Address[], o: CallOpts & { slice?: { offset: number; length: number } }):
    Promise<ChainResult<readonly (Account | null)[]>>;                  // 1..100 distinct keys, request order
  priorityFees(writable: Address, o: CallOpts): Promise<ChainResult<readonly { slot: Slot; fee: MicroLamportsPerCu }[]>>;
  rentExemptMinimum(dataBytes: number, o: CallOpts): Promise<ChainResult<Lamports>> }
export interface SlotReporter { report(channel: 'stream' | 'http' | 'http-2', slot: unknown): void } // app/slots.ts fits
export interface SlotView { currentSlot(): bigint | null }
export function createReadClient(o: { endpoint: ProviderEndpoint; transport: HttpTransport; budget: BudgetGovernor;
  mono: MonoClock; wall: WallClock; slots: SlotReporter & SlotView; events: ChainEvents }): ReadClient;

// ---- events: codes only; the app maps them to AlertSink, rate-limited (chain/ cannot import app/)
export type ChainEventCode = 'chain-429' | 'chain-blocked' | 'chain-unblocked' | 'chain-shed-up' | 'chain-shed-down'
  | 'chain-budget-80' | 'chain-p0-denied' | 'chain-limit-learned' | 'chain-wrong-cluster' | 'chain-api-version'
  | 'chain-shape' | 'chain-our-bug' | 'chain-stale' | 'chain-rent-formula' | 'chain-ticket-bug' | 'chain-ws-up'
  | 'chain-ws-down' | 'chain-ws-stall' | 'chain-ws-flapping' | 'chain-ws-oversize' | 'chain-ws-unknown-sub'
  | 'chain-time-none';
export interface ChainEvent { code: ChainEventCode; provider: ProviderId; method?: ReadMethod; priority?: Priority;
  apiVersion?: string /* only if /^[0-9]{1,4}(\.[0-9]{1,4}){2}$/ */ }
export interface ChainEvents { event(e: ChainEvent): void }  // every call wrapped in try/catch

// ---- chain/ws.ts (state machine) and chain/ws-socket.ts (the real factory)
export interface SocketHandlers { open(): void; message(data: unknown): void; closed(): void; error(): void }
export interface SocketHandle { send(text: string): boolean; terminate(): void }  // terminate: close() and detach
export type SocketFactory = (url: string, h: SocketHandlers) => SocketHandle;
export type StreamState = 'idle' | 'connecting' | 'subscribing' | 'live' | 'backoff' | 'stopped';
export interface StreamClient { start(): void; stop(): void; state(): StreamState; stats(): StreamStats }
export function createStreamClient(o: { endpoint: ProviderEndpoint; socket: SocketFactory; timers: Timers;
  mono: MonoClock; jitter: () => number /* [0, 1) */; slots: SlotReporter;
  budget: Pick<BudgetGovernor, 'chargeStream'>; events: ChainEvents }): StreamClient;

// ---- chain/time.ts, chain/expiry.ts, app/time-guard.ts
export type ChainTimeReading = { kind: 'time'; slot: Slot; blockTimeMs: number; wallAtMs: number; monoAtMs: number }
  | { kind: 'none'; why: 'null-time' | 'not-readable' | 'failed' | 'implausible' };
export function provablyExpired(lastValid: BlockHeight, finalized: BlockHeight): boolean; // finalized > lastValid
export type GuardedClock = WallClock & { __guarded: unique symbol };   // minted only in app/time-guard.ts
export type TimeVerdict = 'trusted' | 'no-reading' | 'stale-reading' | 'wall-mono-skew' | 'chain-skew';
export function createTimeGuard(o: { raw: WallClock; mono: MonoClock }): { clock: GuardedClock;
  guard: TimeGuard & { verdict(now: number): TimeVerdict }; note(r: ChainTimeReading): void };
```

The paper type has no send capability: `ReadClient` has no `send*`, `requestAirdrop` or generic
`rpc(method)` member, `ReadMethod` has no sending method, and the encoder takes only `ReadMethod`.
Phase 8's sending client is a separate type built in app/ live, never in chain/ (ARCHITECTURE s.3).

## 4. The HTTP path

```mermaid
sequenceDiagram
  participant C as Caller (exit loop)
  participant RC as ReadClient
  participant B as BudgetGovernor
  participant T as HttpTransport
  participant N as Public RPC
  C->>RC: accounts(keys, {P0, exit-marks})
  RC->>RC: verified cluster? keys 1..100, distinct, Address-typed
  RC->>B: acquire(getMultipleAccounts, P0)
  B-->>RC: ticket (or denied: P0 denied -> event, entries off)
  RC->>T: post(body <= 48 KiB, 5 s, 1 MiB)
  T->>N: POST, redirect error, AbortSignal.any(timeout, shutdown)
  N-->>T: 200 application/json, streamed, decoded bytes counted
  T-->>RC: outcome (status, rate headers, text or a failure kind)
  RC->>B: settle(ticket, bytes, status, headers)
  RC->>RC: classify, decode strictly, context.slot >= minContextSlot, staleness
  RC->>RC: slots.report('http', context.slot); apiVersion change -> event
  RC-->>C: ChainResult (never a default value)
```

Transport (chain/http.ts), each rule a test:
- `fetch(httpUrl, { method: 'POST', body, redirect: 'error', credentials: 'omit', signal:
  AbortSignal.any([timers.timeoutSignal(rule.timeoutMs), shutdown]), headers: { 'content-type':
  'application/json', accept: 'application/json' } })`. Keep-alive is undici's default (connection reuse
  UNVERIFIED, U8). No proxy (the VPS needs none), enforced at the start (review X, security 1; s.17).
- Request: `stringifyLossless` text, UTF-8 length at most 49,152 bytes (under the 50 KiB cap); longer
  is refused before acquire as `our-bug` 413.
- Response: a `content-length` over the cap is refused unread. Otherwise `getReader()` counts decoded
  bytes (after undici's inflation); past `maxResponseBytes`: abort, cancel, `too-large`. A 200 needs
  `application/json` (parameters allowed), then `TextDecoder('utf-8', { fatal: true })`. A non-200
  body is read up to 4 KiB and dropped. Every body is consumed or cancelled (the connection returns).
- An abort is `shutdown` if the shutdown signal fired, else `timeout`. Any other rejection (network,
  redirect) is `transport`. The error object is dropped unlogged: undici's messages can name the URL.

Envelope and errors (chain/rpc.ts, pure):
- 200 + text: `parseLossless` (SyntaxError gives `json`). Must be an object with exactly `jsonrpc` ("2.0"),
  `id` (the bigint we sent), and exactly one of `result` or `error`, else `envelope` or `id`.
  `error` = `{ code: bigint, message: string up to 1 KiB, data? }`. The message is never logged or
  alerted: it may echo our parameters.
- Status 429, or a body error code 429: `rate-limited` (Retry-After goes to the governor). 403:
  `blocked`. 400/405/413/415: `our-bug` (never retried, a bug event). Any other status: `http`.

| Codes | Kind | Retried? |
|---|---|---|
| -32700, -32600, -32601, -32602 | our-bug | never: our request is wrong or unsupported; bug event |
| -32015 | our-bug | never: a new transaction version, event "upgrade needed" (ARCH s.12) |
| -32016 (`data.contextSlot`), -32005 (`data.numSlotsBehind`) | node-behind | next tick; the data is never used |
| -32004, -32014, -32001, -32011, -32019 | not-readable, not permanent | next tick |
| -32007, -32009 | not-readable, permanent | never for that slot |
| everything else, -32603 included | rpc | next tick; counts toward the RPC_ERRORS breaker |

chain/ never retries on its own (R5): a failure goes back with `retryAtMs` where known.

## 5. Methods, parameters and limits

Our caps (requests per 10 s, from ARCHITECTURE s.6, with R3): the lower of the documented 40, the
header limit and the table below. Commitment is fixed by chain/, never chosen by a caller (R6):
`confirmed` for every read, so it is "at least as fresh as the stream" (risk 6, the stream is
`confirmed` too). `finalized` is used only inside `chainTime` and `finalizedBlockHeight`.

| Method | Step | Params sent (always explicit) | Cap | P0 | Timeout | Max bytes |
|---|---|---|---|---|---|---|
| getGenesisHash | 7e | `[]` | 1 | 1 | 5 s | 1 KiB |
| getSlot | 7e | `[{commitment, minContextSlot}]` | 6 | 6 | 5 s | 1 KiB |
| getBlockHeight | 7e | `[{commitment, minContextSlot}]` | 2 | 2 | 5 s | 1 KiB |
| getBlockTime | 7g | `[slot]` (takes no commitment) | 1 | 1 | 5 s | 1 KiB |
| getMultipleAccounts | 7e | `[keys<=100, {commitment, encoding:'base64', dataSlice?, minContextSlot}]` | 20 | 8 | 5 s | 1 MiB |
| getRecentPrioritizationFees | 7e | `[[one writable address]]` (no commitment) | 4 | 2 | 5 s | 64 KiB |
| getMinimumBalanceForRentExemption | 7e | `[bytes, {commitment}]` (U7 settled: `commitment` is accepted, nothing else; s.30.3) | 1 | 1 | 5 s | 1 KiB |
| getSignaturesForAddress | 7h | `[addr, {commitment, limit<=1,000 (100 until step 3h-0, D24), before?, until?, minContextSlot}]` | 3 | 2 | 5 s | 256 KiB |
| getTransaction | 7h | `[sig, {commitment, encoding:'base64', maxSupportedTransactionVersion: 1}]` | 3 | 2 | 5 s | 256 KiB |
| simulateTransaction | 7h | `[tx, {encoding:'base64', commitment, sigVerify:false, replaceRecentBlockhash:true, innerInstructions:false, minContextSlot}]`, legacy or v0 only, at most 1,232 bytes (s.30.3) | 4 | 2 | 5 s | 256 KiB |
| getProgramAccounts | 7h | `[program, {commitment, encoding:'base64', filters (dataSize + 1..3 memcmp, s.30.4c), dataSlice, withContext:true, minContextSlot}]` | 4 | 0 | 15 s | 2 MiB |
| getTokenLargestAccounts | never | refused before encoding (header limit 0) | 0 | - | - | - |

Total: our cap 60/10 s (documented 100); the method caps add up to 49. P0 reserve on the total is 27.
Phase 8 methods (getLatestBlockhash, getSignatureStatuses, getBalance, getTokenAccountsByOwner) and
getBlock come later. Each joins the table with its own review. getBlock and getTransaction always
carry `maxSupportedTransactionVersion: 1`, written by the encoder, not the caller.

Decoders (chain/decode.ts) are hand-written, with no zod (R8). An integer field needs a bigint in
range: u64 up to 2^64 - 1, Slot up to 2^63 - 1, `space` up to 10 MiB. A text field needs a string of a
bounded length. Small fixed shapes are exact: no missing key and no extra key (R7). These are the
envelope, `context` = `{apiVersion, slot}`, the account object (`data, executable, lamports, owner,
rentEpoch, space`), `data` = `[base64, "base64"]`, and the fee entry `{slot, prioritizationFee}`. Large
shapes that change over time (7h: transaction meta, simulation) are read field by field, also
strictly, and their other keys are ignored. Specific rules:
- getMultipleAccounts: `value.length` equals the number of keys, in order. `null` means a missing
  account. The data must be canonical base64. Its length is `space`, or with a slice
  `min(length, max(0, space - offset))`.
- getSlot, getBlockHeight: a bare u64. getGenesisHash: base58 of 32 bytes. Fees: at most 150 entries,
  distinct slots, sorted locally (the order is UNVERIFIED, U13).
- Rent: u64 lamports. If it differs from (128 + bytes) x 5,080, the chain's value is returned (the chain
  is the truth) and a `chain-rent-formula` event fires.
- getProgramAccounts (7h): the type requires `dataSize` and at least one `memcmp`, at most 3, one of 32 bytes or more (s.30.4c) (a typed filter
  list), so an unfiltered query cannot be written (the 243 MB answer). It also needs a `dataSlice` and
  P1 or lower, and the 2 MiB cap is hard.
- simulateTransaction (7h): refuses locally any transaction whose signatures are not all 64 zero bytes
  (R10). An RPC could broadcast a signed transaction it was asked to simulate.

Reads never go backwards. The client keeps one high-water mark of `confirmed` context slots (from
context-bearing results and getSlot) and sends it as `minContextSlot`. The mark rises only with slots
the feed accepts: by at most `feed.currentSlot()`, never by a raw answer alone, so one wild answer
cannot make every honest node look behind (review X, risk 1; s.17). A result whose `context.slot` is
below what we sent is `went-back` (the node ignored it). Reads are 2-5 s apart, so only a node more
than about 9-23 slots behind answers -32016 (how often: U3). Staleness: when the feed's slot is known
and `context.slot + 150 < currentSlot()`, the result is `stale` (ARCHITECTURE s.12). Consumers keep
their tighter rules (plans: 25 slots, `HARD_CAPS.planFreshSlots`).

## 6. The budget governor (chain/budget.ts, pure, one per provider)

- Sliding-window logs (R2): each bucket keeps the grant times of its last window, at most `cap` of
  them, so no window of any alignment holds more than `cap`. Buckets: per method and total (10 s); data
  (30 s, our cap 50 MB of the documented 100 MB, P0 reserve 10 MB); connections (at most 6 HTTP
  requests in flight, P0 reserve 2, plus the WebSocket, one since step 3k-15 and at PublicNode (PHASE3_DESIGN s.24.39), against the limit of 40; R13).
  Each provider has a governor of its own: what one refuses or counts never touches the other (s.24.39, P314).
- `acquire(m, p)`, in this order. `REFUSED_METHODS`, or a priority more urgent than `mostUrgent`,
  gives `refused-method`. Provider blocked gives `blocked`. The method's Retry-After still running gives
  `retry-after`. `p` shed at the current level gives `shed`. Then the method, total, data and
  connection checks: a non-P0 grant must leave each bucket's P0 reserve free, while P0 may use the
  whole cap. A grant records the time, reserves `maxResponseBytes` in the data bucket and takes one
  connection slot.
- `settle`: frees the connection slot, replaces the reservation with the decoded bytes, and learns:
  - `methodLimit` lower than any seen before lowers the method cap to `min(table cap,
    floor(methodLimit / 2))` and its P0 reserve to at most that (event `chain-limit-learned`). The
    learned limit never rises within a process; a 0 refuses the method.
  - `methodRemaining <= 0` closes the method until its window empties.
  - 429 closes the method for Retry-After (missing or unparsable: 60 s; capped at 600 s), raises the
    shed level by one, and fires `chain-429`.
  - 403 marks the provider blocked for 15 min (`chain-blocked`, the app turns entries off). After that,
    one P0 probe is let through: success unblocks, another 403 blocks again.
- Shed level: +1 on a 429, or when any bucket stays over 80% of its cap for 60 s (that also fires
  `chain-budget-80`, the brief's 80% alert); -1 after 5 min without a trigger; at most 3. Each change
  fires an event. P0 and P1 are never shed (R15).
- A P0 denial for any reason fires `chain-p0-denied`, and the app turns all entries off until a P0 call
  succeeds again (ARCHITECTURE s.6).
- A double or unknown settle fires `chain-ticket-bug` and changes nothing. The client settles in
  `finally`; a ticket lost to a bug keeps its connection slot, which fails closed.
- Per-feature daily counters (requests, bytes) feed the daily report. They gate nothing: the public
  RPC has no daily quota. The governor has no timers: it reads the injected `MonoClock` on each call,
  so a test drives time by hand.

## 7. The WebSocket client (chain/ws.ts and chain/ws-socket.ts)

Since step 3k-15 the bot runs it in the mode `block`, at PublicNode (PHASE3_DESIGN s.24.39); this section describes the mode `logs`.

```mermaid
sequenceDiagram
  participant S as StreamClient
  participant W as Socket (generation g)
  participant N as Public WS
  participant F as Slot feed
  S->>W: factory(wsUrl) [connecting, open timeout 10 s]
  W->>N: upgrade (no compression offered by the node)
  N-->>W: open
  S->>W: slotSubscribe (id 1), then each logs spec (7h) [subscribing, ack timeout 5 s]
  N-->>W: result: subscription id (mapped for generation g only)
  loop each message (string, at most 65,536 chars, else dropped and counted)
    N-->>W: slotNotification {slot, parent, root}
    S->>F: report('stream', slot) [live]
  end
  alt no slotNotification for 5 s, ack timeout, error, close, binary data
    S->>W: terminate() (do not wait for close; late events of g are ignored)
    S->>S: backoff: 250 to 1,000 ms after 10 s live (10 ms when no feed is left, P300), else jitter in [1 s, min(60 s, 2^n s)], then a new generation, resubscribe all
  end
```

- Since step 3k-10 several such connections run side by side as one stream, four since 3k-13 (chain/ws-group.ts, PHASE3_DESIGN s.24.32, s.24.36):
  the free node ends each after 18 to 100 s. What follows is one of them.
- One connection carries every subscription (pubsub-limit most likely counts connections). A client
  message of 4,000 UTF-8 bytes or more is `our-bug` and is never sent (the node drops the connection
  at 4,096).
- Generations: handlers of an older socket do nothing, so a `close` that never fires, or fires late,
  changes nothing. Request ids and the subscription id map belong to one generation. Ids are node-wide,
  so an unknown one is dropped and counted (`chain-ws-unknown-sub`).
- The watchdog is ours (the node never pings): checked every 1 s, 5 s without a slotNotification
  while live (the most seen was 495 ms) is `chain-ws-stall`. More than 6 reconnects in 10 min is
  `chain-ws-flapping` (an alert only: entries are held by `data-stale`); the backoff resets after 10 s live (60 s
  until 3k-10); the group counts its own breaks as flapping, not a single connection's reconnects.
- Incoming: `binaryType = 'arraybuffer'`; binary terminates. Every length goes to `chargeStream`.
  Then `parseLossless` and an exact decoder for `slotNotification` (`{result: {slot, parent, root},
  subscription}`, all u64, `parent < slot`, `root <= slot`); anything else is dropped and counted.
- 7h adds `logsSubscribe [{mentions: [one address]}, {commitment: 'confirmed'}]`, into a queue
  bounded at 5,000 (beyond it: drop and count, the incomplete-data breaker).
- The WebSocket URL comes from the same `ProviderEndpoint` as the HTTP host, so its genesis check
  covers it (there is no genesis call over WebSocket).

## 8. Slot feed, genesis, apiVersion and the clock

Slot channels (app/slots.ts `report`):
- `'stream'`: each slotNotification's `slot` (its commitment level relative to getSlot: U2).
- `'http'`: every successful `slot()` result and every `confirmed` `context.slot` of a read. Risk A
  (exits need a known slot after an outage) is met by two `slot()` readings 0.5 to 5 s apart, or by
  polling `slot()` every 2 s while positions are open (5 per 10 s, hence R3's getSlot cap of 6). As built since
  2026-12-24 (PHASE3_DESIGN s.24.24, P241): always, 1,700 ms after the last getSlot of any kind began.
- `'http-2'`: not fed in step 7 (R4). One channel is one independent source. Two readings of the
  same host under two names would let one bad node "agree with itself" and adopt a jump past the
  advance budget. It is reserved for the second provider of decision 3 (or `api.mainnet.solana.com`
  once U11 shows it is a separate pool).

The cluster check (security 4). At start the engine calls `verifyCluster()` (getGenesisHash, P0).
Until it succeeds, every other call returns `unverified`, and the boot retries every 10 s with
entries off. If the hash equals `MAINNET_GENESIS_HASH`, the other calls unlock. Any other hash
latches `wrong-cluster` until a restart: the boot refuses, every call fails, and `chain-wrong-cluster`
fires. The check runs again every hour and after every unblock, with the same latch.

apiVersion: the first `context.apiVersion` seen is kept, and a different one fires `chain-api-version`
(info, once per change; superseded by s.30.4b, built in 7h-3: the first sight of each version, at most 8
per process, since one endpoint mixes versions). The value goes into the event only when it matches the version pattern.

Clock (contract 8, security 5, security W1 note 4):
- `chainTime(P0, 'clock')` every 5 min (ARCHITECTURE s.2): `getSlot({commitment: 'finalized'})`, then
  `getBlockTime(thatSlot)`. A finalized block is rooted, so its time is recorded; a confirmed slot can
  give -32004 when the answering node lacks the bank. `null`, any failure, or a time outside 2020 to
  2200 gives `{kind: 'none'}`, never an estimate. `wallAtMs` and `monoAtMs` are read on receipt.
- `createTimeGuard` (app/time-guard.ts) holds the last good reading. `verdict(now)`:
  `no-reading` before the first one; `stale-reading` when it is over 10 min old (monotonic);
  `wall-mono-skew` when the wall clock and the monotonic clock have drifted apart by more than 2 s since
  the reading; `chain-skew` when `|wallAtMs - blockTimeMs| > 60 s` (contract 8's "about a minute"; R9);
  else `trusted`. `trusted(now)` is `verdict(now) === 'trusted'`. The app halts on the two skews
  (superseded by D16: wall against monotonic over 2 s is entries off, over 10 s a halt; as built, s.26)
  (contract 8: "a halt, not an observation") and keeps entries off on the other two. Exits never
  consult it.
- The guarded clock is the feed's clock by construction (R11): `SlotFeedOptions.clock`, `DayDeps` and
  the loop take `GuardedClock`, minted only in app/time-guard.ts, so a raw clock does not type-check
  there. Rule 6 (s.10) keeps any other `TimeGuard`, a trust-everything fake included, out of src/.
- `provablyExpired` is `finalizedHeight > lastValid`. Once the finalized chain is past the last valid
  height, no block that could include the transaction can become final (s.4: re-sign only after
  provable expiry).

## 9. Secrets

- The public endpoint has no key (D3), so `secretParts` is empty; the code path is tested with a fake key.
- `ProviderEndpoint` is checked when the transport is made (http.ts and ws-socket.ts may use `URL`):
  https or wss only, no user name or password, no fragment, every query value and header value listed
  in `secretParts`. Each part goes to `registerOwnSecret` (16 to 1,024 characters; a shorter one is
  refused, since it cannot be registered), so `assertNoSecrets` then refuses it in any encoding.
- URLs, headers, node messages and error objects never leave the two network files. Events and
  failures carry codes, `ProviderId`, method names, priorities and numbers only. A test runs
  `assertNoSecrets` on every event and failure the suite produces, with the fake key registered.
- No signing anywhere in chain/: it imports no node:crypto (the global `crypto` is already refused
  everywhere), and simulate refuses non-zero signatures.

## 10. Architecture rules to add (tests/architecture/import-graph.test.ts), each with canaries

1. `PURE.chain = []`, except `NETWORK_FILES`: `chain/http.ts` may name `fetch`, `AbortSignal`,
   `URL`, `Headers`; `chain/ws-socket.ts` may name `WebSocket`, `URL`. Canaries: `setTimeout` in
   chain/budget.ts, `process.env` in chain/client.ts, `fetch` in chain/client.ts, `WebSocket` in
   chain/ws.ts. Since step 3k-14 core/connections.ts makes the connections these files go over (PHASE3_DESIGN
   s.24.37, P304): it may name `AbortController` and `Headers`, opens nothing itself, and is the one exception to
   the bare-`globalThis` rule below, by the exact text of its three statements.
2. Network door, in every folder: the globals `fetch`, `WebSocket`, `WebSocketStream`, `EventSource`,
   `XMLHttpRequest`, also as `globalThis.x` or `global.x`, and imports (static, `import type` excepted,
   or dynamic with a literal) of `node:http`, `node:https`, `node:http2`, `node:net`, `node:tls`,
   `node:dgram`, `node:dns`, `node:diagnostics_channel`, `node:worker_threads`, `node:child_process`,
   `node:vm`, `node:inspector` and `undici` are allowed only in NETWORK_FILES. Telegram and the
   Anthropic client add their own named file in their step. Canaries for each form, including
   `const g = globalThis; g.fetch(u)`. So rule 2 adds: a bare `globalThis` or `global` that is not
   directly member-accessed with a literal is flagged everywhere.
3. `ALLOWED.chain = ['core']` (narrowed from core, config: nothing in chain/ needs config, and a pure
   folder may import only pure folders). Canary: chain/x.ts importing config/tunables.ts.
4. chain/ imports no `node:crypto` at all. No chain/ string literal equals `sendTransaction`,
   `requestAirdrop` or `sendRawTransaction` (any case). Canaries for both.
5. `RESTRICTED_FILES['core/clock.ts']`: runtime import by cli/ only. Canaries: app/engine.ts and
   chain/x.ts importing it.
6. `RESTRICTED_FILES['app/time-guard.ts']`: only app/engine.ts. No object literal or class in src/
   implements `TimeGuard` outside it (a typed rule on contextual type). Canary: `const g: TimeGuard =
   { trusted: () => true }` in app/x.ts.

## 11. Failure modes

| What fails | Detected by | What the bot does |
|---|---|---|
| Wrong cluster (a devnet or testnet URL, a misconfigured node) | genesis hash differs (start, hourly, after unblock) | boot refuses or `wrong-cluster` latched; every call fails; entries off; alert. It does not catch a hostile endpoint, which can return the right hash and lie about the rest: TLS, the provider choice and Phase 8's independent second provider are the defenses there (review X, security 2) |
| Genesis unreadable at start | verifyCluster failure | every call `unverified`; retry every 10 s; entries off |
| 429 | status 429 or body code 429 | method closed for Retry-After, shed +1, event; P0 denied: entries off |
| 403 (IP blocked) | status 403 | provider blocked 15 min, entries off, alert; one P0 probe after |
| Our own over-use | sliding windows, data and connection buckets | denied locally before sending; P0 keeps its reserve |
| Header limit lower than our table | `x-ratelimit-method-limit` | cap lowered to half of it, never raised in-process; 0 refuses the method |
| Slow or hung answer | per-method timeout via injected signal | `timeout`; the loop retries next tick; errors over 20% in 2 min: RPC_ERRORS breaker (app) |
| Gzip bomb, redirect, non-JSON type, invalid UTF-8 | decoded-byte counter, content-length, `redirect: 'error'`, content-type, fatal decoder | `too-large`, `transport`, `content-type`, `utf8`; body cancelled; bytes read are charged |
| Imprecise integers, `1e3`, `-0`, floats; missing or extra field; wrong count | lossless reviver, exact decoders | `shape` or `count`, `chain-shape` event; never rounded, no partial data |
| Node behind, ignoring minContextSlot, or lagging | -32016, -32005, context below what we sent, `context.slot + 150 < feed slot` | `node-behind`, `went-back`, `stale`; never used; plans keep their 25 slots |
| Slot not recorded or skipped | -32004/-32007/-32009/... | `not-readable`; never a default; permanent ones not retried |
| Our request is wrong; new transaction version | -32600/-32601/-32602/-32700, 400/405/413/415, size checks; -32015 | `our-bug`, bug event, never retried; -32015 also "upgrade needed" (DECODE breaker, app) |
| apiVersion changes | `context.apiVersion` | info event; strict decoders catch real shape changes |
| WebSocket drops, never fires close, or flaps | error/close, watchdog 5 s, ack timeout; over 6 reconnects in 10 min | terminate, backoff 0.25-60 s with jitter (10 ms for the first healthy one when no feed is left, P300), resubscribe; the other connections go on; none live: DATA_STALE entries off (app); exits on HTTP; flapping: an alert |
| WebSocket flood, unknown subscription | length over 1,048,576 (the block feed; 65,536 for logs), queue over 5,000 (7h), per-generation id map | dropped and counted after receipt; breaker (app) |
| A huge WebSocket frame | none before receipt: the built-in WebSocket buffers a whole frame first | a crash, not a drop: memory can run out and the process dies, exits stopping until the restart and boot; the ops memory limit is the guard, unless 7f reads frames by hand (review X, security 3; s.17) |
| Clock wrong, or block time missing | TimeGuard verdict; getBlockTime null or error | skew: halt (contract 8); no or stale reading (after 10 min): entries off; exits continue |
| A key in a URL or header (later) | `registerOwnSecret` at construction | refused everywhere it could leak; codes only in events |
| Ticket never settled (bug); shutdown mid-call | connection slots full; shutdown signal | P0 denied, entries off, bug event on double settle; `shutdown`, nothing retried |

## 12. UNVERIFIED, each with the scratch test that settles it (scratchpad scripts, never the bot)

| # | Item | Scratch test | Until then |
|---|---|---|---|
| U1 | fetch, WebSocket and the reviver on Windows | rerun `reviver.mjs`, `fetch-local.mjs`, `ws-local.mjs` on Windows Node 26.13.0 (CI windows runner, local only) | Linux behaviour assumed; Windows runs paper in Docker (D4.11) |
| U2 | Which commitment slotNotification's `slot` matches | 60 s from the VPS: compare the stream against getSlot processed and confirmed at the same moments | assume up to `processed` (ahead of `confirmed`: tokens expire early, fails closed) |
| U3 | How often minContextSlot gives -32016 on the load-balanced endpoint | 1 h at our cadence from the VPS, counting -32016 | treat it as a failed read; revisit if over 1% |
| U4 | The window behind the header limits and rps-limit; how the 100 MB/30 s is counted; what exceeding it returns | VPS soak at our caps, logging headers | sliding 10 s, decoded bytes, half the limits |
| U5 | A 403 body | none safe to provoke; observe in the soak | classify by status only |
| U6 | getBlockHeight, and getBlockTime's -32004/-32007/-32009/null cases, live | one call each on a known skipped slot and a fresh slot | decoders follow the docs and the agave source |
| U7 | (SETTLED 2026-11-29, VERIFIED_FACTS s.10, except U15 in s.30.8) Exact result shapes of getSignaturesForAddress, getTransaction (v1, base64), simulateTransaction, getProgramAccounts with `withContext`, getMinimumBalanceForRentExemption (and whether it accepts `commitment`) | researcher: docs at `e52cba1` plus one live call each on non-user accounts, recorded in VERIFIED_FACTS | 7h is not built; rent stays behind a decoder test against the recorded shape |
| U8 | Keep-alive reuse and the idle timeout of Node's fetch against the public RPC | count new connections over 100 calls (diagnostics_channel `undici:client:connected`, in the scratch script only) | the 6-in-flight cap bounds connections |
| U9 | `Uint8Array.fromBase64` and its `lastChunkHandling: 'strict'` on Node 26.13.0 | scratch run with padded, unpadded and non-canonical inputs | core/encode.ts hand-writes a strict decoder |
| U10 | The public WebSocket over 24/7 (idle drops, proxy pings, a 6th connection) | Phase 7 soak | the watchdog plus reconnect |
| U11 | `api.mainnet.solana.com` from the VPS, and whether it is a separate pool | getGenesisHash and headers from the VPS | not used; 'http-2' is PublicNode's getSlot since step 3k-15 |
| U12 | Whether WebSocket bytes count toward the 100 MB/30 s | not testable cheaply | counted anyway (`chargeStream`) |
| U13 | The order of getRecentPrioritizationFees entries | from the recorded live answer, or one call | sorted locally, duplicates refused |
| U14 | Whether Node 26.13.0's fetch follows `HTTPS_PROXY` without `NODE_USE_ENV_PROXY` (review X, security 1) | a local proxy on 127.0.0.1: fetch with each variable set and unset, counting what reaches the proxy | the start refuses every proxy variable either way |

## 13. Tests to write first (unit tests only, fake transports and in-process fake servers, never the network)

Fixtures are synthetic, built from the shapes and values recorded in VERIFIED_FACTS s.9: the genesis
hash, the wSOL mint and SPL Token accounts, the 429, -32016, -32602 and -32015 bodies, a 150-entry fee
answer. Transaction-bearing fixtures (7h) are synthetic only. A fixture-scan test refuses any base58
string of 32 or 64 bytes that is not on an allowlist (programs, mints, FOMO-owned accounts, the genesis
hash). So no FOMO user's or creator's address can get in (A16, D13).

| Sub-step | Tests (planted bugs where marked P) |
|---|---|
| 7a | `parseLossless`: 2^64 - 1, 9007199254740993 exact; `1e3`, `1.50`, `-0` stay numbers; `-32016` is a bigint; deep nesting gives SyntaxError (P). `stringifyLossless` round trip. Base58: 32 and 64 bytes exact, non-canonical and leading-zero cases refused (P). Strict base64 (P). Architecture canaries of s.10 (each P). |
| 7b | caps per method, total, data and connections; P0 reserve; shed levels 1-3 and decay; 80% for 60 s; Retry-After (missing, garbage, over 600 s); 403 block, probe, re-block; header learning only downward and 0 refuses; double settle; `getTokenLargestAccounts` refused; P0 refused for getProgramAccounts (all P). |
| 7c | in-process `node:http` server on 127.0.0.1: redirect refused, `text/html` refused, gzip bomb stopped at the cap counted in decoded bytes, content-length over the cap refused before reading, invalid UTF-8, a body that stalls (timeout through an injected signal, aborted by hand), shutdown, 429 and 403 bodies not read past 4 KiB, body always released; endpoint checks and secret registration; no URL in any outcome (P). |
| 7d | envelope: wrong `jsonrpc`, wrong or missing `id`, both or neither of `result`/`error`; each code row of s.4's table to its kind (P); every decoder: each field missing, extra, wrong type, float, out of range; account data length vs `space` and slice; 101 keys and duplicates refused before sending; fees over 150 or duplicate slots; rent formula event; the fixture scan. |
| 7e | genesis lock (unverified, wrong cluster latched, hourly re-check); commitment always `confirmed` and encoding always `base64` on the wire (asserted on the request text, P); minContextSlot sent and `went-back`; staleness at 150; reports to 'http' only, never 'http-2'; apiVersion event; settle in `finally` on a throwing transport; the type test (`@ts-expect-error` on `client.sendTransaction` and `client.rpc`; `Extract<keyof ReadClient, \`send${string}\`>` is never; `ReadMethod` has no send). |
| 7f | fake `SocketFactory`: slotSubscribe first; ack timeout; stall at 5 s; `close` never fires and late events of an old generation ignored (P); resubscribe with new ids; unknown subscription; oversize and binary; client message over 4,000 bytes refused; backoff bounds with a fixed jitter; flapping count; stop(). One integration test with a hand-written in-process WebSocket server (`node:http` upgrade, RFC 6455 frames, test code only): the real `webSocketFactory` connects, receives, and terminates when the server sends a close frame without the TCP close. |
| 7g | `chainTime`: null, -32004, error, implausible gives `none` (P); finalized slot then blockTime; TimeGuard verdicts at each boundary (2 s, 60 s, 10 min; P); a feed or DayDeps given a raw clock does not type-check; `provablyExpired` at equal and one above (P). |
| 7h | (superseded by s.30.6) after U7: each new decoder as in 7d; getTransaction always carries version 1 (P); simulate refuses a non-zero signature (P); getProgramAccounts without `dataSize` or `memcmp` does not type-check and is refused at runtime too (P); logsSubscribe one address. |

Property tests (1,000 cases in CI, TEST_PLAN s.4 style):
- Budget bound: random acquire and settle sequences, random priorities, clock steps and header values.
  In every 10 s window, grants per method stay at or under the cap at that time and the total at or
  under 60. In every 30 s window, reserved plus settled bytes stay at or under 50 MB. In-flight
  requests never exceed 6.
- P0 never shed: a P0 acquire is never denied as `shed`. When it is denied as `method-cap` or
  `total-cap`, the P0 grants in that window are at least the reserve (non-P0 never ate it).
- Lossless parse: random u64 values and random JSON number spellings. A bigint comes out exactly when
  the source is canonical digits, and the value then equals `BigInt(source)`.
- Decoders: a random structural mutation of a valid fixture (a key removed, added or renamed, a type
  changed, an integer respelled as `1e3`, `1.0` or a string) is always refused. A random in-range value
  change decodes to exactly the changed value.
- Stream: random sequences of open, message, error, close, missing close and clock steps. At most one
  live generation; every live generation sent slotSubscribe first; no slot reported from an unmapped
  subscription.

## 14. The split (each sub-step reviewed on its own; all touch network access, so D14 keeps both reviewers and planted bugs)

| Step | Contents | Depends on |
|---|---|---|
| 7a | core/json.ts, core/solana.ts, strict decoders in core/encode.ts, core/clock.ts, architecture rules 1-5 | - |
| 7b | chain/limits.ts, chain/budget.ts | 7a |
| 7c | chain/providers.ts, chain/http.ts | 7a |
| 7d | chain/rpc.ts, chain/decode.ts (Phase 2 methods) | 7a |
| 7e | chain/client.ts: genesis lock, minContextSlot, staleness, slot reports, events | 7b-7d |
| 7f | chain/ws.ts, chain/ws-socket.ts: slotSubscribe, watchdog, reconnect | 7a, 7b |
| 7g | chain/time.ts, chain/expiry.ts, app/time-guard.ts, `GuardedClock` in slots.ts and day-tx.ts deps, rule 6 | 7e |
| 7h | getSignaturesForAddress, getTransaction v1, simulateTransaction, getProgramAccounts, logsSubscribe; stays in Phase 2, split into 7h-1 to 7h-4 (s.30.1, s.30.6) | U7, 7e, 7f |

## 15. Decisions to challenge

Each is recommended as written.
- R1. Typed methods instead of ARCHITECTURE s.3's generic `rpc<M>(method, params)`: one decoder and
  type test each, and no generic door a send could pass through.
- R2. Sliding-window logs instead of token buckets (a token bucket can grant 2N in one window).
- R3. ARCHITECTURE s.6's shared cap of 4/10 s for getSlot, getBlockHeight and getBlockTime is below
  the 5 that risk A's 2 s polling needs. Split it: getSlot 6 (all P0), getBlockHeight 2, getBlockTime
  1, getGenesisHash 1, rent 1. The total cap is 49 of our 60. ARCHITECTURE s.6 to be updated.
- R4. 'http-2' stays unfed until there is an independent source, never a second name for the same host.
  This differs from this step's brief ("two HTTP readings for 'http' and 'http-2'"). The two HTTP
  readings go on 'http', 0.5 to 5 s apart, which the feed's cold start already accepts.
- R5. chain/ never retries; the loops retry at their tick, so the budget is never spent twice.
- R6. Commitment is fixed by chain/ (`confirmed`), so no caller can read `finalized` on the exit path.
  ARCHITECTURE s.3's `RpcOptions.commitment` is dropped.
- R7. Exact keys for small shapes; field by field for big changing ones (7h). Trade-off: an upgrade that
  adds a field to an account pauses paper until a one-line decoder fix.
- R8. No zod (ARCHITECTURE s.12, THREAT_MODEL A9 and TEST_PLAN s.5 still say zod): it is not approved,
  and bigint needs hand-written decoders anyway. Those docs to be updated.
- R9. Block time (1 s resolution, a validator estimate, seconds old once finalized) cannot carry
  ARCHITECTURE s.12's 2 s and 10 s thresholds. Use 60 s against the chain (contract 8) and 2 s for
  wall against monotonic. ARCHITECTURE s.12 to be updated.
- R10. simulateTransaction refuses non-zero signatures: an RPC could broadcast what it simulates.
- R11. core/clock.ts at runtime for cli/ only, and the `GuardedClock` brand on the feed, the day
  observation and the loop, so contract 8's clock is the feed's clock by type (security 5, W1 note 4).
  This changes slots.ts's option type and day-tx.ts's DayDeps (7g, reviewed).
- R12. The data bucket reserves the method's byte cap first and settles to the actual bytes, so
  concurrent calls cannot overshoot. WebSocket bytes are charged after receipt.
- R13. Connections are capped by our own in-flight limit (6 + 1 WebSocket). No pool setting of the
  built-in fetch is recorded in VERIFIED_FACTS, and this limit needs none.
- R14. Jitter needs randomness, and chain/ cannot import core/rng.ts. Add an export `unitInterval()`
  (from randomBytes) to core/rng.ts, handed in by cli/: a small change to a reviewed file, in 7f.
- R15. P1 (the safety checks of a buy under way) is never shed but has no reserve. ARCHITECTURE s.6
  names only the three shed levels.

Owner question: none. The one trade-off the owner may care about (R7): strict checking can pause
paper trading after a provider upgrade until a small fix ships. It never trades on a misread answer.

## 16. As built in step 7a, and what changed

Status: UNREVIEWED, on `claude/exciting-hamilton-2d7lto-6d2-unreviewed`; reviewed with this design.

Built, tests first: core/json.ts (`parseLossless`, `stringifyLossless`, `JSON_MAX_DEPTH` = 64, `Json`),
core/solana.ts (`Address`, `Signature`, `Slot`, `BlockHeight` and their makers), core/encode.ts
(`base58Exact`, `base64Strict`), core/clock.ts (`WallClock`, `MonoClock`, `Timers`, `systemWall`,
`systemMono`, `systemTimers`), and rules 1 to 5 of s.10 with their canaries.

Differences from s.3 and s.10:
- Deep nesting is refused before the parse, by a scan that counts brackets outside strings, not by
  catching V8's RangeError: the reviver's walk is recursive, and a check that comes first is
  deterministic. Every parsed array and object is frozen.
- `stringifyLossless` is written by hand instead of through `JSON.rawJSON`: it refuses what
  JSON.stringify would drop or rewrite (NaN, the infinities, undefined, functions, symbols, array holes,
  objects with a prototype other than Object's or none) and nesting deeper than 64.
- The decoders return null for bad data and throw a TypeError only for a call that is not a string, or
  a bad length or bound; each checks its size bound before decoding (base58 needs at most two characters
  per byte).
- The timers refuse a delay that is not whole milliseconds from 0 to 2^31 - 1 (Node fires a longer one
  at once).
- Rule 2: `globalThis` and `global` are allowed only directly followed by a named member (a dot, or an
  index that is a string literal), in every folder; the module list holds the bare names too (`http`,
  `net`, `undici`).
- Rule 4 is stricter than written: any name, member, method signature or string in chain/ that equals a
  sending method in any case is refused.

Written down, for the reviewers:
- The docs that this design says to correct (ARCHITECTURE s.3, s.6 and s.12, THREAT_MODEL A9) are left as
  they are until the reviewers rule on R3, R6, R8 and R9; TEST_PLAN's chain row no longer names zod.
- core/clock.ts has no importer yet: cli/ hands the clocks in when the start command exists (Phase 7).

Tests: TEST_PLAN.md s.3, "Done in step 7a". Planted bugs (scratchpad `mut/run40.py`): 50 in the first
run, 46 caught; one weak test (a foreign character in the middle of a base58 text) was fixed, one
unreachable line was removed, and two are equivalent (base64's character and length checks, which its
re-encoding also enforces). Final: 49, 47 caught, 2 equivalent. Coverage: every line and branch of the
four files.

## 17. Review X: the design changes, and the conditions for later sub-steps

Review X (REVIEWS.md X), of this design, 7a and security's N1: both reviewers APPROVED WITH NOTES;
nothing blocks, and the design, 7a and N1 join the working branch. Changed in this design now:
- s.5 (risk 1, MEDIUM): the minContextSlot high-water mark rises only with slots the feed accepts (at
  most `feed.currentSlot()`), never with a raw answer. Due by 7e, with a test: one wild `context.slot`,
  then honest reads still succeed. U3 (how often nodes lag) decides later between the exact mark and a
  small margin.
- s.4 (security 1): "no proxy" is enforced. cli/'s start command refuses to start while
  `NODE_TLS_REJECT_UNAUTHORIZED` is set to anything but 1, or `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`,
  `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (any case) are set: they would switch off certificate checks,
  add trusted authorities or reroute traffic. Written in 7c's design notes, built with the start
  command (Phase 7), tested there. New U14: does Node 26.13.0's fetch follow `HTTPS_PROXY` without
  `NODE_USE_ENV_PROXY`? (scratch test with a local proxy; until then, refused either way).
- s.11 (security 2): the genesis check catches a wrong cluster, not a hostile endpoint.
- s.7 and s.11 (security 3): a huge WebSocket frame is a crash risk, guarded by the ops memory limit. 7f
  decides between the built-in WebSocket with that limit and a hand-written frame reader over a
  `node:http` upgrade (which would need its own network-file exception and review).

Conditions, each due by the sub-step or phase named:
- 7d (security 4 and 5): `parseLossless` keeps a plain-digit source of more than 20 digits a JS number
  (a u64 needs at most 20), so a huge digit string costs nothing; `stringifyLossless` refuses -0.
- The step that builds marks, Phase 3's exit loop (risk 2): a mark's age counts from its context slot
  (the current slot minus `context.slot`, in slot time), not from its receipt.
- Before 7g (risk, on R9): the owner decides the clock thresholds against RISK_POLICY s.8's CLOCK row
  (2 s entries off, 10 s halt). Recommended: against block time (1 s steps, seconds behind once
  finalized) halt beyond 60 s, as contract 8 says ("about a minute"); wall against monotonic keeps s.8's
  shape (over 2 s entries off, clearing itself; over 10 s halt), never a halt at 2 s. ANSWERED
  2026-11-26: the owner accepted the recommendation (DECISIONS.md D16); RISK_POLICY s.8 and ARCHITECTURE
  s.12 updated; 7g builds it.
- Before a second keyed provider (security 6): count the own-secret forms again (each key takes up to 5
  of the 32).
- Before Phase 8:
  - Risk 3: the second, independent provider (decision 3) takes P0 exit reads while the first is closed
    by a 429 or blocked by a 403, with a test.
  - Risk 4: on the exit path, extra keys on the account object and `context` are counted and alerted,
    not refused; missing or mistyped keys are still refused (R7 stays as written for paper).
  - Security 7: a live simulateTransaction shows the planned trade to the RPC: live simulations go to a
    trusted RPC, or the owner accepts that risk explicitly.

Kept as the reviewers accepted: R1 to R8 and R10 to R15; R9 waits for the owner (answered: D16).

## 18. As built in step 7b (the budget governor), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: chain/limits.ts (`METHOD_TABLE` as s.5, `REFUSED_METHODS`, `PRIORITIES`,
`BUDGET_RULES` with the numbers of s.6), chain/events.ts (the `ChainEvent` types of s.3, in their own
file because the governor, the client and the stream all produce them), chain/budget.ts
(`createBudgetGovernor`).

Differences from s.3 and s.6:
- The 80% rule leaves out a method whose whole cap is its P0 reserve (getSlot, getBlockHeight,
  getBlockTime, getGenesisHash, rent): risk A's 2 s slot polling keeps 5 of getSlot's 6 in every window
  by design, and counting it would shed P2 to P4 for good. Those methods still count in the total, and
  the total, data and connection buckets count every priority.
- A remaining count at or below zero is reported as `retry-after` (the provider asked us to wait), not
  `method-cap`, which stays our own count. So "P0 refused at method-cap" always means the window is full
  of grants, at least the P0 reserve of them P0's.
- Learning keeps no separate record of the lowest limit: a header limit can only lower the cap
  (`min(table cap, floor(limit / 2))` is taken only when below the current cap).
- `createBudgetGovernor` takes an optional `tighten` (total cap and reserve, data cap and reserve), each
  only at or below `BUDGET_RULES` and a reserve never above its cap: the tests reach the total and data
  caps with it (the method caps add up to 49 of 60, so the total cannot bind with the defaults). The
  composition root passes none.
- A denial's `retryAtMs` is exact for a full window, a Retry-After and a block; "never" (Infinity) for a
  refused method, a method a priority may never use (non-P0 on getSlot) and an answer bigger than the
  whole data budget; and a 1 s hint where only requests in flight stand in the way.
- The blocked provider's probe is the first P0 request after the 15 minutes; a 200 reopens it, a 403
  blocks it again, anything else (a timeout, a 5xx) frees the probe slot for the next P0 request. A 200
  of a request that was already in flight when the 403 came reopens nothing.
- The decay takes one step per 5 minutes without a trigger, also over a long quiet stretch (one call
  after 15 minutes takes the level down three steps, each with its event).

Tests: TEST_PLAN.md s.3, "Done in step 7b". Planted bugs (scratchpad `mut/run42.py`): 46 in the first
run, 38 caught and 2 equivalent; the six left showed three weak tests (a grant while the clock is
behind, a probe's 5xx against "unblocked", polling that was never busy for a whole minute), one second
guard that hid the first (the lowest-limit record, removed), and one more equivalent. Final: 46, 43
caught, 3 equivalent, each with its reason in the script. Coverage: every line and branch of the two
files.

## 19. As built in step 7c (the providers and the fetch transport), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: chain/providers.ts (`ProviderEndpoint`, `PUBLIC_MAINNET`, `MAINNET_GENESIS_HASH`),
chain/http.ts (`createHttpTransport`, `HttpOutcome`, `HttpTransport`, `MAX_REQUEST_BYTES` = 49,152).

Differences from s.3, s.4 and s.9:
- `HttpOutcome` has one more kind, `request-too-large`: the transport itself refuses a request over 48
  KiB (counted in UTF-8 bytes) without sending it. The client (7d, 7e) still refuses it before
  `acquire`, as s.4 says, so the budget is never spent on it; this is the second line.
- `createHttpTransport` takes an optional `fetchImpl`. Production passes none (the global fetch); the
  tests pass the real fetch pointed at a local server, so the https-only URL check stays exactly as in
  production. chain/http.ts is still the only file that names `fetch`.
- An error status's body is not read at all when its content-length is over 4 KiB; without one, reading
  stops at the first chunk past 4 KiB. A body-less answer (204) comes back with its status and no text.
- The rate headers are read from digits only (1 to 9 of them; the remaining count may be negative);
  anything else, a date-form Retry-After included, is missing, and the governor then waits its default.
- Nothing is sent once the shutdown signal has fired (`shutdown`, with no request).
- The URL check runs once, when the transport is made: https, no user name, password or fragment, every
  query value one of the secret parts, each registered as an own secret; its refusals never name the
  URL. The WebSocket URL is checked by chain/ws-socket.ts (7f). The start command's refusal of TLS and
  proxy variables (review X, security 1) is cli/'s, with Phase 7.

Tests: TEST_PLAN.md s.3, "Done in step 7c". Planted bugs (scratchpad `mut/run43.py`): 30, 29 caught on
the first run and 1 equivalent (an already-aborted signal makes fetch refuse without sending, so the
early return only saves the call). Coverage: every line and branch of the two files.

## 20. As built in step 7d (the JSON-RPC layer and the strict decoders), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: chain/rpc.ts (`encodeRequest`, `readEnvelope`, the `calls` builders, `ChainFailure`,
`ChainResult`, `Envelope`, `RpcCall`, `DataSlice`, `COMMITMENT`, `MAX_KEYS` = 100, `MAX_ACCOUNT_BYTES` =
10 MiB), chain/decode.ts (`decodeGenesisHash`, `decodeSlot`, `decodeBlockHeight`, `decodeAccounts`,
`decodePriorityFees`, `decodeRent`, `rentFormula`, `Decoded`, `RpcContext`, `Account`, `FeeEntry`,
`MAX_FEE_ENTRIES` = 150), the fixture scan (tests/architecture/fixture-scan.test.ts), and review X's
security 4 and 5 in core/json.ts (s.17: a plain-digit source of more than 20 digits stays a JS number;
`stringifyLossless` refuses -0).

Differences from s.3, s.4 and s.5:
- `readEnvelope(outcome, id, monoNowMs)` returns `{ok, result}` or a failure. `retryAtMs` of
  `rate-limited` is on the monotonic clock, as the governor's denials are, and Retry-After is read as the
  governor reads it (missing: 60 s; over 600 s: 600 s).
- `"id": null` is accepted only with -32700 or -32600 (JSON-RPC 2.0: the node could not read our id);
  with any other error, and with a result, it is `id`. A 200 without text (the transport gives none) is
  `json`.
- The error object is exactly `{code, message, data?}`; the code an integer from -2^31 to 2^31 - 1 (so
  it survives as a JS number), the message a string of at most 1,024 characters (never kept). Anything
  else is `envelope`. -32016's `nodeSlot` is `data.contextSlot` only when it is a slot, else null.
- A body error code 429 is `rate-limited` only inside a valid envelope (the recorded limiter answer is
  HTTP 429, whose body the transport drops). The client (7e) must settle it with the governor as status
  429, so the method closes as it does for the status.
- The `calls` builders write each method's params (s.5's table), so a caller passes only values: the
  commitment `confirmed` and the encoding `base64` are fixed there, `minContextSlot` is always sent (the
  client passes 0 before it has a mark), keys are 1 to 100 distinct Address values, a slice is exactly
  `{offset, length}` within 10 MiB, a rent size within 10 MiB. Everything they build is frozen. The
  `finalized` reads (s.5) and getBlockTime come with chainTime in 7g; the 7h methods with 7h.
- `encodeRequest` refuses a getTransaction call with no signature or more than two params, and a config
  that is not a plain object; it writes `maxSupportedTransactionVersion: 1` over whatever was passed.
- The decoders return `{ok, value, context}` (context only for getMultipleAccounts) or `{ok: false,
  code: 'shape' | 'count'}`. `went-back` and `stale` are the client's (7e). `apiVersion` is any text of 1
  to 64 characters (events take it only in its plain `x.y.z` form, s.3). An empty fee list is accepted.
- The rent formula is exported (`rentFormula`, 5,080 lamports per byte with 128 bytes of overhead,
  VERIFIED_FACTS s.3); the client compares and fires `chain-rent-formula` (7e). The chain's value wins.
- The fixture scan reads every .ts file in src/ and tests/ (any other file there fails it) and allows
  eight values, each with its reason: the system program, a synthetic all-0xff vector, the mainnet,
  devnet and testnet genesis hashes, the wSOL mint, the SPL Token program and the upgradeable loader.
  What it cannot see: an address written as hex, base64 or a byte list, or one joined to other base58
  text in a single run (read as one value); reviewers check fixtures for those.

Due in 7e from this step: settle a body 429 as status 429; the request-size check (48 KiB in UTF-8 bytes)
before `acquire`, as `our-bug` 413; the rent comparison and its event; 'chain-shape' on `shape` and
`count`.

Tests: TEST_PLAN.md s.3, "Done in step 7d". Planted bugs (scratchpad `mut/run44.py`): 106, 102 caught and
4 equivalent, each with its reason in the script (the refused-method list behind the method table, the
result-or-error rule behind the three-key rule, an array never holding named keys, and a renamed key
reading as missing, which every field check refuses). Two weak tests were found while choosing them and
fixed first (the 10 MiB and negative `space` bounds were reached only together with a length mismatch).
Coverage: every line and branch of the two files and of core/json.ts.

## 21. Review Y (7b to 7d): the fix, and the conditions for later sub-steps

Review Y (REVIEWS.md Y), of 7b, 7c and 7d at b1979b2, by fresh reviewers: risk-guardian APPROVED WITH
NOTES; security-auditor BLOCKED on one narrow defect, to lift once it is fixed with a test. On re-check
of the fix (a418264) security CONFIRMED: the block lifts, and review Y stands as APPROVED WITH NOTES; 7b
to 7d join the working branch.

Fixed now (the review Y fix, chain/http.ts and its test):
- Security 1 (MEDIUM): past the byte cap in the middle of a body, the transport called `res.body.cancel()`
  on a stream its own reader had locked; that call rejects, the rejection was swallowed, and the socket
  stayed open and kept receiving (uncharged) until the timeout. Now the reader cancels it
  (`reader.cancel()`), which closes the socket at once. The test: a server that never stops sending,
  timers that never fire, for a 200 over its cap and a 500 over 4 KiB: the socket closes within a second
  (about 20 ms) and little more is sent. s.4's "every body is consumed or cancelled" is now true.
- Security 2 (LOW): content types with a prefix (`x-application/json`) added to the refused list, so the
  regex's `^` is tested.
- Security 4 (LOW): `post()` refuses a timeout above 2^31 - 1 ms and a byte cap above 16 MiB
  (`MAX_RESPONSE_BYTES`, above every method's cap) as a TypeError at once; before, the timers threw
  inside the async run and `post()` rejected.
- Planted bugs (scratchpad `mut/run45.py`): 6, 6 caught (the old cancel among them).

Conditions, each due by the sub-step named:
- 7e:
  - Risk 2: a learned cap of 0 that refuses a P0 method (exits blind until a restart) raises an owner
    alert, not only `chain-limit-learned`.
  - Risk 3: one unit test each for the shed timer at level 3, the 80% hold reset, `floor` in learning,
    the exact `retryAtMs` of a full window, and -32016's `nodeSlot` null when out of range.
  - Risk 4: a 429 with Retry-After 0 closes the method for a minimum wait.
  - Risk 5: only methods whose table cap equals their table reserve leave the 80% rule.
  - Risk 7: the governor denies until its clock has given a finite reading.
  - Risk 8: an empty fee list or a null account reaches consumers as "no reading" or "missing", never
    0; every failure kind has a named breaker or entries-off rule; a probe answered too-large,
    content-type or utf8 settles with no status and leaves the provider blocked (written down); a
    getSlot result below the `minContextSlot` sent is `went-back`.
  - Risk 9: the budget property tests run 1,000 cases, or the exception is recorded.
  - Security 5: duplicate keys in an answer are refused, or the accepted behaviour (the last one wins)
    is written down.
  - Security 6: a 2 MiB answer can take about 1 s to parse: lower P0 byte caps, or the risk is recorded.
  - Security 7: before the first recorded fixture, long base64 literals are flagged by the fixture scan
    or recorded answers go through a scrubber.
  - Security 8: the apiVersion form rule is enforced where the event is made.
  - Still due from s.17 and s.20: the feed-bounded minContextSlot mark (review X, risk 1), a body 429
    settled as status 429, the request-size check before `acquire`, the rent event, `chain-shape`.
- 7f:
  - Risk 1 (MEDIUM): stream bytes never take P0's data reserve (for example, `chargeStream` reports when
    the stream is over its share and the stream client drops its logs subscriptions), with a test that a
    P0 read of its full byte cap fits after any stream charge.
  - Risk 6: the budget property test settles up to the cap plus one chunk, charges stream bytes, and
    its comment is corrected.
- Before a second keyed provider (with review X, security 6): security 3, the URL check covers the path
  and query names, registers percent-encoded forms, and is tested with two secret parts.

## 22. As built in step 7e (the governor conditions and the read client), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: 7e-1 (98e6570), review Y's governor conditions (risk 2, 3, 4, 5, 7 and 9 of s.21:
`BUDGET_RULES.retryAfterMinMs` = 10 s, the `chain-p0-blind` event, the deny reason `clock`). 7e-2:
chain/client.ts (`createReadClient`, `ReadClient`, `CallOpts`, `FEATURES`, `SlotReporter`, `SlotView`,
`STALE_SLOTS` = 150, `FAILURE_RULES`), the fixture scan's base64 rule (security 7), the duplicate-key
behaviour written down (security 5), the parse cost measured and recorded (security 6).

Differences from s.3, s.5 and s.8:
- `ReadClient` has `needsClusterCheck()`: true before the lock opens and from an hour after the last good
  check, false once latched. The client never re-checks by itself: the app calls `verifyCluster()` when
  it says so, and after `chain-unblocked`. A re-check that cannot run (a timeout) leaves reads open, so
  exits go on; only another hash latches `wrong-cluster`. A hash that is not 32 bytes of base58 is
  `shape`, not a latch.
- `createReadClient` takes no wall clock yet (chainTime is 7g's), and an optional
  `tighten.maxRequestBytes`, only lower: the tests reach the size check with it, because no Phase 2
  request comes near 48 KiB (a full batch of 100 keys is about 4.8 KB). finalizedBlockHeight and
  chainTime come with 7g.
- getSlot's result is the answer's slot: checked against the minContextSlot sent (`went-back`, review Y
  risk 8d) and against the feed (`stale`), reported on 'http', returned as `contextSlot`, and used for the
  mark. getBlockHeight, fees and rent carry no slot: nothing is checked or reported for them.
- An answer that is `went-back` or `stale` is never reported and never moves the mark. The mark is raised
  after the report to `min(the answer's slot, feed.currentSlot())`, only upward, and never while the feed
  has no slot. Before the first reading it is 0, sent as `minContextSlot: 0`.
- Events: `chain-shape` for every bad response of the envelope or a decoder; `chain-stale` for
  `went-back` and `stale`; `chain-our-bug` for our bug, the size check included; `chain-wrong-cluster`
  once, at the latch; `chain-api-version` once per change after the first version seen (s.30.4b, 7h-3: the first sight of each version, at most 8), the version
  only in its plain form (security 8); `chain-rent-formula` when the chain's rent differs from the
  formula. A node behind, a missing block, a timeout and the other failures send no event: the app counts
  them by `FAILURE_RULES`.
- `FAILURE_RULES` (risk 8b) gives every failure kind its rule, so a new kind cannot be added without
  one: RPC_ERRORS (timeout, transport, too-large, denied (P0 only, as RISK_POLICY s.8 counts it),
  rate-limited, http, bad-response, not-readable, rpc), DATA_STALE (node-behind, stale), PROVIDER_BLOCKED
  (blocked), CLUSTER (unverified, wrong-cluster), BUG (our-bug: the entry latch 'bug' until a restart),
  STOPPING (shutdown). The app applies them with its breakers (Phase 3).
- A transport that throws or rejects (a bug: `post` never rejects) is still settled in `finally`, and the
  error goes on to the caller.
- Rent, getSlot, getBlockHeight and getGenesisHash are P0 only (their whole caps are P0 reserves, s.5), so
  rent is read at P0 and kept by its caller.
- Security 5: duplicate keys are accepted, the last one winning as in JSON.parse; written down in
  core/json.ts, with a test. A node already controls every value of its answer.
- Security 6, measured in this sandbox (Node 26.13.0, the test flags; scratchpad `parse-cost.ts`): an
  exit-marks answer (100 accounts of 300 bytes, 56 KB) parses and decodes in about 9 ms; 100 accounts of
  7,500 bytes (1 MiB, getMultipleAccounts's cap) in about 97 ms; 0.94 MB of small integers in about
  142 ms (the reviewer measured about 560 ms in its setup). Accepted for paper: the exit loop's tick is
  2 s or more. Phase 7's soak measures real sizes and times on the VPS; P0 byte caps are lowered there if
  a parse ever passes 250 ms.
- Security 7: the fixture scan also refuses any run of 64 or more base64 characters that is not hex,
  outside an allowlist of one (the base64 alphabet in core/encode.ts). A hyphen or an underscore ends a
  run rather than hiding it. Both allowlists are checked by one function, which the canaries call too.

Noted for 7g: s.8 says the app halts on both skews; D16 makes wall against monotonic over 2 s entries off
(clearing itself) and over 10 s a halt, and against block time over 60 s a halt. 7g follows D16.

Still due (s.21, not part of 7e): risk 1 and 6 in 7f; security 3 before a second keyed provider. The
app's side comes with Phase 3: mapping the events to alerts (`chain-p0-blind` is risk 2's "exits blind"
alert), applying `FAILURE_RULES`, and consumers that treat an empty fee list as no reading and a null
account as missing (risk 8a).

Tests: TEST_PLAN.md s.3, "Done in step 7e". Planted bugs: 7e-1 (scratchpad `mut/run46.py`) 15, 15
caught; 7e-2 (`mut/run47.py`) 51, 50 caught on the first run (no canary sat at the 64-character
threshold; added), final 51, 51 caught. Coverage: every line and branch of client.ts and budget.ts.

## 23. Review Z (7e): the fixes, and the conditions for later sub-steps

Review Z (REVIEWS.md Z), of 7e at 114692a, by the review Y reviewers (resumed): both APPROVED WITH NOTES.
Nothing blocks; 7e and the fixes below join the working branch. The fixes are re-checked with 7f.

Fixed now:
- Security 1 (754354a): `verifyCluster` looks at the wrong-cluster lock again after its request, so a
  check that lands after another check latched cannot undo it. Test: two checks in flight through a
  budget that always grants, the wrong hash first, the right one second: still `wrong-cluster`, no read
  sent, one event.
- Risk 1, 2 and 6 (tests only): the caller's priority reaches the governor (12 P2 reads, the 13th refused
  while P0 still reads; P4 shed at level 1); the rate headers do (a header limit learned, remaining 0
  closing the method); every answer's bytes do (a good answer, a too-large and a timeout); a sliced read
  end to end (the slice sent, its bytes back, space the full length, the whole account refused where a
  slice was asked). Planted bugs (scratchpad `mut/run48.py`): 7, 6 caught on the first run (a good
  answer's bytes uncharged survived; a check added), final 7, 7 caught.

Conditions, each due by the sub-step or phase named:
- 7f:
  - Risk 3 (MEDIUM): the mark recovers from a wrongly anchored feed. At a cold start with only HTTP, one
    wild node answering getSlot twice can anchor the feed (its documented one-channel limit) and the
    mark; every honest getSlot then fails -32016 and nothing recovers until a restart. Send min(mark,
    the feed's slot) when the feed knows one, lower the mark when the feed falls below it or goes back to
    its cold start, with a test: a wrong anchor, the feed recovers, honest reads succeed.
  - Risk 4 (or Phase 3's exit loop at the latest): an answer far ahead of the feed comes back ok; refuse
    one more than 150 slots above a known feed slot (with `chain-stale`), or Phase 3 treats a negative
    age as invalid.
  - Review Y risk 1 and 6 still stand (stream bytes never take P0's data reserve; the property test).
- 7g: getBlockTime's skipped slots (`not-readable`) are mapped so they do not trip RPC_ERRORS (risk 7).
- Phase 3:
  - Risk 5: entries off (CLUSTER) when a cluster check has been due for more than about 10 minutes, and
    after `chain-unblocked` until a re-check; exits continue.
  - Risk 7: rent read once per size and cached (it is P0 only, 1 per 10 s); getBlockHeight polling within
    2 per 10 s; a test.
  - Security 2: `chain-api-version` alerts once per distinct version per hour, or the alert rate limit
    absorbs a load-balanced endpoint's mixed versions; written down where the events are mapped.
- Phase 7 (with the cli/ wiring), security 3: an architecture rule that only tests/ pass `tighten` to the
  client or the governor.
- Noted: the fixture scan cannot see a key in hex, base64url, base64 split into short lines, or one key
  in base64 (security 4; reviewers check fixtures); one other genesis hash latches `wrong-cluster`
  until a restart, exits included, by design and alerted (risk 8; the second provider is the remedy).

## 24. As built in step 7f (the live block feed, and the review conditions due there), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: 7f-1 (48dcb51), the conditions of s.21 and s.23 on the client and the governor;
7f-2, chain/ws.ts (`createStreamClient`, `STREAM_RULES`, `SocketFactory`, `SocketHandlers`,
`SocketHandle`, `StreamState`, `StreamStats`), chain/ws-socket.ts (`createWebSocketFactory`,
`WebSocketOpener`), and `unitInterval` and `unitFromBytes` in core/rng.ts (R14).

7f-1, the conditions:
- Review Z risk 3: the minContextSlot sent is `min(mark, feed slot)`, and the mark is reset to 0 while the
  feed has no slot: the mark means something only next to a feed that knows the slot. A test with the
  real app/slots.ts feed: one wild node at a cold start (HTTP only) anchors the feed and the mark; honest
  reads succeed within two steps, and the feed recovers the honest slot within its cold-reset time.
- Review Z risk 4: an answer more than 150 slots above a known feed slot is `bad-response` code 'ahead'
  (new), with `chain-stale`, never used or reported; exactly 150 is fine; no feed slot, no judgement.
- Review Y risk 1: the data bucket has two parts: P0's own bytes, and the shared part (non-P0 bytes and
  the stream's). P0's check counts the shared part at most at its share (the cap minus P0's reserve), so
  no stream flood and no other priority can take P0's reserve; a P0 denial's retry time follows P0's own
  bytes. `chargeStream` returns true when the shared part is over its share. `usage()` still shows all.
- Review Y risk 6: the budget property test charges random stream bytes, settles up to one 64 KiB chunk
  past a method's cap, checks each grant against its own limit, and checks that a P0 data denial only
  ever comes from P0's own bytes; its comment corrected.

7f-2, differences from s.7:
- slotSubscribe is sent without params (`{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}`, as the
  docs' example). Its answer must be the ack of id 1 with a u64 result; an error or any other answer to
  id 1 ends the socket; an answer to another id is dropped as malformed.
- A notification is read exactly (`jsonrpc`, `method`, `params` = `{result: {parent, root, slot},
  subscription}`), every slot at most 2^63 - 1, `parent < slot`, `root <= slot`. One whose subscription
  this generation's ack did not map is `chain-ws-unknown-sub`, before the ack too (the map is empty then).
- Charging: the UTF-8 bytes of every text message up to 65,536 characters; three bytes a character for a
  longer one (a huge string is never encoded); `byteLength` for binary. Over-share answers are counted in
  `stats()`; the slot stream is small (about 145 bytes, 2.5 a second), and 7h's logs subscriptions are what
  will shed then.
- Our bug (a client message of 4,000 UTF-8 bytes or more) stops the stream (`stopped`, `chain-our-bug`):
  reconnecting would only send it again. No 7f message comes near (slotSubscribe is 50 bytes); a test
  reaches it through the test-only `tighten`, at the edge (50 refused, 51 sent).
- Backoff (changed in step 3k-10, PHASE3_DESIGN P292): n counts the failures since the last 60 s live; the wait is 1 s + jitter x (min(60 s, 2^n s) -
  1 s); a jitter outside [0, 1) is read as 1, the longest wait. Flapping: one event when the reconnects of
  the last 10 minutes first exceed 6, and another only after the count has dropped back and crossed again.
- `stop()` is final (a later `start()` does nothing) and sends no `chain-ws-down`; each time the stream
  goes live it sends `chain-ws-up`.
- ws-socket.ts checks its own URL as http.ts does (a shared helper would be a third file naming `URL`),
  opens only that URL (a TypeError otherwise), sets `binaryType = 'arraybuffer'`, drops the error event
  unread, sends only while the socket is OPEN, and `terminate()` sets a flag that every handler checks,
  then closes. Production passes no `open`; the tests open a local socket.
- Review X security 3, decided: Node's own WebSocket, with the ops memory limit and the restart (Phase 7)
  as the guard: a huge frame is a crash, not a drop. A hand-written frame reader would need its own
  network file and review; recorded in ws-socket.ts's header.
- R14: `unitInterval()` is 6 random bytes over 2^48, in [0, 1), handed in by cli/ (Phase 7's wiring);
  `unitFromBytes` lets the tests check it exactly.

Not in 7f: logsSubscribe and its 5,000-message queue (7h), and dropping them when the stream is over its
share (review Y risk 1's second half); the app's wiring of the events and the composition root (Phase 3
and Phase 7). The review Z fixes (754354a, ef36aa6) are re-checked with this step.

Tests: TEST_PLAN.md s.3, "Done in step 7f". Planted bugs: 7f-1 (scratchpad `mut/run49.py`) 17, 14 caught on
the first run; two weak tests fixed (accounts after the feed came down, a P0 retry time with stream bytes
after P0's own), one equivalent; final 17, 16 caught, 1 equivalent. 7f-2 (`mut/run50.py`): 49 on the first
run, 45 caught, 1 equivalent; the three survivors led to a redundant check removed (a notification before
the ack, which the empty map already refuses) and two stronger flapping tests; final 48, 47 caught, 1
equivalent (error and close end the socket alike). Before it, two redundant guards were removed from
ws-socket.ts (nulling the handlers, which the flag already covers; the flag in `send`, which the OPEN
check already covers). Coverage: every line and branch of ws.ts, ws-socket.ts, rng.ts, client.ts and
budget.ts.

## 25. Review AA (7f): the fix, and the conditions for later sub-steps

Review AA (REVIEWS.md AA), of 7f at a69171e with a re-check of the review Z fixes: risk-guardian APPROVED
WITH NOTES; security-auditor BLOCKED on one narrow defect, to lift once it is fixed with a test. Both
confirmed the review Z fixes. The fix (d2d6681) was re-checked by a fresh security-auditor on 2026-11-27:
"CONFIRMED: every wait that ws.ts gives to a timer is now a whole number of milliseconds, and the tests
fail if Math.floor is removed, so the block on review AA security finding 1 lifts." So 7f joins the
working branch.

Fixed now (the review AA fix):
- Security 1 (MEDIUM): the backoff wait is whole milliseconds (`Math.floor`); before, a fractional jitter
  gave a fractional wait, which the real timers refuse with a TypeError, thrown from a socket or timer
  handler. The hand timers of ws.test.ts now refuse fractional waits as the real ones do; a 0.123456789
  jitter waits 1,123 ms; the property test runs random jitters and checks every wait; the real-timer test
  goes through a disconnect, a backoff and a reconnect with a fractional jitter.
- The record of review X security 3: Node 26.13.0's bundled undici caps one message at 128 MiB
  (VERIFIED_FACTS s.9), so the cost of a hostile message is bounded; ws-socket.ts's header corrected.

Conditions, each due by the sub-step or phase named:
- 7g:
  - Risk 1 (MEDIUM): a stream on a node more than 150 slots behind anchors the feed, and then every
    honest read is refused 'ahead', exits included. Report an 'ahead' slot to the feed (never use it or
    raise the mark) so the feed's agreement rule sees it, and reconnect the stream when HTTP stays ahead
    (for example 3 'ahead' answers within 30 s), with a test on the real feed.
  - Risk 3: tests for the watchdog fed only by our notifications (not junk or unmapped ones), the backoff
    reset only after 60 s live (not any live moment), and `jsonrpc` checked on notifications.
- 7h:
  - Risk 4: only a logs subscription can pass the 4,000-byte cap: drop that one, keep slotSubscribe.
  - Risk 5: shed the logs subscriptions when `chargeStream` says the shared part is over its share, with
    a test (review Y risk 1's second half).
- Before Phase 7's soak (or with 7h): security 2, sockets terminated but still open (undici has no close
  timeout) are counted through an internal close listener; above a few, an event and the stream stops. Done in
  step 3k-10 (PHASE3_DESIGN P298: at most 8, a ninth is refused), but for the event. Since step 3k-14 `terminate()`
  ends the connection itself (P303), so a silent peer no longer keeps one.
- Phase 3:
  - Risk 2: a result says whether the feed knew the slot; the exit loop treats such an age as unknown and
    refuses a context slot lower than the last one used for that account.
  - Risk 4: the app treats the stream's `chain-our-bug` as "stream stopped" (DATA_STALE, entries off,
    alert).
  - Security 4: `chain-ws-oversize` and `chain-ws-unknown-sub` fire once per message; the alert rate
    limit absorbs it, or they fire once per generation.
- Phase 7: a cgroup memory limit (systemd `MemoryMax`; ArrayBuffers live outside V8's heap) of the steady
  memory plus about 640 MiB, about 1 GiB (for one hostile message on one socket; there are four since step 3k-13: C181); `Restart=on-failure`, a start limit and an alert on every
  restart (security, on review X note 3). Revisit the built-in WebSocket before Phase 8.
- With review Y security 3 (before a second keyed provider): security 3, one shared URL check, comparing
  normalised URLs (a URL without its trailing slash is refused on every connect today; fails closed).

## 26. As built in step 7g (the clock, provable expiry, and review AA's 7g conditions), and what changed

Status: UNREVIEWED, on the unreviewed branch.

Built, tests first: 7g-1 (5722f58), chain/time.ts (`toChainTime`, `CHAIN_TIME_RULES`, `ChainTimeReading`),
chain/expiry.ts (`provablyExpired`), the finalized and block-time builders (`FINALIZED`,
`calls.finalizedSlot`, `calls.finalizedBlockHeight`, `calls.blockTime`) and `decodeBlockTime`, the client's
`chainTime` and `finalizedBlockHeight`, and review AA's 7g conditions (risk 1 and risk 3); 7g-2,
app/time-guard.ts (`createTimeGuard`, `GuardedClock`, `TimeGuard`, `VerdictGuard`, `TimeVerdict`,
`TIME_GUARD_RULES`, `VERDICT_ACTIONS`), the guarded clock as app/slots.ts's `Clock`, the clock halts in
app/day-tx.ts (`CLOCK_HALTS`), the engine making the one guard, and rule 6 of s.10.

Differences from s.3 and s.8:
- `ChainTimeReading`'s 'failed' carries its failure, so the app counts it by `FAILURE_RULES`; 'null-time',
  'not-readable' (a skipped or missing block: review Z risk 7, it never reaches RPC_ERRORS) and
  'implausible' are no reading and nothing else, each with `chain-time-none`. 'implausible' also covers
  clocks of ours that give no usable number (a wall clock that throws reads as NaN). A wall time far from
  the block time is still a reading: judging it is the guard's.
- The finalized getSlot sends no minContextSlot (the mark is a confirmed slot, above the finalized one, so
  a node would answer -32016). Its slot is judged against the feed like any other (stale, ahead) and never
  moves the mark; it is reported only on the 'ahead' branch, as every read's is (it is not a reading of the
  tip). **Changed in step 3k-10 (PHASE3_DESIGN P299):** since Alpenglow finalized is as fresh as confirmed, so chainTime's
  slot is reported and marked like every other. getBlockTime has no context, and finalizedBlockHeight no slot, so nothing else is judged. After
  review AB, chainTime also reads only next to a feed that knows the slot, within 75 slots of it (s.27).
- `createReadClient` takes `wall` (the clock chainTime reads on receipt: the same systemWall the engine
  guards, cli/'s wiring in Phase 7) and `stream` (the stream client, for the recycle below).
- Review AA risk 1: an answer more than 150 slots ahead of a known feed is still refused ('ahead') and
  never used or marked, but now reported on 'http', so a stream that agrees with it can be adopted by the
  feed's agreement rule; and three such answers within 30 s recycle the stream, at most once a minute
  (`AHEAD_RULES`). `StreamClient.recycle()` ends the current socket as a failure (the backoff, a new
  generation; the next connection may reach another node) with `chain-ws-recycle`; idle, backing off or
  stopped it does nothing. A wild HTTP node can cause a recycle too: it costs the stream a reconnect and the
  feed a few seconds unknown, never a slot; the flapping count bounds a storm of them.
- Review AA risk 3: tests only (the code was already right): our own notifications are the only thing that
  feeds the watchdog, the backoff starts again only after 60 s live, and a notification's `jsonrpc` value
  is checked, not only its key.
- The time guard, D16 in place of s.8's "halts on both skews": against block time, more than 60 s is a
  halt; wall against monotonic, more than 2 s is entries off (until it has stayed under 1 s for 5 minutes)
  and more than 10 s a halt; no reading, or one over 10 minutes old (monotonic), entries off.
  `TimeVerdict` adds 'wall-mono-drift' (the entries-off level) to s.3's list; 'wall-mono-skew' is the halt
  level. The drift is measured since the last good reading (before the first, since the guard was made),
  watched on every reading of the guarded clock and every verdict, and judged up to a new reading before
  that reading re-anchors it, so a step nobody asked about still counts. A halt verdict latches until a
  restart; the first one seen stays. A clock or timer that throws, or gives no usable number, is a halt.
- The guarded clock is the raw wall clock branded (`GuardedClock`, a `unique symbol` brand), and app/slots.ts's
  `Clock` is that type, so the feed, the boot, the authority, the token store, the faults and every app/
  step take it (wider than s.8's "the feed, the day observation and the loop", the same rule). The engine
  takes `wall` and `mono` in place of `clock`, makes the one guard before anything touches a file, gives
  its clock to every part, and hands the loop `time` (the verdict guard and a `note` for each chainTime
  reading). The tests brand a plain clock in tests/unit/app/guarded.ts.
- The day observation reads the verdict on its one clock reading. A halt verdict is a halt, not an
  observation (contract 8): `clock-wall-mono:paper` or `clock-chain:paper` is set in that step with its own
  `engine:halt-set` row, the anchor moves, `day-halt-set` alerts, and nothing else is written; only the
  server's reset lifts it. Any other untrusted verdict writes nothing; `day-clock-untrusted` now carries the
  verdict. The settings and jump steps still ask only `trusted()`.
- Rule 6: `RESTRICTED_FILES['app/time-guard.ts']` (app/engine.ts only, types everywhere), and a typed rule
  (`timeGuardProblems`): outside app/time-guard.ts, no assertion to a type that carries the brand or is a
  `TimeGuard` (an alias, an intersection or a union member counts), no object literal that is one by its own
  type or its contextual type (under an assertion too), no class whose instances are one. `VERDICT_ACTIONS`
  stays in app/time-guard.ts, so only the engine reads it at runtime.

Conditions for later steps (noted here, not reviewed yet):
- Phase 3 (the loop and the breakers): call `chainTime` at P0 every 5 minutes and give each reading to
  `engine.time.note`; count 'failed' by `FAILURE_RULES`; the breaker source reports CLOCK while the verdict's
  action is entries-off (today a buy is refused within 30 s anyway, because an untrusted clock writes no
  observation, app/snapshot.ts); the loop's own clock is the guarded one.
- Phase 7 (cli/): the engine and the read client get the same `systemWall` and `systemMono`; the stream is
  made before the read client and handed to it.
- (On Windows probably not so: VERIFIED_FACTS s.20, PHASE3_DESIGN s.24.18.) Before Phase 7, for the owner: a computer that sleeps (the owner's PC, D4 (11)) wakes with its wall clock
  ahead of its monotonic clock by the sleep's length, which is a halt here that only the owner lifts. On the
  VPS this does not happen. To decide with the Phase 7 setup guide (for example: after a long gap the bot
  starts again instead, its boot checks and the first reading deciding).

Tests: TEST_PLAN.md s.3, "Done in step 7g". Planted bugs: 7g-1 (scratchpad `mut/run51.py`) 56, 56 caught;
7g-2 (`mut/run52.py`) 58, 56 caught on the first run (trusted() was tested at two verdicts only, and no
canary needed a union member; both added, `mut/run52b.py` 2, 2 caught). Along the way three redundant pieces
were removed (the ahead streak's reset, which the once-a-minute limit already makes unneeded; an apiVersion
note on a read that has none; the engine's own clock checks, which the guard already makes). Coverage: every
line and branch of time.ts, expiry.ts, client.ts, ws.ts, rpc.ts, decode.ts, time-guard.ts, day-tx.ts,
slots.ts and engine.ts.

## 27. Review AB (7g): the fixes, and the conditions for later steps

Review AB (REVIEWS.md AB), of 7g at 535606f, by fresh reviewers given the diff from 7b4f28f and the open
conditions: risk-guardian APPROVED WITH NOTES; security-auditor APPROVED WITH NOTES. Both found the same
MEDIUM problem: a lagging or not-yet-anchored node can trip the 60 s chain-skew halt, which only the owner
lifts. Nothing blocks; 7g and the fixes below join the working branch. The fixes are re-checked with the
next step.

Fixed now (the review AB fix):
- Risk 1 and security 1, first half (MEDIUM): chainTime gives no reading while the feed knows no slot
  ('unjudged', asking nothing, before and after the finalized read), and none for a finalized slot more than
  `CLOCK_LAG_SLOTS` = 75 below the feed ('lagging', about 30 s, so a block's own age cannot use more than
  half of D16's 60 s); both fire `chain-time-none` and carry no failure. Tests at 75 and 76, and a feed that
  loses its slot between the two reads.
- Risk 2 (LOW): `verdict(now)` reads the raw clock itself and judges that reading; it trusts only a `now`
  within 2 s of it. A stale, foreign or non-number `now` is 'wall-mono-drift' this once and latches nothing,
  so a loop that passes a time read before an `await` can never latch a halt by it. A step seen only by the
  verdict's own reading still counts.
- Risk 4 and security 3 (docs): the wording of s.26 and client.ts's header (an 'ahead' finalized slot is
  reported like any read's; finalizedBlockHeight has no slot to judge).
- Planted bugs (scratchpad `mut/run53.py`): 13, 12 caught on the first run (a step seen only by the
  verdict's own reading had no test; added, `mut/run53b.py` 1, 1 caught).

For the owner (asked 2026-11-29): security 1's second half, two skewed readings from separate reads at least
a minute apart before the chain-skew halt, the first turning entries off. Recommended: yes. ANSWERED
2026-11-29: yes (DECISIONS.md D18); to be built in app/time-guard.ts before Phase 3 wires chainTime. Until
it is built, one reading over 60 s is a halt.

Conditions, each due by the step or phase named:
- Phase 3:
  - Risk 3 (hard, with a test): a buy is refused right after a 'wall-mono-drift' verdict, not only once the
    last observation is 30 s old (the breaker source reports CLOCK from the guard's action).
  - Security 2: rule 6 also flags type predicates and assertion signatures whose target is guard-like, calls
    whose generic return type is filled in as one, a module namespace that is one, and a value of type any
    flowing where a guard or a guarded clock is expected, with a canary each.
  - From s.26: chainTime every 5 minutes at P0 into `engine.time.note`; 'failed' counted by
    `FAILURE_RULES`; the loop's clock the guarded one.
- Phase 7 (the setup guide): risk 5, an owner reset of a clock halt includes a restart (the guard's latch is
  in memory and would set the halt again); a wall step just before a crash is not seen after the restart; a
  PC's sleep is a halt (s.26's note for the owner).
- Before Phase 8 re-signs a transaction: risk 6, `provablyExpired` never on one node's finalized height
  alone: the signature's status is checked too, and the height is read from more than one node.
- Noted (security 4 and 5): a wild HTTP node's 'ahead' slot can let the feed adopt a jumping stream up to
  150 slots above an honest one (the feed's two-channel limit; tokens expire early) and can force a recycle
  once a minute, so flapping can hold entries off; `recycle()` throws only if its injected clocks or timers
  do, and the read client catches it.

## 28. D18: a chain skew halts only when a second reading confirms it (design, written before the code)

Status: DESIGN, then built tests first on the unreviewed branch (the "as built" notes follow below once
the code exists). Decision D18 (2026-11-29) amends D16's response to one reading against block time;
D16's thresholds and the wall-against-monotonic rules are unchanged.

The rules, in app/time-guard.ts only (nothing else changes shape):
- A good reading (wall time within 60 s of the block time, either way) is what it was: the fresh reading
  for the 10-minute stale rule, and the new anchor of the wall-against-monotonic drift. As first built it
  also cleared a held suspicion; review AC (risk 1) showed that this went beyond D18's words and let a
  clock that flips between skewed and good readings run on, so it no longer does (s.29): a suspicion
  lasts its 30 minutes, good readings or not.
- A skewed reading (more than 60 s apart, either way) with no suspicion held becomes the suspicion: its
  monotonic time and its slot are kept, and the verdict is the new 'chain-suspect', entries off. It is
  not a good reading: the 10-minute stale rule keeps running from the last good one (so it "still
  applies"), and it does not re-anchor the drift; the drift up to it is still judged, as for any reading.
- A skewed reading while a suspicion is held is the chain-skew halt (latched, owner-only, as before) when
  it is at least 60 s (monotonic, `chainConfirmGapMs`) after the suspicion AND of a later slot (a
  separate read of a different block). Otherwise nothing changes: the suspicion keeps its first time and
  slot, so a reading too soon, or of the same or an older block, neither confirms nor moves it. The
  second need not be skewed the same way as the first (the stricter reading of D18: with no wall step,
  which the drift check catches, opposite skews mean erratic answers, and the owner should look).
- No reading of any kind ('none': failed, null-time, not-readable, implausible, unjudged, lagging)
  neither ends nor confirms a suspicion. As first built a suspicion had no expiry; after review AC (s.29)
  it lasts 30 minutes (monotonic, `chainSuspectForMs`) from the skewed reading that started it: entries
  stay off for those 30 minutes, a second skewed reading in them (at least 60 s after the first, of a later
  slot) is the halt, and after them a skewed reading starts a new suspicion. Example: if the chain itself
  stalls, the finalized block and its time stand still while our clock moves on, so readings turn skewed;
  they share one slot, so they never confirm a halt, and entries stay off until the chain moves again, the
  suspicion's 30 minutes are over and a fresh good reading has come.
- Order: a reading older (monotonic) than the newest usable one noted, good or skewed, is ignored; one at
  the same monotonic moment counts (two providers read at once). A reading counts as usable only with a
  valid slot (core/solana.ts's bounds), read field by field as before.
- Verdict order: a latched halt; then 'wall-mono-drift' (a drifting clock, or a `now` that is not this
  clock's fresh reading); then 'chain-suspect'; then 'no-reading'; then 'stale-reading'; then 'trusted'.
  `VERDICT_ACTIONS['chain-suspect']` is 'entries-off'; `CLOCK_HALTS` is unchanged. The day observation
  writes nothing on it and alerts `day-clock-untrusted` with the verdict, as for every entries-off verdict.
- Rules: `TIME_GUARD_RULES.chainConfirmGapMs` = 60_000 (D18's "at least a minute"); `chainSuspectForMs` =
  1_800_000 (review AC; pending the owner's answer, s.29); `chainSkewMs` stays 60_000 for both readings.

What "separate" protects against (review AC, security 1): a separate read, never a separate source. One
wrong answer can no longer cause the halt, but a source that stays wrong (a provider whose stream lags
with it, so the 'lagging' filter passes, or a hostile single provider that answers a later slot each
time) still gives the owner-only halt after two answers a minute apart, about 10 minutes at Phase 3's one
reading every 5 minutes. That fails closed and is no worse than D16's one answer. Phase 3 takes the
confirming reading from a second provider once one is wired.

What this does not change: the client's filters before a reading exists (review AB: 'unjudged', 'lagging'
within 75 slots); the wall-against-monotonic drift and its halt; exits, which never consult the guard; a
halt's latch until a restart and the owner's reset.

As built (tests first; UNREVIEWED, on the unreviewed branch): as designed above, in app/time-guard.ts
only (`TimeVerdict` and `VERDICT_ACTIONS` gain 'chain-suspect', `TIME_GUARD_RULES` gains
`chainConfirmGapMs`; the reading's slot is read through core/solana.ts's `slot`, a reading without one is
no reading). The guard keeps the last good reading, the suspicion, and the monotonic time of the newest
usable reading for the order rule. No other file changes in src/: app/day-tx.ts already writes nothing
and alerts `day-clock-untrusted` with the verdict for any untrusted verdict that is not one of the two
halts. The tests changed where one skewed reading used to be the halt (the guard's, and the engine's,
which now notes two readings a minute apart). Planted bugs (scratchpad `mut/run54.py`, a new runner
`mut/mutate.py`): 34, 32 caught; the 2 left cannot change any result: the gap measured with `Math.abs`
(the order rule already makes a later reading's monotonic time no smaller than the suspicion's), and a
skewed reading kept as the fresh one for the stale rule (while a suspicion is held the verdict is
'chain-suspect' whatever the stale rule says, and only a good reading, itself the fresh one, ended it; with
s.29's 30 minutes this one is no longer equivalent, and a test now catches it). Tests: TEST_PLAN.md s.3,
"Done for D18".

## 29. Review AC (D18 and the review AB fix re-check): the fix, and the conditions for later steps

Review AC (REVIEWS.md AC), of D18 at cfed8e3 and of the review AB fix (458ff30), by fresh reviewers given
the diffs and the open conditions: risk-guardian APPROVED WITH NOTES; security-auditor APPROVED WITH NOTES;
both CONFIRMED the review AB fix. Nothing blocks.

Fixed now (on the unreviewed branch, tests first, c9cef99; re-check: both reviewers CONFIRMED, with the
new notes below):
- Risk 1 (MEDIUM): "a good reading clears the suspicion" was Claude's choice, not the owner's, and went
  beyond D18's words. With a wall clock about 75 to 100 s slow, a reading's skew is the block's age (about
  13 to 40 s, the client takes a finalized slot up to 75 slots below the feed) minus the clock's error, so
  readings flip between skewed and good; with the clearing rule no two skewed ones came in a row, and
  entries came back after each good reading on a clock already seen more than 60 s off. Now a suspicion
  lasts 30 minutes (monotonic) from its first skewed reading, good readings or not: entries stay off for
  them, and any second skewed reading in them, at least 60 s after the first and of a later slot, is the
  halt. After the 30 minutes a skewed reading starts a new suspicion, and entries come back only once the
  last good reading is fresh (the 10-minute stale rule). This also answers security 2 (no expiry: two
  unrelated readings hours apart confirmed each other). The 30 minutes are Claude's recommendation (the
  risk reviewer's example window; six readings at Phase 3's 5-minute rate), asked of the owner on
  2026-11-29; until the owner answers, the stricter 30 minutes stand.
- Risk 5 and security 6 (NOTE): a test with hand-picked slots (a reading too soon of a much later slot
  leaves the suspicion's slot as it was; `mut/run54b.py` 1, 1 caught) and a test that a late skewed
  reading older than the newest good one starts nothing.
- Security 1 (LOW, the doc line, due now): s.28 says what "separate" protects against.
- Planted bugs for the fix (scratchpad `mut/run55.py`, the whole D18 logic again): 41, 38 caught on the
  first run; two were caught after two tests were added (the 30 minutes measured on the monotonic clock;
  two readings at the same monotonic moment both count; `mut/run55b.py` 2, 2 caught); the 1 left, the gap
  measured with `Math.abs`, cannot change any result (s.28's reason).

Conditions, each due by the step named:
- Phase 3:
  - Security 1 and risk 2 (LOW): take the confirming reading from a second provider once one is wired
    (the re-check's security 1: the first and the confirming skewed readings must come from different
    providers, since good readings no longer clear a suspicion and an honest provider cannot outvote a bad
    one), or check the feed's tip against the slot rate; until then the setup guide tells the owner plainly that a
    server that stays behind (its stream and its finalized slot both behind) can still halt the bot after
    two readings, about 10 minutes.
  - Security 3 (LOW) and risk 3 (NOTE): a suspicion keeps its first slot, which can be up to 150 above the
    feed (chainTime accepts a finalized slot up to the 'ahead' limit; so again since P299, when the feed takes it), so a real halt can wait for the
    honest finalized slot to pass it (about 2 minutes; with a feed wrongly anchored far ahead at a cold
    start, until the 30 minutes end and a new suspicion starts). Preferred fix with security 4: chainTime
    treats a finalized slot above the feed as no reading.
- With the owner's answer on the 30 minutes: the re-check's risk 1 (NOTE), two skewed readings more than 30
  minutes apart never confirm each other, so a clock wrong only now and then gets short buy windows and
  never a halt (told to the owner with the question).
- Phase 7 (the setup guide's clock notes): the re-check's security 2 (NOTE), the cost of the 30 minutes:
  one glitch from an honest but flaky node stops entries for 30 minutes (at cfed8e3, about 5), and two
  among the about six readings in 30 minutes halt the bot, good readings between or not; risk 4, during a long suspicion (a stalled chain) good readings
  still re-anchor the drift, but with no good reading at all for hours the anchor is never renewed, so NTP
  slewing could build toward the 10 s wall-against-monotonic halt; the same as an outage with no readings
  today, with entries off anyway.

## 30. Step 7h after U7 (design, written before the code)

Architect, 2026-11-29. Design only, no code. Facts: VERIFIED_FACTS s.9 and s.10 (`docs/research/phase2-chain-7h.md`).
U7 is settled, except a successful simulation live (U15 below). No owner decision is needed (s.30.8).

### 30.1 Placement

Decision: 7h stays in Phase 2: the read-only methods, builders, strict decoders and the logs subscription, with
fake-transport tests and no consumers. Why: U7 fixed the shapes, so the decoders can be exact now; it is all network
access (D14's full review), and reviewing it apart from Phase 3's safety and signal logic keeps both reviews small;
review AA's 7h conditions (risk 4, 5) are in ws.ts; no method holds a strategy choice. Cost: a result type that misses
a consumer's need changes in Phase 3, with its own review; the types return what ARCHITECTURE's consumers name.

Phase 2 is done when 7h-1 to 7h-4 (s.30.6) are built tests first, approved by both reviewers with planted bugs and
joined, with review AA's risk 4 and 5 closed and TEST_PLAN s.3 and STATUS updated; the rest of Phase 2 is already
reviewed and joined. Conditions set for Phase 3 or later (s.17 to s.30) carry over and block nothing here.
Correction, 2026-11-29: this ends step 7, not Phase 2. The brief's Phase 2 (BUILD_PROMPT s.15) also holds
execution in simulate-only mode, the paper engine, basic Telegram and logging; D20 puts them first, as step 8
(ENGINE_DESIGN.md), before Phase 3 (PHASE3_DESIGN.md).

### 30.2 Types (every field readonly, every object frozen)

```ts
// ---- chain/decode.ts (7h); core/encode.ts gains base58Upto(text, maxBytes): canonical base58, variable length
export type TxError = { kind: 'unit'; name: string }               // "InvalidAccountForFee"; name /^[A-Z][A-Za-z0-9]{0,63}$/
  | { kind: 'instruction'; index: number; custom: number | null; name: string | null } // InstructionError [u8, e]
  | { kind: 'other'; name: string };   // any other one-key object (the enum is non_exhaustive); its value unread
export interface TokenBalance { accountIndex: number; mint: Address; amount: TokenUnits; decimals: number;
  owner: Address | null; programId: Address | null }  // amount from uiTokenAmount.amount; uiAmount never returned
export interface SigEntry { signature: Signature; slot: Slot; err: TxError | null; hasMemo: boolean;
  blockTimeSec: number | null; status: 'confirmed' | 'finalized'; txIndex: number }
export interface InnerSet { index: number; instructions: readonly { programIdIndex: number;
  accounts: readonly number[]; data: Uint8Array; stackHeight: number | null }[] }
type Balances = { pre: readonly Lamports[]; post: readonly Lamports[] };           // equal lengths
type TokenBalances = { pre: readonly TokenBalance[] | null; post: readonly TokenBalance[] | null };
type ReturnData = { programId: Address; data: Uint8Array } | null;
export interface TxMeta { err: TxError | null; fee: Lamports; balances: Balances; tokens: TokenBalances;
  logs: readonly string[] | null; inner: readonly InnerSet[] | null; computeUnits: bigint | null;
  loaded: { writable: readonly Address[]; readonly: readonly Address[] }; costUnits: bigint | null; returnData: ReturnData }
export type TxLookup = { found: false }        // the node said null: "unknown, ask later", never "did not land"
  | { found: true; slot: Slot; version: 'legacy' | 0 | 1; bytes: Uint8Array; txIndex: number | null;
      blockTimeSec: number | null; meta: TxMeta };
export interface SimResult { err: TxError | null; executed: boolean; logs: readonly string[]; unitsConsumed: bigint;
  fee: Lamports | null; balances: Balances | null; tokens: TokenBalances; returnData: ReturnData }
export interface Memcmp { offset: number; bytes: Uint8Array }                     // 1..128 bytes
export interface ProgramQuery { program: Address; dataSize: number; slice: { offset: number; length: number };
  memcmp: readonly [Memcmp] | readonly [Memcmp, Memcmp] | readonly [Memcmp, Memcmp, Memcmp] } // 4 filters at most
export interface KeyedAccount { pubkey: Address; account: Account }               // Account as s.3

// ---- chain/client.ts: ReadClient gains (still no send, no sign, no generic rpc)
signatures(a: Address, q: { limit: number /* 1..1,000 (100 until step 3h-0, D24) */; before?: Signature; until?: Signature }, o: CallOpts):
  Promise<ChainResult<readonly SigEntry[]>>;
transaction(s: Signature, o: CallOpts): Promise<ChainResult<TxLookup>>;
simulate(tx: Uint8Array, o: CallOpts): Promise<ChainResult<SimResult>>;   // legacy or v0, all-zero signatures
programAccounts(q: ProgramQuery, o: CallOpts & { priority: 'P1' | 'P2' | 'P3' | 'P4' }):
  Promise<ChainResult<readonly KeyedAccount[]>>;

// ---- chain/ws.ts: createStreamClient gains `logs?: readonly Address[]` (0..2, one logsSubscribe each);
// StreamClient gains drainLogs(max: number): readonly LogsNote[]
export interface LogsNote { sub: number; generation: number; slot: Slot; signature: Signature;
  err: TxError | null; logs: readonly string[] }
```

### 30.3 Per method

| Method | Sent (written by the builder; the caller passes values only) | Cap / P0 / timeout / bytes | Slot feed |
|---|---|---|---|
| getSignaturesForAddress | `[address, {commitment: 'confirmed', limit, minContextSlot, before?, until?}]`; `limit` 1..1,000, always sent (100 at most until step 3h-0, D24; 1,000 is also the node's default); never `withContext` (ignored) | 3 / 2 / 5 s / 256 KiB | nothing |
| getTransaction | `[signature, {commitment: 'confirmed', encoding: 'base64', maxSupportedTransactionVersion: 1}]`; no `minContextSlot` (s.30.4b) | 3 / 2 / 5 s / 256 KiB | nothing |
| simulateTransaction | `[base64, {encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true, innerInstructions: false, minContextSlot}]`; never `accounts` (unbounded answers) | 4 / 2 / 5 s / 256 KiB | judged, reported |
| getProgramAccounts | `[program, {commitment: 'confirmed', encoding: 'base64', filters: [{dataSize}, {memcmp: {offset, bytes: <base64>, encoding: 'base64'}} x 1..3], dataSlice, withContext: true, minContextSlot}]` | 4 / 0 / 15 s / 2 MiB; P1 at most | judged, reported |
| getMinimumBalanceForRentExemption (built in 7e) | `[bytes, {commitment: 'confirmed'}]` (U7: accepted; nothing else is), bytes 0..10,485,760 | 1 / 1 / 5 s / 1 KiB; P0 only | nothing |

Common rules:
- METHOD_TABLE is unchanged (pinned): the header limits (10, 10, 150, 10) are above every cap. In paper the first two
  have no P0 caller (Phase 8's own trades), so P3 audits get 1 per 10 s, enough for ARCHITECTURE s.6 (3 calls in 2
  min; 1 in 30 s). Simulate: P0 only for the re-probe of a held position (an exit's retry waits on it, ARCH s.12),
  P1 for a buy's checks. No JSON-RPC batches (how they count is UNVERIFIED).
- Every local refusal (counts, sizes, filters, signatures) comes before `acquire`, as `our-bug`, never sent.
- "Judged, reported": as getMultipleAccounts (s.24, s.26): below the minContextSlot sent `went-back`, over 150 behind
  `stale`, over 150 ahead 'ahead' (reported, never used), else reported on 'http' and the mark raised to min(slot,
  feed). "Nothing": no context, so no report and no mark; a transaction's slot is not a reading of the tip. A
  transaction slot more than 150 above a known feed slot is still refused as 'ahead' (`chain-stale`), unreported.
- Errors: s.4's table and FAILURE_RULES unchanged: -32600, -32602 our-bug, never retried (BUG); -32016, -32005
  node-behind (DATA_STALE); -32011, -32019 not-readable; the rest (-32010, -32012, -32020, -32603) `rpc` (RPC_ERRORS).
  A failed transaction or simulation is a success carrying `err`, never a failure. getSignaturesForAddress also gives
  node blockstore errors as -32602, which latch BUG until a restart: fail closed, accepted, counted in the soak.
- Shapes: small fixed objects exact; meta and the simulation value field by field, other keys ignored (R7). u64 to
  bigint, u8/u32 in range to number, block times i64 in 0..2^53 - 1 to number; a float or `1e3` there is `shape`.
- TxError (shared): a string is `unit`; `{InstructionError: [u8, string | {Custom: u32}]}` is `instruction` (the old
  `{BorshIoError: ...}` reads as that name); any other one-key object is `other`, named by its key (the snake_case
  `account_index` variants, unknown ones). Anything else is `shape`. Any non-null `err`, known or not, is a failure.
- TokenBalance: exactly `{accountIndex, mint, uiTokenAmount, owner?, programId?}`; `amount` canonical digits (no
  leading zero, at most 2^64 - 1), `decimals` u8; `uiAmount` (a float) and `uiAmountString` checked, never returned.
- No address, memo or log line goes into an event or a failure; `assertNoSecrets` plus an address scan on every event.

Decoders, method by method:
- getSignaturesForAddress: 0..`limit` entries (more is `count`), each exactly the 7 keys: `signature` base58 of 64
  bytes; `slot`; `err` TxError or null; `memo` null or at most 8,192 characters, returned only as `hasMemo` (its text
  can carry anything; nothing needs it); `blockTime` or null; `confirmationStatus` 'confirmed' or 'finalized' only;
  `transactionIndex` u32, required (every version seen is 4.0 or later). Slots never rise down the list and
  signatures are distinct, else `shape` (paging with `before` relies on the order).
- getTransaction: `null` is `{found: false}`, an ok result: consumers ask again at their next tick and never read it
  as "did not land" (a double buy in Phase 8). Else exactly `{slot, transaction, meta, blockTime, version,
  transactionIndex?}`; `transaction` exactly `[base64, "base64"]`, 1..4,096 bytes; `version` 'legacy', 0 or 1, and 1
  exactly when the first byte is 0x81 (legacy and v0 start below 0x80); `meta` null is `shape`. meta: the 11 keys
  always present required (`status` agrees with `err`); `returnData`, `computeUnitsConsumed`, `costUnits` absent or
  set, never null; balances 1..256; inner instructions exact, `data` through `base58Upto`; `rewards` never returned.
- simulateTransaction: context exact; the 14 value keys required, others ignored; `accounts` and `innerInstructions`
  must be null (we ask for neither); `replacementBlockhash` checked, never returned. `executed` is false when `fee` is
  null, or `unitsConsumed` is 0 with no logs (the live InvalidAccountForFee answer): such a run proves nothing.
  Local check before acquire: 1..1,232 bytes; the first byte is the signature count n, 1..127 (so v1, 0x81, is
  refused: its signature layout is not recorded, so its zeroes cannot be checked); the n x 64 signature bytes all
  zero (R10); the message legacy or starting with exactly 0x80 (v0), its header's signer count equal to n.
- getProgramAccounts: context exact; `value` exact `{pubkey, account}` items, the account as getMultipleAccounts'.
  Each must match the query (owner = `program`, `space` = `dataSize`, data the slice's length, pubkeys distinct): a
  node that ignored a filter is `shape`.

### 30.4 The research surprises

(a) Alpenglow. Nothing is loosened, so no owner question.
- Commitment (s.5, R6): no change in 7h. `confirmed` is now the same block as `finalized`, so R6's reason still
  holds, and every version seen accepts it. The danger is its planned removal: every read would then most likely get
  -32602 (UNVERIFIED), our-bug, the BUG latch with an alert, and no reads for exits until a code fix. Condition, its
  own reviewed step before Phase 7's soak: move the one constant and the logs commitment to `finalized`, with a test
  on the real feed that finalized 'http' slots and the stream still agree. Not in 7h: "the same at every moment" is
  one sample (MEDIUM) and the move touches reviewed slot logic. If finalization lags, the 150-slot rule refuses it.
- The minContextSlot mark: unchanged (min(mark, feed), sent where the method honours it).
- CLOCK_LAG_SLOTS = 75: unchanged. An honest finalized slot is now within a few slots of the feed, so 75 only filters
  lagging nodes and a block's age uses far less of D16's 60 s than s.27 assumed (fewer false 'chain-suspect').
  Tightening would only remove readings without data; revisit with Phase 7's counts.
- 7g's finalized reads (chainTime, finalizedBlockHeight, provablyExpired): unchanged. A finalized block carries a
  certificate, so "no block past lastValid can become final" holds; expiry is only proven sooner (review AB risk 6
  stands for Phase 8). U17: getBlockTime near the tip may give -32004 more often; each is no reading, never a skew.

(b) Mixed agave versions.
- `chain-api-version` fires on the first sight of each version, at most 8 per process, no longer on every change,
  which flaps on a mixed pool (review Z security 2, met at the source). Information only; it gates nothing.
- A parameter goes into a builder only if every version seen (4.3.0-beta.2 to 4.4.2) reads it the same way: nodes
  ignore unknown keys, so a guard an older node drops is no guard. So getTransaction sends no `minContextSlot` (4.4
  only); simulate sends no `innerInstructionsEncoding` (4.5); nothing relies on 4.4's base58 refusal (base64 only).
  A test pins each builder's exact key set.
- Keys are read by name (the envoy pool's order differs); `application/json` without charset is accepted (s.4).

(c) getProgramAccounts filters. s.5's "dataSize + 1..4 memcmp" allowed 5; the node refuses more than 4. Now `dataSize`
plus 1 to 3 memcmp, by type (the tuple) and at runtime; at least one memcmp of 32 bytes or more (an address), so every
query is narrow by construction; each 1..128 bytes, within `dataSize`, and the slice too. For Phase 3's holder lists:
Token-2022 ATAs are 170 bytes and plain accounts 165 (s.3), extensions give other sizes, and a query has one
`dataSize`. So safety reads each size, and the balances found must add up to the mint's supply exactly, else no
holder verdict (reject): a holder in an odd-sized account cannot hide. A trade between the reads rejects too.

(d) The sell probe without a key. It can be done; the design is Phase 3's (safety/), the method is 7h's:

```mermaid
sequenceDiagram
  participant S as safety/ (Phase 3)
  participant RC as ReadClient
  S->>RC: programAccounts(token program, dataSize, memcmp mint at 0, slice mint + owner + amount (0..72, s.33), P1)
  RC-->>S: holder token accounts (held in memory only)
  S->>S: drop pools, curve, creator, top-10, launch-slot buyers; pick one at random (unitInterval)
  S->>RC: accounts([holder wallet, holder token account], P1)
  RC-->>S: wallet System-owned, space 0, lamports above the 0-byte rent plus fees; amount >= planned
  S->>S: build an unsigned v0 sell, payer = seller = the holder, 64 zero bytes per signature
  S->>RC: simulate(bytes, P1)  [sigVerify false, replaceRecentBlockhash true]
  RC-->>S: SimResult
  S->>S: pass only as s.33 says (err null, executed, the seller's token and SOL changes as quoted); next holder (at most 3) or reject
  S->>S: forget the address; log the mint, counts and the outcome code only
```

- The holder's own wallet pays the simulated fee and signs nothing: no key, no signing, no wallet made, nothing of
  the owner's. This is decision 2 (D4) as approved; the payer was the open point, and the holder is it.
- D13: the address lives in memory for one probe; never stored, logged, alerted, in an event, a failure, the AI
  review or a fixture; request texts are never logged (s.9). Nobody's history is looked up (D1).
- An `instruction` error rejects the token at once. Any other error, or `executed` false, is inconclusive (a payer
  the node refused): the next holder. No passing probe is a reject. A held position's re-probe uses this path at P0
  (s.33: only an `instruction` error ever changes a held position; nothing here delays its exit).
  The probe's sell builder comes with Phase 3 (venues/). Blind spots: THREAT_MODEL s.6, accepted in D4.

### 30.5 The logs subscription (chain/ws.ts)

- After slotSubscribe's ack, one `{"jsonrpc":"2.0","id":k,"method":"logsSubscribe","params":[{"mentions":[addr]},
  {"commitment":"confirmed"}]}` per address (at most 2, so 3 subscriptions on the one connection, ARCH s.6), acks
  mapped per generation. An error answer, or a request of 4,000 bytes or more (review AA risk 4), turns only that
  one off (`chain-ws-sub-refused`); slotSubscribe and the stream stay.
- Notifications exact: `{jsonrpc, method: 'logsNotification', params: {result: {context: {slot}, value: {signature,
  err, logs}}, subscription}}`, into a queue of at most 5,000 (beyond: dropped and counted). They never feed the
  watchdog or the slot feed (a transaction's slot, not the tip).
- When `chargeStream` says the shared part is over its share, every logs subscription is unsubscribed
  (`chain-ws-logs-shed`; late notifications of those ids dropped silently) until 5 minutes under the share (review
  AA risk 5). Gaps show by `generation` and the counters; crowd flow treats them as incomplete data (Phase 3).
- Review AA security 2 (terminated sockets still open) stays due before Phase 7's soak.

### 30.6 Tests to write first, and the split

Unit tests, fake transports and sockets only, never the network; synthetic fixtures from the recorded shapes and
values (rent 650,240 / 1,488,440 / 1,066,800 included), through the fixture scan.

| Step | Contents and tests (P = planted bugs) | Depends on |
|---|---|---|
| 7h-1 | `base58Upto`; builders and decoders for getSignaturesForAddress and getProgramAccounts; TxError; rent's U7 tests. Tests: `limit` always on the wire, 0 and 101 refused, no `withContext` (P); every entry field missing, extra, mistyped, float, out of range; null status; order and duplicates (P); 0 or 4 memcmp, no 32-byte memcmp, 129 bytes, offsets past `dataSize` refused by type (`@ts-expect-error`) and at runtime (P); answers with another owner, another `space` or a short slice refused (P); each TxError form, an unknown name, `account_index`, a two-key object; rent at 10,485,760 sent, +1 refused locally (P) | - |
| 7h-2 | builders and decoders for getTransaction and simulateTransaction; TokenBalance; inner instructions; the local transaction check. Tests: version 1 and base64 always, no `minContextSlot` (P); null is `{found: false}`, not a failure (P); meta's required keys, optional ones absent vs null; token amounts `01`, 21 digits, 2^64, `1e3` refused, `uiAmount` never returned (P); version against the first byte (P); `accounts` never sent, `innerInstructions: false` (P); one non-zero byte in any signature, a count unequal to the header, 0x81, 1,233 bytes refused before acquire with the budget untouched (P); `executed` false on the live error shape (P) | 7h-1 |
| 7h-3 | chain/client.ts: the four methods; the apiVersion set. Tests: priority, feature, headers and bytes reach the governor; settle in `finally`; simulate and getProgramAccounts judged and reported, the other two never reported and never moving the mark (P); 'ahead' transaction slots refused (P); min(mark, feed) sent; alternating versions give one event each, a ninth none (P); P0 refused for getProgramAccounts by type and governor; no address in any event; the no-send type test extended | 7h-1, 7h-2 |
| 7h-4 | chain/ws.ts: logs subscriptions. Tests: sent after the slot ack, one address each, at most 2; a refused one leaves the stream live (P); exact notification decoder; queue at 5,000 (P); a 4,000-byte logs request dropped, slot kept (P); over-share shedding, silent late ids, return after 5 minutes (P); logs never feed the watchdog or the feed (P); resubscribe on reconnect; the stream property test with logs | 7h-1 |

Property tests: the decoder mutation test over every new fixture; random single-bit flips in a zero-signature
transaction are always refused locally. Each sub-step is its own commit and planted-bug run; both reviewers (D14),
7h-1 with 7h-2 and 7h-3 with 7h-4 in one round each, as review Y did for 7b to 7d.

### 30.7 Failure modes (7h)

| What fails | Detected by | What the bot does |
|---|---|---|
| getTransaction null (not found, not yet, or long-term storage failed) | `{found: false}` | unknown: ask at the next tick; never "did not land"; not an error |
| A memo, log or transaction answer bigger than its cap | decoded-byte counter | `too-large`, RPC_ERRORS; that read only, nothing partial |
| A node ignores a filter; holders in odd-sized accounts | owner, `space`, slice per account; supply against the sum found (Phase 3) | `shape`, `chain-shape`; no holder verdict: reject |
| A probe payer the node refuses, or a run that never executed | non-instruction `err`, `executed` false | inconclusive; next holder (at most 3); none passed: reject |
| A sell that fails in the program | `instruction` err | reject at once (honeypot or tax) |
| The simulation's success shape differs from source (U15) | strict decoder | `shape`; no probe, so every buy is rejected until a fix; alert |
| A signed or v1 transaction handed to simulate | local check before acquire | `our-bug`, never sent, BUG latch |
| `confirmed` removed by a release (U16) | most likely -32602 on every read | our-bug, BUG latch, alert; exits without reads until the switch to `finalized` |
| A node's blockstore error on getSignaturesForAddress | -32602 | our-bug, BUG latch until a restart (fail closed, counted in the soak) |
| Out-of-order or duplicate signatures | decoder | `shape`; paging stops |
| Logs flood, or stream bytes over the shared share | queue 5,000; `chargeStream` | drop and count; logs shed for 5 min; crowd flow incomplete (Phase 3) |
| The node refuses a logs subscription | error answer to its request | that subscription off, event; the slot stream stays live |

### 30.8 Lines to change, UNVERIFIED, owner questions

Earlier lines now wrong or settled (line numbers of this file as of this section): s.5 line 250, getProgramAccounts
"filters (dataSize + 1..4 memcmp)" becomes "dataSize + 1..3 memcmp"; line 249, simulateTransaction, add
`innerInstructions: false`, legacy or v0 only, at most 1,232 bytes; line 246, rent "(shape U7)" is settled; line 272,
"at least one `memcmp`" adds "at most 3, one of 32 bytes or more"; s.8 lines 377-378, "a different one fires
`chain-api-version` (info, once per change)" becomes "first sight of each version, at most 8", and s.22 line 847
likewise; s.12 line 471, U7 settled 2026-11-29 except U15; s.13 line 497 and s.14 line 526, see
s.30.6. ARCHITECTURE s.6 line 373, simulateTransaction "40" (the header limit is 150; cap 4 unchanged); ARCHITECTURE
s.5 lines 354-359, add "the holder's wallet is the fee payer; it must be System-owned and funded".

New UNVERIFIED: U15 the success shape of simulateTransaction live (settled by Phase 3's first holder probe, run by the
researcher in the scratchpad, only the redacted shape recorded; until then the strict decoder fails closed); U16
which release removes `confirmed` (watch agave release notes; the switch condition above); U17 getBlockTime's
-32004 rate on fresh finalized slots under Alpenglow (soak).

Owner questions: none. Nothing here loosens a rule; (d) follows decision 2 as approved. One trade-off to know, not
to decide: until the first real probe shows the simulation's success shape, a mismatch would stop every paper buy
until a small fix; it never buys on a misread answer.

## 31. As built in step 7h-1 (the signatures and program-accounts reads, TxError, base58Upto), and what changed

Status: UNREVIEWED, on the unreviewed branch; reviewed with 7h-2 in one round (s.30.6).

Built, tests first: core/encode.ts `base58Upto` (0 to N bytes, N up to 4,096; every text in the alphabet is
canonical, so only the alphabet and the bound are checked, the length before decoding); chain/rpc.ts
`MAX_SIGNATURES` (100; 1,000 since step 3h-0, D24), `MEMCMP_MAX_BYTES` (128), `Memcmp`, `ProgramQuery` (the memcmp a 1-to-3 tuple),
`SignaturesQuery`, `checkProgramQuery`, `calls.signatures` and `calls.programAccounts`; chain/decode.ts
`TxError`, `SigEntry`, `KeyedAccount`, `decodeTxError`, `decodeSignatures` and `decodeProgramAccounts`.

Differences from s.30:
- `checkProgramQuery` is exported from chain/rpc.ts (the builder and the decoder check one query the same
  way). It reads each field once and returns a frozen copy, the memcmp bytes copied, so a value that
  changes between reads (an accessor) or a caller's array changed later cannot get past the check; the
  builder and the decoder use only the copy. A plain array of numbers is not bytes.
- The decoder also checks the memcmp bytes wherever the slice can see them (the overlap of the slice and
  the memcmp): a node that ignored a memcmp filter is `shape`, not only one that ignored the owner, size or
  slice. Where the slice cannot see a memcmp, only the owner, size and slice are checked (s.30.3).
- getSignaturesForAddress's builder takes `{limit, before?, until?}` exactly (an extra key, `withContext`
  among them, is a TypeError) and writes `{commitment, limit, minContextSlot, before?, until?}` in that
  order. The decoder takes the limit asked for, and more entries than that are 'count'.
- `decodeTxError` returns a `Decoded<TxError>` ('shape' when it is none of the three forms); a transaction's
  `err: null` is the caller's to read. An `InstructionError` whose inner value is a one-key object other than
  `Custom` reads as that key's name, as s.30.3 says for `BorshIoError`; names are plain identifiers of at most
  64 characters (`/^[A-Z][A-Za-z0-9]{0,63}$/`), so no free text gets through.
- Nothing calls these yet: the client methods are 7h-3's.

Planted bugs (scratchpad `mut/run56.py` to `mut/run58.py`): rpc.ts 37, 33 caught on the first run (two
tests added: a plain array as memcmp bytes, a value that changes between reads; `mut/run56b.py` 2, 2
caught); decode.ts 50, 46 caught on the first run (a test added: an inner error name that is not an
identifier; `mut/run57b.py` 1, 1 caught); encode.ts 9, 9 caught. The 5 left cannot change any result:
exactKeys without its "every required key" half (each required field's own check refuses it missing); the
memcmp count without its lower bound (no memcmp means no 32-byte one, which is refused); a list taken as a
TxError object, and as an InstructionError's inner value (a list's keys are digits, never a name); the
data-length check in decodeProgramAccounts
(readAccount already requires the slice's length once the size equals `dataSize`). Coverage: every line and
branch of encode.ts, rpc.ts and decode.ts. Tests: TEST_PLAN.md s.3, "Done in step 7h-1".

## 32. As built in step 7h-2 (getTransaction, simulateTransaction, the local transaction check), and what changed

Status: UNREVIEWED, on the unreviewed branch; reviewed with 7h-1 in one round (review AD).

Built, tests first: chain/rpc.ts `MAX_SIM_TX_BYTES` (1,232), `calls.transaction` and `calls.simulate` with the
local check (`checkedUnsigned`, not exported: a bad transaction is a TypeError, never sent); chain/decode.ts
`TokenBalance`, `InnerInstruction`, `InnerSet`, `Balances`, `TokenBalances`, `ReturnData`, `TxMeta`,
`TxLookup`, `SimResult`, `decodeTransaction` and `decodeSimulation`.

Differences from s.30:
- The local check copies the bytes first and checks and encodes only the copy. Legacy or v0 is told by the
  message's first byte: below 0x80 it is the legacy header's signer count, exactly 0x80 is v0 (its signer
  count follows); anything else is refused. A count byte of 1 to 127 and the 1,232-byte bound leave room for
  at most 19 signatures, which the check does not need to state.
- `calls.transaction` writes `maxSupportedTransactionVersion: 1` itself (encodeRequest also forces it, 7d).
- getTransaction's version is checked against the bytes the same way: 0x81 first is version 1 (and only 1);
  else the first byte is a signature count of 1 to 127 and the message prefix after the signatures says
  legacy (below 0x80) or 0 (exactly 0x80); a missing message, or a prefix above 0x80, is `shape`.
- `transactionIndex` may be absent (nodes before 4.0); `txIndex` is then null. The outer object is otherwise
  exact (6 keys, or 5 without the index).
- meta: the 11 always-present keys required, other keys ignored (R7). `status` must agree with `err`:
  `{"Ok": null}` when `err` is null, else `{"Err": e}` with `e` the same TxError. The optional `returnData`,
  `computeUnitsConsumed` and `costUnits` are absent or set, never null. Bounds: balances, token balances,
  loaded addresses, inner instructions per set and accounts per instruction at most 256 each (an index is a
  u8); return data at most 1,024 bytes (MAX_RETURN_DATA); inner instruction data at most 4,096 bytes of
  base58 (a longer one makes the transaction unreadable: fails closed, that read only); log lines unbounded
  but inside the method's byte cap. A token balance's `owner` and `programId` are omitted when unknown (null
  is `shape`); `uiAmount` is a number, a bigint or null and `uiAmountString` a string, both checked, never
  returned.
- simulateTransaction: the pre and post balances are both null (no balances) or both lists of equal length
  (1 to 256); one null and one list is `shape`. `replacementBlockhash` is null or exactly `{blockhash,
  lastValidBlockHeight}`, checked, never returned. `executed` is `fee !== null && (unitsConsumed > 0 ||
  logs.length > 0)`.
- Nothing calls them yet: the client methods are 7h-3's.

Planted bugs (scratchpad `mut/run59.py`, `mut/run60.py`): rpc.ts 28, 21 caught on the first run (a test
added: the builder's own version 1; `mut/run59b.py` 1, 1 caught); decode.ts 56, 48 caught on the first run
and one that did not apply (its text was there twice); two tests added (an unknown message prefix claimed as
legacy, a context without apiVersion) and the one re-run with more context: `mut/run60b.py` 3, 3 caught. The
11 left cannot change any result: in the local check, bytes that are not a Uint8Array (base64Of refuses them),
an empty transaction (its count reads as NaN, refused), no copy (the bytes are encoded at once; the copy
guards only a view another thread could change), a count of 128 or 0x81 (no room under 1,232 bytes), `<`
for `<=` before the message (the missing byte names no signer); in the decoders, 21-digit amounts (the u64
bound refuses them), meta's and the simulation value's required keys left open (each missing key fails its
own field's check), empty transaction bytes (no version holds for them), and one null balance list (the
next check refuses it). Coverage: every line and branch of rpc.ts and decode.ts. Tests: TEST_PLAN.md s.3,
"Done in step 7h-2".

## 33. Review AD (the s.30 design, 7h-1 and 7h-2): the fixes, and the conditions for later steps

Review AD (REVIEWS.md AD), of s.30, 7h-1 and 7h-2 at 5bb161c, by fresh reviewers given the diff from c7fd28f and
the open conditions: risk-guardian APPROVED WITH NOTES; security-auditor APPROVED WITH NOTES. Nothing blocks.

Fixed now (on the unreviewed branch, tests first, 9b7d6af; re-check: both reviewers CONFIRMED, with the new
notes below):
- Risk 1 (MEDIUM): a token-balance list may name each account once, and only below the transaction's key
  count when it is known (getTransaction: always; a simulation: when its balances are there); the pre and
  post token lists are both lists or both null. A repeated index or an index past the keys could have made a
  sold or unsold amount read wrongly.
- Risk 2 (MEDIUM): `decodeTransaction(r, asked)` takes the signature asked with: a legacy or v0 transaction
  must carry it as its first signature and be at most 1,232 bytes; anything else is `shape`. A version 1
  transaction is `shape` until its signature layout is recorded (new U18, before Phase 3 reads other people's
  transactions; the bot's own are legacy or v0). Another transaction than the one asked for can no longer be
  read as its outcome.
- Risk 3 (MEDIUM): `checkProgramQuery` requires a memcmp of 32 bytes or more lying wholly inside the slice,
  so the decoder checks every account against it. The sell probe's holder query reads 0..72 (mint, owner,
  amount; 32 bytes more per account than s.30.4d's 32..72), so a token account of another mint is refused.
- Risk 6 (LOW): `decodeSignatures(r, q)` takes the query: an entry equal to its `before` or `until` is
  `shape`, so a repeated page cannot make paging go round.
- Security 1 (MEDIUM): an error's name is one of the 40 TransactionError or 55 InstructionError variant
  names (`TX_ERROR_NAMES`, `IX_ERROR_NAMES`, from the two crates, VERIFIED_FACTS s.10), else `unknown`; an
  unknown unit name is `{kind: 'other', name: 'unknown'}`. A node can no longer plant an address or a message
  in a name.
- Security 2 (LOW): the research note's live slot, block time, transaction indexes and custom codes are now
  placeholders.
- Security 3 (LOW): base58Upto refuses a text longer than the longest base58 of its bound (about 1.366
  characters per byte) before decoding, and a transaction's inner-instruction data may total at most
  `MAX_INNER_TEXT` = 22,400 characters (about 16 KiB), so a hostile answer cannot block the event loop; with
  timing tests.
- Security 4 (LOW): `encodeRequest` checks a simulateTransaction call again, whoever built it: canonical
  base64 of an unsigned legacy or v0 transaction (the same local check) and exactly calls.simulate's config.
- Risk 4 (MEDIUM, the Phase 3 design, written here now): a held position's re-probe changes the position
  only on an `instruction` error (stuck, as ARCHITECTURE says); an inconclusive run, a `shape`, a failed read
  or a probe that cannot be built never changes its state and never delays its exit. A pass needs more than
  `executed`: an `err` of null, the token balances there, exactly one entry at the seller's token-account
  index in each list, its decrease equal to the planned amount, and the seller's SOL change within the quote.
- Security 6 (NOTE, the Phase 3 design, written here now): the whole SimResult and the holder list stay
  inside one probe: they never reach the decision log, the AI review, an event, a failure or the database (an
  exception to "every decision logged with its inputs": the probe logs the mint, counts and its outcome code
  only). Other people's transaction signatures are treated like their addresses (stricter than D13, which
  names addresses). For the owner, one line, no decision needed: the RPC provider sees which holder wallet we
  probe.
- Planted bugs for the fix (scratchpad `mut/run61.py` to `mut/run63.py`): 55, 45 caught on the first run;
  five more after tests were added (the exact inner-data total and the constant pinned, a narrow memcmp outside
  the slice next to a short one inside, a non-canonical base64 that would be canonical without its '=', the
  time to refuse an over-long text; `mut/run61b.py` 2, `mut/run62b.py` 2, `mut/run63b.py` 1, all caught). The 5
  left cannot change any result: a null signatures query (reading its limit throws the same TypeError); a
  version 1 claim let through (the version check refuses 0x81 too); the simulate backstop without its key count
  (each missing key fails its own value check); the base58 bound one character looser, or by log2(56) (only
  slower, never another result: no valid text is that long).

The re-check (both CONFIRMED) found one more, fixed at once (to be re-checked with 7h-3 and 7h-4):
- Security, re-check (LOW): `encodeRequest`'s simulate backstop read each value once to check it, but sent the
  caller's objects, which an accessor could change after the check. Now each value is read once and what is
  sent is built from the checked values (`checkedSimulateParams` returns the params: the checked bytes
  re-encoded and a fresh config). Tests with an accessor on `sigVerify` and on the params' first item. Planted
  bugs (`mut/run64.py`): 5, 4 caught; the 1 left sends the text read once, which is the checked one.

Conditions, each due by the step named:
- 7h-3: risk 5, a builder's TypeError (the local transaction check, a bad query, a bad limit) becomes the
  `our-bug` result with a `chain-our-bug` event and the budget untouched, never a rejected promise, with a test;
  security 5, log lines get a type that no event or log writer accepts (an opaque wrapper, not a branded
  string, which would still pass as a string), or printable ASCII with a cap per line; security 6, the "no
  address in any event" test includes a simulation whose tokens and logs carry the payer's address.
- 7h-4: security 5 for `LogsNote.logs` as well.
- Phase 3: the re-check's risk note, the decode audit skips a v1 transaction (until U18) instead of counting
  its `shape` toward RPC_ERRORS, which would turn entries off; U18, the v1 transaction's signature layout, recorded before other people's transactions are read
  (until then they decode as `shape`, which leaves crowd flow without them); risk 7 and security 6, no
  third-party address or signature from SimResult, TxMeta (logs, inner instructions, loaded addresses) or a
  token balance's owner is stored, logged, alerted or put in the AI review; persisted probe outcomes pass the
  address scan (to be built: `assertNoSecrets` does not flag 32 to 44 base58 characters).

## 34. As built in step 7h-3 (the read client's four 7h methods), and what changed

Status: UNREVIEWED, on the unreviewed branch; reviewed with 7h-4 in one round (review AE), which also
re-checks the review AD re-check fix (d07bf42).

Built, tests first: chain/client.ts `recentSignatures`, `transaction`, `simulate`, `programAccounts`,
`API_VERSION_EVENTS` (8) and the version set; chain/decode.ts `UntrustedText` and `untrustedText` (s.33's
7h-3 condition, security 5).

Differences from s.30:
- getSignaturesForAddress's method is `recentSignatures`, not `signatures`: the no-send type test refuses
  every member whose name starts with "sign", and that guard stays as it is. The builder keeps its name
  (`calls.signatures`).
- `recentSignatures` and `transaction` send no slot judgement: they have no context, so they are never
  reported and never move the mark. `recentSignatures` still sends the mark as its minContextSlot (the node
  honours it). The decoder gets the query that was sent, so a page longer than its limit is 'count' and one
  that repeats its `before` or `until` is `shape`. A transaction more than 150 slots above a known feed slot
  is refused `ahead` with `chain-stale` and is not reported (exactly 150 passes; no feed slot, nothing to
  judge against). `transaction` decodes for the signature asked with (review AD, risk 2).
- `simulate` and `programAccounts` are judged and reported as getMultipleAccounts is (went-back, stale,
  ahead, the mark raised to min(slot, feed)). `programAccounts` takes P1 to P4 by type; at P0 the governor
  refuses it (`denied`, 'refused-method'), and nothing is sent.
- A builder's TypeError (a signed transaction, a query that is not narrow, a bad limit or signature) is
  `{kind: 'our-bug', code: 0}` with one `chain-our-bug` event, before the budget is asked; code 0 means
  "refused here, never sent". Any other error a builder throws reaches the caller: it is not ours to hide.
- apiVersion: the first version seen is kept silently, each later version seen for the first time fires one
  event, at most 8 in a process; after that no event and the set grows no further. A version seen before
  fires nothing, so a mixed pool (4.4.2, 4.3.0-beta.2) no longer flaps.
- Log lines (TxMeta.logs, SimResult.logs) are `UntrustedText`: a frozen object whose only key is a
  module-private symbol, so it is no string, no event or log writer takes it by type, and JSON prints it as
  `{}`. Parsing code reads it with `untrustedText`.

Tests: TEST_PLAN.md s.3, "Done in step 7h-3". Planted bugs (scratchpad `mut/run65.py`, `mut/run66.py`):
client.ts 24, 23 caught on the first run (a test added: the client decodes with the query it sent;
`mut/run65b.py` 1, 1 caught); decode.ts 4, 4 caught. Coverage: every line and branch of client.ts and
decode.ts.

## 35. As built in step 7h-4 (the logs subscriptions on the live feed), and what changed

Status: UNREVIEWED, on the session branch (`ccr-6542f2ab-1hty2d`, from the unreviewed head a8762ae); reviewed
with 7h-3 in one round (review AE), which also re-checks d07bf42.

Built, tests first: chain/ws.ts `logs` (the option), `drainLogs`, `LogsNote`, `LogsStats` (in `StreamStats`),
`STREAM_RULES.maxLogs` (2), `logsQueueMax` (5,000), `logsQueueMaxChars` (64 MiB; since review AE `logsQueueMaxBytes`, s.36), `logsShedMs` (5 minutes);
chain/decode.ts `LogsResult` and `decodeLogsResult`; chain/events.ts `chain-ws-sub-refused`, `chain-ws-logs-shed`,
`chain-ws-logs-back`. Review AA risks 4 and 5 are closed here; review AD's 7h-4 condition (security 5 for
`LogsNote.logs`) is met: the log lines are `UntrustedText`.

Differences from s.30:
- `LogsNote.sub` is the index of the address in the `logs` option (0 or 1), not the node's subscription id,
  which is node-wide and means nothing to a consumer. The option is copied once (each address read once, a
  canonical address, at most 2, each once; anything else a TypeError when the client is made).
- Request ids: per generation from 2 (1 is slotSubscribe), one per logsSubscribe and per logsUnsubscribe; each
  answer is taken once, only for a request of this generation; anything else is malformed, as in 7f.
- A logs ack must be a new u64 id: an error, `true`, a negative number, an extra key, the slot id, the other
  logs id or an id shed earlier in this generation is a refusal of that one (`chain-ws-sub-refused`, counted in
  `stats().logs.refused`); it is asked for again only by the next generation. There is no ack timer for logs: a
  request never answered stays unmapped, which `stats().logs.live` shows (the slot watchdog alone decides a
  stall). A logs request the socket will not take ends the socket, as for slotSubscribe; one of 4,000 bytes or
  more is the refusal above, never `chain-our-bug` (no real one comes near: about 150 bytes).
- The queue is bounded twice, 5,000 notes and a second bound, tighter than s.30.5. As first built that bound was
  64 MiB of message text, which review AE (security 1) showed wrong: a note's lines cost far more heap than its
  characters. Now it is 128 MiB of estimated heap (s.36). A drop is counted (`stats().logs.dropped`), no event:
  crowd flow reads the counters (Phase 3).
- Shedding: only with addresses (without any, an over-share is only counted, as in 7f). On the first
  over-share message the pending logs requests are marked unwanted, each mapped id is unsubscribed and
  silenced, and `live` goes to 0; an unwanted ack is unsubscribed at once. The 5 minutes start at the first
  message charged under the share and start again at any message over it; the logs come back on the first
  message 5 minutes after (`chain-ws-logs-back`), then on this socket if live, else with the next go-live.
  Shedding lasts across generations. A logsUnsubscribe the socket will not take ends the socket (a new one
  subscribes none while shed). Binary data is charged and can shed before it ends the socket.
- `chain-ws-logs-back` is new (s.30.5 names only the shed): the pair tells the owner when the logs return.

Planted bugs (scratchpad `mut/run67.py`, `mut/run68.py`, runner `mut/mutate.py`): ws.ts 71, 70 caught on the
first run; the survivor (an under-share message while not shedding starting a wait, which would ask for the
logs again every 5 minutes) led to a test, never shed never back (`mut/run67b.py` 1, 1 caught). decode.ts 10, 9
caught; the 1 left cannot change any result: without the context's own check a missing context leaves its
slot undefined, which the slot check refuses. Coverage: every line and branch of ws.ts and decode.ts. Tests:
TEST_PLAN.md s.3, "Done in step 7h-4".

Conditions carried, unchanged: review AA security 2 (terminated sockets still open) before Phase 7's soak;
Phase 3 treats a logs gap (generation changes, `dropped`, `refused`, `shedding`, `live` below the addresses
asked) as incomplete data for crowd flow; s.30.4a's move to `finalized` includes LOGS_COMMITMENT.

## 36. Review AE (7h-3, 7h-4 and the d07bf42 re-check): the fixes, and the conditions for later steps

Review AE (REVIEWS.md AE), of 7h-3 and 7h-4 at f4e7a5e with the re-check of d07bf42, by fresh reviewers given
the diff from c8eb845 and the open conditions: risk-guardian APPROVED WITH NOTES; security-auditor APPROVED
WITH NOTES. Both CONFIRMED d07bf42 and found every open condition of this round met (review AA risks 4 and 5,
review AD risk 5 and security 5 and 6). Nothing blocks.

Fixed now (tests first; to be re-checked by both):
- Security 1 (MEDIUM): the queue's second bound is an estimate of each note's heap, not its message length:
  `logsBytesPerChar` 2 x the message's characters + `logsBytesPerLine` 96 x its lines + `logsBytesPerNote`
  512, bounded at `logsQueueMaxBytes` 128 MiB. Measured on Node 26.13.0 (scratchpad `mem/measure.ts`): an
  empty line keeps 64.5 bytes, a one-character line 65.3, typical lines (85 of about 79 characters) 14,346
  bytes a note against an estimate of 22,066, two-byte text at most 2.2 bytes a character within the estimate,
  one long line 1.0 a character. So a flood of empty lines fills the bound in 60 notes (about 85 MB kept,
  where 1,024 of them were 1.4 GB), and at the recorded mean the 5,000 notes bind first. Decoding such a
  message takes about 17 ms (most of it the lossless parse, which any message of that many items costs since
  7f); counted in Phase 7's soak, not bounded here.
- Security 2 (LOW): `UntrustedText`'s symbol key is not enumerable, so `util.inspect`, a spread and
  `Object.assign` show nothing; `Object.getOwnPropertySymbols` still sees it, so the storage codec still
  refuses it. (Since s.37 the text lives in a WeakMap and the line is a frozen instance of a frozen
  module-private prototype: the codec refuses it as no plain data.)
- Security 3 (LOW): the `logs` option's length is read once, and each address by its index; the list's own
  iterator is never used (a list of one whose iterator gave four had subscribed four). A length that is not a
  number is a TypeError.
- Risk 2 and security 4 (LOW): `checkSignaturesQuery` (rpc.ts, new) and `checkProgramQuery` each read the
  caller's query once into a frozen copy; the client sends that copy and decodes the answer against the same
  copy, never the caller's object again. A limit read 5 then 0 no longer rejects the promise after the budget
  was spent, a `before` getter no longer gets past the paging guard, and a caller's scratch bytes changed
  during the wait no longer change the check. `built` returns the builder's value or null (one event), and
  each method answers `OUR_BUG` (code 0) for null.
- Risk 1 (MEDIUM, due before Phase 3 reads `drainLogs`, done now): a gap shows. Each `LogsNote` carries `seq`
  (every notification of a mapped id gets the next number, whether it is queued, dropped by a full queue or
  malformed) and `round` (each go-live and each return after a shed starts a round; a shed or a new generation
  clears the mapped ids first, so every mapped id is of the current round). `stats().logs` adds `rounds`,
  `sheds`, `malformed` (logsNotification messages dropped as malformed, also in `dropped.malformed`; an
  oversize message cannot be told apart and is only in `dropped.oversize`) and `late`.
- Security 5 (NOTE, done now with risk 1): the subscription id is read before the body; a shed id's
  notification is counted in `late` and never decoded. A logsNotification whose envelope holds but whose id is
  no logs id of ours (the slot id among them) is an unknown subscription, no longer malformed (a 7f test's
  count changed accordingly).

Planted bugs for the fixes (scratchpad `mut/run69.py` to `mut/run72.py`): ws.ts 28, 25 caught on the first
run; the survivors led to two tests (a length that is not a number, a malformed message that is no logs
message) and one simplification (a note's round is the current round, which the per-id round always equalled):
`mut/run69b.py` 4, 4 caught. client.ts 8, 7 caught (a test added: a `dataSize` read once, for the request and
the check; `mut/run70b.py` 1, 1 caught). rpc.ts 5, 2 caught (a test added: checkSignaturesQuery's frozen copy,
each field read once, the builder sending exactly it; `mut/run71b.py` 3, 3 caught). decode.ts 3, 3 caught.
Coverage: every line and branch of ws.ts, client.ts, rpc.ts and decode.ts.

Conditions, each due by the step named:
- Before Phase 3 passes any address to `logs`: risk 3, a subscription live at the node but unmapped here (an
  ack that never came, a refused id) keeps sending after a shed; recycle the socket when the stream is still
  over its share some time (for example 60 s) after the shed's unsubscribes went out.
- Phase 3: risk 4, a logsSubscribe never answered raises nothing until the next reconnect: an ack timeout
  counted as refused (`chain-ws-sub-refused`, the socket kept), or Phase 3 alerts when `live` is below the
  addresses asked (the no-ack-timer choice is accepted only with one of them). Risk 6: drop duplicate
  signatures across `sub` 0 and 1 and across generations; judge each note's slot against the feed (and a
  transaction's slot when no feed slot is known) before using it for timing; age stale notes out by slot (the
  queue drops the newest); `confirmed` logs may come from an abandoned fork. Security 7: an architecture test
  that only named parser modules import `untrustedText`, with the planned address scan (s.33). Crowd flow
  reads a gap from `seq`, `round`, `generation`, `sheds`, `malformed`, `late` and `dropped.oversize`.
- Phase 7's soak: risk 5, count the sheds (about two events every 5 minutes if heavy logs keep crossing the
  share) and consider a stream cap below the shared limit; the decode time of messages with many items;
  review AA security 2 (force-destroy a terminated transport after a short close timeout; 7h-4 makes it worse
  in volume, not in kind).
- Note (risk 7): `quiet` and `requests` grow by up to 4 entries a shed cycle within one generation; negligible.

The re-check (128e8cc): risk-guardian CONFIRMED, no new findings; security-auditor CONFIRMED (and d07bf42
still), with two notes, both for Phase 7: under a two-byte flood the estimate is within 0.4% of the real
heap (122 to 127.5 MiB at the bound), so the soak checks the process's RSS then and raises `logsBytesPerChar`
if V8 ever keeps the whole message and the copied lines; and risk 3's recycle (still over the share some time
after a shed) applies with no logs subscribed as well, so a flood without logs is not only counted. So 7h-3
and 7h-4 join the working line, and with them Phase 2 is complete (s.30.1): 7h-1 to 7h-4 reviewed and
joined, review AA's risks 4 and 5 closed.

## 37. The port of 2026-11-30: what a second, parallel 7h-4 found (design and as built)

Status: UNREVIEWED until review AF. With the owner's OK (2026-11-30).

A session of 2026-11-30 started from a8762ae, read the older handoff, and built 7h-4 and a review AE again on
its own branch (`ccr-73df8b54-ur4la5`, history only: its join commit keeps exactly 142561e's tree). Its
reviewers (REVIEWS.md there, "AE" of 2026-11-30) found five things the working line lacks; they are carried
over here, tests first, on the working line's own design (rounds, seq, `quiet`):
1. The watchdog kept one spent timer cancel per second until its socket ended (`cancels.push`, from 7f;
   3,601 after an hour live). A cancel now leaves its set when its timer fires.
2. `UntrustedText` was a frozen object with a non-enumerable symbol holding the text: util.inspect with
   hidden fields shown printed it, getOwnPropertySymbols read it, and a wrapper could be forged. Now the
   object is empty and frozen, its text in a module-private WeakMap; `untrustedText` refuses a value decode.ts
   did not make (a forged one, a structured clone) with a TypeError.
3. `MAX_LOG_LINES` = 2,048 for a transaction's, a simulation's and a logs note's lines (VERIFIED_FACTS s.10: a
   default node writes at most about 770). More is `shape` for that read; for a note it is refused before
   any line is wrapped, so the 21,000-line flood of s.36 now costs one parse and nothing kept.
4. Agave shares one subscription id per params between clients, and one connection gets the same id for the
   same params (VERIFIED_FACTS s.10, from source). `quiet` now records each ended id's address and whether
   the node confirmed the end (`true`); a wanted ack giving an id whose end was confirmed, for the same
   address, maps it again; for the other address, or before the confirmation, it is still refused. An
   unwanted ack giving its own address's confirmed-ended id is ended again (the node made a new
   subscription); one whose end is unconfirmed is not ended twice. Before this an address whose id another
   client kept alive stayed off until the next socket.
5. VERIFIED_FACTS s.10: agave's default log limit, 10,000 bytes, simulations included (corrects the row
   that said simulation logs are not truncated); the shared ids.

Conditions, each due by the step named:
- Phase 3: every log line is an empty object, so two different lines are deep-equal and print alike;
  compare or dedupe log text only through `untrustedText`.
- Phase 8: `MAX_LOG_LINES` makes a whole getTransaction answer `shape`; on a node with a higher log limit,
  our own transaction with more than 2,048 lines could never be read: landing and reconciliation do not
  depend on that meta alone (the signature's status and the balances too).

Planted bugs (scratchpad `mut/run72.py`, `mut/run73.py`): ws.ts 13, 9 caught on the first run; three tests
added (another address's confirmed-ended id refused before its own asks; an unsubscribe answered `false`
confirms nothing; an id ended through a late ack taken again by its own address): `mut/run72b.py` 4, 3
caught; decode.ts 10, 10 caught. The 1 left cannot change any result: keeping the `quiet` entry of an id
mapped again (a mapped id is always looked up in the map first, and unsubscribing it again replaces the
entry). Coverage: every line and branch of ws.ts and decode.ts; 1,698 tests. The old flood test now sends
notes at the line cap (2,048 empty lines) and checks that a 21,000-line note is refused.

Review AF (REVIEWS.md AF), of the port at 81199e0: risk-guardian APPROVED WITH NOTES; security-auditor
APPROVED WITH NOTES. Both found the same one thing due now, fixed (to be re-checked by both):
- Risk 1 and security 1 (LOW): an empty object is plain data, so the storage codec would have stored a line
  as `{}` without an error (the tripwire gone). Each line is now a frozen instance of a frozen
  module-private prototype: the codec and the lossless JSON writer refuse it, JSON prints `{}` and String()
  `[object Object]`. Tests: both writers refuse a decoded line, its prototype is frozen. Planted bugs
  (scratchpad `mut/run74.py`): 5, 4 caught; `mut/run74b.py` 1, 1 caught after a test was added (the
  prototype frozen).

Conditions from review AF, each due by the step named:
- Phase 3 (risk 2): over `MAX_LOG_LINES` a getTransaction or simulation is `shape`, now counted under
  RPC_ERRORS; a token whose hook prints thousands of lines must be a refusal of that token, not a provider
  error (so it never pauses entries), and the sell probe treats it as a reject (s.33). Phase 8: no exit
  requires a readable simulation.
- Phase 3 (security 3): read each note's lines inside its own try/catch, counting a failure as malformed; never
  move notes between threads (a cloned line cannot be read).
- Phase 3 (risk 4, security 5): s.36 risk 3's recycle and risk 4's alert cover an address left off by an
  unwanted ack whose end is unconfirmed; add that case to their tests.
- Phase 7 (security 2): the soak's RSS check covers the WeakMap's table, which does not shrink (about 32 MiB
  after a queue at the bound). Phase 7 (security 4): the production entry point runs with
  `--frozen-intrinsics --disallow-code-generation-from-strings`, with a test. Phase 7 (risk 3): the re-map
  relies on agave answering one connection's requests in order (VERIFIED_FACTS s.10); re-verify for any
  provider that is not agave.

Re-check of the fix: both reviewers CONFIRMED, no new findings (REVIEWS.md AF re-check). So the port joins the
working line.
