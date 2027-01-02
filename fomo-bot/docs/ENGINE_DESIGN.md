# Phase 2 step 8 design: the paper engine, simulate-only execution, decision logging and basic Telegram

Architect, 2026-11-29, for owner decision D20. Design only: no code, no source or test file changed. It fits what is
built and reviewed (money units, venue math, the ledger, the risk engine with T1 and its tokens, config, storage 6a to
6e, chain 7a to 7h) and redoes none of it. Facts: VERIFIED_FACTS.md only; the rest is UNVERIFIED (s.11). Paper is the
only mode here: no live path, no signer, no key, no send method, no network call except chain/http.ts,
chain/ws-socket.ts and one new file for Telegram (s.1.2). Every amount is a bigint; everything fails closed; selling is
never blocked by an entry stop.

## 0. In plain English

- When a strategy wants a trade, the engine reads the pool itself, sizes the trade with the risk rules, writes an order
  plan, and asks the risk engine for its one-time permission slip (T1, built). The slip is used once (T2, built).
- The paper executor then pretends to send it: it waits as long as a real send would take, reads the pool again,
  prices the trade with the exact venue math at that later state, takes an extra loss for other traders landing first,
  charges every fee, and fails at random at least one time in five, as real sends do. Nothing is ever sent or signed.
- The result is booked in one database transaction (T3, new): the fill, every cost line, the position and the paper
  SOL, then the books are re-checked to the lamport. A mismatch halts new buys.
- Every decision also goes to a daily JSONL file with its numbers and reason codes, never another person's address.
- Telegram, basic: only you (your numeric id, a private chat, paired with a code from the server) can use it. Now: the
  read-only commands, `/why`, and the four setting commands already built (`/set`, `/rollback`, `/cancel`, `/resume`).
  It can never clear KILL, lift a server-only halt, confirm a "+50%" jump, switch to live or move money.
- Honest limit: after step 8 the paper engine runs end to end in tests only. It trades on live data once Phase 3's pool
  decoders feed it and Phase 4's strategies make intents.

## 1. Placement

### 1.1 Files

| File | Step | Exports (main) | Imports at runtime | Who may import it |
|---|---|---|---|---|
| `storage/schema-v2.ts` | 8a | migration 2 DDL, sha256-pinned | core | storage/migrations.ts |
| `storage/repo-settle.ts` | 8a | `markSubmitted`, `settleOrder`, `readFill`, `fillsOf`, `failedExitFeesOn`, `unresolvedExitSince` | storage/sqlite, codec, repo-util, repo-book | app/settle-tx.ts only (restricted) |
| `storage/repo-explain.ts` | 8a | `readOrder` (with its plan), `readDecision`, `readTrades` | storage/sqlite, codec, repo-util | anyone (reads only) |
| `core/redact.ts` (+) | 8b | `assertNoSecrets` input cap, BIP39 check, `addressLike(text)` | core | as today |
| `ops/decision-log.ts` | 8b | `createDecisionLog`, `DecisionLine`, `LOG_RULES` | core, node:fs, node:path | app/ only |
| `app/decisions.ts` | 8b | builders from the outcomes of T1, T2, T3 to `DecisionLine` | ops/decision-log types, core | app/ |
| `execution/paper-model.ts` | 8c | `PAPER_RULES`, `attemptFees`, `rollBps`, `fillQuote`, `latencyMs`, `pFailFor` | core, venues, node:crypto (createHmac) | execution/, app/ |
| `execution/planner.ts` | 8d | `planBuy`, `planExit`, `cuPriceFor` | core, venues | app/ |
| `app/entry-step.ts`, `app/exit-step.ts` | 8d | `entryStep`, `exitStep` (market read, size preview, plan, T1) | all | app/ (the loop, Phase 3) |
| `execution/paper-exec.ts` | 8e | `createPaperExecutor`, `PoolReader`, `FeeSource`, `BuyGate` | core, venues, execution/paper-model | app/ only |
| `app/settle-tx.ts` | 8e | `markSubmittedTx`, `settleTx` (T3) | storage/repo-settle, repo-book, portfolio/ledger, app/faults | app/paper-step.ts, app/reconcile-tx.ts (restricted) |
| `app/paper-step.ts` | 8e | `paperStep` (redeem, submitted, run, settle, log, alert) | all | app/ |
| `execution/reconcile.ts` | 8f | `paperProblems` (pure checks) | core, portfolio | app/ |
| `app/reconcile-tx.ts` | 8f | `recoverAtBoot` (C67), `reconcilePaperTx` | all | app/engine.ts, app/ (the loop) |
| `telegram/transport.ts` | 8g | `createBotTransport`, `BotOutcome` | core | cli/ only (restricted; it gets the token) |
| `telegram/updates.ts`, `telegram/auth.ts` | 8g | `decodeUpdates`, `checkOwner`, `OwnerUpdate` (brand) | core, node:crypto (createHash, timingSafeEqual) | app/telegram-loop.ts |
| `storage/schema-v3.ts`, `storage/repo-telegram.ts` | 8g | migration 3; owner id, offset, pairing claim, confirmations, outbox | storage | app/telegram-loop.ts, app/owner.ts (restricted) |
| `storage/repo-pairing.ts` | 8g | `newPairingCode` (writes the code's hash) | storage | cli/ only (restricted) |
| `telegram/commands.ts`, `telegram/format.ts` | 8h | `parseCommand`, the message templates (ASCII, SOL display) | core | app/ |
| `app/owner.ts` | 8h | `handleOwnerUpdate` only | app/owner-tx.ts, repo-telegram, repo-explain, config | app/telegram-loop.ts only (restricted, s.13.1 security 1b) |
| `app/telegram-loop.ts` | 8h | `startTelegram` (poller, dispatcher, outbox sender, alert sink, rate limits) | all | cli/ only (restricted) |
| `storage/repo-shadow.ts`, `app/shadow-step.ts` | 8i | the 2x-cost shadow fill and its row | storage / all | app/ |

`core/rng.ts` gains two id kinds, `seed` (prefix `sd`, one per paper order) and `nonce` (prefix `cf`, one per
confirmation), both 35 characters and drawn until the secret filter passes them (as the other ids). No new dependency.

### 1.2 The one new network file: `telegram/transport.ts`

Named so: the Bot API is another host with the bot token inside the URL path (`/bot<token>/<method>`), while
chain/http.ts is bound to the provider list, its query-value secrets, the budget governor and JSON-RPC sizes; and
telegram/ may import only core/ (ALLOWED), so it cannot reach chain/. One small file with one constant base URL
(`https://api.telegram.org`), three methods, `redirect: 'error'`, no credentials, explicit timeouts, a byte cap per
method, the error object dropped unread (fetch messages can name the URL and so the token), only the method and the
HTTP status kept. It needs the security reviewer and these architecture-test changes, each with canaries:
- `NETWORK_FILES['telegram/transport.ts'] = {fetch, AbortSignal, URL, Headers}`; a canary names `fetch` in
  telegram/updates.ts and must fail;
- `RESTRICTED_FILES`: telegram/transport.ts and app/telegram-loop.ts from cli/ only; app/owner.ts from
  app/telegram-loop.ts only; repo-telegram.ts from app/telegram-loop.ts and app/owner.ts; repo-pairing.ts from cli/;
  repo-settle.ts from app/settle-tx.ts; app/settle-tx.ts from app/paper-step.ts and app/reconcile-tx.ts; repo-book.ts
  adds storage/repo-settle.ts to its importers;
- `PURE` gains `execution: ['node:crypto']` (createHmac only): the executor takes timers, readers and the gate as
  interfaces, as chain/ does, so at runtime it imports only pure folders and can never reach storage/ (stricter than
  ALLOWED today, which lists storage);
- a typed rule, like `timeGuardProblems`: outside telegram/auth.ts no assertion to `OwnerUpdate`, no object literal of
  that type, no class making one;
- the actor rule (review W2 security 1): every call in app/owner.ts of `setTx`, `rollbackTx`, `cancelPendingTx` and
  `resumeTx` passes the literal `'owner-telegram'`; in cli/ only `'owner-server'`; canaries for a variable actor and for
  `'owner-server'` in app/owner.ts.

## 2. Types (every field readonly, every object frozen; amounts bigint)

```ts
// ---- execution/paper-model.ts (pure)
export const PAPER_RULES = Object.freeze({ clampExtraBps: 2_000, pFailCapBps: 9_500, windowSlots: 150, slotMs: 400,
  signatures: 1, maxAttempts: 3 /* = HARD_CAPS.exitAttemptsPerWindow, a test pins it */ });
export interface PaperModel {          // app/ builds it from tunables 'paper.*', clamped UP to the HARD_CAPS floors
  pFailBps: Bps; extraLatencyMs: number; competitionBps: Bps; costMultiplier: 1 | 2 }  // 2 = the shadow (8i)
export interface PoolRead { venue: Venue; pool: string; mint: string; contextSlot: Slot;
  quoteReserve: Lamports; tokenReserve: TokenUnits; feeBps: { buy: Bps; sell: Bps }; feeConfigSlot: Slot;
  curve: CurveState | null }           // pump-curve only; a complete curve gives no fill
export interface Overlay {             // our own landed paper trades in this pool (from its fills): the chain never saw them
  quoteAdded: Lamports; quoteRemoved: Lamports; tokensRemoved: TokenUnits; tokensAdded: TokenUnits }
export type AttemptOutcome = 'landed' | 'gate-closed' | 'window-passed' | 'read-failed' | 'read-early' | 'curve-complete'
  | 'below-min-out' | 'rolled-fail' | 'restart';
export interface PaperAttempt { n: number; at: UtcMs; readSlot: Slot | null; outcome: AttemptOutcome;
  baseFee: Lamports; priorityFee: Lamports; quotedOut: bigint; rollBps: number | null; pFailBps: number }
export interface PaperFill { orderId: string; positionId: string; kind: 'buy' | 'sell' | 'close-account';
  status: 'landed' | 'failed' | 'expired'; attempts: readonly PaperAttempt[]; inAmount: bigint; outAmount: bigint;
  venueFee: Lamports; networkFee: Lamports /* every attempt's base + priority */; tip: Lamports; rentPaid: Lamports;
  rentRefunded: Lamports; fillSlot: Slot | null; latencyMs: number; seed: string; costMultiplier: 1 | 2; at: UtcMs }
export function attemptFees(plan: OrderPlan, m: PaperModel): { base: Lamports; priority: Lamports };
export function rollBps(seed: string, n: number): number;   // HMAC-SHA256(seed, 'land:' + n): first 8 bytes x 10,000 >> 64
export function fillQuote(plan: OrderPlan, read: PoolRead, ov: Overlay, m: PaperModel):
  { out: bigint; venueFee: Lamports } | 'curve-complete' | 'bad-reserves';

// ---- execution/planner.ts (pure). The engine's market facts come in; the planner never reads anything.
export interface BuyPlanInput { orderId: string; intentId: string; positionId: string; mint: string; pool: ApprovedPool;
  wallet: string; tokenAccount: string; inAmount: Lamports /* app's size preview */; quote: QuoteContext;
  quotedOut: bigint /* engine's own venue math */; slippageBps: Bps; caps: PlanCaps; p75: MicroLamportsPerCu | null;
  rent: Lamports; attempts: number }
export interface ExitPlanInput { orderId: string; intentId: string; positionId: string; mint: string; pool: ApprovedPool;
  wallet: string; tokenAccount: string; status: 'open' | 'exiting'; sellable: TokenUnits; ledgerTokens: TokenUnits;
  chainTokens: TokenUnits; fractionBps: Bps; urgency: PlanUrgency; quote: QuoteContext; quotedOut: bigint;
  caps: PlanCaps; p75: MicroLamportsPerCu | null; costBasis: Lamports; attempts: number }
export function planBuy(i: BuyPlanInput): OrderPlan;          // validatePlan'd; RiskError on any bad input
export function planExit(i: ExitPlanInput): OrderPlan | null;   // null: nothing to sell (fraction of sellable is 0)

// ---- execution/paper-exec.ts
export interface PoolReader { read(pool: string, venue: Venue, minSlot: Slot, p: 'P0' | 'P1' | 'P3'): Promise<PoolRead | null> }
export interface FeeSource { p75(writable: string): MicroLamportsPerCu | null }   // cached priorityFees (30 s); null = unknown
export interface BuyGate { open(): boolean }  // latch, sentinel, KILL, any halt, pause, daily stop, blocking breakers, re-read each call
export interface PaperRun { plan: OrderPlan /* the frozen plan redeem returned */; seed: string; decidedAt: UtcMs;
  inputsAsOf: UtcMs | null; overlay: Overlay; rentLocked: Lamports; model: PaperModel }
export interface PaperExecutor { run(r: PaperRun): Promise<PaperFill> }       // never throws, never writes, never sends
export function createPaperExecutor(o: { pools: PoolReader; fees: FeeSource; gate: BuyGate; timers: Timers;
  mono: MonoClock; clock: WallClock /* the guarded one */; slots: SlotSource }): PaperExecutor;

// ---- app/settle-tx.ts (T3)
export type SettleOutcome =
  | { kind: 'settled'; orderId: string; status: 'open' | 'exiting' | 'closed'; realized: SignedLamports; sol: Lamports }
  | { kind: 'duplicate'; orderId: string }                 // a fill row exists: nothing written
  | { kind: 'halted'; reason: 'paper-ledger:paper' }         // conservation or a ledger rule failed: rolled back, halt set
  | { kind: 'error'; code: string; scope: FaultScope };
export function markSubmittedTx(deps: StoreDeps, orderId: string): 'ok' | 'not-approved' | 'error';
export function settleTx(deps: StoreDeps, fill: PaperFill): SettleOutcome;

// ---- ops/decision-log.ts
export type DecisionKind = 'intent' | 'decision' | 'order' | 'attempt' | 'fill' | 'settle' | 'refusal' | 'flag'
  | 'reconcile' | 'boot' | 'owner' | 'telegram' | 'health' | 'feed'; // the last two: PHASE3_DESIGN s.24.26 and s.24.40
export interface DecisionLine { v: 1; at: UtcMs; seq: number; kind: DecisionKind; mode: 'paper';
  ref: { intentId?: string; positionId?: string; orderId?: string }; codes: readonly string[];
  nums: Readonly<Record<string, bigint | number | boolean>>; mint?: string; pool?: string; strategy?: StrategyId }
export const LOG_RULES = Object.freeze({ lineMaxBytes: 4_096, fileMaxBytes: 33_554_432, keepDays: 14, maxCodes: 16, maxNums: 32 });
export interface DecisionLog { write(l: DecisionLine): 'ok' | 'stub' | 'failed' }   // never throws

// ---- telegram/ (pure but the transport)
export type BotMethod = 'getUpdates' | 'sendMessage' | 'answerCallbackQuery';
export type BotOutcome = { kind: 'ok'; bodyText: string } | { kind: 'api-error'; status: number; retryAfterS: number | null }
  | { kind: 'conflict' | 'unauthorized' | 'timeout' | 'shutdown' | 'transport' | 'too-large' | 'content-type' | 'utf8' };
export type TgUpdate =
  | { kind: 'message'; updateId: bigint; chatId: bigint; chatType: string; fromId: bigint | null; fromBot: boolean; text: string | null }
  | { kind: 'callback'; updateId: bigint; queryId: string; fromId: bigint; chatId: bigint | null; data: string | null }
  | { kind: 'other'; updateId: bigint };
declare const ownerChecked: unique symbol;
export type OwnerUpdate = { readonly [ownerChecked]: true; updateId: bigint;
  input: { kind: 'command'; cmd: ParsedCommand } | { kind: 'tap'; queryId: string; nonce: string; choice: 'confirm' | 'cancel' } };
export type Checked = OwnerUpdate | { kind: 'pair'; fromId: bigint; code: string } | { kind: 'ignored'; why: string };
export function checkOwner(u: TgUpdate, ownerId: bigint | null): Checked;
export type ParsedCommand = { name: 'help' | 'status' | 'positions' | 'pnl' | 'limits' | 'strategies' | 'rollback' }
  | { name: 'trades'; n: number } | { name: 'why'; id: string } | { name: 'set'; path: string; value: string }
  | { name: 'cancel'; path: string } | { name: 'resume'; which: 'peak' | 'streak' } | { name: 'unknown' };
// ---- app/owner.ts: its only export
export function handleOwnerUpdate(deps: OwnerHandlerDeps, u: OwnerUpdate): OwnerReply;
export interface OwnerReply { code: string; text: string /* template only */; buttons: readonly { label: 'Confirm' | 'Cancel'; data: string }[] }
```

Migration 2 (8a), new tables and triggers only, no ALTER (s.13.1 security 3 stays unmet and unneeded):
- `fills(order_id PK REFERENCES orders, position_id, kind, status, in_amount, out_amount, venue_fee, network_fee, tip,
  rent_paid, rent_refunded, fill_slot, latency_ms, seed, cost_multiplier, at)`: one row per order, the settlement record
  (s.12.1); `readBook` rebuilds `settledOrders` from it. No UPDATE, no DELETE.
- `attempts(order_id, n, at, read_slot, outcome, base_fee, priority_fee, quoted_out, roll_bps, p_fail_bps, PK(order_id, n))`.
- `cost_lines(order_id, seq, kind, lamports, PK(order_id, seq))`, kinds `venue-fee` (inside the swap amount, reported
  only), `base-fee`, `priority-fee`, `tip`, `rent-paid`, `rent-refunded`. A trigger-free identity the code checks in
  T3: per order the sums equal the fill's columns.
- `shadow_fills` (8i): the same columns as fills minus every order and token column (invariant 23), keyed by order id.
- The two tripwires of s.13.1 (review Q, risk 5), mirroring `flags_kill_clear`: lifting the pause needs the newest audit
  row to be `owner:unpause`, and raising a mode (off to paper, paper to live) `owner:paper` or `owner:golive`, newer than
  the flag's state. Due "in migration 2"; built now though no Telegram command lifts either yet.
- Changes made while building 8a, for the reviewers (2026-11-30):
  1. The tripwires read "newer than the flag's state" without an ALTER as "the newest audit row of all", as
     `flags_kill_clear` does; they also guard setting the pause (after `engine:pause-set` or `owner:pause`) and every
     mode change (lowering ones too, and `engine:demote` from live to paper only). So `setPaused`
     (storage/repo-flags.ts) now writes an `engine:pause-set` audit row before its UPDATE, and
     `ENGINE_AUDIT_ACTIONS` gains it; a pause already set writes nothing.
  2. C16, the pre-migration copy checked before any migration runs: SQLite writes a VACUUM INTO copy in rollback
     journal mode ('delete'), which `openDb` refused (it wants WAL). `OpenOptions` gains `copy` (read-only only; the
     journal mode must then be 'delete', so the bot's own WAL file is never opened as a copy), and `checkCopy` in
     storage/migrations.ts opens the copy with it. Nothing else about opening changed.
  3. The migration 1 tests now build a database at migration 1 only (`migrateWith(db, [SCHEMA_V1], ...)`), so
     migration 2's tripwires never change their results; "the only migration" became "the first migration".
Migration 3 (8g): `telegram_auth` (one row: owner id or null, code hash, expiry, tries left, paired at),
`telegram_offset` (one row), `confirmations(nonce PK, command_json, created_at, expires_at, used_at)`,
`outbox(id PK, created_at, code, text, state queued|sent|dropped, tries, next_at, sent_at)`.

## 3. The money path: a paper buy and a paper sell

```mermaid
sequenceDiagram
  participant S as Strategy (fake until Phase 4)
  participant E as app/entry-step or exit-step
  participant P as PoolReader
  participant PL as execution/planner
  participant R as T1 (app/approve-tx, built)
  participant DB as SQLite
  participant ST as app/paper-step
  participant T2 as redeemer (T2, built)
  participant X as execution/paper-exec
  participant T3 as app/settle-tx (T3)
  participant L as decision log, outbox
  Note over S,L: Paper buy
  S->>E: intent: strategy, mint, window, reason codes, inputs (no size, no route)
  E->>P: engine's own read of reserves and fee config at the quote slot (P1)
  E->>E: market facts: quotedOut (venues/math), rent (RentSource), p75, pool min trade
  E->>DB: read-only snapshot, size preview with risk/sizing (no write)
  E->>PL: planBuy(preview size, market)
  PL-->>E: OrderPlan (untrusted)
  E->>R: approveBuyTx(request with plan and the engine's market)
  R->>DB: BEGIN IMMEDIATE: blocks, sizing, re-check, limits, intent, decision, opening at maxSpend, entry count, token
  R-->>E: approved (token, CheckedPlan) or refused (stage, reasons)
  E->>L: intent and decision lines
  E->>ST: token and plan
  ST->>T2: redeem(token, plan): consume once, order row 'approved'
  T2-->>ST: the frozen plan
  ST->>DB: markSubmittedTx: approved to submitted
  ST->>X: run(plan, seed, overlay, model)
  loop attempt n = 1 to plan.attempts (at most 3)
    X->>X: gate open? (KILL, halts, pause, daily stop, breakers, latch) If not, stop with gate-closed
    X->>X: wait w(n) = L(n) - D on the monotonic timers, read the feed, wait 1,000 ms more, read it again (P156)
    X->>P: read at minSlot = F, the latest slot the chain had surely reached when the wait ended (P156)
    X->>X: venue math at that state, competition, minOut, seeded roll, base and priority fee charged
  end
  X-->>ST: PaperFill (landed, failed or expired)
  ST->>T3: settleTx(fill)
  T3->>DB: BEGIN IMMEDIATE: fill row unique, applyBuy (failed: applyBuy unlanded + abandon), writes, re-read, conservation, COMMIT
  T3-->>ST: settled or halted (paper-ledger:paper)
  ST->>L: order, attempt, fill and settle lines, entry alert to the outbox
  Note over S,L: Paper sell (the exit loop asks in Phase 3, tests until then)
  S->>E: exit request: position, fraction, urgency, reason codes
  E->>P: read (P0), quotedOut with our own overlay
  E->>PL: planExit(sellable = min(ledger, chain) minus sells in flight, fraction)
  E->>R: approveExitTx: reduce-only, approved under KILL, halt, pause and every stop
  R-->>ST: token and plan, then T2 and submitted as above
  ST->>X: run: no gate, reads at P0, the same attempts and fees
  ST->>T3: settleTx: applySell (closeAccountAfter refunds the rent) or applyClose, a failed one puts its fees in the basis
  Note over E,R: a failed or expired exit raises exitSeq at the next T1 exit, so it is asked again
  ST->>L: lines, exit alert
```

T3, exactly (one synchronous transaction, no `await` inside, no try/catch inside, C32):
1. `readFill(orderId)` exists: `duplicate`, nothing written (s.12.1: one settlement per order).
2. `readBook(paper)` and `ledgerOf`; the order row must be `submitted` and of this position, else `bug`.
3. `at = max(guarded now, position.openedAt)` (C29, s.12.1: never throws on a clock step back).
4. Build the ledger fill from the PaperFill and call `applyBuy`, `applySell` or `applyClose` (pure, built). A buy that
   did not land: `applyBuy` with `landed: false` and `abandonOpening` in the same transaction (review S risk 2, C48).
5. Write through repo-settle.ts: the position (status by a pinned literal pair: opening to open, opening to closed,
   open to open, open to exiting, open to closed, exiting to closed; WHERE `id = ? AND status = '<from>'`; the amount
   columns from the next ledger; `max_spend` NULL when the buy lands); `ledger_accounts.sol` with the compare-and-set
   WHERE `mode = 'paper' AND sol = ?`; the order status (submitted to landed, failed or expired, literal pairs); the
   fill, its attempts and cost lines. Landed and booked are one transaction, so a landed sell can never stand unbooked
   (review S risk 3a).
6. Re-read the stored book inside the transaction, `checkConservation`, compare field by field with the in-memory next
   ledger, and check the cost-line sums. Any difference throws: rollback, then `persistHaltTx('paper-ledger:paper')`,
   a `bug` alert and the latch (PAPER_LEDGER, RISK_POLICY s.8).
7. COMMIT. Only then the log lines and the outbox alert (nothing is acted on before it is persisted).
`busy` at BEGIN retries up to 5 times over 10 s with the fill in memory; after that the order stays `submitted`, entries
latch, an alert goes out, and the reconciler (s.5) fails it as at a restart.

## 4. Paper realism, exact (ARCHITECTURE s.5 made precise; TEST_PLAN s.9)

| Element | Rule |
|---|---|
| Model values | `paper.pFailBps`, `extraLatencyMs`, `competitionBpsPerLeg` from the active config, each clamped up to its HARD_CAPS floor (2,000 bps, 2,000 ms, 50 bps); a value below the floor is a bug alert and the floor is used |
| No look-ahead | the decision uses only data stamped at or before the decision (strategies, Phase 4); the fill never uses a state read before t + L: the executor waits first, then reads with a minimum slot |
| Latency | L(n) = D + n x extraLatencyMs, D = max(0, decidedAt - inputsAsOf); `inputsAsOf` null: D = extraLatencyMs. Shadow: 2 x L. Monotonic timers only |
| Fill state | (corrected by P156, PHASE3_DESIGN s.21.21) after the wait w(n) = L(n) - D the feed's slot is taken, then 1,000 ms more pass, then the attempt's read must have `contextSlot >= F` (from the quote, the feed at the run's start, and the feed before and after those 1,000 ms), else `read-early`; a feed that is unknown or stands still: `read-failed`, nothing read; a failed or null read is `read-failed`; both are failed attempts with fees, never a fill at the decision quote |
| Window | before attempt n >= 2, the feed's slot must be at most `quoteSlot + 150 - ceil(L(n)/400)`, else stop: `window-passed`, no fee for it; a read above `quoteSlot + 150` is a sent attempt that cannot land: failed, fees charged; the order ends `expired`. Slots run ahead of block height, so this window is never longer than a real one |
| Price | (PHASE3_DESIGN s.16.1, step 3c-1) the chain's exact rule (VERIFIED_FACTS s.13) on the read moved by the overlay: buy `curveBuyExactQuoteIn` or `swapBuyExactQuoteIn`, sell `curveSellExact` or `swapSellExact` (the fee from the OUTPUT), each fee part rounded up on its own. A pool prices on its effective quote (vault + virtual_quote_reserves). Every candidate fee set of the read is priced and the worst taken (`near`; `all` when a PumpSwap trade and our overlay move more than 1% of the effective quote). A sell whose gross passes what the venue can pay out (`quoteReserve` after the overlay) is `bad-reserves`. The plan's fee above the highest candidate total comes off the output as a haircut. A complete curve: `curve-complete`, failed |
| Own impact | overlay from the position's landed fills in this pool: quote reserve + Σ buys (in - venue fee) - Σ sells (out before the competition share, at its largest, + venue fee: C85, PHASE3_DESIGN s.24.17); token reserve - Σ tokens bought + Σ tokens sold; a reserve at or below 0 (or above a u64) is `bad-reserves`: failed. A buy's venue fee is what did not reach the venue (its fee parts, and on PumpSwap any unspent remainder), at most its input; a sell's is gross - net. One pessimism stays: PumpSwap's lp fee stays in the pool on chain, the overlay removes it |
| Competition | out x (10,000 - competitionBps) / 10,000, rounded down, every leg |
| Slippage | out below plan.minOut: `below-min-out`, failed attempt with fees |
| Landing roll | p = min(9,500, pFailBps + 2,000 if clamped) (shadow: min(9,500, 2p)); landed when `rollBps(seed, n) >= p`. Clamped: plan.cuPrice below the executor's own p75, or p75 unknown (never the planner's word) |
| Fees per sent attempt | base 5,000 x 1 signature; priority ceil(cuPrice x cuLimit / 10^6) on the requested limit (the planner asks the cap, 300,000 CU: paper has no simulation); shadow x2. Tip: path `none` in paper (0); a landed tip would be charged once |
| Attempts | at most min(plan.attempts, 3) (C59); a plan asking more is refused at approval (T1's re-check, whatever the engine allowed: review AG re-check, risk N1), so none reaches the executor; the executor's own cap of 3 stays as a backstop |
| Buy gate | re-read before every buy attempt; closed: stop, the order `failed` with the fees so far (0 if none sent); the entry still counts (RISK_POLICY s.8, invariant 21). Exits have no gate |
| Partial fills | none: a swap lands whole at or above minOut or fails. A partial exit is its own order and pays a full transaction (C8: size = floor(sellable x fractionBps / 10,000), all when 10,000) |
| Rent | from RentSource (`rentExemptMinimum`, read once per size and cached daily: review Z risk 7): paid on a landed buy (paper's token account is always new), never on a failed one (the creation reverts); refunded exactly the rent locked only by a landed close (a full sell with `closeAccountAfter`, or a close-account order); lost while stuck |
| Venue-kept accounts | UNVERIFIED (RISK_POLICY s.5, pump's user volume account): until verified the planner charges it as never recovered, s.13 item 2 |
| Seed | one `sd` id per order from the Rng in app/, stored in the fill; the planner and the executor never choose it. Same seed, same reads: same fill (golden replay) |
| Restart | an order found `approved` or `submitted` at boot: failed, every allowed attempt charged base and priority (worst case, outcome `restart`), C67 |
| 2x shadow (8i) | same decision and seed; its own read at 2L (P3, shed first; a shed read is a failed shadow attempt), halved reserves (the payout cap too), every fee part x2 (not the total), the plan haircut and competition x2, p x2; then held to the 1x fill on the same read and overlay (out the lower, venue fee the higher, a 1x no-fill a shadow no-fill: s.16.1 step 8); never builds a plan or gets a token |

Fails closed: a missing model value, a reserve that does not decode, an unknown venue, a fee config older than 25 slots
at plan time (risk refuses it), a NaN anywhere: no fill. Nothing in the model can make paper better than its floors.

## 5. The reconciler, as far as paper needs it

Paper has no chain balance, so reconciling is checking our own books against themselves, at boot, after every T3 and
every 5 minutes (`execution/reconcile.ts`, pure; `app/reconcile-tx.ts`, read-only except the halt and C67):
1. the stored paper SOL equals deposits plus every position's cash flow, and `checkConservation` passes;
2. every order `landed`, `failed` or `expired` has exactly one fill, and every fill an order in one of those states;
3. per order the cost lines sum to its fill, and per position the fills sum to its stored columns;
4. no `submitted` order older than 120 s that no running paper run holds (an in-memory set): it is failed as at a
   restart, with an alert;
5. no `opening` position whose buy order has a fill.
Any mismatch sets `paper-ledger:paper` (lifted only at the server), alerts `bug`, latches entries; exits continue.
Chain reconciliation (wallet SOL and token accounts, RECONCILE_MISMATCH) is Phase 8.

## 6. The decision log

Records, one JSON line each, after the database commit: entry and exit intents (strategy, mint, window, reason codes,
the numeric inputs, `inputsAsOf`); risk decisions (approved or the stage and reason codes, size, `limitedBy`,
`binding`, slot, config version); the order (kind, inAmount, expectedOut, minOut, slippage, fee, CU limit and price,
tip, rent, attempts, quote slot, the first 16 hex characters of the plan hash); each attempt (n, read slot, outcome,
fees, quoted out, roll, p); the fill and its cost lines; the settlement (position status, tokens, basis, realized,
paper SOL); refusals (codes); KILL, halts, latches and breakers set or cleared; reconcile results; boot; each owner
command (name, outcome code, the parsed path and value of /set); Telegram events as counts. With the database rows it
lets `/why` explain a trade in one message (s.7).

Never records: keys, the bot token, the approval MAC, environment values, URLs, error messages (codes only), message
texts, Telegram ids or names of anyone, another person's address of any kind (FOMO users, creators, holders), other
people's transaction signatures, simulation results or log lines (the sell probe logs mint, counts and outcome code
only, CHAIN_DESIGN s.33 security 6), floats. D13: the only address fields are `mint` and `pool`, typed, each equal to
the position's or the plan's own; every other text passes the new address scan (`addressLike`: a base58 run of 32 to
44 characters) and the secret filter with its 64 KiB input cap and the BIP39 check (C30).

Format and bounds: `stringifyLossless` (bigints as digits), keys sorted, ASCII only, LF. Codes `^[a-z0-9:._-]{1,64}$`,
at most 16; `nums` keys `^[a-z][A-Za-z0-9]{0,31}$`, at most 32, values bigint or safe integers. A line over 4,096
bytes or refused by a filter becomes a stub (`kind`, `ref`, code `line-too-long` or `line-refused`) and an alert.
Files `data/logs/decisions-YYYY-MM-DD.jsonl` by the line's UTC day, folder 0700, files 0600 (POSIX), opened for append,
no links followed (lstat, `nlink` 1); `fsync` after fill, settle, flag and owner lines. At most 32 MiB a day: beyond,
the log stops for that day, alerts once and latches entries. Rotation at the first line of a new day deletes only
regular files of the exact name pattern older than 14 days. At most 14 x 32 MiB = 448 MiB; the disk check (DISK_DB at
300 MB free) still applies. A failed write latches entries (`decision-log`) and alerts; exits never wait for the log.
`seq` rises by one per line per process, so a gap shows.

## 7. Telegram, basic

Scope now (8g, 8h):

| Command | Does | Confirm |
|---|---|---|
| /help, /status, /positions, /pnl, /limits, /strategies | read-only, from the database and the engine's memory | no |
| /trades [n] | the last n (1 to 10) orders, one line each | no |
| /why id | one trade (order or position id) in one message: intent codes and numbers, decision, plan, attempts, fill, costs, position after | no |
| /set path value | `setTx` (6e-4); path from the TunablePath list exactly, value digits only (`^[0-9]{1,20}$`, no sign, dot or exponent) | yes |
| /rollback | `rollbackTx` | yes |
| /cancel path | `cancelPendingTx` | no (it only drops a waiting change) |
| /resume peak, streak or pause | `resumeTx`; only these (D4 4 and 5, D15); pause since step 3k-2 | yes |
| /pause, /kill, /panic, /sell id | step 3k-2 (PHASE3_DESIGN s.24.6 and s.24.19) | all but /pause |

Later, each with its own design and D14 review: /off and /paper (Phase 4), /health (with the health loop), /proposals, /approve, /reject, /report
(Phase 5), the weekly database copy (Phase 7), /golive and /withdraw (Phase 8).

The owner check (`telegram/auth.ts`, the only maker of `OwnerUpdate`):
- a message counts only if `chat.type` is `private`, `from.is_bot` is false and `chat.id == from.id ==` the paired id,
  compared as exact bigints (ids parsed losslessly); a callback only if `from.id` and `message.chat.id` both equal it;
- everything else is dropped without a reply and counted; an hourly alert gives the count only (never an id or text);
- before pairing, only `/pair CODE` from a private chat is looked at: sha256 of the code against the stored hash with
  `timingSafeEqual`, 10 minutes, 5 wrong tries in total burn it; success stores `from.id`, burns the code and writes
  `owner:pair` (actor `owner-telegram`). Codes come only from `fomo pair` at the server TTY (repo-pairing.ts, cli/;
  the command itself with the ops step). Re-pairing only at the server, announced in the old chat;
- the update offset is stored before a batch is handled (at most once: a crash can drop a command, never run it twice);
- `allowed_updates` = message, callback_query; unknown update kinds are dropped.

Confirmations: a `cf` nonce (35 characters; `callback_data` `c:<nonce>` or `x:<nonce>`, under 64 bytes), single use,
60 s by the guarded clock, used in its own transaction before the owner transaction runs; expired or used: "expired,
send the command again". The reply is built from the outcome (what applied, waits, was cancelled, kept, demoted or
restarted: s.17.15), from templates only.

Rate limits: 20 commands a minute and 3 confirmed actions per 10 minutes (beyond: one "slow down" reply a minute,
nothing done); `getUpdates` long poll 25 s, limit 20, one in flight, backoff 1 to 60 s with jitter on errors; outbox one
message per 1.2 s; a 429 waits `retry_after` (at most 600 s).

The outbox: alerts arrive through the AlertSink, which only pushes onto a bounded memory queue (500) and never throws
(s.16.14 risk 9); the loop moves them into the `outbox` table in its own transaction, coalescing one code within 10
minutes into one line with a count. Every text passes the secret filter (input cap) and the address scan before it is
queued (s.16.15 security 3); a refused one becomes "alert <code> (text withheld)". Texts at most 1,000 ASCII
characters, `parse_mode` unset, link previews off, a short mint (4 + 4 characters), no third-party text, no link in
paper (no signature exists). Over 500 queued: the oldest info rows are dropped and counted. Sent rows are kept 7 days.
30 minutes without a successful send or poll opens TELEGRAM_DOWN (entries off, D4 7), closed after 5 minutes reachable.
A 409 means a second poller or a webhook (token leak, A4): fatal alert `telegram-conflict`, polling stops for good and TELEGRAM_DOWN stays open;
the process goes on, for sales do not need Telegram (P186).
A 401: the token is wrong or revoked: TELEGRAM_DOWN and stop polling.

Must never be possible from Telegram (each pinned by a test or an architecture rule):
- clearing KILL or its 15-minute wait (D6), lifting any halt but the peak and streak ones (D4 4, 5; D15's
  `day-state-error` and the clock, disk, paper-ledger halts are server-only), refusing to start being bypassed (D12);
- confirming or clearing a held "+50%" jump: app/owner.ts and app/telegram-loop.ts cannot import app/jump-tx.ts,
  repo-jump.ts or repo-observe.ts (restricted already), the day_state write rule refuses the five jump columns outside
  their two files (review W security N1, done), and a canary that app/owner.ts importing app/jump-tx.ts fails (review W);
- writing a mode or anything live, a withdraw, an address, a provider, a hard cap, a less pessimistic paper model
  (setTx refuses it), re-pairing, reading a secret, running a command for anyone but the paired id;
- an `owner:*` audit row before the owner check (s.12.1), or with the actor `owner-server` (review W2 security 1).

## 8. Failure modes

| What fails | Detected by | What the bot does |
|---|---|---|
| Pool read fails or is shed at the fill | null read, error | failed attempt with fees; never a fill at the decision quote |
| Node lags (old state at t + L) | context slot below quoteSlot + ceil(L/400) | `read-early`, failed attempt with fees |
| Window passes | feed slot, read slot above quoteSlot + 150 | no further attempt; a late one charged; order `expired` |
| KILL, halt, pause or daily stop during a buy | the gate before every attempt | stop, order failed with fees so far; entry still counted |
| Model value below its floor | clamp in app/ | the floor is used; bug alert |
| Planner returns a bad plan | validatePlan, T1 re-check | refused and recorded; never sized again in the same window |
| World moved between preview and T1 | T1 `in-amount-above-sized` etc. | refused, recorded, that window's intent spent (fail closed) |
| Duplicate or replayed settlement | fill row exists | `duplicate`, nothing written |
| Ledger rule or conservation fails in T3 | LedgerError, re-read check | rollback, `paper-ledger:paper` halt, bug alert, latch; exits go on |
| SQLite busy at T3 | busy | 5 retries in 10 s; then latch, alert; reconciler fails the order |
| Crash between T2 and T3 | order `approved`/`submitted` at boot | failed, every allowed attempt charged (C67); a failed buy also abandoned |
| Clock steps back | guarded clock | books at max(now, openedAt); never throws (C29) |
| A plan asks more than 3 attempts | T1's re-check (`attempts-above-allowed`); executor check as a backstop | refused at approval; the backstop runs at most 3 with a bug alert (C59) |
| Exit fee budget spent | cost lines per Athens day | automatic exits `not-run`, alert; owner's /sell (later) unaffected |
| Decision log cannot write, is full, or a line is refused | write result, 32 MiB, filters | latch entries and alert / stub line and alert; exits never wait |
| A third-party address reaches a line or a message | `addressLike`, secret filter | stub line or withheld text, bug alert |
| Telegram unreachable 30 min | send and poll results | TELEGRAM_DOWN: entries off; outbox keeps retrying |
| Telegram 409 Conflict | status | fatal alert, `onFatal`: a second instance or a leaked token (A4) |
| Telegram 401 | status | TELEGRAM_DOWN, polling stops, alert in the log |
| Telegram 429 | status, `retry_after` | wait (at most 600 s); outbox keeps order |
| Malformed or huge update | strict decoder, 1 MiB cap | the batch is dropped, offset still moves, counted |
| A stranger writes to the bot | owner check | dropped silently, counted hourly |
| Pairing code guessed | 5 tries in total, 10 min | code burned; new code only at the server |
| Command flood or tap replay | rate limits, single-use nonce | "slow down" / "expired" reply; nothing done |
| Alert sink throws | sink contract | it cannot (memory queue); if it does, latch as a bug (built rule) |
| Reconcile mismatch | s.5 checks | `paper-ledger:paper` halt, alert |

## 9. Conditions from earlier reviews placed here

| Condition | Source | Step |
|---|---|---|
| Settlement books at max(now, opened_at), never throws on a clock step back; one settlement per order | STORAGE s.12.1, C29 | 8a, 8e |
| T3 gets its own reviewed writers and write rules; position writes pinned; max_spend cleared; readBook rebuilds settledOrders | s.15.15, s.15.18 (S risk 5) | 8a |
| The order-status writer in its own restricted file; failed or expired only when it can no longer land (paper: the run ended) | s.15.15, s.15.18 | 8a, 8e |
| Landed move and settlement in one transaction (no landed-but-unbooked sell) | S risk 3a, C52 | 8a, 8e |
| A failed buy's abandon in the same T3 transaction as its settlement | S risk 2, C48 | 8e |
| Paper orders still submitted at boot become failed, fees charged; T3 settles an opening that has an order | ARCH s.4 (e), C67, s.16.16 | 8f |
| Exit fee budget per Athens day and the 2-day stop from cost lines (replacing the lifetime `failed_fees`) | C55, s.16.11 D5 | 8f |
| Exit plan size tied to fractionBps in the exit planner | K risk 9, C8 | 8d |
| A hard cap on attempts in the execution step | L risk 4, C59 | 8c, 8e |
| Market facts from the engine's own venue read, tested with plan and market made by separate code | review U risk 2 | 8d |
| Rent read once per size and cached | review Z risk 7 | 8d |
| Quick_check of the pre-migration copy before migration 2; no ALTER | C16; s.13.1 security 3 | 8a |
| Pause-lift and mode-raise tripwires in migration 2 | s.13.1 (Q risk 5) | 8a |
| BIP39 word check and the secret filter's input cap before it guards a log line or a Telegram message | s.12.1, C30 | 8b |
| No third-party address or signature logged; the address scan built | CHAIN s.33 risk 7, security 6; D13 | 8b |
| Paper model floors, rent, look-ahead, 2x never better (pessimism tests) | TEST_PLAN s.9 | 8c, 8e, 8i |
| The bot token registered as an own secret at its own start | C21 | 8g |
| app/owner.ts exports only the verified-update handler; its one wiring file named in RESTRICTED_FILES | s.13.1 security 1b, C37 | 8h |
| `owner:*` rows only after the Telegram owner check | s.12.1 | 8g, 8h |
| The owner's actor fixed by the importer, with canaries | s.17.16 W2 security 1 | 8h |
| Command handlers cannot touch the jump fields (canary) | s.17.16 security N1, contract 3 | 8h |
| The Telegram alert sink queues and never throws | s.16.14 risk 9 | 8h |
| The alert boundary runs every text through the secret filter | s.16.15 security 3 | 8h |
| Readers for "explain any trade" (`readOrder` with its plan, `readDecision`) | s.15.15 | 8a, 8h |
| The reply from the owner commands' outcomes | s.17.15 | 8h |
| Base URL a code constant, token in the path only at call time, method and status only in errors, timeouts, size cap, strict decoding, offset after each batch, 429 and 409 handled, canary tokens on every error path | THREAT_MODEL s.6 item 5 | 8g |
Carried, not due here: the exit loop's conditions (CHAIN s.17 risk 2, s.25 Phase 3 risk 2, s.16.14 risks 6 to 8), the
health loop's (C63, W1 security 3), the run loop's (W1 risk 2 and security 4), the owner's /sell exemption (review U),
the proxy refusal at the start command (review X security 1, it covers telegram/transport.ts too), Phase 8's expiry rule
(AB risk 6: paper never calls `provablyExpired`; its windows are the model's). Optional follow-up kept open: repo-orders
writers restricted to app/approve-tx.ts (s.16.15 security 2).

## 10. The split (D14: both reviewers and planted bugs for every sub-step; reviewed in pairs as before, each alone if asked)

| Step | Contents | Tests to write first | Planted-bug targets | Depends |
|---|---|---|---|---|
| 8a | migration 2 and its pin, C16; repo-settle.ts, repo-explain.ts; write rules and canaries; `readBook` from fills | each pinned status pair and the refused ones (`status = ?`, `'stuck'`, back to opening); sol compare-and-set refuses a stale value; one fill per order; no UPDATE or DELETE of fills, attempts, cost lines; the two tripwires refuse an engine row and pass the owner's; a pre-migration copy that fails quick_check refuses | status literal, the sol WHERE, the fill PK, a tripwire's action name, the max_spend clear | - |
| 8b | `assertNoSecrets` input cap and BIP39, `addressLike`; ops/decision-log.ts; app/decisions.ts | a 12-word phrase in any case or separator refused; 64 KiB + 1 refused unread; a 32 and a 44 character base58 run refused, 31 passes, mint and pool fields allowed only when equal to the plan's; line at 4,096 and 4,097 bytes; day rotation and 14-day delete of only matching names; 32 MiB stop and latch; fsync kinds; no float, no message text; Windows path handling | the cap, the run lengths, the pattern of deleted names, the latch on failure, the fsync list | - |
| 8c | execution/paper-model.ts; `PURE` for execution/; Rng `sd` ids | TEST_PLAN s.9 as properties (1,000 cases): a fill never better than the exact math minus competition; 2x never better than 1x; floors clamped; fees on the requested CU limit, tip only when landed; p rises when clamped, capped at 9,500; roll deterministic by seed and n; overlay makes a round trip lose at least the fees; bad reserves give no fill | the competition rounding, the clamp extra, `>=` of the roll, the overlay signs, the fee max | 8a types |
| 8d | planner.ts; app/entry-step.ts, app/exit-step.ts | plan and market made by separate code (review U risk 2); the plan passes T1 on a fresh snapshot and is refused when the world moved; fraction sizing and close-after only on a full, agreeing holding (C8); cuPrice within the landing-spend and CU caps; rent from the cache, refused while unknown | the fraction base, the close rule, the cuPrice cap, a market fact taken from the plan | 8c |
| 8e | paper-exec.ts; app/settle-tx.ts (T3); app/paper-step.ts | the gate before every buy attempt and none for exits (invariant 21); read-early, read-failed, window-passed, below-min-out; at most 3 attempts; golden replay of fixed reads and seeds to the lamport; T3: duplicate, failed buy abandoned in the same transaction, conservation failure halts and writes nothing, clock behind openedAt books at openedAt, busy retries; a fault at each write leaves nothing | the gate call, the window arithmetic, the attempt cap, the abandon, the re-read comparison | 8a, 8c, 8d |
| 8f | reconcile.ts, app/reconcile-tx.ts (boot C67, periodic); exit fee budget from cost lines | each of s.5's five checks alone; an order left submitted at boot is failed with worst-case fees; the Athens-day budget at 3,375,000 and the 2-day stop across a DST day; a failed exit raises exitSeq at the next T1 | each check's comparison, the worst-case count, the day boundary | 8e |
| 8g | researcher re-verification first (s.11); telegram/transport.ts, updates.ts, auth.ts; migration 3, repo-telegram.ts, repo-pairing.ts; architecture changes | canary tokens never in any outcome, event or line; redirect refused; size cap mid-body cancels the stream; strict update decoding (extra, missing, float ids); the owner check on every field (group chat, bot sender, other id, callback from another chat); pairing: constant-time, expiry, 5 tries, burn; offset stored before handling | each owner-check comparison, the try counter, the token's registration, the offset order | 8b |
| 8h | commands.ts, format.ts, app/owner.ts, app/telegram-loop.ts | each command's reply from its outcome; /why fits one message for the largest trade; confirmations single use and 60 s; rate limits; outbox coalescing, 429, 30-minute TELEGRAM_DOWN; withheld text on a filter hit; every never-possible item of s.7 | the actor literal, the nonce reuse, the rate counters, the filter before enqueue | 8g |
| 8i | the 2x shadow: repo-shadow.ts, app/shadow-step.ts | shadow never better than the real fill, never an order or token column, shed reads fail the shadow only, the real fill never waits for it | the multipliers, the halved reserves, the P3 priority | 8e |

## 11. UNVERIFIED (designed around; each settled before the step that needs it)

The researcher re-verifies the Telegram Bot API before 8g (VERIFIED_FACTS has only the 2026-11-04 row), from
core.telegram.org/bots/api and /bots/faq, recording each with its source and date:
1. the current Bot API version and every change since 10.3 that touches the items below;
2. the request form: `https://api.telegram.org/bot<token>/<method>`, POST with a JSON body accepted, the response
   content type, and the HTTP statuses used for errors (400, 401, 403, 404, 409, 429);
3. the response envelope: `ok`, `result`, `error_code`, `description`, `parameters.retry_after`;
4. getUpdates: `offset`, `limit` (1 to 100), `timeout` (its maximum), `allowed_updates` and whether it persists
   between calls; the 409 Conflict cases (a second poller, an active webhook);
5. the Update fields used: `update_id`, `message.chat.id` and `.type`, `message.from.id` and `.is_bot`, `message.text`,
   `callback_query.id`, `.from`, `.message.chat.id`, `.data`; the size of user and chat ids (at most 52 significant bits?);
6. sendMessage: `chat_id`, `text` (4,096 characters, counted how), `reply_markup` inline keyboard, the current name of
   the link-preview switch (`link_preview_options` or the older field), no `parse_mode`;
7. answerCallbackQuery's parameters; `callback_data` 1 to 64 bytes;
8. the rate limits (about 1 message a second per chat, the global one) and how 429 reports the wait;
9. the bot token's format, for the redactor's pattern and the transport's check;
10. BotFather's `/setjoingroups` and `/token` (rotation), for the owner guide.
Also UNVERIFIED: the BIP39 English word list (copy only from the official bitcoin/bips repository, its sha256
recorded, before 8b); whether pump or PumpSwap keeps an account of ours and its rent (before 8d's planner, else the
pessimistic charge of s.4 stands); `fs.fsyncSync` and append-only opening on Windows (a scratch test, before the owner's
PC runs paper); real landing rates and latency (Phase 8 measures; the floors stand until then).

## 12. Owner questions

None. Nothing here loosens a rule. Trade-offs to know, not to decide:
- after step 8 the paper engine works end to end only in tests: live data needs Phase 3's pool decoders;
- if the decision log cannot be written, new buys stop until a restart (selling goes on);
- a Telegram command is handled at most once: after a crash at the wrong moment you may need to send it again;
- a paper order cut off by a restart is charged as if every attempt failed, a little more pessimistic than reality.

## 13. Findings in the existing code (for the main session)

1. portfolio/ledger.ts has no `'stuck'` (known, C56). T3 never writes it; the exit loop (Phase 3) needs it.
2. ledger.ts has no cost line for rent a venue keeps: `rentPaid` must be refunded exactly on close. If the UNVERIFIED
   venue account is real, it needs a reviewed ledger field (recommended) or, meanwhile, booking inside `networkFee` with
   a `venue-rent` cost line, so the totals stay right.
3. venues/ holds the math only, no pool decoders, so `PoolReader` has fakes only until Phase 3.
4. `EntryRequest` carries the plan before T1, but sizing happens inside T1: the planner needs a size preview, and
   `readBuySnapshot` takes a `Tx`. 8d needs it to accept a read-only `Reader` (a type change) or a read transaction.
5. STORAGE_DESIGN s.15.11 planned T3's writes in repo-book.ts; this design puts them in a new restricted
   repo-settle.ts (one importer, stricter). The reviewers should confirm the change.
6. core/rng.ts has no seed or nonce id kinds (s.1.1). Done in 8c (s.19).
7. ARCHITECTURE s.2 lists telegram/ as importing "app services"; ALLOWED gives it core/ only, which this design keeps
   (app/ wires it). ARCHITECTURE's line should say so.

## 14. As built in step 8a (migration 2, C16, T3's writers), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy` (421b557 part 1, 3a0ef27 part 2, then the commit of the planted-bug
run and item 4 below); reviewed with 8b in one round (both reviewers, fresh), which also reviews this design (s.0 to
s.13).

Built, tests first:
- storage/schema-v2.ts: migration 2 as s.2 lists it, its sha256 pinned in tests/unit/storage/schema-v2.test.ts; new
  tables and triggers only (no ALTER, DROP, PRAGMA or comment). `fills`: one per order (primary key), naming its own
  order of the same position and kind in that order's final status (a trigger), so T3 moves the order first; a fill
  slot exactly when landed; swap amounts (in, out, venue fee, tip, rent paid and refunded) zero unless landed;
  `cost_multiplier` 1; latency 0 to a day; never changed or deleted. `attempts` (1 to 3) and `cost_lines` (1 to 16,
  of the kinds listed) numbered in order from 1 under their fill (triggers), never changed or deleted.
  `shadow_fills`: 2x only, one per order, never changed or deleted. The tripwires as s.2 change 1 says.
- storage/migrations.ts (MIGRATIONS gains migration 2; C16's `checkCopy`), storage/sqlite.ts (`OpenOptions.copy`),
  storage/repo-flags.ts (`setPaused` writes `engine:pause-set` first), storage/repo-audit.ts (the action listed).
- storage/repo-settle.ts, restricted to app/settle-tx.ts: `markSubmitted` (approved to submitted, paper only, once;
  false and nothing written when not approved), `settleOrder` (s.3 step 5), and the readers `readFill`, `fillsOf`,
  `attemptsOf`, `costLinesOf`.
- storage/repo-book.ts: `readBook` returns `settledOrders`, the orders of its mode with a fill; app/snapshot.ts
  `ledgerOf` copies them into the ledger (a new set). The two callers that only value equity (`readBuySnapshot`,
  `observeDayTx`) pass `VALUATION_ONLY`, an empty frozen set: a valuation never settles.
- The architecture test: write rules for `orders` (only repo-settle.ts moves a status, by the literal pairs
  approved>submitted and submitted>landed, failed or expired), `positions` (repo-settle.ts by s.3's pinned pairs
  only, `max_spend` only cleared and only from opening, `closed_at` set exactly when it closes, the identity, p95
  exit cost and exit number never touched), `ledger_accounts` (repo-settle.ts sets the paper SOL only as
  `sol = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?`), `fills`, `attempts`, `cost_lines` (insert only, from
  repo-settle.ts) and `shadow_fills` (insert only, from repo-shadow.ts, step 8i), each with canaries;
  RESTRICTED_FILES gains repo-settle.ts (from app/settle-tx.ts only) and repo-book.ts may be imported by it.

Differences from s.1 to s.3, for the reviewers:
1. A failed close-account order is the pair exiting>exiting (s.3 step 5 listed only exiting>closed). Per kind:
   a landed buy opening>open, a failed or expired one opening>closed (abandoned in the same settlement); a landed
   sell open>open, open>exiting or open>closed, a failed one open>open; a landed close exiting>closed, a failed one
   exiting>exiting. Any other pair is refused, `stuck` and back to opening included.
2. `venue-rent` is a seventh cost kind: s.13 item 2's interim booking of a venue-kept account's rent inside
   `networkFee`. The fill's network fee is the sum of its base, priority and venue-rent lines.
3. The paper SOL: besides the compare-and-set in its WHERE, the SOL is read inside the transaction and compared
   with the value T3 read before any write (`row-count` when it changed), so a stale value writes nothing.
4. Every check runs before the first write, each parameter converted (and so refused) before it too, with the
   rules the schema would refuse at a write repeated in code (a fill slot exactly when landed, nothing moved
   unless landed, latency 0 to a day, at most 16 cost lines of the listed kinds, an attempt's outcome, roll and
   p): a refusal leaves nothing written even inside a caller's transaction that catches it.
5. The order status pairs: the schema also allows approved to failed or expired; repo-settle.ts writes neither.
   8f decides how an order left approved at a restart is failed (C67): through `markSubmitted` then a settlement,
   or a new reviewed pair.
6. Deferred: `repo-explain.ts` to 8h (its consumers, /why and /trades); `failedExitFeesOn` and
   `unresolvedExitSince` to 8f (the exit fee budget and the reconciler need them, nothing in 8a does).
7. Not in s.1.1: `attemptsOf` and `costLinesOf` (T3's re-read check in 8e compares them).

Planted bugs (runner `ops/mutate.py`; sets in the scratchpad, the first one kept in docs/drafts until its run):
46 over repo-settle.ts, repo-book.ts, app/snapshot.ts, sqlite.ts, migrations.ts, repo-flags.ts, repo-audit.ts
and schema-v2.ts, 45 caught on the first run. The survivor (five attempts allowed instead of three) passed because
the four-attempt test also had fees that did not match its cost lines, so another check refused it; the test now
refuses four attempts whose fees match (re-run: caught). The run also showed item 4 above was not yet true (a value
the schema refuses, such as a 17th cost line or a negative amount, was refused only at its write, after the order's
status had moved); fixed, with 22 refusals added to the before-the-first-write test and 12 planted bugs on the new
checks, all caught. Tests: TEST_PLAN.md s.3, "Done in step 8a".

## 15. As built in step 8b, part 1 (the secret filter's input cap and BIP39 check, the address scan)

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with the rest of 8b and with 8a (s.14) in one round.

Built, tests first (tests/unit/core/redact-input.test.ts): core/redact.ts gains `MAX_SCAN_CHARS` (65,536) and the
kind `too-long`: longer text is refused with that kind alone, before any pattern runs (C30's cap, counted in UTF-16
code units, so the work is bounded whatever the bytes); the BIP39 word check under the kind `seed-phrase` (twelve
words of the official English list in a row, whatever their case and whatever stands between them; a word is a run
of letters, also split at a capital, so camel case and capitals run together are found); `addressLike(text)`, true
for a run of 32 or more base58 characters. core/bip39-english.ts holds the list (VERIFIED_FACTS s.8, its sha256
pinned by the test).

Differences from s.1.1 and s.6, for the reviewers:
1. The cap is per text (`secretKinds`, so also every stored text, id and code through the storage codec); none of
   those comes near it (stored JSON is at most 8,192 characters). PHASE3_DESIGN's "1 MiB per call" belongs to a
   walk over many strings (Phase 3's `assertNoAddress`), not built here.
2. `addressLike` counts any run of 32 or more (a 45 to 63 character run too: fail closed), not only 32 to 44.
3. Limits, written down: list words run together in one case with no separator ("abandonability") are not split;
   a phrase in another language's list is caught only by the old pattern (twelve lower-case words in a row).
4. For 8b part 2: the bot's own ids hold lower-case hex runs (an order id is `or` and 32 hex characters, an intent
   id `en_` or `ex_` and 40), and about one in eight has no `0` in it, so `addressLike` is true for it. A decision
   line's refs are therefore checked by their own-id shape (a short lower-case prefix, then lower-case hex), and only
   a ref of another shape goes through the address scan; Telegram texts that show an id (8h) need the same rule.

Planted bugs: 19 over redact.ts, 18 caught; the survivor (the kind named twice when both the old pattern and the
word check find a phrase) led to a test (re-run: caught).

## 16. As built in step 8b, part 2 (the decision log and the decision lines), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with 8a (s.14) and 8b part 1 (s.15) in one round.

Built: ops/decision-log.ts (`createDecisionLog`, `DECISION_KINDS`, `LOG_RULES`, `nodeLogFs`), tests first
(tests/unit/ops/decision-log.test.ts); app/decisions.ts (`entryLines`, `exitLines`, `orderLine`,
`createDecisionWriter`), its tests (tests/unit/app/decisions.test.ts) written right after its first draft, not
before it: the one place in 8b where the tests did not come first; they found a real gap (below, item 7). The latch
gains the reason `decision-log` (app/faults.ts). The architecture test: ops/decision-log.ts may be imported at
runtime by app/ only (RESTRICTED_FILES, with canaries).

Differences from s.1.1, s.2 and s.6, for the reviewers:
1. `seq` and `v` are the log's own: `write` takes the line without them (`DecisionInput`), and `seq` rises by one per
   call in the process, so a refused or failed line leaves a gap that shows.
2. ops/ cannot reach app/'s sinks (ALLOWED: core, storage), so the log has no alert sink: `write` returns 'ok',
   'stub' or 'failed' and never throws. app/decisions.ts's writer alerts `decision-line-refused` (bug) on a stub, and
   on a failure latches entries (`decision-log`) and alerts `decision-log-failed` (warn), each alert once per process
   (the latch is sticky until the restart). It writes every line in order, even after a failure.
3. A line with no valid time or kind is not written at all ('failed'): a stub needs both.
4. Refs: the bot's own id shapes (two lower-case letters and 32 hex, or `en_`/`ex_` and 40 hex) skip the address
   scan (s.15 item 4); any other ref must pass it; a stub keeps only the refs that passed.
5. The bounds keep every valid line under 4,096 bytes (a test writes the longest one the filters allow: refs over
   63 characters are key-like runs to the secret filter), so `line-too-long` is a backstop; tests reach it with a
   tighter cap (`tighter`, test only, refused when looser than LOG_RULES).
6. The day of the open file never goes back (a line stamped before it goes into it); the first line of a day, and of
   a process, deletes regular files named exactly `decisions-YYYY-MM-DD.jsonl` dated 14 or more days before it (so
   at most 14 files are kept); a file that cannot be deleted is left (the disk check still applies). Any failure to
   open, write or sync stops the log for the process: a half-written line is never followed by more. On Windows
   (no O_NOFOLLOW) the lstat before the open is the link check; fsync and append there stay UNVERIFIED (s.11).
7. Inputs: only whole numbers (bigints within +-(2^64 - 1)) and booleans under number keys, at most 28 (room for
   the builders' own four), the rest counted in `inputsLeftOut`, never written. As first drafted, a bigint input over
   2^64 - 1 reached the log and turned the whole intent line into a stub; the test that writes every built line
   through the real log found it.
8. Mint and pool: from an approved outcome's checked plan, only when its mint is the request's; a refused entry names
   its request's mint only when it equals its plan's, and no pool; refusals and exits without a checked plan name
   neither. The order line names its own plan's mint and pool. The creator is never in a line.
9. Codes: at most 16 a line, else the first 15 and `more-codes`; a reason that is not a code becomes `bad-code`. The
   plan hash's first 16 hex characters go in as the code `plan:<hex>`. T3's lines (attempts, fill, settlement) come
   with 8e, where T3 is built.

Planted bugs: 49 over decision-log.ts and decisions.ts, 42 caught on the first run. Five survivors were weak tests
(a 65-character code that the address scan refused anyway; an own-id shape of any letters; a non-day name never old
enough; the folder and file modes, which a fresh folder and file already had): each got a test (a code of 65 with
separators; `or` and 32 `g`; `decisions-2025-13-01` and `-2025-02-30`; a folder and a day file made 0755 and 0644
first). Two (a second name refused before and after the open) showed one check repeating the other: the lstat before
the open now refuses only a link (on Windows the only link check, tested with an open that follows links), and the
second name is refused after the open, on the file actually opened. Re-run: 7 of 7 caught.

## 17. Review AG (the design, 8a and 8b): the fixes, and the conditions for later steps

Both reviewers: APPROVED WITH NOTES (REVIEWS.md AG). Nothing settles or logs yet, so no finding can lose money today.

The review AG fix, due before 8e merges (each with a test and a planted bug; then both reviewers re-check):
- R1 (HIGH): `settleOrder` compares the fill with the approved order before its first write: a landed fill's inAmount
  equals the order's `in_amount`, its outAmount is at least `min_out`; a buy's inAmount + networkFee + tip + rentPaid
  is at most `max_spend`; the attempts are at most the plan's `attempts`. 8f's reconciler repeats each check.
- R3 = S1 (MEDIUM): rotation never deletes relative to a day more than one day after the newest day file already in
  the folder (or the open file's), and never the open file or the day before it; a line stamped more than a day ahead
  of the open file's day is refused ('failed': entries latch, alert). A test writes a far-future line and finds every
  file still there.
- R4 (LOW): a compare-and-set on the position's stored amounts (`positionBefore`), like the SOL's.
- S3: ops/decision-log.ts at runtime only from app/decisions.ts (and, when it exists, its one wiring file), canaries.
- S4: refs by a grammar per field: orderId `or` + 32 hex, positionId `ps` + 32 hex, intentId `en_`/`ex_` + 40 hex;
  nothing else (tests then use real-shaped ids).
- S6: no `mint` on a refused entry.
- S7, S8, S9a: the open with O_NONBLOCK on POSIX; the fstat check (a regular file of one name, and the same dev and
  ino as the lstat before the open, or after it for a new file) before any fchmod.
- S10: a copy that fails C16 is renamed `...unsound.sqlite`.
- S11: `addressLike` on text longer than MAX_SCAN_CHARS is true (fail closed).
- S12: in the BIP39 check, tokens of 1 or 2 letters neither count nor break a run.
- R5: confirm no paused version 1 database exists (none is deployed: the bot has never run outside tests), and say so.

Conditions on later steps:
- 8c: a buy stopped by the gate before attempt 1 is stored as attempt 1, outcome `gate-closed`, fees 0; `window-passed`
  charges nothing (R). `sd` and `cf` ids use the exact own-id grammar and pass the filter; a seed never in a Telegram
  text (S).
- 8d: a property test that every valid plan passes `secretKinds` (R8).
- 8e: T3 rebuilds the next ledger from the stored book and the very fill it writes, compares per kind (R2), reads the
  book with readBook inside BEGIN IMMEDIATE (a canary that settle-tx.ts never uses VALUATION_ONLY), one synchronous
  transaction with no try/catch inside, a fault injected at each write (one after the order status moved), the same
  `at = max(guarded now, openedAt)` to the ledger and to `Settlement.at`, a conservation failure rolls back then
  halts, busy retries cannot settle twice; the BuyGate uses the engine's one EntryLatch; a buy's lines are written
  before its T2 redeem; a `boot` line at start; an exit's lines can never stop its run (R). T3's lines carry codes and
  numbers only, mint and pool from the frozen plan, no signature, every built line written through the real log in
  a test (S). Lines are stamped by the guarded clock only (R3).
- 8f: an order left approved at a restart is failed through markSubmitted then settleOrder (worst-case fees, then the
  abandon), never by approved>failed without a fill; `abandonOpening` (repo-book.ts) then requires a fill. The
  reconciler adds R1's checks and check 3 (fills against the position) before live data; the exit fee budget counts
  failed close fees; T3 refusing an order the 120-second rule already failed ends in a halt, never silence (R).
  Reconcile lines carry counts and codes only (S).
- 8g: S2 (NODE_DEBUG, NODE_DEBUG_NATIVE refused at start, with a canary test; the researcher confirms undici's debug
  output); the full bot token and its part after the colon registered as the bot's own protected values before any
  write (C21); the transport's body and anything from strangers never reach a log, alert, error or row (canary of a
  stranger's message and name); the owner check also drops callbacks with a null chat id and messages with
  sender_chat, via_bot, forward_origin, is_automatic_forward or business_connection_id (the researcher verifies the
  names); a pairing code of at least 40 bits, on the TTY only, stored as its hash; until the exit loop exists, a 409
  must not stop exit management (S).
- 8h: ids in Telegram texts only through typed template slots checked by the per-field grammar, never by stripping
  id-shaped text before the scan; /why parses its id by the same grammar; stub counts per kind in /status and the
  report (S13); `decision-log-failed`'s message says new buys stop until a restart (R6).
- Phase 3: `stuck`'s settlement pairs in the same change that writes `stuck`, or no position marked stuck while an
  exit order is approved or submitted (R). Phase 4: each strategy declares a closed list of input keys; others are
  dropped and counted (S5). Phase 8: the log's synchronous writes re-checked so no exit send queues behind them (R7);
  an owner-id binding cannot detect a hijacked Telegram account: commands that raise risk or move funds need a factor
  at the server (S). gitleaks, when approved: allowlist bip39-english.ts by path and its sha256 (S14).

The review AG fix, as built (UNREVIEWED until both reviewers re-check it):
- R1: `settleOrder` reads the order's `in_amount`, `min_out`, `max_spend` and the attempts of its stored plan text
  (the plan's canonical JSON; anything unreadable refuses, so `markSubmitted` refuses such an order too, before any
  write) and refuses, before its first write: more attempts than the plan's; a landed fill whose input is not the
  order's, or whose output is under its minimum; a buy whose input, network fee, tip and rent pass its cap. A failed
  buy's fees alone can never pass the cap: the schema keeps a buy's cap at or above its input. 8f's reconciler still
  owes the same checks.
- R3 = S1: a line more than one day after the open file's day is refused ('failed'; the log goes on, so entries latch
  and an alert goes out through the writer); a line one day before it goes into the open file, an older one into its
  own day's file. A newer day deletes at most one file, the oldest regular day file 14 or more days before the newer
  day, that day never taken later than one day after the newest day file already there; a folder or link under a day
  name is passed over. Reproduced first as a test: one 2199 line in a running log is refused and deletes nothing; a
  process whose first line is in 2199 makes its file, deletes nothing it should not, and the next correct line goes
  into its own day's file. Residual, written down: the far-future file of such a start stays until deleted by hand
  (it is never old enough), and a running log that writes nothing for a whole day refuses the next day's lines until
  a restart (8f's reconcile lines every 5 minutes keep that from happening).
- S3: ops/decision-log.ts at runtime only from app/decisions.ts (8e names its wiring file); a canary for another
  app/ file.
- S4: refs only in their field's grammar (`or`/`ps` + 32 hex, `en_`/`ex_` + 40 hex); ten wrong shapes tested.
- S6: no `mint` (or pool) on any refusal.
- S7 to S9a: the open is non-blocking on POSIX (a FIFO swapped in after the lstat fails at once: tested with a
  real FIFO); the mode is narrowed only after the opened file is found to be a regular file of one name and the very
  file the lstat saw (dev and ino; for a new file, an lstat after the open), so a hard link's other name keeps its
  mode (tested), and a swapped file is refused (tested with an lstat that reports another inode).
- S10: a copy that fails C16 is renamed `...unsound.sqlite` (tested).
- S11: `addressLike` is true for text over 65,536 characters, unread.
- S12: tokens of one or two letters neither count nor break a run (letter and `No1` labels tested; a three-letter
  non-word still breaks one).
- R4: not built here: 8e's T3 reads the stored position with readBook inside its BEGIN IMMEDIATE (an 8e condition
  above, with a planted bug), which makes a compare-and-set on the amounts redundant.
- R5: no version 1 database has ever been deployed: the bot has never run outside tests, so no database can have been
  upgraded while paused.
- Carried as conditions, not fixed here: S2 (8g), S5 (Phase 4), S13 and R6 (8h), R7 (Phase 8), R8 (8d), S14 (gitleaks).
- Planted bugs: 21, 19 caught. A stored plan of 0 or 4 attempts was taken as the limit: now refused as unreadable
  (tested; re-run 3 of 3 caught). Rotation guarded to newer days only: the guard could change nothing (an older
  day's cutoff only deletes what is past keeping), so it was removed, and rotation runs whenever a day file opens.

After the re-check (both reviewers APPROVED WITH NOTES, REVIEWS.md "AG re-check"; UNREVIEWED until they confirm):
- Risk N1 (HIGH, made by R1's fix): T1's re-check refuses any plan over HARD_CAPS.exitAttemptsPerWindow (3) as
  `attempts-above-allowed`, whatever the engine allowed, for buys and exits, so no stored order can hold a plan
  that storage refuses; `planAttemptsOf` stays as the backstop; s.4 and s.8 changed to match (a plan over 3 is
  refused at approval). 8f condition: an order whose stored plan cannot be read is a reconcile mismatch (halt,
  alert), never left approved or submitted.
- Risk LOW: an exit's network fee and tip stay within its order's max spend (tested at the cap and one over).
- Security N2: a running log never reopens an older day: any line stamped before the open file's day goes into the
  open file (tested three days back; the log goes on). Only the next day moves forward.
- Security N1 and risk's residual: while any day file dated more than a day after the opened day is there, nothing
  is deleted (a far-future file a wrong clock left behind stops rotation until the owner removes it), so neither
  far-future restarts (tested with 2150, 2160, 2170) nor a correct restart delete anything then. Residuals,
  written down: such a file also stops normal rotation (old files stay, the disk check applies; 8e's boot line
  names the count of day files dated after the boot's day, an 8e condition); a process started with a wrong clock
  writes into the far-future file until a restart; a running log that writes nothing for a whole day refuses the
  next day's lines until a restart (8f's 5-minute reconcile lines keep that from happening; an injected guarded
  clock for the log is to be weighed in 8e).
- Planted bugs: 7, 6 caught; the survivor was the "newest file before the line's day" filter, which the
  future-file rule made repeat it: removed.

Second re-check, risk-guardian (APPROVED WITH NOTES; N1 and the exit fee bound confirmed). Residuals accepted,
written down: restarts that each start far in the future, a later day each time, can still delete one in-window
file each (only with a clock wrong at every start); a process started with a far-future line files every later
line in that far-future file; a far-future file stops rotation silently, so the log can grow to the DISK_DB
halt. Added conditions: 8d: `planBuy` and `planExit` set attempts to min(allowed, 3), a property test that every
plan passes the attempt check, a planted bug at 4 (an exit asking 4 would now be refused on every try); 8e: venue
rent booked only on the buy, or priced into the exit plan's rent, with a test (else every such exit is refused and
paper halts); 8e or 8h: an alert once a process when rotation skips for a future-dated file, naming the fix (the
owner removes the file); 8e: lines stamped by the guarded clock only, which keeps all three residuals away.

Second re-check, security-auditor (APPROVED WITH NOTES; N2 confirmed). Its N3 (LOW) is fixed: rotation runs only
when a line makes a new day file, so a start on a day whose file is there deletes nothing (a crash loop on a clock
stuck on one wrong day cannot delete a file a start; tested, planted bug caught). Accepted note: a wrong clock that
advances a day at a time in a running process deletes one old file a wrong day (ordinary retention on the wrong
calendar). Review AG is closed: both reviewers APPROVED WITH NOTES at every round; the last fix (N3) is small and is
left for the 8c and 8d review round to confirm.

## 18. A finding in the reviewed 8b code, fixed at the start of 8c (2026-12-01)

Status: UNREVIEWED; goes to the 8c and 8d review round with s.19.

The S4 fix of review AG gave the decision log's refs the grammar `or` + 32 hex and `ps` + 32 hex, but the ids the
bot really makes (core/rng.ts) are `or_` + 32 hex and `ps_` + 32 hex (35 characters, with the underscore). The
tests used the same wrong shape, so they passed. Effect, had it run: every order and settlement line with a real
order or position id would have been a `line-refused` stub with a bug alert. No money effect (the log fails
closed and nothing reads it yet), but the log would have explained nothing.

Fixed so it cannot drift again: core/ids.ts holds the one grammar per own-id kind (`OWN_ID_KINDS`: token,
position, order, intent; `isOwnId(kind, value)`, false for an unknown kind); the log takes its refs by it; the
tests hold every id core/rng.ts makes, and both intent ids of app/approve-tx.ts, to it, and write 64 ids made by
`idFromBytes` through the real log. The tests of the log and of app/decisions.ts now use the real shapes.
Planted bugs: 15, 13 caught on the first run; the token grammar got a test; the other survivor was a grammar check
added inside core/rng.ts that only repeated how the id is built: removed, with the `isIdText` check it replaced,
which repeated it too (the tests hold the tie instead). Re-run:
15 of 15 caught.

## 19. As built in step 8c (the paper model), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with 8d (and s.18) in one round.

Built, tests first (tests/unit/execution/paper-model.test.ts, tests/property/execution/paper-model.property.test.ts,
1,000 cases a property): execution/paper-model.ts, pure. `paperModel` (the config's three values clamped up to their
HARD_CAPS floors, the raised ones named for app/'s bug alert), `latencyMs`, `attemptWindow` (the read floor, the
last feed slot for attempt 2 and 3, the window's end), `attemptFees`, `landedTip`, `bidClamped`, `pFailFor`,
`rollBps`, `rollLands`, `overlayOf`, `fillQuote`, the types of s.2 and `PaperModelError`. core/ids.ts gains the
own-id kinds `seed` (`sd_` + 32 hex) and `nonce` (`cf_` + 32 hex); core/rng.ts draws both (until the secret filter
passes them, as every id) and the `Rng` gains `seedId()`. The architecture test: `execution/` is pure (no I/O, no
clock, no storage at runtime; ALLOWED loses storage), and of node:crypto it may import `createHmac` only (a new
`PURE_CRYPTO` rule), with canaries; the coverage gate holds execution/ to 90% (money code).

Hand-worked numbers the tests pin (Q = 100 SOL, T = 10^15 tokens, a buy of 0.05 SOL at the read's 30 bps):
venue fee 150,000; exact out 498,251,621,566; after 50 bps competition 495,760,363,458; in the shadow (reserves
halved, 60 bps, 100 bps competition) 491,541,407,840 with a fee of 300,000. The roll of seed `sd_0123...cdef`
(twice): 1,755, 8,105 and 5,579 for attempts 1 to 3.

Differences from s.1.1, s.2 and s.4, for the reviewers:
1. The floors hold everywhere: `paperModel` clamps, and every function that takes a model checks and clamps it
   again, so a model made anywhere else can never run below a floor; anything not a whole number in range
   (NaN, a fraction, a negative, a fee over 10,000, a multiplier other than 1 or 2, an extra latency over an hour)
   throws `bad-model`. PAPER_RULES gains `baseFeePerSignature` (5,000, pinned to risk/reserve.ts's) and
   `maxExtraLatencyMs`.
2. Look-ahead: inputs stamped after the decision are refused (`look-ahead`), stricter than s.4's max(0, ...).
3. The shadow: besides s.4's list (fees, priority, tip, p, latency x2, halved reserves), the venue fee rate (at most
   9,999 bps) and the competition are doubled too (the root rule's "2x costs"); the reserves are halved after the
   overlay, the more pessimistic order (a round trip through our own impact can only lose: proven in the notes of
   the property test, tested with 1,000 cases at 1x and 2x).
4. A sell's venue fee is in lamports: the output at fee 0 less the output (on the curve, exactly the fee on the gross;
   on a pool, the SOL the token fee cost). The overlay takes a sell's output (before the competition share, at its largest: C85, PHASE3_DESIGN s.24.17) plus that fee out of the pool: on a pool
   a little more than really left it, pessimistic for any later sell of the position. The competition comes off
   the output after the venue math; the fee is the venue math's.
5. What throws and what is no fill: a read of another venue, pool or mint, a plan that is not paper or not a buy or
   a sell, a malformed plan, overlay, seed, slot, time or attempt number throw a `PaperModelError` (a bug: 8e turns
   it into a failed attempt with a bug alert); a reserve that does not decode, an empty side after the overlay
   (or after halving), a fee of 100% or a curve given for a pool is `bad-reserves`, a complete curve
   `curve-complete`: no fill either way.
6. Extra exports, all pure: `NO_OVERLAY`, `overlayOf` (the overlay from a position's fills: landed buys and sells
   only), `attemptWindow`, `landedTip`, `bidClamped`, `rollLands`, `paperModel`, `PaperModelError`.
7. `Rng.nonceId()` waits for 8g, its first user; the engine's check of its inputs asks for `seedId` from 8e, when
   app/paper-step.ts draws seeds.
8. Review AG's 8c conditions: the `sd` and `cf` grammar and the filter, done; "a buy stopped by the gate before
   attempt 1 is stored as attempt 1, `gate-closed`, fees 0" and "`window-passed` charges nothing" are the
   executor's, carried to 8e (the outcome is in the type); "a seed never in a Telegram text" stays with 8h.

Planted bugs: 73 over paper-model.ts, rng.ts and ids.ts, 68 caught on the first run. Survivors: the curve's
overlay (two: a property only showed that a round trip loses; an exact vector of a sell and a buy on the moved
curve now pins it), a buy's fee rounded down (every vector divided exactly; one that rounds now), a looser nonce
grammar (a test); and "real tokens above the virtual ones after the overlay", a check that could change nothing
(both move by the same amounts from real <= virtual, and halving keeps the order): removed. Re-run: 6 of 6 caught.

## 20. As built in step 8d, part 1 (the planner and the size preview), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with 8c (s.18, s.19) and 8d part 2 in one round.

Built, tests first (tests/unit/execution/planner.test.ts; tests/property/execution/planner.property.test.ts, 1,000
cases each; two new properties in tests/property/risk/approve.property.test.ts): execution/planner.ts, pure:
`planBuy`, `planExit`, `exitSize`, `cuPriceFor`, `PlannerError`. risk/approve.ts: `previewBuy` and its types.

The one design gap found (s.13 item 4, made concrete): the planner needs a size before T1, and T1 sizes inside
itself. A preview that sized with code of its own could drift from T1's. So approveBuy's steps 1 and 2 (the entry
blocks and sizing, each input read once) moved, unchanged, into one internal function, `blocksAndSizing`, that
approveBuy and the new `previewBuy` both call: the preview is T1's own sizing on a snapshot, and T1 still sizes
again on its own and refuses a plan above that (fail closed when the world moved). previewBuy reads no plan, no
quoted output and no simulated units, and issues nothing. A property over the existing 1,000 random approval
cases shows it refuses at the same stage with the same reasons, and sizes the same (size, limit, binding cap,
minimum, attempt fees). 8d part 2 will read its snapshot inside one transaction that only reads.

Differences from s.1.1 and s.2, for the reviewers:
1. The planner cannot import risk/ at runtime (the architecture rule, unchanged), so it does not call
   `validatePlan`: it checks its own inputs (`PlannerError`, code `bad-input`) and builds every field; the tests
   run every plan through `validatePlan` and risk's real `checkPlan` on a context they make apart from the planner.
2. The minimum output is rounded UP (the re-check compares exactly, so a floor rounded down is refused); the CU
   price is p75 (unknown: the most allowed, which costs more fees in paper), at most the price cap and what the
   landing-spend cap leaves after the tip (buys and normal exits; protective and emergency exits have no
   percentage cap); every cap is held to its hard value too; the route is `direct` and must be allowed.
3. Exits: `exitSize` = floor(sellable x fraction / 10,000); the account closes after a sell only when the sell is
   the whole ledger holding and the ledger agrees with the chain (sells in flight make it less); an exiting
   position gets the account close, and one that still holds tokens is a bug (`bad-input`), never a close;
   nothing to sell is `null`. A stuck position is refused until Phase 3 builds `stuck` (s.17).
4. `ExitPlanInput.quotedOut` is the engine's quote for `exitSize(sellable, fraction)`: the caller computes the
   size with the same exported function before it quotes.

Planted bugs: 31 over planner.ts and approve.ts, 25 caught. Survivors: four got tests (the sellable against
min(ledger, chain), the hard CU price caps, a close's expected output, the exact preview minimum); one showed
that a close of an exiting position holding tokens should be refused by the planner (now `bad-input`); and the
close rule's `fraction = 10,000` repeated `size = ledger` (a smaller fraction always sells less): removed. Re-run:
8 of 8 caught.

## 21. As built in step 8d, part 2 (the entry and exit steps), and a finding in reviewed code

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with s.18 to s.20 in one round.

Built, tests first (tests/unit/app/entry-step.test.ts, tests/unit/app/exit-step.test.ts, on the approval world of
tx-world.ts with the real T1, authority and storage): app/entry-step.ts (`entryStep`) and app/exit-step.ts
(`exitStep`), as s.0 to s.3 describe up to T1 (the paper run, T2 to T3, is 8e). execution/paper-model.ts gains
the `PoolReader` and `FeeSource` interfaces (s.2 placed them in paper-exec.ts; the steps need them first) and
`exactOut`: the exact venue math on a read moved by our overlay, no competition, never halved. fillQuote now
prices on the same internal function, so the engine's quote (the plan's expected output) and the fill can never
use two versions of our own impact.

The entry step, in order: nothing while entries are latched, the slot is unknown or the signal is malformed; a
window already decided is a duplicate before anything is read; the engine's own read (P1), which must be of the
verdict's pool, mint and venue; the rent for the account's size from the cache, and the wSOL helper's, else no
entry; the size preview (s.20) on a snapshot read in a transaction that writes nothing; the read and its fee
config at most (planFreshSlots - 2) slots old and not ahead of our slot, else not sent; the quote (exactOut at
the read's buy fee); the plan; T1. A refused preview still goes to T1, planned at the pool's minimum, so T1
records the refusal once and spends the window (later asks are duplicates); a read, rent, freshness, quote or
preview failure runs nothing and records nothing. The exit step: the position, its sells in flight and the exit
caps in one read; only an open or exiting paper position; the read (P0); the overlay from an `OverlaySource`
(8e wires it to the fills); sellable = the holding less the sells in flight; the quote (exactOut at the read's
sell fee, with the overlay); the plan for the exit number T1 will re-read; T1. No flag is read: exits run under
KILL, a halt and latched entries (tested).

Differences from s.1.1 to s.3, for the reviewers:
1. Faults of the steps' own reads are reported at the existing sites `t1-buy` and `t1-exit` (the same handling
   as T1's: busy counting, bug storms, the disk halt); no new site.
2. Freshness is checked before T1 (with a 2-slot margin), so a lagging node never spends an entry's window or an
   exit number on a refusal T1 would make; the read's minimum slot asks the reader for at most 23 slots back.
3. `SafetyVerdict` (Phase 3 makes it) carries the pool, its minimum trade, the new position's p95 exit cost, the
   wSOL helper flag and the token account's size; `AccountRent.rentFor(bytes)` is the cache of review Z risk 7.
4. The pool's real SOL reserve is the read's `quoteReserve` (the curve's decoder fills it with the real reserve,
   Phase 3).

Found by the step's "world moved" test, in reviewed code (risk/blocks.ts, step 6): an entry blocked by a breaker
had the reason `breaker:DATA_STALE`, but stored reasons are lower-case codes, so T1 could not record the refusal:
it became an error (`storage-bad-param`, a bug-class fault; five in ten minutes latch entries until a restart). A
stale-data breaker in Phase 3 would have done exactly that. Fail closed (no buy), but wrong. Fixed: the reason is
`breaker:` and the breaker's name in lower case (`breaker:data_stale`); a test holds every breaker's reason and
every fixed reason to the stored code rule, and a T1 test records a breaker refusal as `blocked`.

Planted bugs: 30 over the two steps, the blocks fix and exactOut, 25 caught. Survivors: weak fixtures (the same
buy and sell fee, the same account and helper rent: now different), a quote one lamport off that rounding hid at
the tested size (a test on a fee-free pool now), the sells in flight (a test with a real order in flight: the
next plan sells the rest and T1 refuses it), and an early "nothing to sell" in the exit step that repeated the
planner's null: removed. Re-run: 5 of 5 caught.

## 22. Review AH (the own-id grammar, 8c, 8d): the fixes, and the conditions for later steps

Both reviewers: APPROVED WITH NOTES (REVIEWS.md, the two AH rows of 2026-12-01); AG's N3 confirmed. Nothing runs a
step on live data yet (no loop calls them), so no finding could lose money today.

### 22.1 The fixes, as built (UNREVIEWED until both reviewers re-check, the same scope)

Each with tests first and a planted bug; the set is in s.22.3.
- a. (security F1, risk 3) One read checker, `checkedRead(read, { venue, pool, mint })` in
  execution/paper-model.ts, called right after every pool read in both steps (and owed by 8e, 8f and 8i after
  theirs). `'wrong-read'`: a venue nobody knows (even when the target names it), or another venue, pool or mint.
  `'bad-read'`: not an object; a slot that is not a bigint from 0 to 2^63 - 1 (both slots); a reserve that is not
  a u64 (both); a fee that is not a whole number of bps from 0 to 9,999 (both sides, `feeBps` an object); a curve
  on a pool, or a pump-curve read without a valid curve (venues/math.ts `curveState`; a complete curve is valid,
  the fill says `curve-complete`). Each field is read once; the result is a frozen copy of what was checked (a
  getter cannot answer one thing to the check and another to the math: tested); it never throws (a throwing
  getter or a Proxy is `'bad-read'`). Both steps are now total: the exported step wraps the body, and anything
  thrown (the planner, the fee source, the id draws, the quote, a signal that throws when read) is the not-run
  `'step-error'`, reported through the fault sink at `t1-buy` or `t1-exit`. `app/faults.ts` `classify` names the
  two execution errors: `PlannerError` is `error:planner`, a `PaperModelError` `error:paper-<code>` (its code
  checked against the new `PAPER_MODEL_ERROR_CODES`; anything else is `error:unexpected`), both a bug of this
  intent (scope `intent`: alerted as a bug every time; five in ten minutes latch entries, the existing bug storm).
  A plain `Error` stays `error:unexpected` (a latch and a bug). Tests: the hostile shapes (a fee of 10,000 or
  -1, a fractional fee, no fee or no `feeBps`, a slot as a number, a negative or 2^63 slot, a negative or 2^64
  reserve, a curve on a pool, a pump-curve read without one or with an inconsistent one) in the checker and in
  both steps; a throwing planner (a p75 that is a number), fee source and id source in both steps, each a
  not-run with its alert; a fault sink and an exit watch that break their contracts; and a property
  (tests/property/app/steps.property.test.ts, 1,000 cases each, a fresh world a case) that neither step ever
  throws, whatever the read, fee source, rent cache, overlay source, id source, signal, verdict or pool.
- b. (risk 1) The overlay per pool: `OverlaySource.overlayOf(positionId, pool)`; paper-model's `OverlayFill`
  gains `pool` (its order's, the plan's) and `overlayOf(fills, pool)` counts only that pool's landed fills. It
  filters a mixed set rather than refusing it, on purpose: refusing would block every exit after a migration
  (the curve buy and the pumpswap sell are two pools). Residual, for the reviewers: after a migration the new
  pool's reserves never held our paper buy (the chain never saw it), so paper is a little better than reality
  there; small (the migrated reserves are the curve's at migration), and the alternative blocks exits. The exit
  step asks for the pool of the checked read. Tests: pool A's fills never move a quote or a fill on pool B; a
  fill without a pool and an empty pool are `bad-overlay`.
- c. (risk 2) app/exit-step.ts tells the exit watch `failed(positionId)` on every not-run after the position read
  that leaves a sellable position unsold: `pool-read-failed`, `wrong-read`, `bad-read`, `stale-read`,
  `overlay-error`, `no-quote`, `step-error` (so five in a row raise `exit-blocked`). Not for `slot-unknown`,
  `bad-request`, `read-error` (the position read itself: a t1-exit fault, which always alerts at an exit site),
  `position-not-sellable` or `nothing-to-sell`. An unreadable overlay (the source throws, or exactOut refuses it)
  is also a t1-exit fault. Tests with a spy exit watch: each case, five overlay errors raising `exit-blocked`.
- d. (security F2) tests/architecture/import-graph.test.ts: chain/http.ts and chain/ws-socket.ts are in
  RESTRICTED_FILES, importable at runtime only from cli/ (the process entry wires them) and re-exported by none;
  `'chain'` is out of execution/'s ALLOWED. chain/client.ts imported one constant from chain/http.ts
  (`MAX_REQUEST_BYTES`): it moved, unchanged, to chain/limits.ts (http.ts imports it from there), so nothing
  imports the two doors. Canaries: execution/x.ts importing and re-exporting each, app/engine.ts, chain/client.ts
  and chain/ws.ts importing them, cli/ re-exporting, and execution/x.ts importing chain/limits.ts (the folder rule).
- e. (security F3) ops/decision-log.ts refuses a code that holds a paper seed or a confirmation nonce anywhere
  in it (each 35-character window checked by core/ids.ts `isOwnId('seed' | 'nonce')`, the one grammar): a
  `line-refused` stub. Tested through the real log with 32 seeds and 32 nonces made by `idFromBytes`, whole and
  inside a code; near-misses pass. The number keys cannot hold one (no underscore), the refs are their own kinds.
- f. (security F4) The exit step checks the position id with `isOwnId('position')`; the step tests use
  real-shaped ids (`ps_` + 32 hex), and six wrong shapes (`ps_open1` among them) are `bad-request`.
- Also fixed: ops/decision-log.ts's header still named the old ref grammar (`or`/`ps` + 32 hex): now `or_`/`ps_`.

### 22.2 Conditions for later steps (from the two AH reports and this fix)

- 8e (risk): the landing roll only through `pFailFor(model, bidClamped(plan.cuPrice, the executor's own p75))`,
  never the planner's word, with a planted bug; no read used before its attempt's `minReadSlot` (`read-early`)
  or after `endSlot` (failed, fees charged, the order expired); attempts at most min(plan.attempts, 3); one
  `seedId()` per order, stored in the fill, never in a Telegram text; a model value below its floor
  (`paperModel(...).belowFloor`) alerts as a bug; the main ledger only ever gets fills of costMultiplier 1.
- 8e (security): every step call wrapped (as the steps now are); an exit's throw alerts and the loop goes on; a
  `PaperModelError`, look-ahead included, is a failed attempt with a bug alert carrying its code
  (`error:paper-<code>`, s.22.1 a); seeds only in attempt and fill rows (never a log code: s.22.1 e); the executor
  takes the pool reader, fee source, gate and timers as interfaces, with a canary that it imports no storage/ and
  no chain/; the entry step's returned request (it holds the creator) is never logged beyond T1's own rows.
- 8e (from this fix): the executor calls `checkedRead` after every read with the plan's venue, pool and mint (a
  `wrong-read` or `bad-read` is `read-failed`, a failed attempt with fees); the `OverlaySource` it wires reads the
  position's fills with each order's pool and calls `overlayOf(fills, pool)`.
- 8f: the reconciler reads pools (when it does) through the same checker; its lines hold counts and codes only.
- 8g: a nonce comes only from `nonceId()` through the secret filter; single use, bound to the owner's chat and
  one action, 60 s, compared in constant time, carried only in the button's data, and never the only factor for
  anything that raises risk.
- 8h: no seed and no nonce in any text (the log refuses them in codes already).
- 8i: each shadow fill clamped to at most its 1x fill (field by field: out no higher, every cost no lower);
  invariant 9 per trade as a property; the shadow's reads through the checker; a shadow fault never delays a main
  exit; the shadow never writes the main ledger.
- Phase 3: the curve decoder fills `quoteReserve` with the REAL SOL reserve (the steps take it as the pool's real
  reserve for the cost rule), pinned by a test; `tokenAccountBytes` from the mint's real Token-2022 extensions;
  the exit pool from the position's own record (the pool its last order used, or the migration's), never the
  exit loop's guess; an account close needs a fresh pool read, so a close without a pool quote (the pool gone) is
  decided then (rent stays locked and the position counts until then), with an alert meanwhile (risk 4).

### 22.3 Planted bugs

49 over paper-model.ts (the checker, the per-pool overlay), faults.ts (the two new classes), decision-log.ts
(the seed and nonce rule), both steps (the checker's target, the wrappers, the blocked set, the exit watch, the
id grammar, the overlay faults) and the architecture test's new rules (run with the architecture test alone):
48 caught. The survivor: the checker's `read === null` test, which the destructuring repeated (null throws there
and the catch makes it `bad-read`): removed, with a comment.

### 22.4 The re-check (both reviewers APPROVED WITH NOTES; REVIEWS.md "AH re-check"), and what followed

Both confirmed every item of s.22.1 (security: F1 to F4; risk: 1 to 3, the migration residual acceptable since
pump migrates fixed reserves and our buy only moves the timing). Their notes, fixed at once (tests first, then
planted bugs: 9, 9 caught), UNREVIEWED until the 8e round confirms them:
- Security N1: venues/math.ts `curveState` read `complete` twice, so checkedRead's copy of a curve could differ
  from what was checked (contained: the math threw, step-error). Now each of the four fields is read once; a
  test with a getter on `complete`; the steps property builds pump-curve reads with a bent curve too.
- Security N2: a code could still hold a seed's or a nonce's 32-hex body bare or under another prefix, and a
  number key a body that starts a-f. The log now refuses any run of 32 lower-case hex characters in a code or a
  number key (it covers the prefixed form, so the window check of s.22.1 e was replaced by it); tests of a bare
  body, `sd-`, `cf:` and a number key.
- Risk: a fill's pool (and the pool asked for) must be a canonical 32-byte address, else `bad-overlay`: a pool that
  could never match would drop that fill silently and make the quote better than reality.
- Risk: `error:paper-look-ahead` latches entries at once (scope latch, bug): look-ahead makes the paper results
  themselves invalid. The other paper-model codes stay a bug of the intent.
- Risk, pre-existing: the entry step's intent read failing (a closed database) now has a test: `preview-error`,
  a t1-buy fault, nothing read.

Conditions added (with s.22.2):
- 8e: an end-to-end exit through the real store whose quote and fill include the buy's own overlay (not zero);
  the executor's sell fill uses `overlayOf(fills, plan.pool)`, the pool of the step's quote; the OverlaySource
  takes each fill's pool from its order row (the plan's pool); a curve read that passed the checker and still
  throws in the math is a failed attempt with a bug alert, never an escape.
- 8g: the button's data checked with `isOwnId('nonce')` before the constant-time compare; no nonce body in any
  log code, number key or alert. 8h: the same for every Telegram text, the bare body included.
- 8e or Phase 3 (security N3): when the process entry file exists, chain/http.ts and chain/ws-socket.ts are
  importable only from that file by name, not from every cli/ file.
- Phase 3 (risk): a position with landed fills but none in the pool asked for may be exited there only when that
  pool is its recorded migration pool; otherwise `wrong-read` with an alert, never the exit loop's guess.

## 23. As built in step 8e, part 1 (the paper executor), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with the rest of 8e and 8f (and the s.22.4 fixes) in one round.

Built, tests first (tests/unit/execution/paper-exec.test.ts): execution/paper-exec.ts, pure (it takes the pool reader,
fee source, buy gate, timers, both clocks and the slot feed as interfaces; the architecture test holds it to
execution/'s rules: no storage/, no chain/, no clock or timer of its own). paper-model.ts gains `attemptDelayMs`.
The run, for each attempt n up to min(plan.attempts, 3): wait until k x n x extraLatencyMs after the run's start;
a buy re-reads the gate; before attempt 2 and 3 the window; then the attempt is sent and pays its base and priority
fee; a swap reads at the floor quoteSlot + ceil(L(n) / 400) (buys P1, sells P0) and runs `checkedRead`; the price
is the paper model's `fillQuote` with the run's overlay; the roll uses p from the executor's own p75.

Hand-worked (the test's run: D = 1,000 ms, the model at its floors, seed `sd_0123...cdef`): read floors 1,008,
1,013 and 1,018, window end 1,150, last feed slots 1,137 and 1,132; each sent attempt 5,000 + 60,000 lamports;
attempt 1 rolls 1,755 (fails at p = 2,000), attempt 2 rolls 8,105 and lands at the read of slot 1,013; network fee
130,000, rent 2,039,280, latency 5,000 ms. Two runs with the same seed and reads give the same fill.

Differences from s.2 to s.4, for the reviewers:
1. `run` returns `{ fill, fault }`, not a bare fill. Any throw (a PaperModelError, look-ahead included, a malformed
   run, a timer or clock that throws) gives `fill: null` and the code (`unexpected` for anything not a listed
   PaperModelError code, read as its own data property). The order then stays submitted; paper-step (8e part 2)
   alerts the code as a bug (look-ahead latches entries: s.22.4), and the reconciler (8f) fails the order after
   120 s with every allowed attempt charged, the restart's worst case (C67). Stricter than s.4's "a failed attempt
   with a bug alert": no fill is ever built after a bug, so nothing can land on a guess. Security's s.22.4 case
   (a curve read that passes the checker and still throws in the math) is one of these.
2. The wait: s.3 said "wait L(n)"; L(n) includes the inputs' age D, which passed before the run started, so the
   executor waits k x n x extraLatencyMs from its start (L(n) = k D + that) and still reads at the floor of the
   whole L(n). The gate and the window are checked after the wait, right before the attempt would be sent.
   **Corrected by P156** (PHASE3_DESIGN s.21.21): it waits (k - 1) x D + k x n x extraLatencyMs, takes the feed's slot,
   waits 1,000 ms more, and reads at the floor F of P156. An unknown slot at the run's start ends a swap after one attempt
   (failed); an attempt whose wait alone would end past the window is not waited for (`read-failed`, expired). The numbers worked by hand above
   are of the old rule; the tests hold the new ones.
3. Not sent, no fees: `gate-closed` (any buy attempt; a gate that throws is closed) and `window-passed` (attempt 2
   and 3; an unknown feed slot counts as passed; the order expired). Both stored with p and roll 0 and null.
4. A read past the window's end was sent and cannot land: stored as `read-failed` with its fees and the order
   expired (no outcome name for it in migration 2's list; `window-passed` stays fee-free, review AG's condition).
   Nothing is priced past the end. Reserves that give no fill are `read-failed` too.
5. p75 is read before each sent attempt; unknown, malformed or throwing: clamped (p + 2,000).
6. An account close reads no pool: it needs a known feed slot (else `read-failed` with fees), rolls, and lands at
   the feed slot (a landed fill needs its slot, migration 2), refunding exactly the run's `rentLocked`; a sell
   with `closeAccountAfter` refunds it too. The tip is charged once, only on landing; rent only on a landed buy.

Planted bugs: 30 over paper-exec.ts and attemptDelayMs (the gate and its throw, the window and its unknown feed,
the fee-free outcomes, the clamp and a throwing p75, the read floor and priorities, read-early, the window's end,
the minimum output, the roll's boundary and attempt, the attempt cap, rent, refund, tip, the wait, a blind close,
the read check, the fault code). First run: 22 of 27 caught (three did not apply: their indentation), the five
survivors each got a test (the minimum output and the roll at their exact edges, the tip, nothing priced past the
end, a forged fault code); re-run of all 30: 30 caught.

Still to build in 8e: app/settle-tx.ts (T3, s.3 and every 8e condition of s.17, s.22.2 and s.22.4) and
app/paper-step.ts (redeem, submitted, run, settle, the lines and alerts; the OverlaySource from the position's
fills with each order's pool; the BuyGate on the engine's one EntryLatch).

## 24. As built in step 8e, part 2a (T3), and a finding in reviewed 8c code

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with the rest of 8e and 8f in one round.

Built, tests first (tests/unit/app/settle-tx.test.ts, on orders made by the real T1 and T2): app/settle-tx.ts with
`markSubmittedTx`, `settleTx` (T3) and `overlayFor`; storage/repo-settle.ts gains two readers, `readSettleOrder`
(the order row, its stored plan's `closeAccountAfter` and pool; a plan text without a boolean flag or an id-shaped
pool is a bad cell) and `poolFillsOf` (a position's fills, each with its own order's pool). T3 runs s.3 steps 1 to 7
in one synchronous transaction with no catch inside (C32, the architecture rule): duplicate; readBook inside the
transaction (a test reads the source: no VALUATION_ONLY, readBook twice); at = max(guarded now, openedAt) for the
ledger and the settlement; applyBuy, applySell (the close flag from the stored plan, never the caller) or
applyClose, a buy that never landed abandoned in the same transaction; settleOrder; then the book re-read,
checkConservation, every Position field compared, the account's totals and time, the settled orders, the buy's max
spend cleared, the stored fill field by field and the cost lines one by one. Cost lines: one per kind that is not
zero. app/settle-tx.ts is importable only from app/paper-step.ts and app/reconcile-tx.ts (RESTRICTED_FILES, with
canaries).

Differences from s.2 and s.3, for the reviewers:
1. The outcome: `settled` carries the fill status and the position status; `halted` carries the fault's code and
   whether the halt was set; `error` carries `busy`. The busy retries (5 over 10 s) are the paper step's, with the
   fill in memory; T3 itself runs once.
2. What halts (`paper-ledger:paper`, a bug alert `paper-ledger` with the code, the latch 'bug'): every bug-class
   fault, a LedgerError and an AmountError: a ledger rule, a malformed fill (new code `bad-fill`), a fill risk did
   not approve, an order not submitted or of another position or kind, a re-read difference (new code
   `settle-mismatch`), an untrusted handle (the halt is tried, fail closed). Not: busy, and the environment's
   faults (a full disk, an I/O error, a closed database), which the fault sink handles (its disk-db halt, latches,
   onFatal). Stricter than s.3's "a ledger rule or conservation": any refusal of a fill is a broken money path.
   The order then stays submitted; 8f's reconciler fails it (s.17: never silence).
3. The fill is read once into a checked copy before the transaction: own-id order, position and seed (a `cf_`
   nonce as a seed halts), costMultiplier 1 only (review AH: the main ledger never takes a shadow fill), whole
   amounts and counts, a UTC time, and no rent paid by a sell or a close (review AG second re-check, risk: venue
   rent is booked only on the buy; tested). settleOrder repeats the order checks; the copy exists so a getter
   cannot answer the check one thing and the write another.
4. New fault sites `settle`, `paper-run`, `paper-exit` (the last one always alerts, as the exit sites do), the
   latter two for the paper step.

A finding in reviewed 8c code, fixed here (UNREVIEWED): the full coverage run failed the paper model's shadow
property ("the 2x shadow is never better than 1x"), 2 of 40 runs of its file. Counterexample: a pump-curve read with
0 real tokens and an overlay that removed 1 token: the 1x refused it ('bad-reserves'), the shadow priced it
(out 0), because `curveAfter` halved the real tokens before checking their sign and BigInt division truncates
-1 / 2 to 0. No money effect (the shadow is step 8i, not built, and its output was 0), but the rule "the shadow
can never price what the 1x cannot" was broken. Fixed: the sign is checked before halving; a unit test of the
counterexample (amounts 0 and 1,000, 1x and 2x) failed before the fix and passes; 48 of 48 runs of the property
file pass. The constant-product `reserveAfter` was already safe (it refuses a halved 0).

Planted bugs: 26 over settle-tx.ts and the two readers (the abandon, the duplicate check, the booking time, the
close flag, the shadow and rent refusals, what halts, each compared field kind, conservation on the re-read, the
seed grammar, zero cost lines, the latch, the halt's name and alert, the submit answers, the overlay's pool, the
plan's flag and pool checks, the fills' order): 26 caught. Removed before the run: T3's own check of the order's
status, kind and position (settleOrder repeats it) and the halt rule's busy exclusion (a busy fault is never a bug);
the rule's fatal exclusion was dropped on purpose, so a fatal bug-class fault now tries the halt too (stricter).

Still to build in 8e: app/paper-step.ts (lines before the redeem; the model and seed read before the redeem;
redeem; markSubmittedTx; the executor made per order with the BuyGate on the engine's one latch, sentinel, the
stored flags, halts and day state, and the breakers in scope; settleTx with the busy retries; the attempt, fill and
settle lines (new builders in app/decisions.ts) and the alerts; the exit watch told of an exit that did not land;
`createOverlaySource` for the exit step through `overlayFor`); the engine's input check asking for `Rng.seedId`; an
end-to-end exit whose quote and fill include the buy's overlay; every built line written through the real log in
a test; the boot line and the log's wiring file (s.17).

## 25. As built in step 8e, part 2b (the paper step), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with the rest of 8e and 8f in one round.

Built, tests first (tests/unit/app/paper-step.test.ts, end to end with the real entry and exit steps, T1, T2, the
executor and T3): app/paper-step.ts, `paperStep(deps, order)` (never throws) and `createOverlaySource(engine)`;
app/decisions.ts gains `settleLines` (each attempt, the fill, the settlement: codes and numbers only, mint and pool
from the frozen plan, never the seed) and `paperRefusalLine`; app/engine.ts asks the Rng for `seedId` at its input
check and hands it out in `ids` (s.17). The step, in order: T1's lines (a buy's before its redeem: tested, 3 lines
before the redeem call); nothing more unless T1 approved; before the token is used, the model from the active
config, one seed (own-id grammar), the latency check (look-ahead), the overlay in T1's plan pool and an exit's rent
locked; T2's redeem (only its frozen plan used after it); markSubmittedTx; the executor made for this order, with
the engine's guarded clock and this order's buy gate; no fill: a fault at `paper-run` or `paper-exit` with the
code, a refusal line, the order left submitted for 8f; T3 with up to 5 retries 2 s apart while busy; T3's lines, an
info alert of the trade (`paper-buy`, `paper-sell`, `paper-close`, codes only), the exit watch told of every exit
that did not land or was not booked.

The buy gate, re-read before every buy attempt: closed by any latch reason, KILL seen, the KILL file (it then marks
KILL seen), the stored KILL (the same), the pause, the low-equity entry stop, any halt, the day state (daily stop,
streak halt, held jump), and a breaker open or in its quiet time whose scope is all, this strategy, this mint or this
venue (never one scoped to live). Tested one by one, with four breakers out of scope that leave it open. Exits get a
gate that is always closed and never asked (the executor asks only for buys).

Differences from s.2 to s.4 and s.17, for the reviewers:
1. `decidedAt` is the paper step's start by the guarded clock, at or after T1's decision, so L(n) is never shorter
   than from T1's own time (more pessimistic); look-ahead is checked against it before the redeem.
2. Everything that can fail is read before the redeem, so a failure leaves the token unused (it expires, and T1's
   opening is abandoned as before). The overlay is read with T1's plan's pool; the redeem checks that plan's hash, so
   it is the frozen plan's pool.
3. The decision writer is contained: were it to throw (its contract says never), the lines are lost, entries latch
   (`decision-log`) and the step goes on, so lines never stop an exit (tested: a sell lands with a writer that
   throws) and a buy then meets T2's latch check (`redeem-refused`).
4. After 5 busy retries the latch is the fault sink's busy storm (each busy T3 is reported; three in ten minutes
   latch `storage-busy` and ask for the disk-db halt); the step adds the `settle-busy` alert. s.3 said "entries
   latch": they do, by the storm, and the disk-db halt comes with it (stricter).
5. A model value below its floor alerts `paper-model-below-floor` (bug), but cannot happen today: the config's
   bounds for `paper.*` are the floors (config/caps.ts), so no stored value is below one; no test reaches it.

Not built in 8e, carried (the reviewers to confirm): the decision log's wiring file (the one file that calls
createDecisionLog, named in RESTRICTED_FILES), the `boot` line at start with the count of day files dated after the
boot's day, and the once-a-process alert when rotation skips for a future-dated file (s.17: 8e or 8h). Nothing
starts the engine yet (no process entry in cli/), so there is no start to write them at; they come with the
process entry and the run loop (8h's Telegram wiring or Phase 3), whichever is first.

Planted bugs: 37 over paper-step.ts and the new builders, then 6 more after the writer was contained (the T1 lines,
the seed and look-ahead before the redeem, the overlay, the rent, the redeem refusal, every gate input and scope,
the retries and their wait, the busy alert, the exit watch, the fault site, the alert code, the no-fill line, the
optional numbers, the error code, realized, the pool): 41 of 43 caught. Survivors, each unable to change a result:
the run fault's ternary (an 'unexpected' code classifies as error:unexpected either way; simplified away) and the
exit gate open instead of closed (the executor never asks the gate for a sell or a close; paper-exec's tests pin
it; kept closed as a backstop).

Two findings while starting 8f, fixed (UNREVIEWED, tests first, each failing before its fix):
- T3 took an account close that pays a tip: portfolio/ledger.ts applyClose books no tip, so the tip would have
  been written as a cost line but never charged to the SOL (paper better than reality). T3 now refuses it
  (`bad-fill`, the halt). The executor charges a landed tip whatever the plan's path (paper-model landedTip), so a
  close plan carrying a tip would now halt paper loudly; the exit planner gives closes no tip.
- A duplicate at T3 inside the paper step (the order settled by someone else while it ran: the reconciler's
  120-second rule or a second run) was returned quietly as unsettled. It now sets the paper-ledger:paper halt with
  a `settle-duplicate` bug alert and the latch (s.17, 8f: "never silence").

## 26. As built in step 8f, part 1 (the paper reconciler), and what changed

Status: UNREVIEWED, on `ccr-e312f94e-wkz3oy`; reviewed with 8e in review AI.

Built, tests first: storage/repo-reconcile.ts (reads only, importable from app/ only: `readReconcileView`, the
paper account, positions, orders with what risk approved and the plan's attempts, CU price and limit or null,
fills, cost-line sums per order and kind, attempt counts; `exitFillsOf` for part 2), portfolio/reconcile.ts (pure:
`paperProblems(view, now, running)`, `RECONCILE_RULES`), app/reconcile-tx.ts (`recoverAtBoot`, `reconcilePaperTx`);
app/paper-step.ts holds each order in a shared `running` set from its submitted mark to the end of its step.

The checks (s.5, with s.17's 8f conditions): conservation; the fills each settled order has (exactly one) and the
order each fill has (one, landed, failed or expired, of the fill's own status); R1 per fill (its order's kind and
position, attempts at most the plan's, a landed input equal and output at least the minimum, a buy's spend and an
exit's fees and tip within max_spend); cost lines per kind equal to the fill (a venue's rent is a network line);
each position's 11 summed columns from its fills as portfolio/ledger.ts books them (a landed sell's tip in tips and
exit fees, an unlanded order's fee in failed fees); no opening position whose buy has a fill; no unreadable plan; no
shadow fill. Stale (check 4): submitted, updated more than 120 s ago, held by no run.

recoverAtBoot (C67): every approved or submitted paper order, an approved one through markSubmittedTx first, is
settled by T3 as failed with min(plan attempts, 3) attempts of outcome `restart`, each its base and priority fee at
the plan's CU price and limit (paper-model attemptFees at k = 1), a new seed; T3 abandons a failed buy itself.
reconcilePaperTx: the view in one read transaction, the checks, the stale orders restarted the same way
(`paper-order-stale` alert), and any mismatch (a restart T3 refused, `settle-refused`, or that could not be marked,
`restart-failed`, included) sets the paper-ledger:paper halt with a `paper-reconcile` bug alert and the latch.
Lines: one `reconcile` line of codes and counts (orders, fills, positions, problems, restarted), no refs.

Differences, for the reviewers:
1. The pure checks are in portfolio/, not execution/ as s.1.1 said: execution/ may not import portfolio/
   (checkConservation), and portfolio/ may import core/ only; the view's types are its own (storage's view is
   structurally the same).
2. Nothing calls recoverAtBoot or reconcilePaperTx yet: no process entry starts the engine (s.25's carried items);
   the run loop or the process entry calls recoverAtBoot after the engine's start and reconcilePaperTx every 5
   minutes, with the paper step's running set. Until then C67 is built and tested, not wired.
3. An order whose plan text cannot be read is a mismatch (halt), never restarted on a guess, and left as it was.
4. A plan text that is not JSON at all throws in the read (a storage catch must rethrow): the reconciler's error
   path (a fault at `reconcile`; error:unexpected latches entries); migration 1's JSON check makes it impossible.

Planted bugs: 31 over the four files, then 7 in a re-run: 7 survivors at first. Three were checks that repeated
each other (the order side's status test, its "an unsettled order has no fill" test, and the fill side's status
test covered one another): the order side now only counts fills, the fill side checks each one's status, and the
re-run catches both. Four got tests (a landed sell with a tip; a stale restart T3 refuses; plan texts with 0 or 4
attempts, no CU price, a CU limit of 0). Re-run: 7 of 7 caught. Part 2 (C55, the exit fee budget per Athens day and
the 2-day stop in T1) is next.

## 27. As built in step 8f, part 2 (C55: the exit fee budget per Athens day and the 2-day stop), and what changed

Status: UNREVIEWED, on `ccr-055c5e5c-450zg2` (from `ccr-e312f94e-wkz3oy`); reviewed with 8e and 8f part 1 in review AI.

Built, tests first: app/caps.ts `exitBudgetOf(fills, now)` (pure; 2c6ac15) and its use in T1 (app/approve-tx.ts exit,
reviewed code): the lifetime `budgetLeft = max(0, 3,375,000 - p.failedFees)` (STORAGE_DESIGN s.16.5.2 item 6, "until
T3") is replaced, inside the same transaction, by `exitBudgetOf(exitFillsOf(tx, p.id), now)`:
- `left`: FAILED_FEE_BUDGET (3,375,000) less the network fees and tips of the position's sell and close fills that did
  not land (failed or expired) whose `at` is today in Athens, never below 0. Landed exits and the buy never count.
- `stopped` (the 2-day stop): the first exit fill that did not land after the last landed one has an `at` 2 or more
  Athens calendar days before today (day names, so the 25-hour DST day is one day; tests across 2026-10-25).
- Either `left === 0` or `stopped`: the 'stopped' result as before (not-run `auto-exits-stopped`, nothing written, no
  exit number used, the exit watch's exit-fee-budget alert); else risk gets `budgetLeft: left` and
  `automaticStopped: stopped` (false there) and refuses `exit-fee-budget` when a plan's worst fees exceed it.
storage/repo-reconcile.ts `exitFillsOf` orders by `at`, then a landed fill before one that did not land, then order id.

Differences, for the reviewers:
1. Looser than the code it replaces, as RISK_POLICY s.3a (owner decision D4) says: the lifetime budget is now per Athens
   day. A stuck position can burn one day's budget on the day of its first failure and another the next day, at most
   2 x 3,375,000 = 6,750,000 lamports before the 2-day stop, where the stand-in allowed 3,375,000 over the position's
   life. The fee reserve holds 3,380,000 per position (s.3a): one day's budget, not two. The second day is paid from
   free SOL (and the other positions' reserve if there is no other free SOL). Risk-guardian: confirm s.3a's reading,
   or ask for the stand-in's stricter rule to stay (then the owner decides, D4).
2. The fill's `at` is the executor's clock reading at the end of its run, stored unchanged (T3's booking time goes
   only to the ledger and the position; corrected after review AI, risk 5: seconds apart, equal for restarts), so an
   exit's fees count on the day its run ended, not the day it was approved. An exit approved at 23:59 with the day's
   budget and ended after midnight is charged to the new day; it still passed the budget it was approved against, and
   the total over two days stays within two budgets.
3. Only settled fills count; an exit in flight does not. Risk refuses any exit while another of the same position is
   in flight or holds an unused token (`exit-in-flight`, C51), and an approved exit's fees are at most its max_spend,
   the worst fees, which were at most `left`: the day's spend never passes the budget.
4. With a tip in the plan (jito: 1,000 an attempt), failed attempts never burn the whole budget (the tip is not paid
   when an attempt fails), so `left` reaches 0 only through tip-less plans; otherwise a small `left` makes risk refuse
   each plan as `exit-fee-budget`, which writes an intent and uses an exit number at every ask (as with the stand-in).
   Carried to Phase 3's exit loop: after an `exit-fee-budget` refusal, ask that position again only on the next Athens
   day or after a passing 5-minute sell simulation (RISK_POLICY s.3a), never every few seconds.
5. Tips of fills that did not land are counted too (the ledger never charges them). Moot (review AI, risk): repo-settle
   refuses a tip on a fill that did not land, so the count is always 0.
5a. Accepted in review AI (risk 3): the failed attempts inside an exit that landed (up to 2 x 125,000) are not counted;
   a landing proves the position sells, and it ends the 2-day count.
6. Ties: fills of one millisecond are in no known order (a rowid can change in a VACUUM), so a landed one is taken as
   the earlier: the 2-day stop errs toward stopping.

Tests (TEST_PLAN s.3 "Done in step 8f, part 2"): the two T1 tests that set `failed_fees` by SQL are rebuilt on real
failed exit fills (T1, T2, markSubmittedTx, T3, own ids, each attempt charged by paper-model attemptFees): 16 x 195,000
+ 57,000 leaves exactly a plan's 198,000 (approved), 57,001 one lamport short (refused `exit-fee-budget`), 60,000 + 17 x
195,000 tip-less is the whole budget (stopped, nothing written); the hour of asks every 2 s on a spent budget; the
budget whole again at 00:00 in Athens; expired exits count, landed exits, the buy and other positions do not; the
2-day stop at 23:59:59.999 on D+1 (not yet) and 00:00 on D+2 (stopped, nothing written), and a landed exit starting the
count again; exitFillsOf's order, ties, freezing, a failed account close, an unknown position.

Planted bugs: 24 over caps.ts, approve-tx.ts and repo-reconcile.ts; 21 caught at first. One got a test (close fills not
read: a failed account close). Two are equivalent: `spent >= budget ? 0` against `>` (0 either way at equality), and
`automaticStopped: false` (T1 returns before risk whenever `stopped` is true; the value stays as risk's own backstop,
and removing the early return is caught, planted bug 12). Re-run: the new test catches it.

## 28. Review AI (the AH re-check notes, 8e, 8f): the fixes, and the conditions for later steps

Both reviewers APPROVED WITH NOTES (REVIEWS.md "AI"): every s.23 to s.27 difference accepted; s.27 item 1 (the per-day
budget) accepted by risk-guardian as RISK_POLICY s.3a's reading. AH's N1 and N2 confirmed.

### 28.1 The fixes, as built (tests first; UNREVIEWED until both reviewers re-check)

1. Risk 1 (MEDIUM) and security 4: an order left approved (its submitted mark failed) was never recovered while the
   bot runs, and an exit one blocked every later exit of its position (`exit-in-flight`). portfolio/reconcile.ts:
   an approved or submitted order updated more than 120 s ago that no run holds is stale (`RECONCILE_RULES.staleOrderMs`)
   and reconcilePaperTx fails it as at a restart (markSubmittedTx, then T3's worst case). Safe: the paper step redeems
   and marks in one synchronous stretch. Test: an exit left approved blocks the next exit, is left alone at 120 s and
   while a run holds it, is failed at 120,001 ms with 3 attempts charged, and the position is sold again.
2. Risk 2: exitBudgetOf counts a fill dated on a later Athens day than now as today's (a clock stepped back across
   midnight no longer gives a fresh budget).
3. Risk 4: the buy gate (app/paper-step.ts) also stays closed unless the strategy's stored mode is paper, and while a
   pause or off of that strategy, or a ban of the token, is in force (stricter than asked: the two bans are the same
   kind of switch). Eight new gate cases, closed and open.
4. Security 1: paperStep reads the order's kind and position id in a function that cannot throw, so a malformed order
   (a null request, getters that throw) is a not-run, never a rejected promise. Five shapes tested.
5. Security 2: the executor copies the plan once and checks and runs only the copy (a getter test: every field read
   once, the fill equal to the plain plan's); a plan that is not an object is `bad-plan`, a run that is not one
   `unexpected` (as before).
6. Security 3: app/decisions.ts `reconcileLine` builds the reconciler's line (codes through the common filter, a copy of
   the counts, no ref); the real-log test writes its four shapes, every reconcile code at once.
7. Docs: s.27 item 2 corrected (a fill's `at` is the executor's end-of-run reading: risk 5); item 5 moot (risk); risk 3
   accepted (s.27 item 5a).

Planted bugs: 21, 21 caught (the stale rule four ways, the later day two, the gate seven, the step's catch three, the
executor two, the line three).

### 28.2 Conditions for later steps (from the two AI reports)

- Before anything calls the reconciler (the run loop or the process entry, 8g/8h or Phase 3, whichever first): at the
  boot recoverAtBoot runs to completion before any paper step, then reconcilePaperTx, and reconcilePaperTx every 5
  minutes, all with the paper step's one shared running set; a test that recoverAtBoot cannot fail an order a run
  holds; the loop catches any rejection of a step.
- The same change brings s.25's carried items (the decision log's wiring file named in RESTRICTED_FILES, the boot line
  with the count of future-dated day files, the once-a-process rotation-skip alert) and security N3 (chain/http.ts and
  chain/ws-socket.ts importable only from that entry file by name).
- With the run loop, and in Phase 3 at the latest (security 5, risk 6): every pool read time-bounded (the chain
  client's timeouts) and raced against the attempt window's end, with a test of a read that never resolves; the
  reconciler alerts on any order a run has held for more than 5 minutes.
- 8g and 8h: every alert text passes the 32-hex rule, the address scan and the secret filter before Telegram; no
  PaperProblem's order or position id in any text; s.22.4's nonce conditions stand.
- 8i: shadow fills never reach settleTx (checkedFill refuses costMultiplier 2; keep the test); the shadow's reads go
  through checkedRead; s.22.2's shadow conditions (each shadow fill no better than its 1x fill, field by field).
- Phase 3: exit `inputsAsOf` stamped by the same guarded clock (a look-ahead refusal must not repeat on every exit);
  s.27 item 4's re-ask rule; the real PoolReader's answers through checkedRead; s.22.2 and s.22.4's Phase 3 items.
- Phase 7: measure readReconcileView's time over the soak and bound it if it ever delays an exit (security 6).
- Before Phase 8: tell the owner plainly that the fee reserve covers one day's exit budget per position and the second
  day before the 2-day stop is paid from free SOL.

### 28.3 The re-check (risk-guardian APPROVED; security-auditor APPROVED WITH NOTES), and what followed

Both confirmed every item of s.28.1 (REVIEWS.md "AI re-check"); risk-guardian found nothing new and accepted the gate's
strategy pause and off and mint ban (stricter, buys only). Security N1 (LOW), fixed at once: a malformed exit whose
`request` or `positionId` getter threw was reported at `paper-run`, not at `paper-exit` (which always alerts). Now
`exitPositionOf` reads `kind` in its own try and, once it read `exit`, stays an exit when a later read throws. The
five-shape test also checks the site (an exit alert for the four exit shapes, none for the throwing kind). Planted
bugs 2, 2 caught. This small fix is UNREVIEWED and goes to the 8g round. Review AI is closed: 8e and 8f are reviewed.

## 29. Step 8g: the Telegram research (2026-12-01) and what it changes

s.11 is settled by the researcher (docs/research/telegram-8g.md; VERIFIED_FACTS s.12): Bot API 10.5 (2026-11-22). The
cloud sandbox cannot reach api.telegram.org, so the transport is tested against a local server only and its first
live answer comes from the owner's machine (VERIFIED_FACTS s.12, UNVERIFIED). What changes in s.7, s.8 and s.10:
1. Decoding (s.10 row 8g "strict"): strict types and presence on every field the bot reads, unknown keys ignored
   (Telegram adds fields in nearly every release and has no version parameter; refusing them would drop the owner's
   commands after a release), unknown update kinds dropped. Ids are JSON integers within +-2^42 (every Telegram id),
   read losslessly and compared as bigints; a float, a string or an id out of range refuses the update.
2. The getUpdates size cap (s.8 "1 MiB"): the server stops adding updates near 4 MiB and one update is at most
   524,288 bytes, so the cap is 5 MiB for getUpdates (1 MiB stays for the other two methods). A body over it is not
   read; the next poll asks with limit 1 (one update always fits), so a stranger can never jam the queue. A batch whose
   JSON is malformed after a complete read: its highest readable `update_id` moves the offset when one can be read,
   else the next poll uses limit 1, and two such polls in a row open the TELEGRAM_DOWN path with an alert.
3. The offset: (the highest id in the batch) + 1, stored before the batch is handled, even when lower than the old
   offset (after a quiet week Telegram restarts ids at random). An id below the stored offset is never a replay.
4. Polling: exactly one getUpdates in flight (a second one ends the first with 409, s.7's fatal path); long-poll
   timeout 25 s, the client's own timeout 35 s; `allowed_updates` = ["message", "callback_query"] sent on every call
   (the setting persists at the server, and updates queued before it can be of other kinds: dropped).
5. The owner check (s.7, s.17 8g) also drops: a message without `from`; a message carrying `sender_chat`, `via_bot`,
   `forward_origin`, `is_automatic_forward`, `business_connection_id` or `guest_query_id`; a callback without
   `message` (10.5's callback_query_mode "auto" or "inline": no chat id) or without `data`. An inaccessible message
   (date 0) still has `chat.id` and is checked as any other. The owner guide: never change callback_query_mode,
   `/setjoingroups` off.
6. Statuses (for 8h's outbox and poller; the transport only reports them): 429 waits the full `parameters.retry_after`
   (whole seconds; the `Retry-After` header when the body has none; 60 s when neither is readable), never retrying
   early; a wait over 600 s alerts. 400 on a send: the row is dropped and counted, a log alert, never retried. 403
   ("bot was blocked by the user") and 401 and 421 (the token or its instance): sending and polling stop, the
   TELEGRAM_DOWN path, an alert in the log. 409: s.7. 5xx, 502, 504 and transport errors: backoff 1 to 60 s with
   jitter.
7. Texts and buttons: `link_preview_options: {"is_disabled": true}` (not the old field), `parse_mode` unset,
   callback_data `c:<nonce>` or `x:<nonce>` (37 bytes of 64). Confirmations stay 60 s (callbacks live 150 s at the
   server). answerCallbackQuery after every press.
8. The token: its form is checked before the transport exists (an id of 1 to 13 digits not starting with 0, a colon,
   30 to 80 characters of A-Z a-z 0-9 _ -, nothing else; Telegram documents examples only, 34 characters), and the
   whole token and its part after the colon are registered as the bot's own secrets first (C21). Every error path is
   tested with a canary token.

The split: 8g part 1 is telegram/transport.ts, telegram/updates.ts, telegram/auth.ts and their architecture rules; 8g
part 2 is migration 3, repo-telegram.ts and repo-pairing.ts. S2 (NODE_DEBUG) waits for the researcher's answer on what
Node's fetch prints.

## 30. As built in step 8g, part 1 (the transport, the decoder, the owner check, S2), and what changed

Built tests first (UNREVIEWED; reviewed with 8h, D14): `telegram/transport.ts`, `telegram/updates.ts`, `telegram/auth.ts`,
`core/runtime-check.ts` (S2), their architecture rules, and telegram/ under the 90% coverage gate. TEST_PLAN s.3 "Done in
step 8g, part 1". S2 is settled by the researcher (docs/research/telegram-8g.md s.11, VERIFIED_FACTS s.12): Node
26.13.0's fetch (undici 8.12.2) prints every request's origin, path and query to stderr when NODE_DEBUG turns on its
undici, fetch or websocket section (any case, lists, wildcards; read once at start), so the token in the Bot API's path,
and an RPC key in a query, would be printed on every request; NODE_DEBUG_NATIVE printed no request data in any run.

What the files do:
- transport.ts (cli/ only): the token's shape checked, then the token and its part after the colon registered as own
  secrets (C21), before the transport exists; one constant base URL, the token joined to the path at call time; three
  typed methods whose JSON bodies are built here (getUpdates: offset, limit, timeout 25, allowed_updates on every call;
  sendMessage: chat id, text, link previews off, no parse_mode, one row of buttons; answerCallbackQuery: the id only);
  `redirect: 'error'`, no credentials, 35 s (the long poll) or 10 s, joined with the shutdown signal; caps of 5 MiB for
  getUpdates and 1 MiB for the others, counted in decoded bytes, the stream cancelled at once past them; a 200 must be
  JSON and UTF-8; any other status is its method and number only, its body read at most 4 KiB and dropped, a 429's
  `parameters.retry_after` (else its Retry-After header) kept as whole seconds; the fetch error dropped unread.
- updates.ts (app/telegram-loop.ts only): s.29 items 1 to 3 and 5. The outcome is a frozen batch of decoded updates
  (message, callback, or refused with a code: unknown-kind, two-kinds, bad-message, bad-callback) and the next offset
  (highest id + 1, refused updates included), or `malformed` with the next offset past the highest readable id or none.
- auth.ts (app/telegram-loop.ts only): `checkOwner(update, pairedId)` and `pairClaimOf(update)`, the only makers of the
  CheckedUpdate brand (OwnerUpdate: `text`, or `tap` with query id, choice and nonce; PairClaim: sender id and the code's
  sha256); drops carry a code only (refused, foreign, not-private, no-sender, bot-sender, not-owner, other-chat, no-chat,
  no-text, bad-data, not-pair). `pairCodeFrom(8 random bytes)`, `pairCodeHash`, `sameHash` (constant time, 32 bytes).
- core/runtime-check.ts (pure, any entry point): `runtimeRefusals({env, execArgv, version})` and `refusalText`.

Differences from s.1.2, s.7 and s.29, for the reviewers:
1. The transport's three methods are typed and build their own bodies (s.1.2 said "three methods"): no file can send
   any other method (deleteWebhook, setWebhook, getMe) through it. sendMessage also holds the wire contract: a chat id
   within +-(2^42 - 1) and not 0, text of 1 to 1,000 characters of printable ASCII and newlines, 1 to 3 buttons with
   labels of 1 to 32 printable ASCII characters and data `c:` or `x:` with an own nonce (isOwnId('nonce')), no other
   button key. The secret filter and the address scan stay at the outbox (8h, s.7): not repeated here.
2. NETWORK_FILES gives telegram/transport.ts `fetch` and `AbortSignal` only (s.1.2 also listed URL and Headers): it builds
   its URL as text. telegram/ is a PURE folder (stricter than ALLOWED alone), its crypto createHash and timingSafeEqual
   only (PURE_CRYPTO).
3. A 421 does not come back as a status: Node 26.13.0's fetch sends a request answered 421 again on a new connection
   (the Fetch standard; a 421 means the server did not process it) and then fails with a TypeError, so the transport
   reports `transport` and the server saw the request once or twice (tested). s.29 item 6's 421 rule (stop, TELEGRAM_DOWN)
   therefore becomes: backoff 1 to 60 s, and the 30-minute rule opens TELEGRAM_DOWN. 401 and 403 are statuses as
   designed. Not seen live (the sandbox cannot reach api.telegram.org).
4. The token's shape also holds 80 characters in all (Telegram's server refuses longer, VERIFIED_FACTS s.12), on top of
   s.29 item 8; `botTokenShapeOk` is exported for its own tests, so the registration test registers two tokens only
   (core/redact.ts keeps at most 32 forms).
5. No request-size guard: every part of every request is checked, the largest valid one is about 2.3 KiB (a test holds
   it under 8 KiB), so a size guard would only repeat those checks (D14: removed; its lines were the only uncovered ones).
   Nor a check of the shutdown signal before sending (chain/http.ts has one): fetch refuses an aborted signal before
   sending anything, which the planted bugs showed (the check removed, the joined signal is what the test holds).
6. A second getUpdates while one is in flight is `busy` and not sent: s.29 item 4's "exactly one" is enforced in the
   transport, not only by the loop (a second poll would end the first with 409, the fatal path). The slot frees on every
   ending (tested after ok, failure and a refused call).
7. retry_after: only from a 429; the body's `parameters.retry_after` when the body is JSON and the value a plain integer
   from 0 to 2,147,483 (a timer's range in seconds), else the Retry-After header in digits within that range, else null
   (the loop then waits 60 s, s.29 item 6). The transport applies no 600-second rule: the loop does.
8. Decoding (s.29 item 1) as built: a malformed batch hands over no update at all; one update id twice, or more than 100
   updates, is malformed; a chat id of 0, a sender id below 1, a text over 4,096 characters, a callback query id outside
   `[A-Za-z0-9_-]{1,64}` (it is echoed to answerCallbackQuery), or callback data of 0 or over 64 UTF-8 bytes refuses the
   update; the foreign markers count by presence, null and false included.
9. The owner check parses a press's data itself (`c:` or `x:`, then isOwnId('nonce') before any compare, s.22.4) and
   hands over the choice and the nonce; a message without text is dropped (`no-text`). The constant-time compare of the
   nonce with the stored confirmation, its single use and its 60 s are 8h's (with repo-telegram.ts, part 2).
10. Pairing as built: a code is 12 characters of RFC 4648 base32 (60 bits, at least the 40 of s.17), read in any case and
    hashed in lower case; the claim needs a private chat whose id is the sender's (`other-chat` otherwise). The tries
    (5 in total), the 10 minutes, the burn and the `owner:pair` row are part 2's and 8h's.
11. auth.ts repeats updates.ts's bound 2^42 (only the loop may import updates.ts at runtime); both are held by tests.
12. The brand rule (`checkedUpdateProblems`, like the time-guard rule) also flags an assertion to a function or
    constructor type that returns the brand (`JSON.parse as (s: string) => OwnerUpdate`): stricter than s.1.2's list.
13. S2 is built as a pure check, not yet wired (no process entry exists): `runtimeRefusals` refuses when NODE_DEBUG,
    NODE_DEBUG_NATIVE, NODE_OPTIONS or NODE_USE_ENV_PROXY is set and non-empty, whatever the value (never parsed, never
    repeated), its name matched in any letter case (Windows); when a Node flag outside `--frozen-intrinsics` and
    `--disallow-code-generation-from-strings` was given; and under any Node but v26.13.0. The research also proposed
    `inspector.url()` as a second check: not built, because node:inspector is a network module (the door rule) and every
    way to open the inspector at start is already refused (execArgv, NODE_OPTIONS); opening it later by SIGUSR1 needs
    the bot's own user (who can read its memory anyway): for Phase 7, consider `--disable-sigusr1` on the start command
    (a reviewed change to the allow-list). The canary test runs real child processes from a clean environment against
    a local server: a positive control (plain fetch under NODE_DEBUG=fetch prints the canary path; if Node ever stops,
    the test fails), 18 refused runs with no request sent and no value or token printed, and a clean baseline poll.

Planted bugs: planted bugs 111, 106 caught: two survivors got tests (the whole token's base64, which its part's forms do not find; content types such as application/jsonp), one was a repeat and was removed (the shutdown check before fetch: fetch refuses an aborted signal itself), two did not apply and were re-run; the re-run 6 of 6.

Conditions for 8g part 2, 8h and the process entry (with s.17, s.22.2, s.22.4 and s.28.2):
- The process entry and any owner command that can reach the network run `runtimeRefusals` first, before reading the
  token or any secret, before any request and before the first log write, and exit with REFUSAL_EXIT_CODE and
  `refusalText` (the owner guide names it); the start command gives no Node flag outside the allow-list.
- The loop stores `nextOffset` before handling a batch (s.29 item 3), also from a malformed batch; after a malformed one
  it polls with limit 1, and two in a row open TELEGRAM_DOWN with an alert; a `busy` outcome is a bug alert; 401 and 403
  stop sending and polling (TELEGRAM_DOWN, alert); 409 is fatal (s.7); 429 waits the full wait (null: 60 s; over
  600 s: alert, TELEGRAM_DOWN); 400 on a send drops the row; transport failures (a 421 among them) back off 1 to 60 s.
- Dropped updates are counted per code only (the hourly alert, s.7); no drop, refusal or batch text reaches a log, an
  alert, an error or a row (the canaries of this step, again through the loop).
- The pairing store compares with `sameHash`, burns on success and after 5 wrong tries in total, expires after 10
  minutes, stores the claim's sender id, and writes `owner:pair` only after a matching claim; codes only from
  `pairCodeFrom` with 8 bytes of the Rng, shown on the server's TTY only.
- A `tap`'s nonce is compared in constant time with the stored confirmation bound to the owner's chat and one action,
  single use, 60 s by the guarded clock; answerCallbackQuery after every owner press.

## 31. As built in step 8g, part 2 (migration 3, Telegram's records), and what changed

Built tests first (UNREVIEWED; reviewed with 8h, D14): `storage/schema-v3.ts` (migration 3, pinned by sha256),
`storage/repo-telegram.ts`, `storage/repo-pairing.ts`, their architecture rules. TEST_PLAN s.3 "Done in step 8g, part 2".
No process entry, loop or command calls them yet (8h and the ops step do).

Migration 3 (new tables, one index, two rows and triggers; no ALTER):
- `telegram_auth`, one row: the paired owner's id (1 to 2^42 - 1) and pairing time; the pending code as its sha256
  only, issued and expiring exactly 10 minutes later, its wrong tries (0 to 4: the fifth burns it), and
  `code_audit_id`, the id of the server row that issued the newest code (kept after a burn).
- `telegram_offset`, one row: the next getUpdates offset, 0 to 2,000,000,000, or none before the first batch.
- `confirmations`: own nonce (`cf_` + 32 hex) as the key; the chat it was opened for; one action (`set` with a
  tunable's name and a canonical value, `rollback`, or `resume` with peak or streak, each with exactly its arguments);
  created and expiring exactly 60 s later; closed once with confirmed, cancelled, expired or superseded. One open per
  chat (a unique partial index).
- `outbox`: reply or alert (an alert with its severity, info, warn, bug or fatal, and a count; a reply neither, but
  maybe a confirmation's nonce for its two buttons); the text 1 to 1,000 characters of printable ASCII and line feeds;
  created, due (`send_after`, never before creation), sent or dropped (overflow or rejected) once, then final.
- Tripwires: a code only right after the server's own `server:pair-code` row (`owner-server`), naming that row's id,
  a newer row than the last code's, with no tries; the code link moves only with a new code; a code keeps its issue
  time (the CHECK ties its expiry to it); tries go up one at a time; the owner (and the pairing time) only right
  after the owner's `owner:pair` row from Telegram (`owner-telegram`), with a non-null owner, burning a live code in
  the same write, within [issued, expiry); a confirmation opens only for the paired owner, is closed once and
  otherwise never changed, and is confirmed only within [created, expiry) while its chat is still the paired owner;
  a message is queued first, then only its count grows until it is sent or dropped once; a queued one is never
  deleted; the two one-row tables are never added to or deleted.

repo-pairing.ts (cli/ only): `newPairingCode(tx, at, sha256)`: the server's row first (detail `{repair}`), then the
code; a new code replaces a pending one; while an owner is paired it is a re-pairing and the owner stays until a
claim matches. Refused, with nothing written, for anything but 32 bytes or the pending code's own hash again.

repo-telegram.ts (app/telegram-loop.ts and app/owner.ts only):
- `claimPairing(tx, at, claim: PairClaim)`: no code: nothing written; outside [issued, expiry) (a clock behind the
  issue included): burned, `expired`; a wrong hash (compared in constant time as hex text): a try, the fifth burns
  (`wrong` with the tries left, or `burned`); a match: `owner:pair` (detail `{repair}`), the owner stored, the code
  burned; `paired` with `previousOwner` (null on a first pairing). Each part of the claim read once.
- `readPairing` (owner, pairing time, the code's times and tries, never its hash), `readOwnerId`.
- `readOffset`, `storeOffset(tx, at, next)` (0 to 2,000,000,000, lower than before too).
- `openConfirmation(tx, at, ownerId, nonce, action)`: only for the paired owner's id, an own nonce, a valid action;
  any open one is closed `superseded` first. `useConfirmation(tx, at, ownerId, tap: OwnerUpdate tap)`: every open row's
  nonce compared in constant time (no lookup by the nonce); none: `unknown`, nothing written; the row's chat and the
  stored owner both the tap's checked id and the time within [created, expiry): `confirmed` with the stored action,
  or `cancelled`; else closed `expired`. `confirmedSince(r, since)` for the 3-in-10-minutes rule.
- `queueAlert(tx, at, {code, severity, text})`, `queueReply(tx, at, {code, text, confirmNonce})`, `nextToSend(r, at)`,
  `markSent`, `markRejected`, `readOutboxCounts`, `pruneTelegram(tx, at)` (finished messages after 7 days,
  confirmations after a day; a queued message never).

Differences from s.1.1 and s.7, for the reviewers:
1. The two audit rows are written by the files that own them, each through `appendAuditRow` with its own literal
   actor and action: repo-telegram.ts `owner-telegram` / `owner:pair`, repo-pairing.ts `owner-server` /
   `server:pair-code` (a new server action; neither is in repo-owner.ts's or repo-server.ts's lists). The
   architecture test gains `AUDIT_ACTIONS` (a file's one action, as a literal type) next to `AUDIT_ACTORS`, and
   audit-chain.ts's importers gain the two files.
2. A code names its server row (`code_audit_id`, strictly newer than the last code's): "the newest row is the
   server's" alone would let one server row stand in for a second code after a burn.
3. Re-pairing: nothing unpairs (no schema path sets the owner to null). A new code while paired leaves the owner
   in charge until a matching claim; the claim returns the previous owner. While such a code is pending, anyone's
   wrong `/pair` counts toward its five tries (a stranger who knows the bot's name can burn it; the owner makes a
   new one at the server): accepted, written down.
4. One open confirmation per chat: a new command that needs a tap supersedes the old one, whose button then
   answers "expired" (stricter than s.7, which did not say).
5. The confirmation's use takes the checked tap's type and the claim the PairClaim type, so only values the owner
   check made can reach them (the brand rule of s.30 holds every other maker out).
6. Outbox policy, as built: alerts coalesce by code and severity (not code alone: a severity is never lowered); after
   one is sent, the next of its code and severity waits until 10 minutes after that send (s.7 said "within 10
   minutes"; measured from the send, so a delayed message does not let a second through at once); at most 500 wait,
   and beyond that the oldest of the least urgent is dropped as overflow, in the order info, reply (stale after a long
   wait), warn, bug, fatal; sending goes fatal, reply (the owner waits for it), bug, warn, info. Rows keep no chat
   id: a message goes to the paired owner when it is sent.
7. Every text is checked again in storage (bad-param, never repeated): the secret filter, the address scan, and any
   run of 32 or more lower-case hex (digits count) that is not exactly the body of a whole order or position id
   (`or_` or `ps_` and 32 hex, with no id character before or after it): /trades and /why show those ids (s.17 8h),
   while a seed's or a nonce's body never passes, bare or under another prefix (s.22.4). 8h's mover must check first
   and queue "alert <code> (text withheld)" instead. A reply's button nonce must name an open confirmation.
8. The migration 2 tests now migrate to version 2 explicitly where they test migration 2 (MIGRATIONS has three).

Planted bugs: 94 (65 over the schema and the repositories, with the schema's pin test left out of that run; 23 over
the new architecture rules, with the architecture test alone; 6 over the id rule of item 7), 80 caught. Three survivors repeated another check and
were removed (the trigger's expiry clause, which the CHECK already ties to the issue time; repo-pairing's byte count,
which hex64Param holds; the message id's safe-integer test, which intParam holds); five got tests (an unpairing that
burns a live code right after an `owner:pair` row; a claim of another kind or none; a 1,001-character clean text; an
address without a 32-hex run in it; the overflow order step by step); five got canaries (a code set without its link,
a pairing time without the owner, an OR before the closed clause, a clause continued by a comparison, a missing
action). Re-runs 7 of 7 and 5 of 5. Of the id rule's six, one survived and cannot change a result: a run counted
in pieces of 32 instead of whole is refused all the same by the check of the character after it; and its own
length test was removed before the run, since isOwnId already asks for exactly 32 hex.

Conditions for 8h, the ops step and the process entry (with s.17, s.22.2, s.22.4, s.28.2 and s.30):
- The loop: before pairing every update goes through `pairClaimOf` and `claimPairing`; once paired through
  `checkOwner`; while paired and a code is pending (`readPairing().code`), an update dropped as `not-owner` may be
  tried as a claim, and nothing else. The old owner is told when a code is issued while paired (the loop sees the
  pending code) and when the owner changed (`previousOwner`); every other message goes only to the paired owner.
- A tap: `useConfirmation` in its own transaction before the owner's transaction, then answerCallbackQuery; a
  `confirmed` result runs exactly the stored action through app/owner-tx.ts with the literal `'owner-telegram'`.
- `openConfirmation` with a nonce from the Rng (8h adds `nonceId()` to it; the secret filter as every id); the 3
  confirmed actions per 10 minutes from `confirmedSince`.
- The outbox mover runs the secret filter, the address scan and the 32-hex rule before `queueAlert`, and on a hit
  queues the withheld text; `markSent` on ok, `markRejected` on 400, `pruneTelegram` at most once an hour.
- `fomo pair` (cli/): `runtimeRefusals` first; 8 bytes of the Rng; `pairCodeFrom`; the code on the TTY only, never in
  a log or a file; `newPairingCode(tx, now, pairCodeHash(code))`; telegram/auth.ts's importers gain that one cli file
  by name (a reviewed change of RESTRICTED_FILES).

## 32. As built in step 8h, part 1 (the command parser, the explain readers), and what changed

The split of 8h (s.10): part 1, `telegram/commands.ts` and `storage/repo-explain.ts` (deferred from 8a, s.14 item 6);
part 2, `telegram/format.ts` and `app/owner.ts`; part 3, `app/telegram-loop.ts`. Built tests first (UNREVIEWED;
reviewed with 8g, D14). TEST_PLAN s.3 "Done in step 8h, part 1".

- telegram/commands.ts (pure, core/ids only): `parseCommand(text)`: `/name` in lower case, then arguments separated by
  single spaces, nothing before or after, no `@bot` suffix, at most 128 characters (a longer text is not read). Only
  s.7's commands: help (and /start), status, positions, pnl, limits, strategies, trades [1 to 10, 5 without one], why
  (an own order or position id by its exact grammar), set (a tunable's name in its shape, `group.name` of 3 to 64
  characters, and 1 to 20 digits within u64), rollback, cancel (a tunable's name), resume (peak or streak). Every
  other name is `unknown` (the commands of later phases among them); a refusal carries a code and the known name only.
- storage/repo-explain.ts (reads only, any importer): `readOrderExplanation(r, orderId)` (an own order id only): the
  order, its intent (codes and plain values), the decision, the fill (null until settled; never its seed), the
  attempts, the cost lines and the position as stored now; `readPositionOrders(r, positionId)` (an own position id
  only; null for none) in the order they were made; `readTrades(r, n)` (1 to 10), newest first (by row order, not a
  clock), each with its fees (venue, base, priority, tip; rent apart) and, when it landed, what it received.

Differences from s.1.1 and s.7, for the reviewers:
1. s.1.1 named the readers `readOrder`, `readDecision`, `readTrades`; built as one explanation per order (what /why
   needs in one read) plus the position's order list.
2. The parser checks a tunable's name by its shape only: telegram/ may import core/ alone, and the planner of
   config/changes.ts refuses an unknown tunable (setTx's refusal is the answer). Leading zeros in a /set value are
   accepted (`^[0-9]{1,20}$`, s.7) and read as the number.
3. A mint leaves the reader whole (an id in the database); s.7's short form (4 + 4) is the formatter's (part 2), and
   the outbox's address scan refuses a whole one in any text (s.31).

Planted bugs: 26, 23 caught. One survivor is equivalent and written down: a case-insensitive command pattern is
refused all the same, because the names are matched against a lower-case list; two got tests (a 21-digit value with
leading zeros; a position with two orders, in order). Re-run 2 of 2.

## 33. As built in step 8h, part 2 (the message templates, the owner's handler), and what changed

Built tests first (UNREVIEWED; reviewed with 8g and 8h, D14): `telegram/format.ts`, `app/owner.ts`, and in support
`core/redact.ts` (the shared text rule), `core/rng.ts` (`nonceId`, address-free ids), `app/decisions.ts` (`ownerLine`,
the stub counts). TEST_PLAN s.3 "Done in step 8h, part 2". No file imports app/owner.ts yet (part 3's loop will).

- telegram/format.ts (pure, core/ only): every text the owner reads: /help, /status, /positions, /pnl, /limits,
  /strategies, /trades, /why of an order or a position, the not-found and refusal replies, the confirmation, the
  outcome replies of /set, /rollback, /cancel and /resume (s.17.15), the press replies, "slow down", the failed reply,
  the alert texts and the withheld text. SOL exactly from lamports (bigint), a mint as 4 + 4, ages not dates (no
  clock here); ids only through `idSlot` (the own grammar and the address scan), codes through the code grammar,
  tunables through their shape; lists cut to fit 1,000 characters with how many were left out, the money lines of
  /why first; every finished text through `messageTextProblem`: a failure is a FormatError ('withheld' or
  'bad-slot'), never repaired; the error names the rule, never the text.
- app/owner.ts: `handleOwnerUpdate(deps, ownerId, update)`, its only function export (with OWNER_RULES and the deps
  types). The read-only commands read in one transaction, format outside it, queue one reply. /set (an unknown
  tunable refused first, the current value read for the question), /rollback and /resume draw a nonce, then in one
  transaction check 3 confirmed per 10 minutes (`confirmedSince`), `openConfirmation` and `queueReply` with the nonce
  for the buttons. A press: `useConfirmation` in its own transaction, then exactly the stored action through
  app/owner-tx.ts with the literal 'owner-telegram' (a /set's value handed back as its digits), and the outcome's
  reply. /cancel at once. A formatter refusal queues the withheld text and alerts `telegram-text-withheld` (bug, no
  latch); any other throw is a fault at the 'owner' site with a "failed" reply when one can still be queued. Every
  command leaves an `owner` decision line (`cmd:<name>`, the outcome code, a /set's tunable in lower case and its
  value). Never throws; a press's query id is always handed back for answerCallbackQuery.

Differences from s.1.1, s.2, s.7, s.17, s.22 and s.31, for the reviewers:
1. A finding in reviewed and 8g code, fixed: an own id whose 32-hex body has no 0 (1 in 8 of them) is a base58 run
   of 32, so the outbox's address scan would have refused every /trades or /why text that showed it. Stripping ids
   before the scan is what s.17 (8h) forbids, so instead core/rng.ts draws such an id again (every kind), at most 16
   draws (was 8; 16 refusals in a row by chance is about 1 in 10^14); tested over 6,000 ids. The grammar is unchanged.
2. The outbox's text rule moved to core/redact.ts (`messageTextProblem`, `MESSAGE_MAX_CHARS`), unchanged, so the
   formatter, the outbox and part 3's mover use one rule; repo-telegram.ts calls it (a test ties the three limits).
3. The handler queues its own reply (s.2 had it return the text and buttons): the confirmation and the reply that
   carries its buttons are one transaction, so neither can exist without the other. It returns the outcome's code and
   the press's query id. It takes the paired id the loop checked the update against (re-pairing changes it).
4. The 3-per-10-minutes check is at the command only: one confirmation is open at a time (a new one supersedes it),
   so the confirmed count cannot grow between a confirmation and its press (tested); a second check at the press
   would repeat it (D14).
5. The architecture's actor rule (s.1.2) is stricter than a literal type: the actor must be written as the string
   literal in each call ('owner-telegram' in app/owner.ts, 'owner-server' in cli/), so neither a variable of the
   literal's type nor an assertion passes; nothing else may call the owner's transactions.
6. /status counts the decision log's stub lines per kind from the writer (`CountingDecisionWriter.stubs()`, S13);
   the weekly report (Phase 5) will use the same counts.
7. /why of a position reads at most its 60 newest orders and counts the rest; /positions and /trades show whole
   order and position ids (35 characters), which /why accepts.
8. Codes from the database are not trusted: a code that holds a 32-hex run, looks like an address or (with its
   neighbours) a seed phrase withholds the whole reply. A code of 64 characters of [a-z0-9-] is itself a key-like run
   for the secret filter, so the longest code a reply can show is 63 such characters (codes the bot makes are short).
9. An owner line for every command, read-only ones included (s.6 lists "each owner command").
10. Written down: the BIP39 check reads a whole reply, so twelve list words in a row withhold it (fail closed). The
    bot's own words could do that only with one- or two-letter codes between them (e.g. twelve "sell" lines whose
    status is such a code); the statuses it stores are whole words (landed, failed, expired, approved, submitted), so a
    real reply does not; a test pins the one-letter case as withheld.

Planted bugs: 59 over format.ts, owner.ts, the text rule, the id draw and the two decision changes, 51 caught. Seven
survivors got tests (the cut note's room and its count of orders not read, at every margin of line length; the
alert's x2; what waits always shown in /limits; an empty list says none; a live position not counted in /status; a
closed position's basis not held in /pnl); re-run 7 of 7. One is equivalent and written down: /why of a position reads
at most its 60 newest orders (the bound on the work); reading them all gives the same text, since what is not shown is
counted either way. The actor literal is the architecture test's (six canaries), not this run's.

Conditions for part 3 (app/telegram-loop.ts), with s.30 and s.31's:
- The loop alone imports app/owner.ts (the rule is in place) and passes `handleOwnerUpdate` the paired id it checked
  the update against, after `checkOwner`; it answers every press with the query id handed back; the memory it passes
  says whether TELEGRAM_DOWN is open.
- The process's one CountingDecisionWriter is the handler's (its stub counts are /status's).
- The alert mover formats with `alertText` and queues the withheld text on a FormatError; alert codes that fail the
  code grammar are queued under one fixed code, never their own text.
- The 20-commands-a-minute limit (memory) and "slow down" at most once a minute are the loop's; the handler's 3
  confirmed actions per 10 minutes stay where they are.

## 34. As built in step 8h, part 3 (the Telegram loop), and what changed

Built tests first (UNREVIEWED; reviewed with 8g and 8h, D14): `app/telegram-loop.ts` (`createTelegramLoop`), and in
support format.ts's pairing, drop and loop alert texts, app/decisions.ts `telegramLine`, the 'telegram' fault site.
TEST_PLAN s.3 "Done in step 8h, part 3". No process entry starts it yet (only cli/ may import it): the ops step and the
run loop do, with the conditions below.

What it does: s.7's poller, pairing, dispatcher, outbox mover and sender, alert sink, rate limits, TELEGRAM_DOWN and the
statuses of s.29 item 6 and s.30 as the file's header says. It is driven by three steps the run loop calls (`pollOnce`,
`sendOnce`, both returning the wait before the next; `housekeep`) and by `run()`, which loops them on the timers until
the shutdown signal; `down()` is TELEGRAM_DOWN and `sink` the engine's alert sink.

Differences from s.7, s.29, s.30 and s.31, for the reviewers:
1. 409 does not call onFatal (s.7 said `onFatal('telegram-conflict')`): until the exit loop exists a 409 must not stop
   exit management (s.17 8g), so the loop stops polling for good, opens TELEGRAM_DOWN (new buys stop), raises a fatal
   alert and writes a line; sending goes on, so the owner is told. The run loop may make it fatal once exits do not
   depend on the process (Phase 3 or 7: to decide there).
2. A 403 on a send is treated as 401 (polling and sending stop): it means the owner blocked the bot (s.29 item 6).
3. The loop's own alerts go into its own memory queue (so they reach the owner when Telegram does) and into `telegram`
   decision lines, not through the engine's sink (which is this loop's sink: it would be the same queue).
4. An alert code that fails the code grammar or the text rule (a 32-hex run, an address) is stored as
   `bad-alert-code`, never as itself, so the outbox's code column never holds one; the text is then the formatter's
   constants and the code, so it passes (s.31's "withheld" path is the handler's, for replies built from the database).
   An alert with an unknown severity is a bug; a hostile alert object is counted as an overflow, never thrown.
5. The outbox holds no chat id (s.31 item 6): after a re-pairing, messages still queued go to the new owner; their
   buttons are refused for him (the confirmation is bound to the old chat). The old owner is told directly, once, by a
   send outside the outbox. A stranger is never answered, a wrong pairing code included (it only counts).
6. A 429's wait is not clamped by the loop: the transport keeps it within 2,147,483 s (s.30 item 7). Reachability:
   a 400 on a send counts as reachable; a 429 neither as reachable nor as a failure; a malformed batch is a failure
   only at the second in a row; a body too large polls again at once with limit 1.
7. TELEGRAM_DOWN's reasons: unreachable (30 minutes), malformed (two in a row), rate-limited (a wait over 600 s) close
   after 5 minutes of successes (any failure restarts them); conflict (409) and unauthorized (401, 403) stay until a
   restart.
8. One update that throws is reported at the 'telegram' site and the batch goes on (its offset is already stored);
   a fault before a poll or a send backs off as a failure.

Conditions for the process entry and the run loop (with s.17, s.22.2, s.22.4, s.28.2, s.30, s.31 and s.33):
- The process entry: `runtimeRefusals` first; the token's shape and registration (the transport does it); the one
  transport into the loop; the loop's `sink` as the engine's AlertSink (the fault sink and the decision writer's
  alerts); the owner deps from the engine's (the guarded clock, the latch, the fault sink, the anchors, the Rng's
  `nonceId`, the process's one CountingDecisionWriter); `rng.unitInterval` as the jitter; `run()` started with the
  process's shutdown signal; `fomo pair` (cli/) as s.31 says.
- The entry gate (the BuyGate and T1's blocks) reads `down()`: TELEGRAM_DOWN stops new buys (D4 7), never exits.
- s.28.2's run-loop conditions (recoverAtBoot, the reconciler every 5 minutes, the decision log's wiring file named in
  RESTRICTED_FILES, the boot line, the rotation-skip alert, chain/http.ts and chain/ws-socket.ts from the entry file
  only) stand.

Planted bugs: 49 over the loop (the offset's order, the limit after a malformed or oversized body, each status, the
429 wait and its 600 s line, the backoff's shape and jitter, reachability and TELEGRAM_DOWN, the command rate and the
slow-down, the press answers, pairing while paired, the notices and the drop report, the prune, the sink's bound and
order, the mover's code check, the buttons, the coalesced count, the 400), 40 caught. Eight survivors got tests (a good
batch between malformed ones; the backoff's exact waits; a jitter out of range waits the longest; a success keeps
TELEGRAM_DOWN closed; the notice and the drop report each once, which coalescing had hidden; a 400's gap); one was a
guard that repeated another and was removed (a success started the five minutes only for a reason that can close, as
the closing check itself does); re-run 8 of 8.

## 35. Review AJ (8g, 8h and the N1 fix): the fixes, and the conditions for later steps

Both reviewers APPROVED WITH NOTES (REVIEWS.md "AJ"): every difference of s.29 to s.34 accepted, but s.34 item 7 as built
(risk 1). N1 confirmed. The fixes, tests first, UNREVIEWED until both re-check:
1. Risk 1 (MEDIUM): TELEGRAM_DOWN by direction. A good poll is the heartbeat (the owner's commands arrive by it): DOWN
   opens after 30 minutes without one, or after 30 minutes in which a due message could not be sent (a send that fails
   or is answered 429 while a message waits; with nothing to send, sending never counts); a warning
   `telegram-poll-failing` after 10 minutes without a good poll, once a run; DOWN closes only after 5 minutes of good
   polls counted from when it opened (a failed poll or a poll's 429 restarts them) and while no due message is failing.
   Tested with the reviewer's P1 (polls failing 60 minutes while sends go through) and P2 (a poll's 429 of 3,600 s,
   sends going through meanwhile), and the send side (failures, and 429s of a minute, for 30 minutes).
2. Risk 2 (LOW): /trades fees count venue rent (inside the fill's network fee, never refunded): a test that a trade's
   fees equal its fill's venue fee, network fee and tip.
3. Risk 3 (LOW): housekeeping (the alert mover, TELEGRAM_DOWN, the notices, the drop report, the prune) runs on its own
   timer, every second, so neither loop's long wait freezes it (tested through run() while the sender waits out a 429).
4. Risk 4 (LOW): the mover takes one alert at a time: a busy or failing database leaves it and every later one for the
   next try; an alert the outbox refuses for itself is dropped alone and counted (`alert-move-failed`).
5. Security 1 (MEDIUM): the start check also refuses NODE_TLS_REJECT_UNAUTHORIZED (unless exactly 1),
   NODE_EXTRA_CA_CERTS, HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, SSL_CERT_FILE, SSL_CERT_DIR and OPENSSL_CONF, in any case
   (review X's list, now held here). Tests: each in any case, the exact-1 pass, look-alikes pass; real child processes
   refuse under each with nothing sent; positive TLS controls with a throwaway self-signed certificate (openssl, skipped
   where it is missing): plain fetch refuses the server by default and reaches it under =0 and under an extra CA.
6. Security 2 (LOW): the brand rule flags a value of type any (a call, a name or a property) where a checked update is
   expected (returned, assigned, passed, in a property); seven canaries.
7. Security 3 (LOW): one 429 sleep is at most an hour, then it asks again (s.29 item 6's "never early" is bounded so,
   on the reviewer's advice; a wait over 600 s still opens TELEGRAM_DOWN).

Planted bugs: 25 over the fixes, 23 caught; the two survivors (a 429 counted in neither direction; closing while a due
message still fails) got tests; then 2 over the new brand rule, the one survivor (calls only) got two canaries; re-runs
4 of 4.

Conditions added (with s.34's, and the reviewers' lists in REVIEWS.md "AJ"):
- The entry gate: the BuyGate (before every attempt) and T1 read `down()`, a read that throws counts as down for
  entries; a test that a sell or a close is approved and runs while `down()` is true; the exit path never imports the
  loop or reads `down()`.
- The process entry: `runtimeRefusals` first (again after any later loading of environment), the token from the
  environment only and removed from it after reading, the transport made at once, before the first log write; no child
  processes or diagnostic reports; a fixed message on a token shape refusal; any rejection of `run()` caught and
  alerted, never an unhandled rejection; `fomo pair` refuses unless stdout is a TTY.
- Phase 3: /pause, /kill, /panic, /sell with their own D14 review; /panic and /sell never depend on TELEGRAM_DOWN or the
  3-per-10 count; no third-party text (token names, symbols) in any slot, a mint only through shortMint, each new slot
  with its canary; 409 made fatal only once exits run independently of the process.
- Phase 7 and 8: `--disable-sigusr1` (a reviewed allow-list change); S2 and the transport checked on Windows and against
  the real API; the owner guide (callback_query_mode unchanged, /setjoingroups off, rotate the token after a 409
  alert); no live entry while no owner is paired; a confirmation never the only factor for a live loosening or a fund
  movement.

### 35.1 The re-check (both reviewers APPROVED WITH NOTES; REVIEWS.md "AJ re-check"), and what followed

Both confirmed every fix of s.35 (risk: probes P1 to P3b and P6 on the real loop; security: the Node 26 docs and two
probes). Their notes were fixed at once, tests first (UNREVIEWED: they go to the 8i round):
1. Risk N1 (MEDIUM): the alert mover. The clock is read once a pass, before any alert: a throw, or a time the outbox
   would refuse (`isTimestamp`), keeps every alert for the next pass. A pass handles at most the alerts it found, so
   alerts pushed meanwhile (the report of the pass's own fault, once the entry wires the fault sink's alerts to the
   loop's sink) wait, and a pass always ends. An alert is dropped alone, and counted, only for its own text or its own
   values (the outbox's bad-param, the time being checked already); two in a row failing end the pass and keep the
   second, so a fault common to all drops at most one a pass; anything else (busy, a broken database, a throw that is
   no StorageError) ends the pass and keeps the queue. Tested with the fault sink wired to the loop's sink (a throwing
   clock, a far clock, a driver throwing TypeErrors, an outbox refusing everything) and with a fault sink that pushes
   two alerts a report while refusals alternate with successes (it throws past 1,000 reports, so a pass that never
   ends fails the test instead of hanging it; the unfixed mover hung the file).
2. Risk N2 (LOW): `down()` reads the times itself (30 minutes without a good poll, or a due message failing 30
   minutes), so it never waits for housekeeping, and reads true once `run()` has ended or rejected, or when the
   monotonic clock throws or gives no number. The owner's /status reads the same function.
3. Security 1 (MEDIUM): the start check also refuses NODE_USE_SYSTEM_CA (Node 24.6+: the system's certificate store),
   any non-empty value, any case; in the unit cases and the child-process refusals.
4. Security 2 (LOW): the brand rule looks inside types, to a depth of 6, each type once: union and intersection
   members, type arguments (a Promise's, an array's, a tuple's), property and index signature types. An assertion to a
   type that carries the brand anywhere is flagged, any assertion to never is flagged, a value whose type is or holds
   any (any[], Promise<any>, a property of type any) is flagged where the expected type carries the brand anywhere, and
   so is an explicit type argument of a call that carries it (`id<OwnerUpdate>(raw)`; not of `new`, so a Map or a Set
   of checked updates is fine). Thirteen new canaries (a holder, an array, a tuple, a destructured holder, a map, a
   promise, a record, a Map's entries, two assertions to never, `as Holder`, `as [OwnerUpdate]`, a generic cast) and
   seven new passing cases (a real update in a holder, an array, a promise, frozen, found; plain arrays and maps of
   parsed values). The whole of src/ passes it. Still a tripwire: a generic helper whose type argument is inferred
   (`const u: OwnerUpdate = id(raw)`) is not seen; review is the guard there.
5. Security 3 (LOW, tests only): the openssl helper gets PATH only, and its temp folder is deleted if the server cannot
   be made or cannot listen.

Planted bugs: 16, 15 caught. The survivor: a formatter refusal of an alert's own text returning instead of dropping
it. It cannot change a result today: the mover hands the formatter only a code that passed the code grammar and the
text rule (else 'bad-alert-code') and a severity from the sink's list, so `alertText` cannot throw for it; the catch
is kept for a later formatter change (without it such an alert would stay first in the queue and block every later
one). Checks: typecheck, lockfile, 2,335 of 2,335 with the coverage gate; root pytest, ruff, mypy, the guard-hook
tests.

Conditions added (with s.35's, and the reviewers' lists in REVIEWS.md "AJ re-check"):
- The process entry: after a start, entries wait for the first good poll (a restart resets the 30 minutes); a restart
  counter that alerts, or stops entries, on a crash loop; only the entry writes the environment (to delete the token);
  nothing calls `tls.setDefaultCACertificates` or changes undici's global dispatcher, each with an architecture canary.
- On every change of NODE_VERSION: re-read the Node docs (cli.html's environment section and flag list, tls.html) and
  re-run the TLS and proxy positive controls; the refusal list depends on the version.
- Phase 7: an event-loop stall watchdog (systemd's, or a lag alert): exits share the process with the Telegram loop;
  on Windows, the guarded entry with mixed-case names, NODE_USE_SYSTEM_CA included.

## 36. As built in step 8i (the 2x shadow), and what changed

Status: UNREVIEWED, reviewed with the AJ re-check fixes (s.35.1) in one round.

What it is, in plain words: every paper order gets a twin that runs the same decision at twice the costs (twice the
wait, every fee twice, twice the chance to fail, twice the venue fee and the competition, half the pool depth). The twin
never trades and never touches the books; it leaves one row per order, never better than the real fill. From those rows
one trade's "2x PnL" is worked out by fixed, pessimistic rules, and the go-live gate (RISK_POLICY s.11 item 3) will ask
that the 2x ledger still makes money. Built, tests first:
- portfolio/shadow.ts (pure, core only): `clampShadow(real, shadow)`, the shadow held to its real fill field by field
  (s.22.2): it lands only where the real one landed; a landed pair moves the same input (one frozen plan), its output and
  rent refund no higher, its venue fee, tip and rent paid no lower; its network fee and latency never lower, landed or
  not. `shadowTrade(orders)`, one position's trade in the 2x ledger once the real trade has closed (no tokens and no rent
  left), with the shadow PnL never above the real PnL (invariant 9, per trade): a landed buy at its own (fewer) tokens and
  (higher) fees and rent; each sell takes the share of the shadow's tokens that the real sell took of the real holding,
  rounded down, a landed one its output scaled to that share, rounded down (the venue math is concave, so this is at most
  what selling the share would give), one that did not land loses the share (written off, valued 0); a close its refund
  (no higher); every exit costs the shadow at least the real order's network fee and tip; a missed entry (the real buy
  landed, the shadow's did not) keeps none of the real trade's gain and all of its loss, less its own fees; a missing
  shadow counts as not landed at twice the real fees; tokens and rent the shadow still holds when the real trade closes
  are valued 0. The real PnL is the position's net SOL flow (portfolio/ledger.ts cashFlow), its realized PnL once the
  books close it. `ShadowError` (bad-fill, mismatch, bad-trade).
- storage/repo-shadow.ts: `addShadowFill` (insert only, the one writer of `shadow_fills`) and `readShadowFill`. Before its
  one write, in the caller's transaction: the order is there (row-missing), settled (its real fill stored) and not yet
  shadowed (row-count); the record is well formed, with migration 2's rules in code; and the shadow is never better than
  the stored real fill in any field, of its kind and its seed (bad-param). Read once into a checked copy.
- app/shadow-step.ts: `createShadowRunner({ engine: db, clock, faults; exec })` with `start`, `pending`, `idle`. A job runs
  the frozen plan with the same seed, decision time, inputs' time, overlay and rent through its own paper executor at
  costMultiplier 2, every read at P3 (shed first: a shed read is a failed shadow attempt), with the order's own buy gate;
  once the paper step hands it the real fill it clamps and stores the row (a busy database every 2 s, at most 5 times; one try since s.36.1);
  nothing when the real fill was not booked. It never throws or rejects; faults go to the fault sink at the new 'shadow'
  site.
- app/paper-step.ts: `PaperStepDeps.shadow` (required); the shadow starts with the real run (step 6) and is handed the real
  fill only when T3 settled it, else null; the step never waits for it; a runner or a job that throws is ignored.
- app/faults.ts: the 'shadow' site (never an exit site), and `ShadowError` classified as `error:shadow-<code>` (intent,
  bug).
- The architecture test: storage/repo-shadow.ts from app/shadow-step.ts only; app/shadow-step.ts from cli/ only; a new
  rule, `RUNTIME_IMPORTS_ONLY`, lets app/shadow-step.ts import at runtime only execution/paper-exec.ts, paper-model.ts,
  portfolio/shadow.ts, storage/repo-shadow.ts and app/faults.ts (types are fine), so it can never reach the planner, T1,
  T2, T3, a token or the books (invariant 23); thirteen canaries (the planner, T1, the entry step, T3, the paper step,
  repo-orders, repo-book, validatePlan, a dynamic import, a re-export, a case look-alike, a node: module, a look-alike
  file name) and an allowed set that passes. The `shadow_fills` write rule of step 8a stands.

Differences from s.1.1, s.2, s.4 and s.10, for the reviewers:
1. A third file, portfolio/shadow.ts: s.22.2 asks for invariant 9 per trade as a property, and a trade's 2x PnL needs a
   definition; without one the rows could later be summed in a way that flatters the shadow (a shadow that missed a
   losing trade would look better than the trade). Its rules are chosen so that, per order, the shadow's SOL flow is
   never above the real one; the property test builds random trades through the real ledger (1,000 cases a run, six runs
   while building: 6,000 trades) with random shadow fills (any status, 0 to twice the real amounts, a tenth missing) and
   holds the shadow PnL at or below the real one, and the real PnL equal to the books'.
2. A change in reviewed code, execution/paper-exec.ts: the slippage limit is the plan's minOut against the price at the
   real costs on the same read; the shadow fails it only where the real order would on that read, and its own doubled
   costs come off its output after. Found by the first end-to-end test: against the real plan's minOut, the doubled fee,
   competition and impact alone (about 2 to 3% at the test's sizes) failed the shadow's buy on all three attempts, so
   nearly every shadow would be a missed entry and the 2x ledger's expectancy could never be positive (gate item 3 could
   never pass, whatever the edge). The shadow still pays every cost twice and still fails its limit when the market moves
   against the order between the decision and its (twice as late) read. For the real run (costMultiplier 1) nothing
   changed: the limit is its own price, as before.
3. The shadow asks the order's own buy gate before each buy attempt (s.4 did not say): a stop set while it waits stops it
   ('gate-closed', nothing sent), and the clamp lifts its network fee to the real one. Exits never ask a gate, as before.
4. `shadow_fills` has no trigger tying a row to its order's kind or final status (migration 2 is pinned, and a migration 4
   for this alone was not worth it): repo-shadow.ts checks both in code, against the stored real fill.
5. The row is written only after T3 booked the real fill; when it did not (no fill, busy five times (once since s.36.1), a halt, a duplicate)
   there is no row and the 2x ledger counts the order as a missing shadow (twice the real fees, never a gain).
6. The shadow's busy refusals count toward the fault sink's busy storm (three in ten minutes latch entries), as T3's do: a
   busy database is the environment's, whoever meets it.
7. No decision-log line for the shadow: its row is its record (DecisionKind unchanged).
8. The runner is the process entry's to make (cli/), like the executor's parts; `idle()` waits for every started shadow
   (shutdown, tests). A shadow whose read never answers stays pending until the PoolReader's time bound ends it (s.28.2:
   every pool read time-bounded, with the run loop and in Phase 3).

Planted bugs: 61 over the six files (the clamp field by field and its checks; the trade's missed entry, missing shadows,
fees held to the real ones, the share, the scaling, the write-off, the closing rule, a refund, the buy's rent; every
check of repo-shadow.ts and its multiplier; the P3 priority, the 2x model, the not-booked return, the retries and their
wait, the clamp call, the no-fill report; the wiring: the real fill handed over only when settled, a throwing runner or
job, the order's gate; the executor's limit at the real price; the fault's name): 56 caught. Of the five survivors, three
got tests (an exit's shadow fee held to the real fee plus tip, now also in the property's generator; a landed shadow
moving nothing on a failed real fill; a refusal that is not busy never retried), re-run 3 of 3; one repeated guard was
removed (repo-shadow.ts's negative-latency check: a negative latency is shorter than any stored real one, which the
"no shorter latency" check refuses with the same code); one has a written reason: the executor's `typeof limit !==
'object'` cannot be reached, because the 2x model never prices a read the 1x refuses (the 8c property "the shadow can
never price what the 1x cannot", fixed in 8e part 2a), so the 1x limit is always a price when the 2x output is; it stays
as the type's narrowing and fails closed. Checks: typecheck, lockfile, 2,377 of 2,377 with the coverage gate; root pytest,
ruff, mypy, the guard-hook tests.

Conditions for later steps:
- Phase 5 (the gate evaluator, RISK_POLICY s.11 item 3): the 2x ledger is `shadowTrade` over every closed trade, with
  every order's stored shadow (none dropped: a missing one counts as such); missed entries, missing shadows and written-off
  tokens reported apart; any change to its rules is a paper-model change and restarts the gate count.
- The process entry and the run loop: one ShadowRunner with the real executor's pool reader, fee source, timers, monotonic
  clock and slot feed; at shutdown `idle()` bounded by a timeout; the PoolReader's time bound covers P3 reads.
- Phase 3: the budget governor sheds P3 first and never P0 or P1 for a shadow; a shed read returns null (a failed shadow
  attempt), never throws into the real run.
- Phase 7: measure the share of shadows missing, shed or gate-closed over the soak; if large, say so plainly before the
  gate is read.

### 36.1 Review AK (the AJ re-check fixes and 8i): the fixes, and the conditions for later steps

Both reviewers APPROVED WITH NOTES (REVIEWS.md "AK"; risk: 300,000 fuzzed trades, the shadow never above the real PnL;
difference 2 of s.36, the slippage limit at the real price, accepted). The fixes, tests first (UNREVIEWED until both
re-check):
1. Risk 1 (LOW): the shadow's store is one try (app/shadow-step.ts `store`). Each try is a synchronous BEGIN IMMEDIATE
   that can hold the event loop the exits share for the busy timeout (5 s); six tries, each busy one reported, could
   block it 15 to 30 s and alone set off the busy storm. Now a busy database is reported once and the row is missing
   (the 2x ledger counts it at twice the real fees, never a gain); a refusal that is not busy was never retried. The
   test: one transaction tried, no 2 s wait, no row, no storm, nothing latched.
2. Security 1 (LOW): code made from text. core/runtime-check.ts requires `--disallow-code-generation-from-strings`
   (REQUIRED_EXEC_ARGV, frozen, each also allowed): without it the start is refused, 'code-generation', after
   'exec-argv' and before 'node-version' (a look-alike, `=1`, another case or spacing, is a foreign flag and not the
   flag: both refusals). A child-process control holds the reason: under the flag `(0, eval)`, `Function`, `new
   Function` and a dynamic import inside `new Function` throw EvalError; without it each runs (if that ever changes,
   Node changed and the research is redone). The guarded child is refused for its own cause alone. The architecture
   test bans `eval` and `Function` in every folder of src/ (CODEGEN_GLOBALS): as a name called, constructed, aliased,
   extended or handed to Reflect, and as a member of globalThis or global named directly (dotted or `['Function']`;
   through the global object's own members only since s.36.2); a key or member of our own objects, text and types
   pass. Canary: 17 bad shapes (the reviewer's probe in app/shadow-step.ts among them), 6 passing ones (an interface's
   `extends Function` among them). Limit, written in the rule: a computed or concatenated key (`x.constructor`,
   `globalThis['Fun' + 'ction']`) can still reach Function without naming it; the flag is the lock behind the tripwire
   for eval and Function (and the async and generator Function constructors) only, not for node:module, node:repl,
   node:vm or the contextify binding (s.36.2).
3. Security 2 (LOW): the CheckedUpdate brand rule also flags a type predicate or `asserts` signature to a type that
   carries the brand (also as a .filter callback) unless its parameter is already a checked update (a narrowing to one
   kind makes nothing new); a signature without a body (an overload, an abstract method) that returns one; a `declare`
   statement in a .ts file that names one (const, function, class, `declare global` and module augmentations, JSON
   among them; a .d.ts file is not checked, a gap: s.36.2); a type
   parameter default that is one; a generic call whose result carries the brand while its declared return type and every
   input (an argument, a callback's result, the receiver) do not (the inferred `id(raw)` of s.35.1 item 4, now seen).
   Canaries b33 to b45, and passing cases for each (a narrowing predicate and .filter, plain overloads, a plain declare,
   a plain default, generic calls whose brand comes from an argument, a callback, the receiver or a callee declared to
   return one). Written limits: method-parameter bivariance (a handler of checked updates put in a slot that takes raw
   values) and a brand nested deeper than 6. So the condition stands: before the Phase 3 commands, a runtime brand
   (telegram/auth.ts records each update it makes in a WeakSet; app/owner.ts refuses any other).
4. Security 4 (LOW): a per-file write rule: storage/repo-shadow.ts only inserts into shadow_fills (no update or delete of
   its own rows, no write to a table whose rule accepts any repo file, nor to a table added later). Canary: 8 cases.
5. Security 5 (LOW, tests only): the canaries' virtual programs are ES modules (a virtual package.json of type module
   above them) and every virtual file but a canary's bad cases is held to no diagnostics at all, so a passing case passes
   for the reason it is there, not because its types fell to errors; every caller names its bad files. Its own canary (an
   ES-only export passes; a type error, an unknown name or a wrong argument count fails a passing file and not a bad
   one; a bad case does not excuse the passing file beside it). Turning it on found no hidden error in an existing
   passing case.
6. THREAT_MODEL.md's process hygiene: the flag is required.

Not fixed now, by the reviewers' own conditions: security 3 (the shadow runner's deps a type only: the entry builds them
fresh), risk 2 to 4 (Phase 5 gate reporting) and the rest below.

Planted bugs: 41 over the fixes (2026-12-03): the store tried twice or not reporting; the flag not required, a
look-alike counted as it, the list empty, unfrozen or the wrong flag, its text without the flag, its refusal after
the version or reported as exec-argv, a look-alike allowed; CODEGEN_GLOBALS without eval or Function, the name or
the member rule off, each exemption dropped; each new brand rule off, the predicate's parameter exception off or
unchecked, isAmbient dropped, `!fromInput` or the declared-return check dropped, the receiver or the spread
dropped, carries for mints; the repo-shadow rule off, or allowing updates, or any table; virtualProgram without its
package.json or with a CommonJS one, its error list inverted, nothing held to no diagnostics, the diagnostics never
asserted. 39 caught. The two survivors were the two type exemptions of the name rule, each dropped alone: one
repeated the other (a type reference or `typeof` query is a type node, so inTypeContext already covers it), so
isTypePosition was removed from the rule, and two passing cases were added that only inTypeContext covers (a
parameter typed Function, an interface extending Function); re-run 2 of 2 (dropping inTypeContext, and narrowing it
to a type reference or query).

Checks: typecheck, lockfile, 2,381 of 2,381 with the coverage gate (99.75% lines); root pytest, ruff, mypy, the guard-hook tests.

Conditions (both AK rows in full; with s.35, s.35.1 and s.36's):
- The process entry and the run loop:
  - security (a): the entry's start command gives `--disallow-code-generation-from-strings` and `--disable-sigusr1`
    (PHASE3_DESIGN s.15.2) and runs the start check before anything else (built: the check requires both);
  - security (b), security 3: the entry builds the shadow runner's deps fresh and frozen, `{ db, clock, faults }` and exec
    parts without the issuer or any authority, never the whole engine; a canary that app/shadow-step.ts makes no
    assertion on its deps and uses no Reflect on them; `idle()` bounded by a timeout at shutdown;
  - risk (e): a canary that no file but app/paper-step.ts calls ShadowRunner.start, and that no exit path awaits
    `idle()` or `pending()`;
  - risk (g), as s.35.1: the entry wires the Telegram loop's `down()` into the BuyGate and T1, and `down()` reads true
    once `run()` ends or rejects.
- Phase 3:
  - security (c), security 2: before the Phase 3 commands and parsers, the runtime brand (a WeakSet in
    telegram/auth.ts, the handler refusing any other update);
  - security (f) and risk (d): P3 reads count in the RPC budget and never displace a waiting P0 or P1 read; a P3 read's
    failure, shed or timeout never feeds a breaker, venue-health, staleness or RPC-failure counter; a slow read stalls
    only the shadow (the shadow starts before the real run, app/paper-step.ts step 6).
- The next storage change, security (d), security 4: built now (item 4).
- Phase 5 (the gate evaluator, RISK_POLICY s.11 item 3):
  - risk (a), risk 2: the gate report counts landed shadows whose output is below the plan's minOut, by kind (a fill the
    chain would refuse under the doubled competition; mildly lenient for buys);
  - risk (b), risk 3: the 2x expectancy split into landed trades and missed entries, missed entries by cause (the roll,
    window-passed, gate-closed, a shed or failed read, a missing row); any change to shadowTrade's rules is a policy
    change: the owner OKs it and the gate count restarts;
  - risk (c), risk 4 (MEDIUM): every position open when the gate is read counts in both ledgers with tokens and rent at
    0, through a mark-to-zero mode of shadowTrade that keeps the shadow at or below the real PnL, with a property test (a
    rugged or unsellable token otherwise stays open forever and the gate leaves out the worst losers);
  - security (e): the gate evaluator reads shadows only through a reviewed RESTRICTED_FILES entry; /trades, explain and
    the reconciler never show a shadow row as a fill, with a canary.
- Phase 7: risk (f), measure event-loop stalls from synchronous SQLite waits (T3 and the shadow) under a second
  process's contention.
- On every NODE_VERSION change, security (g): also decide on the variables that write files (NODE_V8_COVERAGE,
  NODE_REDIRECT_WARNINGS, NODE_COMPILE_CACHE), and re-run the code-generation control.

### 36.2 The re-check (both reviewers APPROVED WITH NOTES; REVIEWS.md "AK re-check"), and what followed

Both confirmed the fixes of s.36.1 (risk: risk 1 fixed, the missing row pessimistic, the real path unchanged, the
security fixes with no money effect; security: 1, 4 and 5 confirmed, 8 of the 10 AK brand shapes now flagged, the other
two the written limits). Review AK is closed. Their notes were fixed at once, tests first (UNREVIEWED: they go to the
first Phase 3 round):
1. Risk N1 (LOW, a test gap): the busy test now records every fault the shadow runner reports (the test world wraps its
   fault sink) and asserts exactly one, `shadow:busy`: a store that dropped busy faults (the reviewer's mutant) passed
   before and is caught now.
2. Security 1 (LOW): the global object through its own member (`globalThis.globalThis`, `globalThis.global`,
   `global.globalThis`, dotted or `['globalThis']`) is flagged wherever it appears, so the aliases and chains of the
   reviewer's probe fail with it; and a key of a destructuring assignment named eval or Function
   (`({ Function: F } = o)`, nested in an object or an array) is flagged like the name (an object literal's key, the
   right side of an assignment included, is not).
3. Security 2 (LOW): the doors the flag does not close. node:module, node:repl and node:vm are imported at runtime in
   no folder, the network files included (vm was allowed there as a network module; types are fine), statically,
   dynamically or re-exported; `_linkedBinding` is never named; `process.binding` (dotted, `['binding']`, on
   `globalThis.process` or `global['process']`) is flagged. So that the binding is seen by name, process is reached
   only through a named member: an alias, a destructuring, a spread, a hand-off or parentheses are flagged (the bare
   process rule), and node:process is imported only as `process` (a default or namespace import of that name), never
   `binding` or `_linkedBinding` by name, never re-exported or imported dynamically. Canary: 42 bad shapes, 12 passing
   ones (types, our own `binding` and `process` keys and destructurings, an assigned object literal and one on the
   left of `&&`, process by its members and in an interface's heritage, node:process as `process`). Written limits: a computed or concatenated key, and a value that already
   holds process from a caller. runtime-check.ts's comment, THREAT_MODEL.md and s.36.1 items 2 and 3 corrected (j).
   A difference for the reviewers: a passing case of review K's clock canary destructured process
   (`const { env, argv } = process` in a folder that is not pure); it now takes the members by name, since process is
   never destructured in any folder.
4. Security 4, the rest (LOW): storage/repo-shadow.ts may import at runtime only codec.ts, repo-util.ts, schema-v2.ts
   and sqlite.ts (RUNTIME_IMPORTS_ONLY, now with a reason per file), so it calls no other file's writer on its own
   transaction; types are fine. Canary: 11 bad shapes (repo-flags, repo-day, repo-config, repo-audit, repo-settle,
   repo-orders, a dynamic import, a re-export, a case look-alike, a look-alike file name, a node: module), its real
   imports passing.

Planted bugs: 32 (2026-12-03): the reviewer's busy mutant (caught since the test change, surviving before it); each
of node:module, node:repl and node:vm dropped, the module check off or on types too; node:process's re-export and
dynamic rule off, without dynamic or without the plain 'process' specifier; each renamed-import check dropped, a
renamed `binding` import; the destructured-key rule off, the pattern walk stopping at an array, a nested key or an
object literal, the right side or any operator taken as a pattern; the own-member rule off or without `global`;
_linkedBinding off; each exemption of the process value dropped, `globalThis.process` not a value or counted in a
type; the bare-process and binding rules off; repo-shadow.ts allowed repo-flags.ts or not listed; `global` not a
global object. 29 caught. The three survivors got cases (a re-export from the plain 'process' specifier; an object
literal on the left of `&&`, a value; process through globalThis in an interface's heritage, a type); re-run 3 of 3.
Simplified on the way: isGlobalObject names globalThis or global only (a chain or parentheses are flagged where they
appear, by the own-member and bare-global rules).

Checks: typecheck, lockfile, 2,383 of 2,383 with the coverage gate (99.75% lines); root pytest, ruff, mypy, the guard-hook tests.

Conditions added (with s.36.1's):
- Before the Phase 3 commands and parsers, with security (c): the brand rule's gaps of security 3 in the re-check, (a)
  no .d.ts file in src/ (a canary), or the rule checks them; (b) NewExpression and TaggedTemplateExpression checked like
  calls; (c) a generic predicate or asserts signature: the resolved signature's predicate against the declared one; (d)
  an unrelated branded input no longer excuses a call; (e) a handler cast to a raw-taking type; the root fix for (b) to
  (e): an assertion to a bare type parameter whose constraint admits the brand, and an assertion from a function type
  whose parameter carries the brand to one whose parameter does not, are flagged; (f) a predicate's parameter must be
  assignable to the target's own alias (no kind crossing). And security (h): the runtime brand per kind, one WeakSet
  for owner updates and one for pairing claims, the owner handler refusing anything not in its set.
- Before the entry, with security (a): nothing more (findings 1 and 2 are built now).
