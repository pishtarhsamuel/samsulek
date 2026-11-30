# Phase 3 design: data and safety (ingest/, fomo/, safety/, the venue decoders)

Architect, 2026-11-30. Design only, no code. Facts used: `docs/VERIFIED_FACTS.md` s.1, s.3, s.5, s.9 and
s.10, and the research notes they cite (`phase0-fomo-signal.md`, `phase0-token-safety.md`,
`phase0-venues.md`, `phase2-chain-7h.md`). The researcher is checking Phase 3's own facts at the same time
(VERIFIED_FACTS s.11, `docs/research/phase3-data-safety.md`); everything this design needs from that work is
marked UNVERIFIED here (s.12) with the check that settles it, and no sub-step that depends on it is final
before the fact is recorded. Nothing here is filled in from memory.

**Pending (2026-11-30): this design predates VERIFIED_FACTS s.11 and must be brought up to it before 3a**
(a fresh architect, given this file, s.11 and `phase3-data-safety.md`; it edits only this file). Phase 3
itself waits for step 8 (D20, ENGINE_DESIGN.md) and the owner's OK at the end of Phase 2. What the update
must take in, from the researcher's summary:
1. a v1 transaction is 0x81, the message, then n x 64-byte signatures at the end, no length prefix (U18
   settled; changes the decode audit, the v1 handling and maybe 3a's `v1` code);
2. key events and instructions on (program id, discriminator): pump.fun and PumpSwap share buy and sell,
   DFlow and CPMM share the SwapEvent discriminator;
3. pump account sizes vary (Global 1,104 B, BondingCurve 206 B; 150 B and 166 B curves still live): decode
   the known prefix with zero defaults, fail closed only above the newest known layout;
4. fee recipients rotate: the probe uses sell_v3 (17 accounts, no recipient), cashback coins need v2;
5. not 1.25% for every coin (custom-pair creator fees; PumpSwap stable tiers);
6. holders from two queries covering every Token-2022 account, plus the supply-sum check;
7. a Custom error code means nothing without the program named in the first `Program X failed` line;
   truncated logs are inconclusive;
8. no phase 0 FOMO rates as health baselines (the marker ran at about 1.7/s, about half of Nov 4's);
9. CPMM's SwapEvent names no trader; CPMM prices are vault balances minus the pool's fee counters;
10. pump's fee-recipient accounts are program-owned and cannot pay a simulated fee;
and the facts: the marker logsSubscribe is accepted (no signer fallback), SPL Token is p-token with no
upgrade authority, pump.fun's redeploy of 2026-11-27 (block 0 tax, TradeEvent's two new fields,
max_curve_depth 5), CPMM's 26 fee configs, U15 (a simulation's success shape) seen live, the fixture method
(record, sanitize, verify, save) and its residual risk (math fixtures keep exact amounts).
Points for the reviewers, from the design: P1 (the probe always skips the top 10 holders and the creator),
C15 (a second clock provider cannot be built under D3; carried forward), C36 (the guard-hook fixes, due
before Phase 4's first local paper run), one permission prompt in 3d (new safety limits in `config/caps.ts`,
adding limits, loosening none). The run loop and the Telegram commands are not here: step 8 builds them.

## 0. In plain English

Phase 3 teaches the bot to see and to judge, still without trading:
- **See.** The bot listens to the free public Solana stream for transactions that carry FOMO's trade
  marker. From each one it reads, where the logs allow, which token was bought or sold, the side and the
  size. It never keeps a FOMO user's wallet address: each user becomes a random-looking label that lives in
  memory for at most 15 minutes and changes at every restart. Per token it adds the trades up into 1, 5 and
  15 minute windows ("crowd flow"). Any hole in the data (a dropped message, a reconnect, a garbled line)
  marks the windows it touches as incomplete, and an incomplete window can never justify a buy.
- **Watch the watcher.** Every 2 minutes the bot checks over the normal web interface that FOMO's
  signer, fee account and marker are still busy, and that the stream really delivered what the chain holds.
  If FOMO goes quiet, changes its addresses or the stream loses messages, crowd-flow buying stops and the
  owner is alerted.
- **Judge a token.** Before any buy, a safety check reads the token itself (who can still mint or freeze,
  hidden Token-2022 features), its pool, its holders (the top 10 and the creator may not own too much),
  and then pretends to sell: it asks the chain to simulate a sale by a random ordinary holder, without any
  key and without signing. Anything unclear is a "no". A "yes" lasts one minute.
- Selling is never blocked or delayed by any of this. No owner decision is needed to build it (s.12).

## 1. Facts used, and what waits for VERIFIED_FACTS s.11

Used as recorded: FOMO's signer, marker and fee account, their rates and ratios, v1 transactions, the
logs-only decode rates, the stream's size (s.1); the program ids, fee configs, fees, rent, graduation and
the create_v2 mint pattern (s.3); the Token-2022 extension list, the jsonParsed trap, simulation with an
unsigned funded payer, the holder query (s.5 and `phase0-token-safety.md` rows 1-25); every chain method's
shape, the log limit of about 770 lines and `MAX_LOG_LINES`, the shared subscription ids (s.9, s.10).

Waiting for s.11 (each is a U-number in s.12): whether logsSubscribe takes the marker (U19); the account
and event layouts of pump.fun and PumpSwap and their sell instructions (U20 to U23); the log-line grammar
(U27); holder account sizes and the legacy SPL holder query (U24, U25); the simulation's success shape
(U15); the v1 signature layout (U18). DFlow's program id stays UNVERIFIED (s.1), so no code names it.

## 2. Placement, scope and Definition of Done

### 2.1 What Phase 3 builds

| Area | Files (new unless marked) | Holds |
|---|---|---|
| venues/ | `pump-curve.ts`, `pumpswap.ts`, `fee-config.ts`, `events.ts`, `pda.ts`, `sell-ix.ts`; `math.ts` (replay tests only) | strict account decoders (curve, Global, FeeConfig, PumpSwap pool and global config), event decoders (pump TradeEvent, PumpSwap Buy/SellEvent), PDA derivation, the unsigned sell instructions the probe needs; pure |
| fomo/ | `addresses.ts`, `logs.ts`, `trades.ts`, `flow.ts`, `anchors.ts`, `audit.ts` | FOMO's public addresses (s.1), the invoke-stack log parser (the only reader of log text), the trade decoder with completeness flags, crowd-flow windows, anchor rates and ratios, the stream audit; pure |
| ingest/ | `notes.ts`, `gaps.ts`, `pools.ts` | logs notes to `MarketEvent`s (dedupe, slot judgement, per-note try/catch), the gap ledger, pool and curve state reads with their slot age; pure, client handed in |
| safety/ | `mint.ts`, `policy.ts`, `holders.ts`, `probe.ts`, `probe-tx.ts`, `cost.ts`, `vet.ts`, `cache.ts` | raw mint and TLV parser, the extension and authority policy, holders, the sell probe and its builder, the cost estimate, the vet pipeline, the verdict cache; pure, client handed in |
| chain/ (amend) | `rpc.ts`, `decode.ts`, `client.ts`, `ws.ts` | the conditions of s.6 that sit in chain/: `judged`, the `lines` and `v1` codes, the failure classes, `ahead-of-feed`, the over-share recycle |
| core/ (amend), risk/ (amend) | `redact.ts`, `tags.ts` (types); `blocks.ts` | the address scan and the input cap; the `Tag` and `Tagger` types; the `CLUSTER` breaker name |
| app/ | `tags.ts`, `chain-health.ts`, `health.ts`, `data-plane.ts` | the per-boot HMAC tagger; the counting read client and `FAILURE_RULES`; the breaker source, alerts and the clock cadence; the composition of stream, client, ingest, fomo and safety |
| storage/ (migration 2) | `schema-v2.ts`, `repo-safety.ts`, `repo-flow.ts` | verdicts with reasons, per-minute flow counts, hourly anchor baselines: numbers and codes only |
| config/ | `tunables.ts`, `caps.ts` (owner prompt) | a `safety` group: top-10 share, creator share, minimum liquidity, probe loss, transfer fee; placeholders in git (D2) |

### 2.2 What it leaves for later

- Phase 4, with the first strategy: strategies/, the exit loop and its marks (Phase 3 gives the pool reader
  and the age rule), the held-position re-probe's caller, T1's use of the verdict (a fresh pass of the same
  pool and venue, `creator = verdict.creatorKey`), trending sources (Jupiter, GeckoTerminal, DexScreener:
  each a new network file and a terms check), the launch watcher (pump create events, launch-slot buyers).
- Its own design, before Phase 4's first local paper run: the engine's run loop, the Telegram owner
  commands and sink, and the conditions STORAGE_DESIGN and REVIEWS.md label "Phase 3" for them (app/owner.ts,
  the actor per importer, /sell and /panic, the BIP39 check, migration-2 triggers for pause and modes, the
  AlertSink secret filter). Phase 3 gives them the alert codes and the breaker source.
- Phase 7: cli/ wiring, the soak's measurements, the move to `finalized` (CHAIN_DESIGN s.30.4a).
- Not built at all: a FOMO wallet leaderboard or any per-user history (D1); Raydium CPMM decoders until a
  strategy needs them (CPMM pools are rejected as `venue-unsupported` meanwhile); the getTransaction decode
  audit until U18 (s.6, C20).

### 2.3 Definition of Done for Phase 3

1. Sub-steps 3a to 3h (s.11) built tests first, each with a planted-bug run; both reviewers per pair (D14);
   every condition of s.6 met or carried with its named step.
2. Every line and branch of the new and changed files covered, as in Phase 2; typecheck and the lockfile
   check clean; the root checks pass. No new dependency.
3. Replay: the scrubbed FOMO fixtures through ingest, fomo and the aggregator at 1x and 10x on a fake clock
   give identical snapshots; every event twice and shuffled within 20 slots gives identical snapshots.
4. Every safety fixture of s.7 gets its expected verdict and reason code.
5. A 30-minute read-only shadow of the data plane from a scratchpad script against the public endpoint
   (keyless, nothing written to fomo-bot/data): notes per second, bytes, decode rate, coverage, anchor
   rates, and the outcome codes of at least 10 vets, recorded in STATUS (counts only, no address).
6. VERIFIED_FACTS s.11 holds U15, U19 to U27 (or each is designed around as s.12 says); TEST_PLAN s.3 and
   STATUS updated; summary to the owner when asked (D17); commit.

## 3. Interfaces and types

Every field `readonly`, every returned object frozen (left out for width). Amounts are bigint base units.
No type below that is persisted, logged or alerted holds another person's address or signature (D13; review
AD security 6): those exist only inside one call, as `Address` values that never leave it, or as `Tag`s.

```ts
// ---- core/tags.ts (types only) and app/tags.ts (the one implementation)
type Tag = string & { readonly u: 'tag' };  // base64url of the first 16 bytes of HMAC-SHA256(bootKey, domain || 0x00 || bytes)
type TagDomain = 'user' | 'sig' | 'creator';   // bootKey: 32 bytes from core/rng.ts, per boot, never stored or logged
interface Tagger { tag(domain: TagDomain, bytes: Uint8Array): Tag }

// ---- venues/ (decoders return a value or null: wrong owner, size, discriminator or a field out of range)
interface CurveAccount { virtualQuote: Lamports; virtualToken: TokenUnits; realQuote: Lamports; realToken: TokenUnits;
  supply: TokenUnits; complete: boolean; mayhem: boolean; creator: Address | null; layoutHash: string }  // U20
interface SwapPool { baseMint: Address; quoteMint: Address; baseVault: Address; quoteVault: Address;
  coinCreator: Address | null; layoutHash: string }                                                   // U21
type VenueEvent =                                                                                       // U22
  | { kind: 'pump-trade'; mint: Address; user: Address; isBuy: boolean; lamports: Lamports; tokens: TokenUnits }
  | { kind: 'swap-buy' | 'swap-sell'; pool: Address; user: Address; baseAmount: TokenUnits; quoteAmount: bigint };
// user: in memory until fomo/trades.ts tags it, in the same call

// ---- ingest/ and fomo/
type MarketEvent =
  | { kind: 'fomo-trade'; id: Tag; ev: FomoTrade }                     // id = the trade's sigTag
  | { kind: 'pool-state'; id: string; pool: PoolState }                // ARCHITECTURE s.3, plus `age` below
  | { kind: 'gap'; id: string; gap: GapEvent }
  | { kind: 'health'; id: string; component: HealthComponent; level: HealthLevel; code: HealthCode }; // codes, no text
interface FomoTrade { sigTag: Tag; slot: Slot; monoMs: number; at: UtcMs; failed: boolean;
  family: 'pump' | 'other' | 'unknown'; truncated: boolean; legs: readonly FomoLeg[];
  completeness: { user: boolean; side: boolean; mint: boolean; size: boolean; mintVia: 'event' | 'pool-cache' | 'none' };
  decoder: { name: string; layoutHash: string } }
interface FomoLeg { venue: 'pump-curve' | 'pumpswap'; side: 'buy' | 'sell'; mint: Address | null; pool: Address | null;
  userTag: Tag | null; tokens: TokenUnits | null; lamports: Lamports | null }  // lamports only when the quote is SOL
type GapCode = 'seq-jump' | 'new-round' | 'new-generation' | 'shed' | 'malformed' | 'late-id' | 'queue-dropped'
  | 'oversize' | 'logs-missing' | 'stream-down' | 'note-unreadable' | 'stale-note' | 'dedupe-overflow' | 'mint-evicted';
interface GapEvent { code: GapCode; monoMs: number; count: number; mint: Address | null }  // mint only for mint-evicted
interface PoolAge { contextSlot: Slot; judged: boolean; ageSlots: bigint | null }  // null: the feed knew no slot (C2)
interface FlowWindow { minutes: 1 | 5 | 15; fromMono: number; toMono: number; complete: boolean; gaps: readonly GapCode[];
  distinctBuyers: number; distinctSellers: number; buys: number; sells: number; buyLamports: Lamports;
  sellLamports: Lamports; netLamports: SignedLamports; medianBuyLamports: Lamports | null; topBuyerShareBps: Bps;
  sameSlotBuyShareBps: Bps; identicalSizeShareBps: Bps; lateTrades: number }
interface CrowdFlowSnapshot { mint: Address; at: UtcMs; watermarkSlot: Slot; firstSeenMono: number;
  windows: readonly FlowWindow[]; accelerationBps: number | null;          // null when either window is incomplete
  completeness: { streamOk: boolean; coverageBps: Bps | null; decodeRateBps: Bps | null; fomoSignalOpen: boolean } }

// ---- fomo/anchors.ts and fomo/audit.ts
type Anchor = 'marker' | 'signer' | 'fee-account';
interface AnchorReading { anchor: Anchor; monoMs: number; perMin: number | null; newestSlot: Slot | null } // null: unreadable
interface StreamAudit { monoMs: number; fromSlot: Slot; toSlot: Slot; expected: number; seen: number;
  coverageBps: Bps | null; skipped: 'feed-unknown' | 'page-short' | 'stream-down' | null }
type FomoSignalReason = 'marker-silent' | 'anchor-low' | 'ratio-moved' | 'coverage-low' | 'anchor-unreadable' | 'logs-missing';
interface FomoSignal { open: boolean; reasons: readonly FomoSignalReason[]; degraded: boolean; since: number | null }

// ---- safety/
type SafetyCheck = 'venue' | 'token-program' | 'extensions' | 'authorities' | 'metadata' | 'mayhem' | 'age'
  | 'liquidity' | 'holders' | 'creator' | 'cost-rule' | 'sell-probe';
type RejectCode = 'venue-unsupported' | 'quote-not-sol' | 'curve-complete' | 'curve-progress' | 'token-program-unknown'
  | 'tlv-malformed' | 'extension-unknown' | 'extension-rejected' | 'mint-authority' | 'freeze-authority'
  | 'metadata-mutable' | 'metadata-unreadable' | 'mayhem' | 'too-young' | 'liquidity-low' | 'holders-sum-mismatch'
  | 'holders-size-unsupported' | 'holders-too-many' | 'top10-high' | 'creator-high' | 'creator-unreadable'
  | 'creator-blocked' | 'cost-rule' | 'probe-honeypot' | 'probe-mismatch' | 'probe-loss-high' | 'probe-no-holder'
  | 'probe-inconclusive' | 'probe-log-flood' | 'read-failed' | 'stale-read' | 'busy' | 'internal';
interface CheckResult { name: SafetyCheck; result: 'pass' | 'reject' | 'error'; code: RejectCode | null;
  numbers: Readonly<Record<string, number | string>> }   // string = decimal digits of a bigint; passes assertNoAddress
interface SafetyVerdict { mint: Address; venue: Venue; pool: Address; verdict: 'pass' | 'reject'; checkedAt: UtcMs;
  expiresAt: UtcMs; ruleVersion: string; slot: Slot; checks: readonly CheckResult[];  // any 'error' or 'reject' = reject
  tokenProgram: 'spl' | 'token-2022' | null; extensionTypes: readonly number[]; liquidityLamports: Lamports | null;
  estCostBps: { atMin: number | null; atMax: number | null }; holders: HolderStats | null;
  creatorKey: Tag | null;  // per boot (s.5.9); null only for a venue without a creator field
  probe: ProbeSummary }
interface VetRequest { mint: Address; venue: Venue; pool: Address; priority: 'P1'; feature: 'safety' }
interface SafetyService { vet(r: VetRequest): Promise<SafetyVerdict> }   // never throws: a throw is 'internal', reject
interface VerdictCache { get(mint: Address, pool: Address, nowMs: number): SafetyVerdict | null;
  put(v: SafetyVerdict): void; voidVenue(v: Venue): void; voidAll(): void }

// ---- safety/holders.ts (s.5.6): the list itself lives in one vet only
interface HolderAccount { account: Address; owner: Address; amount: TokenUnits }
interface HolderStats { accounts: number; sizesRead: readonly number[]; slotFrom: Slot; slotTo: Slot;
  excludedBps: Bps; top10Bps: Bps; creatorBps: Bps | null; largestBps: Bps }   // numbers only: persisted

// ---- safety/probe.ts (s.5.7; CHAIN_DESIGN s.30.4d and s.33)
interface ProbeRequest { mint: Address; venue: Venue; pool: Address; plannedTokens: TokenUnits;
  holders: readonly HolderAccount[]; creator: Address | null; priority: 'P0' | 'P1'; purpose: 'entry' | 'held' }
type ProbeOutcome = 'pass' | 'honeypot' | 'mismatch' | 'loss-high' | 'inconclusive' | 'no-holder' | 'log-flood'
  | 'build-failed' | 'read-failed';
interface ProbeSummary { method: 'holder-sim' | 'none'; outcome: ProbeOutcome; attempts: 0 | 1 | 2 | 3;
  lossBps: number | null; simSlot: Slot | null }   // persisted; never the holder, the result or a log line

// ---- app/health.ts: implements app/approve-tx.ts's BreakerSource
interface DataHealth { stream: StreamStats; fomo: FomoSignal; decodeRateBps: Bps | null;
  breakers: readonly BreakerState[]; latched: boolean }

// ---- chain/ amendments (3a)
// ChainResult ok gains `judged: boolean` (true when the feed knew a slot and the answer was judged against it).
// BadResponseCode gains 'lines' (more than MAX_LOG_LINES lines) and 'v1' (a version 1 transaction, until U18).
// classifyFailure(f: ChainFailure, call: { method: ReadMethod; feature: Feature }): FailureRule | 'TOKEN'
//   'TOKEN' (a refusal of this token, never a breaker) exactly for: simulate or transaction with 'lines', and
//   getProgramAccounts 'too-large' with feature 'safety'. Everything else: FAILURE_RULES as today.
// ChainTimeReading's no-reading reasons gain 'ahead-of-feed' (a finalized slot above the feed's slot).
```

## 4. Sequence diagrams

(a) Stream to crowd-flow snapshot
```mermaid
sequenceDiagram
  participant WS as chain/ws.ts
  participant N as ingest/notes.ts
  participant L as fomo/logs.ts
  participant T as fomo/trades.ts
  participant F as fomo/flow.ts
  loop every 250 ms
    N->>WS: drainLogs(500), stats()
    N->>N: gap ledger: seq, round, generation, sheds, malformed, late, dropped, live vs asked
    loop each note, in its own try/catch
      N->>N: judge slot (feed, watermark); dedupe by sigTag; stale or ahead: dropped, counted
      N->>L: parse lines (the only untrustedText reader)
      L-->>N: frames and "Program data" payloads, or broken/truncated
      N->>T: decode pump and PumpSwap events, tag users and the signature
      T-->>N: FomoTrade with completeness flags (pool to mint from the cache, else 'none')
    end
    N->>F: trades and gaps
  end
  F->>F: every 5 s: windows 1/5/15 per mint; a window touched by a gap is incomplete
```

(b) A safety vet (any read failure ends it as a reject; exits never call it)
```mermaid
sequenceDiagram
  participant A as app (Phase 4 caller)
  participant V as safety/vet.ts
  participant RC as counting ReadClient
  A->>V: vet(mint, venue, pool) unless the cache holds a fresh verdict
  V->>RC: accounts([mint, curve or pool, its vaults, fee config, metadata], P1)
  V->>V: venue, token program, raw TLV, authorities, metadata, mayhem, age, liquidity, creator, cost
  V->>RC: programAccounts(token program, size 165 / 170, memcmp mint at 0, slice 0..72, P1)
  V->>V: sum == supply, exclusions, top-10 and creator shares
  loop at most 3 holders, random order
    V->>RC: accounts([holder wallet, holder token account, reserves, fee config], P1)
    V->>RC: simulate(unsigned v0 sell, payer = seller = the holder, P1)
    V->>V: judge by s.5.7; forget the holder
  end
  V-->>A: SafetyVerdict (codes and numbers), cached, written by 3h's repo after the address scan
```

(c) Health, every 10 s
```mermaid
sequenceDiagram
  participant H as app/health.ts
  participant RC as counting ReadClient
  participant G as engine.time
  H->>H: stream state, logs live vs asked, gap rates, decode rate, failure counts by rule
  H->>RC: every 2 min: recentSignatures(marker, signer, fee account; limit 100, P3)
  H->>H: anchor rates, ratios, coverage of the marker page against sigTags seen
  H->>RC: every 5 min: chainTime (P0); then G.note(reading)
  H->>H: CLOCK from the guard's action, CLUSTER when the check is overdue, VENUE_CHANGED on a redeploy
  H-->>H: BreakerState[] for T1; alert codes through app/faults.ts (rate limited)
```

## 5. Rules

### 5.1 ingest/notes.ts and the gap ledger

- The stream subscribes one logs address (`STREAM_RULES.maxLogs` stays 2): FOMO's marker when U19 shows
  logsSubscribe takes it, else the signer. With the signer, a note counts as a trade only if its logs invoke
  pump.fun, PumpSwap or Jupiter v6 (s.3 ids); the rest are counted as non-trades. The second slot stays
  free for Phase 4's launch watcher. The choice is a constant in fomo/addresses.ts, set after U19.
- Each note is read inside its own try/catch (AF security 3): a throw (a cloned or foreign line is a
  TypeError) counts as `note-unreadable`, a gap; notes never cross threads (worker_threads is a network
  module, banned outside the network files already).
- Slot judgement (AE risk 6): with a feed slot F, a note above F + 150 is dropped (`ahead`, counted); below
  F - 150 it is a `stale-note` gap (the queue drops the newest, so a backlog ages out here). With no feed
  slot, notes are judged against the generation's highest note slot the same way, and DATA_STALE is open
  anyway. A note below the watermark (the highest accepted slot) minus 10 is `late`: it counts in its
  window and is left out of acceleration.
- Dedupe across `sub` and generations: a set of sigTags (HMAC of the signature, never the signature),
  bounded at 20,000, oldest slot evicted first; an eviction of a tag newer than F - 150 is a
  `dedupe-overflow` gap. Log text is compared only through `untrustedText` (s.37): two lines are always
  deep-equal objects.
- The gap ledger (AE risk 1 and the 7h-4 note): per drain it compares `seq` within a round (a jump is
  `seq-jump` with its count), `round` and `generation` (a change is `new-round` / `new-generation`: notes
  between rounds are missing), and the deltas of `stats().logs.sheds`, `.malformed`, `.late`, `.dropped`,
  `dropped.oversize`; `live` below the addresses asked is `logs-missing`; a stream not live is `stream-down`.
  Each gap carries its monotonic time. A window is complete only if no gap lies in it, so after a reconnect
  the 1-minute window recovers after a minute and the 15-minute one after 15 (ARCHITECTURE's warm-up).
- `confirmed` logs could in principle come from an abandoned fork (AE risk 6). Under Alpenglow confirmed is
  the finalized block (s.10, MEDIUM, one sample); a phantom trade would add one count to an aggregate and
  is accepted as a residual, recorded with U16's watch.

### 5.2 fomo/logs.ts and fomo/trades.ts

- Grammar (U27, from agave's log collector, recorded by the researcher before 3f is final): `Program <id>
  invoke [n]`, `Program <id> success`, `Program <id> failed: ...`, `Program <id> consumed ...`, `Program
  data: <base64 parts>`, `Program log: ...`, `Program return: ...`, `Log truncated`. Anything else is an
  unknown line: counted, and that note is not decoded. A success or failure for a program not on top of
  the stack breaks the note (no legs). `Log truncated` marks it truncated: legs before it count, the trade
  is incomplete.
- Only `Program data:` lines inside a pump.fun or PumpSwap frame are decoded, by discriminator (U22); an
  unknown discriminator in such a frame is counted for DECODE and VENUE_CHANGED (s.5.4). Program ids are
  compared as bytes against fomo/addresses.ts and VERIFIED_FACTS s.3; any other program is `other` and its
  id is not kept.
- Family: `pump` when a pump-family leg decodes, `other` when the note invokes only other swap programs,
  `unknown` when it cannot tell (truncated, broken). `failed` (non-null err) trades count for health only.
- A PumpSwap leg's mint comes from the pool cache (`mintVia: 'pool-cache'`); a pool not yet cached is read
  once (ingest/pools.ts, P3, batched every 5 s, up to 100 pools a call); until then the leg's mint is null
  (`'none'`, the trade incomplete). Lamports are set only when the quote mint is wSOL.
- The user's address becomes `userTag = tag('user', bytes)` at once; the signature becomes `sigTag`. Tags
  live in the windows for at most 15 minutes and are never stored, logged or sent (D1, D13). A new boot
  key makes every tag new.
- Decoder errors log program (as a short code), discriminator, error class and slot: never an address, a
  signature or log text (ARCHITECTURE s.7).

### 5.3 fomo/flow.ts (crowd flow)

- Every 5 s, per mint seen in the last 15 minutes, windows of 1, 5 and 15 minutes by monotonic receive
  time (a decision at t uses only trades received by t). Counts as in `FlowWindow`; sybil metrics: the top
  buyer's share of buy lamports, the share of buys in a slot with another buy, the share of buys of an
  identical size (ARCHITECTURE s.12); the median buy.
- Acceleration: buyers per minute in the last minute against the prior 5-minute average, null unless both
  windows are complete. Strategies (Phase 4) must use only complete windows, with FOMO_SIGNAL closed.
- At most 2,000 tracked mints; the least recently traded is evicted with a `mint-evicted` gap for it.
  Persisted per mint per minute (3h): counts and lamports only, no tags.

### 5.4 Health: anchors, the stream audit, breakers (app/health.ts, fomo/anchors.ts, fomo/audit.ts)

- Anchors every 2 minutes at P3: one `recentSignatures(limit 100)` each for the marker, the signer and the
  fee account (s.1 HIGH: all three answer). A rate is 99 over the page's block-time span; an unreadable
  page (shed, refused, failed) is a null reading.
- Baselines per hour of day, seeded from the 24-hour marker profile and the ratios of s.1 (marker/signer
  about 0.90, fee/marker about 1.0; MEDIUM and HIGH), replaced hour by hour by the median of our own
  readings over 7 days (persisted in 3h, numbers only).
- The stream audit reuses the marker page: entries with slots between the oldest on the page and F - 10
  are expected; seen = how many of their sigTags the stream delivered. Coverage under 95% is degraded,
  under 80% in two audits running is `coverage-low`. No feed slot or a stream not live: skipped.
- FOMO_SIGNAL (scope crowdflow) opens on: no marker note for 10 minutes while the stream is live
  (BUILD_PROMPT s.6); an anchor under 30% of its baseline for 10 minutes; a ratio moved over 20% for 10
  minutes; `coverage-low`; any anchor unreadable two cycles running; `logs-missing` for 30 s. It clears after
  30 minutes at 70% of baseline with coverage at 95% (RISK_POLICY s.8). An alert asks for re-verification
  when the reason suggests rotation. No leaderboard exists to freeze (D1).
- DECODE (crowdflow): the share of pump-family notes with user, side, mint and size all decoded, 20 points
  under its baseline (seeded from s.1's logs-only rates) for 10 minutes. VENUE_CHANGED (that venue): a
  programData deploy slot change of pump.fun or PumpSwap (one P3 read every 10 minutes), five unknown
  discriminators in 10 minutes, or the probe self-test of s.5.7; it voids that venue's cached verdicts.
- Logs missing (AE risk 4, AF risk 4): `live` below the addresses asked while the stream is live, for 30 s,
  is a `logs-missing` gap and opens FOMO_SIGNAL with an alert; after 60 s the stream is recycled, at most
  once every 5 minutes. This covers a refused id, an ack that never came, and an unwanted ack whose end is
  unconfirmed alike, so no ack timer is added to ws.ts.
- Failures (C6): app/chain-health.ts wraps the read client; every result is counted by `classifyFailure`.
  RPC_ERRORS opens at over 20% failures in 2 minutes or any P0 denial; DATA_STALE on node-behind or stale,
  and on the stream's `chain-our-bug` (AA risk 4); PROVIDER_BLOCKED on blocked; BUG is app/faults.ts's
  entry latch `bug`; CLUSTER is a new breaker name (all entries) while unverified, after `chain-unblocked`
  until a re-check, and when a check has been due for 10 minutes (Z risk 5). 'TOKEN' counts nowhere.
- The clock (C12, C13): `chainTime` at P0 every 5 minutes, each reading to `engine.time.note`; on
  `ahead-of-feed` one retry 3 s later. CLOCK is open whenever the guard's verdict action is entries-off, read
  at the moment `breakers()` is called (so a buy right after a `wall-mono-drift` is refused, not 30 s later).
  The loop's clock is the guarded one.
- Alerts: chain events map to app/faults.ts alert codes, at most once per code per 10 minutes
  (`chain-ws-oversize`, `chain-ws-unknown-sub` and `chain-api-version` included: AA security 4, Z security 2);
  `chain-p0-blind` is the "exits blind" alert, at once. Rent is read once per size (0, 165, 170) and kept a
  day (Z risk 7).

### 5.5 safety/vet.ts: the checks, cheap first

A verdict passes only if every check passes; one `reject` or `error` rejects. The first read that fails
ends the vet (`read-failed`, an error: short TTL). Thresholds come from the new `safety` tunables (bounds in
config/caps.ts, only stricter by the AI; placeholders in git, D2) and `risk.tokenAgeMs` and
`risk.curveProgressBps`.
1. venue: the pool is a pump.fun curve (not complete, progress under `risk.curveProgressBps`) or a PumpSwap
   pool whose base mint is the token and quote mint wSOL; anything else is `venue-unsupported` or
   `quote-not-sol`. Owner, size and discriminator must match the layout (U20, U21).
2. token program and extensions: the mint read raw (never jsonParsed: s.5's trap). SPL Token or Token-2022
   only. TLV parsed by type and length; an unknown type, a bad length or padding, or a Token-2022 mint over
   82 bytes without a valid TLV area rejects. The table of `phase0-token-safety.md` decides each type; an
   ALLOW-IF whose condition is not met rejects.
3. authorities: mint and freeze authority null (no launchpad exception: pump.fun revokes both at creation).
4. metadata: Token-2022 `tokenMetadata.updateAuthority` null and `metadataPointer` pointing at the mint with
   a null authority; SPL: the Metaplex account read, `isMutable` 0. A mutable or unreadable one rejects
   (stricter than the research's "log it": it costs pump.fun coins nothing).
5. mayhem: a mayhem curve or a 2B supply pump coin rejects (half its supply sits in a vault that trades).
6. age: the time since the bot first saw the token (first trade or pool event, in memory) at least
   `risk.tokenAgeMs`. The true age is never less, so this errs toward "too young"; a restart starts again.
7. liquidity: the real SOL reserve at least `safety.minLiquidityLamports`.
8. holders (s.5.6), creator: the curve's `creator` or the pool's `coinCreator` read from the layout; for a
   venue whose layout has one, an unreadable creator rejects (REVIEWS L1). The creator's share under
   `safety.maxCreatorShareBps`; `creatorKey = tag('creator', bytes)`; a creator on this run's blocklist
   rejects.
9. cost rule: RISK_POLICY s.5's items (venue fees both legs from the fee config, impact by the venue math,
   1% slippage per leg, network fees at the hard caps over 1 - pFail, 10% of the rent) at the minimum
   trade and at the hard per-trade cap. Reject only when both exceed the cost rule: risk applies it exactly
   at its own size (RISK_POLICY s.6).
10. sell probe (s.5.7), last because it is the most expensive.

### 5.6 safety/holders.ts (CHAIN_DESIGN s.30.4c)

- Queries: program = the mint's token program, `dataSize`, memcmp of the mint at offset 0, slice 0..72
  (mint, owner, amount: AD risk 3), P1, feature `safety`. SPL Token: size 165 (U25). Token-2022 with only
  the pump pattern's extensions: sizes 165 and 170 (U24). Any other extension set: `holders-size-unsupported`.
- The balances found must add up to the mint's supply exactly, else `holders-sum-mismatch`: an account of
  another size cannot hide a holder, and a transfer across sizes between the reads rejects too. A griefer
  can make a token unbuyable this way; that fails closed and is accepted.
- `too-large` (over the 2 MiB cap, a token with very many holders) is 'TOKEN' class: `holders-too-many`,
  never RPC_ERRORS.
- Excluded from the shares: accounts owned by the curve or the pool (their vaults). Top-10 of the rest under
  `safety.maxTop10ShareBps`; the creator's accounts summed. Only `HolderStats` leaves the vet.

### 5.7 safety/probe.ts and probe-tx.ts (CHAIN_DESIGN s.30.4d, s.33)

- Candidates: holders with at least `plannedTokens` (the venue math's tokens for the hard per-trade cap at
  the vet's reserves), excluding the curve's and pool's vaults, the creator, the top 10 and launch-slot
  buyers when known (Phase 4's launch watcher; in Phase 3 none are known: see design point P1 below).
  Shuffled with the injected `unitInterval`; at most 3 tried.
- Pre-read, one `accounts` call at the probe's priority: [wallet, token account, reserve accounts, fee
  config]. The wallet must be System-owned, `space` 0, with lamports above the 0-byte rent (650,240, s.10) plus
  5,000 per signature and the rent of any account the sell creates; the token account's mint and owner must
  match and its amount cover `plannedTokens`. The quote is the venue math on these reserves.
- The transaction (probe-tx.ts): unsigned v0, one signature of 64 zero bytes, payer = seller = the holder,
  zero blockhash (`replaceRecentBlockhash`), the venue's sell (U23) with a minimum out of 1 (the program
  must not fail on our slippage; the loss is judged here), plus creating and closing the holder's wSOL
  account where the venue pays out wSOL. It passes chain/rpc.ts's local check by construction.
- Judging, in this order (AD risk 4 and security 6; AF risk 2):
  1. a `lines` failure: `log-flood`, a reject of the token (entries); for a held position nothing changes;
  2. any other failure: `read-failed`, the vet ends (error, short TTL), counted by FAILURE_RULES;
  3. `err` an `instruction` error on the sell instruction: `honeypot`, reject at once (entries). For a held
     position it means stuck only while the venue's self-test is green (a probe on that venue passed within
     30 minutes); otherwise it is `inconclusive`, so a broken builder never stamps positions stuck. An
     instruction error on the wSOL create or close is `inconclusive`;
  4. any other `err`, or `executed` false: `inconclusive`, next holder;
  5. `err` null: the token balances present, exactly one entry at the seller's token-account index in each
     list, its decrease exactly `plannedTokens` (else `mismatch`, reject); the context slot within 25 slots
     after the pre-read's (else `inconclusive`); proceeds = the payer's SOL change plus the fee; `lossBps` =
     ceil((quote - proceeds) x 10,000 / quote): within `safety.maxProbeLossBps` passes, above is `loss-high`
     (reject), and proceeds above the quote by more than that bound is `inconclusive` (the state moved).
- No holder passes: `probe-no-holder` or `probe-inconclusive`, a reject. Five instruction errors on a venue
  without a pass in 30 minutes open VENUE_CHANGED for it ("probe builder may be broken").
- The holder's address, the SimResult and the holder list stay inside the call: never in a log, event,
  alert, the AI review, the database or a failure (AD security 6). Request texts are never logged (s.9). Only
  `ProbeSummary` leaves.
- Held positions (wired in Phase 4): the same path at P0 every 5 minutes, never awaited by an exit; only
  `honeypot` under a green self-test changes the position (stuck).

### 5.8 safety/cache.ts

Keyed by (mint, pool) and `ruleVersion` (a hash of the safety constants and the tunables in force). A pass
lives 60 s, a reject 5 minutes, a reject whose checks hold an `error` 30 s; `busy` is never cached. A
VENUE_CHANGED voids that venue; a settings version voids all. One vet in flight; a queue of 20; beyond it
`busy`. Phase 4's T1 accepts only a pass of the same pool and venue whose `expiresAt` is ahead.

### 5.9 D13 in practice: tags and the address scan

- `assertNoAddress(value, allow)` (core/redact.ts, 3a): walks plain data like `assertNoSecrets` and throws on
  any string holding a run of 32 to 44 base58 characters that decodes to 32 bytes, unless the whole string
  is one of `allow` (the record's own mint or pool in typed columns). `UntrustedText` is no plain data and
  is refused. Run at every Phase 3 write: verdict rows, flow minutes, health and decision lines, alerts.
  A refused write refuses the entry (no recorded verdict, no buy) and raises the `bug` alert.
- Creator bans in Phase 3 live in memory, keyed by `creatorKey` (per boot), so no creator address or stable
  fingerprint is stored. The cost: a ban does not survive a restart (see s.12, the question for later).

## 6. Conditions carried into Phase 3, each with its sub-step

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C1 | CD s.17 risk 2 | a mark's age counts from its context slot | 3c | `PoolAge.ageSlots` = feed slot - context slot; receipt time never makes it fresh |
| C2 | CD s.25 risk 2 | a result says whether the feed knew the slot; such an age is unknown; no lower context slot per account | 3a, 3c | `judged` on ChainResult; `ageSlots` null when not judged; ingest/pools.ts keeps the last slot per account and refuses a lower one |
| C3 | CD s.23 risk 4 | no negative age | 3c | met by 7f's 'ahead' refusal; a property test shows `ageSlots` is never negative |
| C4 | CD s.22 risk 8a | empty fee list = no reading; null account = missing | 3c, 3d | tests on every consumer |
| C5 | CD s.22 | events mapped to alerts; `chain-p0-blind` = exits blind | 3g | s.5.4 alerts |
| C6 | CD s.22 | apply FAILURE_RULES | 3a, 3g | `classifyFailure`; the counting client |
| C7 | CD s.23 risk 5 | CLUSTER entries off when overdue 10 min and after unblock | 3a, 3g | `CLUSTER` breaker name; health rule |
| C8 | CD s.23 risk 7 | rent cached per size; getBlockHeight at most 2 per 10 s | 3g | rent cache; the data plane calls no getBlockHeight; a test of every P0 rate |
| C9 | CD s.23 sec 2 | `chain-api-version` alert rate | 3g | met at source (8 per process, s.30.4b); mapped as info, once per 10 min |
| C10 | CD s.25 risk 4 | the stream's `chain-our-bug` is DATA_STALE and an alert | 3g | s.5.4 |
| C11 | CD s.25 sec 4 | oversize and unknown-sub once per message | 3g | alert limiter, counts in health |
| C12 | CD s.26, s.27 | chainTime every 5 min at P0 into `engine.time.note`; 'failed' by FAILURE_RULES; CLOCK from the guard; the loop's clock guarded | 3g | s.5.4 |
| C13 | CD s.27 risk 3 (hard) | a buy refused right after `wall-mono-drift` | 3g | `breakers()` reads the verdict live; test through app/approve-tx.ts |
| C14 | CD s.27 sec 2 | rule 6: type predicates, assertion signatures, generic returns, namespaces, `any` | 3a | s.10 rule A7, a canary each |
| C15 | CD s.29 sec 1, risk 2 | the confirming skewed reading from a second provider | 3g (record) | not buildable in Phase 3 (D3: one free provider): STATUS and the Phase 7 setup guide say plainly that a server that stays behind can halt the bot in about 10 minutes; carried to the second-provider step |
| C16 | CD s.29 sec 3, risk 3 | a finalized slot above the feed is no reading | 3a | `ahead-of-feed`; the retry in 3g; its count measured in the soak |
| C17 | CD s.30.4c | holder sizes; sum = supply; a trade between rejects | 3d | s.5.6 |
| C18 | CD s.30.4d, s.33 risk 4 | the probe's rules; a held position changes only on an instruction error | 3e | s.5.7 |
| C19 | CD s.33 risk 7, sec 6 | no third-party address or signature from SimResult, TxMeta or a token owner stored, logged, alerted or in the AI review | 3e, 3h | s.5.7, s.5.9; a property test serialises every output |
| C20 | CD s.33 | the decode audit skips v1 | 3a | no getTransaction audit runs in Phase 3 (every FOMO trade is v1, s.1); the `v1` code is ready for when U18 lands; a test that the data plane never calls `transaction` |
| C21 | CD s.33 | U18 before other people's transactions are read | 3g | the same test; logs notes carry no transaction bytes |
| C22 | CD s.33 | the address scan for persisted probe outcomes | 3a, 3e, 3h | `assertNoAddress` at every write |
| C23 | CD s.36 risk 3 + re-check | recycle when still over the share 60 s after a shed's unsubscribes, with or without logs | 3b | ws.ts, at most once per 5 min; before any address is passed to `logs` |
| C24 | CD s.36 risk 4, AF risk 4 | an alert when `live` < asked (the no-ack-timer choice) | 3b, 3g | 3b tests the unconfirmed-end case in `stats()`; 3g's `logs-missing` alert and recycle |
| C25 | CD s.36 risk 6 | duplicates across subs and generations; slot judgement; stale notes aged out; forks | 3f | s.5.1 |
| C26 | CD s.36 sec 7 | only named parser modules import `untrustedText` | 3a | rule A2 names fomo/logs.ts |
| C27 | CD s.36, s.35 | crowd flow reads gaps from seq, round, generation, sheds, malformed, late, dropped.oversize (and refused, live) | 3f | the gap ledger |
| C28 | CD s.37 | log text compared only through `untrustedText` | 3f | a test with two different lines |
| C29 | CD s.37, AF risk 2 | over `MAX_LOG_LINES`: a per-token refusal, never a provider error; the probe rejects | 3a, 3e | `lines` code, 'TOKEN' class |
| C30 | CD s.37, AF sec 3 | each note in its own try/catch; no notes across threads | 3f | s.5.1 |
| C31 | REVIEWS L1 | reject when a creator should exist but cannot be read | 3d | check 8 |
| C32 | STORAGE C30 | `assertNoSecrets` input cap | 3a | cap 64 KiB per string, 1 MiB per call (larger: refused) |
| C33 | math.ts header | each venue's exact rounding | 3c | replay of recorded trades (U26) |
| C34 | CD s.30.8 | U15, the simulation's success shape | 3e | researcher's first holder probe, redacted, before 3e is final |
| C35 | ARCH s.13 | the marker logs subscription, "the first Phase 3 check" | 3b | U19, before the address constant is set |
| C36 | REVIEWS A | guard-hook fixes before the bot first writes fomo-bot/data | none in Phase 3 | no Phase 3 run writes there (tests use temp folders, the researcher the scratchpad); due before Phase 4's local paper run, with the owner's approval prompts |

## 7. Fixtures from real mainnet data, with no person's address in them

Who: the researcher records, in the scratchpad only, read-only and paced under s.9's budget; the
test-engineer turns the scrubbed output into fixtures; the security-auditor checks every fixture file in
its review (the scan cannot see everything: review Z security 4).

How:
1. A scratch script keeps every raw answer in memory and writes only a fixture spec: field values, with
   every 32-byte value that is not on the public allowlist replaced by a label (`'user-1'`,
   `'creator'`, `'holder-3'`, `'authority'`); signatures by labels; slots and block times by offsets from
   a placeholder. Free log text keeps its words, and any base58 run in it becomes a label.
2. Tests build the bytes from the spec at run time (`buildMint`, `buildCurve`, `buildPool`,
   `buildTradeEventLine`, `buildSimResult`); a label becomes 32 bytes of sha256("fomo-bot fixture: " +
   label), so no base58 or hex literal of a fake exists either.
3. In the scratchpad the script rebuilds each fixture and compares it with the raw bytes: equal except in
   the labelled ranges. It prints offsets and counts only; the research note records, per fixture, the
   public mint or program, the date, what was labelled and that the comparison held.
4. The fixture scan gains a hex rule (s.10, A6) and the new public allowlist entries, each with its reason.

| Fixture | Source | Expected |
|---|---|---|
| FOMO notes: pump-curve leg, PumpSwap leg, DFlow-only, Jupiter-only, failed, truncated, signer non-trade | fresh recordings (U22, U27) | legs and completeness flags; DFlow's program is a label (UNVERIFIED id) |
| pump create_v2 mint, mayhem `897tn...` | token-safety rows 15-16 | static checks pass; mayhem rejects |
| Fartcoin (legacy SPL, curve complete) | row 21 | `curve-complete` on the curve; its PumpSwap pool path |
| USDC | row 22 | `mint-authority` |
| PYUSD | row 23 (authorities labelled) | `extension-rejected` (permanent delegate) |
| BERN | row 37 (fee authority labelled) | `extension-rejected` (fee authority set) |
| TUCAT (active freeze authority; no claim it is a scam) | row 39 | `freeze-authority` |
| LIBRA (liquidity pulled with clean authorities) | row 38 | `venue-unsupported` and `metadata-mutable`: a static pass would not have been safety |
| a pump.fun creator dump (curve states before and after) | researcher picks one public example (U28) | `creator-high` before; the reserve drop for Phase 4's exits |
| a Token-2022 mint with a transfer hook | researcher (U28), else synthetic | `extension-rejected` |
| holder lists (sizes 165, 170, an odd size, a sum short by 1) | synthetic from a recorded count | s.5.6 codes |
| simulation answers: success (U15), instruction error, InvalidAccountForFee, 2,049 lines | U15's redacted shape; the rest synthetic from it | s.5.7 outcomes |
| launch-slot pattern `5w3sGr...` | row 34 (buyers labelled) | same-slot and identical-size shares |

The official IDL files are not committed (licence UNVERIFIED, TEST_PLAN s.6): tests compare our layouts with
the IDL's hash and fields when the file is present locally.

## 8. Failure modes of the new modules

Fail closed: anything ambiguous is a reject or an incomplete window, never an entry. No row blocks or delays
an exit: the exit path never calls safety, ingest or fomo.

| What fails | Detected by | What the bot does |
|---|---|---|
| logsSubscribe refused, unacked, or ended unconfirmed | `live` < asked for 30 s | `logs-missing` gap, FOMO_SIGNAL, alert; recycle after 60 s, at most every 5 min |
| the marker is not accepted (U19) | the same, from the first connect | as above; the signer constant after the researcher's check |
| stream still over its share after a shed | `chargeStream` 60 s after the unsubscribes | recycle (3b), at most every 5 min |
| notes lost (queue full, oversize, malformed, seq jump, new round or generation, shed ids) | gap ledger | the windows touched are incomplete; coverage audit; no crowdflow entry on them |
| a note unreadable (clone, forged line) | TypeError in its try/catch | `note-unreadable` gap; the next note goes on |
| duplicate note | sigTag set | dropped; `dedupe-overflow` gap if the set evicts a recent tag |
| note ahead of the feed by 150, or behind | slot judgement | dropped and counted; `stale-note` gap |
| truncated logs, unknown line, broken stack | parser | that trade incomplete or undecoded; DECODE rate falls |
| unknown event discriminator in a pump frame | decoder | counted; five in 10 min: VENUE_CHANGED for the venue, alert |
| pump.fun or PumpSwap redeployed | programData slot, every 10 min | VENUE_CHANGED, cached verdicts voided, alert |
| pool to mint unknown | pool cache miss | leg mint null; trade incomplete; one batched read next tick |
| anchors unreadable (shed at level 2, 429) | null readings two cycles | FOMO_SIGNAL (fail closed) |
| FOMO rotates its signer, marker or fee account | anchor low, ratio moved, marker silent | FOMO_SIGNAL, alert asking for re-verification |
| stream silently loses messages | audit coverage < 80% twice | FOMO_SIGNAL; < 95% degraded |
| any read in a vet fails | ChainResult failure | `read-failed` reject, 30 s TTL; counted by FAILURE_RULES |
| holder answer too large | `too-large` on getProgramAccounts (safety) | `holders-too-many` reject; never RPC_ERRORS |
| holders do not add up to supply | sum check | `holders-sum-mismatch` reject |
| creator unreadable where the layout has one | decoder | `creator-unreadable` reject |
| unknown Token-2022 extension, bad TLV | raw parser | reject |
| probe: no candidate, all inconclusive | s.5.7 | reject |
| probe: a hook prints more than 2,048 lines | `lines` | `log-flood` reject (entries); nothing for a held position |
| simulation success shape differs (U15) | strict decoder: `shape` | every probe `read-failed`: every buy rejected, RPC_ERRORS, alert; a small fix |
| our sell builder broken | instruction errors on a venue, no pass in 30 min | VENUE_CHANGED; held positions are not stamped stuck |
| vet queue full | 20 waiting | `busy` reject, not cached |
| a third-party address reaches a write | `assertNoAddress` | write refused, entry refused, `bug` alert |
| an exception inside ingest or fomo | the tick's catch | DATA_STALE (entries off), `bug` alert; the stream and exits go on |
| chainTime finalized slot above the feed | `ahead-of-feed` | no reading; one retry; stale after 10 min: entries off |
| cluster check overdue 10 min | health | CLUSTER: entries off, exits go on |
| memory: too many mints or tags | caps (2,000 mints, 20,000 tags, 15 min) | eviction with a gap; bounded |

## 9. Budgets per loop (ARCHITECTURE s.2 loops, s.6 caps per 10 s)

| Loop | Cadence | Calls | Priority | Per 10 s (cap / P0 reserve) |
|---|---|---|---|---|
| ingest drain, decode, flow | 250 ms; flow 5 s | none | - | - |
| pool to mint, watched pools | 5 s, batched up to 100 | getMultipleAccounts | P3 | at most 2 (20 / 8) |
| anchors and the stream audit | 2 min | getSignaturesForAddress x 3 | P3 | 0.25 (3 / 2: 1 non-P0) |
| programData deploy slots | 10 min | getMultipleAccounts x 1 | P3 | 0.02 |
| clock | 5 min (+ one retry) | getSlot finalized, getBlockTime | P0 | under 0.1 each (P0 only) |
| cluster, rent | hourly; once per size a day | getGenesisHash, rent | P0 | under 0.01 |
| a vet | on demand, one at a time | gMA 1 + 1 per probe; gPA 1-2; simulate 1-3 | P1 | gPA 4 / 0; simulate 4 / 2 (2 non-P0): about one vet per 10 s at most |
| decode audit | none until U18 | getTransaction | - | 0 |
| stream | always | slotSubscribe + 1 logs | P0 / shared | about 54 KB/s, 83 at peak (s.1); signer +11% |

Phase 4 adds the exit marks (P0, one batched getMultipleAccounts per 5 s) and the held re-probes (P0
simulate, one per position per 5 minutes): both fit the P0 reserves above. P1 is never shed; if P1 is denied
the vet rejects (`read-failed`) and nothing else waits. Degrade order unchanged (ARCHITECTURE s.6).

## 10. Architecture rules to add (tests/architecture/import-graph.test.ts), each with canaries

- A1 `PURE` gains `fomo: []`, `ingest: []`, `safety: []`; `venues` gains `node:crypto` (`createHash` only,
  for PDAs). Purity across imports holds (their ALLOWED lists name only pure folders). Canaries:
  `setTimeout` in fomo/x.ts, `Date.now()` in safety/x.ts, `process` in ingest/x.ts, `createHmac` in venues/x.ts.
- A2 `untrustedText` is imported at runtime by fomo/logs.ts only (a named static import); no namespace import
  of chain/decode.ts outside chain/; no re-export. Canaries: safety/x.ts, app/x.ts, a namespace import, a
  re-export from fomo/index.ts.
- A3 the read client's `simulate` is called only in safety/probe.ts (typed rule on the member of a
  `ReadClient`; execution/ adds its name in Phase 8). Canary: a call in ingest/x.ts.
- A4 RESTRICTED_FILES: `app/tags.ts` and `app/data-plane.ts` by app/engine.ts only; `safety/probe-tx.ts` by
  safety/probe.ts only; `fomo/addresses.ts` may be imported by fomo/, ingest/ and app/ only.
- A5 execution/, exits/, risk/ and strategies/ import nothing from safety/, fomo/ or ingest/ at runtime
  (strategies: types only). Canary: execution/x.ts importing safety/vet.ts.
- A6 the fixture scan refuses runs of 64 or more hex characters outside its allowlist (closing review Z
  security 4's hex gap), and its address allowlist gains each public Phase 3 address with its reason: the
  pump.fun, PumpSwap, fee and Metaplex programs, Global, the two FeeConfigs, Token-2022, ATA, Jupiter v6,
  FOMO's signer, marker and fee account (FOMO's infrastructure, not users), and each fixture mint of s.7.
- A7 rule 6 (C14): type predicates and assertion signatures whose target is guard-like, calls whose generic
  return is filled in as one, a module namespace that is one, and `any` flowing into a guard or a guarded
  clock. A canary each.
- A8 the literals of FOMO's three addresses appear only in fomo/addresses.ts (and the scan's allowlist).

## 11. The split

Each sub-step: tests first, its own commit, a planted-bug run (a new runner in the scratchpad, as STATUS
says), CHAIN_DESIGN-style "as built" notes in this file, TEST_PLAN s.3. Everything touches network access,
safety or the money path's inputs, so D14 keeps both reviewers, one round every two sub-steps.

| Step | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|
| 3a | chain, core, risk and architecture amendments: `judged`, `lines`, `v1`, `classifyFailure`, `ahead-of-feed`, `assertNoAddress`, the input cap, `Tag` types, `CLUSTER`, rules A1-A8 | `judged` false without a feed slot (P); 'TOKEN' exactly for the three cases and nothing else (P); 2,049 lines is `lines`, 2,048 decodes (P); 0x81 is `v1`; `ahead-of-feed` at feed + 1, a reading at feed (P); the scan on nested values, keys, an allowed exact mint, a 32-byte value inside text, `UntrustedText` (P); the input cap; each rule's canaries | - |
| 3b | ws.ts: the over-share recycle; the unconfirmed-end case | still over the share 60 s after the unsubscribes recycles, once per 5 min, with and without logs (P); under the share never (P); an unwanted ack with an unconfirmed end leaves `live` < asked (AF) | 3a |
| Review 1 | 3a and 3b, both reviewers | | |
| 3c | venues decoders, PDAs, sell instructions; ingest/pools.ts | exact size, owner and discriminator, a field out of range is null (P); `layoutHash` pinned; PDA vectors of phase0-token-safety row 19; replayed trades against the math, exact or pessimistic with the difference recorded (P); sell bytes unsigned v0 passing the local check (P); age by slot, null when not judged, a lower context slot refused (P); a null account is missing | U20-U23, U26 |
| 3d | safety static checks, holders, creator, cost, cache, `safety` tunables (owner prompt for config/caps.ts) | every TLV type, an unknown type, bad lengths, the jsonParsed trap (P); each ALLOW-IF edge (P); holder sizes, sum off by one, `holders-too-many` as 'TOKEN' (P); creator unreadable (P); cost at both sizes; every s.7 mint fixture; an `error` check rejects (P); TTLs and `ruleVersion`; no probe means reject | 3c, U24, U25 |
| Review 2 | 3c and 3d | | |
| 3e | the sell probe | each pass condition removed in turn rejects or is inconclusive as s.5.7 says (P); instruction error: entry reject, held stuck only under a green self-test (P); three inconclusive then reject; `lines` (P); slot window; five instruction errors open VENUE_CHANGED; a property test that no output, event or error string holds the holder's address or a signature (P) | 3d, U15 |
| 3f | fomo/logs.ts, trades.ts, flow.ts; ingest/notes.ts, gaps.ts; the tagger | the grammar and stack: nested calls, failures, truncation, unknown lines (P); event decoding and every completeness flag (P); tags differ across boot keys and expire at 15 min; dedupe across subs and generations (P); slot judgement (P); every gap code from its stats delta (P); a cloned line counted malformed, the next note decoded (P); two distinct lines deep-equal yet counted apart; windows, sybil shares, acceleration null when incomplete; replay 1x and 10x, duplicates and shuffles identical | 3c, U22, U27 |
| Review 3 | 3e and 3f | | |
| 3g | app/health.ts, chain-health.ts, data-plane.ts, the clock cadence, alerts | anchor rates and seeded baselines; each FOMO_SIGNAL rule opens and clears (P); DECODE; coverage audit; `logs-missing` alert and recycle (P); RPC_ERRORS at 20% and on a P0 denial, 'TOKEN' ignored (P); CLUSTER overdue (P); chainTime every 5 min into `time.note`, the retry; a buy refused right after `wall-mono-drift` (hard, P); every P0 rate within its cap; VENUE_CHANGED on a deploy slot change; the alert limiter; the data plane never calls `transaction` (P) | 3f, 3e |
| 3h | storage migration 2 and its repos | STRICT tables with CHECKs (codes from fixed lists, amounts as canonical text); writers only in their repos (write rules); `assertNoAddress` at each write (P); retention (flow 30 days); the pinned migration hash; STORAGE's conditions before migration 2 (C37, ALTER refused) | 3d-3g |
| Review 4 | 3g and 3h; then the 30-minute shadow (s.2.3) | | |

## 12. UNVERIFIED, design points, owner questions

UNVERIFIED, each with the check that settles it (researcher, scratchpad, read-only, redacted):
- U15: the success shape of simulateTransaction: the first holder probe of a real pump.fun token; until then
  the strict decoder refuses it and every buy is rejected.
- U18: the v1 signature layout: SIMD-0385 and agave's v1 message code; until then no getTransaction audit.
- U19: logsSubscribe with `mentions: [marker]` (not an account): subscribe for 2 minutes and compare the
  notes with the marker's signatures page; fallback: the signer (works, s.9).
- U20: the pump.fun curve, Global and FeeConfig layouts (fields, offsets, sizes, discriminators, `creator`,
  the mayhem flag): the official IDL at a pinned commit, plus one live account decoded.
- U21: the PumpSwap pool and global config layouts, `coin_creator`, and how a canonical pool is told apart:
  the IDL plus one live pool. Until settled, the pool's fee is taken as the higher of tier and flat.
- U22: the pump TradeEvent and PumpSwap Buy/SellEvent layouts and discriminators, and that each appears once
  as a `Program data:` line: the IDLs plus recorded notes.
- U23: the accounts and data of the current pump.fun and PumpSwap sell instructions (pump.fun changes often;
  RISK_POLICY s.5's volume accumulator account included): the IDLs, checked by U15's probe.
- U24, U25: holder account sizes on a pump.fun Token-2022 mint (counts by size) and the SPL Token holder
  query on the public endpoint: one query each.
- U26: each venue's exact rounding: replay 20 recorded trades per venue against venues/math.ts.
- U27: the log-line grammar: agave's log collector and invoke-stack source at v4.4.x.
- U28: a public pump.fun creator-dump example and a Token-2022 transfer-hook mint for the fixtures.
- Carried: the anchors' hourly profile and ratios (one day, one 500 s window: MEDIUM) until our own week of
  baselines; U16 (`confirmed` removal) and the fork residual.

Design points for the reviewers (no owner decision: they follow or tighten what was approved):
- P1, launch-slot buyers: ARCHITECTURE s.5 excludes them from the probe, but Phase 3 cannot know them for a
  token whose launch it did not see, and finding them means paging a token's whole history (too expensive
  on the free endpoint). The design excludes them when known and always excludes the top 10 and the
  creator. Why this is not a loosening: they matter only for a token that can treat insiders differently
  (a hook, a freeze, a pause, a delegate), and the static checks already reject every such token. If a
  reviewer disagrees, the strict alternative is "no probe, so reject" for every token whose launch was not
  seen, which would stop crowd-flow entries almost entirely.
- P2, `ahead-of-feed` with no margin (C16): fail closed; if the soak shows HTTP often a slot ahead of the
  stream, a measured margin is its own reviewed change.

Owner questions: none for Phase 3. Nothing here loosens a rule. One permission prompt will come in 3d, to
add the `safety` bounds to config/caps.ts; it adds limits and loosens none.

To ask before Phase 4's rug exits write the first creator ban (not now): should a creator ban survive a
restart, kept as a keyed fingerprint that cannot be turned back into the address (D13 stays: no address is
stored)? Recommended: yes. Until answered, bans last one run.

For the owner to know (no decision):
- Crowd flow sees full detail for only about half of FOMO trades (the pump.fun family: s.1), so the signal
  leans toward those tokens.
- A token passing the static checks is not safe: every pump.fun coin passes them by construction.
- The data server sees which holder wallet the bot simulates (as before, review AD).
- Until the researcher confirms the marker works on the stream, the bot may listen to FOMO's signer instead
  (about 11% more data).
