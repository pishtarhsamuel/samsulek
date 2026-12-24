# Phase 3 design: data and safety (ingest/, fomo/, safety/, the venue decoders)

Architect, 2026-11-30; brought up to date on 2026-12-03 (s.13 lists every change) with VERIFIED_FACTS s.11
(`docs/research/phase3-data-safety.md`) and the step 8 code and conditions (ENGINE_DESIGN.md), after the owner's
OK to start Phase 3 (D22). Design only, no code. Facts used: VERIFIED_FACTS s.1, s.3, s.5, s.9, s.10 and s.11 and
the research notes they cite. Anything still unverified is marked UNVERIFIED in s.12 with the check that settles
it, and no sub-step that depends on it is final before the fact is recorded. Nothing here is filled in from memory.

## 0. In plain English

Phase 3 teaches the bot to see and to judge, still without trading, with no money and no key:
- **See.** The bot listens to the free public Solana stream for transactions that carry FOMO's trade marker (on
  2026-11-30 the researcher confirmed the stream accepts it). From each one it reads, where the logs allow, which
  token was bought or sold, the side and the size. It never keeps a FOMO user's wallet address: each user becomes a
  random-looking label that lives in memory for at most 15 minutes and changes at every restart. Per token it adds
  the trades up into 1, 5 and 15 minute windows ("crowd flow"). Any hole in the data marks the windows it touches
  as incomplete, and an incomplete window can never justify a buy.
- **Watch the watcher.** The bot learns what "normal" FOMO activity looks like from its own counts (FOMO was about
  half as busy on 2026-11-30 as in early November, so old numbers are not trusted). If FOMO goes quiet, changes its
  addresses or the stream loses messages, crowd-flow buying stops and you are alerted. Background checks run at
  the lowest priority: when the free data server is busy they are skipped, and a skipped check can never stop the
  bot by itself; crowd flow just waits until a check succeeds again.
- **Judge a token.** Before any buy, a safety check reads the token itself (who can still mint or freeze, hidden
  Token-2022 features), its pool, its holders (the top 10 and the creator may not own too much), and then pretends
  to sell: it asks the chain to simulate a sale by a random ordinary holder, without any key and without signing.
  Anything unclear is a "no". A "yes" lasts one minute.
- **Real prices for paper.** The pool reader built here is what the paper engine of step 8 uses to price its
  pretend trades.
- Selling is never blocked or delayed by any of this.
- Later in Phase 3, with its own design ("part 2"): the engine's run loop, the exit loop, and the Telegram commands
  /pause, /kill, /panic and /sell.
- No owner decision is needed to build part 1 (s.12). One permission prompt comes in 3d: it adds safety limits to
  `config/caps.ts` and loosens none.

## 1. Facts used, and what is still open

Used as recorded:
- s.1: FOMO's signer, marker and fee account (FOMO's infrastructure, not users); the logs-only decode rates (as a
  measurement, never a health baseline); the stream's size.
- s.3: program ids, pump Global and the two FeeConfig accounts, the create_v2 mint pattern, rent.
- s.5 and `phase0-token-safety.md` rows 1-25: the jsonParsed trap, simulation with an unsigned funded payer.
- s.9 and s.10: every chain method's shape, `MAX_LOG_LINES`, shared subscription ids, Alpenglow (`confirmed` =
  `finalized`), the 10,000-byte log limit that also truncates simulation logs.
- s.11 (2026-11-30): the version 1 transaction layout (U18); logsSubscribe on the marker accepted, its notification
  shape, 1.68 notes/s and 12.6 KiB/s in one 40 s window (U19); SPL Token is p-token, immutable, same layouts;
  the deploy slots of pump.fun (2026-11-27, block 0 tax), PumpSwap and pump fees (2026-11-20), Token-2022 and CPMM;
  the fee recipient rotation (program-owned accounts that cannot pay a fee); pump account sizes and the prefix rule
  (curves of 150, 166 and 206 B live at once; Global 1,104 B; GlobalConfig 949 B; Pool 287 B by the IDL);
  discriminators keyed by (program id, discriminator), pump and PumpSwap sharing buy, sell, buy_v2 and sell_v2,
  `40c6cde8260871e2` being any program's SwapEvent; the v3 trades (`sell_v3`, 17 accounts, no fee recipient;
  `CashbackCoinNotSupported` 6094 on cashback coins, where v2 works); the live fees (curve 1.25%, custom-pair creator
  fees, the block 0 tax at 0, PumpSwap's market-cap and stable tiers, effective reserves with
  `virtual_quote_reserves` at 0 on all pools); `max_curve_depth` 5; Raydium CPMM's interface, its SwapEvent with no
  user, its reserves net of fee counters, 26 configs; the mint and account layouts, the AccountType byte at 165, the
  29 extension types and their sizes, the account extensions a mint forces, holder account sizes; the two holder
  queries that cover every Token-2022 account; U15 seen live; the instruction-error shape and its attribution by the
  first `failed` line; the token, Anchor and venue error codes; public honeypot and rug mechanisms; the fixture
  method (record, sanitize, verify, save) and its residual risk.

Still open (s.12): U20 to U23 narrowed to small checks, U26 (rounding), U28 designed around, U29 (a full sell probe
live, new). U27 settled on 2026-12-06 (VERIFIED_FACTS s.11; s.5.2 and s.15). DFlow's program id stays UNVERIFIED (s.1; s.11 does not record it): no code names it, and
fixtures carry it as a label.

## 2. Placement, scope and Definition of Done

### 2.1 What part 1 builds

| Area | Files (new unless marked) | Holds |
|---|---|---|
| venues/ | `pump-curve.ts`, `pumpswap.ts`, `fee-config.ts`, `fees.ts`, `events.ts`, `pda.ts`; `math.ts` (built) | account decoders by the prefix rule (curve, Global, FeeConfig, PumpSwap Pool and GlobalConfig), the fee rules (s.5.10), event decoders (pump TradeEvent, PumpSwap Buy/SellEvent) keyed by (program id, discriminator), PDAs (ProgramData included); pure |
| ingest/ | `logs.ts`, `notes.ts`, `gaps.ts`, `pools.ts` | the invoke-stack log parser (the only reader of log text, for stream notes and simulations alike), notes to `MarketEvent`s, the gap ledger, decoded accounts to step 8's `PoolRead`; pure |
| fomo/ | `addresses.ts`, `trades.ts`, `flow.ts`, `anchors.ts`, `audit.ts` | FOMO's public addresses (s.1), the trade decoder with completeness flags, crowd-flow windows, learned baselines, anchor and audit rules; pure |
| safety/ | `mint.ts`, `policy.ts`, `holders.ts`, `cost.ts`, `vet.ts`, `cache.ts`, `probe.ts`, `probe-tx.ts` | raw mint and TLV parser, the extension and authority policy, holders, the cost rule and minimum trade, the vet pipeline, the verdict cache, the sell probe and its builder; pure, client handed in |
| chain/ (amend) | `limits.ts`, `budget.ts`, `client.ts`, `rpc.ts`, `decode.ts`, `ws.ts` | `judged`, the `lines` code, `classifyFailure` by priority, `ahead-of-feed`, the P1 reserve, the Token-2022 holder query, the over-share recycle |
| core/, risk/ (amend) | `redact.ts`, `tags.ts` (types); `blocks.ts` | `assertNoAddress` over plain data (on 8b's `addressLike`); the `Tag` types; the `CLUSTER` breaker name |
| app/ | `tags.ts`, `pool-reader.ts`, `chain-health.ts`, `health.ts`, `data-plane.ts` | the per-boot tagger; the real `PoolReader` (execution/paper-model.ts) with its time bound; the counting read client; the breaker source and alerts; the composition and `entryVerdictOf` |
| telegram/ (amend) | `auth.ts`; tests/architecture | the runtime brand per kind and the brand rule's gaps (3j) |
| storage/ (migration 4) | `schema-v4.ts`, `repo-safety.ts`, `repo-flow.ts` | verdict rows, per-minute flow counts, hourly baselines: numbers and codes only (migrations 2 and 3 came with step 8) |
| config/ | `tunables.ts`, `caps.ts` (owner prompt) | a `safety` group: top-10 share, creator share, minimum liquidity, probe loss; placeholders in git (D2). (s.17) No transfer-fee value: every transfer-fee mint is rejected (s.17.3, s.17.5) |

### 2.2 What it leaves for later

- **Part 2 of Phase 3**, its own architect design after review 5, before its code (ENGINE_DESIGN s.3, s.7, s.9,
  s.28.2, s.35 to s.36.2; D22): the process entry (cli/), the run loop (boot order, `recoverAtBoot`, the reconciler
  every 5 minutes), the exit loop (marks, universal exits, the held re-probe's caller, the exit pool from the
  position's own record, the re-ask rule after `exit-fee-budget`), and the owner commands /pause, /kill, /panic and
  /sell. s.6 names every condition it carries ("part 2"). Phase 3 is done when both parts are.
- Phase 4, with the first strategy: strategies/; T1's use of the verdict (a fresh pass of the same pool and venue,
  `EntrySignal.creator = verdict.creatorKey`); crowd flow entering only on complete windows, FOMO_SIGNAL closed, a
  learned baseline and an audit at most 10 minutes old (s.5.3); trending sources (Jupiter, GeckoTerminal,
  DexScreener: each a new network file and a terms check); the launch watcher (pump create events, launch-slot
  buyers).
- Phase 7: the soak's measurements, the move to `finalized` (CHAIN_DESIGN s.30.4a).
- Not built: a FOMO wallet leaderboard or any per-user history (D1); Raydium CPMM decoders until a strategy needs
  them (CPMM pools are rejected as `venue-unsupported`; when built, s.11's facts apply: no user field, reserves are
  vault balances minus the fee counters); the getTransaction decode audit (by choice now that U18 is settled: s.5.2).

### 2.3 Definition of Done for part 1

1. Sub-steps 3a to 3j (s.11) built tests first, each with a planted-bug run; both reviewers per pair (D14); every
   condition of s.6 met or carried with its named step.
2. Every line and branch of the new and changed files covered, as in Phase 2; typecheck and the lockfile check
   clean; the root checks pass. No new dependency.
3. Replay: the scrubbed FOMO fixtures through ingest, fomo and the aggregator at 1x and 10x on a fake clock give
   identical snapshots; every event twice and shuffled within 20 slots gives identical snapshots (3g-7, R153: past 10
   slots a note is `late` by s.20.2 step 5, so there `lateTrades` and the acceleration follow the order it came in).
4. Every safety fixture of s.7 gets its expected verdict and reason code.
5. A 30-minute read-only shadow of the data plane from a scratchpad script against the public endpoint (keyless,
   nothing written to fomo-bot/data): notes per second, bytes, decode rate, coverage, P3 reads granted and shed, and
   the outcome codes of at least 10 vets, recorded in STATUS (counts only, no address).
6. VERIFIED_FACTS holds the checks of U20 to U29 (or each is designed around as s.12 says); TEST_PLAN s.3 and STATUS
   updated; summary to the owner when asked (D17); commit.

## 3. Interfaces and types

Every field `readonly`, every returned object frozen (left out for width). Amounts are bigint base units. No type
below that is persisted, logged or alerted holds another person's address or signature (D13; review AD security 6):
those exist only inside one call, as `Address` values that never leave it, or as `Tag`s.

```ts
// ---- core/tags.ts (types only) and app/tags.ts (the one implementation)
type Tag = string & { readonly u: 'tag' };
// base64url of the first 16 bytes of HMAC-SHA256(bootKey, domain || 0x00 || bytes)
type TagDomain = 'user' | 'sig' | 'creator';   // bootKey: 32 bytes from core/rng.ts, per boot, never stored or logged
interface Tagger { tag(domain: TagDomain, bytes: Uint8Array): Tag }   // 22 characters: passes T1's isIdText (s.5.9)

// ---- venues/ (pure). Decoders take the account's owner and bytes. The length rules per account are s.16.2's
// table (s.16): a curve of 150 to 206 B decodes as the longest layout that fits when the bytes past it are 0; a pool
// of 287 to 301 B when bytes 287 on are 0; Global (1,104), GlobalConfig (949) and FeeConfig (4,097) at their exact
// length. Data past the newest known content, or a longer account, is 'newer' (fail closed, s.5.4); a wrong owner or
// discriminator, a shorter length, data in a partial field, a bool not 0 or 1, a field out of range: null.
type Decoded<T> = T | 'newer' | null;
interface CurveAccount { virtualQuote: Lamports; virtualToken: TokenUnits; realQuote: Lamports; realToken: TokenUnits;
  supply: TokenUnits; complete: boolean; mayhem: boolean; cashback: boolean;
  creator: Address | null;                  // the zero key reads as null
  quoteMint: Address | null;                // (s.16) null: the zero key, SOL; anything else is refused 'quote-not-sol'
  creatorFeeBps: Bps; createdAtSlot: Slot | null /* 0 reads as null: no tax */; bytes: number }  // 150 to 206 (s.16)
interface PumpGlobal { block0TaxBps: Bps; feeRecipients: readonly Address[] }          // exactly 1,104 bytes (s.16)
interface SwapPool { index: number; creator: Address | null /* canonical: the pool-authority PDA */; baseMint: Address;
  quoteMint: Address; baseVault: Address; quoteVault: Address; coinCreator: Address | null; mayhem: boolean;
  virtualQuoteReserves: bigint /* signed i128 (s.16) */; creatorFeeBps: Bps; protocolFees: bigint; creatorFees: bigint;
  bytes: number }                                                                      // 287 to 301 (s.16)
interface SwapGlobalConfig { disableFlags: number; protocolFeeRecipients: readonly Address[] }  // 949 bytes
interface FeeConfigAccount { flat: FeeParts; tiers: readonly FeeTier[]; stableTiers: readonly FeeTier[];
  exotic: FeeParts }                        // (s.16) 4,097 bytes; FeeParts and FeeTier as in venues/math.ts (s.16.1)
// venues/spl.ts (s.16): base layouts only (3d's safety/mint.ts parses the extensions)
interface MintBase { program: 'spl' | 'token-2022'; supply: TokenUnits; decimals: number }
interface TokenAccountBase { program: 'spl' | 'token-2022'; mint: Address; owner: Address; amount: TokenUnits }
// venues/pda.ts (s.16): pure bigint ed25519 test, createHash for sha256
function isOnCurve(key: Uint8Array): boolean;
function findPda(seeds: readonly Uint8Array[], program: Address): { address: Address; bump: number };
// curvePda(mint), poolAuthorityPda(mint), canonicalPoolPda(mint, quote), feeConfigPda(program), programDataPda(program)
// venues/fees.ts (s.16.3): candidate fee sets; the chain's own set is always among them
interface FeeCandidates { near: readonly FeeParts[]; all: readonly FeeParts[] }
const FEE_RULES = Object.freeze({ bandBps: 300, bigTradeBps: 100, maxReadFeeBps: 4_999, maxCandidates: 128 });
type VenueEvent =                     // keyed by (program id, discriminator), never by the discriminator alone
  | { kind: 'pump-trade'; mint: Address; user: Address; isBuy: boolean; lamports: Lamports; tokens: TokenUnits;
      newer: boolean }                // newer: the payload is longer than the known layout (decoded by its prefix)
  | { kind: 'swap-buy' | 'swap-sell'; pool: Address; user: Address; baseAmount: TokenUnits; quoteAmount: bigint;
      newer: boolean };
// user: in memory until fomo/trades.ts tags it, in the same call

// ---- ingest/logs.ts (pure): the only runtime importer of untrustedText (rule A2); stream notes and simulations
type KnownProgram = 'pump' | 'pumpswap' | 'pump-fees' | 'spl-token' | 'token-2022' | 'system' | 'ata' | 'jupiter-v6';
interface Frame { program: KnownProgram | 'other'; depth: number; topIndex: number; data: readonly Uint8Array[] }
interface LogFailure { program: KnownProgram | 'other'; topIndex: number; insideToken2022: boolean;
  custom: number | null }            // from the FIRST `Program <id> failed:` line (s.11); null: not a Custom code
interface ParsedLogs { frames: readonly Frame[]; firstFailure: LogFailure | null; truncated: boolean;
  broken: boolean; unknownLines: number }    // no text, and no id of an 'other' program, leaves the parser
function parseLogs(lines: readonly LogLine[]): ParsedLogs;

// ---- ingest/pools.ts (pure) and app/pool-reader.ts: step 8's PoolReader and PoolRead (execution/paper-model.ts)
// (s.16) PoolRead after 3c-1: { venue, pool, mint, contextSlot, quoteReserve /* the REAL payable SOL */,
//   effectiveQuote: Lamports | null /* PumpSwap Q, null on a curve */, tokenReserve, fees: FeeCandidates,
//   feeConfigSlot, curve }; PoolReader.read(want: ReadTarget, minSlot, priority) (s.16.1, point P16)
type PoolRefusal = 'venue-unsupported' | 'missing' | 'newer' | 'malformed' | 'quote-not-sol' | 'fee-unexpected'
  | 'not-canonical' | 'wrong-mint' | 'venue-disabled';                                  // (s.16) the last three
interface PoolKeysLearned { pool: Address; baseMint: Address; quoteMint: Address; baseVault: Address;
  quoteVault: Address }                    // (s.16) from the pool account itself; memory only, at most 256 pools
function poolKeys(want: ReadTarget, learned: PoolKeysLearned | null): readonly Address[] | 'wrong-mint';
  // (s.16) curve: [curve, curve FeeConfig, Global] after curvePda(mint) == pool; PumpSwap: [pool] to learn, then
  // [pool, base vault, quote vault, base mint, FeeConfig, GlobalConfig] (s.16.3)
function poolReadOf(want: ReadTarget, contextSlot: Slot,
  accounts: readonly (Account | null)[]): PoolRead | PoolRefusal;
const POOL_READ_RULES = Object.freeze({ boundMs: 6_000, keyCache: 256 });              // (s.16) keyCache
function createPoolReader(o: { client: ReadClient; timers: Timers; mono: MonoClock;
  venues: VenueNotes /* 'newer' seen at P0 or P1 only: s.5.4 */ }): PoolReader;   // never throws; null on failure

// ---- ingest/ and fomo/
type MarketEvent =
  | { kind: 'fomo-trade'; id: Tag; ev: FomoTrade }                     // id = the trade's sigTag
  | { kind: 'gap'; id: string; gap: GapEvent }
  | { kind: 'health'; id: string; component: HealthComponent; level: HealthLevel; code: HealthCode }; // codes, no text
interface FomoTrade { sigTag: Tag; slot: Slot; monoMs: number; at: UtcMs; failed: boolean;
  family: 'pump' | 'other' | 'unknown'; truncated: boolean; legs: readonly FomoLeg[];
  completeness: { user: boolean; side: boolean; mint: boolean; size: boolean;
    mintVia: 'event' | 'pool-cache' | 'pending' };            // pending: the pool's mint is being read (P3)
  decoder: { name: string; layoutHash: string } }
interface FomoLeg { venue: 'pump-curve' | 'pumpswap'; side: 'buy' | 'sell'; mint: Address | null; pool: Address | null;
  userTag: Tag | null; tokens: TokenUnits | null; lamports: Lamports | null }  // lamports only when the quote is SOL
type GapCode = 'seq-jump' | 'new-round' | 'new-generation' | 'shed' | 'malformed' | 'late-id' | 'queue-dropped'
  | 'oversize' | 'logs-missing' | 'stream-down' | 'note-unreadable' | 'stale-note' | 'dedupe-overflow' | 'mint-evicted';
interface GapEvent { code: GapCode; monoMs: number; count: number; mint: Address | null }  // mint only for mint-evicted
interface FlowWindow { minutes: 1 | 5 | 15; fromMono: number; toMono: number; complete: boolean;
  gaps: readonly GapCode[]; distinctBuyers: number; distinctSellers: number; buys: number; sells: number; buyLamports: Lamports;
  sellLamports: Lamports; netLamports: SignedLamports; medianBuyLamports: Lamports | null; topBuyerShareBps: Bps;
  sameSlotBuyShareBps: Bps; identicalSizeShareBps: Bps; lateTrades: number; pendingLegs: number }
interface CrowdFlowSnapshot { mint: Address; at: UtcMs; watermarkSlot: Slot; firstSeenMono: number;
  windows: readonly FlowWindow[]; accelerationBps: number | null;          // null when either window is incomplete
  completeness: { streamOk: boolean; coverageBps: Bps | null; decodeRateBps: Bps | null; fomoSignalOpen: boolean;
    baselineReady: boolean; auditAgeMs: number | null } }                  // s.5.3: Phase 4's entry conditions

// ---- fomo/anchors.ts and fomo/audit.ts
type Anchor = 'marker' | 'signer' | 'fee-account';
interface AnchorReading { anchor: Anchor; monoMs: number; perMin: number | null;
  newestSlot: Slot | null }   // null: unread
interface StreamAudit { monoMs: number; fromSlot: Slot; toSlot: Slot; expected: number; seen: number;
  coverageBps: Bps | null; skipped: 'feed-unknown' | 'page-short' | 'stream-down' | 'unread' | null }
interface Baselines { hourUtc: number; markerPerMin: number | null; decodeShareBps: Bps | null;
  signerRatioBps: Bps | null; feeRatioBps: Bps | null; hoursOfReadings: number }      // learned only (s.5.4)
type FomoSignalReason = 'marker-silent' | 'rate-low' | 'ratio-moved' | 'coverage-low' | 'logs-missing';
interface FomoSignal { open: boolean; reasons: readonly FomoSignalReason[]; degraded: boolean; since: number | null }

// ---- safety/ (VetVerdict: named so to keep apart from app/entry-step.ts's SafetyVerdict, which it feeds)
type SafetyCheck = 'deploy' | 'venue' | 'token-program' | 'extensions' | 'authorities' | 'metadata' | 'mayhem' | 'age'
  | 'liquidity' | 'holders' | 'creator' | 'cost-rule' | 'sell-probe';
type RejectCode = 'venue-unsupported' | 'venue-changed' | 'layout-newer' | 'quote-not-sol' | 'fee-unexpected'
  | 'curve-complete' | 'curve-progress' | 'token-program-unknown' | 'mint-malformed' | 'tlv-malformed'
  | 'extension-unknown' | 'extension-rejected' | 'mint-authority' | 'freeze-authority' | 'metadata-mutable'
  | 'metadata-unreadable' | 'mayhem' | 'too-young' | 'liquidity-low' | 'holders-sum-mismatch' | 'holders-too-many'
  | 'top10-high' | 'creator-high' | 'creator-unreadable' | 'cost-rule' | 'probe-honeypot' | 'probe-mismatch'
  | 'probe-loss-high' | 'probe-no-holder' | 'probe-inconclusive' | 'probe-log-flood' | 'probe-venue-disabled'
  | 'read-failed' | 'stale-read' | 'busy' | 'internal'
  | 'venue-disabled';   // (s.16) PoolRefusal 'venue-disabled'; 'not-canonical' and 'wrong-mint' map to 'venue-unsupported' (C71)
interface CheckResult { name: SafetyCheck; result: 'pass' | 'reject' | 'error'; code: RejectCode | null;
  numbers: Readonly<Record<string, number | string>> }   // string = decimal digits of a bigint; passes assertNoAddress
interface VetVerdict { mint: Address; venue: Venue; pool: Address; verdict: 'pass' | 'reject'; checkedAt: UtcMs;
  expiresAt: UtcMs; ruleVersion: string; slot: Slot;
  checks: readonly CheckResult[];  // any 'error' or 'reject' = reject
  tokenProgram: 'spl' | 'token-2022' | null; extensionTypes: readonly number[]; liquidityLamports: Lamports | null;
  poolMinTrade: Lamports | null; estCostBps: { atMin: number | null; atMax: number | null };
  holders: HolderStats | null;
  creatorKey: Tag | null;  // per boot (s.5.9); null only for a venue without a creator field
  probe: ProbeSummary }
interface VetRequest { mint: Address; venue: Venue; pool: Address; priority: 'P1'; feature: 'safety' }
interface SafetyService { vet(r: VetRequest): Promise<VetVerdict> }   // never throws: a throw is 'internal', reject
interface VerdictCache { get(mint: Address, pool: Address, nowMs: number): VetVerdict | null;
  put(v: VetVerdict): void; voidVenue(v: Venue): void; voidAll(): void }
// (s.18) VetVerdict gains `reason`, `busy`, `tokenAccountBytes` and a nullable `slot`; `vet` returns
// VetVerdict | 'bad-request'; VerdictCache.get takes the venue and the version in force: s.18.1

// ---- app/data-plane.ts: step 8's SafetyVerdict (app/entry-step.ts) from a pass, or null (s.5.5)
function entryVerdictOf(v: VetVerdict, nowMs: number): SafetyVerdict | null;  // null unless pass, unexpired, min set
// (s.18) entryVerdictOf(v, nowMs, ruleVersion, reserve), with more conditions: s.18.8

// ---- safety/holders.ts (s.5.6): the list itself lives in one vet only
// (s.17) HolderAccount gains `rank` and HolderStats gains `owners`; s.17.1 holds 3d's full interfaces
interface HolderAccount { account: Address; owner: Address; amount: TokenUnits }
interface HolderStats { accounts: number; queries: 1 | 2; slotFrom: Slot; slotTo: Slot;
  excludedBps: Bps; top10Bps: Bps; creatorBps: Bps | null; largestBps: Bps }   // numbers only: persisted

// ---- safety/probe.ts (s.5.7; CHAIN_DESIGN s.30.4d and s.33). (s.19) ProbeRequest is superseded by s.18.1's ProbeContext as amended in s.19.1; ProbeOutcome and ProbeSummary stand.
interface ProbeRequest { mint: Address; venue: Venue; pool: Address; plannedTokens: TokenUnits;
  holders: readonly HolderAccount[]; creator: Address | null; feeRecipient: Address /* live, s.5.7 */;
  priority: 'P0' | 'P1'; purpose: 'entry' | 'held' }
type ProbeOutcome = 'pass' | 'honeypot' | 'mismatch' | 'loss-high' | 'inconclusive' | 'no-holder' | 'log-flood'
  | 'venue-disabled' | 'curve-complete' | 'build-failed' | 'read-failed';
interface ProbeSummary { method: 'holder-sim' | 'none'; instruction: 'sell-v3' | 'sell-v2' | 'swap-sell' | null;
  outcome: ProbeOutcome; attempts: 0 | 1 | 2 | 3; lossBps: number | null; simSlot: Slot | null }
  // persisted; never the holder, the result or a log line

// ---- app/health.ts: implements app/approve-tx.ts's BreakerSource
interface DataHealth { stream: StreamStats; fomo: FomoSignal; decodeRateBps: Bps | null; baselines: Baselines;
  p3: { granted: number; shed: number; failed: number }; breakers: readonly BreakerState[]; latched: boolean }

// ---- chain/ amendments (3a)
// ChainResult ok gains `judged: boolean` (true when the feed knew a slot and the answer was judged against it).
// BadResponseCode gains 'lines' (more than MAX_LOG_LINES lines). No 'v1' code: Phase 3 reads no other person's
//   transaction, so a version 1 answer stays `shape` (s.5.2).
// classifyFailure(f: ChainFailure, call: { method: ReadMethod; feature: Feature; priority: Priority })
//     : FailureRule | 'TOKEN' | 'UNCOUNTED'
//   'UNCOUNTED' for every P3 and P4 result but 'our-bug' (a code bug, BUG at any priority) (C49);
//   'TOKEN' (a refusal of this token, never a breaker) exactly for simulate or transaction with 'lines', and
//   getProgramAccounts 'too-large' with feature 'safety'; everything else FAILURE_RULES as today.
// ChainTimeReading's no-reading reasons gain 'ahead-of-feed' (a finalized slot above the feed's slot).
// ProgramQuery gains one form without dataSize, for Token-2022 only: { program, minBytes: 166, slice: 0..72,
//   memcmp: [mint at 0, [2] at 165] } (s.5.6); every other query keeps dataSize.
// MethodRule gains p1Reserve; BUDGET_RULES gains totalP1Reserve, inFlightP1Reserve, dataP1ReserveBytes (s.5.11).
```

## 4. Sequence diagrams

(a) Stream to crowd-flow snapshot
```mermaid
sequenceDiagram
  participant WS as chain/ws.ts
  participant N as ingest/notes.ts
  participant L as ingest/logs.ts
  participant T as fomo/trades.ts
  participant F as fomo/flow.ts
  loop every 250 ms
    N->>WS: drainLogs(500), stats()
    N->>N: gap ledger: seq, round, generation, sheds, malformed, late, dropped, live vs asked
    loop each note, in its own try/catch
      N->>N: judge slot (feed, watermark); dedupe by sigTag; stale or ahead: dropped, counted
      N->>L: parse lines (the only untrustedText reader)
      L-->>N: frames with "Program data" payloads by (program, depth), or broken/truncated
      N->>T: decode pump and PumpSwap events by (program id, discriminator), tag users and the signature
      T-->>N: FomoTrade with completeness flags (pool to mint from the cache, else 'pending')
    end
    N->>F: trades and gaps
  end
  F->>F: every 5 s: windows 1/5/15 per mint; a window touched by a gap or a pending leg is incomplete
```

(b) A safety vet (any read failure ends it as a reject; exits never call it)
```mermaid
sequenceDiagram
  participant A as app (Phase 4 caller)
  participant V as safety/vet.ts
  participant RC as counting ReadClient
  A->>V: vet(mint, venue, pool) unless the cache holds a fresh verdict
  opt deploy slots older than 10 minutes
    V->>RC: accounts(ProgramData of the venue's programs and Token-2022, slice 0..45, P1)
  end
  V->>RC: accounts([mint, curve or pool and its vaults, FeeConfig, Global or GlobalConfig, metadata], P1)
  V->>V: deploy, venue, token program, raw TLV, authorities, metadata, mayhem, age, liquidity, creator, cost
  V->>RC: programAccounts(dataSize 165 + mint; for Token-2022 also mint + [2] at 165; slice 0..72; P1)
  V->>V: sum == supply, exclusions, top-10 and creator shares
  loop at most 3 holders (at most 3 simulations), random order
    V->>RC: accounts([holder wallet, holder token account, reserves, fee config], P1)
    V->>RC: simulate(unsigned v0 sell_v3 or PumpSwap sell, payer = seller = the holder, P1)
    V->>V: judge by s.5.7 (attribution by the first failed line); on 6094 one sell_v2; forget the holder
  end
  V-->>A: VetVerdict (codes and numbers), cached; the data plane's wrap writes it down after the scans (s.22.5)
```

(c) Health, every 10 s
```mermaid
sequenceDiagram
  participant H as app/health.ts
  participant RC as counting ReadClient
  participant G as engine.time
  H->>H: stream: state, live vs asked, gaps, marker rate, decode share against learned baselines
  H->>RC: every 2 min: recentSignatures(marker, signer, fee account; limit 100, P3) (changed by s.21.2 and s.21.6: no counting client; 15 s apart, the marker at 1,000)
  H->>H: successful pages only: ratios, coverage; a P3 failure or shed only ages the audit
  H->>RC: every 5 min: chainTime (P0); then G.note(reading)
  H->>H: CLOCK from the guard's action; CLUSTER and PROVIDER_BLOCKED from the client's own state
  H-->>H: BreakerState[] for T1 and the BuyGate; alert codes through app/faults.ts (rate limited)
```

(d) A pool read for step 8's steps and executor
```mermaid
sequenceDiagram
  participant S as entry-step, exit-step, paper-exec, shadow
  participant P as app/pool-reader.ts
  participant RC as counting ReadClient
  S->>P: read(pool, venue, minSlot, P0 exits / P1 entries / P3 shadow)
  P->>RC: accounts(poolKeys(venue, pool)) raced against a 6 s bound
  RC-->>P: accounts at a context slot, or a failure (P3 failures uncounted)
  P->>P: poolReadOf: decode, fees, reserves; below minSlot, refused or timed out: null
  P-->>S: PoolRead or null; the caller runs checkedRead (built in step 8)
```

## 5. Rules

### 5.1 ingest/notes.ts and the gap ledger

- The stream subscribes one logs address, FOMO's marker (U19 settled, s.11: accepted, notifications as for any
  address). `STREAM_RULES.maxLogs` stays 2; the second slot stays free for Phase 4's launch watcher. The constant is
  in fomo/addresses.ts. The signer fallback and its "counts as a trade only if it invokes pump.fun, PumpSwap or
  Jupiter" filter are gone.
- Each note is read inside its own try/catch (AF security 3): a throw (a cloned or foreign line is a TypeError)
  counts as `note-unreadable`, a gap; notes never cross threads.
- Slot judgement (AE risk 6): with a feed slot F, a note above F + 150 is dropped (`ahead`, counted); below
  F - 150 it is a `stale-note` gap (the queue drops the newest, so a backlog ages out here). With no feed slot,
  notes are judged against the generation's highest note slot the same way, and DATA_STALE is open anyway. A note
  below the watermark (the highest accepted slot) minus 10 is `late`: it counts in its window and is left out of
  acceleration.
- Dedupe across `sub` and generations: a set of sigTags (HMAC of the signature, never the signature), bounded at
  20,000, oldest slot evicted first; an eviction of a tag newer than F - 150 is a `dedupe-overflow` gap. Log text is
  compared only through `untrustedText` (CD s.37): two lines are always deep-equal objects.
- The gap ledger (AE risk 1): per drain it compares `seq` within a round (`seq-jump` with its count), `round` and
  `generation` (`new-round` / `new-generation`), and the deltas of `stats().logs.sheds`, `.malformed`, `.late`,
  `.dropped`, `dropped.oversize`; `live` below the addresses asked is `logs-missing`; a stream not live is
  `stream-down`. Each gap carries its monotonic time. A window is complete only if no gap lies in it, so after a
  reconnect the 1-minute window recovers after a minute and the 15-minute one after 15.
- `confirmed` logs could in principle come from an abandoned fork (AE risk 6). Under Alpenglow confirmed is the
  finalized block (s.10, MEDIUM, one sample); a phantom trade would add one count to an aggregate and is accepted as
  a residual, recorded with U16's watch.

### 5.2 ingest/logs.ts and fomo/trades.ts

- Grammar (agave's stable_log.rs and the live answers of s.10 and s.11; U27 settled 2026-12-06, VERIFIED_FACTS s.11):
  `Program <id> invoke [n]`, `Program <id> success`, `Program <id> failed: <error>` (a Custom error as `custom
  program error: 0x<hex>`), `Program <id> consumed <n> of <m> compute units`, `Program log: ...`, `Program data:
  <base64 parts>`, `Program return: <id> <base64>`, `Program consumption: <n> units remaining`, `Log truncated`.
  From U27: data parts are joined by exactly one space, each canonical padded base64; a return names the frame on
  top of the stack and holds 1 to 1,024 bytes; invoke depth is at most 9 (SIMD-0268's bound; 5 without it, whose
  activation is UNVERIFIED, so 9 is the safe side); the collector can still add shorter lines after `Log
  truncated`, so nothing after it is read. Anything else is an unknown line: counted, and that note is not decoded.
  A success, failure or `consumed` for a program not on top of the stack, a depth that is not the stack's plus one,
  or a frame line outside every frame breaks the note (no legs). `Log truncated` marks it truncated: legs before it
  count, the trade is incomplete, and no failure can be attributed. As built: s.15.
- One parser for stream notes and simulation logs alike: it returns frames (program, depth, top-level index, the
  decoded `Program data:` payloads) and the FIRST `failed` line's program, its depth inside a Token-2022 frame and
  its Custom code (s.11: a failing CPI ends its callers with the same error, each level logging `failed`, so the
  first one names the program the error came from). Program ids are compared as bytes against fomo/addresses.ts and
  VERIFIED_FACTS s.3; any other program is `other` and its id is not kept.
- Events are decoded only by (program id, discriminator), from `Program data:` lines inside a pump.fun or PumpSwap
  frame: pump TradeEvent `bddb7fd34ee661ee`, PumpSwap BuyEvent `67f4521f2cf57777` and SellEvent `3e2f370aa503dc2a`.
  No discriminator is ever used alone: `40c6cde8260871e2` is any program's SwapEvent (Raydium CPMM's and the event
  phase 0 attributed to DFlow), so a CPMM or DFlow frame decodes nothing and its leg is `other`. An unknown
  discriminator in a pump.fun or PumpSwap frame is counted for DECODE and VENUE_CHANGED (s.5.4).
- Event layouts are Borsh with variable parts (TradeEvent 37 fields with the string `ix_name` and a
  `Vec<Shareholder>`; BuyEvent 40 fields; SellEvent 433 bytes): each string and vector length is bounded, the fields
  are read in order, and a payload shorter than the known layout is undecoded. Fields are only ever appended (35 to
  37 on 2026-11-27, "not a breaking change"), so a longer payload is decoded by its known prefix and flagged `newer`
  (counted; five in 10 minutes give an info alert asking for re-verification, never a breaker).
- Family: `pump` when a pump-family leg decodes, `other` when the note invokes only other swap programs, `unknown`
  when it cannot tell (truncated, broken). `failed` (non-null err) trades count for health only.
- A PumpSwap leg's mint comes from the pool cache (`mintVia: 'pool-cache'`); a pool not yet cached is read once
  (ingest/pools.ts, P3, feature `crowdflow`, batched every 5 s, up to 100 pools a call); until then the leg is
  `pending` and the windows holding it are incomplete. A pending leg is never counted against the DECODE rate, and a
  shed or failed P3 read only keeps it pending (C49). Lamports are set only when the quote mint is wSOL.
- The user's address becomes `userTag = tag('user', bytes)` at once; the signature becomes `sigTag`. Tags live in
  the windows for at most 15 minutes and are never stored, logged or sent (D1, D13). A new boot key makes every tag
  new.
- Decoder errors log program (a short code), discriminator, error class and slot: never an address, a signature or
  log text.
- No decode audit (getTransaction of sampled FOMO trades) in Phase 3. U18 is settled, so it could be built; it is
  left out because the stream audit (s.5.4) and the DECODE rate already catch lost and undecodable notes, and every
  getTransaction would spend budget for nothing a Phase 4 strategy needs. If a later review asks for it, its rules
  are fixed now (s.11): byte 0 is 0x81, n = byte 1, the signatures are the last 64 x n bytes, `Signatures[0]` must
  equal the signature asked for, the message parse must end exactly at `len - 64n`, at most 4,096 bytes; and a v1
  answer that fails a check is the token's or the sample's problem, never an RPC_ERRORS count (CD s.33).

### 5.3 fomo/flow.ts (crowd flow)

- Every 5 s (changed by s.21.11, P133: on demand), per mint seen in the last 15 minutes, windows of 1, 5 and 15 minutes by monotonic receive time (a
  decision at t uses only trades received by t). Counts as in `FlowWindow`; sybil metrics: the top buyer's share of
  buy lamports, the share of buys in a slot with another buy, the share of buys of an identical size; the median buy.
- Acceleration: buyers per minute in the last minute against the prior 5-minute average, null unless both windows
  are complete.
- The snapshot carries its evidence: `fomoSignalOpen`, `baselineReady` (s.5.4) and `auditAgeMs` (the age of the
  newest successful stream audit). Phase 4's crowd flow may enter only on complete windows, with FOMO_SIGNAL closed,
  `baselineReady` true and `auditAgeMs` at most 10 minutes. This is how a skipped P3 audit fails closed without
  feeding a breaker (C49).
- At most 2,000 tracked mints; the least recently traded is evicted with a `mint-evicted` gap for it. Persisted once
  a minute for the ten busiest coins (changed by s.22.1, P160): counts and lamports only, no tags.

### 5.4 Health: baselines, anchors, the stream audit, breakers (app/health.ts, fomo/anchors.ts, fomo/audit.ts)

(Every breaker here also stays quiet for 5 minutes after it closes: added by s.21.4.)

- The P3 rule (ENGINE s.36.1 (d), (f); C49): background reads (the anchors, the pool-to-mint cache, the shadow's
  pool reads) run at P3. They count in the budget (the governor), never take a slot a P0 or P1 read needs (the P1
  reserve, s.5.11), and their outcome (answered, failed, shed or timed out) feeds no breaker, no venue-health,
  staleness or RPC-failure counter: app/chain-health.ts counts only P0, P1 and P2 results; a P3 result goes to a
  separate tally shown in /status and measured in the soak. A missing audit only ages `auditAgeMs`.
- Baselines are learned, never seeded (s.11: the marker ran at about half of phase 0's rate): per UTC hour of day,
  from the stream (the marker's notes per minute, the decode share of pump-family notes) and from successful audits
  (signer/marker and fee/marker ratios). Kept hourly (3i, numbers only), median over up to 7 days. An hour not yet
  seen uses the median of every hour of the last 24 hours; with fewer than 2 hours of readings there is no baseline
  and `baselineReady` is false (crowd flow waits; nothing else does).
- Anchors every 2 minutes at P3: one `recentSignatures(limit 100)` each for the marker, the signer and the fee
  account (changed by s.21.6: 15 s apart, the marker at limit 1,000). A rate is 99 over the page's block-time span.
- The stream audit reuses the marker page: entries with slots between the oldest on the page and F - 10 are
  expected; seen = how many of their sigTags the stream delivered (the page's signatures are tagged in the same
  call, never kept). Coverage under 95% is degraded, under 80% in two successful audits running is `coverage-low`.
  No feed slot, a stream not live, or a page that did not come (P3): skipped.
- FOMO_SIGNAL (scope crowdflow) opens on: `marker-silent`, no marker note for 10 minutes while the stream is live
  (BUILD_PROMPT s.6); `rate-low`, the stream's marker rate under 30% of its baseline for 10 minutes (only with a
  baseline); `ratio-moved`, two successful audits at least 10 minutes apart with a ratio more than 20% from its
  baseline; `coverage-low`; `logs-missing` for 30 s. Stream reasons clear after 30 minutes at 70% of baseline;
  audit reasons clear when a later successful audit is normal (coverage at least 95%, ratios within 20%), or after
  60 minutes with no successful audit, when the audit-age rule of s.5.3 keeps crowd flow out anyway, so no breaker
  state ever waits on a P3 read. An alert asks for re-verification when the reason suggests rotation
  (`marker-silent`, `ratio-moved`). No leaderboard exists to freeze (D1).
- DECODE (scope crowdflow): the stream's share of pump-family notes with user, side, mint (or pending) and size all
  decoded, 20 points under its baseline for 10 minutes (only with a baseline).
- VENUE_CHANGED (scope that venue; voids its cached verdicts): (a) the vet's deploy-slot check (s.5.5 check 0)
  finds a slot other than the known one for pump.fun, PumpSwap, pump fees or Token-2022 (a Token-2022 change opens
  it for both pump venues); (b) five unknown discriminators in a venue's frames in 10 minutes (stream); (c) a
  'newer' account layout met by a P0 or P1 read (a P3 read's 'newer' is only a null: C49); (d) five instruction
  errors attributed to our own builder on a venue with no probe pass in 30 minutes (s.5.7). It clears, as D4 (8)
  says for paper, after a self-test at the new state: Global or GlobalConfig and the FeeConfig decode at a known
  layout and one probe on that venue passes; the new deploy slot then becomes this run's known slot, with an alert
  asking for VERIFIED_FACTS to be re-checked (changed by s.21.4: 30 green minutes; a new deploy slot never in this run). The known slots start at s.11's values, pinned by a test.
- Logs missing (AE risk 4, AF risk 4): `live` below the addresses asked while the stream is live, for 30 s, is a
  `logs-missing` gap and opens FOMO_SIGNAL with an alert; after 60 s the stream is recycled, at most once every 5
  minutes. This covers a refused id, an ack that never came, and an unwanted ack whose end is unconfirmed alike.
- Failures (C6): app/chain-health.ts wraps the read client and counts each P0 to P2 result by `classifyFailure`
  (changed by s.21.2 and s.21.4: no wrapper, the client reports; P1 and P2 denials are not counted).
  RPC_ERRORS opens at over 20% failures of those in 2 minutes or on any P0 denial; DATA_STALE on node-behind or
  stale of those, and on the stream's `chain-our-bug` (AA risk 4). PROVIDER_BLOCKED and CLUSTER come from the
  client's own state, not from counting reads: PROVIDER_BLOCKED from the governor's `chain-blocked` until
  `chain-unblocked` (a 403 blocks the provider for every priority, whichever read met it); CLUSTER (all entries)
  while `needsClusterCheck()` is true for 10 minutes, after `chain-unblocked` until a re-check, and when latched
  wrong (Z risk 5). BUG is app/faults.ts's entry latch `bug`: an `our-bug` result is our code's fault at any
  priority. 'TOKEN' and 'UNCOUNTED' count nowhere.
- The clock (C12, C13): `chainTime` at P0 every 5 minutes, each reading to `engine.time.note`; on `ahead-of-feed`
  one retry 3 s later. CLOCK is open whenever the guard's verdict action is entries-off, read at the moment
  `breakers()` is called (so a buy right after a `wall-mono-drift` is refused, not 30 s later). The loop's clock is
  the guarded one.
- Health-loop alerts (C52; STORAGE s.16.14 security 4, risk B, N1; s.17.16 W1 security 3), rate limited: the slot
  unknown for more than 30 s while positions are open; only one slot channel reporting while positions are open; a
  token refused as expired while the feed's slot is known; a stale money check (`day-state-stale`).
- Alerts: chain events map to app/faults.ts alert codes, at most once per code per 10 minutes (`chain-ws-oversize`,
  `chain-ws-unknown-sub` and `chain-api-version` included); `chain-p0-blind` is the "exits blind" alert, at once.
  Rent is read once per size (0, 165, 170) and kept a day (Z risk 7).

### 5.5 safety/vet.ts: the checks, cheap first

A verdict passes only if every check passes; one `reject` or `error` rejects. The first read that fails ends the
vet (`read-failed`, an error: short TTL). Thresholds come from the new `safety` tunables (bounds in config/caps.ts,
only stricter by the AI; placeholders in git, D2) and `risk.tokenAgeMs` and `risk.curveProgressBps`.
0. deploy: the ProgramData of pump.fun and pump fees (a curve) or PumpSwap and pump fees (a pool), and of Token-2022
   for a Token-2022 mint, read at P1 with slice 0..45 at most once per 10 minutes (cached across vets); a slot other
   than the known one rejects (`venue-changed`) and opens VENUE_CHANGED (s.5.4). SPL Token is immutable (s.11) and is
   not read. (s.18) Token-2022 is read and judged for every mint, and a change stays latched in 3e (s.18.3).
1. venue: a pump.fun curve (not complete, progress under `risk.curveProgressBps`) or a PumpSwap pool whose base mint
   is the token and quote mint wSOL; anything else is `venue-unsupported` or `quote-not-sol`. A curve with a
   non-zero `creatorFeeBps` is a custom pair (quote other than SOL or USDC, at any `max_curve_depth`):
   `quote-not-sol`. A pool with a non-zero `creatorFeeBps` or `virtualQuoteReserves` (both 0 on SOL pools today,
   s.11) is `fee-unexpected`. A 'newer' layout is `layout-newer` and VENUE_CHANGED.
2. token program and extensions: the mint read raw (never jsonParsed: s.5's trap, still in agave v4.4.0). SPL Token
   (p-token: same layouts) or Token-2022 only. Base 82 bytes, COption tags exactly 0 or 1 (else `mint-malformed`);
   for Token-2022 with extensions, bytes 82..165 zero, AccountType 1 at 165, TLV from 166 by type and length; an
   unknown type, a bad length or padding, or a Token-2022 mint over 82 bytes without a valid TLV area rejects. The
   table of `phase0-token-safety.md` with s.11's levels decides each type; an ALLOW-IF whose condition is not met
   rejects. (s.17) Superseded by s.17.2 and s.17.3: only types 18 and 19 pass (with item 4's conditions); every other
   type, transfer fees at 0 bps included (C72), rejects.
3. authorities: mint and freeze authority null (no launchpad exception: pump.fun revokes both at creation).
4. metadata: Token-2022 `tokenMetadata.updateAuthority` null and `metadataPointer` pointing at the mint with a null
   authority; SPL: the Metaplex account read, `isMutable` 0. A mutable or unreadable one rejects. (s.17) s.17.3: the
   Token-2022 part is 3d's and also asks that the metadata's `mint` is the mint; the Metaplex part is 3e's (C79),
   for SPL mints only: a Metaplex account on a Token-2022 mint rejects.
5. mayhem: the curve's mayhem flag or a 2B supply pump coin rejects (half its supply sits in a vault that trades).
   (s.17) s.17.3: the curve's or pool's flag, or a supply above 1e15 (a burn cannot hide a mayhem coin).
6. age: the time since the bot first saw the token (first trade or pool event, in memory) at least
   `risk.tokenAgeMs`. The true age is never less, so this errs toward "too young"; a restart starts again. (s.18)
   The first-seen source is injected; unknown is too young; 3e wires none (s.18.6).
7. liquidity: the real SOL reserve (s.5.10) at least `safety.minLiquidityLamports`.
8. holders (s.5.6), creator: the curve's `creator` or the pool's `coinCreator`; a zero key (the prefix rule's
   default for a field the account predates) or an unreadable one rejects for a venue whose layout has the field
   (C31, REVIEWS L1). The creator's share under `safety.maxCreatorShareBps`; `creatorKey = tag('creator', bytes)`.
   The vet keeps no creator blocklist: bans are T1's (`entry_bans`), and Phase 3 writes none (s.5.9).
9. cost rule: RISK_POLICY s.5's items (venue fees both legs by s.5.10, impact by the venue math, 1% slippage per
   leg, network fees at the hard caps over 1 - pFail, 10% of the rent) give `poolMinTrade`, the smallest input at
   or above the hard minimum-trade floor that meets the cost rule (a doubling search to the hard per-trade cap, then
   a binary search in bigint lamports); none: `cost-rule`. Risk applies the rule again exactly at its own size
   (RISK_POLICY s.6). (s.18) No code did; step 3e-4 adds it, and the check order changes (s.18.4, s.18.7).
10. sell probe (s.5.7), last because it is the most expensive. Until 3f, "no probe" rejects.

`entryVerdictOf` (app/data-plane.ts) gives step 8's entry step what it needs (app/entry-step.ts `SafetyVerdict`),
only from a pass whose `expiresAt` is ahead and whose `poolMinTrade` is set: `pool` {id, venue, quoteMint wSOL};
`poolMinTrade`; `newPositionP95ExitCost` = risk/reserve.ts `positionExitBudget` at the reserve caps in effect (paper
cannot measure a p95, so the worst case stands in); `wsolHelper` true where the venue pays out wSOL (PumpSwap), as
the planner assumes ((s.18) true on both venues, s.18.8); `tokenAccountBytes` 165 for SPL Token, else 165 + 1 + 4 (ImmutableOwner) plus the account
extensions the mint's extensions force (s.11's table: 170 for every mint that can pass today) (C39).

### 5.6 safety/holders.ts (CHAIN_DESIGN s.30.4c; s.11)

- SPL Token (p-token): every account is 165 bytes: one query, `dataSize 165` + memcmp of the mint at 0, slice 0..72
  (mint, owner, amount: AD risk 3), P1, feature `safety`.
- Token-2022: two queries cover every account whatever its extensions (s.11, live): (a) `dataSize 165` + the mint
  at 0 (plain accounts), (b) the mint at 0 + `[2]` (AccountType::Account) at 165, no dataSize (every extended
  account; mints and accounts under 166 bytes cannot match), each with slice 0..72. They cannot overlap. 3a adds
  this one no-dataSize form to `checkProgramQuery`, for the Token-2022 program and exactly these two memcmp; the
  mint memcmp lies inside the slice, so each returned account is still checked against it.
- The balances found must add up to the mint's supply exactly, else `holders-sum-mismatch`: a node that ignores the
  `[2]` filter or drops an account, and a transfer between the two reads, all reject. A griefer can make a token
  unbuyable this way; that fails closed and is accepted.
- `too-large` (over the 2 MiB cap, a token with very many holders) is 'TOKEN' class: `holders-too-many`, never
  RPC_ERRORS. A full list for a large legacy token is UNVERIFIED in size (s.11); this rule covers it.
- Excluded from the shares: accounts owned by the curve or the pool (their vaults). Top-10 of the rest under
  `safety.maxTop10ShareBps`; the creator's accounts summed. Only `HolderStats` leaves the vet.
- (s.17) s.17.4 makes this exact: the excluded owner is the request's pool; shares are of the total supply, by owner,
  rounded up, at most the limit (P32); an account in both Token-2022 answers is a sum mismatch; 'stale' is
  `stale-read`.

### 5.7 safety/probe.ts and probe-tx.ts (CHAIN_DESIGN s.30.4d, s.33; s.11)

(s.19) Superseded by s.19 where they differ (VERIFIED_FACTS s.18): the quote from the venue event's pre-trade
reserves, not the pre-read; at most 3 pre-reads and 2 simulations; the curve's instruction by its cashback flag;
PumpSwap's sell with its remaining accounts; buyback recipients read live; the new codes; the wallet floor from the
node's rent; the candidate filters of P65; pools under 300 B stop the probe. The rest below stands.

- Candidates: holders with at least `plannedTokens` (the venue math's tokens for the hard per-trade cap at the
  vet's reserves), excluding the curve's and pool's vaults, the creator, the top 10 and launch-slot buyers when
  known (Phase 4's launch watcher; in Phase 3 none are known: point P1). Shuffled with the injected `unitInterval`;
  at most 3 tried, at most 3 simulations in all. (s.19) At most 3 pre-reads and 2 simulations (P1's simulate room
  is 2 per 10 s), and only on-curve wallets with their ATA (s.19.4, P64, P65).
- Pre-read, one `accounts` call at the probe's priority: [wallet, token account, reserve accounts, fee config]. The
  wallet must be System-owned, `space` 0, with lamports above the 0-byte rent (read from the node: 329,600 on
  2026-12-14, VERIFIED_FACTS s.17; s.19.4) plus 5,000 per
  signature and the rent of any account the sell creates; the token account's mint and owner must match and its
  amount cover `plannedTokens`. Protocol accounts are never payers: the pump fee recipients are program-owned and
  cannot pay a fee (s.11). The quote is the venue math on these reserves. (s.19) No: on the pre-trade reserves
  the venue's own event reports in the simulation (s.19.7, P62); the pre-read's reserves give only the recorded
  moveBps.
- The transaction (probe-tx.ts): unsigned v0, one signature of 64 zero bytes, payer = seller = the holder, zero
  blockhash (`replaceRecentBlockhash`), minimum out 1 (the program must not fail on our slippage; the loss is
  judged here), plus creating and closing the holder's wSOL account where the venue pays out wSOL. The sell:
  - (s.19) a curve: `sell_v3` on a curve whose cashback flag is 0, `sell_v2` directly on one whose flag is 1 (P63);
    both take the buyback recipient from the live Global (s.19.3). The original text: a curve: `sell_v3`
    (`1c92de7726c469d5`, 17 accounts, no fee recipient, so the 2026-11-25 rotation cannot break
    it; same prices and fees as v2). On a pump.fun Custom 6094 (`CashbackCoinNotSupported`, attributed as below)
    one more simulation with `sell_v2` (`5df6823ce7e940b2`, 26 accounts), its fee recipient read from the live
    Global in the vet's batch, never a constant;
  - a PumpSwap pool: `sell` (`33e685a4017f83ad`, (s.19) 21 IDL accounts plus remaining accounts: 24 on a normal
    canonical pool, 26 on a cashback pool, s.19.3; the protocol fee and buyback recipients from the live
    GlobalConfig; 6079 is a v2 error, our probe wrong, s.19.6) with a protocol fee recipient from the live
    GlobalConfig; 6079 (`CashbackCoinNotSupported`) is inconclusive (a PumpSwap v2 path is a later reviewed change).
  Account order from the IDL at `e244b35` (U23), proven by U29's live probe. It passes chain/rpc.ts's local check by
  construction.
- Judging, in this order (AD risk 4 and security 6; AF risk 2; s.11's attribution):
  1. a `lines` failure: `log-flood`, a reject of the token (entries); for a held position nothing changes;
  2. any other failure: `read-failed`, the vet ends (error, short TTL), counted by FAILURE_RULES (P1 or P0);
  3. `err` an InstructionError: its index is the top-level instruction; the logs (ingest/logs.ts) name the
     program by the first `failed` line. Truncated or broken logs, or no `failed` line: `inconclusive` (C62). Then:
     - SPL Token or Token-2022 with Custom 17 (AccountFrozen), 37 (NonTransferable) or 67 (MintPaused), or a
       program that is neither a venue nor a token program failing inside a Token-2022 frame (the mint's transfer
       hook): `honeypot`, reject at once (entries). For a held position it means stuck only while the venue's
       self-test is green (a probe on that venue passed within 30 minutes); otherwise `inconclusive`;
     - token 1 (InsufficientFunds): next holder (`inconclusive`);
     - token 3, 4 or 18, or an Anchor framework code (100 to 5999) in a venue: our probe is wrong, `inconclusive`,
       counted for the builder self-test (five in 30 minutes with no pass: VENUE_CHANGED);
     - pump 6005 (BondingCurveComplete): `curve-complete`, reject (the pool path is vetted on its own);
     - (s.19) pump 6094 and PumpSwap 6079: our probe wrong, counted for the self-test, never a retry (s.19.6,
       P63); the full code table, with 6023, 6003, 6004, 6063, 42 and the buyback, cashback and pool_v2 codes, is
       s.19.6;
     - PumpSwap 6021 (DisabledSell, protocol-wide): `venue-disabled`, entry reject and an alert; held unchanged;
     - an error on the wSOL create or close instruction, or any other code: `inconclusive`;
  4. any other `err`, or `executed` false: `inconclusive`, next holder;
  5. `err` null: the token balances present, exactly one entry at the seller's token-account index in each list,
     its decrease exactly `plannedTokens` (else `mismatch`, reject); the context slot within 25 slots after the
     pre-read's (else `inconclusive`); (s.19) the venue's event must bind to this sell and its payout equal
     proceeds (else `mismatch`), and the quote is taken on its pre-trade reserves (s.19.7, s.19.8); proceeds = the
     payer's SOL change plus the fee plus the WSOL ATA's lamport change (the post balances already
     have the fee taken, s.11); `lossBps` = ceil((quote - proceeds) x 10,000 / quote): within
     `safety.maxProbeLossBps` passes, above is `loss-high` (reject), and proceeds above the quote by more than that
     bound is `inconclusive` (the state moved).
- No holder passes: `probe-no-holder` or `probe-inconclusive`, a reject.
- The holder's address, the SimResult and the holder list stay inside the call: never in a log, event, alert, the
  AI review, the database or a failure (AD security 6). Request texts are never logged. Only `ProbeSummary` leaves.
- Held positions (wired by part 2's exit loop): the same path at P0 every 5 minutes, never awaited by an exit; only
  `honeypot` under a green self-test changes the position (stuck), and C37 applies to that writer.

### 5.8 safety/cache.ts

Keyed by (mint, pool) and `ruleVersion` (a hash of the safety constants, the known deploy slots and the tunables in
force). A pass lives 60 s, a reject 5 minutes, a reject whose checks hold an `error` 30 s; `busy` is never cached.
VENUE_CHANGED voids that venue; a settings version voids all. One vet in flight; a queue of 20; beyond it `busy`.
Phase 4's T1 caller accepts only a pass of the same pool and venue whose `expiresAt` is ahead (`entryVerdictOf`).
(s.18) s.18.9 makes this exact (the key, the version, the TTLs, joins, the queue, a vet voided while running).

### 5.9 D13 in practice: tags and the address scan

- `assertNoAddress(value, allow)` (core/redact.ts, 3b) walks plain data like `assertNoSecrets` and runs every
  string through step 8b's `addressLike` (a base58 run of 32 to 44 characters; true for text over
  `MAX_SCAN_CHARS`, unread), unless the whole string is one of `allow` (the record's own mint or pool in typed
  columns). `UntrustedText` is no plain data and is refused. Run at every Phase 3 write: verdict rows, flow minutes,
  baselines, health lines, alerts. A refused write refuses the entry (no recorded verdict, no buy) and raises the
  `bug` alert. The 64 KiB input cap of the secret filter was built in 8b (C32).
- The scan's limit, written down (R1 security 5): it sees base58 text only. An address written as base64 or hex
  text, as bytes (a Uint8Array is not plain data and is refused, but a list of numbers is plain) or as a bigint whose
  decimal digits are not a base58 run of 32 passes it. A note's `Frame.data` holds traders' addresses as raw bytes, so
  no payload may reach a write in any form: the reader of a payload (3g) keeps only the typed fields it decodes, and a
  property test holds that no payload, encoded in any of those forms, appears in what 3g writes (C61). Every Phase 3
  write runs `assertNoSecrets` on its stored text as well (3i, C61), as every step 8 write does; the row's own mint is
  checked as a canonical address instead (s.22.3, P165).
- T1's creator is `verdict.creatorKey` (a 22-character tag, which passes T1's `isIdText`; T1 never stores it), never
  the address (ENGINE s.22.2: the entry step's request is never logged beyond T1's own rows).
- Creator bans: Phase 3 writes none. The first writer is Phase 4's rug exits, after the owner's answer on how a ban
  may persist (s.12): a per-boot tag in `entry_bans` would mean nothing after a restart.

### 5.10 Venue fees, reserves and the pool reader (venues/fees.ts, ingest/pools.ts, app/pool-reader.ts)

(s.16) Superseded by s.16.3 where they differ: non-zero `virtualQuoteReserves` are read (Q = vault + the signed
value), PumpSwap fees come from the exact tier as candidate sets (no highest-rate rule), only canonical WSOL pools
are read, the pool read includes the base mint, and `quoteReserve` is the real payable SOL. The rest below stands.

- One `getMultipleAccounts` per read (`poolKeys`): a curve: [curve, curve FeeConfig, Global]; a pool: [pool, base
  vault, quote vault, PumpSwap FeeConfig, GlobalConfig]. All at one context slot, so `feeConfigSlot` = the read's
  context slot.
- pump.fun curve: `quoteReserve` = the REAL SOL reserve (C38: the steps take it as the pool's real reserve for the
  cost rule), `tokenReserve` = the real token reserve, `curve` = {virtual quote, virtual token, real token,
  complete}. Buy and sell fee = the live curve FeeConfig's lp + protocol + creator (1.25% today, never a constant),
  plus `Global.block0TaxBps` when the quote slot is at or below the curve's `createdAtSlot` (0 today; the age rule
  keeps us out of a coin's first slot anyway; tested).
- PumpSwap: `tokenReserve` = the base vault's amount; `quoteReserve` = the quote vault's amount plus
  `virtualQuoteReserves`, which must be 0 (else `fee-unexpected`: refused). Fee = the highest total rate in the live
  PumpSwap FeeConfig's market-cap tiers, stable tiers and flat (1.25% today), whatever the pool's size, until the
  market-cap formula and the stable-tier selection are verified (U21); a pool creator fee other than 0 is refused.
  This can only overstate the fee, so paper is never better than reality (ENGINE s.4 takes the higher of the plan's
  fee and the read's).
- Raydium CPMM: `venue-unsupported` (null from the reader).
- `app/pool-reader.ts` implements step 8's `PoolReader` (execution/paper-model.ts): priority as asked (P0 exits,
  feature `exit-marks`; P1 entries and buy attempts, `plan-reread`; P3 the shadow, `twins`). It never throws. It
  returns null on a denied, shed or failed read, a refusal by `poolReadOf`, a context slot below `minSlot` or below
  the last one it saw for that pool (C2), and after `POOL_READ_RULES.boundMs` (6 s on the monotonic timers, raced
  against the read: a read that never resolves still ends, C45). Its answers then go through step 8's `checkedRead`
  in the steps and the executor (built); a property test holds every non-null answer to it. A 'newer' layout seen
  at P0 or P1 is noted for VENUE_CHANGED; at P3 it is only a null (C49).
- The 6 s bound sits well inside an attempt's window (150 slots, about 32 s at the measured 214 ms a slot); a read
  answered after the window's end is already a failed, expired attempt in paper-exec (ENGINE s.4). Point P4.

### 5.11 The budget: a P1 reserve, and P3 never first (chain/limits.ts, chain/budget.ts; 3a)

- Today a non-P0 grant must leave each bucket's P0 reserve free, and P1 (the safety checks and entries) has no
  reserve of its own, so a burst of P3 reads could take the room a vet needs. 3a adds a P1 reserve: a P2 to P4 grant
  must leave every bucket's P0 and P1 reserves free; P0 and P1 grants are unchanged.
- Proposed values (pinned by the limits test; the reviewers check them against s.9): `getMultipleAccounts` p1Reserve
  6 (of the 12 not kept for P0), `simulateTransaction` 2 (all), `getProgramAccounts` 4 (all; P0 may not use it),
  the rest 0; `totalP1Reserve` 12 (of 33); `inFlightP1Reserve` 1 (of 4); `dataP1ReserveBytes` 8,388,608 (of the
  40,000,000 shared bytes). P2 to P4 are still shed first by level (P4 at 1, P3 at 2, P2 at 3); P0 and P1 never.
- A 429 or a 403 is the provider's answer to us as a whole: it closes the method (429) or the provider (403) for
  every priority, whichever read met it. That cannot be avoided by priority; the P3 cadences of s.9 stay far under
  the caps, and the soak counts it (s.8).

## 6. Conditions carried into Phase 3, each with its sub-step

From the chain and storage reviews (CD = CHAIN_DESIGN; each checked against its source on 2026-12-03):

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C1 | CD s.17 risk 2 | a mark's age counts from its context slot | 3c | `PoolRead.contextSlot` is the read's context; the age is the feed's slot minus it, at the consumer; receipt time never makes it fresh |
| C2 | CD s.25 risk 2 | a result says whether the feed knew the slot; such an age is unknown; no lower context slot per account | 3a, 3c | `judged` on ChainResult; the pool reader refuses a lower context slot per pool; an unjudged read is no mark (part 2) |
| C3 | CD s.23 risk 4 | no negative age | 3c | 7f's 'ahead' refusal; a property test |
| C4 | CD s.22 risk 8a | empty fee list = no reading; null account = missing | 3c, 3e | tests on every consumer |
| C5 | CD s.22 | events mapped to alerts; `chain-p0-blind` = exits blind | 3h | s.5.4 alerts |
| C6 | CD s.22 | apply FAILURE_RULES | 3a, 3h | `classifyFailure` by priority; the counting client |
| C7 | CD s.23 risk 5 | CLUSTER entries off when overdue 10 min and after unblock | 3a, 3h | `CLUSTER` breaker name; health rule from the client's state |
| C8 | CD s.23 risk 7 | rent cached per size; getBlockHeight at most 2 per 10 s | 3h | rent cache; the data plane calls no getBlockHeight; a test of every P0 rate |
| C9 | CD s.23 sec 2 | `chain-api-version` alert rate | 3h | met at source (8 per process); mapped as info, once per 10 min |
| C10 | CD s.25 risk 4 | the stream's `chain-our-bug` is DATA_STALE and an alert | 3h | s.5.4 |
| C11 | CD s.25 sec 4 | oversize and unknown-sub once per message | 3h | alert limiter, counts in health |
| C12 | CD s.26, s.27 | chainTime every 5 min at P0 into `engine.time.note`; 'failed' by FAILURE_RULES; CLOCK from the guard; the loop's clock guarded | 3h | s.5.4 |
| C13 | CD s.27 risk 3 (hard) | a buy refused right after `wall-mono-drift` | 3h | `breakers()` reads the verdict live; test through app/approve-tx.ts |
| C14 | CD s.27 sec 2 | rule 6: type predicates, assertion signatures, generic returns, namespaces, `any` | 3b | rule A7, a canary each |
| C15 | CD s.29 sec 1, risk 2 | the confirming skewed reading from a second provider, or the feed's tip checked against the slot rate | none (carried) | not buildable under D3 (one free provider); STATUS and the Phase 7 guide say plainly that a server that stays behind can halt the bot in about 10 minutes; carried to the second-provider step |
| C16 | CD s.29 sec 3, risk 3 | a finalized slot above the feed is no reading | 3a | `ahead-of-feed`; the retry in 3h; its count in the soak |
| C17 | CD s.30.4c | holder accounts of every size; sum = supply; a trade between reads rejects | 3d | s.5.6: the two-query form replaces the size list |
| C18 | CD s.30.4d, s.33 risk 4 | the probe's rules; a held position changes only on an instruction error | 3f | s.5.7, with attribution by program |
| C19 | CD s.33 risk 7, sec 6 | no third-party address or signature from SimResult, TxMeta or a token owner stored, logged, alerted or in the AI review | 3f, 3i | s.5.7, s.5.9; a property test serialises every output |
| C20 | CD s.33 | the decode audit skips v1 | 3h | no decode audit in Phase 3 (s.5.2); a test that the data plane never calls `transaction` |
| C21 | CD s.33 | U18 before other people's transactions are read | settled | U18 recorded (s.11); still nothing reads them (C20) |
| C22 | CD s.33 | the address scan for persisted probe outcomes | 3b, 3f, 3i | `assertNoAddress` on 8b's `addressLike`, at every write |
| C23 | CD s.36 risk 3, AE re-check | recycle when still over the share 60 s after a shed's unsubscribes, with or without logs | 3b | ws.ts, at most once per 5 min; before the marker is passed to `logs` |
| C24 | CD s.36 risk 4, s.37 AF risk 4 | an alert when `live` < asked (the no-ack-timer choice), the unconfirmed-end case included | 3b, 3h | 3b tests the unconfirmed end in `stats()`; 3h's `logs-missing` alert and recycle |
| C25 | CD s.36 risk 6 | duplicates across subs and generations; slot judgement; stale notes aged out; forks | 3g | s.5.1 |
| C26 | CD s.36 sec 7 | only named parser modules import `untrustedText` | 3b | rule A2 names ingest/logs.ts |
| C27 | CD s.36 | crowd flow reads gaps from seq, round, generation, sheds, malformed, late, dropped.oversize (and live) | 3g | the gap ledger |
| C28 | CD s.37 | log text compared only through `untrustedText` | 3b, 3g | a test with two different lines |
| C29 | CD s.37, AF risk 2 | over `MAX_LOG_LINES`: a per-token refusal, never a provider error; the probe rejects | 3a, 3f | `lines` code, 'TOKEN' class |
| C30 | CD s.37, AF sec 3 | each note in its own try/catch; no notes across threads | 3g | s.5.1 |
| C31 | REVIEWS L1 | reject when a creator should exist but cannot be read | 3e | check 8; 3c reads the zero key as null |
| C32 | STORAGE C30 | `assertNoSecrets` input cap | met | built in step 8b (ENGINE s.15) |
| C33 | math.ts header | each venue's exact rounding | 3c | U26: replay in the scratchpad (point P7) |
| C34 | CD s.30.8 | U15, the simulation's success shape | settled; 3f | seen live (s.11); the full probe is U29, before 3f is final |
| C35 | ARCH s.13 | the marker logs subscription, "the first Phase 3 check" | settled; 3g, 3h | U19 (s.11); 3g sets the constant, 3h subscribes it |
| C36 | REVIEWS A | guard-hook fixes before the bot first writes fomo-bot/data | none in part 1 | no part 1 run writes there (tests use temp folders, the researcher the scratchpad); due before the first run of part 2's process entry or Phase 4's local paper run, whichever comes first, with the owner's approval prompts |

From step 8 (ES = ENGINE_DESIGN) and the storage reviews it carries (ST = STORAGE_DESIGN):

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C37 | ES s.17 (R) | `stuck`'s settlement pairs in the same change that writes `stuck`, or no position marked stuck while an exit order is approved or submitted | part 2 | nothing in part 1 writes `stuck` (rule A5: safety/ reaches no storage writer); the probe only returns an outcome |
| C38 | ES s.22.2 | the curve decoder fills `quoteReserve` with the REAL SOL reserve, pinned by a test | 3c | s.5.10 |
| C39 | ES s.22.2 | `tokenAccountBytes` from the mint's real Token-2022 extensions | 3e | `entryVerdictOf` with 3d's TLV parse (s.5.5) |
| C40 | ES s.22.2 | the exit pool from the position's own record, never the exit loop's guess; a close needs a fresh pool read (pool gone: decided then, alert meanwhile) | part 2 | the exit loop; U21's canonical-pool rule is needed before it |
| C41 | ES s.22.4 | a position with landed fills but none in the pool asked for exits there only when it is the recorded migration pool | part 2 | the exit loop and the migration record |
| C42 | ES s.22.4 sec N3, s.28.2 | chain/http.ts and chain/ws-socket.ts importable only from the process entry file by name | part 2 | with the process entry |
| C43 | ES s.28.2 | at boot `recoverAtBoot` before any paper step, then `reconcilePaperTx`, every 5 minutes, one shared running set; the loop catches any rejection | part 2 | the run loop |
| C44 | ES s.28.2, s.25 | the decision log's wiring file in RESTRICTED_FILES, the boot line with the count of future-dated day files, the once-a-process rotation-skip alert | part 2 | the process entry |
| C45 | ES s.28.2 | every pool read time-bounded and raced against the attempt window's end, with a test of a read that never resolves; an alert on an order a run holds over 5 minutes | 3c; part 2 | the reader's 6 s bound and its test (3c, point P4); the reconciler alert with the run loop |
| C46 | ES s.28.2 | exit `inputsAsOf` by the same guarded clock; s.27 item 4's re-ask rule; the real PoolReader's answers through `checkedRead` | part 2; 3c | the exit loop; the steps already call `checkedRead`, 3c's property test holds the real reader to it |
| C47 | ES s.35 | /pause, /kill, /panic, /sell with their own D14 review; /panic and /sell never depend on TELEGRAM_DOWN or the 3-per-10 count; no third-party text in any slot, a mint only through shortMint; 409 fatal only once exits run independently | part 2 | its design |
| C48 | ES s.36 | the governor sheds P3 first and never P0 or P1 for a shadow; a shed read is null, never a throw into the real run | 3a, 3c | the P1 reserve (s.5.11); the reader's null |
| C49 | ES s.36.1 (d), (f) | P3 reads count in the budget and never displace a waiting P0 or P1 read; a P3 failure, shed or timeout never feeds a breaker, venue-health, staleness or RPC-failure counter; a slow read stalls only the shadow | 3a, 3c, 3h | the P1 reserve; 'UNCOUNTED'; FOMO health on stream evidence and successful audits only; the deploy check at P1 in the vet; 'newer' only from P0 and P1 (s.5.4) |
| C50 | ES s.36.1 (c), s.36.2 | before the Phase 3 commands and parsers: the brand rule's gaps (a) to (f), and the runtime brand per kind (one WeakSet for owner updates, one for pairing claims; the owner handler refuses anything not in its set) | 3j | before any part 2 command or parser |
| C51 | ES s.35, s.35.1, s.36.1 | the process entry's conditions (start check first, the code-generation flag, the token from the environment only, entries waiting for the first good poll, a restart counter, `down()` in the BuyGate and T1, the shadow runner's deps fresh and frozen, `idle()` bounded, `ShadowRunner.start` only from app/paper-step.ts) | part 2 | its design |
| C52 | ST s.16.14 sec 4, risk B, N1; s.17.16 W1 sec 3 | the health loop alerts on an unknown slot with positions open (ST C63), on one slot channel only, on an expired refusal while the slot is known, on a stale money check | 3h | s.5.4 |
| C53 | ST s.17.16 W1 risk 2, sec 4, W2 sec 3 | an observation before every `approveBuyTx`; the loop on contract 8's TimeGuard; `config-clock-behind` rate-limited | part 2 | the run loop |
| C54 | ES s.9 (carried) | the exit loop's conditions (CD s.17 risk 2, s.25 risk 2; ST s.16.14 risks 6 to 8) and the owner's /sell exemption (review U) | part 2 | the exit loop and the commands |
| C55 | R1 risk 2 | a provider that makes every simulation 'lines' or every holder query too large rejects every vet as 'TOKEN' unseen: count TOKEN per method, an info alert at a high rate | 3h | app/chain-health.ts |
| C56 | R1 risk 3, security 6 | the over-the-share signal also counts P1's HTTP bytes, so a share recycle can come from load it cannot fix; and a node that floods every socket holds the stream over its share almost all the time despite the recycle (fails closed: P1 to P4 starve, vets refused): share recycles counted in the shadow and the soak, an alert on 2 or more share recycles in 15 minutes | 3h | app/health.ts |
| C57 | R1 risk 4 | a failure with `insideToken2022` is the hook's, whatever program it names: it never feeds the builder self-test, VENUE_CHANGED or venue-disabled | 3f | s.5.7's attribution |
| C58 | R1 risk 5 | RISK_POLICY s.8 gains the CLUSTER row (scope all entries, when it opens and clears): a limit added, none loosened | 3h | RISK_POLICY |
| C59 | R1 risk 6 | P3 may hold 3 in-flight slots for up to 5 s, leaving P1 one: a vet sends its reads one at a time, or a test shows a vet completing with three P3 reads held | 3e | safety/vet.ts |
| C60 | R1 security 4 | A3 does not see a client erased to a wider type (Object.values, Object.entries, Reflect.get, a spread into a Record, a double cast): flag a value holding ReadClient's `simulate` where its contextual type does not hold it, outside chain/, with canaries for each shape | 3f (its first caller) | tests/architecture, A3 |
| C61 | R1 security 5 | the address scan sees base58 only (s.5.9): every Phase 3 write also runs `assertNoSecrets` (3i); a property test that no payload, as base64, hex, bytes or a bigint, is encoded into anything 3g writes | 3g, 3i | app/ writers, storage/repo-flow.ts |
| C62 | R1 re-check risk 1 | s.5.7 step 3 names truncated logs or no `failed` line, not broken logs: a probe reading the frames or the `err` index without `broken` could attribute a failure from a note the parser refused. s.5.7 reads "truncated or broken logs, or no failed line: `inconclusive`"; a test with a broken simulation note | 3f | safety/probe.ts |
| C63 | R1 re-check risk 2 | a broken note's empty frames look like nothing invoked: 3g could call it 'other' or skip it and hide a venue change from DECODE and VENUE_CHANGED. `broken` is read first (family `unknown`, counted for DECODE); a test | 3g | s.5.2's family rule, s.8's DECODE row |
| C64 | R1 re-check risk 3 | an `assertNoSecrets` refusal at a Phase 3 write acts as a refused address scan: no recorded verdict, no buy, the `bug` alert (s.5.9); a test | 3i | the writers of s.5.9 |

From the 3c design update (s.16; VERIFIED_FACTS s.13):

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C65 | s.16.1 | the researcher's saved replays (73 PumpSwap sells, 31 PumpSwap exact-in buys, 24 curve sells, 20 curve exact-in buys) re-run on the new math.ts in the scratchpad: equal on every one; counts only (P7) | 3c-1 | recorded in 3c-1's "as built" notes before R2 |
| C66 | s.16.1 | ENGINE_DESIGN s.4 ("Price", "Own impact", "2x shadow") and TEST_PLAN s.4 row 8 and s.9 rewritten to the exact rules, the candidates, the haircut and the shadow held to 1x; "inverse exact" removed | 3c-1 | the same change as the code |
| C67 | s.16.2 | pda.ts vectors from outside the code: VERIFIED_FACTS s.3's protocol PDAs with their bumps (253 and 255), the six ProgramData of s.11's programs (recorded in s.14, 3c-2), RFC 8032 public keys; the researcher records one public coin's curve PDA and canonical pool (for example s.7's Fartcoin) with their live owner and discriminator | 3c-2 | before 3c-2 is final; each address added to A6's allowlist with its reason |
| C68 | s.16.3 | pool-read refusals counted per code ('newer', 'not-canonical', 'wrong-mint', 'fee-unexpected', 'venue-disabled', 'malformed') and how often `near` holds 2 or more sets; a 'newer' pool or curve at P0 or P1 opens VENUE_CHANGED with an alert | 3c-3; 3h; s.2.3 item 5 | the reader's counters; the 30-minute shadow records them |
| C69 | s.16.1 | an exact-out buy (curve `buy_v3`, PumpSwap `buy`) used by any builder gets its exact function (s.13's rules) and its reference first; never a gross-up like the removed `cpAmountIn` | Phase 8 (or the first caller) | tests first, against the reference |
| C70 | s.16.3 | Raydium CPMM, when built: its rounding replayed first; its own exact functions and reference; reserves net of the fee counters (s.11) | the step that builds CPMM | as 3c-1 |
| C71 | s.16.3 | safety/cost.ts (the estimate, `poolMinTrade`) and the liquidity checks use the exact functions on the read's candidates (the worst) and `quoteReserve` (real payable), never `effectiveQuote`; the vet maps 'not-canonical' and 'wrong-mint' to `venue-unsupported` and 'venue-disabled' to `venue-disabled` | 3e | tests in 3e |
| C72 | s.16.3 | the paper fill does not model Token-2022 transfer fees or hooks: an entry needs the vet's pass, whose static checks reject every amount-changing extension (3d's policy); a test that a TransferFeeConfig mint never reaches a plan | 3d, 3e | through the real entry step; (s.17) 3d-3 rejects every extension but 18 and 19, so type 1 at 0 bps with null authorities too (s.17.3) |
| C73 | s.16.3, C40 | a migrated position's exit pool is the canonical pool PDA of its mint (pda.ts), checked against the position's record; a non-canonical pool is never an exit pool | part 2 | the exit loop |
| C74 | VERIFIED_FACTS s.13 | non-SOL TradeEvents carry their amounts in `quote_amount` and the `quote` reserves (`sol_*` 0); the mayhem agent's zero-fee trades and multi-hop legs are never read as a pool's price or a normal trade | 3g | the event decoder's tests |
| C75 | s.16.3 | before any non-WSOL quote is read (none planned): the stable tiers verified live on a USDC-quoted pool, their units, and the exotic rule | the step that adds it | the researcher first |
| C76 | s.16.2 | the probe reads protocol fee recipients from the decoded Global and GlobalConfig (3c-2), and a set `disable_flags` means no PumpSwap probe (`venue-disabled`) | 3f | safety/probe-tx.ts |

(s.17) C77 to C80, from the 3d design, are in s.17.6's table.

(R2) C81 to C86, from review R2 parts 1 to 3 (REVIEWS.md, 2026-12-09; s.17.11):

| # | From | Condition | By | Where |
|---|---|---|---|---|
| C81 | R2 3c-3 risk 2, P25 | PoolRead drops the client's `judged`, so part 2 cannot apply C2's "an unjudged read is no mark": part 2 returns `judged` with the read, or refuses an unjudged read for P0 marks; a test. (The reader now remembers only judged slots, s.17.11; entries are safe today through approval's slot-unknown.) | part 2 | the exit loop, pool-reader.ts |
| C82 | R2 3c-1 security 2 (P23) | swapBuyExactQuoteIn with a budget of 2 at 2/93/30 returns a fee of 3 above the 2 spent; pricedBuy clamps it. Before any second caller of BuyResult (the Phase 8 builder or C69): refuse or clamp in math.ts, with a test | Phase 8 or the first other caller | venues/math.ts |
| C83 | R2 3c-1 security 3 | app/entry-step.ts calls exactOut('buy') unwrapped (the older pattern); wrap it, failing closed, if its inAmount ever comes from anything but the planner | the step that changes that input | app/entry-step.ts |
| C84 | R2 3c-2 security 3 | tests/unit/venues/pda-bumps.test.ts is confined only by the test runner's one process per file: never add --test-isolation=none to the scripts | always | package.json |
| C85 | R2 3c-1 risk 2 (pre-existing) | overlayOf's `quoteRemoved += output + fee` keeps the sell's competition share in the pool, so a later partial sell sees slightly more SOL: fix with the next ENGINE_DESIGN s.4 "Own impact" change | at the latest before the 3e or 3g paper soak | execution/paper-model.ts |
| C86 | R2 3c-1 risk 4 | a 2x shadow sell can be refused by its halved payout cap while the 1x sell fills (the shadow keeps the tokens and pays the attempt fees): reported as such in Phase 5's shadow reports | Phase 5 | the shadow reports |
| C87 | R2 part 4 security 3 | a passing holdersOf keeps the holder list (other people's addresses) in memory for 3f's sell probe: 3e and 3f log, store and send only CheckResults and counts, never a HoldersOutcome or a holder list | 3e, 3f | a test that runs assertNoAddress on everything the vet logs, stores or sends |
| C88 | R2 part 4 risk 1 | the 3d checks are independent: after an `extension-*` reject mintChecks gives no 'authorities', inMintMetadataCheck and mayhemCheck still judge such a mint, inMintMetadataCheck is null for SPL, accountBytesFor can be null. 3e's vet enters only when every expected check name is present with `pass`: a missing result is "not passed", SPL's null means the Metaplex check is still due (never a pass), a null size is no verdict (C39) | 3e | tests that a missing 'authorities' or 'metadata' result, SPL's null and a null size never give an entry |
| C89 | R2 part 4 risk 2, P27 | the 357-byte pump mint stays refused (both reviewers: keep it). C78 counts `tlv-malformed` why `header` on a 357-byte Token-2022 mint separately; if the shadow or the soak shows real coins lost to it, accepting exactly 2 zero bytes after entries ending at 355 is a reviewed change, never a quiet one | 3h; the shadow | app/health.ts's counter |
| C90 | R2 part 4 risk 7, P31 | the top-10 share's denominator is the whole supply, so on a young curve (most tokens still in the curve) it understates concentration (90% in the curve and one wallet holding the rest reads 10%). Approved as designed; Phase 4 weighs it when it sets the safety and launch placeholders | Phase 4 | the strategy design notes |

(s.18) C91 to C100, from the 3e design, are in s.18.12's table; s.18.12 also says where C4, C31, C39, C59, C71, C72,
C79, C87 and C88 are met.

## 7. Fixtures from real mainnet data, with no person's address in them

Who: the researcher records, in the scratchpad only, read-only and paced under s.9's budget; the test-engineer turns
the verified output into fixtures; the security-auditor checks every fixture file in its review (the scan cannot see
everything: review Z security 4).

How (the researcher's method, s.11: record, sanitize, verify, save):
1. Record in the scratchpad only: one real transaction (base64 and meta) or account per case. Never in git.
2. Sanitize with one deterministic map per fixture. Keep only keys on the reviewed public list (programs, public
   mints, sysvars, protocol accounts derived from public seeds such as pump Global or a FeeConfig). Replace every
   other 32-byte key by `synth(fixture, i)` = sha256("fomo-bot fixture v1" | fixture name | i), re-hashed until it is
   on the ed25519 curve where the key signs, and re-derive every PDA from its synthetic seeds (curve from the
   synthetic mint, ATAs, PumpSwap pool), so PDA checks still hold. Apply the same map wherever a key can hide: the
   address list, every 32-byte window of instruction data, event payloads in `Program data:` lines (decode, replace,
   re-encode), log lines, token-balance owners and mints, return data. Replace signatures, blockhash, slot, block
   time and transaction index by synthetic values (review AD security 2). Shift user balances to a synthetic base,
   keeping deltas; scale amounts in event payloads (point P7).
3. Verify before saving: decode with the bot's own decoders before and after and require the same result apart from
   keys; require that no original non-public key appears in any rendering (a raw 32-byte window at any offset,
   base58, base64, hex); require every 32-byte key in the output to be public, `synth(...)` or a PDA of synthetic
   seeds. The research note records, per fixture, the public mint or program, the date, what was replaced and that
   the checks held (offsets and counts only).
4. Save as `.ts` that builds bytes at run time (`buildMint`, `buildCurve`, `buildPool`, `buildTradeEventLine`,
   `buildSimResult`), keys through a helper, program ids through allowlisted constants; a provenance line (venue,
   instruction, "from a mainnet transaction, checked <date>"), never the signature or slot.
5. The fixture scan gains the hex rule (A6) and the new public allowlist entries, each with its reason.
6. A second source with no actor at all: simulations against program-owned accounts (curve token accounts, pool
   vaults) with a deliberately wrong authority give real error shapes from real state (s.11's live #16).

| Fixture | Source | Expected |
|---|---|---|
| FOMO notes: pump-curve leg, PumpSwap leg, DFlow-only, Jupiter-only, a CPMM SwapEvent, failed, truncated | fresh recordings (U22, U27) | legs and flags; DFlow's program a label (UNVERIFIED id); the CPMM and DFlow `40c6...` events never decoded |
| TradeEvent payloads of 35 and 37 fields; BuyEvent, SellEvent | recordings, IDL `e244b35` | decoded; the 37-field one by its prefix rule |
| curves of 150, 166, 206 bytes; one of 207 (synthetic) | s.11 live sizes | prefix decode, zero defaults; a zero creator is `creator-unreadable`; 207 is `layout-newer` |
| Global (1,096 and 1,104 bytes), both FeeConfigs, GlobalConfig | s.11 live | the fee rules of s.5.10; block 0 tax at 0 |
| pump create_v2 mint, 391 bytes, TLV `18:64 19:153` | s.11 live | static checks pass |
| mayhem `897tn...` | token-safety rows 15-16 | `mayhem` |
| Fartcoin (legacy SPL, curve complete) | row 21 | `curve-complete` on the curve; no PumpSwap pool path: its canonical pool holds no account (VERIFIED_FACTS s.14), a "no pool" case for C73; the pool path uses the pump docs' example coin (s.14) |
| USDC | row 22 | `mint-authority` |
| PYUSD, 866 bytes, TLV `3:32 12:32 1:108 4:65 16:129 14:64 18:64 19:174` | s.11 live (authorities labelled) | `extension-rejected` (permanent delegate, transfer hook) |
| BERN, 278 bytes, TLV `1:108` | s.11 live (fee authority labelled) | `extension-rejected` (fee authority set); (s.17) rejected whatever its fees and authority; 3d's mint fixtures are synthetic shapes, s.17.6 |
| TUCAT (active freeze authority; no claim it is a scam) | row 39 | `freeze-authority` |
| LIBRA (liquidity pulled with clean authorities) | row 38 | `venue-unsupported` and `metadata-mutable`: a static pass would not have been safety |
| freeze honeypot (the BONKKILLER mechanism; its mint UNVERIFIED) | synthetic from s.11 | `freeze-authority`; a holder at state 2 and a sell ending `0x11` from SPL Token: `honeypot` |
| permanent-delegate burn (the RED mechanism; mint UNVERIFIED) | synthetic TLV `12:32` | `extension-rejected` by the static check (the probe would pass: the burn comes later) |
| default-frozen accounts | synthetic TLV `6:1` value 2 with a freeze authority | reject |
| paused mint | synthetic sell ending `0x43` from Token-2022 | `honeypot` |
| a pump.fun creator dump | synthetic from the mechanism (U28) | `creator-high` |
| holder answers: plain 165, ATA 170, forced 174 and 182, a sum short by 1, too large | synthetic from s.11's sizes | s.5.6 codes |
| simulation answers: success (U15), the owner-mismatch error (live #16), a hook failing inside Token-2022, truncated logs, 2,049 lines, pump 6094 then v2, PumpSwap 6021 | s.11's shapes; the rest synthetic from them | s.5.7 outcomes |
| launch-slot pattern `5w3sGr...` | row 34 (buyers replaced) | same-slot and identical-size shares |

The official IDL files are not committed (licence UNVERIFIED, TEST_PLAN s.6): tests compare our layouts with the
IDL's hash and fields when the file is present locally.

## 8. Failure modes of the new modules

Fail closed: anything ambiguous is a reject or an incomplete window, never an entry. No row blocks or delays an
exit: the exit path never calls safety, ingest or fomo, and the pool reader's exits read at P0.

| What fails | Detected by | What the bot does |
|---|---|---|
| logsSubscribe refused, unacked, or ended unconfirmed | `live` < asked for 30 s | `logs-missing` gap, FOMO_SIGNAL, alert; recycle after 60 s, at most every 5 min |
| stream still over its share after a shed | `chargeStream` 60 s after the unsubscribes | recycle (3b), at most every 5 min |
| notes lost (queue full, oversize, malformed, seq jump, new round or generation, shed ids) | gap ledger | the windows touched are incomplete; coverage audit; no crowd-flow entry on them |
| a note unreadable (clone, forged line) | TypeError in its try/catch | `note-unreadable` gap; the next note goes on |
| duplicate note | sigTag set | dropped; `dedupe-overflow` gap if the set evicts a recent tag |
| note ahead of the feed by 150, or behind | slot judgement | dropped and counted; `stale-note` gap |
| truncated logs, unknown line, broken stack | parser | that trade incomplete or undecoded; DECODE rate falls |
| unknown event discriminator in a pump frame | decoder | counted; five in 10 min: VENUE_CHANGED for the venue, alert |
| a longer event payload (fields appended) | decoder | decoded by its prefix, `newer` counted; info alert after five in 10 min |
| an account longer than the newest known layout | prefix rule | at P0 or P1: `layout-newer`, VENUE_CHANGED, alert; at P3: null only |
| pump.fun, PumpSwap, pump fees or Token-2022 redeployed | the vet's deploy-slot check (P1, 10 min) | VENUE_CHANGED, verdicts voided, alert; clears after a self-test (D4 (8)); (s.18) in 3e latched until a restart with reviewed slots, the self-test is 3h's (C91); (s.21.4) a changed deploy slot stays latched until a restart, a self-test does not clear it (C118) |
| fee recipients rotate again | (s.19) every sell names a buyback recipient, `sell_v2` and PumpSwap a fee recipient too; all read live on every attempt | a stale one gives a recipient code or an Anchor constraint error: `inconclusive`, the builder self-test counts it (s.19.6) |
| a custom-pair coin (s.16: a pool creator fee and non-zero virtual reserves are now read, s.16.3's table) | venue check | `quote-not-sol` reject |
| pool to mint unknown | pool cache miss | leg pending; windows incomplete; one batched P3 read next tick |
| a P3 read denied, shed, failed or timed out | the governor, the client | nothing counted; the leg stays pending, the audit ages, a shadow attempt fails; never a breaker |
| a P3 burst | the P1 reserve | P3 refused first; a vet's and an entry's reads still find room (tested) |
| a 429 or 403 met by any read | the governor | the method or provider closed for every priority (the provider's answer); PROVIDER_BLOCKED from the governor's state; counted in the soak |
| baselines not yet learned | fewer than 2 hours of readings | `baselineReady` false: crowd flow waits; nothing else does |
| FOMO rotates its signer, marker or fee account | marker silent, rate low, ratio moved | FOMO_SIGNAL, alert asking for re-verification |
| stream silently loses messages | coverage under 80% in two successful audits | FOMO_SIGNAL; under 95% degraded |
| no successful audit (P3 shed for long) | `auditAgeMs` | crowd flow waits (s.5.3); no breaker |
| any read in a vet fails | ChainResult failure | `read-failed` reject, 30 s TTL; counted by FAILURE_RULES (P1) |
| holder answer too large | `too-large` on getProgramAccounts (safety) | `holders-too-many` reject; never RPC_ERRORS |
| holders do not add up to supply (a dropped filter, a transfer between the queries) | sum check | `holders-sum-mismatch` reject |
| creator unreadable or the zero key where the layout has one | decoder | `creator-unreadable` reject |
| unknown Token-2022 extension, bad TLV, a bad COption tag | raw parser | reject |
| probe: a Custom code without its program (truncated logs) | parser | `inconclusive`, next holder |
| probe: cashback coin | (s.19) the curve's or pool's cashback flag in the pre-read | `sell_v2` on a cashback curve, the 26-account sell on a cashback pool; a 6094 or 6079 is our probe wrong (s.19.6) |
| probe: sells disabled on PumpSwap | 6021 | `venue-disabled`: entry reject, alert; held unchanged |
| probe: no candidate, all inconclusive | s.5.7 | reject |
| probe: a hook prints more than 2,048 lines | `lines` | `log-flood` reject (entries); nothing for a held position |
| our sell builder broken | builder errors on a venue, no pass in 30 min | VENUE_CHANGED; held positions are not stamped stuck |
| a pool read never answers | the 6 s bound | null: a failed attempt with fees (paper), a not-run entry, a failed shadow attempt |
| vet queue full | 20 waiting | `busy` reject, not cached |
| a third-party address reaches a write | `assertNoAddress` | write refused, entry refused, `bug` alert |
| an exception inside ingest or fomo | the tick's catch | DATA_STALE (entries off), `bug` alert; the stream and exits go on |
| chainTime finalized slot above the feed | `ahead-of-feed` | no reading; one retry; stale after 10 min: entries off |
| cluster check overdue 10 min | the client's `needsClusterCheck` | CLUSTER: entries off, exits go on |
| memory: too many mints or tags | caps (2,000 mints, 20,000 tags, 15 min) | eviction with a gap; bounded |

## 9. Budgets per loop (ARCHITECTURE s.2 loops, s.6 caps per 10 s; s.5.11's reserves)

| Loop | Cadence | Calls | Priority | Per 10 s (cap / P0 reserve / P1 reserve) |
|---|---|---|---|---|
| ingest drain, decode, flow | 250 ms; flow 5 s | none | - | - |
| pool to mint (the stream's PumpSwap legs) | 5 s, batched up to 100 | getMultipleAccounts | P3 `crowdflow` | at most 2 (20 / 8 / 6: 6 left for P2 to P4) |
| anchors and the stream audit | 2 min | getSignaturesForAddress x 3 | P3 `anchors`, `audit` | 0.25 (3 / 2 / 0) (changed by s.21.6: P3 gets 1 of the 3, so 15 s apart) |
| clock | 5 min (+ one retry) | getSlot finalized, getBlockTime | P0 | under 0.1 each |
| cluster, rent | hourly; once per size a day | getGenesisHash, rent | P0 | under 0.01 |
| a vet | on demand, one at a time | gMA 1 + 1 per probe holder (+1 deploy check at most every 10 min); gPA 1 (SPL) or 2 (Token-2022); simulate 1 to 3 | P1 `safety` | gPA 4 / 0 / 4; simulate 4 / 2 / 2: about one vet per 10 s at most; (s.18) gMA 1 (curve) or 2 (PumpSwap) plus the deploy read, simulate 0 until 3f: s.18.11; (s.19) plus 1 to 3 probe pre-reads and 0 to 2 simulations: s.19.10 |
| step 8's pool reads | entry 1; each buy attempt 1 (at most 3); each sell attempt 1; each shadow attempt 1 | getMultipleAccounts | P1, P0, P3 `twins` | within the gMA row's reserves |
| decode audit | not built | getTransaction | - | 0 |
| stream | always | slotSubscribe + 1 logs (the marker) | P0 / shared | 12.6 KiB/s at 1.68 notes/s on 2026-11-30 (one 40 s window, s.11); s.1's 54 KB/s, 83 at peak, at early-November rates stays the planning ceiling |

Part 2 adds the exit marks (P0, one batched getMultipleAccounts per 5 s) and the held re-probes (P0 simulate, one
per position per 5 minutes): both fit the P0 reserves above. P1 is never shed; if P1 is denied the vet rejects
(`read-failed`) and nothing else waits. Degrade order unchanged (ARCHITECTURE s.6).

## 10. Architecture rules to add (tests/architecture/import-graph.test.ts), each with canaries

- A1 `PURE` gains `fomo: []`, `ingest: []`, `safety: []`; `venues` gains `node:crypto` (`createHash` only, for
  PDAs). Purity across imports holds. Canaries: `setTimeout` in fomo/x.ts, `Date.now()` in safety/x.ts, `process` in
  ingest/x.ts, `createHmac` in venues/x.ts.
- A2 `untrustedText` is imported at runtime by ingest/logs.ts only (a named static import); no namespace, default or
  dynamic import of chain/decode.ts anywhere, chain/ included (R1 security 3); no re-export. In decode.ts itself the
  name appears only in its declaration, and the texts' map only in its declaration, `untrusted`'s `set` and
  `untrustedText`'s `get` (R1 re-check, security 2). Canaries: safety/probe.ts,
  fomo/x.ts, app/x.ts, a namespace import (in chain/ too), a re-export from ingest/index.ts.
- A3 the read client's `simulate` is called only in safety/probe.ts (typed rule on the member of a `ReadClient`;
  execution/ adds its name in Phase 8). Canary: a call in ingest/x.ts.
- A4 RESTRICTED_FILES: `app/tags.ts`, `app/data-plane.ts` and `app/pool-reader.ts` by app/engine.ts and the process
  entry only; `safety/probe-tx.ts` by safety/probe.ts only; `fomo/addresses.ts` by fomo/, ingest/ and app/ only.
- A5 execution/, exits/, risk/ and strategies/ import nothing from safety/, fomo/ or ingest/ at runtime (strategies:
  types only); safety/, fomo/ and ingest/ reach no storage/ file. Canaries: execution/x.ts importing safety/vet.ts,
  safety/x.ts importing storage/repo-book.ts.
- A6 the fixture scan refuses runs of 64 or more hex characters outside its allowlist (review Z security 4's hex
  gap), and its address allowlist gains each public Phase 3 address with its reason: the pump.fun, PumpSwap, pump
  fees and Metaplex programs and their ProgramData PDAs, Global, the two FeeConfigs, GlobalConfig, Token-2022, ATA,
  Jupiter v6, FOMO's signer, marker and fee account (FOMO's infrastructure, not users), and each fixture mint of s.7.
- A7 rule 6 (C14): type predicates and assertion signatures whose target is guard-like, calls whose generic return
  is filled in as one, a module namespace that is one, and `any` flowing into a guard or a guarded clock.
- A8 the literals of FOMO's three addresses appear only in fomo/addresses.ts (and the scan's allowlist).
- A9 storage/repo-safety.ts and repo-flow.ts: a per-file write rule (each only inserts into its own tables, and
  deletes past retention) and RUNTIME_IMPORTS_ONLY (codec.ts, repo-util.ts, schema-v4.ts, sqlite.ts), as
  repo-shadow.ts has (ES s.36.1 item 4, s.36.2 item 4). Canaries as there.
- A10 (3j) the brand rule's gaps of ES s.36.2 (a) to (f), each with its canaries.
- (s.18) A12 (runtime import lists for the 3e files) and A13 (safety/vet.ts may import ingest/pools.ts): s.18.10.
  (s.19) A12 entries for safety/probe.ts, safety/probe-tx.ts and venues/events.ts; A13's second edge,
  safety/probe.ts to ingest/logs.ts; C60's rule in A3: s.19.12.
  (s.21) A4 widened (app/pool-reader.ts also by app/data-plane.ts; 3h's new files), A12 entries, A16 (who may make the
  chain clients): s.21.12; A17 (what the read-only shadow may name; one data plane): s.21.19.

## 11. The split

Each sub-step: tests first, its own commit, a planted-bug run (a new runner in the scratchpad), "as built" notes in
this file, TEST_PLAN s.3. Every sub-step keeps D14's full review (both reviewers, planted bugs): each touches the
money path, network data or the owner's commands. **M** marks the money path (anything that decides, prices or
gates an entry or an exit, or the storage it writes). Reviewed two at a time; each is sized for that.

| Step | M | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|---|
| 3a | M | chain and risk amendments: `judged`; `lines` and 'TOKEN'; `classifyFailure` by priority ('UNCOUNTED'); `ahead-of-feed`; the P1 reserve (limits.ts, budget.ts); the Token-2022 holder query form; `CLUSTER` in risk/blocks.ts | `judged` false without a feed slot (P); 'TOKEN' exactly for its three cases (P); 2,049 lines is `lines`, 2,048 decodes (P); every P3 and P4 failure kind 'UNCOUNTED', `our-bug` BUG at P3 (P); `ahead-of-feed` at feed + 1, a reading at feed (P); a P3 grant refused where it would take a P1 reserve while P1 is then granted (P); P0 grants unchanged at every cap; the no-dataSize form only in its exact shape (P); CLUSTER refuses entries and never an exit | - |
| 3b | - | ws.ts recycle and the unconfirmed-end case; core/redact.ts `assertNoAddress`; core/tags.ts; ingest/logs.ts; rules A1 to A9 | over the share 60 s after the unsubscribes recycles, once per 5 min, with and without logs (P); under the share never (P); an unwanted ack with an unconfirmed end leaves `live` < asked (AF); the scan on nested values, keys, an allowed exact mint, a 32-byte value inside text, `UntrustedText` (P); the grammar: nested invokes, an end off the stack top breaks the note, truncation, unknown lines (P); the first `failed` line's program and Custom code, a failure inside a Token-2022 frame (P); two distinct lines deep-equal yet parsed apart; each rule's canaries | 3a; U27 |
| R1 | | review of 3a and 3b, both reviewers | | |
| 3c-1 | M | (s.16) the math fixes in reviewed step 8 code: venues/math.ts (FeeParts, the four exact chain rules, five functions removed); execution/paper-model.ts (PoolRead's candidate fee sets, `effectiveQuote`, `read(want, ...)`, checkedRead, exactOut, fillQuote: worst candidate, plan excess as a haircut, payout cap, the shadow per part and held to 1x); the four call sites; C66's docs | s.16.5's 3c-1 row: the reference of s.13 importing nothing from src/; equality property and exhaustive 0 to 50,000 per live set; the 5,065-lamport vector; every fill at most the reference at every candidate; the shadow never better on any amount (P throughout); then C65's replay | U26 (settled, s.13) |
| 3c-2 | M | (s.16) venues/pump-curve.ts, fee-config.ts, pumpswap.ts, spl.ts, pda.ts (ProgramData too) | s.16.5's 3c-2 row: each length rule of s.16.2 at its edges, i128, bools, zero keys, owners and discriminators, FeeConfig Vecs and tail, base layouts, PDA vectors (C67) (P throughout) | 3c-1; U20, U21 (settled, s.13); C67 |
| 3c-3 | M | (s.16) venues/fees.ts; ingest/pools.ts; app/pool-reader.ts | s.16.5's 3c-3 row: curve and PumpSwap candidates, canonical only, market cap from the live supply, the 3% band at its edges, Q and `quoteReserve`, refusals; `quoteReserve` the real SOL reserve (C38); every non-null answer passes `checkedRead` (property, C46); 6 s bound over both reads (C45); shed P3 null (C48, C49); below `minSlot` or the last slot null (C2) (P throughout) | 3c-2 |
| 3d | M | (s.17) split into 3d-1 (config), 3d-2 (holders), 3d-3 (mint), s.17.7. safety/mint.ts, policy.ts, holders.ts (with the creator's share); the `safety` tunables and bounds (the permission prompt for config/caps.ts) | every TLV type, an unknown type, bad lengths and padding, AccountType, the jsonParsed trap (P); COption tags other than 0 and 1 (P); each ALLOW-IF edge (P); SPL one query, Token-2022 two, a sum off by one (P), `too-large` as 'TOKEN' (P); vault exclusion; the creator's accounts summed; s.7's mint fixtures | 3c-2 (venues/spl.ts) (s.16) |
| R2 | | review of 3c-1, 3c-2, 3c-3 and 3d in one round, part by part in that order, each its own commit range (s.16) | | |
| 3e | M | (s.18) split into 3e-1 to 3e-4, s.18.13. safety/cost.ts (`poolMinTrade`, the cost estimate), the deploy-slot check, vet.ts (no probe: reject), cache.ts; `entryVerdictOf` in app/data-plane.ts | a changed deploy slot rejects, opens VENUE_CHANGED and voids the venue (P); a creator unreadable or zero rejects (C31, P); cost at the minimum and the cap; `poolMinTrade` the smallest passing size (P); an `error` check rejects (P); TTLs, `ruleVersion`, `busy` never cached; `entryVerdictOf` null unless a fresh pass (P), `tokenAccountBytes` 165 and 170 (C39, P); a `creatorKey` through the real entry step and T1 | 3d |
| 3f | M | (s.19) split into 3f-1 to 3f-4 and C102's live gate, s.19.17. safety/probe-tx.ts (`sell_v3`, `sell_v2`, PumpSwap `sell`, unsigned v0), probe.ts | each pass condition removed in turn rejects or is inconclusive (P); the attribution table, code by code with its program, a hook failing inside Token-2022, truncated logs (P); (s.19) the instruction by the cashback flag, a 6094 never retried (P); 6021 `venue-disabled`; held stuck only under a green self-test (P); three inconclusive then reject; `lines` (P); the slot window; five builder errors open VENUE_CHANGED; a program-owned payer refused (P); no holder address or signature in any output, event or error (property, P) | 3e; U23 (settled, VERIFIED_FACTS s.18), U38, U29 (C102) |
| R3 | | review of 3e and 3f | | |
| 3g | - | (s.20) split into 3g-1 to 3g-7, s.20.19; C85 stays outside 3g (s.20.13). venues/events.ts ((s.19) created in 3f-1 with the two sell events; 3g adds the rest); fomo/addresses.ts, trades.ts, flow.ts, anchors.ts, audit.ts (pure rules, baselines); ingest/notes.ts, gaps.ts; app/tags.ts | events by (program id, discriminator), a CPMM and a DFlow `40c6...` event never decoded (P); 35- and 37-field TradeEvents, `newer` (P); every completeness flag, `pending` legs (P); tags differ across boot keys and expire at 15 min; dedupe across subs and generations (P); slot judgement (P); every gap code from its stats delta (P); a cloned line is `note-unreadable`, the next note decoded (P); windows, sybil shares, acceleration null when incomplete; baselines learned, none before 2 hours (P); each FOMO_SIGNAL reason opens and clears from its evidence (P); replay 1x and 10x, duplicates and shuffles identical | 3b, 3c; U22 |
| 3h | M | (changed by s.21.12: seven parts, 3h-0 to 3h-6, with their files and tests) app/chain-health.ts, health.ts, data-plane.ts: counting by priority, breakers, the clock cadence, the health-loop alerts, the marker subscription | RPC_ERRORS at 20% of P0 to P2 results and on a P0 denial, 'TOKEN' and 'UNCOUNTED' ignored (P); a P3 failure, shed or timeout moves no breaker or counter (P); PROVIDER_BLOCKED and CLUSTER from the client's state (P); `logs-missing` alert and recycle (P); chainTime every 5 min into `time.note`, the retry; a buy refused right after `wall-mono-drift` (hard, P); every P0 rate within its cap; each health-loop alert (C52); the alert limiter; the data plane never calls `transaction` (P) | 3e, 3f, 3g |
| R4 | | review of 3g and 3h; then the 30-minute shadow (s.2.3) | | |
| 3i | M | (s.22) split into 3i-0 to 3i-5, s.22.11. storage migration 4 (`schema-v4.ts`), repo-safety.ts, repo-flow.ts, app/records.ts | STRICT tables with CHECKs (codes from fixed lists, amounts as canonical text); writers only in their repos, rule A9 (P); `assertNoAddress` at each write (P); retention (flow 30 days); the pinned migration hash; the pre-migration copy check (C16 of 8a); no ALTER | 3e, 3g, 3h |
| 3j | - | telegram/auth.ts: the runtime brand per kind (a WeakSet for owner updates, one for pairing claims; app/owner.ts refuses any other); the brand rule's gaps (a) to (f) (A10) | an update not made by `checkOwner` refused at the handler, a pairing claim refused as an owner update and the reverse (P); the canaries of ES s.36.2 (a) to (f): a .d.ts file, NewExpression and TaggedTemplateExpression, a generic predicate, an unrelated branded input, a handler cast, a predicate across kinds (P); the whole of src/ passes | - |
| R5 | | review of 3i and 3j; then part 2's design | | |

## 12. UNVERIFIED, design points, owner questions

Settled by VERIFIED_FACTS s.11 (2026-11-30): U15 (the success shape, seen live), U18 (the v1 layout), U19 (the
marker subscription), U24 and U25 (holder sizes and queries: the two-query form; a large legacy token's size is
covered by `too-large`).

Settled by VERIFIED_FACTS s.13 (2026-12-08, docs/research/phase3c-venues.md): U20, U21 (but for the USDC stable
tiers live, MEDIUM, and what bytes 287..301 of the longer pools hold) and U26. What they change in this design
(curve lengths 150, 151, 166, 206; pools of 287, 300 and 301 bytes; a signed, often non-zero
`virtual_quote_reserves` priced into the quote reserve on 132 of 132 trades, against s.5.10's refusal; the fee rule
by canonical pool and the live mint supply; block 0 tax now 100 bps; the per-part fee ceilings) and the two
math.ts findings that favour the bot (a PumpSwap sell's fee taken from the input, not the output, up to 1.43 bps
live and 11 bps in a sweep; `curveSell` 1 lamport over on 12 of 24 sells: one ceiling where the chain rounds each
part) go to the 3c design update (s.16, the architect), fixed tests first in 3c before any decoder uses them.
No paper trade has run yet, so no result was affected.

Still UNVERIFIED, each with the check that settles it (researcher, scratchpad, read-only, redacted):
- U20, U21: settled (above); open from them: the USDC stable tiers live; bytes 287..301 of a 300 or 301 B pool;
  legacy curve lengths other than 150, 151 and 166; when and why `block0_tax_bps` became 100.
- U22 (narrowed): the Borsh layouts of TradeEvent (37 fields), BuyEvent (40) and SellEvent from the IDLs, and that
  each trade leg emits exactly one `Program data:` line in its venue's frame: the IDLs plus recorded notes. Before 3g
  is final.
- U23 (s.19: settled by VERIFIED_FACTS s.18 for `sell_v3`, `sell_v2` and the 24-account PumpSwap `sell`, each
  accepted live; the cashback-pool order is U40) (narrowed): the account order of `sell_v3`, `sell_v2` and PumpSwap
  `sell` from the IDL at `e244b35` (discriminators and counts are recorded); proven by U29. Before 3f is final.
- U26: settled (above; the replays and sweeps in [p3c], counts and largest differences only, point P7).
- U27 settled (2026-12-06): VERIFIED_FACTS s.11 rows "U27: the `Program data:` and `Program return:` forms" and
  "Other log lines the runtime writes" (agave v4.4.2 = v4.4.0). s.5.2 now holds what they add (step 3b).
- U28 (designed around): a public pump.fun creator-dump example (optional; the fixture is synthetic from the
  mechanism); the BONKKILLER and RED mints (s.11: UNVERIFIED; fixtures synthetic). PYUSD (s.11, live) covers the
  transfer-hook fixture.
- U29 (s.19: a first look done by hand in VERIFIED_FACTS s.18; the gate with our own code is C102, s.19.16) (new):
  a full sell probe live with the 3f builder: `sell_v3` on a pump.fun curve, `sell_v2` on a cashback
  coin if one is found, PumpSwap `sell` on a pool, each with a real System-owned holder (never printed); and, where
  a public example exists, a frozen-account (17), a paused-mint (67) and a hook failure, else synthetic from s.11's
  shapes. Before 3f is final.
- Carried: the FOMO rate over a whole day and the ratios (one window each, MEDIUM): no longer needed as numbers,
  since baselines are learned (s.5.4); U16 (`confirmed` removal) and the fork residual; DFlow's program id.

Design points for the reviewers (no owner decision: each follows or tightens what was approved):
- P1, launch-slot buyers: ARCHITECTURE s.5 excludes them from the probe, but Phase 3 cannot know them for a token
  whose launch it did not see, and finding them means paging a token's whole history (too expensive on the free
  endpoint). The design excludes them when known and always excludes the top 10 and the creator. Why this is not a
  loosening: they matter only for a token that can treat insiders differently (a hook, a freeze, a pause, a
  delegate), and the static checks already reject every such token. The strict alternative, "no probe, so reject"
  for every token whose launch was not seen, would stop crowd-flow entries almost entirely.
- P2, `ahead-of-feed` with no margin (C16): fail closed; if the soak shows HTTP often a slot ahead of the stream, a
  measured margin is its own reviewed change.
- P3, FOMO health without P3 breakers (C49): the old rules opened FOMO_SIGNAL when an anchor page was unreadable,
  which ES s.36.1 now forbids. Health now rests on the stream (marker silent or low, decode) and on successful audits
  only; a missing audit makes crowd flow wait through `auditAgeMs` (a strategy input, s.5.3) instead. Reviewers:
  confirm this is as strict as before for entries (crowd flow cannot enter without a fresh audit) and looser only
  in that a skipped audit no longer reads as a breaker. R1 (risk-guardian): accepted only if Phase 4 makes a fresh
  successful audit a hard entry condition of crowd flow, with a test (a condition for Phase 4's crowd-flow strategy).
- P4, the window race (C45): the reader's 6 s bound ends every read well inside the attempt window, and a late
  answer is already a failed, expired attempt. Racing the read against the window's end inside paper-exec would
  change reviewed step 8 code for at most 6 s of earlier failure; not done unless a reviewer asks.
- P5, provider state: PROVIDER_BLOCKED and CLUSTER read the client's own state (a 403 blocks every priority whatever
  read met it), and `our-bug` is a code bug at any priority (the BUG latch is none of the four counters C49 names).
- P6, PumpSwap's fee at the highest rate (s.5.10) until U21: paper slightly worse than reality on large pools, never
  better. (s.16) Superseded by P12 and P14: U21 is settled, and fees are the exact tier as candidate sets.
- P9 to P25: the 3c design update's points, s.16.4 (P23 added in 3c-1, P24 and P25 in 3c-3).
- (s.17) P26 to P38: the 3d design's points, s.17.8. U30 to U34 (the TLV rules, the 18 and 19 layouts, create_v2's
  extension set, the Metaplex layout, the COption body): settled by VERIFIED_FACTS s.15 (U32 in part); what stays
  UNVERIFIED is in s.17.6.
- (s.18) P39 to P59, U35 to U37 and C91 to C100: the 3e design, s.18.12. (s.19) P62 to P81, U38 to U41 and C101
  to C108: the 3f design, s.19.16. P60 in s.18.14 (the research); P61 in
  s.18.17 (3e-3: newPositionP95ExitCost by a local copy, as C2 refuses positionExitBudget in app/).
- P7, exact amounts (s.11's residual risk): the rounding replay of real trades runs in the scratchpad only, with
  counts and the largest difference recorded; committed fixtures carry scaled or synthetic amounts. Stricter than
  the research note's "exact amounts in math fixtures only".
- P8, part 2: the run loop, the exit loop, the process entry and the Phase 3 commands get their own design after R5
  (ENGINE_DESIGN places them in Phase 3; D22); part 1 leaves them every condition in s.6.
- C15 (carried): a second clock provider cannot be built under D3 (one free provider); the owner is told plainly
  in STATUS and the Phase 7 guide.
- C36 (carried): the guard-hook fixes, due before the first run of part 2's process entry or Phase 4's local paper
  run, whichever comes first, with the owner's approval prompts.
- The 3d permission prompt: adding the `safety` bounds to config/caps.ts adds limits and loosens none; the owner
  sees the prompt and its one-line explanation first. (s.17) The exact diff and the line: s.17.5 (step 3d-1).

Owner questions: none for part 1. Nothing here loosens a rule.

To ask before Phase 4's rug exits write the first creator ban (not now): should a creator ban survive a restart,
kept as a keyed fingerprint that cannot be turned back into the address (D13 stays: no address is stored)?
Recommended: yes. Until answered, nothing writes a creator ban.

For the owner to know (no decision):
- Crowd flow sees full detail for only about half of FOMO trades (the pump.fun family: s.1), so the signal leans
  toward those tokens.
- After the very first start, crowd flow waits at least 2 hours while the bot learns FOMO's normal activity.
- A token passing the static checks is not safe: every pump.fun coin passes them by construction.
- The data server sees which holder wallet the bot simulates (as before, review AD).
- (s.16) Paper now counts the real PumpSwap fee (0.30% to 1.20% on bigger pools), not always the highest 1.25%: paper
  results on big pools look a little better than under the old rule, still never better than a real trade. Pools not
  made by pump.fun's own migration are refused.
- A server that stays behind can still halt the bot in about 10 minutes (C15); only you can lift that halt.

## 13. What changed on 2026-12-03 (for the reviewers)

1. The "Pending (2026-11-30)" block is taken in and removed.
2. U15, U18, U19, U24 and U25 settled; U20 to U23 and U27 narrowed; U28 designed around; U29 added (s.12).
3. The stream subscribes FOMO's marker; the signer fallback and its trade filter are gone (s.5.1).
4. Events and instructions keyed by (program id, discriminator); `40c6cde8260871e2` never used; DFlow and CPMM frames
   decode nothing (s.5.2).
5. The prefix rule for pump accounts (150, 166, 206-byte curves; Global 1,096 or 1,104), 'newer' fails closed;
   event payloads decoded by their prefix with `newer` counted (s.3, s.5.2, s.5.4).
6. Fees and reserves rewritten (s.5.10): the live FeeConfig, the block 0 tax, custom-pair and pool creator fees
   refused, PumpSwap at its highest rate, effective reserves with `virtual_quote_reserves` 0.
7. Holders: the two-query form for Token-2022, `holders-size-unsupported` removed, a no-dataSize query form in 3a
   (s.5.6).
8. The probe: `sell_v3`, one `sell_v2` on 6094, fee recipients read live, never a protocol account as payer,
   attribution by the first `failed` line, `venue-disabled` and `curve-complete` outcomes (s.5.7).
9. Health: baselines learned, none seeded from phase 0; FOMO_SIGNAL reasons changed (`rate-low`, no
   `anchor-unreadable`); `baselineReady` and `auditAgeMs` in the snapshot; the deploy-slot check moved into the vet
   at P1, Token-2022 included; VENUE_CHANGED clears after a self-test (s.5.3, s.5.4, s.5.5; changed by s.21.4).
10. v1: no 'v1' code; the decode audit left out by choice, its v1 rules recorded (s.5.2).
11. CPMM's facts recorded for later; CPMM still unsupported (s.2.2).
12. The fixture method replaced by the researcher's (synthetic keys on the curve, re-derived PDAs, the verify step);
    exact amounts kept out of git (P7) (s.7).
13. Step 8 fit: the real `PoolReader` (app/pool-reader.ts) with a 6 s bound; `entryVerdictOf` for app/entry-step.ts;
    `SafetyVerdict` renamed `VetVerdict`; T1's creator is the per-boot tag; migration 4 (2 and 3 exist); no new
    DecisionKind (a vet's record is its row); C32 met by 8b; `assertNoAddress` built on 8b's `addressLike` (s.3,
    s.5.5, s.5.9, s.5.10).
14. The budget's P1 reserve and `classifyFailure` by priority ('UNCOUNTED' for P3, P4); PROVIDER_BLOCKED and CLUSTER
    from the client's state (s.5.4, s.5.11).
15. Conditions C37 to C54 added from ENGINE_DESIGN and the storage reviews it carries; C15, C20, C21, C24, C32, C34
    and C35 updated (s.6).
16. The split: ten sub-steps (3a to 3j), five reviews, money path marked; 3j (the runtime brand and the brand
    rule's gaps) added; part 2 named (s.2.2, s.11).
17. The log parser moved from fomo/logs.ts to ingest/logs.ts so the probe can attribute failures; rule A2 follows;
    rules A9 and A10 added; A4 and A5 widened (s.10).
18. The vet's in-memory creator blocklist removed: bans are T1's and Phase 3 writes none (s.5.5, s.5.9).
19. Health-loop alerts from the storage reviews (C52) and the P3 tally in /status (s.3, s.5.4).

## 14. As built in step 3a (2026-12-06; UNREVIEWED, to review R1 with 3b)

Tests first, in three commits (a5fe721, 42123ec, d007c52): chain/limits.ts, budget.ts, decode.ts, rpc.ts, client.ts,
time.ts and risk/blocks.ts, as s.3, s.5.6 and s.5.11 say, with these differences for the reviewers:
1. The P1 reserve (s.5.11): the proposed values exactly (getMultipleAccounts 6, simulateTransaction 2,
   getProgramAccounts 4, the rest 0; totalP1Reserve 12, inFlightP1Reserve 1, dataP1ReserveBytes 8,388,608). Two
   things s.5.11 does not say: the stream is over its share once it reaches into the P1 bytes (so the stream sheds
   before a vet's reads are refused for data); and a tightening (tests only) keeps both reserves within their cap
   together (a TypeError otherwise), so the tests that tighten the data or total cap to test P0 now give P1 0. A cap
   learned below both reserves leaves P2 to P4 nothing and P1 what is left beside P0 (the P1 reserve is not stored
   per method, it is subtracted from what is learned). Existing tests that meant "not P0" now use P1 (the 80% rule,
   the retry time of a full window, the client's priority test: P2 now reads 6 of getMultipleAccounts's 20, not 12).
2. 'lines' (C29): only decodeTransaction and decodeSimulation return it, and only when the answer is otherwise
   whole (with anything else wrong it stays 'shape', so a broken answer still counts for RPC_ERRORS at P0 to P2);
   the lines of an over-long list are never read. The logs notification keeps 'shape' (the stream counts it as
   malformed; 3b's ingest decides more).
3. classifyFailure (C6, C49) checks in this order: our bug ('BUG' at any priority), then P3 and P4 ('UNCOUNTED'),
   then 'TOKEN' (simulateTransaction or getTransaction with 'lines'; getProgramAccounts 'too-large' with feature
   `safety`), then FAILURE_RULES. A failure kind or a call it does not know is a TypeError. It lives in
   chain/client.ts next to FAILURE_RULES; nothing calls it yet (the counting client is 3h's).
4. `judged` (C2): true when the answer had a context slot and the feed knew a slot when it was checked; a bare
   finalized slot (chainTime's first read) is judged when the feed knew one; the cluster check, fees, rent, a
   transaction and a block height without context are never judged.
5. 'ahead-of-feed' (C16): a finalized slot above the feed's slot, checked after 'lagging', before the block time is
   asked (nothing more is sent); at the feed's slot it is a reading. The client's own 150-slot ahead margin still
   applies to every other read.
6. The extended accounts query (s.5.6): a second interface (`ExtendedAccountsQuery`, `ProgramQuery` now their union;
   the old one is `SizedQuery`), accepted only as {program: Token-2022, minBytes: 166, slice 0..72, memcmp: [the
   32-byte mint at 0, [2] at 165]} in that order, frozen and copied; on the wire its two memcmps are the filters. The
   decoder takes each account of at least 166 bytes owned by Token-2022 whose slice holds the mint; the [2] at 165
   lies outside the slice and is the node's to apply (s.5.6's sum check catches a node that ignores it).
   TOKEN_2022_PROGRAM is in chain/rpc.ts and the fixture scan's allowlist (a reviewed change).
7. CLUSTER (C7): the breaker name in risk/blocks.ts, scope all, entries only (exits never pass through
   entryBlocks; approveExit takes no breaker state). The health rule that opens it from the client's state is 3h's.

Planted bugs: 50, 49 caught. The one survivor is equivalent: `judged` of the bare finalized slot (the run with
`tip` false) is read by nobody, since only chainTime makes that run and it returns a ChainTimeReading built from the
slot alone. Checks: typecheck, lockfile, 2,402 of 2,402 with the coverage gate (99.75% lines). The root checks
(pytest, ruff, mypy, the guard-hook tests) were started and stopped by the owner's request before they reported; no
Python file changed in 3a: run them at the start of the next session. Run on 2026-12-06 at the start of 3b: all pass
(s.15).

## 15. As built in step 3b (2026-12-07; UNREVIEWED, to review R1 with 3a)

U27 was closed first (VERIFIED_FACTS s.11, s.5.2 above). Tests first, as s.11 lists them, then the code: chain/ws.ts
and events.ts (C23, C24), core/redact.ts `assertNoAddress` (C22), core/tags.ts, ingest/logs.ts (C26, C28),
venues/programs.ts, and rules A1 to A9 (tests/architecture/). No new dependency. Differences for the reviewers:
1. The share recycle (C23). A run is the messages one socket charges over the share, from the first (the one that
   sheds the logs) with none under the share between. When a message of the run comes 60 s after its first, the
   stream ends the socket as a failure and sends `chain-ws-share-recycle`, logs or not, at most once in 5 minutes
   (timed from the last share recycle, across sockets); `stats().shareRecycles` counts them. A message under the
   share, a new socket and a share recycle each end the run. The run is read at messages only: a socket that falls
   silent is the stall rule's (5 s). What it does (corrected after R1, security 6): it clears what a new socket does
   not carry over, above all a logs subscription whose end the node never confirmed (C24). It does not stop a node
   that floods every socket: with one recycle in 5 minutes such a node keeps the stream over its share almost all the
   time. That fails closed (P0 keeps its room, P1 to P4 starve, every vet is refused); 3h alerts on repeats (C56). One test was corrected while building: "under the share never" timed its second
   run from the under-share message while the four other tests, and s.6 ("60 s after a shed"), time it from the first
   over-share message; it now expects the recycle at that message + 60 s (one second later than it said).
2. C24 (review AF) is tested in `stats()` only, as s.6 assigns it: an ack for an address whose end the node never
   confirmed is refused, so `logs.live` stays below the number asked and that subscription's notes are counted late;
   a recycle (3h's, or the share recycle) maps both again. The `logs-missing` alert and recycle are 3h's.
3. `assertNoAddress(value, allow, what)` takes a third argument: a fixed label of the caller (lower case, at most 64
   characters, never address-like), which the AddressError names with the problem ('address', 'not-plain',
   'too-large'), never the text. ADDRESS_SCAN_RULES: 16 containers deep, 8,192 values and keys in all (each counted
   every time it is reached), at most 4 allowed addresses, each a canonical 32-byte address; an allowed address is
   never accepted as a key. Plain data only: Array's or Object's prototype or none, own data properties (a getter is
   refused), hidden ones scanned too, no symbol keys, no holes; a bigint's decimal digits are scanned. Written limit:
   a Proxy passes for the object it wraps (pure code cannot tell one); the storage codec, which refuses proxies, is
   the lock at the write.
4. core/tags.ts holds types only (Tag, TagDomain, Tagger), and a test pins that it exports nothing at run time. s.3's
   construction is checked in the test file (22 characters, T1's isIdText, never address-like, never a hex run);
   app/tags.ts is 3g's.
5. ingest/logs.ts, `parseLogs(lines)`, as s.5.2 with: a Frame also counts its odd data lines (`oddData`: zero parts,
   an empty part or several parts; never an event); `topIndex` is the frame's position among the `invoke [1]` lines,
   not the instruction index; parsing stops at the first break (a broken note is read for nothing); a Custom code is
   read only in canonical form (`0x0`, or no leading zero, at most 8 hex digits); more than MAX_LOG_LINES lines, a
   hole or a value decode.ts did not make is a TypeError. Raw lines in a failed note are counted as unknown lines; what
   the probe makes of them is 3f's decision.
6. venues/programs.ts lists the program ids the parser names (pump, PumpSwap, pump fees, SPL Token, Token-2022,
   System, ATA, Jupiter v6), each from VERIFIED_FACTS; Token-2022's id also stays in chain/rpc.ts (3a's holder query).
7. The rules, as s.10 with:
   - A1: the existing allow-case tests that used ingest/x.ts for process.env, setTimeout and Temporal now use
     ops/x.ts (ingest/ is pure now).
   - A2 also refuses a dynamic import of chain/decode.ts outside chain/, `export *` and `export * as` from it, and the
     name `untrustedText` anywhere but decode.ts and ingest/logs.ts's named import, which must keep its name and is
     only ever the callee of a direct call.
   - A3 is a typed rule on the `simulate` member of chain/client.ts's ReadClient: every reference to it is the callee
     of a direct call in safety/probe.ts. Outside chain/ it also refuses any member named `simulate` used otherwise
     (a look-alike interface), `['simulate']` and computed keys on a client, destructuring it (rests and computed
     keys too), the text 'simulate' outside types, a shorthand `simulate`, and a client handed to a slot whose
     `simulate` is another. A tripwire like the other typed rules: Reflect with a computed key or a Proxy could still
     reach it. On today's src/ it checks 3 clients and finds no call.
   - A4: "the process entry" is cli/.
   - A6: the hex scan is case-insensitive and unbounded (any run of 64 or more), with five allowed sha256 values, each
     with its reason (the BIP39 list, VERSION_TABLE_SQL, SCHEMA_V1, PINNED_V2, PINNED_V3). The address allowlist holds
     the programs of item 6 and FOMO's three addresses; the ProgramData PDAs, Global, the FeeConfigs, GlobalConfig,
     Metaplex and s.7's mints come with the sub-step that first writes them (3c to 3g), each a reviewed change.
   - A7 also refuses a module symbol whose exports make a time guard or a guarded clock; a type predicate that only
     narrows a value already typed as one is allowed.
   - A9 fails closed: each repo's own tables are an empty list until migration 4 names them (3i), so any insert or
     delete in repo-safety.ts or repo-flow.ts is refused now.

Planted bugs: 52, 42 caught. Of the 10 survivors, one was the runner's no-op control. Four got tests: a `consumed` line
with a leading zero is an unknown line; an Array subclass (whose toJSON could write an address) or an array without a
prototype is 'not-plain'; an array longer than the budget is 'too-large' before its names are listed, a sparse one
too; a run is one socket's (a socket that ends 40 s into a run leaves the next none). Four were checks that only
repeated another, now removed: the return's length check before decoding (base64Strict checks the size first), the
copy of each payload (base64Strict's array is already new), the scan's explicit getter check (an accessor has no
value and reads as undefined, never plain), and the run's reset at a share recycle (the socket's later messages are
dropped, and the next socket's connect() resets the run). One kept with its reason written in ws.ts: the generation
and state check before a share recycle repeats the message handler's, except after a shed whose send was refused,
which cannot meet `due` (a shed comes at a run's first message). Re-run 6 of 6 (the four tests' mutants, and the
removed checks' replacements: the strict decode's bound, a getter read).

Checks: typecheck, lockfile, 2,459 of 2,459 with the coverage gate (99.74% lines); the root checks pass (pytest
1,880 passed and 185 skipped, ruff, mypy, the guard-hook tests 47 of 47; no Python file changed in 3b).

### 15.1 The R1 fixes (2026-12-07; UNREVIEWED, to the R1 re-check)

Review R1 (d8f50d4..e68a39c, REVIEWS.md): both reviewers APPROVED WITH NOTES. Each fix below came with its tests
first (each seen failing before the code), then a planted-bug run. No new dependency.
1. Risk 1 (MEDIUM; 51cf7d6): a broken note yields no frame and no failure, only its counts (ingest/logs.ts). Before,
   a failure attributed before a caller's end with another id, or frames with payloads before a skipped depth, still
   came out of a note the parser had called broken: 3f could have read such a failure as a honeypot, 3g decoded its
   legs. Planted bugs 4 of 4.
2. Security 1 (core/redact.ts): an array's only names are its canonical indexes below its length and `length`. One
   hole beside one extra key kept the count of names at length + 1, so the count alone passed it and the extra key's
   name was never scanned (its value was). Now any other name is 'not-plain', whatever it is: an address, a word,
   '01', '1.0', '-0', '+1', ' 1', '4294967295' (not an index), 'NaN'. The count stays for a hole alone.
3. Security 2 (tests/architecture, core/runtime-check.ts's comment, THREAT_MODEL): node:cluster, node:worker_threads,
   node:child_process and node:inspector join node:module, node:repl and node:vm in no folder at runtime, the network
   files included (worker_threads, child_process and inspector were allowed in the three network files, cluster in
   every folder that is not pure). process.execve and process.dlopen join binding and _linkedBinding in the process
   rule: never a member of process, never imported by name from node:process. Canaries for each, with and without
   `node:`, by name, namespace, default, dynamically and re-exported; types still pass.
4. Security 3 (A2): chain/decode.ts is imported as a namespace, a default or dynamically nowhere, chain/ included
   (chain/ could take the module whole and hand the reader on). Today's chain/ imports it by name only (client.ts,
   ws.ts). Canaries in chain/, a mixed-case path among them; a type-only namespace import still passes.
5. Security 6 (chain/ws.ts's header, s.15 item 1): the overclaim corrected. The share recycle clears what a new
   socket does not carry over (a logs subscription whose end was never confirmed, C24); it does not stop a node that
   floods every socket, which keeps the stream over its share almost all the time. That fails closed (P0 keeps its
   room, P1 to P4 starve, every vet is refused). 3h alerts on 2 or more share recycles in 15 minutes: merged into C56.
6. Security 7 (ingest/logs.ts, core/encode.ts): only a `Program data:` line of one part is decoded. The parts of any
   other line (several parts, an event being one) are checked as canonical padded base64 by the new
   `base64Canonical` (no decode, nothing kept) and dropped, so the line is odd data or breaks the note as before. A
   property test (20,000 runs) holds `base64Canonical(t)` equal to `base64Strict(t, t.length) !== null` over valid
   encodings, one-character changes and random text; the result of every line is unchanged. Measured on one note with
   a 256 KiB line of spaces (a scratch script, Node 26.13.0, not a test): the old parts took about 97 ms and 60 MiB
   of heap for that line; parseLogs now takes about 14 ms with no measurable growth (0.1 MiB). A stream note is at
   most 65,536 characters (STREAM_RULES.maxMessageChars), so about a quarter of that there.
7. Security 4 and 5 are conditions: C60 (A3 cannot see a client erased to a wider type: before 3f, its first
   caller) and C61 (the scan sees base58 only: the limit written in s.5.9; `assertNoSecrets` at every Phase 3 write,
   3i; a 3g property test that no payload, in any encoding, reaches a write).

Planted bugs: 35 (23 in redact.ts, encode.ts and logs.ts; 12 in the architecture rules), 34 caught. The survivor is
equivalent, its reason written in redact.ts: `Number(name) > length` for `>=` lets a name equal to the length pass,
which no real array can hold as its own (defining it raises the length); a proxy could report one, but its value is
still scanned and its name is a short number, never address-like.

Checks: typecheck, lockfile, 2,466 of 2,466 with the coverage gate (99.74% lines); the root checks pass (pytest
1,880 passed and 185 skipped, ruff, mypy, the guard-hook tests; no Python file changed).

### 15.2 The R1 re-check and its fixes (2026-12-07; UNREVIEWED, to review R2 with 3c and 3d)

The R1 re-check (e68a39c..65da4f6; fresh agents, REVIEWS.md): both APPROVED WITH NOTES, so review R1 is closed. The
risk-guardian's three notes (all LOW) are conditions C62 (3f: a broken simulation note is `inconclusive`), C63 (3g:
`broken` read first, counted for DECODE) and C64 (3i: an `assertNoSecrets` refusal acts as a refused scan). The
security-auditor's two notes (both LOW) are fixed at once, tests first (each canary seen failing first):
1. Security 1, the doors still open, in tests/architecture and core/runtime-check.ts:
   - Node built-ins come from an allowlist in every folder, the network files and core/clock.ts included: node:crypto,
     fs, path, process, sqlite and util (pure folders allow less; node:sqlite stays storage/sqlite.ts's alone). Any
     other at runtime is refused, whatever the form (named, namespace, default, dynamic, re-exported), so node:ffi
     (native code), node:test (runs a file in this process), node:v8 (a heap snapshot holds every secret), node:wasi,
     node:os, node:events and node:zlib are refused until a reviewed change adds one. Types are fine; an inline `type`
     specifier is not a type-only import (type stripping keeps `import {} from ...`, which loads the module), a canary
     says so. The two exceptions first drafted (a network file's own network modules, node:perf_hooks in
     core/clock.ts) were dropped as dead: the network files import no Node module and sit in pure folders, and
     core/clock.ts imports none; stricter, and a future need is a reviewed change.
   - process._debugProcess, _debugEnd, kill, _kill, report and loadEnvFile are banned like binding and execve: as a
     member of process, and as a named import from node:process.
   - `--disable-sigusr1` is allowed and required at the start (a new refusal, 'debug-signal', after 'code-generation'
     and before 'node-version'); the process entry's start command gives it (ENGINE_DESIGN s.36's condition (a)). A
     control test, like the code-generation one: a child without the flag opens its debugger when this process calls
     `process._debugProcess(pid)`; under the bot's flags it does not and runs on to a clean exit. Skipped on Windows,
     where the attach does not go through SIGUSR1: whether the flag stops it there is unproven (the owner's PC; the
     VPS is Linux). Only a process allowed to signal the bot (its own user, or root) could use this door at all.
   - runtime-check.ts's comment and THREAT_MODEL no longer say the bans alone close these doors: they are a tripwire
     on the source, not a lock at run time.
2. Security 2, A2's definer: in chain/decode.ts `untrustedText` appears only as its own declaration's name, and the
   module-private `TEXTS` map only in its declaration, as `TEXTS.set(...)` in `untrusted` and as `TEXTS.get(...)` in
   `untrustedText`. Canaries: the reader handed out by another name, as a default, renamed in an export, in an object,
   wrapped, or as text; a second reader of the map, the map handed out, `TEXTS['get']`, and a `set` that could forge a
   line. The real decode.ts passes.
3. Planted bugs: 30, 28 caught (23 on the rules, 21 caught; 7 on runtime-check.ts, all caught). The two survivors,
   both in decodeTextsUse, were dealt with on 2026-12-08: without `isDirectCallee(p)` a `TEXTS.get` taken as a value
   inside untrustedText passed, so a canary now hands it out there (`kept.push(TEXTS.get)`); `p.expression !== id`
   only repeated the caller's `isPropertyName` (a member named TEXTS never reaches decodeTextsUse), so it is removed,
   with a comment. Removing it left the caller's `isPropertyName` as the one guard for member names, and a new
   planted bug showed nothing held it (without it a member named TEXTS was flagged): a passing case now has one
   (`names.TEXTS`). Re-run 3 of 3 (the two above and decodeTextsUse without its owner check).
   Checks after them (2026-12-08): typecheck, lockfile, 2,471 of 2,471 with the coverage gate (99.74% lines); root
   pytest (1,880 passed, 185 skipped), ruff, mypy, the guard-hook tests 47 of 47.

## 16. The 3c design update after VERIFIED_FACTS s.13 (2026-12-08; UNREVIEWED, to review R2)

Architect, 2026-12-08. Design only, no code. Facts used: VERIFIED_FACTS s.13 and `docs/research/phase3c-venues.md`
([p3c]); where s.13 and s.11 differ, s.13 wins. Code read for it: venues/math.ts, execution/paper-model.ts (PoolRead,
PoolReader, checkedRead, swapOn, curveAfter, exactOut, fillQuote, the shadow's doubling), execution/paper-exec.ts,
portfolio/shadow.ts, core/units.ts, risk/plan.ts, risk/recheck.ts, execution/planner.ts, app/entry-step.ts,
app/exit-step.ts, app/shadow-step.ts, app/decisions.ts. s.3, s.5.10, s.6, s.8, s.11 and s.12 are edited to match,
each edit marked "(s.16)". Where this section and s.5.10 differ, this section wins.

What changes, in one paragraph: the venue math becomes the chain's exact rules (four functions), and the fee reaches
it as parts (lp, protocol with any block 0 tax, creator), never as one total. A pool read carries a short list of
candidate fee sets. The chain's own set is always among them, and the fill takes the worst one. The plan and T1 keep
one total. PumpSwap pools are read with their signed `virtual_quote_reserves`. The fee tier comes from the live mint
supply. Only canonical pools are read. No limit in config/caps.ts or config/risk.yaml changes, and no paper floor
in HARD_CAPS changes.

### 16.1 The math fixes (3c-1: reviewed step 8 code, first and separate)

The two findings (s.13): (a) paper-model.ts prices a PumpSwap sell with the fee taken from the input; the chain takes
it from the output (bot-favourable on 61 of 73 sells, up to 1.43 bps live, 11 bps at 10% of the reserve in a sweep).
(b) `curveSell` rounds one ceiling over the summed rate; the chain rounds each part on its own (1 lamport
bot-favourable on 12 of 24). Also, `curveBuy` and `cpAmountOut` exact-in give more than the chain on budgets of at
most 12,160 lamports (curve) and below 16,880 to 333,000 base units (PumpSwap). `cpAmountIn` is 1 to 2 units below
the chain's debit on small amounts. 3c-1 fixes all of them before any decoder uses the math. No paper trade has run,
so no stored result changes.

**The rules as functions (venues/math.ts).** D = 10,000. Each part is rounded up on its own. Every function checks its
inputs (reserves positive u64, amounts u64, each part a whole number of bps, the parts' total at most 9,999) and
throws AmountError otherwise, as math.ts does today.

```ts
// venues/math.ts (3c-1). FeeTier becomes FeeParts plus its threshold.
interface FeeParts { readonly lpBps: Bps; readonly protocolBps: Bps /* block 0 tax included, one ceiling */;
  readonly creatorBps: Bps }
interface SellResult { readonly gross: bigint; readonly fee: bigint; readonly net: bigint }  // net = gross - fee
interface BuyResult { readonly out: bigint; readonly fee: bigint; readonly spent: bigint }   // spent: the venue's debit, <= budget
function partFees(amount: bigint, f: FeeParts): bigint;   // ceil(a x lp / D) + ceil(a x protocol / D) + ceil(a x creator / D)

// pump.fun curve (lpBps must be 0: the chain's lp rounding on a curve is unverified, AmountError otherwise)
function curveSellExact(s: CurveState, tokensIn: TokenUnits, f: FeeParts): SellResult;
//   gross = floor(t x vq / (vt + t)); fee = min(gross, partFees(gross, f))
function curveBuyExactQuoteIn(s: CurveState, budget: Lamports, f: FeeParts): BuyResult;
//   budget 0: all 0. net = floor((budget - 1) x D / (D + protocol + creator)); fee = partFees(net, f);
//   c = budget - fee; out = c <= 1 ? 0 : min(realToken, floor((c - 1) x vt / (vq + c - 1))); spent = budget

// PumpSwap (Q = the effective quote reserve, base = the base vault)
function swapSellExact(q: bigint, base: bigint, baseIn: bigint, f: FeeParts): SellResult;
//   gross = floor(Q x b / (base + b)); fee = min(gross, partFees(gross, f))         (fee on the OUTPUT)
function swapBuyExactQuoteIn(q: bigint, base: bigint, budget: bigint, f: FeeParts): BuyResult;
//   net0 = floor(budget x D / (D + lp + protocol + creator)); fee = partFees(net0, f);
//   net = net0 - max(0, net0 + fee - budget); out = net <= 1 ? 0 : floor(base x (net - 1) / (Q + net - 1));
//   spent = net + fee

// kept: curveState, CurveCompleteError, minOut, totalFeeBps, selectFeeTier, marketCapLamports (they agree with the
// SDK on 132 of 132). Removed: cpAmountOut, cpAmountIn, impactBpsCeil, curveBuy, curveSell (no caller after 3c-1).
```

`fee = min(gross, ...)` on a sell: the chain cannot pay out less than 0. For a sale so small that the ceilings pass
its gross, paper gives net 0 (the tokens are gone, nothing comes back). That is worse than the chain's likely error,
which keeps the tokens. Exact-out buys are not built: nothing calls `cpAmountIn` today, and its rounding is
bot-favourable on small amounts. Its first caller (a live builder using `buy_v3` or PumpSwap `buy`) writes the exact
function and its reference first (C69).

**Per-part fees: candidate sets, not a bound on one total.** The decision is to carry the parts, as a list of
candidate sets, through PoolRead and checkedRead. The plan and T1 keep one total. Reasons:
1. The rules are not monotone in a part on exact-in buys. Raising a part can lower the summed ceilings by 1, because
   the net it is taken on falls by 1. Worked example: budget 5,065 lamports on a curve; at 0/95/30, net = 5,001,
   fees 48 + 16 = 64, the curve gets 5,001; at 0/96/30, net = 5,000, fees 48 + 15 = 63, the curve gets 5,002 (one
   lamport more, about 35,700 more tokens on a fresh curve). So "a set at least as high, part by part" is not
   provably never better on every amount, and neither is "the highest total". This kills the s.5.10 rule (the
   highest rate in the table) as a proof, though not as a practice.
2. One total plus a slack (sum of ceilings <= ceiling of the sum + 2) is provable for sells. For exact-in buys it
   needs a slack argued rule by rule, it is never exact, and it still needs the parts to know which total the chain
   uses. Rejected: harder to prove, and less exact.
3. The minimum over a list that contains the chain's own set is never better than the chain, by definition. The
   list is short: one set almost always (s.16.3), two near a tier threshold, the whole table only for a large trade.
   The proof is two lines (below).
4. The plan keeps one total (`feeBps`). Putting parts in OrderPlan would change the plan hash, its stored text
   (storage/plan-text.ts), the approval and T1's re-check, all reviewed. T1's check needs no parts: it compares the
   plan's fee with risk's own quote of the same read ('fee-config-mismatch'). Both are one number from one read:
   `quoteFeeBps(read)` = the highest total among `read.fees.near`. The fill re-reads and prices on the read's parts.
   It never builds parts from the plan's total.

**The fill (execution/paper-model.ts), in order:**
1. Candidates: `read.fees.near`. On PumpSwap, when the trade is large (100 x (overlay quoteAdded + quoteRemoved + the
   trade's quote) > the read's effective quote, i.e. over 1%), use `read.fees.all`. The trade's quote is the budget
   for a buy, and for a sell the gross on the 1x reserves after the overlay (it does not depend on the fee). On a
   curve, near = all.
2. Reserves: the read moved by the overlay, as today, and halved in the shadow. PumpSwap prices on `effectiveQuote`
   (Q) and `tokenReserve`. The curve prices on `curve` (virtual), with `realToken` as the cap.
3. Price every candidate with the exact function. Take the worst: the fewest tokens for a buy, the least net for a
   sell. On a tie, take the larger fee.
4. Payout cap: a sell whose gross passes `quoteReserve` after the overlay (halved in the shadow) gives no fill
   ('bad-reserves'). For PumpSwap that is the docs' rule ("the sell side may only pay out of vault - protocol_fees -
   creator_fees", [p3c] s.4; not replayed). On a curve it is the real SOL reserve (unverified, and pessimistic either
   way: point P19).
5. The plan's fee: excess = max(0, plan.feeBps - the highest total among the candidates used). The output loses it
   as a haircut, out' = floor(out x (D - excess) / D), instead of being priced at a higher fee (reason 1 above: a
   higher fee is not provably lower; a haircut is). For a sell, net' and venueFee = gross - net'. For a buy, fewer
   tokens.
6. Competition, as today: floor(out' x (D - competitionBps) / D).
7. venueFee: a buy's is budget - net (curve: the part fees; PumpSwap: the part fees plus any unspent remainder,
   which paper charges because the fill spends the plan's whole `inAmount`). A sell's is gross - net'. The overlay is
   unchanged (ENGINE s.4 "Own impact": a buy adds in - venueFee, a sell removes its output before the competition share + venueFee: C85, s.24.17). One known
   pessimism stays: PumpSwap's lp fee stays in the pool on chain, while the overlay removes it.
8. The 2x shadow (k = 2): every part of every candidate doubled, reserves halved, the excess haircut
   min(9,999, 2 x excess), competition doubled. Then the result is **held to the 1x result on the same read and
   overlay**: out the lower, venueFee the higher. A 1x no-fill is a shadow no-fill. Doubling per part (not the total)
   keeps each part at least its 1x value. The hold makes "never better than 1x" true on every amount by
   construction, whatever the non-monotone unit does (clampShadow in portfolio/shadow.ts still holds every stored
   fill as before).
9. checkedRead refuses ('bad-read') a read with any candidate total above 4,999 bps (FEE_RULES.maxReadFeeBps), so a
   doubled part never needs a cap (the highest live total is 225 bps on a curve in its creation slot, 325 bps in
   theory on a pool). The plan's fee keeps its 9,999 bound.

`exactOut(side, amount, read, overlay)` (the engine's quote for the plan) loses its fee argument. It applies steps
1 to 4 at k = 1 with no excess and no competition, so the plan's expected output and its 1x fill price the same way.

**Every caller:**

| Caller | Today | After 3c-1 |
|---|---|---|
| venues/math.ts | one fee per call | FeeParts; the four exact functions; five functions removed |
| execution/paper-model.ts | `PoolRead.feeBps {buy, sell}`; readFee; swapOn on cpAmountOut / curveBuy / curveSell; fee = min(9,999, k x max(plan, read)) | `PoolRead.fees {near, all}`, `effectiveQuote`; checkedRead checks the lists; swapOn on the candidates; steps 1 to 9 above; `quoteFeeBps(read)` exported |
| PoolReader | `read(pool, venue, minSlot, priority)` | `read(want: ReadTarget, minSlot, priority)`: the reader gets the mint (s.16.3) |
| execution/paper-exec.ts | read by pool and venue | read by the plan's venue, pool and mint; fillQuote call unchanged |
| app/entry-step.ts, app/exit-step.ts | `feeBps = read.feeBps.buy / .sell`; exactOut with it | quote fee = `quoteFeeBps(read)`; exactOut without a fee; `poolRealSolReserve = read.quoteReserve` (stricter on PumpSwap: s.16.3) |
| app/shadow-step.ts | atP3 wrapper over the old signature | the same wrapper over `read(want, ...)` |
| risk/recheck.ts, risk/approve.ts, execution/planner.ts, app/decisions.ts, storage/plan-text.ts | one total | unchanged |
| portfolio/shadow.ts | clampShadow, shadowTrade | unchanged |
| tests | fake readers, math and paper-model unit and property tests, entry and exit step tests | rewritten to the new shapes; the reference of s.13 (below) |
| docs | ENGINE_DESIGN s.4 "Price", "Own impact", "2x shadow"; TEST_PLAN s.4 row 8, s.9 | rewritten in the same change (C66) |

**Invariant 8 on every amount, and how it is shown.** Claim: a 1x fill (and the engine's quote) never gives more
out, or a lower fee, than the chain would on the same reserves and fee config. Proof:
1. Each exact function equals the chain's rule: (a) a test-only reference, tests/reference/venue-chain.ts, written
   by the test-engineer from VERIFIED_FACTS s.13's text alone, importing nothing from src/ (a test rule, with a
   canary); (b) property tests (fast-check, 1,000 cases in CI, 10,000 nightly) with every field equal to the
   reference. Reserves come from 1 to 2^64 - 1 and from 1 to 1,000; parts from the live sets and random parts with
   any part 0; amounts are biased to 0 to 400,000 (every crossover of s.13) and also span the full u64 range;
   (c) exhaustively, every amount from 0 to 50,000 for each live set (0/95/30, 0/195/30, 2/93/30, 20/5/95,
   20/5/30, 20/5/5, 25/5/0) on a fresh, a mid and a late curve and on a small and a large pool; (d) the
   researcher's saved replays (73 PumpSwap sells, 31 exact-in buys, 24 curve sells, 20 curve exact-in buys) re-run
   on the new math.ts in the scratchpad: equal on every one, counts recorded (C65; P7: no amount in git).
2. The chain's set is among the candidates: by s.16.3's selection rules (the band, the large-trade rule, the
   variants), each with unit tests. A property test holds that, for a random market cap and any trade and overlay
   that move Q by at most 1%, the tier at the market cap before AND after the trade is in `near`.
3. The worst over the candidates is at most the value at the chain's set. The haircut, the payout cap and
   competition only lower it. A property test holds that every fill out is at most the reference at every candidate
   used, and every fee at least.
4. The shadow is held to the 1x on the same read (step 8). Property: every field of the shadow is at most as good,
   on all amounts.
Removed from invariant 8: "inverse exact" (cpAmountIn goes). Added: "equal to the reference of the chain's rules".

Planted-bug targets for 3c-1: the sell fee from the input; one ceiling over the sum; the "- 1" in either exact-in
rule; the excess adjustment in PumpSwap exact-in; floor and ceiling swapped in a gross; best of the candidates
instead of worst; the first candidate only; the 1% rule off by one or on the overlay-free Q; the haircut skipped or
its sign wrong; the shadow doubling the total; the shadow not held to 1x; the payout cap on net instead of gross, or
skipped in the shadow; checkedRead accepting an empty list, `near` not inside `all`, a total of 5,000, or a PumpSwap
read without `effectiveQuote`; the quote fee as the lowest total; the reference importing src/.

### 16.2 The decoders (3c-2)

Pure, in venues/: `pump-curve.ts` (BondingCurve, Global), `fee-config.ts` (FeeConfig, both programs), `pumpswap.ts`
(Pool, GlobalConfig), `spl.ts` (the base layouts of a mint and a token account, new; 3d's safety/mint.ts builds its
TLV parse on it) and `pda.ts`. Each takes the owner and the bytes and returns `Decoded<T>`. Borsh is strict: a bool
that is not 0 or 1 is null. A zero key reads as null where s.3 says so.

| Account | Owner, discriminator | Decodes | 'newer' | null |
|---|---|---|---|---|
| BondingCurve | pump.fun, `17b7f83760d8ac60` | 150 to 206 B: the longest of the 150, 166 and 206 B layouts that fits, when every byte past it is 0 | longer than 206 B (none seen) | shorter than 150 B; a non-zero byte past the layout used (151 to 165 B, 167 to 205 B: a part of a known field holds data) |
| Global | pump.fun, `a7e8e8b1c86c727f` | exactly 1,104 B; `initialized` 1 | longer than 1,104 B | shorter, 1,096 B included (point P17); `block0_tax_bps` above 10,000 |
| FeeConfig (curve, PumpSwap) | pump fees, `8f3492bbdb7b4c9b` | exactly 4,097 B; flat, the two Vecs (u32 count, 40 B a tier), exotic; every byte after the content 0 | longer than 4,097 B, or a non-zero byte after the content | shorter; a count whose items pass the end; more than 64 tiers in a Vec; a threshold above 2^64 - 1; a part above 10,000 |
| PumpSwap Pool | PumpSwap, `f19a6d0411b16dbc` | 287 to 301 B, every byte from 287 on 0 | longer than 301 B, or a non-zero byte from 287 on | shorter than 287 B |
| PumpSwap GlobalConfig | PumpSwap, `95089ccaa0fcb0d9` | exactly 949 B | longer | shorter |
| Mint (base layout, `spl.ts`) | SPL Token or Token-2022 | SPL exactly 82 B; Token-2022 82 B, or 166 B and more with byte 165 = 1 (Mint); `is_initialized` 1; supply at 36..44 | - (extensions are 3d's) | anything else; supply 0 |
| Token account (base layout, `spl.ts`) | SPL Token or Token-2022 | SPL exactly 165 B; Token-2022 165 B, or more with byte 165 = 2 (Account); mint 0..32, owner 32..64, amount 64..72, state 108 = 1 | - | anything else; state other than 1 (a frozen vault cannot trade) |

Why:
- The 151 B curve: byte 150 is the first byte of `post_complete_base_out`, not a field boundary. Read as 0, it is
  exactly what the docs' prefix rule gives for an absent field. Any non-zero byte in a part of a field cannot be read,
  so it is null. The same rule covers legacy lengths not yet seen (only 8 legacy curves were seen, all graduated).
  Past 206 B, nothing is known: 'newer', fail closed.
- Pool tails: 57 of 63 live pools are 300 or 301 B, the 13 or 14 extra bytes 0 on all. No public IDL has a field
  there. A zero tail means the same as no tail under the docs' rule (an absent field reads as 0). Data in it, or a
  pool longer than any seen, is a layout we do not know: 'newer' (VENUE_CHANGED at P0 or P1).
- Global exactly 1,104 B: a 1,096 B Global would read `block0_tax_bps` as 0, an optimistic default for a fee. There
  is one Global, and it is 1,104 B live, so no shorter length needs to decode.
- FeeConfig: its content is variable (Vecs), so the rule is about the bytes after the content, not the length.
  Thresholds are u128 on chain. Above u64 they could never be reached by a reserve-based market cap, but they are
  refused as malformed rather than guessed. The ordering rules (from 0, strictly increasing, totals below 100%) are
  fees.ts's (`fee-unexpected`). The stable Vec is decoded because exotic's offset follows it.
- `virtual_quote_reserves` is i128: 16 bytes little-endian, two's complement, a bigint from -2^127 to 2^127 - 1. The
  bound is applied where it is used (s.16.3), not in the decoder.
- Zero keys: the curve's `creator` and the pool's `coin_creator` read as null (C31; the curve's `tax_exempt_creator`
  is not decoded in 3c-2: s.16.3 adds the tax twin whoever trades). A zero
  curve `quote_mint` means SOL (null in the type). A zero pool `creator` is simply not canonical.
- `created_at_slot` 0 reads as null: no tax (BLOCK0_TAX.md; the 4 pre-upgrade 206 B curves).
- D13: the decoded `creator`, `coin_creator` and the holders' keys stay inside one call. PoolRead carries no
  person's address, and neither does the reader's key cache (s.16.3: pools, mints and vaults are program accounts).

`pda.ts` (pure; node:crypto `createHash` only, already allowed in venues/ by rule A1; no new dependency):
- `isOnCurve(key)`: decode the 32 bytes as an ed25519 point by the runtime's rule (3c-2, VERIFIED_FACTS s.14: the
  syscall uses curve25519-dalek): y little-endian with the sign bit cleared, reduced mod p; x^2 = (y^2 - 1) /
  (d y^2 + 1) mod p must be a square or 0, tested by the standard exponentiation. It uses bigint only, with constants
  p = 2^255 - 19 and d = -121665/121666 mod p. (This section first said "y >= p is not on the curve", RFC 8032's and
  web3.js's rule; the two differ on 26 encodings a sha256 output never lands on in practice, and a PDA must be the
  chain's.)
- `findPda(seeds, program)`: for bump 255 down to 1 (never 0: the runtime and the SDKs stop at 1, s.14), sha256(seeds
  || [bump] || program || "ProgramDerivedAddress"), and the first result off the curve. At most 15 seeds (16 with
  the bump, the chain's MAX_SEEDS) of at most 32 bytes (else TypeError).
- Named: `curvePda(mint)` = ["bonding-curve", mint] under pump.fun; `poolAuthorityPda(mint)` = ["pool-authority",
  mint] under pump.fun; `canonicalPoolPda(mint, quote)` = ["pool", u16 LE 0, pool-authority, mint, quote] under
  PumpSwap; `feeConfigPda(program)` = ["fee_config", program] under pump fees; `programDataPda(program)`.
- Test vectors, all from outside the code: pump Global, the mint authority, GlobalConfig and both FeeConfigs as
  recorded in VERIFIED_FACTS s.3 (the curve FeeConfig's bump is 253, so the loop must skip two on-curve candidates,
  and the test asserts both are on the curve; the PumpSwap FeeConfig's bump is 255); the six ProgramData (s.14)
  addresses; RFC 8032's test public keys (on the curve; s.7.2 and s.7.3 as Go quotes them, s.7.1 not reachable from
  the sandbox, s.14); and one public coin's curve PDA and canonical pool, recorded by the researcher with their live
  owner and discriminator (C67, s.14: Fartcoin's curve, whose canonical pool holds no account, and the pump docs'
  example coin's curve and live pool).

Planted-bug targets for 3c-2: each length at its edges (149, 150, 151 with 0 and with 1 at byte 150, 165, 166, 206,
207; 286, 287, 300, 301 with a zero and a non-zero tail, 302; 1,096, 1,104, 1,105; 948, 949, 950); the i128 read
unsigned, big-endian or as 8 bytes; a bool of 2; a zero key not null; a wrong owner or discriminator; a Vec count
of 2^32 - 1; the FeeConfig tail not checked; a mint of 83 B, a Token-2022 mint with byte 165 = 2; a vault with
state 2; and in pda.ts the bump order, bump 0 tried, the seed order, the marker string, the on-curve test inverted,
y >= p refused (the RFC rule instead of the runtime's, s.14).

### 16.3 s.5.10 rewritten: fees, reserves and the pool reader (3c-3: venues/fees.ts, ingest/pools.ts, app/pool-reader.ts)

**What is read.** `PoolReader.read(want, minSlot, priority)` takes the venue, pool and mint (point P16):
- Curve: one getMultipleAccounts of [curve, curve FeeConfig, Global]. Before any read, `want.pool` must equal
  `curvePda(want.mint)`, else 'wrong-mint' (a curve does not name its mint; the PDA binds it).
- PumpSwap: [pool, base vault, quote vault, base mint, PumpSwap FeeConfig, GlobalConfig], one context slot. The vault
  addresses come from the pool account itself. Whether they are associated token accounts is UNVERIFIED, so they are
  not derived. A pool's first read is the pool alone (same priority, same 6 s bound). Its immutable keys (base mint,
  quote mint, both vaults) go into a memory cache of at most 256 pools, and every full read re-checks them against the
  pool account in that read (a change: 'malformed', the entry dropped, the next read learns again). The cache holds
  program accounts only (D13) and is never stored. Point P20.
- All accounts at one context slot, so `feeConfigSlot` = the context slot, as before.

**pump.fun curve.**
- `quoteReserve` = the REAL SOL reserve (C38, unchanged): the cost rule's input and the sell's payout cap.
  `effectiveQuote` = null. `curve` = virtual quote, virtual token, real token, complete. `tokenReserve` = the real
  token reserve.
- A `quote_mint` other than the zero key: 'quote-not-sol'. Mayhem curves are read normally (users' trades on them
  follow the normal rules, s.13), and the vet rejects them (`mayhem`).
- Fee candidates (`near` = `all`): every distinct tier of the curve FeeConfig's four tables (flat, fee_tiers,
  stable, exotic; today all 0/95/30, so one set). Which table the chain picks for a curve is not needed: all are
  candidates. A non-zero curve `creator_fee_bps` adds a variant with it as the creator part (replace or not: both
  are candidates). When the context slot is at or below `createdAtSlot` (not null), every set gets a twin with
  `Global.block0TaxBps` (100 live) added to the protocol part, one ceiling (s.13). The reader cannot know which slot
  the fill lands in, so both are candidates. Any lp part other than 0: 'fee-unexpected' (the chain's lp rounding on a
  curve is unverified).

**PumpSwap.**
- Canonical only: `Pool.creator` = `poolAuthorityPda(base_mint)`, `index` = 0, and the pool's address =
  `canonicalPoolPda(base_mint, WSOL)`. Anything else: 'not-canonical' (point P13). `quote_mint` other than WSOL:
  'quote-not-sol' (so the stable and exotic tables are never used, and the USDC stable tiers, still MEDIUM, cannot
  matter). `base_mint` other than `want.mint`: 'wrong-mint'. `GlobalConfig.disable_flags` other than 0:
  'venue-disabled' (which bit means what is UNVERIFIED, so any bit refuses; a disabled venue fails on chain, so a
  paper fill there would be optimistic).
- Vaults: the base vault's mint is the base mint and the quote vault's is WSOL; both are owned (the token account's
  owner field) by the pool; both are initialized. Else 'malformed'.
- Q = quote vault amount + `virtual_quote_reserves` (signed, pre-trade: 132 of 132 trades priced on it). Refused
  ('malformed') when Q < 1, when Q > 2^64 - 1 (the docs: "never negative", "fits in a u64"), or when the quote vault
  holds less than `protocol_fees + creator_fees`. No further bound on a positive (boosted) value: pricing on it is
  the chain's, and the real-liquidity number below keeps the boost out of every limit.
- `effectiveQuote` = Q (pricing). `quoteReserve` = min(Q, quote vault - protocol_fees - creator_fees): the SOL the
  pool can really pay out, the cost rule's input and the payout cap. checkedRead holds quoteReserve <= effectiveQuote.
  So a boost never raises the pool liquidity the 0.5%-of-liquidity cap and the minimum liquidity are measured on
  (point P15).
- Market cap = `marketCapLamports(Q, live base mint supply, base vault amount)` = floor(Q x supply / base) (s.13:
  44 of 47 without the virtual reserves, 45 of 47 with the supply fixed at 1e15, 47 of 47 with both). A base vault of
  0 or a supply of 0: 'malformed'.
- Fee candidates: `near` = every tier of `fee_tiers` whose range [threshold, next threshold) meets the band
  [floor(mc x 9,700 / D), ceil(mc x 10,300 / D)] (FEE_RULES.bandBps 300). `all` = every tier. Each tier gives its
  set; a non-zero `Pool.creator_fee_bps` adds a variant with it as the creator part (the SDK replaces the rate while
  `creator_fee_configurable`; ignored otherwise: both are candidates, so the flag need not be read); a null
  `coin_creator` adds a variant with creator 0 (rule 6 of s.13, seen only on non-canonical pools). Mayhem pools
  (none seen live; the SDK fixes their supply at 1e15): `near` = `all`. A table that does not start at 0, does not
  increase strictly or has a total of 10,000 or more: 'fee-unexpected' (as `selectFeeTier` throws today).
- Why the band is 3%: the tier depends on the market cap before the trade by the SDK, and before or after by the
  live sample (MEDIUM; 47 of 47 either way). The band must also cover our own overlay, which the chain never sees. A
  trade or overlay that moves Q by at most 1% moves the market cap by at most (1.01)^2 - 1 = 2.01%, inside 3%. A
  larger one takes `all` (fill step 1). So the design holds whichever of pre- and post-trade is the chain's, and
  nothing waits on settling it.
- No highest-rate fallback remains. Everything that was unverified is now covered by candidates or refused: the
  stable tiers are never used (WSOL only), mayhem pools take the whole table, a non-canonical pool is refused.

**Block 0 tax** at the curve's creation slot: 100 bps live (s.13; 0 on 2026-11-30, so it is read live at every read,
never a constant). The age rule keeps entries out of a coin's first slot anyway. Fixtures use 100. Tests also use
0 and 500.

**Raydium CPMM**: still 'venue-unsupported' (null). When it is built: C70.

**The reader** (app/pool-reader.ts) keeps s.5.10's other rules: priority as asked (P0 exits `exit-marks`, P1 entries
`plan-reread`, P3 the shadow `twins`); it never throws; null on a denied, shed or failed read, on any refusal, on a
context slot below `minSlot` or below the last seen for that pool (C2), and after 6 s on the monotonic timers, raced
against the read (both reads of a first read inside one bound; C45). 'newer' seen at P0 or P1 is noted for
VENUE_CHANGED; at P3 it is only null (C49). Refusal codes are counted by code (C68).

```mermaid
sequenceDiagram
  participant S as entry-step, exit-step, paper-exec, shadow
  participant P as app/pool-reader.ts
  participant RC as counting ReadClient
  participant F as ingest/pools.ts and venues/
  S->>P: read({venue, pool, mint}, minSlot, P0 / P1 / P3)
  alt pump-curve
    P->>F: pool == curvePda(mint)? else wrong-mint (no read)
  else pumpswap, keys not cached
    P->>RC: accounts([pool]) inside the 6 s bound
    RC-->>P: pool account
    P->>F: decode; learn base mint, quote mint, vaults (memory only)
  end
  P->>RC: accounts(poolKeys(want, learned)) at one context slot, inside the same 6 s bound
  RC-->>P: accounts at a context slot, or a failure (P3 failures uncounted)
  P->>F: poolReadOf: decode (s.16.2), canonical and mint checks, Q, quoteReserve, market cap, fee candidates
  F-->>P: PoolRead or a PoolRefusal
  P-->>S: PoolRead or null (below minSlot or the last slot, refused, timed out); the caller runs checkedRead
```

```mermaid
sequenceDiagram
  participant X as paper-exec (attempt n)
  participant M as paper-model.ts fillQuote
  participant V as venues/math.ts
  X->>M: plan, checked read, overlay, model (k = 1 or 2)
  M->>M: candidates: near, or all when trade + overlay pass 1% of Q (PumpSwap)
  M->>M: reserves after the overlay (halved at k = 2); parts doubled at k = 2
  loop each candidate set
    M->>V: curveBuyExactQuoteIn / curveSellExact / swapBuyExactQuoteIn / swapSellExact
    V-->>M: out, fee (exact chain rule)
  end
  M->>M: the worst; sell gross above the payable quote: bad-reserves
  M->>M: plan excess as a haircut; competition
  opt k = 2
    M->>M: the same at k = 1 on this read; keep the worse of each field
  end
  M-->>X: Quote {out, venueFee}, or curve-complete / bad-reserves
```

Failure modes added by s.16 (s.8 still holds; the "virtual reserves not 0" row there is replaced by these):

| What fails | Detected by | What the bot does |
|---|---|---|
| a curve 151 to 205 B with data in a partial field | decoder | null: no read (entries not run; an exit not run, part 2 alerts) |
| a curve over 206 B, a Global over 1,104 B, a FeeConfig or pool with data past its known content, a pool over 301 B | decoder 'newer' | at P0 or P1 VENUE_CHANGED and an alert; at P3 null only |
| a Global of 1,096 B | decoder | null (a missing tax never reads as 0) |
| a non-canonical pool, a pool for another mint, a curve not at the mint's PDA | pools.ts | 'not-canonical' / 'wrong-mint': null; the vet rejects 'venue-unsupported' (C71) |
| `disable_flags` set | pools.ts | 'venue-disabled': null; entries refused; held positions wait (part 2 alerts) |
| Q below 1 or above u64, waiting fees above the vault, a vault of another mint or owner, a frozen vault, a mint supply of 0 | pools.ts | 'malformed': null |
| a fee table not from 0, not increasing, a total of 100%; any curve lp part | fees.ts | 'fee-unexpected': null |
| a fee total above 4,999 bps | checkedRead | 'bad-read': no quote, no fill |
| the fee config changes between the read and the landing | not detectable in paper | priced on the read's config (as today); a fall between the plan and the fill is covered by the plan's excess |
| the cached vault keys differ from the pool account | the full read | 'malformed', cache entry dropped, learned again next read |
| a sell larger than the payable quote | fillQuote | no fill ('bad-reserves'): a failed attempt with fees |
| a large trade or overlay (over 1% of Q) | fillQuote | priced at the worst set of the whole table |

### 16.4 What this accepts that the old design refused: design points for the reviewers

Each is a decoder or pricing rule. None changes a limit in config/caps.ts, config/risk.yaml or HARD_CAPS. Where an
input to a limit changes, it becomes stricter (P15).
- **P9, non-zero `virtual_quote_reserves`.** s.5.10 refused them ('fee-unexpected'). Evidence: non-zero on 34 of 62
  pools, positive on all 27 canonical ones (so the old rule refused every pool the bot could use); every trade priced
  on vault + this value (132 of 132; 28 of 73 and 7 of 28 without it). Not a loosening: pricing becomes the chain's,
  and the liquidity input is min(Q, vault - waiting fees), never the boost (P15).
- **P10, pools of 287 to 301 B with a zero tail.** s.3 knew 287 B only. Evidence: 57 of 63 live pools are 300 or
  301 B, the tail 0 on all. Not a loosening: a zero tail means what an absent field means under the docs' rule, and
  data in it or a longer pool is still 'newer'.
- **P11, a curve between two layouts (151 B) when the partial field is 0.** Evidence: 1 of 68 curves, graduated; byte
  150 = 0. Not a loosening: it reads exactly as the 150 B layout the docs define; any data there is null; such curves
  are graduated, so they only ever read as `curve-complete`.
- **P12, PumpSwap fees by the exact tier (the band and candidates) instead of the highest rate (old P6).** On large
  pools paper now pays 0.30% to 1.20% instead of 1.25%. Evidence: tier and rates predicted on 132 of 132 trades with
  the effective quote and the live supply. Not a loosening of a limit: fees are the paper model's price, not a
  limit, and the fill stays provably never better than the chain (s.16.1). It does make paper less pessimistic than
  the old design; the owner is told (below).
- **P13, non-canonical pools refused.** Stricter than s.5.10 (which priced them at the highest rate). The SDK's flat
  25/5/0 rule held on 84 of 84 non-canonical trades, all quoted in other tokens, and is not used: anyone can create
  such a pool, with any reserves. C40's canonical-pool rule now exists (pda.ts), for part 2's exit pool (C73).
- **P14, candidates and the worst of them, instead of one highest set.** The exact-in rules are not monotone in a part
  (s.16.1, the 5,065-lamport example), so only a list that contains the chain's set gives a proof. The tax, a creator
  override and a null coin creator are variants, never mixed into a maximum.
- **P15, PumpSwap's `quoteReserve` = min(Q, vault - protocol_fees - creator_fees)**, and the sell payout cap from it.
  Stricter: before, `quoteReserve` was vault + virtual (= vault when that was 0, the only accepted case).
- **P16, `PoolReader.read` takes the mint.** It changes a reviewed step 8 interface (paper-model.ts and its four
  callers) so that the curve is bound to its mint by PDA and the pool by its `base_mint`. Before, a read named no
  mint and the caller's checkedRead compared what the reader echoed.
- **P17, Global exactly 1,104 B** (s.3 said 1,096 or 1,104): a missing tax must not read as 0. Stricter.
- **P18, five math.ts functions removed** and invariant 8's "inverse exact" with them; no exact-out until a caller
  (C69). Stricter: nothing left that rounds in the bot's favour.
- **P19, the payout cap** from the docs (PumpSwap; not replayed) and its curve twin (unverified): a refused fill is a
  failed attempt with fees, pessimistic whichever way the chain behaves.
- **P20, a pool's first read is two getMultipleAccounts** (the vaults learned from the pool itself, cached in memory,
  re-checked at every read). One more read per new pool at the asked priority, within s.9's gMA reserves. Deriving
  the vaults would assume they are associated token accounts (UNVERIFIED).
- **P21, any `disable_flags` bit refuses** ('venue-disabled'): the bits are UNVERIFIED.
- **P22, the shadow held to the 1x on the same read** inside fillQuote, on top of clampShadow: the exact rules' unit
  non-monotonicity would otherwise let a 2x fill on a tiny amount beat the 1x by one unit. (s.16.7 item 8: for the
  out this cannot happen under the current rules, so that half is a guard; the fee half binds on a dust sell.)
- **P23 (added in 3c-1, s.16.7), a PumpSwap exact-in budget below its summed fee ceilings** prices as written (net
  below 0, out 0, the whole budget charged as the venue fee): the chain most likely fails it; paper is never better.
- **P24 (added in 3c-3, s.16.9), the per-pool slot memory is bounded** (the latest 4,096 pools): a pool dropped
  from it after 4,096 others could read once at a lower context slot than one seen before (C2). Without a bound, a
  flood of distinct targets would grow memory without end.
- **P25 (added in 3c-3, s.16.9), the reader does not read `judged`**: an answer whose age the feed could not judge
  is still a read; C2's "an unjudged read is no mark" is part 2's, with the exit loop.

Owner decisions: none needed. config/caps.ts and config/risk.yaml limits are the owner's, and none changes. A decoder
or pricing rule is not a limit, and every input to a limit changed here is stricter. For the owner to know (STATUS,
plain English): "Paper now charges the real PumpSwap fee (0.30% to 1.20% on bigger pools) instead of always the
highest 1.25%, so paper results on big pools look a little better than under the old rule, but still never better
than a real trade would be. Pools not made by pump.fun's own migration are refused."

### 16.5 The split of 3c, for one review round with 3d (R2)

Each part has tests first, its own commit, a planted-bug run, "as built" notes here and TEST_PLAN s.3, and D14's full
review. All are **M** (money path). R2 reviews 3c-1, 3c-2, 3c-3 and 3d in one round, part by part in that order.
Each part is its own commit range, so a BLOCKED on one part holds only the parts after it.

| Step | M | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|---|
| 3c-1 | M | venues/math.ts (FeeParts, the four exact functions, five removed); execution/paper-model.ts (PoolRead `fees {near, all}`, `effectiveQuote`, `quoteReserve` meaning; `read(want, ...)`; checkedRead; swapOn; exactOut; fillQuote steps 1 to 9; `quoteFeeBps`); paper-exec.ts, entry-step.ts, exit-step.ts, shadow-step.ts call sites; the fake readers; ENGINE_DESIGN s.4 and TEST_PLAN s.4 row 8 and s.9 (C66) | tests/reference/venue-chain.ts from s.13's text, importing nothing from src/ (P); every exact function equal to it, property and exhaustive 0 to 50,000 per live set (P: s.16.1's list); the 5,065-lamport vector; worst of candidates (P); the 1% rule at 1% and one unit over (P); plan excess haircut (P); payout cap, 1x and shadow (P); the shadow per part and held to 1x on every amount (P); checkedRead's new refusals (P); the quote fee the highest total (P); round trip never profits; then the scratchpad replay (C65) | - |
| 3c-2 | M | venues/pump-curve.ts, fee-config.ts, pumpswap.ts, spl.ts, pda.ts; the A6 allowlist gains Global, both FeeConfigs, GlobalConfig, the ProgramData PDAs and C67's coin vectors, each with its reason | s.16.2's table, each length at its edges (P); i128 (P); bools, zero keys, owners, discriminators (P); FeeConfig counts, tail, thresholds (P); mint and token-account base layouts (P); PDA vectors, the bump-253 skip, on-curve vectors (P) | 3c-1 (FeeParts); C67 |
| 3c-3 | M | venues/fees.ts (FEE_RULES: bandBps 300, bigTradeBps 100, maxReadFeeBps 4,999, maxCandidates 128); ingest/pools.ts (`poolKeys`, `poolReadOf`); app/pool-reader.ts | curve candidates: one set today, the tax twin at and below `createdAtSlot` and not after, none for null, a creator override variant, lp not 0 refused (P); canonical by creator, index and address (P), non-canonical refused (P); market cap from the live supply, not 1e15 (P); the band at threshold x 0.97 and x 1.03, one unit inside and outside (P); `all` the whole table; null coin creator and override variants (P); mayhem near = all (P); a bad table (P); Q with a negative and a positive value, Q 0 and above u64, waiting fees above the vault (P); quoteReserve the min, not Q (P); quote-not-sol, wrong-mint, venue-disabled (P); cached keys re-checked (P); every non-null answer passes checkedRead (property, C46); the 6 s bound over both reads of a first read, with a read that never resolves (C45, P); a shed P3 read null, nothing counted (P); below minSlot or the last slot null (C2, P); 'newer' noted at P0 and P1 only (C49, P) | 3c-2 |

### 16.6 New conditions and what stays UNVERIFIED

C65 to C76 are in s.6's table. Still UNVERIFIED after s.16, each designed around: whether the tier uses pre- or
post-trade reserves (covered by the 3% band and the 1% rule); the PumpSwap payout cap (from the docs, pessimistic);
bytes 287..301 of a pool (zero accepted, data 'newer'); legacy curve lengths other than 150, 151 and 166 (the
partial-field rule); the curve's table selection (every table a candidate); a curve's lp rounding (refused); a mayhem
pool's supply rule (whole table); whether pool vaults are associated token accounts (learned from the pool);
`disable_flags` bits (any refuses); the USDC stable tiers (never used: WSOL only, C75); the mayhem agent's and
multi-hop pricing (never read as a pool's price, C74); when and why the block 0 tax became 100 (read live).

### 16.7 As built in step 3c-1 (2026-12-08; UNREVIEWED, to review R2)

Built as s.16.1 says, with these notes for the reviewers:
1. venues/math.ts: FeeParts, SellResult, BuyResult, `partFees` and the four exact functions, each with s.16.1's
   input checks (AmountError: reserves positive u64, amounts u64, each part a whole number of bps, the total at most
   9,999, an lp part on a curve). Removed: cpAmountOut, cpAmountIn, impactBpsCeil, curveBuy, curveSell and their
   helpers feeOn, swapOut and feeRate (no caller left). Kept as they were: curveState, CurveCompleteError, minOut,
   totalFeeBps, selectFeeTier, marketCapLamports.
2. venues/fees.ts holds FEE_RULES only (bandBps 300, bigTradeBps 100, maxReadFeeBps 4,999, maxCandidates 128). s.16.5
   put the file in 3c-3; the fill needs two of its numbers now, so 3c-1 makes it and 3c-3 adds the rest.
3. execution/paper-model.ts: PoolRead gets `effectiveQuote` and `fees {near, all}`. `quoteReserve` is what the
   venue can pay out. `PoolReader.read(want: ReadTarget, minSlot, priority)`. `quoteFeeBps` and steps 1 to 9 are as
   s.16.1 says. `exactOut` has no fee argument. Four points:
   - fillQuote and exactOut run checkedRead again on the read they are handed (`pricedRead`), so a read that fails it
     is 'bad-reserves', never a TypeError. The old fill refused a bad reserve or fee itself. The first draft of 3c-1
     left that to its callers (each runs checkedRead first, and paper-exec turns a throw into no fill). The
     test-engineer found it; it now has a test and two planted bugs. After it, two older guards can no longer be
     reached (curveAfter's catch, marketAt's check of a pool's curve and effective quote). They stay as guards and
     are the file's only uncovered lines.
   - A reserve above a u64 after the overlay is no fill (`reserveAfter`): the exact rules take u64 reserves.
   - A buy's venue fee is budget - spent + fee, at most the budget. On PumpSwap, a budget below the summed ceilings
     (2 lamports at 2/93/30: net0 1, fees 3) reads literally as net -1, fee 3, spent 2. The chain most likely fails
     such a trade. Paper charges the whole budget and gives no token, which is never better. Point P23 for R2.
   - `isFee` is gone: nothing reads a single fee from a read now.
4. Call sites as s.16.1's table: paper-exec.ts, entry-step.ts, exit-step.ts and shadow-step.ts read by
   `{venue, pool, mint}`. The steps quote at `quoteFeeBps(read)`.
5. The reference: tests/reference/venue-chain.ts, written by the test-engineer from s.13's text before reading the
   new math.ts (read later only to prune the old tests). Its "imports nothing" rule is a test in
   tests/unit/venues/math-exact.test.ts (a scan with a canary), not in tests/architecture, whose rules scan src/.
6. Tests first, honestly: the src code was written at the same time as the tests, not before them. The two
   test-engineers were told not to read src/ until their tests stood on the reference and the design text. So the
   tests are independent of the code, not older than it; the planted bugs (item 8) measure them.
7. C65, the researcher's saved mainnet trades re-run on the new math.ts in the scratchpad (counts only, P7): equal on
   every one. 24 of 24 curve sells (gross and net), 20 of 20 curve exact-in buys (tokens and fee), 73 of 73
   PumpSwap sells (gross and net), 31 of 31 PumpSwap exact-in buys (tokens, fee and debit). Not replayed: 31
   exact-out buys (no exact-out function, C69), 21 zero-fee mayhem-agent trades, 8 curve trades not in SOL, 6 route
   legs (C74).
8. Planted bugs: 39 (s.16.1's list, plus two for item 3's re-check), 38 caught. The survivor, [23] "the shadow's out
   not held to the 1x", is equivalent under the current rules: with every part doubled and each read's total at most
   4,999 bps, the 2x out is never above the 1x. Why:
   (a) a doubled part's fee is never lower: the net it is taken on is at least half the 1x net, and the 4,999 cap
       makes that hold even for a net of 1;
   (b) both reserves halved and rounded down never give a better price for an amount of at least 1;
   (c) the haircut and competition only lower it, and both runs use the same candidate sets.
   A search of 2.9 million random cases on the reference (both venues and sides, live and random sets, reserves 1 to
   10^12, excess and competition) found none above the 1x and 850,235 equal. The hold stays as a guard for later rule
   changes, as P22 asks; its fee half does bind (a dust sell) and is tested.
   Checks (2026-12-08): typecheck, lockfile, 2,609 of 2,609 with the coverage gate (99.73% lines; paper-model.ts
   99.54%, math.ts and fees.ts 100%); the root pytest, ruff, mypy and guard-hook tests (47 of 47).

### 16.8 As built in step 3c-2 (2026-12-09; UNREVIEWED, to review R2)

Built as s.16.2 says (as corrected by VERIFIED_FACTS s.14), with these notes for the reviewers:
1. Files, all pure in venues/: `bytes.ts` (new, not in s.16.2: the shared readers, `Decoded<T>`, a copy of the
   account bytes before any check, strict bools, keys, a bps field at most 10,000), `pump-curve.ts` (`decodeCurve`,
   `decodePumpGlobal`), `fee-config.ts` (`decodeFeeConfig`), `pumpswap.ts` (`decodeSwapPool`,
   `decodeSwapGlobalConfig`), `spl.ts` (`decodeMintBase`, `decodeTokenAccountBase`) and `pda.ts`. No caller yet:
   3c-3's reader is the first. No new dependency; `createHash` is pda.ts's only node:crypto import (rule A1).
2. Choices s.16.2 left open, each the stricter one: a wrong owner or discriminator is null at every length (never
   'newer'); every bool of a layout is checked, the returned ones and the skipped ones; a pool's base mint, quote mint
   or vault as the zero key nulls the whole account (s.3 types them non-null); `PumpGlobal.feeRecipients` is
   fee_recipient then fee_recipients[7], and `SwapGlobalConfig.protocolFeeRecipients` the eight, zero keys dropped (C76);
   a token account's zero mint or owner is null; the SPL COption tags must be 0 or 1 (the token programs' own rule).
   The curve's `tax_exempt_creator` is not decoded (s.16.3 adds the tax twin whoever trades).
3. pda.ts follows the runtime, not the design's first text (s.14): bumps 255 down to 1 (never 0); at most 15 caller
   seeds; isOnCurve reads y mod p (curve25519-dalek), so the 24 non-canonical encodings whose y - p is a point are on
   the curve (RFC 8032 would refuse them; with the two x = 0 encodings with the sign bit set, 26 differ). No sha256
   output lands there in practice; the planted-bug target "y >= p accepted" became "y >= p refused".
4. The C67 vectors (s.14) are the tests' expected values: the protocol PDAs and their bumps (the curve FeeConfig's
   253, its two skipped candidates on the curve), the six ProgramData PDAs (pump.fun's bump 251 skips four), Fartcoin's
   curve (its canonical pool holds no account) and the pump docs' example coin's curve and live 300 B pool, and
   published ed25519 keys (RFC 8032 s.7.2 and s.7.3 as Go quotes them, Go's sign.input lines 1 to 3; s.7.1 was not
   reachable). The fixture scan's allowlist gains 27 entries (programs, PDAs, two public mints, two hash outputs, five
   test keys), each with its reason; none is a person's address.
5. The saved mainnet accounts of 3c's research re-read by the new decoders in the scratchpad (counts only): 66 of 66
   curves (151 B x1, 166 B x5, 206 B x60; createdAtSlot null on the 4 pre-upgrade 206 B ones), 62 of 62 pools (287 B
   x6, 301 B x56; virtual quote reserves negative on 7, positive on 27), Global (block 0 tax 100, 8 recipients), both
   FeeConfigs (the live tables), GlobalConfig (flags 0, 8 recipients); curvePda(mint) found for 39 of 39 traded mints;
   27 pools canonical by creator, all 27 at canonicalPoolPda (24 quoted in WSOL); 27 of 28 mints decode, the 28th
   has a supply of 0 (null by design).
6. Tests first, honestly: as in 3c-1, written at the same time as the code from the contract and the facts, without
   reading the code. tests/unit/venues/pda-bumps.test.ts swaps a fake `createHash` into pda.ts through
   `node:module`'s `registerHooks`, in its own test process only, to test the bump order and bump 0 (no real hash can);
   the architecture rule that bans `node:module` "in no folder" (ENGINE_DESIGN s.36.2) covers src/ only. If pda.ts
   stops importing `createHash` directly, that file's first test fails.
7. Planted bugs: 64, 63 caught. The survivor ([29], a FeeConfig tier's threshold masked to 64 bits as it is stored)
   is equivalent: it sat after the check that nulls any threshold above 2^64 - 1, and masking a value below 2^64 to
   64 bits returns it unchanged. The bug it stood for, the threshold read as its low 8 bytes before that check, was
   planted again in the right place and caught (1 of 1). After the run: the typecheck and the venue and architecture
   tests again (519 of 519).

### 16.9 As built in step 3c-3 (2026-12-09; UNREVIEWED, to review R2)

Built as s.16.3 says, with these notes for the reviewers:
1. Files: venues/fees.ts gains `feeBand`, `curveFeeCandidates`, `swapFeeCandidates` and the `FeeCandidates` type
   (moved from execution/paper-model.ts, which re-exports it, so no import changes); ingest/pools.ts (new, pure:
   `POOL_READ_RULES`, `PoolRefusal`, `PoolKeysLearned`, `poolKeys`, `learnPoolKeys`, `poolReadOf`); app/pool-reader.ts
   (new: `createPoolReader`, `VenueNotes`, `PoolReadCode`, `POOL_READ_CODES`, the counts). No caller yet: app/engine.ts
   builds the reader when part 2 wires the run loop (A4 already allows only that file and the process entry). No new
   dependency.
2. Choices s.16.3 left open or changed, each the stricter one:
   - fees.ts refuses a set above 4,999 bps or more than 128 sets as 'fee-unexpected', on the whole answer. So every
     read the reader returns passes checkedRead (C46); s.16.3's failure table had a total above 4,999 caught later, by
     checkedRead's 'bad-read'. For PumpSwap the rules are held on `all`, of which `near` is a part.
   - poolKeys refuses before any read: a curve not at curvePda(mint) is 'wrong-mint' (as s.16.3), and a PumpSwap pool
     not at canonicalPoolPda(mint, WSOL) is 'not-canonical' (s.16.3 checked it only after the read; the full read
     checks it again with the creator and the index).
   - learnPoolKeys (new): a first read learns the vaults only from a pool that decodes, is of `want.mint` and is quoted
     in WSOL. Learned keys of another pool or mint are 'wrong-mint'.
   - poolReadOf takes the learned keys and the context slot: a pool account naming other keys than those learned is
     'malformed' (s.16.3), and a context slot that is not a u63 is 'malformed'.
   - The checks run in a fixed order, the first that fails decides; within the decoders 'newer' comes before null, so
     a newer layout anywhere reaches VENUE_CHANGED even when another account of the read is unreadable.
   - Vaults: also their token program (the base vault under the base mint's program, the quote vault under SPL
     Token). "Initialized" is 3c-2's decoder rule (an uninitialized or frozen token account is null).
   - Keys are cached only after a full read that poolReadOf accepts, and dropped on any refusal. So a first read
     whose full read then fails, comes back below minSlot or slot-back, or times out learns again next time (one more
     call, never a stale key).
   - The last context slot per pool is kept for the latest 4,096 pools (`slotMemory`, new: a bound on memory against
     a flood of distinct targets; s.5.10 had none). A slot that passes the minSlot and slot-back checks is kept even
     when poolReadOf then refuses the read: a later read can never go below a slot already seen. A pool dropped from
     the memory after 4,096 others could read once at a lower slot (C2): the bot reads a few pools at a time, so this
     needs 4,096 other pools read in between. Point P24 for R2.
   - The reader does not run checkedRead again: it only repeated poolReadOf's guarantee (held by the property test)
     and every caller's own checkedRead (D14 removes a guard that only repeats another). No 'unchecked' code.
   - `judged` is not read: an answer whose age the feed could not judge is still a read (C2's "an unjudged read is no
     mark" is part 2's, with the exit loop). Point P25 for R2.
   - `VenueNotes { layoutNewer(venue) }` is defined here (s.16.3 named the effect only); a throw from it is swallowed.
     A P3 read that fails is counted in the reader's own counts like any other (C48's "nothing counted" means the
     budget and breaker counters; the reader feeds neither).
   - The 6 s bound covers both calls of a first read; when it fires during the first call, the second is never made,
     and a late answer changes nothing (no key, no slot, no note, no count).
3. The near replay (C65's data, counts only): of the 3c research's 50 trades on canonical WSOL pools, the chain's own
   set is in `near` on 47 (26 buys, 21 sells; `near` held 2 sets on 3 of them, 1 on the rest). The other 3 are route
   legs (protocol 5 bps only), in neither list: not a pool's price (C74). The 88 trades on other pools are refused
   by design (P13).
4. Tests first, honestly: as in 3c-1 and 3c-2, written at the same time as the code from the contract (this note's
   item 2 included), without reading the code. The test-engineer found no code bug. Its readings of three unclear
   points agree with the code: the context slot check comes after the venue and address checks only; a slot that
   passes rule 6 is kept even when the read is then refused; a P3 read-failed is counted as 'read-failed'. Left
   untested (the contract is silent): whether the FeeCandidates object itself is frozen (it is), whether keys are
   dropped after 'read-failed' and the like (they are not), whether keys learned before a timeout survive (they do
   not).
   Added after the test-engineer: a want whose getter throws is 'bad-input' (coverage showed the branch untested),
   and item 5's test. The reader's one uncovered branch is not reachable: after learnPoolKeys, poolKeys cannot refuse
   (it checks the same pool and mint); the branch narrows the type and says so.
5. Planted bugs: 83 (s.16.5's list, plus the reader's throwing getter), 80 caught. Run in two parts: the fees.ts and
   pools.ts bugs against their two unit files, the reader's against its own (a first run with every 3c-3 file spent
   minutes per bug in the property file's shrinking, and was stopped with the files restored). The survivors:
   - [16] a table tier total of 10,000 accepted, and [55] a base vault of 0 accepted: each check only repeated
     another (the 4,999 rule on `all`, which holds every tier's own set; marketCapLamports's positive token reserve,
     'malformed' through poolReadOf's catch). Both checks removed (D14), with a comment where each was.
   - [21] a short answer accepted: the reader's length check came before rule 6, poolReadOf's after it, so the bug
     changed which slot is remembered. A test now pins it (a short answer's slot is not remembered); planted again
     and caught (1 of 1).
   Checks (2026-12-09): typecheck, lockfile, 3,084 of 3,084 with the coverage gate (99.72% lines; fees.ts and pools.ts 100%,
   pool-reader.ts 98.69%: its one unreachable branch, item 4); the root pytest, ruff, mypy and guard-hook tests (47
   of 47).

## 17. The 3d design detail (UNREVIEWED, to review R2)

Architect, 2026-12-09. Design only, no code. Facts used: VERIFIED_FACTS s.3 (token programs, Metaplex id, pump.fun's
create_v2 pattern), s.5 (the jsonParsed trap), s.11 (base layouts, the 29 extension types with their sizes and
levels, the forced account extensions, holder sizes, the two holder queries), s.13 and s.14 (curve and pool layouts,
PDAs), `docs/research/phase0-token-safety.md` ("Extension classification" and rows 13 to 25), and VERIFIED_FACTS
s.15 (2026-12-09; research note `docs/research/phase3d-extensions.md`): the TLV rules the token-2022 program enforces,
the null and bool encodings, the COption body, the value layouts of types 1, 3, 6, 12, 14, 18 to 23, 26 and 28,
TokenMetadata's Borsh layout, five live create_v2 mints, and Metaplex's layout and PDA rules. s.15 corrects s.11 on
one point: the interface at `bc43ebc` is crate 4.0.0, not 3.1.1, with the same extension structs and TLV functions,
so no layout here changes; the nullable key type is now named `MaybeNull<Address>` (formerly `OptionalNonZeroPubkey`,
the same 32 bytes). What s.15 leaves UNVERIFIED is listed in s.17.6 and designed around. Code read: venues/spl.ts, venues/bytes.ts, venues/programs.ts, chain/client.ts (ReadClient.programAccounts,
classifyFailure), chain/rpc.ts (SizedQuery, ExtendedAccountsQuery, checkProgramQuery, the base64-only call builders),
chain/decode.ts (Account, KeyedAccount, decodeProgramAccounts), config/tunables.ts, config/caps.ts, core/tags.ts,
core/redact.ts, tests/architecture/import-graph.test.ts and fixture-scan.test.ts, tests/unit/config/caps.test.ts.
Text this section supersedes is marked "(s.17)" in s.2.1, s.3, s.5.5, s.5.6, s.6, s.7, s.11 and s.12. Where this
section and s.5.5 or s.5.6 differ, this section wins.

What 3d builds, in one paragraph: three pure files in safety/ and one config change. `mint.ts` reads a mint's raw
bytes (never jsonParsed) into facts that hold no address. `holders.ts` builds the holder queries and turns their
answers into numbers (and a holder list that stays in memory for 3f's probe). `policy.ts` turns facts and numbers into
s.3's CheckResults, numbers only. The `safety` tunables (four values) join config/tunables.ts, and their bounds join
config/caps.ts through the owner's permission prompt. Nothing calls these files yet: 3e's vet.ts does. Only two
Token-2022 extension types can pass: MetadataPointer (18) and TokenMetadata (19), the two a pump.fun create_v2 mint
carries. Every other type is rejected, whatever its authorities or values, so C72 holds by construction.

### 17.1 Interfaces

Every returned object is frozen; every field `readonly` (left out for width). No export throws, on any input: a
hostile input (a getter that throws, a proxy, a wrong type at run time) gives the `internal` result named below.
(parseMint's one exception, 3d-3: an `owner` or `space` of another type is judged by s.17.2's rules 2 and 3,
`token-program-unknown` or `mint-malformed` why `length`, as any other owner or space; both refuse.)

```ts
// ---- safety/mint.ts (3d-3). Imports: venues/spl.ts (decodeMintBase, TokenProgram), venues/bytes.ts, venues/programs.ts,
// core/solana.ts; types from chain/decode.ts (Account) and core/units.ts.
type Presence = 'none' | 'set';                     // an authority: the address itself never leaves the parse (D13)
interface MetadataPointerValue { kind: 'metadata-pointer'; authority: Presence;
  target: 'none' | 'self' | 'other' }               // 'self': the metadata address is the mint itself
interface TokenMetadataValue { kind: 'token-metadata'; updateAuthority: Presence; mint: 'self' | 'other';
  nameBytes: number; symbolBytes: number; uriBytes: number; extraPairs: number }  // lengths only, never the text
interface ExtensionEntry { type: number /* u16 */; at: number /* offset of its 4-byte header */; length: number;
  value: MetadataPointerValue | TokenMetadataValue | null }   // null: a type whose value no verdict reads
interface MintFacts { program: TokenProgram; bytes: number /* the account's length */; supply: TokenUnits;
  decimals: number; mintAuthority: Presence; freezeAuthority: Presence;
  extensions: readonly ExtensionEntry[] }           // in TLV order; [] for SPL Token and an 82-byte Token-2022 mint
type MintWhy = 'input' | 'length' | 'base' | 'padding' | 'empty' | 'header' | 'overrun' | 'type-zero'
  | 'duplicate' | 'size' | 'metadata-layout' | 'too-many';
type MintParse =
  | { ok: true; facts: MintFacts }
  | { ok: false; code: 'token-program-unknown' | 'mint-malformed' | 'tlv-malformed' | 'internal';
      why: MintWhy | null; at: number | null;       // at: a byte offset, when one is meant
      bytes: number };  // (3d-3) the copied data's length, for s.17.3's `bytes` numbers; 0 when unreadable (`input`)
const EXTENSION_SIZES: readonly (number | 'variable')[];   // index 0..28: s.11's value sizes; 19 'variable'
const MINT_RULES = Object.freeze({ accountTypeAt: 165, tlvFrom: 166, mintType: 1, maxEntries: 32 });
function parseMint(account: Account, mint: Address): MintParse;   // `mint`: the address the vet asked for

// ---- safety/holders.ts (3d-2). Imports: venues/programs.ts, venues/bytes.ts, core/encode.ts, core/solana.ts; types
// from chain/rpc.ts (ChainResult, ProgramQuery), chain/decode.ts (KeyedAccount), venues/spl.ts, core/units.ts.
const HOLDER_RULES = Object.freeze({ slice: 72, plainBytes: 165, extendedMinBytes: 166, accountTypeAt: 165,
  accountType: 2, maxAccounts: 20_000, top: 10 });
function holderQueries(mint: Address, program: TokenProgram): readonly ProgramQuery[] | null;  // null: not a 32-byte address
interface HoldersInput { mint: Address; program: TokenProgram; supply: TokenUnits /* MintFacts.supply */;
  excludeOwner: Address;   // the request's pool: the curve PDA (curve) or the pool (PumpSwap); it owns the venue's token accounts
  creator: Address | null; // the curve's `creator` or the pool's `coinCreator` (3c-2); null: the zero key, unreadable
  answers: readonly ChainResult<readonly KeyedAccount[]>[] }   // holderQueries' order, up to and including the first failure
interface HolderAccount { account: Address; owner: Address; amount: TokenUnits;
  rank: number }           // (s.17) the owner's rank by summed balance, 1 = largest; every account of one owner shares it
interface HolderStats { accounts: number; queries: 1 | 2; slotFrom: Slot; slotTo: Slot; excludedBps: Bps;
  top10Bps: Bps; creatorBps: Bps | null; largestBps: Bps;
  owners: number }         // (s.17) distinct owners with a positive balance, the excluded owner left out (Phase 4's launch.minHolders)
type HoldersOutcome =
  | { ok: true; stats: HolderStats; holders: readonly HolderAccount[] }  // holders: memory only, for 3f in the same vet
  | { ok: false; result: 'reject' | 'error';
      code: 'holders-too-many' | 'holders-sum-mismatch' | 'stale-read' | 'read-failed' | 'internal';
      query: 1 | 2 | null; over: boolean | null;    // query: which answer; over: the sum above the supply (a mismatch)
      accounts: number | null; queries: 1 | 2 | null }  // (main session) for a mismatch: every account in the answers
      // and how many answers; null otherwise. A pubkey seen twice is a mismatch with over null (the sum not taken).
function holdersOf(i: HoldersInput): HoldersOutcome;

// ---- safety/policy.ts (3d-2 makes it with the holder checks; 3d-3 adds the mint checks). Imports: core/ only at
// run time; types from safety/mint.ts, safety/holders.ts, config/tunables.ts (Tunables), PHASE3 s.3's types.
// (main session) policy.ts exports s.3's SafetyCheck, RejectCode and CheckResult types: the one place they are defined
// (3e's vet imports them). CheckResult: { name, result: 'pass' | 'reject' | 'error', code: RejectCode | null (null
// exactly on a pass), numbers } (s.17.3's table), frozen, numbers frozen.
type SafetyLimits = Tunables['safety'];             // s.17.5
const EXTENSION_POLICY: readonly ('allow' | 'reject')[];   // index 0..28 (s.17.3); 29 and above: unknown
const PUMP_SUPPLY = 1_000_000_000_000_000n;          // VERIFIED_FACTS s.11: Global.token_total_supply (1e15, 6 decimals)
function mintChecks(p: MintParse): readonly CheckResult[];        // 'token-program', 'extensions', 'authorities'
function inMintMetadataCheck(f: MintFacts): CheckResult | null;   // 'metadata' for Token-2022; null for SPL (3e: Metaplex)
function mayhemCheck(f: MintFacts, venueMayhem: boolean): CheckResult;     // 'mayhem'
function accountBytesFor(f: MintFacts): 165 | 170 | null;         // C39: a holder's token account size; null: not computed
function holderChecks(o: HoldersOutcome, limits: Pick<SafetyLimits, 'maxTop10ShareBps' | 'maxCreatorShareBps'>)
  : readonly CheckResult[];                                       // 'holders', then 'creator' when the holders passed
```

How 3e will call them (no caller in 3d):

```mermaid
sequenceDiagram
  participant V as safety/vet.ts (3e)
  participant RC as counting ReadClient (P1, feature safety)
  participant M as safety/mint.ts
  participant H as safety/holders.ts
  participant P as safety/policy.ts
  V->>RC: accounts([mint, venue accounts, Metaplex PDA of every mint], P1) at one context slot (base64, never jsonParsed)
  RC-->>V: Account | null each
  V->>M: parseMint(mint account, mint)
  M-->>V: MintFacts, or a refusal (code, why, at)
  V->>P: mintChecks(parse); inMintMetadataCheck(facts); mayhemCheck(facts, curve or pool flag); accountBytesFor(facts)
  P-->>V: CheckResults (numbers only), the token account size
  V->>H: holderQueries(mint, program)
  loop each query in order, one at a time (C59), stop at the first failure
    V->>RC: programAccounts(query, P1, safety)
    RC-->>V: ChainResult (too-large is classed 'TOKEN', never RPC_ERRORS)
  end
  V->>H: holdersOf({mint, program, supply, excludeOwner: request pool, creator, answers})
  H-->>V: HolderStats and the holder list, or a refusal
  V->>P: holderChecks(outcome, tunables.safety)
  P-->>V: 'holders' and 'creator' CheckResults
  Note over V: the holder list goes only to 3f's probe, in this call; only HolderStats and CheckResults leave the vet
```

### 17.2 safety/mint.ts: the raw parse

`parseMint(account, mint)` applies these rules in this order; the first that fails decides the result.

1. Inputs: `account.owner`, `account.space` and `account.data` are read once each, inside a try/catch; a throw, a
   `data` that is not a Uint8Array, or a `mint` that is not a canonical 32-byte address: `internal`, why `input`.
   The bytes are copied once (`accountBytes`), so nothing can answer one thing to a check and another to a read.
2. Program by owner: SPL Token gives 'spl', Token-2022 'token-2022' (venues/programs.ts); any other owner:
   `token-program-unknown`.
3. `space` must equal `data.length` (a sliced or short read would parse as something else): `mint-malformed`, why
   `length`.
4. The base layout through 3c-2's reviewed `decodeMintBase` (s.16.2): SPL exactly 82 bytes; Token-2022 82 bytes, or
   166 and more with byte 165 = 1; `is_initialized` (45) = 1; both COption tags (u32 at 0 and at 46) exactly 0 or 1; a
   supply above 0. Null: `mint-malformed`, why `base` (this covers a Token-2022 mint of 83 to 165 bytes, which s.15
   says is never a mint, and a Token-2022 token account handed in as a mint).
   4a. A Token-2022 account of exactly 355 bytes (Multisig::LEN): `mint-malformed`, why `base`. The program's
   `check_min_len_and_not_multisig` refuses it (s.15), and a program-written mint that would be 355 bytes is 357
   (rule 9a). `decodeMintBase` stays as reviewed; mint.ts adds this rule after it. (SPL mints are exactly 82.)
5. Authorities, from the tags only: tag 0 is `none`, tag 1 is `set`. The 32 bytes after a tag 0 are never read, and
   this is load-bearing (s.15, U34 settled): the programs write only the tag when an authority is revoked, so old
   revoked mints keep the old key's bytes (live: BERN, Fartcoin, the pump docs' example coin and LIBRA), while
   today's revocations leave zeros. Reading the body would reject legacy pump coins. A tag 1 with 32 zero bytes is
   `set` (an authority set to a key nobody can sign for is still not "revoked"; stricter). supply = u64 at 36,
   decimals = byte 44.
6. SPL Token, or Token-2022 of exactly 82 bytes: done, `extensions` = [].
7. Token-2022 of 166 bytes or more: bytes 82 to 164 must all be 0, else `tlv-malformed`, why `padding`, `at` = the
   first non-zero byte. Byte 165 = 1 is step 4's.
8. Exactly 166 bytes (an account type and no extension): `tlv-malformed`, why `empty`.
9. The TLV area, from i = 166 while i < length, each entry in turn:
   a. fewer than 4 bytes left (a partial header): `tlv-malformed`, why `header`, at i. This includes the one tail
      the program itself writes: a mint whose entries would end at 355 bytes is grown to 357 with 2 zero bytes
      (s.15, `adjust_len_for_multisig`). It is refused on purpose (point P27): a safe false reject, counted by
      `why` (C78), on a size a pump.fun create_v2 mint rarely reaches (238 + n bytes; 355 needs n = 117, that is name,
      symbol and uri 37 bytes together). C77's 160 live mints (VERIFIED_FACTS s.16) had n = 96 or 135 to 236, none
      in between, but their lengths (an empty uri, names to 26 bytes, symbols to 13) allow 37, so such a coin can
      exist: it is a missed coin, never a loss;
   b. this would be the 33rd entry (MINT_RULES.maxEntries 32): why `too-many`, at i;
   c. type = u16 little-endian at i, len = u16 little-endian at i + 2; i + 4 + len past the end: why `overrun`;
   d. type 0 (Uninitialized): why `type-zero`. The program's reader stops at type 0 and ignores every byte after it,
      non-zero ones too (s.15); mint.ts refuses instead (stricter, point P27): the program never writes a type-0 entry
      or gap before the end, so only a hand-made account could carry one, and what it hides is never read;
   e. a type already seen: why `duplicate`;
   f. a type 1 to 28 other than 19 whose len is not exactly EXTENSION_SIZES[type] (s.11's table: 1 is 108, 2 is 8, 3
      is 32, 4 is 65, 5 is 295, 6 is 1, 7 is 0, 8 is 1, 9 is 0, 10 is 52, 11 is 1, 12 is 32, 13 is 0, 14 is 64, 15 is 1,
      16 is 129, 17 is 64, 18 is 64, 20 is 64, 21 is 80, 22 is 64, 23 is 72, 24 is 196, 25 is 56, 26 is 33, 27 is 0, 28
      is 32): why `size`. s.15 confirms that only type 19 is variable and the program writes every other type at
      exactly its size, but its reader never compares a length with the size: mint.ts does (stricter);
   g. type 18 (MetadataPointer, 64 bytes; s.15): `authority` at value bytes 0..32 and `metadata_address` at 32..64,
      each a `MaybeNull<Address>`: 32 zero bytes is `none` (the program cannot store a zero key as Some, s.15), any
      other value is set. `target` is `none` for a null address, `self` when it equals `mint`, `other` otherwise;
   h. type 19 (TokenMetadata, variable; s.15, spl-token-metadata-interface 1.0.1): `update_authority`
      (`MaybeNull<Address>`) at value bytes 0..32, `mint` at 32..64, then `name`, `symbol`, `uri` (each a u32
      little-endian length and that many bytes), then `additional_metadata` (a u32 little-endian count, then that many
      pairs of such strings, key then value). The value length is 80 + name + symbol + uri + the sum of (8 + key +
      value) over the pairs, and the program writes the TLV length as exactly that. Every length is checked against
      the bytes left before it is used, the pair count is refused above (bytes left) / 8 before any loop, and the
      parse must end exactly at len (the program's own reader would accept trailing bytes, which it never writes:
      stricter). Each string must be valid UTF-8 (checked with a fatal decoder whose output is discarded; borsh
      refuses invalid UTF-8, so the program never writes it: stricter at no cost). Anything else: why
      `metadata-layout`, at i. The string text is never kept, logged or compared (third-party text): only the
      lengths leave;
   i. a type of 29 or more (unknown): recorded with its len, value null, and the loop goes on (its verdict is
      policy's, `extension-unknown`; the parse still refuses a malformed area behind it). The program's own reader
      fails on an unknown type (s.15), so a buyer's token account could not even be created: either way, no entry;
   j. any other known type: recorded with value null (its verdict does not depend on its value: s.17.3);
   k. i += 4 + len.
   The loop ends exactly at the account's end: 1 to 3 bytes after the last entry are a partial header (a), 4 or
   more are read as one more entry (a type 0, an overrun, or an unknown type recorded). Every refusal in the loop
   gives `at` = i, the header offset of the entry it is about (the second one for a duplicate); `empty` (rule 8) and
   every refusal that is not `tlv-malformed` give `at` null.
10. `ok: true` with the facts. No address is in them: an authority is a Presence, a key compared with the mint is
    `self` or `other`.

Why each rule is at least as strict as the token program (s.15, U30 settled; the TLV functions are the same at
program@v11.1.0, v12.0.0, `bc43ebc` and the head, so the unknown deployed commit changes nothing). The program refuses
too: a length under 82 or of 355; 83 to 165 bytes; non-zero padding at 82..165; an AccountType other than 1; a header
cut short (other than the 2-zero-byte end), a value past the end; an unknown type (at InitializeAccount); a fixed
type read at another size (`get_extension`); invalid TokenMetadata Borsh, invalid UTF-8 included. The program reads
but never writes, and mint.ts refuses (stricter, point P27): a type 0 and what follows it; a 1-byte tail; a duplicate
type (its lookups take the first); an account-level type in a mint; a fixed type at another length when nothing reads
it; TokenMetadata with trailing bytes; a 166-byte mint (InitializeMint needs the exact length, so 166 to 169 is never
a mint). The program writes, and mint.ts refuses: only the 357-byte mint with its 2-zero-byte end (rule 9a; none of
C77's 160 pump mints is that size, though their lengths allow it). The program is looser in three more ways that mint.ts does not follow (s.15): its internal Pod
path reads `is_initialized` as true on any non-zero byte and checks no COption tag, and bools read any non-zero
byte as true. mint.ts needs `is_initialized` exactly 1 and every tag exactly 0 or 1 (decodeMintBase), and neither
type 18 nor 19 holds a bool. A legitimate mint refused by an over-strict rule shows up as a reject counted by `why`
(C78), never as a pass.
The jsonParsed trap cannot arise: chain/rpc.ts fixes `encoding: 'base64'` in every call builder, and mint.ts reads
the raw bytes; a test shows an unknown type 29 is `extension-unknown` where jsonParsed would show a clean mint.

### 17.3 safety/policy.ts: extensions, authorities, metadata, mayhem

**C72 against phase 0: the stricter rule applies.** Phase 0's table allows TransferFeeConfig (1) when both fees are
at most a threshold and the config authority is null; RISK_POLICY s.3 limit 24 rejects "any transfer fee above 0
bps"; C72 requires the static checks to reject every amount-changing extension because the paper fill does not model
transfer fees or hooks. The strictest of the three applies: **type 1 is rejected whatever its rates and authorities,
0 bps and null authorities included**, as are ConfidentialTransferFeeConfig (16) and TransferHook (14, whatever its
program id and authority). Reasons beyond C72: a fee config forces TransferFeeAmount (8 bytes) onto every holder
account, so a 182-byte account would break C39's 170 (s.11); withheld fees leave `amount` and would break the holder
sum (s.17.4); no pump.fun mint carries it (s.11; none of s.15's five live create_v2 mints). So there is no "transfer fee" tunable (s.2.1's list changes, s.17.5),
and RISK_POLICY limit 24 is updated to say so (C80; stricter, no owner decision).

**The table.** Only 18 and 19 pass the extensions check, and their conditions are the metadata check's. Every
"ALLOW-IF null" of phase 0 becomes REJECT. Why: every mint the vet sees comes from pump.fun's `create` (SPL Token, no
extension) or `create_v2` (Token-2022 with exactly `18:64 19:n`, s.3, s.11 and s.15's five live mints; "always" stays
UNVERIFIED, the program being closed source, so C78's count by type watches it), because the venue check admits only
a curve at the mint's PDA or a canonical pool that pump.fun's migration made (s.16.3). An inert extension (a null
authority) still costs parse code, layouts read only from source (s.15 has no live mint with 6, 20 to 23, 26 or 28),
probe coverage and forced account extensions (C39), and
rejecting it can only lose a coin the bot was not built for. If pump.fun starts writing another type, every new coin
is rejected by that type number, which C78's count shows within the 30-minute shadow; adding it is a reviewed change.

| Type | Name (s.11 size, level) | Phase 0 | 3d | Code |
|---|---|---|---|---|
| 0 | Uninitialized (0) | ALLOW, ignore | refused by the parse | `tlv-malformed` (type-zero) |
| 1 | TransferFeeConfig (108, M) | ALLOW-IF fees under a threshold and authority null | REJECT (C72) | `extension-rejected` |
| 2 | TransferFeeAmount (8, A) | ALLOW | REJECT: an account extension in a mint | `extension-rejected` |
| 3 | MintCloseAuthority (32, M) | ALLOW-IF null | REJECT | `extension-rejected` |
| 4 | ConfidentialTransferMint (65, M) | REJECT | REJECT | `extension-rejected` |
| 5 | ConfidentialTransferAccount (295, A) | REJECT | REJECT | `extension-rejected` |
| 6 | DefaultAccountState (1, M) | ALLOW-IF initialized and freeze null | REJECT | `extension-rejected` |
| 7 | ImmutableOwner (0, A) | ALLOW | REJECT in a mint (fine on holders' accounts: holders.ts reads bytes 0..72 only) | `extension-rejected` |
| 8 | MemoTransfer (1, A) | ALLOW | REJECT in a mint | `extension-rejected` |
| 9 | NonTransferable (0, M) | REJECT | REJECT | `extension-rejected` |
| 10 | InterestBearingConfig (52, M) | REJECT | REJECT | `extension-rejected` |
| 11 | CpiGuard (1, A) | ALLOW | REJECT in a mint | `extension-rejected` |
| 12 | PermanentDelegate (32, M) | REJECT; ALLOW-IF null | REJECT | `extension-rejected` |
| 13 | NonTransferableAccount (0, A) | REJECT | REJECT | `extension-rejected` |
| 14 | TransferHook (64, M) | REJECT; ALLOW-IF null or allowlisted | REJECT (C72) | `extension-rejected` |
| 15 | TransferHookAccount (1, A) | follows 14 | REJECT | `extension-rejected` |
| 16 | ConfidentialTransferFeeConfig (129, M) | REJECT | REJECT | `extension-rejected` |
| 17 | ConfidentialTransferFeeAmount (64, A) | REJECT | REJECT | `extension-rejected` |
| 18 | MetadataPointer (64, M) | ALLOW-IF authority null, address = mint | ALLOW; conditions in the metadata check | - |
| 19 | TokenMetadata (variable, M) | ALLOW-IF update authority null | ALLOW; conditions in the metadata check | - |
| 20 | GroupPointer (64, M) | ALLOW-IF null | REJECT | `extension-rejected` |
| 21 | TokenGroup (80, M) | ALLOW-IF null | REJECT | `extension-rejected` |
| 22 | GroupMemberPointer (64, M) | ALLOW-IF null | REJECT | `extension-rejected` |
| 23 | TokenGroupMember (72, M) | ALLOW | REJECT | `extension-rejected` |
| 24 | ConfidentialMintBurn (196, M) | REJECT | REJECT | `extension-rejected` |
| 25 | ScaledUiAmount (56, M) | REJECT | REJECT | `extension-rejected` |
| 26 | Pausable (33, M) | ALLOW-IF null and not paused | REJECT | `extension-rejected` |
| 27 | PausableAccount (0, A) | follows 26 | REJECT | `extension-rejected` |
| 28 | PermissionedBurn (32, M) | ALLOW-IF null | REJECT | `extension-rejected` |
| 29 to 65,535 | unknown | REJECT | REJECT | `extension-unknown` |

**`mintChecks(p)`**, in this order, stopping after the first result that is not a pass (nothing after a failed parse
means anything):
- 'token-program': a refusal with `token-program-unknown` or `mint-malformed` rejects with that code; `internal` is
  an `error`; `tlv-malformed` and a parse that holds give a pass.
- 'extensions': `tlv-malformed` rejects; else the entries in TLV order, the first whose EXTENSION_POLICY is not
  'allow' (or whose type is 29 or more) rejects with `extension-rejected` (or `extension-unknown`); else a pass.
- 'authorities': `mint-authority` when the mint authority is set, else `freeze-authority` when the freeze authority is
  set (s.5.5 item 3; no launchpad exception); else a pass.

**`inMintMetadataCheck(f)`** (s.5.5 item 4, the Token-2022 part; 3d). Null for SPL Token: an SPL mint's metadata is
3e's Metaplex read (below). For Token-2022, in this order:
1. no type 18: `metadata-unreadable` (why `no-pointer`). A Token-2022 mint without in-mint metadata is refused, with
   no Metaplex fallback (stricter; no pump.fun mint is like that);
2. no type 19: `metadata-unreadable` (`no-metadata`);
3. the pointer's target is not `self`: `metadata-unreadable` (`pointer-elsewhere`): the metadata would live in an
   account the vet does not read;
4. the metadata's `mint` is not `self`: `metadata-unreadable` (`mint-differs`; stricter than s.5.5, which did not ask);
5. the pointer's authority or the metadata's update authority is `set`: `metadata-mutable`;
6. else a pass.
Why a set metadata is final once the mint authority is null (s.15): TokenMetadata, TokenGroup and TokenGroupMember are
the only mint extensions added after InitializeMint, each needing the mint authority, and an authority set to None
is never set again. So a create_v2 mint that passes 'authorities' and 'metadata' cannot gain an extension later.

3e (not 3d), the Metaplex part (C79, decided here from s.15, U33 settled). The vet's first batch holds the Metaplex
PDA ["metadata", Metaplex program id, mint] (s.15's seeds; one more key in the same getMultipleAccounts call, no
extra request) for **every** mint:
- SPL Token mint: the PDA must exist, be owned by the Metaplex program, and decode with s.15's layout through a new
  pure decoder in 3e (key byte 4 at 0; mint at 33..65 equal to the mint; name, symbol and uri each a u32 length within
  32, 10 and 200 bytes and the bytes left; seller fee u16; creators tag 0 or 1, a count of at most 5 when 1, 34 bytes
  each; then `primary_sale_happened` and `is_mutable`, each byte exactly 0 or 1, as borsh 0.9.3 reads them; the
  offset formula of s.15 checked against the account's length; the creator addresses skipped, never kept). Absent,
  another owner or undecodable: `metadata-unreadable`; another mint: `metadata-unreadable`; `is_mutable` 1:
  `metadata-mutable`; 0: a pass (Fartcoin and the pump docs' example coin are 0, LIBRA 1, live). The update
  authority is never null in Metaplex and is not judged: at `is_mutable` 0 the name, symbol and uri cannot change.
- Token-2022 mint: only the in-mint metadata (18 and 19) counts; a Metaplex account is never decoded, trusted or
  allowed to pass anything. pump.fun's create_v2 makes none (s.15, five creation transactions), but Metaplex's
  `SEED_AUTHORITY` can create one later for any mint whose PDA is free, even with the mint authority null, with
  whatever update authority and `is_mutable` it chooses. Decision (the stricter one): **an account at that PDA is a
  reject**, `metadata-unreadable` why `second-metadata` (two sources of a token's name that can disagree: ambiguous,
  so fail closed), counted by C78. It costs a coin only if such a PDA exists; whether any create_v2 mint has one is
  UNVERIFIED, so C79 reads a sample before 3e and C78 counts it in the shadow. If either shows real coins lost, the
  rule changes only through a reviewed change, never silently.
- 3d-3 does not change: `inMintMetadataCheck` already ignores Metaplex. 3e builds the one 'metadata' CheckResult:
  `inMintMetadataCheck`'s result unless it passed and the PDA exists, then the `second-metadata` reject; for SPL the
  Metaplex result above (`source: 'metaplex'`).

**`mayhemCheck(f, venueMayhem)`** (s.5.5 item 5) belongs here because it reads only the mint's supply and one flag:
reject `mayhem` when `venueMayhem` (the curve's or the pool's `mayhem` flag, 3c-2) or when the supply is above
PUMP_SUPPLY. "Above 1e15" rather than "equal to 2e15": anyone can burn their own tokens, which lowers a mayhem coin's
supply below 2e15, and no pump.fun coin but a mayhem one is minted above 1e15 (VERIFIED_FACTS s.3, s.11; a test pins
the constant to s.11's value).

**`accountBytesFor(f)`** (C39, used by 3e's `entryVerdictOf`): SPL Token 165; Token-2022 whose every extension is 18
or 19: 170 (165 + 1 + 4 for ImmutableOwner, s.11; 18 and 19 force no account extension); anything else null (no size
is computed for a mint whose extensions the policy rejects; 3e treats null as no verdict). An 82-byte Token-2022 mint
has no extension, so it gets 170 although the metadata check rejects it (3d-3: the size follows the extensions only).

**CheckResult numbers.** Numbers or short fixed words only; a bigint as its decimal digits; every result passes
`assertNoAddress(result, [], 'safety-check')` (a property test, s.17.7).

| Check | Result, code | numbers |
|---|---|---|
| token-program | pass | `{ program: 'spl' or 'token-2022', bytes }` |
| token-program | reject `token-program-unknown` | `{ bytes }` (the data's length; unreadable data is the `internal` row) |
| token-program | reject `mint-malformed` | `{ bytes, why }` |
| token-program | error `internal` | `{ why: 'input' }` |
| extensions | pass | `{ entries }` |
| extensions | reject `tlv-malformed` | `{ why, at }` (`at` left out when null) |
| extensions | reject `extension-rejected`, `extension-unknown` | `{ entries, type }` (the first refused type) |
| authorities | pass; reject `mint-authority`, `freeze-authority` | `{ mint: 0 or 1, freeze: 0 or 1 }` |
| metadata | pass | `{ source: 'token-2022' }` (3e: `'metaplex'`) |
| metadata | reject `metadata-unreadable` | `{ why }` (3d: `no-pointer`, `no-metadata`, `pointer-elsewhere`, `mint-differs`; 3e adds `second-metadata` and Metaplex's own) |
| metadata | reject `metadata-mutable` | `{ pointer: 0 or 1, update: 0 or 1 }` |
| metadata | error `internal` | `{}` |
| mayhem | pass; reject `mayhem` | `{ flag: 0 or 1, supply: '<digits>' }` |
| mayhem | error `internal` | `{}` |
| holders | pass | `{ accounts, queries, owners, top10Bps, largestBps, excludedBps, limit }` |
| holders | reject `top10-high` | `{ accounts, top10Bps, limit }` |
| holders | reject `holders-sum-mismatch` | `{ accounts, queries, over: 0 or 1 }` (`over` left out for a pubkey seen twice) |
| holders | reject `holders-too-many` | `{ query }` |
| holders | error `stale-read`, `read-failed` | `{ query }` |
| holders | error `internal` | `{}` |
| creator | pass; reject `creator-high` | `{ creatorBps, limit }` |
| creator | reject `creator-unreadable` | `{}` |

### 17.4 safety/holders.ts: the queries, the sum and the shares

**Queries** (`holderQueries`, s.5.6; 3a's query forms):
- SPL Token: one SizedQuery {program SPL Token, dataSize 165, slice {offset 0, length 72}, memcmp [{offset 0, the
  mint's 32 bytes}]}.
- Token-2022: (a) the same SizedQuery under Token-2022 (plain 165-byte accounts); (b) the ExtendedAccountsQuery
  {program Token-2022, minBytes 166, slice {0, 72}, memcmp [{0, the mint}, {165, [2]}]}, the memcmps in that order (3a's
  checkedExtendedQuery accepts only that). They cannot overlap: (a) is exactly 165 bytes, (b) at least 166.
- Each query is exactly what chain/rpc.ts's `checkProgramQuery` accepts (a test runs every output through it).
- Who reads: 3e's vet, `client.programAccounts(q, { priority: 'P1', feature: 'safety' })`, one query at a time in this
  order (C59), stopping at the first failure. The client already refuses an answer whose account has another owner,
  size or mint, or a slice of another length (bad-response, counted at P1), and classes 'too-large' with feature
  'safety' as 'TOKEN' (3a).

**`holdersOf(i)`**, in this order (the first that fails decides; a throw anywhere is `internal`, an error):
1. n = 1 for SPL Token, 2 for Token-2022. `answers` holds 1 to n entries; every entry but the last is ok; fewer than n
   entries means the last is a failure. `mint`, `excludeOwner` and a non-null `creator` are addresses; `supply` is a
   bigint from 1 to 2^64 - 1. Anything else: `internal` (the vet broke its contract).
2. The last answer failed: kind 'too-large' is a reject `holders-too-many` (the token's fact: very many holders; 5
   minutes in 3e's cache); kind 'stale' an error `stale-read`; any other kind an error `read-failed` (30 s). `query`
   = its position (1 or 2). A partial read (query 1 answered, query 2 failed) keeps nothing of query 1.
3. Each answer: its `contextSlot` must be a slot (never null for this method), else `internal`. The accounts of all
   answers together above HOLDER_RULES.maxAccounts (20,000): reject `holders-too-many` with the query that passed it.
   (The client's response cap binds first today; this bound is holders.ts's own memory contract, and its tests hand
   accounts in directly.)
4. Each account, re-checked against its own query (holders.ts is pure and cannot know its input came through the
   client's decoder; its tests feed it directly): owner = the query's program; `space` = 165 for an SPL query and
   Token-2022 (a), at least 166 for (b); `data.length` = 72; bytes 0..32 = the mint. Any miss: `internal`.
5. A pubkey seen before, in an earlier answer or the same one: reject `holders-sum-mismatch` (`over` null). This is real, not only a lying node: a
   Token-2022 account can grow (its owner adds an account extension) between query (a) and query (b).
6. The amounts (u64 at 64..72) summed in bigint. The sum must equal `supply` exactly (C17), else reject
   `holders-sum-mismatch` with `over` = sum above supply. This catches a node that drops an account or ignores the
   `[2]` filter, a transfer between a plain and an extended account between the two queries, and a burn after the
   mint read. A griefer can make a token unbuyable this way; that fails closed and is accepted (s.5.6).
7. The shares, every one against the **total supply**, grouped by **owner** (bytes 32..64), with exact bigint math:
   - excluded: the accounts whose owner is `excludeOwner` (the curve's or the pool's own token accounts: s.16.3
     checks the pool's vaults are owned by the pool; a curve's token account is owned by the curve PDA, which is the
     request's pool for a curve). Excluded accounts stay in the sum (step 6) and leave the shares only.
     `excludedBps` = floor(excluded x 10,000 / supply): informational, never compared, so it never overstates what
     was left out;
   - per owner (excluded owner left out): the sum of that owner's accounts. Owners sorted by sum, largest first, ties
     by the owner's base58 text ascending (deterministic). `top10Bps` = ceil(sum of the 10 largest owners x 10,000 /
     supply); `largestBps` = ceil(the largest owner x 10,000 / supply); both 0 when no owner is left;
   - `creatorBps` = ceil(the sum of every account whose owner is `creator` x 10,000 / supply), whether or not that
     owner is also excluded (stricter), or null when `creator` is null. The creator's accounts also count in the
     top 10;
   - `owners` = distinct non-excluded owners with a positive balance.
   Rounding up is the stricter direction for every share compared with a maximum. By owner is stricter than by
   account (one wallet's several accounts count once, together).
8. `HolderStats`: `accounts` = every account in the answers (excluded and zero balances included); `queries` = n;
   `slotFrom` / `slotTo` = the lowest and highest context slot of the answers; the rest as step 7. No slot-spread
   rule between the two queries: the exact sum is the consistency check, and the client's minimum-context-slot mark
   only rises (point P36).
9. `holders`: every non-excluded account with a positive amount, as HolderAccount with its owner's rank, sorted by
   amount, largest first, ties by account text. It is the only output holding addresses: 3e passes it to 3f's probe
   in the same call and nowhere else (D13; s.5.7 candidates are rank above 10 and owner not the creator). Only
   HolderStats and the CheckResults leave the vet.

**`holderChecks(o, limits)`** (policy.ts):
- not ok: one 'holders' CheckResult with the outcome's result and code (s.17.3's table); no 'creator' result.
- ok: 'holders' passes when `top10Bps` is under `limits.maxTop10ShareBps`, else `top10-high` (and nothing after it,
  s.17.1 and s.17.7; made explicit in s.17.10); then, only after a pass, 'creator':
  `creatorBps` null is `creator-unreadable` (C31: both pump layouts have the field, so a zero key always rejects);
  `creatorBps` under `limits.maxCreatorShareBps` passes, else `creator-high`.
- "Under", as s.5.5 and s.5.6 say, on the rounded-up share: ceil(s) < L, so a share at the limit rejects (and a true
  share within 1 bps below it too: stricter by under 1 bps). A limit of 0 rejects every token, the safer end of its
  bounds (point P32).
- Limits that are not safe integers from 0 to 10,000: an `internal` error for both checks (never a throw).

### 17.5 The `safety` tunables and their bounds

| Name | Unit | Placeholder in git (D2) | Bounds (caps.ts) | Safer | AI | Used by |
|---|---|---|---|---|---|---|
| `safety.maxTop10ShareBps` | bps of the supply | 3,000 | [1,000, 5,000] | down | safer only | 3d `holderChecks` |
| `safety.maxCreatorShareBps` | bps of the supply | 500 | [0, 1,000] | down | safer only | 3d `holderChecks` |
| `safety.minLiquidityLamports` | lamports (the real payable SOL, `quoteReserve`) | 5 SOL | [1 SOL, 2,000 SOL] | up | safer only | 3e liquidity (s.5.5 item 7) |
| `safety.maxProbeLossBps` | bps of the probe's quote | 100 | [0, 500] | down | safer only | 3f (s.5.7 step 5) |

Why these bounds: the shares match `launch.maxTop10ShareBps` and `launch.maxCreatorShareBps` (RISK_POLICY s.12),
which a launch entry then also needs (the stricter of the two applies, Phase 4). The liquidity floor of 1 SOL is the
pool-share limit's own floor at the 0.01 SOL minimum trade (limit 7: 0.5% of 2 x the real reserve); its ceiling
matches `momentum.minLiquidityLamports`. A probe loss beyond the quote should be about 0 once every fee is in the
exact math (3c-1) and every amount-changing extension is rejected, so 5% is a generous ceiling and 0 the strictest.
All four are added in 3d-1, in one permission prompt, though two are first read in 3e and 3f: one prompt instead of
three (D17), and an unused bound gates nothing. No HARD_CAPS entry is added: these bounds are themselves the hard
limit for /set and the AI, as for the strategy groups. No `transfer fee` value (s.17.3).

The exact change to **config/caps.ts** (the main session makes it, behind the owner's permission prompt):

```diff
   paper: {
     pFailBps: [2_000, 9_500],
     extraLatencyMs: [2_000, 10_000],
     competitionBpsPerLeg: [50, 300],
   },
+  // Phase 3 step 3d (PHASE3_DESIGN s.17.5): the safety checks' thresholds, the same for every strategy. The AI moves
+  // them only the safer way (RISK_POLICY s.12); the values in git are placeholders (D2).
+  safety: {
+    maxTop10ShareBps: [1_000, 5_000], // the 10 largest holders by owner, the curve or pool left out, of the supply
+    maxCreatorShareBps: [0, 1_000], // the creator's accounts summed, of the supply
+    minLiquidityLamports: [1n * SOL, 2_000n * SOL], // the real SOL the venue can pay out (quoteReserve)
+    maxProbeLossBps: [0, 500], // a simulated sell's loss against its quote (3f)
+  },
 } as const);
```

The one line for the owner before the prompt: "This adds four new safety limits (largest holders' share, creator's
share, minimum pool money, simulated-sale loss) to config/caps.ts; it changes no existing limit and loosens nothing."

The change to **config/tunables.ts** (no prompt; same commit):

```diff
   'paper.competitionBpsPerLeg': PESSIMISTIC,
+  'safety.maxTop10ShareBps': LOWER_ONLY,
+  'safety.maxCreatorShareBps': LOWER_ONLY,
+  'safety.minLiquidityLamports': RAISE_ONLY,
+  'safety.maxProbeLossBps': LOWER_ONLY,
 });
@@
- * a 30-minute time stop under +10%; the paper model at its floors). The strategy values are
- * placeholders inside their bounds (decision D2: tuned values live only in the server file and the
- * database), to be set by quant-strategist in Phase 4.
+ * a 30-minute time stop under +10%; the paper model at its floors). The strategy and safety values
+ * are placeholders inside their bounds (decision D2: tuned values live only in the server file and
+ * the database), to be set by quant-strategist in Phase 4 (the safety ones with risk-guardian).
@@
   paper: {
     pFailBps: 2_000,
     extraLatencyMs: 2_000,
     competitionBpsPerLeg: 50,
   },
+  safety: {
+    maxTop10ShareBps: 3_000,
+    maxCreatorShareBps: 500,
+    minLiquidityLamports: 5n * SOL,
+    maxProbeLossBps: 100,
+  },
 });
```

(Main session, P38) config/changes.ts: while live trading is possible, a `safety` value moving any way but the safer
one waits 24 hours, as a `risk` or `exits` value does (`plan`'s group test gains 'safety'; the file's header and the
two plan comments say so; RISK_POLICY s.12's "How the code applies" too). Without it a looser safety threshold would
apply at once while live, and demote no strategy (`strategyOf` is null for the group). Stricter; tests in
changes.test.ts (a riskier safety value waits, a safer one applies, both not live apply at once, no demotion).

`safety` comes last, so the stored JSON's order of every earlier group is unchanged; `strategyOf` already returns
null for it (a shared group). A stored set or a server file without `safety` is refused by `checkTunables` (fail
closed: the bot does not start on it). No stored set exists yet (nothing has written fomo-bot/data, C36), so no
migration is needed; the Phase 7 guide's server file must hold the group. Tests that change with it:
caps.test.ts (36 bounds become 40; the four pinned; RISK_POLICY s.12's list), tunables.test.ts (the rules, defaults
inside bounds, the stored form's round trip with the lamports as digits, a set without `safety` refused).
RISK_POLICY s.12 gains the row "safety: maxTop10Share [10%, 50%], maxCreatorShare [0%, 10%], maxProbeLoss [0%, 5%] /
minLiquidity [1, 2,000] SOL | as listed | lower only / raise only", and s.3 limit 24 reads "every Token-2022
extension but metadata pointer and token metadata (so every transfer fee, 0 bps included)" (C80).

### 17.6 Architecture rules, fixtures, failure modes, what stays UNVERIFIED

**Rules** (tests/architecture/import-graph.test.ts):
- A1 holds as built: safety/ is pure, may import core/, chain/ and venues/ (and config/caps.ts), never
  config/tunables.ts at run time (types are fine; its canary exists).
- A11 (new, 3d-2, extended in 3d-3): the runtime imports of safety/mint.ts, safety/policy.ts and safety/holders.ts
  come only from core/encode.ts, core/solana.ts, venues/bytes.ts, venues/spl.ts, venues/programs.ts and each other
  (mint.ts and holders.ts import nothing from policy.ts); chain/, config/ and the rest as types only. The vet reads,
  these files only judge. Canaries: holders.ts importing `createReadClient` from chain/client.ts; policy.ts importing
  `checkTunables` from config/tunables.ts; mint.ts importing chain/rpc.ts's `calls`; a default, a namespace and a
  dynamic import of an allowed file still pass only by name. Passing cases: `import type { ReadClient }`, the
  allowed files by name.
- A3 unchanged: none of the three calls `simulate`. A5 unchanged: execution/, exits/, risk/, strategies/ import none
  of them at run time.
- A6: no new allowlist entry. Every 3d fixture is synthetic (below). If a test-engineer wants a public mint's real
  key, it joins the allowlist with its reason as a reviewed change; recommended: none.

**Fixtures** (tests/fixtures/safety/, built from bytes at run time, keys through the `synth` helper of s.7, no
64-hex or 64-base64 runs): `buildMint({ program, supply, decimals, mintAuthority, freezeAuthority, tlv, padding,
accountType, trailing, authorityBodies })` (`authorityBodies`: the 32 bytes written after a tag 0, zero or not),
`buildMetadataPointer`, `buildTokenMetadata` (s.15's layout; strings of synthetic text and lengths, valid UTF-8 unless
a test says otherwise; its length checked against 80 + name + symbol + uri + the pairs), `buildHolderAnswer({ program, query, accounts: [{ owner, amount, space }], slot })` and
`holderFailure(kind)`. Shapes taken from s.11's live sizes and phase 0's rows, named in the provenance line in words
only (for example "the TLV shape of PYUSD as recorded in VERIFIED_FACTS s.11, 2026-11-30"), never with the real
mint, authority or metadata text:

| Fixture | Shape | Expected |
|---|---|---|
| pump create_v2 | Token-2022, 391 B, TLV `18:64 19:153`, pointer authority none and target self, update authority none, metadata mint self, 0 pairs, zero authority bodies, supply 1e15; also at 425 B (`19:187`, s.15's largest live) | every 3d check passes; `accountBytesFor` 170 |
| mayhem create_v2 | the same, supply 2e15; and supply 1e15 with the venue flag | `mayhem` |
| legacy pump (the Fartcoin shape) | SPL, 82 B, both tags 0, a non-zero mint-authority body (s.15: revoked by an older program) | passes; metadata check null (3e's); 165 |
| old revoked Token-2022 | the create_v2 shape with non-zero bodies under both tags 0 | passes (the body is never read) |
| the 357-byte end | Token-2022 entries ending at 355, then 2 zero bytes (s.15) | `tlv-malformed`, why `header` (P27) |
| Multisig size | Token-2022, 355 B | `mint-malformed`, why `base` |
| USDC shape | SPL, mint and freeze authority set | `mint-authority` |
| TUCAT shape | SPL, freeze authority set | `freeze-authority` |
| PYUSD shape | Token-2022, 866 B, `3:32 12:32 1:108 4:65 16:129 14:64 18:64 19:174` | `extension-rejected`, type 3 |
| BERN shape | Token-2022, 278 B, `1:108`, both fees 0 and authorities none | `extension-rejected`, type 1 (C72) |
| permanent delegate (the RED mechanism) | `12:32`, delegate none | `extension-rejected`, type 12 |
| default-frozen | `6:1` value 2, freeze authority set | `extension-rejected`, type 6 |
| unknown type | create_v2 plus `29:0` | `extension-unknown` (the jsonParsed trap) |
| malformed areas | padding byte at 82 and at 164; 166 B; a 1-, 2- and 3-byte tail; an overrun by 1; `0:0`, and `0:0` followed by a non-zero byte (what the program would ignore, s.15); `18` twice; `18:63`, `18:65`; each fixed type at its size and one off; a TokenMetadata string past its end, one trailing byte, a pair count of 2^32 - 1, an invalid UTF-8 byte in name, in uri and in a pair's value; 33 entries | `tlv-malformed` with its `why` |
| loose base bytes | `is_initialized` 2; a COption tag 2 and a tag `[1,0,0,1]` (s.15: the program's Pod path reads non-zero as true and checks no tag) | `mint-malformed`, why `base` |
| holder answers | SPL 165; Token-2022 plain 165 and extended 170, 174, 175, 182 (s.11's sizes); a sum short by 1 and over by 1; an account in both answers; too-large on query 1 and on query 2; stale; 20,001 accounts | s.17.4's codes |
| a creator dump | the creator holding 5.01% of the supply (synthetic, U28) | `creator-high` at a limit of 500 |

**Failure modes** (s.8 still holds; these are 3d's):

| What fails | Detected by | What the bot does |
|---|---|---|
| a mint read as jsonParsed (an unknown type silently dropped) | cannot happen: base64 is fixed in chain/rpc.ts; mint.ts reads raw bytes | - |
| a mint not owned by a token program | parseMint | `token-program-unknown` reject |
| a sliced or short mint read | `space` against the data | `mint-malformed` |
| a bad COption tag, an uninitialized mint, supply 0, a wrong size | decodeMintBase | `mint-malformed` |
| a 355-byte Token-2022 account (Multisig::LEN) | parseMint rule 4a | `mint-malformed` |
| a revoked authority whose old key bytes remain (s.15: every older revocation) | nothing: the body under tag 0 is never read | the authority counts as `none`, as the program reads it |
| bad padding, an empty area, a partial header (the program's own 357-byte end included), an overrun, type 0, a type twice, a wrong fixed size, a bad TokenMetadata (invalid UTF-8 included), over 32 entries | parseMint | `tlv-malformed` with its why |
| any extension but 18 and 19 (C72) | EXTENSION_POLICY | `extension-rejected` or `extension-unknown`, counted by type (C78) |
| pump.fun starts writing a new extension type | every new coin rejected by that type | entries stop for new coins (fail closed); the count by type shows it; a reviewed change |
| a mint or freeze authority set | mintChecks | `mint-authority`, `freeze-authority` |
| in-mint metadata missing, pointing elsewhere, or of another mint | inMintMetadataCheck | `metadata-unreadable` |
| a pointer or update authority still set | inMintMetadataCheck | `metadata-mutable` |
| a mayhem coin (flag, or supply above 1e15) | mayhemCheck | `mayhem` (4 of s.15's 5 newest creates were mayhem: most new coins end here, counted by C78) |
| a Metaplex account seeded later for a create_v2 mint (3e) | 3e's read of the PDA for every mint | `metadata-unreadable`, why `second-metadata` (C79) |
| a holder query too large | 'too-large' ('TOKEN' class) | `holders-too-many` reject; never RPC_ERRORS |
| a holder query stale or failed | the client's failure | `stale-read` / `read-failed` error, 30 s; counted at P1 by FAILURE_RULES |
| a node that ignores a filter or answers another query | the client (bad-response); holders.ts's re-check | `read-failed`; `internal` if it ever got past the client |
| an account grows between the two queries | the pubkey seen twice | `holders-sum-mismatch` |
| a transfer across the two queries, a burn after the mint read, a dropped account | the exact sum | `holders-sum-mismatch` (a griefer can cause it; accepted) |
| more accounts than holders.ts keeps | maxAccounts | `holders-too-many` |
| top 10 or the creator above its limit | holderChecks | `top10-high`, `creator-high` |
| the creator unreadable (zero key) | holderChecks (C31) | `creator-unreadable` |
| a hostile input (a throwing getter, a wrong type) | each function's own catch | `internal` error, never a throw |
| the safety tunables missing from a stored or server set | checkTunables | the set is refused: the bot does not start on it |

No row touches an exit: exits never call safety/ (s.8).

**Settled by VERIFIED_FACTS s.15 (2026-12-09):** U30 (the TLV rules, the same in every candidate build), U31 (the
18 and 19 layouts, the null and bool encodings), U33 (Metaplex's layout, PDA and who can create one) and U34 (the
COption body: not zeroed by older revocations, which makes rule 5 load-bearing). U32 is settled in part: five live
create_v2 mints, four of them mayhem, all exactly `18:64 19:n`, both metadata authorities null, pointer target and
metadata mint the mint itself, nothing after.

**Still UNVERIFIED after s.15, each designed around** (read-only checks, no person's address recorded):
- which token-2022 commit the 2026-10-23 deploy (slot 460,497,271) was built from. Designed around: the TLV rules are
  the same in every candidate (v11.1.0, v12.0.0, `bc43ebc`, the head). To confirm: compare the on-chain program hash
  with a verified build. Not blocking.
- live mints carrying types 6, 20 to 23, 26 or 28 (layouts from the source and the official JS client only).
  Designed around: all are rejected whatever their values, so no verdict reads those layouts.
- a live 357-byte mint (the 355 rule is from the source only). Designed around: rule 9a refuses it either way.
- whether p-token zeroes a COption body when it revokes. Designed around: the body is never read (rule 5).
- that pump.fun's create_v2 always writes exactly `18:64 19:n` and nulls both metadata authorities (5 of 5; closed
  source). Designed around: any other set or a set authority rejects, counted by type and code (C78); C77 re-reads a
  larger sample before 3d-3 is final.
- whether any create_v2 mint carries a Metaplex PDA seeded later, and that System refuses to create an existing
  Metaplex PDA a second time (MEDIUM). Designed around: 3e rejects a create_v2 mint with any account at its PDA
  (s.17.3, C79), and for SPL mints a seeder cannot replace the PDA pump made at creation; C79 reads a sample before 3e.
- which commit Metaplex's 2025-11-17 deploy came from (its layout files unchanged since 2024-10-23, three live
  accounts agree). Designed around: 3e's decoder refuses any account that does not decode exactly.

**Conditions added** (to s.6's list):

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C77 | s.17.6 | U30, U31 recorded in VERIFIED_FACTS s.15 (met), U32 in part (5 mints); at 3d-3 a fresh read-only sample of recent create_v2 mints (aim 50, mayhem ones included; base64 getMultipleAccounts, as s.15's method) parsed in the scratchpad by 3d-3's parseMint, mintChecks, inMintMetadataCheck and mayhemCheck (counts only, P7; no address kept): every one passes every check but `mayhem`, the mayhem ones reject on `mayhem` only, and each recorded public non-pump mint (s.11) gets its expected code. Any create_v2 mint that fails another check stops 3d-3 for a design review | 3d-3 | recorded in 3d-3's "as built" notes before R2 |
| C78 | s.17.3, s.17.6 | each 3d code counted, `tlv-malformed` and `mint-malformed` by `why`, `extension-rejected` by type number, `mayhem` against all creates seen (4 of s.15's 5 newest creates were mayhem: the shadow shows the share the mayhem rule removes), `metadata-unreadable` by `why` (`second-metadata` included, 3e), `holders-sum-mismatch` per vet, in the 30-minute shadow (s.2.3 item 5) and the soak; a rule that rejects nearly every coin is a finding for the architect, never loosened without review | 3h; the shadow | app/health.ts counters; STATUS records the counts |
| C79 | s.17.4, s.17.3 | 3e's vet: holder queries one at a time at P1 `safety` in holderQueries' order, stopping at the first failure (C59); `excludeOwner` = the request's pool; `creator` from the decoded curve or pool; every other read's 'stale' to `stale-read`, the rest to `read-failed`; the Metaplex PDA in the first batch for every mint (s.15's seeds): for SPL decoded with s.15's layout to `is_mutable` 0 (s.17.3), for Token-2022 any account there a `second-metadata` reject; before 3e, a read-only count of PDAs present on a sample of recent create_v2 mints (none of s.15's five was read), recorded in 3e's notes; `tokenAccountBytes` from `accountBytesFor` (C39); the holder list to the probe only, in the same call (D13) | 3e | tests in 3e |
| C80 | s.17.3, s.17.5 | RISK_POLICY s.3 limit 24 and s.12 updated in the same commit as 3d-1's caps.ts change; risk-guardian checks both | 3d-1 | the docs in that commit |

### 17.7 The split of 3d, and the tests to write first

Three parts, each with tests first, its own commit, its own planted-bug run, "as built" notes here and TEST_PLAN s.3,
and D14's full review. All are **M**. R2 reviews them after 3c-1 to 3c-3, in this order, each its own commit range.
The order puts the owner's prompt first, then the part that needs no s.15 fact, then the one that does (s.15 is now
recorded, so 3d-3 waits only for 3d-2 and C77's fresh sample).

| Step | M | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|---|
| 3d-1 | M | config/caps.ts (the owner's permission prompt, s.17.5's diff exactly), config/tunables.ts, their tests; RISK_POLICY s.3 limit 24 and s.12 (C80) | 40 bounds; the four pinned to s.17.5 (P: a max raised by one, a min lowered by one); each rule's direction (P: RAISE_ONLY on a share, LOWER_ONLY on the liquidity); defaults inside their bounds (P: a default outside); the stored form's round trip, lamports as digits (P); a set without `safety` refused (P); `strategyOf` null for the group; `changeSafety` per direction | the owner's prompt |
| 3d-2 | M | safety/holders.ts; safety/policy.ts with `holderChecks`; rule A11 for these two; the holder fixtures | each query exact and through checkProgramQuery (P: dataSize 170, phase 0's slice 32..72, no mint memcmp, the extended memcmps swapped or `[1]`, one Token-2022 query only); the answers-count contract (P); too-large on query 1 and 2 is `holders-too-many` (P: mapped to read-failed), stale is `stale-read`, others `read-failed` (P); a partial read keeps nothing (P); each re-check removed in turn (P: owner, space 165 against 166, slice length, mint); a pubkey in both answers (P); the sum short by 1 and over by 1 (P), excluded accounts still summed (P); exclusion by owner, not by account (P); top 10 by owner (P: by account), the 10th and 11th owner (P: 9 or 11), ties; ceil (P: floor) against an independent bigint reference; the total supply as denominator (P: the non-excluded sum); creator summed over its accounts, null kept null (P: 0), counted in the top 10; `owners` (P: zero balances counted); maxAccounts at 20,000 and 20,001 (P); `slotFrom`/`slotTo` (P: swapped); the holder list: no excluded or zero account, rank, order; a share at the limit rejects and one bps under it passes, for both checks (P: `<=`); the top-10 limit used for the creator (P); the creator check absent after a failed holders check; limits out of range are `internal`; never a throw on a throwing getter (property); every CheckResult passes assertNoAddress (property); stats independent of the order of accounts and of which answer holds an account (property) | 3d-1; 3a's query forms |
| 3d-3 | M | safety/mint.ts; policy.ts's `mintChecks`, `inMintMetadataCheck`, `mayhemCheck`, `accountBytesFor`; rule A11 for mint.ts; the mint fixtures; C77 | every rule of s.17.2 at its edge, in order (P each: owner, space, 355 B (rule 4a removed), padding at 82 and 164, 166 B, tails of 1 to 3 bytes and the 357-byte end (P: a zero tail accepted as the program does), overrun by 1, type 0 and type 0 followed by non-zero bytes (P: stop at type 0 as the program does), a duplicate, 32 and 33 entries, u16 read big-endian); EXTENSION_SIZES pinned to s.11 and s.15 (P: any size one off) and each fixed type at its size and size + 1; 18's fields at 0..32 and 32..64 (P: authority and address swapped, self and other inverted, a null address read as `other`); 19's layout (P: a length unchecked, the pair count unbounded, a trailing byte accepted, update authority inverted, the metadata's mint ignored, invalid UTF-8 accepted, the length formula off by one); a tag 1 with a zero key is `set` (P); a non-zero body under tag 0 is `none` and passes (P: the body read, which rejects the Fartcoin shape); the EXTENSION_POLICY table, all 29 rows and 29, 255 and 65,535 (P: any row flipped, unknown allowed); the first refused type in TLV order (P); the jsonParsed-trap fixture; the check order and stop rules of `mintChecks` (P); metadata steps 1 to 5 in order (P); mayhem at 1e15 passes and 1e15 + 1 rejects, the flag alone rejects (P); `accountBytesFor` 165, 170, null (P); s.17.6's fixtures each to its code; parseMint never throws on random bytes of 0 to 2,000 bytes under either owner (property), and one changed byte in any header, tag, padding or type field never turns a reject into a pass or a pass into a pass with other facts (property) | 3d-2; s.15 (recorded); C77's fresh sample |

### 17.8 Design points for the reviewers, differences from s.5.5 and s.5.6, conditions, owner questions

Design points (each follows or tightens what was approved):
- P26, only types 18 and 19 pass. Stricter than phase 0 on 1, 3, 6, 7, 8, 11, 12, 14, 20 to 23, 26 and 28; stricter
  than RISK_POLICY limit 24 on 1. Costs nothing the venue check can admit (s.15: 5 of 5 live create_v2 mints carry
  only 18 and 19; "always" is counted by C78 and re-sampled by C77).
- P27, type 0 and anything after it, any trailing bytes and a 166-byte mint are refused, also a duplicate type, an
  account-level type in a mint, a fixed type at another length, TokenMetadata with trailing bytes or invalid UTF-8,
  `is_initialized` other than 1 and a COption tag other than 0 or 1: all stricter than the program's readers (s.15),
  none a layout the program writes. One refusal is a layout the program does write: the 357-byte mint with 2 zero
  bytes after its last entry (rule 9a). Kept as a safe false reject (a missed coin, never a loss), and C78 counts it
  by `why`. C77 (VERIFIED_FACTS s.16) weakened the first reason given here: no pump mint of its 160 reached 355 bytes of
  entries, but the name, symbol and uri lengths it saw allow one (n = 117). Accepting exactly 2 zero bytes at 357 is
  a loosening for the reviewers, not done. A 355-byte account is refused, as the program refuses it (rule 4a).
- P28, a COption's body under tag 0 is never read, as the programs read it; s.15 shows older revocations kept the
  key's bytes, so reading it would reject legacy pump coins (a test plants that bug). A tag 1 with a zero key is `set`
  (stricter).
- P29, Token-2022 metadata must be in the mint with both 18 and 19, and the metadata's `mint` must be the mint
  (stricter than s.5.5 item 4). For a Token-2022 mint a Metaplex account never counts: any account at its PDA is a
  `second-metadata` reject in 3e (stricter; s.15 shows Metaplex's seed authority can create one later with any
  update authority). The SPL (Metaplex) part is 3e's, with s.15's layout (C79). 3d-3 is unchanged by it.
- P30, mayhem by a supply above 1e15 (a constant from VERIFIED_FACTS s.11, pinned by a test) instead of "a 2B supply":
  a burn cannot hide a mayhem coin.
- P31, the shares are of the total supply, by owner, rounded up, and only the request's pool is excluded. By owner
  and rounding up are stricter than s.5.6; excluding only the venue's own accounts is stricter than phase 0's list
  (burn addresses, the mayhem vault). The denominator is the reviewers' to question: "of the supply not in the
  venue" would be stricter still and would reject most young curves at today's placeholders; the total supply is
  what the existing `launch` shares mean.
- P32, "under the limit" on the rounded-up share, as s.5.5 and s.5.6 say (the main session's choice over the
  architect's "at most", which passed a share exactly at the limit: the approved text is kept, never loosened). A
  share at the limit rejects; a limit of 0 rejects every token.
- P33, holders.ts re-checks each account although the client's decoder already did: its tests hand it accounts
  directly, so the checks are its own contract, not a repeat (D14). The cross-answer duplicate is new and real (a
  Token-2022 account can grow between the queries).
- P34, the four safety tunables come in one prompt in 3d-1 though two are first read in 3e and 3f; no transfer-fee
  tunable exists.
- P35, s.3's types gain `HolderAccount.rank` and `HolderStats.owners` (numbers; `owners` for Phase 4's minimum
  holders).
- P36, no slot-spread rule between the two holder queries: the exact sum catches any movement across them, the
  client's minimum-context-slot mark only rises, and `slotFrom`/`slotTo` are recorded.
- P37, a 'stale' failure is `stale-read` (s.3's code had no rule); every other read failure `read-failed`, both
  errors with the 30 s TTL.
- P38 (main session), a live loosening of a `safety` value waits 24 hours, as `risk` and `exits` values do
  (config/changes.ts; s.17.5). Stricter.

Against s.5.5 and s.5.6: stricter in P26 to P33; looser in none. Unchanged: the raw read, the
COption tags 0 or 1, padding, AccountType 1 at 165, TLV from 166, the two Token-2022 queries, the exact sum,
'too-large' as `holders-too-many`, the curve's or pool's accounts excluded, the creator's accounts summed, only
HolderStats leaving the vet.

Conditions: C17 met by 3d-2; C72 met by 3d-3 for the static checks (type 1 rejected at 0 bps with null authorities,
a test) and by 3e through the real entry step; C31's rule is in 3d-2's `holderChecks`, its wiring 3e's (C79); C39's
size comes from 3d-3's `accountBytesFor`, used by 3e. New: C77 to C80 (s.17.6).

Owner questions: none. The prompt in 3d-1 adds limits and loosens none; its one line is in s.17.5. For the owner to
know (STATUS, plain English, no decision): "The safety check now refuses every token with any special Token-2022
feature except the name-and-picture data that pump.fun itself writes, so a token with a transfer tax is refused even
at 0%."

### 17.9 As built in step 3d-1 (2026-12-09; UNREVIEWED, to review R2)

Built as s.17.5 says, with these notes for the reviewers:
1. Files: config/caps.ts gains the `safety` group exactly as s.17.5's diff (behind the owner's permission prompt,
   approved); config/tunables.ts its four rules, the four placeholders and the doc comment; config/changes.ts P38
   (`plan`'s group test gains 'safety'; the file's header and the two plan comments say so); RISK_POLICY s.3 limit 24
   and s.12 (the row and "How the code applies"). VERIFIED_FACTS s.15 and docs/research/phase3d-extensions.md (the
   researcher's, on which s.17 rests) come in the same commit. No HARD_CAPS change (a test pins all 47 limits and
   their values); no new dependency; no stored set to migrate (C36).
2. Tests first, honestly: written by the test-engineer from s.17.5 and P38 without reading the code; it found no
   code bug. Its readings of the points the contract leaves open agree with the code: "live" is the arm flag or any
   strategy live (RISK_POLICY s.12), tested armed only, one strategy live, both, and all three; a rollback's changes
   are compared sorted by path; the server file is tested through `checkTunables` and `decodeTunables`; for an AI
   proposal far in the riskier direction only the refusal is asserted, not which of 'wrong-direction' or
   'change-too-large' wins.
   - tests/unit/config/caps.test.ts (+6): 40 bounds; the four pinned to s.17.5; RISK_POLICY s.12's list; the 47
     HARD_CAPS unchanged.
   - tests/unit/config/tunables.test.ts (+13): each rule's direction; the placeholders inside their bounds; the
     stored form's round trip with the lamports as digits; a set or a stored row without `safety`, with a value out
     of bounds or an extra key, refused; `strategyOf` null for the group.
   - tests/unit/config/changes.test.ts (+12): P38 per direction, live and not live, each way of being live, as a
     risk value in every context; a waiting row applies when due and not a millisecond before, and /cancel or a new
     /set replaces it; no demotion and no restarted count by a safety value; AI proposals only the safer way and at
     most a quarter; /rollback: each looser safety field waits while live, each safer one applies at once.
   - Older tests that counted 36 values, changed with it: caps.test.ts and storage/config-tree.test.ts (40), and
     tests/property/config/changes.property.test.ts (the main session, after the full suite showed it): the policy
     table gains the four values, the group list gains `safety`, and "a pending row" and "nothing looser at once while
     live" now hold for the risk, exit and safety groups.
3. Planted bugs: 10 (s.17.7's 3d-1 row, against tunables.ts and changes.ts: each rule's direction, each placeholder
   outside its bounds, the top-10 placeholder moved, P38 removed), 10 caught, run against the three config test files.
   config/caps.ts is not planted by ops/mutate.py: the guard hook asks the owner before any edit of it, and a run
   rewrites the file in place. Its bounds were planted instead by the test-engineer in a scratch copy of src/ (each
   max raised by one, each non-zero min lowered by one), with 12 more there (the rules and placeholders again,
   lamports written or read as a JSON number, a set without `safety` filled in by `checkTunables` or by decode, the
   safety values not bound-checked or extra keys kept, P38 missing, a safety change demoting the live strategies):
   22 of 22 caught. The real src/ was never edited by that run.
4. Checks (2026-12-09): typecheck, lockfile, 3,115 of 3,115 with the coverage gate (99.72% lines; caps.ts and
   tunables.ts 100%, changes.ts 100% of lines); the root pytest, ruff, mypy and guard-hook tests (47 of 47).

### 17.10 As built in step 3d-2 (2026-12-13; UNREVIEWED, to review R2)

Built as s.17.1 and s.17.4 say, with these notes for the reviewers:
1. Files: safety/holders.ts (HOLDER_RULES, holderQueries, holdersOf, the HolderStats, HolderAccount and
   HoldersOutcome types) and safety/policy.ts (s.3's SafetyCheck, RejectCode and CheckResult, the one place they are
   defined; SafetyLimits; holderChecks). Rule A11 for both was already in tests/architecture/import-graph.test.ts
   with its canary (d5d2416). No new dependency; nothing calls these files yet (3e's vet will).
2. holders.ts follows s.17.4's nine steps, with steps 3 and 4 each finished over every answer and every account
   before the next step starts (every slot, then the 20,000 bound over the answers together, then each account
   against its own query), so a bound or a malformed account in answer 2 is found before anything of answer 1 is
   summed. Every field of the input and of each answer and account is read once, and the 72 bytes are copied before
   they are read.
3. Tests first, honestly: written by the test-engineer from s.17.1, s.17.3, s.17.4, s.17.6 to s.17.8 without reading
   the code (D14). It stopped on the account's usage limit before its report (the work was saved as text in
   docs/handoff/ in d5d2416 and moved back here). Its first run: 115 tests, 110 passing; the 5 failures were two
   genuine bugs in holderChecks, both fixed:
   (a) a 'creator' result came after a `top10-high` reject; s.17.1 ("then 'creator' when the holders passed") and
       s.17.7 ("the creator check absent after a failed holders check") say no. Now a `top10-high` is the one
       result. s.17.4's holderChecks bullet now says so too (it read "then 'creator'").
   (b) an ok outcome whose `creatorBps` was undefined was read as 0 (`creatorBps ?? 0`); only null or a count is
       HolderStats, so it is now one 'holders' `internal` error.
   The test files name their readings of the points the contract leaves open, each where it is tested:
   - text order (ties of owners and of accounts) is the code-unit order of the base58 text, never localeCompare;
   - `rank` is the owner's 1-based place in step 7's order (ties by owner text), so tied owners get different ranks;
   - every returned object is frozen, the queries' slices and memcmp entries too (the bytes excepted);
   - "a throwing getter anywhere gives one 'holders' error internal" includes a getter on the limits object;
   - a failed outcome fits s.17.3's table only with its code's result, `query` 1 or 2 where the table has it, and
     for a mismatch `accounts` a count, `queries` 1 or 2 and `over` a boolean or null; anything else is `internal`.
4. Fixtures: tests/unit/safety/holder-fixtures.ts (synthetic worlds: every key made at run time by
   pool-fixtures.ts's synthKey, the account sizes VERIFIED_FACTS s.11's live shapes) and holder-ref.ts (an independent
   bigint reference of holdersOf and holderChecks, written from the contract), in tests/unit/safety/ by the repo's
   convention (fixtures beside their tests) rather than s.17.6's tests/fixtures/safety/.
   - tests/unit/safety/holders.test.ts (69): the queries exact and through checkProgramQuery; the
     answers-count contract; each failure kind to its code and query; the 20,000 bound; each re-check; a pubkey seen
     twice; the sum short and over by one; exclusion and the top 10 by owner, the 10th and 11th owner, ties; ceil
     against the reference; the creator summed, null kept null; `owners`; the slots; the holder list.
   - tests/unit/safety/policy.test.ts (34): s.3's types pinned by tsc; every row of s.17.3's holders and
     creator table; a share at the limit and one bps under it; the creator check only after a passing holders check;
     limits out of range; outcomes that break the contract; end to end from holdersOf.
   - tests/property/safety/holders.property.test.ts (12): holdersOf equals the reference on random worlds, does
     not depend on the order of accounts nor on which Token-2022 answer holds one, never throws on hostile input;
     holderChecks never throws, equals the reference, and every result is frozen and passes assertNoAddress;
     holderQueries on random mints.
5. Planted bugs (ops/mutate.py against the two unit test files): 70, 70 caught, none survived. They are s.17.7's
   3d-2 row (67, written with the code, each text checked unique), three of them rewritten for the fixed code, and
   three more: a 'creator' result after a `top10-high` (fix a), an undefined `creatorBps` accepted (fix b), a
   negative count accepted.
6. Checks (2026-12-13): typecheck, lockfile, 3,231 of 3,231 with the coverage gate (99.71% lines; policy.ts 100%,
   holders.ts 98.52%: lines 71-72, holderQueries' catch, and 195-196, step 3's re-check of an answer step 1 already
   held ok, are not reached); the root pytest, ruff, mypy and guard-hook tests.

### 17.11 The review R2 fix round, parts 1 to 3 (2026-12-13; UNREVIEWED, to review R2 part 4)

Review R2 read 3c-1, 3c-2 and 3c-3 with a fresh risk-guardian and a fresh security-auditor each: all six APPROVED WITH
NOTES, none BLOCKED (REVIEWS.md, 2026-12-09). The fixes, tests first, in one commit:
1. 3c-1 risk 1 (MEDIUM; fixed tests first in d5d2416): paper-model.ts's checkedRead answers 'bad-read' for a
   raydium-cpmm read, so Raydium CPMM is never priced as PumpSwap until C70 verifies its own rules.
2. 3c-1 security 1: LARGE_POOL in tests/unit/venues/math-exact.test.ts is now a made-up pair (quote 85,123,456,789,
   base 206,987,654,321,012) with every literal vector recomputed from tests/reference/venue-chain.ts and marked
   synthetic; tests/unit/venues/layouts.ts's TOKEN_ACCOUNT_DEFAULTS.amount a made-up non-round value. The old pair's
   origin could not be shown, so it is gone (P7).
3. 3c-2 security 1: venues/bytes.ts accountBytes answers null when the copy throws (a detached or out-of-bounds view,
   a Proxy of a Uint8Array), so every decoder keeps "never throws" (tests/unit/venues/bytes.test.ts, new: 27 tests
   over the seven decoders).
4. 3c-2 security 2: venues/pda.ts copies first and checks the copy's length (findPda's seeds and their count,
   isOnCurve's key), so a `length` getter that lies changes nothing.
5. 3c-2 risk 1: venues/spl.ts decodes no Token-2022 account of exactly 355 bytes (Multisig::LEN) as a mint or a
   token account; safety/holders.ts refuses a 355-byte account in query (b) as `internal` (step 4). 354, 356 and
   357 bytes still decode. 3d-3's mint.ts rule 4a stays (it no longer adds anything over decodeMintBase, and is kept
   as written so the parse holds the rule itself).
6. 3c-3 security 1 and risk 1: app/pool-reader.ts checks a context slot is a u63 before anything remembers it (else
   'malformed', the memory untouched), and remembers only a slot the client judged against the feed (`judged`
   exactly true); every answer, judged or not, is still compared with the memory (slot-back). A wild unjudged slot
   can no longer lock a pool. PoolRead itself still drops `judged`: C81.
7. 3c-3 risk 3: venues/fees.ts curveFeeCandidates adds creator 0 to each set when the curve's creator is null (the
   curve's rule for that case is UNVERIFIED; an extra candidate never makes the worst cheaper). The curve argument
   now carries `creator` (ingest/pools.ts passes the decoded curve as before). The fee reference, its unit tests and
   the pools property test cover both cases.
The rest are conditions, C81 to C86 (s.6). Planted bugs: 18 (ops/mutate.py against the seven changed unit test files: each fix removed or bent, the 355 rule
moved to 356, 2^63 taken as a slot, every or only unjudged slots remembered, an unjudged answer not compared, creator
0 dropped, given to a set creator or made 1, and Raydium priced again), 18 caught. Checks, all exit 0, run on a clean copy of the commit: typecheck, lockfile, 3,268 of 3,269 with the coverage gate (99.71% lines; one test skipped because the copy sat in a folder uid 65534 cannot read, it passes in the checkout); root pytest, ruff, mypy, guard-hook tests.
Found after this commit, by 3d-3's full run, and fixed in its own commit just before 3d-3's: two round-trip properties in
tests/property/venues/decoders.property.test.ts draw Token-2022 lengths up to 1,000 and still expected a mint and a
token account to decode at 355 bytes. They now expect null there. A run hits 355 about once in ten, so this
commit's own check missed it; the code was right, only the test was stale.

### 17.12 As built in step 3d-3 (2026-12-13; UNREVIEWED, to review R2 part 4)

Built as s.17.1 to s.17.3 say, with these notes for the reviewers:
1. Files: safety/mint.ts (parseMint, EXTENSION_SIZES, MINT_RULES and the s.17.1 types) and the mint part of
   safety/policy.ts (EXTENSION_POLICY, PUMP_SUPPLY, mintChecks, inMintMetadataCheck, mayhemCheck, accountBytesFor).
   Rule A11 now covers mint.ts in tests/architecture/import-graph.test.ts, with canaries (a chain or RPC call,
   policy.ts's mintChecks, config/tunables' checkTunables, a dynamic import of chain/client) and a passing import set.
   No new dependency; nothing calls these yet (3e's vet will). The code was drafted on 2026-12-09 and kept as text in
   docs/handoff/3d3-draft/ (d5d2416); it is put back here, and docs/handoff/ is gone.
2. The contract gap the draft found is settled in s.17.1: MintParse's failure carries `bytes`, the copied data's
   length, so mintChecks can give s.17.3's `bytes` numbers for a refused parse (0 only for `internal`, `input`).
3. Tests first: written by the test-engineer from s.17.1 to s.17.3, s.17.6 and s.17.7 without reading mint.ts or
   policy.ts's mint part (D14). All 164 passed on their first run against the code: no bug found (the main session
   added one more after the planted-bug run, item 5). The test files
   pin their readings of the points the contract left open, now written into it: `at` is the entry's header offset
   for every refusal in the TLV loop, the second entry's for a duplicate (s.17.2, after rule 9k); `why` is null for
   `token-program-unknown`; `bytes` is 0 on every `internal`, also when only the mint argument is bad;
   EXTENSION_POLICY[0] is 'reject'; every returned object is frozen down to each extension value; an owner or space of
   another type is judged by rules 2 and 3 (s.17.1's new sentence); 'metadata' and 'mayhem' internal errors carry `{}`
   (s.17.3's table, two new rows); an 82-byte Token-2022 mint gets 170 from accountBytesFor (s.17.3's new sentence);
   a supply of 0 or a flag that is not a boolean is a 'mayhem' internal error.
   - tests/unit/safety/mint-fixtures.ts: builders (buildMint, buildMetadataPointer, and buildTokenMetadata, which
     asserts s.17.2's length formula); s.17.6's shapes named in words only; every key made at run time by synthKey;
     the metadata text synthetic ASCII. Beside the tests, by the repo's convention, as 3d-2's.
   - tests/unit/safety/mint.test.ts (91): every rule of s.17.2 at its edge and in order; each s.17.6 fixture to its
     code, `why`, `at` and `bytes`; EXTENSION_SIZES pinned; s.17.1's types pinned by tsc.
   - tests/unit/safety/policy-mint.test.ts (60): EXTENSION_POLICY row by row and types 29, 255 and 65,535;
     PUMP_SUPPLY; every numbers row of s.17.3's table; mintChecks' order and stop rule; the metadata steps in order;
     mayhem at 1e15 and 1e15 + 1 and the flag alone; accountBytesFor; hostile input; s.17.6's fixtures end to end
     (C72: a type 1 at 0 bps with null authorities is `extension-rejected`); and, added by the main session, an SPL
     facts object with extension entries is `internal` in every check.
   - tests/property/safety/mint.property.test.ts (14, 1,000 runs each but one at 60): parseMint equals an independent
     reference on random model mints, under the mint and under another; never a throw on random bytes of 0 to 2,000
     under either program, random owners, spaces and mint arguments, throwing getters and proxies, or a valid mint
     overwritten, cut or grown; one changed byte in a tag, `is_initialized`, the padding, the account type or a TLV
     header never gives a pass with other facts nor turns another reject into a pass; a type 0 never passes; the
     bytes under a tag 0 never change the facts; the four checks equal a reference, never throw, and every result is
     frozen, fits its row of s.17.3's table and passes assertNoAddress.
4. C77 (VERIFIED_FACTS s.16), run by the researcher on this code (the files' sha256 checked equal at commit): 160
   live create_v2 mints; the 66 that are not mayhem pass every 3d check, the 94 mayhem ones (59%) reject on
   `mayhem` only, no other code appears, and every public mint of s.11 and phase 0 gets its expected code. The stop
   rule did not fire. It weakened one reason: a pump mint of 357 bytes can exist (n = 117), so rule 9a's refusal
   can miss a real coin. Kept (a missed coin, never a loss; C78 counts it); accepting it is a loosening left to the
   reviewers (s.17.8 P27).
5. Planted bugs (ops/mutate.py against the three new test files): 61, written with the code, each text checked
   unique; 59 caught at once. Two survived: an SPL facts object with entries accepted (no test handed one in; the
   test above was added and catches it) and 19's string length check removed. The second changes no output: a
   string that runs past the value moves the position past its end, and every later step (the next length, the
   pair count, the exact end) then refuses with the same `metadata-layout` at the same `at`; the check only stops
   the decoder reading past the value early. So 60 of 61 caught, the one left equivalent. Three items of s.17.7's row are not
   planted, because no output can show them: rule 4a removed (decodeMintBase refuses a 355-byte Token-2022 account
   since R2, s.17.11 item 5), the pair count unbounded (every string read is bounded anyway, so the count only ends
   a long loop early), and "18 then 19" (no check reads the order).
6. Checks (2026-12-13), all exit 0, in the checkout with this commit and the property fix before it: typecheck,
   lockfile, 3,434 of 3,434 with the coverage gate (99.71% lines; policy.ts 100%, mint.ts 99.28%: lines 195-196,
   parseMint's last catch, are not reached); the root pytest, ruff, mypy and guard-hook tests.

### 17.13 Review R2 part 4 and its fix round (2026-12-14); review R2 closed

Review R2 part 4 read 95f4701..807677c (3d-1, d5d2416's Raydium refusal, 3d-2, the fix round of parts 1 to 3, C77,
the stale decoder property and 3d-3) with a fresh risk-guardian and a fresh security-auditor: both APPROVED WITH
NOTES, none BLOCKED (REVIEWS.md, 2026-12-14). Both had stopped once on the account's 5-hour usage limit and were
resumed where they stopped. The fixes, tests first, in one commit:
1. Security 1 (LOW): venues/bytes.ts accountBytes ran `instanceof Uint8Array` outside its `try`, so a Proxy whose
   getPrototypeOf trap throws made it, and the five decoders behind it, throw. The check is now inside the `try`
   (null). tests/unit/venues/bytes.test.ts: the case itself and the seven decoders on it.
2. Security 2 (INFO): safety/holders.ts read the caller's `length` and called the caller's `slice()`; a Uint8Array
   subclass could decide which bytes were read. It now copies with accountBytes first and checks the copy
   (tests/unit/safety/holders.test.ts: a lying slice() and a lying length are `internal`).
3. Risk 3 (LOW): a hand-made facts object with a type 0 entry is `internal` in every check; the test was missing
   (tests/unit/safety/policy-mint.test.ts).
4. Risk 2 (LOW): both keep refusing the 357-byte pump mint (P27); C89 counts it in the shadow and the soak.
The rest are conditions C87 to C90 (s.6): only CheckResults leave the vet (C87); the vet needs every expected check
present with `pass` (C88); the 357-byte count (C89); P31's denominator on young curves for Phase 4 (C90). Notes
needing nothing: the creator-0 fee sets can grow the candidate list (over 128 it fails closed, and the worst
candidate is still paid); C81 stays open (exit marks).
Planted bugs: 4 (each fix undone, and the type 0 guard loosened), 4 caught. Checks (2026-12-14), all exit 0: typecheck,
lockfile, 3,444 of 3,444 with the coverage gate (99.71% lines; a type-only fix to the new holders test after that
run, the file then 71 of 71); the root pytest, ruff, mypy and guard-hook tests.
This fix round is UNREVIEWED: review R3 (3e and 3f) reads it first.

## 18. The 3e design detail (UNREVIEWED, to review R3)

Architect, 2026-12-14. Design only, no code. Facts used: VERIFIED_FACTS s.3 (the rent formula (128 + bytes) x 5,080,
so 165 B is 1,488,440 and 170 B is 1,513,840; pump.fun's curve fee 1.25% per side), s.11 (holder queries, SPL Token
immutable), s.13 (venue layouts and rounding), s.14 (the six ProgramData PDAs, their layout: owner the upgradeable
loader, tag u32 3 at 0..4, deploy slot u64 at 4..12, Option authority at 12..45, `space` the full length under a
slice; the row "pump.fun and PumpSwap redeployed 2026-12-04": the slots below, layouts still matching s.13; Fartcoin's
Metaplex PDA), s.15 (Metaplex: program id, immutable ProgramData, seeds, layout, the `is_mutable` offset formula and
vectors, SEED_AUTHORITY), s.16 (C77). RISK_POLICY s.3 (limits 2, 7, 14, 15, 18, 19, 22, 23, 29), s.5 (the cost rule,
item by item) and s.6 step 4. Code read: safety/policy.ts, mint.ts, holders.ts; venues/math.ts, pda.ts, programs.ts,
bytes.ts, spl.ts, pump-curve.ts, pumpswap.ts, fees.ts, fee-config.ts; ingest/pools.ts; app/pool-reader.ts,
entry-step.ts, caps.ts; execution/paper-model.ts; risk/sizing.ts, approve.ts, recheck.ts, reserve.ts, blocks.ts;
config/caps.ts, tunables.ts; chain/client.ts, rpc.ts, decode.ts; core/tags.ts, clock.ts, redact.ts;
tests/architecture/import-graph.test.ts. Text this section supersedes is marked "(s.18)" in s.3, s.5.5, s.5.8, s.6,
s.8, s.9, s.10, s.11 and s.12; where this section and those differ, this section wins. Nothing here loosens an
approved rule. Two points are flagged for the reviewers instead of decided quietly: the reading of the cost rule's
venue items as one round trip (P46) and one new import edge, safety/vet.ts to ingest/pools.ts (A13, P58).

What 3e builds, in one paragraph: the vet without its sell probe. `safety/vet.ts` reads a token's accounts one call at
a time at P1 `safety`, runs 3d's checks and five new ones (deploy, venue, age, liquidity, cost rule), and returns a
`VetVerdict` of codes and numbers. `safety/deploy.ts` checks the deployed program versions every 10 minutes;
`venues/metaplex.ts` and `venues/program-data.ts` decode two more account kinds; `safety/cost.ts` is RISK_POLICY s.5
in bigint lamports with the pool's minimum trade; `safety/cache.ts` holds verdicts and runs one vet at a time;
`app/data-plane.ts` (new) wires them and turns a fresh pass into step 8's `SafetyVerdict`. In 3e **every vet rejects**,
by construction and on purpose: there is no probe yet (`probe-inconclusive`, why `not-built`) and no first-seen source
yet (`too-young`) until 3f and 3g. A fifth part, 3e-4, closes a gap found here: no code in src/risk applies the cost
rule at risk's own size, though s.5.5 item 9 says it does (s.18.7).

### 18.1 Interfaces

Every returned object is frozen; every field `readonly` (left out for width). No export throws on any input: a
hostile input gives the `internal` result named below. Amounts are bigint base units; bps and counts are numbers.

```ts
// ---- venues/program-data.ts (3e-2). Runtime imports: venues/bytes.ts, venues/pda.ts, core/solana.ts. Pure.
const PROGRAM_DATA_RULES = Object.freeze({ tag: 3, slotAt: 4, optionAt: 12, bytes: 45 });   // VERIFIED_FACTS s.14
type ProgramDataParse =
  | { ok: true; slot: Slot; authority: 'none' | 'set' }   // the authority's key never leaves the parse
  | { ok: false; why: 'owner' | 'layout' };
function decodeProgramData(account: Account): ProgramDataParse;
// venues/pda.ts (reviewed code, one line): its existing loader constant is exported as UPGRADEABLE_LOADER, value unchanged

// ---- venues/metaplex.ts (3e-2). Runtime imports: venues/bytes.ts, venues/pda.ts, core/solana.ts. Pure.
const METAPLEX_PROGRAM: Address;   // metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s (s.15); NOT added to PROGRAMS (the log
                                   // parser's KnownProgram stays as it is)
const METAPLEX_RULES = Object.freeze({ key: 4, mintAt: 33, headBytes: 65, nameMax: 32, symbolMax: 10, uriMax: 200,
  creatorsMax: 5, creatorBytes: 34 });
function metadataPda(mint: Address): Address;   // ["metadata", METAPLEX_PROGRAM, mint] under METAPLEX_PROGRAM (s.15)
type MetaplexParse =
  | { ok: true; isMutable: boolean; creators: number; isMutableAt: number }   // no address, no text
  | { ok: false; why: 'owner' | 'layout' | 'mint-differs'; at: number | null };
type MetaplexRead = 'absent' | MetaplexParse;    // 'absent': no account at the PDA
function decodeMetaplexMetadata(account: Account, mint: Address): MetaplexParse;

// ---- safety/policy.ts (3e-2 adds two exports; runtime imports unchanged, so A11 is unchanged)
function checkResult(name: SafetyCheck, result: 'pass' | 'reject' | 'error', code: RejectCode | null,
  numbers: Readonly<Record<string, number | string>>): CheckResult;
  // the existing private `check` helper, exported: frozen, numbers frozen; code null exactly on a pass, a code on
  // anything else, every string passes assertNoAddress; any other input gives the 'internal' error of that name
function metadataCheck(f: MintFacts, metaplex: MetaplexRead): CheckResult;   // the one 'metadata' result (s.18.5)

// ---- safety/deploy.ts (3e-2). Runtime imports: A12 (s.18.10). Types: chain/client.ts, chain/rpc.ts, core/clock.ts.
type DeployProgram = 'pump' | 'pumpswap' | 'pump-fees' | 'token-2022';
type DeployWhy = 'missing' | 'owner' | 'layout' | 'slot';
const DEPLOY_SLOTS: Readonly<Record<DeployProgram, Slot>>;        // s.18.3
const DEPLOY_RULES = Object.freeze({ maxAgeMs: 600_000, slice: { offset: 0, length: 45 },
  order: ['pump', 'pumpswap', 'pump-fees', 'token-2022'] });
const VENUE_PROGRAMS: Readonly<Record<'pump-curve' | 'pumpswap', readonly DeployProgram[]>>;
  // 'pump-curve': pump, pump-fees, token-2022; 'pumpswap': pumpswap, pump-fees, token-2022
interface DeployNotes { deployChanged(venue: Venue, program: DeployProgram): void }   // 3h: VENUE_CHANGED and its alert
interface DeployWatch {
  check(venue: 'pump-curve' | 'pumpswap'): Promise<CheckResult>;  // the 'deploy' CheckResult
  latched(): readonly { program: DeployProgram; why: DeployWhy }[];
}
function createDeployWatch(o: { client: Pick<ReadClient, 'accounts'>; mono: MonoClock; notes: DeployNotes;
  voidVenues(venues: readonly Venue[]): void }): DeployWatch;

// ---- safety/cost.ts (3e-1). Runtime imports: A12. Types: execution/paper-model.ts (PoolRead, Overlay), venues/math.ts.
// (main session, P50) The pricing is injected, never copied: production wires execution/paper-model.ts's exactQuote.
interface Pricer { exactQuote(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay)
  : { out: bigint; venueFee: bigint } | 'curve-complete' | 'bad-reserves' }
// execution/paper-model.ts (reviewed code, 3e-1): exactQuote is exactOut's body returning the worst candidate's
// { out, venueFee } (the fill's Quote shape); exactOut becomes exactQuote's `out`, its behaviour unchanged
const COST_RULES = Object.freeze({
  slippageBpsPerLeg: 100,            // RISK_POLICY s.5: 1.0% per leg (P), until our own fills are measured
  rentShareBps: 1_000,               // s.5: token-account rent x 10% (P)
  baseFeePerSignature: 5_000n, signaturesPerLeg: 1,
  keptRentLamports: Object.freeze({ 'pump-curve': null, pumpswap: null }),  // U36: unknown, so every size fails
  partialSells: 0, moonbagRentLamports: 0n, jupiterFeeBps: 0 });           // s.18.7
interface CostInputs { pFailBps: number; costRuleBps: number; tokenAccountRent: Lamports; pricer: Pricer;
  keptRentLamports: Lamports | null }   // (main session) production passes COST_RULES.keptRentLamports[read.venue]
                                        // exactly (vet.ts and entryCostOf; a test pins it, C93); tests reach the
                                        // passing arithmetic with 0n
interface CostParts { venueLoss: Lamports; slippage: Lamports; network: Lamports; rentShare: Lamports;
  keptRent: Lamports; total: Lamports }
type CostAt =
  | { ok: true; costBps: number; passes: boolean; parts: CostParts }
  | { ok: false; why: 'no-quote' | 'kept-rent-unknown' | 'bad-input' };
function legAttemptLamports(side: 'buy' | 'sell'): Lamports;   // from HARD_CAPS: 70,000 and 130,000 today
function roundTrip(read: PoolRead, size: Lamports, pricer: Pricer)
  : { tokens: TokenUnits; buyVenueFee: Lamports; net: Lamports } | 'no-quote';  // exported for the agreement test
function costAt(read: PoolRead, size: Lamports, i: CostInputs): CostAt;
function smallestPassing(pass: (s: bigint) => boolean, floor: bigint, cap: bigint): bigint | null;
interface PoolCost { poolMinTrade: Lamports | null; atMin: number | null; atMax: number | null; maxSize: Lamports;
  why: 'none-passes' | 'no-quote' | 'kept-rent-unknown' | 'pool-too-small' | 'bad-input' | null }  // null exactly with a min
function poolCost(read: PoolRead, i: CostInputs): PoolCost;

// ---- safety/vet.ts (3e-3). Runtime imports: A12. Types: chain/client.ts, core/clock.ts, core/tags.ts,
// config/tunables.ts, execution/paper-model.ts, s.3's and s.17's safety types.
interface RuleSnapshot { version: string; tunables: Tunables }    // read once per vet: thresholds and version agree
interface RuleSource { snapshot(): RuleSnapshot }
interface FirstSeen { firstSeenMono(mint: Address): number | null }    // 3g; 3e wires NEVER_SEEN (always null)
interface RentSource { rentFor(bytes: number): Lamports | null }       // app/entry-step.ts's AccountRent fits
interface VenueNotes { layoutNewer(venue: Venue): void }              // app/pool-reader.ts's VenueNotes fits
interface ProbeContext { request: VetRequest; read: PoolRead; holders: readonly HolderAccount[]; creator: Address;
  tokenProgram: TokenProgram; maxLossBps: number }   // (s.19) the two fields 3f adds (s.19.1, P72)
interface ProbeStep { run(c: ProbeContext): Promise<{ check: CheckResult; summary: ProbeSummary }> }  // 3f refines
const NOT_BUILT: ProbeStep;     // 3e's only probe in production (s.18.4 stage G)
interface VetDeps { client: Pick<ReadClient, 'accounts' | 'programAccounts'>; deploy: DeployWatch;
  firstSeen: FirstSeen; mono: MonoClock; wall: WallClock; rent: RentSource; tagger: Tagger; notes: VenueNotes;
  voidVenues(venues: readonly Venue[]): void; probe: ProbeStep;
  pricer: Pricer }   // (main session, P50) createSafety fixes it to paper-model's exactQuote, never handed in
const VET_CHECKS: readonly SafetyCheck[];   // the 13 names in run order: deploy, venue, token-program, extensions,
  // authorities, metadata, mayhem, age, liquidity, cost-rule, holders, creator, sell-probe
function passed(checks: readonly CheckResult[]): boolean;   // C88: each of the 13 exactly once, each a pass
function vetOnce(d: VetDeps, r: VetRequest, rules: RuleSnapshot): Promise<VetVerdict>;

// ---- safety/cache.ts (3e-3). Runtime imports: A12.
const CACHE_RULES = Object.freeze({ passMs: 60_000, rejectMs: 300_000, errorMs: 30_000, queue: 20,
  maxEntries: 2_048 });
interface VerdictCache {         // (s.18) replaces s.3's: get takes the venue and the version in force
  get(mint: Address, pool: Address, venue: Venue, nowMs: number, version: string): VetVerdict | null;
  put(v: VetVerdict): void; voidVenue(v: Venue): void; voidAll(): void;
  generation(v: Venue): { venue: number; all: number } }
function createVerdictCache(): VerdictCache;
function ttlOf(v: VetVerdict): number | null;   // null: never cached (busy)
interface SafetyService {        // (s.18) replaces s.3's
  vet(r: VetRequest): Promise<VetVerdict | 'bad-request'>;   // never throws, never rejects its promise
  voidVenue(v: Venue): void; voidAll(): void }
function createSafetyService(d: Omit<VetDeps, 'voidVenues'>, rules: RuleSource, cache: VerdictCache): SafetyService;

// ---- s.3's VetVerdict, (s.18) exactly; s.18.8
interface VetVerdict { mint: Address; venue: Venue; pool: Address; verdict: 'pass' | 'reject';
  reason: RejectCode | null;            // (s.18) the first non-pass code in run order; 'busy' for busy; null exactly on a pass
  busy: 'queue-full' | 'voided' | null; // (s.18)
  checkedAt: UtcMs; expiresAt: UtcMs; ruleVersion: string;
  slot: Slot | null;                    // (s.18) the batch's context slot; null when the vet ended before it
  checks: readonly CheckResult[];       // run order, each name at most once
  tokenProgram: 'spl' | 'token-2022' | null; extensionTypes: readonly number[]; liquidityLamports: Lamports | null;
  poolMinTrade: Lamports | null; estCostBps: { atMin: number | null; atMax: number | null };
  holders: HolderStats | null;
  creatorKey: Tag | null;               // null when the creator was unreadable or the vet ended before it
  tokenAccountBytes: 165 | 170 | null;  // (s.18) accountBytesFor (C39)
  probe: ProbeSummary }

// ---- app/data-plane.ts (3e-3 creates it; 3h adds the rest). RESTRICTED (A4): app/engine.ts and cli/ only.
interface SafetyWiring { client: Pick<ReadClient, 'accounts' | 'programAccounts'>; mono: MonoClock; wall: WallClock;
  rent: AccountRent; tagger: Tagger; tunables(): Tunables; notes: VenueNotes & DeployNotes }
function createSafety(w: SafetyWiring): SafetyService;   // NEVER_SEEN, NOT_BUILT and the pricer fixed here, never handed in
function ruleVersionOf(t: Tunables): string;             // "r1-" + 16 hex (s.18.9)
function entryVerdictOf(v: VetVerdict, nowMs: number, ruleVersion: string, reserve: ReserveCaps)
  : SafetyVerdict | null;                                 // (s.18) two more parameters; s.18.8
function entryCostOf(tunables: () => Tunables): EntryCost;   // 3e-4

// ---- 3e-4, reviewed step 8 code (s.18.7)
// app/entry-step.ts:  interface EntryCost { costBpsAt(read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports)
//                       : number | null }    EntryStepDeps gains `cost: EntryCost`
// risk/approve.ts:    BuyMarket gains `costBps: number | null` (previewBuy does not read it, as quotedOut)
// risk/recheck.ts:    PlanCaps gains `costRuleBps: Bps`; BuyPlanContext gains `costBps: number | null`;
//                     RecheckProblem gains 'cost-above-rule'
// app/caps.ts:        exitPlanCapsOf sets costRuleBps from t.risk.costRuleBps
```

```mermaid
sequenceDiagram
  participant S as safety/cache.ts service (one vet at a time)
  participant V as safety/vet.ts
  participant D as safety/deploy.ts
  participant RC as counting ReadClient (P1, safety)
  participant P as policy, mint, holders, cost, pools.ts (pure)
  participant PR as ProbeStep (3e: NOT_BUILT)
  S->>S: request checked; cache hit (same venue, version, unexpired) returns at once; same key joins; queue <= 20
  S->>V: vetOnce(request, the rule snapshot read now)
  V->>D: check(venue)
  D->>RC: accounts(4 ProgramData, slice 0..45) only when the last good read is 10 min old or none
  D-->>V: 'deploy' pass, or venue-changed (latched, venues voided, note)
  V->>RC: PumpSwap only: accounts([pool])
  V->>P: learnPoolKeys
  V->>RC: accounts(the batch: venue keys, mint, Metaplex PDA) at one context slot
  V->>P: poolReadOf, decode curve or pool again, parseMint, mint/metadata/mayhem checks, age, liquidity
  V->>P: creator null: 'creator' reject, stop; else poolCost (CPU only)
  loop holder query 1 then 2, one at a time, stop at the first failure
    V->>RC: programAccounts(query, P1, safety)
  end
  V->>P: holdersOf, holderChecks
  V->>PR: run(request, read, holder list, creator) - the list goes nowhere else
  PR-->>V: 'sell-probe' CheckResult, ProbeSummary
  V-->>S: VetVerdict (codes and numbers; assertNoAddress passed)
  S->>S: voided while running: busy 'voided', uncached; else cached by its TTL
```

### 18.2 The vet's reads and their order (C59)

One call at a time, each awaited before the next (C59's first form): no `Promise.all`, no overlap with another vet
(the service runs one). Every call is P1, feature `safety`, base64, never jsonParsed. In this order:
1. The request (no read): `mint` and `pool` canonical addresses, `venue` one of VENUES, priority 'P1', feature
   'safety', else `'bad-request'`. A venue other than 'pump-curve' or 'pumpswap' is a 'venue' reject
   `venue-unsupported` {why: 'venue'} with no read at all.
2. The deploy check (s.18.3): one `accounts` call of the four ProgramData with slice {0, 45}, only when due.
3. PumpSwap only: `accounts([pool])`, then `learnPoolKeys(want, account)`. The vet keeps no key memory across vets
   (P39): one more gMA per PumpSwap vet, and the vault keys are always the pool's current ones.
4. The batch, one `accounts` call, one context slot:
   - curve: `poolKeys(want, null)` = [curve, curve FeeConfig, Global], then the mint, then `metadataPda(mint)`
     (5 keys; the mint at index 3, the PDA at 4);
   - pool: `poolKeys(want, learned)` = [pool, base vault, quote vault, mint, PumpSwap FeeConfig, GlobalConfig], then
     `metadataPda(mint)` (7 keys; the mint already at index 3, the PDA at 6).
   The venue's slice of the answer goes to `poolReadOf(want, contextSlot, slice, learned)`. The vet decodes the
   curve (`decodeCurve`) or the pool (`decodeSwapPool`) at index 0 again for what poolReadOf drops: creator or
   coinCreator, mayhem, supply. A decode that fails after poolReadOf accepted the same bytes is a 'venue' error
   `internal` {why: 'decode'}.
5. The holder queries, `holderQueries(mint, program)` in order, one at a time, stopping at the first failure (C79).
6. The probe (3e: NOT_BUILT, no read; (s.19) 3f: 1 to 3 pre-reads and 0 to 2 simulations, s.19.10).

How every answer of steps 2 to 4 is judged, in this order (P41); the result goes on the check that read feeds
('deploy', 'venue'); holder answers go to `holdersOf` unchanged, which maps them (s.17.4):
1. the call throws or its promise rejects: error `read-failed` {why: 'throw'} (the message is never kept);
2. a failure of kind 'stale': error `stale-read` {why: 'stale'}; any other kind: error `read-failed` {why: the kind};
3. `judged` not true: error `stale-read` {why: 'unjudged'} (stricter: an age nobody judged is no fresh read);
4. `contextSlot` null: error `read-failed` {why: 'no-context'};
5. a value that is not an array of exactly as many entries as keys: error `read-failed` {why: 'length'}.
The client keeps its own minimum context slot, so the batch's slot is never below the first read's.

### 18.3 The deploy-slot check (safety/deploy.ts)

`DEPLOY_SLOTS`, from VERIFIED_FACTS s.14's row "pump.fun and PumpSwap redeployed 2026-12-04", the newest row that
also records that the layouts still match (C92 refreshes it before 3e-2 is final):

| Program | ProgramData (s.14) | Deploy slot |
|---|---|---|
| pump | B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu | 477,469,970 |
| pumpswap | 6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc | 477,469,907 |
| pump-fees | 75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw | 471,854,409 |
| token-2022 | DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY | 460,497,271 |

SPL Token (no authority, s.11) and Metaplex (no authority, s.15) are immutable and never read. Raydium CPMM is not a
venue the vet admits.

`decodeProgramData(account)`, in this order, the first that fails decides: owner not UPGRADEABLE_LOADER: `owner`;
`data` not exactly 45 bytes, `space` under 45, the u32 LE at 0 not 3, the Option tag at 12 not 0 or 1: `layout`;
else the u64 LE at 4..12 as the slot. The authority's 32 bytes are never read.

`check(venue)`, in this order:
1. A program of VENUE_PROGRAMS[venue] already latched: reject `venue-changed` {program, why, known, read} (the first
   latched in DEPLOY_RULES.order; `read` only for 'slot'), with no read.
2. A last good read whose age by `mono.nowMs()` is at least 0 and under 600,000 ms: pass {programs: 3}, no read. A
   monotonic reading below the last good one counts as due (re-read).
3. Else one `accounts` call of the four ProgramData in DEPLOY_RULES.order, slice {0, 45} (without the slice pump's is
   10,485,760 B). The answer judged as s.18.2; a failure is that error, nothing latched, nothing cached as good: the
   next vet reads again.
4. All four are judged: null is `missing` (C4), then decodeProgramData's why, then a slot other than DEPLOY_SLOTS is
   `slot`. Each newly changed program is latched (memory only). For it, for each venue it affects (pump: the curve;
   pumpswap: the pool; pump-fees and token-2022: both), `notes.deployChanged(venue, program)` in its own try/catch
   (a throwing note changes nothing), then `voidVenues(those venues)` once.
5. No change among the four: the read becomes the last good one.
6. The result for `venue` as in step 1, else pass {programs: 3}.

3e keeps a latch until the process restarts with reviewed DEPLOY_SLOTS (stricter than D4 (8), which lets paper resume
after a builder self-test; 3h adds that, C91). Token-2022 is judged for every mint, SPL ones too (stricter than s.5.5
item 0: the check runs before the mint is read). Numbers: pass {programs: 3}; reject `venue-changed` {program: the
name, why, known: digits, read: digits (slot only)}; errors as s.18.2.

### 18.4 The check list, its order and its stop rules (C88)

Stages, each run in full on the inputs it has, then stopping when any of its results is not a pass:

| Stage | Checks, in this order | Stops the vet when |
|---|---|---|
| A | request (s.18.2 step 1, no CheckResult unless the venue is unsupported); 'deploy' | not a pass |
| B | PumpSwap: the first read and learnPoolKeys, judged as 'venue' | not a pass |
| C | the batch read, then 'venue' (s.18.6) | not a pass |
| D | 'token-program', 'extensions', 'authorities' (mintChecks); 'metadata' (s.18.5) and 'mayhem' (`mayhemCheck(facts, the decoded flag)`) only on a parse that is ok; 'age'; 'liquidity' | any result not a pass (all of D's are run first, so C78 counts every reason on one coin) |
| E | creator null (the curve's `creator` or the pool's `coinCreator`, 3c-2): 'creator' reject `creator-unreadable` {} and stop, before any holder read (C31); else 'cost-rule' (s.18.7, CPU only) | not a pass |
| F | the holder reads (s.18.2 step 5), `holdersOf({mint, program, supply: facts.supply, excludeOwner: request.pool, creator, answers})`, `holderChecks(outcome, tunables.safety)`: 'holders', then 'creator' | not a pass |
| G | 'sell-probe': `probe.run(...)`; its result is checked (name 'sell-probe', a CheckResult as `checkResult` makes, a ProbeSummary of s.3's shape, both passing assertNoAddress), else 'sell-probe' error `internal` {why: 'probe'} | - |

Further rules: a null mint account is 'token-program' reject `mint-malformed` {bytes: 0, why: 'missing'} (C4);
`holderQueries` null is 'holders' error `internal`; a null `accountBytesFor` after D passed is 'cost-rule' error
`internal` {why: 'bytes'} (C39); rent unknown is 'cost-rule' error `read-failed` {why: 'rent'}. Any throw inside the
vet ends it with an error `internal` {} on the check being run (the message never kept). The vet's last act is
`assertNoAddress(verdict, [mint, pool], 'vet-verdict')`; a refusal turns the verdict into a reject with 'internal'
{why: 'address'} on the check that was running (P59).

NOT_BUILT (3e) returns 'sell-probe' reject `probe-inconclusive` {why: 'not-built'} and the ProbeSummary {method:
'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null}. No RejectCode and no
ProbeOutcome is added.

**C88.** `verdict` is 'pass' exactly when `passed(checks)`: the 13 names of VET_CHECKS each present exactly once, each
with `result` 'pass' and `code` null. A missing result (an `extension-*` reject has no 'authorities'), SPL's null from
inMintMetadataCheck (the Metaplex row is due; metadataCheck always gives one), a null size, a duplicated name: never a
pass. `reason` is the code of the first result in run order that is not a pass ('busy' for busy).

### 18.5 The Metaplex decoder and the 'metadata' check (C79)

`decodeMetaplexMetadata(account, mint)`, in this order (s.15's layout; s.17.3's decision for 3e):
1. `owner`, `space`, `data` read once in a try/catch, the bytes copied once with `accountBytes`; a throw or no bytes:
   `layout` at null.
2. owner not METAPLEX_PROGRAM: `owner`.
3. Layout, each failure `layout` with its offset: the copy's length not `space`; byte 0 not 4; bytes 1..33 (update
   authority) skipped, never kept; bytes 33..65 the mint, compared only in rule 4; then name, symbol and uri, each a
   u32 LE length of at most 32, 10 and 200 bytes and within the data, each valid UTF-8 (a fatal decoder, as mint.ts;
   stricter than s.15's list, as borsh refuses invalid UTF-8 too); seller fee u16 (not judged); creators: tag 0, or tag
   1 with a u32 count of at most 5 and 34 bytes each whose verified byte (offset 32 of each) is 0 or 1 (addresses
   skipped); `primary_sale_happened` 0 or 1; `is_mutable` 0 or 1 at isMutableAt = 65 + 12 + name + symbol + uri + 2 +
   (1, or 5 + 34 x creators) + 1, which must not be the account's last byte (s.15: the last byte is a fee flag).
4. bytes 33..65 not the mint: `mint-differs`.
5. else `{ok: true, isMutable: byte == 1, creators, isMutableAt}`.

`metadataCheck(f, metaplex)`, the one 'metadata' result:
- Token-2022 (`f.program`): `inMintMetadataCheck(f)`'s result, unless it passed and `metaplex` is not 'absent' (any
  account at the PDA, whatever its owner, even System-owned lamports): then reject `metadata-unreadable` {why:
  'second-metadata', source: 'token-2022'} (s.17.3; anyone can make an account exist at the PDA by sending lamports
  to it: a griefing cost accepted as fail-closed, counted by C78).
- SPL: 'absent': reject `metadata-unreadable` {why: 'absent', source: 'metaplex'}; a failed parse: the same with its
  why; `isMutable`: reject `metadata-mutable` {source: 'metaplex', mutable: 1}; else pass {source: 'metaplex'}.
- Any other input: error `internal` {}.
So s.17.3's table gains: pass {source: 'metaplex'}; `metadata-unreadable` whys `absent`, `owner`, `layout`,
`mint-differs`, `second-metadata`, each with `source`; `metadata-mutable` {source: 'metaplex', mutable: 1}.

### 18.6 Venue, age, liquidity and creator (C31, C71)

**'venue'** (stage B or C). PoolRefusal and findings, in this order:

| Input | Result, code | numbers |
|---|---|---|
| a read failure (s.18.2) | error `stale-read` or `read-failed` | {read: 'pool' or 'batch', why} |
| 'venue-unsupported', 'not-canonical', 'wrong-mint', 'missing' (C4), 'malformed' | reject `venue-unsupported` (C71) | {why: the refusal} |
| 'venue-disabled' | reject `venue-disabled` (C71) | {} |
| 'newer' | reject `layout-newer`; `notes.layoutNewer(venue)` in a try/catch; `voidVenues([venue])` | {} |
| 'quote-not-sol', 'fee-unexpected' | reject with the same code | {} |
| a curve whose read says complete | reject `curve-complete` | {} |
| curve: supply 0 or realToken above the curve's supply | reject `curve-progress` | {why: 'unreadable'} |
| curve: progressBps >= min(risk.curveProgressBps, HARD 9,500) | reject `curve-progress` | {progressBps, limit} |
| a second decode fails | error `internal` | {why: 'decode'} |
| else | pass | {venue, sets: count of `near`, progressBps (curve only)} |

progressBps = ceil((supply - realToken) x 10,000 / supply) with the curve's own `supply` (token_total_supply).
Because pump's initial real token reserves and its progress definition are UNVERIFIED (U35), this is an upper bound:
for any initial real reserve I <= supply S, (S - R) / S - (I - R) / I = R (1/I - 1/S) >= 0, so the bound never reads
a curve as less advanced than it is (P43; stricter; C96).

**'age'**: limit = max(risk.tokenAgeMs, HARD tokenAgeMinMs 180,000). `firstSeen.firstSeenMono(mint)` null: reject
`too-young` {why: 'unseen', limitMs}; age = mono now minus it; under the limit: reject `too-young` {why: 'young',
ageMs, limitMs}; a negative age: error `internal`; else pass {ageMs, limitMs}. 3e wires NEVER_SEEN, so every vet
rejects here until 3g gives the stream's first-seen (P44).

**'liquidity'**: `read.quoteReserve` (the real payable SOL, never `effectiveQuote`, C71) at least
max(safety.minLiquidityLamports, the HARD lower bound 1 SOL): pass, else reject `liquidity-low`; numbers {reserve,
limit} as digits.

**Creator** (C31): the decoded curve's `creator` or pool's `coinCreator`; null (the zero key or a layout before the
field, 3c-2) is stage E's reject. Else `creatorKey = tagger.tag('creator', the 32 address bytes)`; the address goes
only to holdersOf and the probe, in this call. A throwing tagger: 'creator' error `internal`.

### 18.7 safety/cost.ts: the cost rule and poolMinTrade, and the cost rule in T1 (3e-4)

**costAt(read, s, i)**, RISK_POLICY s.5 item by item, all bigint lamports, every rounding against us:
1. Inputs: s a u64 above 0; `i.pFailBps` an integer 0..9,999, used as p = max(i.pFailBps, HARD paperPFailMinBps
   2,000); `i.costRuleBps` an integer, used as rule = min(i.costRuleBps, HARD costRuleBps 500); rent a u64; `i.pricer`
   an object whose `exactQuote` is a function. Else `bad-input`.
2. Kept rent: `i.keptRentLamports` (production: `COST_RULES.keptRentLamports[read.venue]`, passed by the caller
   exactly) null: `kept-rent-unknown` (s.5: 100% of rent the venue creates and keeps; pump's user volume account is
   UNVERIFIED, U36; counted on every entry, stricter, C93); not null and not a u64: `bad-input`. The input exists so
   the arithmetic of a passing size is testable; the callers' tests pin that they pass COST_RULES' value.
3. Venue fees and impact, both legs, our own buy in the exit quote (`roundTrip`, through the injected pricer, P50):
   the buy is `pricer.exactQuote('buy', s, read, the zero overlay)`, giving tokens t = out and buyVenueFee fb =
   venueFee (the worst candidate of `near`, or `all` on a pool when s is over 1% of the effective quote; fb = s -
   spent + fee, capped at s: the fill's rule); the overlay of that one landed buy, {quoteAdded: s - fb, quoteRemoved:
   0, tokensRemoved: t, tokensAdded: 0} (overlayOf's rule for it); the sell is `pricer.exactQuote('sell', t, read,
   that overlay)` (candidates by the same 1% rule counting the overlay, the payout cap on `quoteReserve` after the
   overlay), its out the worst candidate's net n. No buy or no sell ('curve-complete' or 'bad-reserves': a complete
   curve, bad reserves, over the curve's real tokens, over the payout cap), t = 0, fb above s, an answer that is not
   two u64 bigints, or a pricer that throws: `no-quote`. venueLoss = max(0, s - n) (P46).
4. Slippage allowance: ceil(s x 100 / 10,000) per leg, both legs on s (the sell's on s, not on n: stricter).
5. Network, per leg: ceil(attempt x 10,000 / (10,000 - p)), attempt = 5,000 x 1 signature + ceil(HARD cuLimit
   300,000 x the leg's HARD CU price / 1,000,000) + the largest HARD tip 5,000: buy 5,000 + 60,000 + 5,000 = 70,000,
   sell 5,000 + 120,000 + 5,000 = 130,000; at p = 2,000: 87,500 and 162,500, so 250,000 in all.
6. Rent share: ceil(rent x 1,000 / 10,000) (170 B: 151,384; 165 B: 148,844).
7. Extra sells 0 (no exit policy in force plans a partial sell; C94); moonbag rent 0; Jupiter fee 0 (no /order route);
   FOMO's fee, the wSOL helper rent and taxes are not counted (s.5).
8. total = venueLoss + slippage + network + rentShare + keptRent; costBps = ceil(10,000 x total / s);
   passes = costBps <= rule.

(main session, P50) The pricing is the fill's own, injected: safety/ cannot import execution/ at run time (A1, A5's
spirit), so cost.ts takes a `Pricer` and production (app/data-plane.ts) wires execution/paper-model.ts's `exactQuote`,
a new export holding exactOut's body unchanged and returning the worst candidate's {out, venueFee} (exactOut becomes
its `out`; a refactor of reviewed step 8 code with no change of behaviour, held by exactOut's existing tests and one
new test that exactOut equals exactQuote's out on random reads). One pricing, no copy. An agreement property still
holds the overlay cost.ts builds (C98): for random curve and pool reads and sizes, `roundTrip` with the real pricer
gives tokens equal to exactOut('buy', s, read, NO_OVERLAY) and a net equal to exactOut('sell', t, read,
overlayOf([that landed buy], pool)).

**poolCost(read, i)**: floor = HARD minTradeFloorLamports 10,000,000; maxSize M = min(HARD positionLamports
60,000,000, floor(2 x read.quoteReserve x HARD poolShareBps 50 / 10,000)) (the largest size sizing could ever allow:
P48; `quoteReserve`, never `effectiveQuote`, C71). M < floor: `pool-too-small`. Else poolMinTrade =
smallestPassing(s -> costAt(read, s, i) is ok and passes, floor, M); null: the why of costAt at M when not ok, else
`none-passes`. atMin = costBps at poolMinTrade (null without one); atMax = costBps at M (null when costAt is not ok).
The vet never judges atMax: risk judges its own size (3e-4).

**smallestPassing(pass, floor, cap)**: floor > cap: null. Doubling: hi = floor, lo = none; while not pass(hi): if hi
== cap return null; lo = hi; hi = min(2 x hi, cap). Then, if lo is none, return hi. Binary: while hi - lo > 1: mid =
lo + (hi - lo) / 2 (bigint); if pass(mid) hi = mid else lo = mid. Return hi.
Proof. Invariant after the doubling loop and at every binary step: pass(hi) is true, and lo is none or pass(lo) is
false with lo < hi. The doubling loop ends (hi strictly grows to cap), the binary loop ends (hi - lo halves).
Soundness: the result is hi, which passes. If lo is none the result is floor, the smallest candidate. Exactness: when
the passing sizes in [floor, cap] are an up-set {s >= a}, pass(lo) false gives lo < a and pass(hi) true gives hi >= a,
so hi = lo + 1 at the end is a. Otherwise the result r passes and r - 1 fails (or r = floor); a passing size below a
failing doubling point can be missed (a larger minimum trade: stricter), and a passing interval strictly between two
failing doubling points is missed entirely (null: a reject). The search never returns a size that fails (P49).
Evaluations at today's caps: doubling points 10, 20, 40 and 60 million (at most 4), binary at most 25: at most 29
costAt calls, each at most 128 candidates per leg.
Where the real cost is not monotone: the ceilings; on a pool, the sell leg switching to `all` once s - fb plus its
gross passes 1% of Q (about 2s > Q / 100, inside [floor, M] when Q is under about 12 SOL); the curve's real-token cap
and the payout cap (no quote above them). So the pass set is an interval [a, b) or empty, and a size inside [a, b)
can still fail at another read: that is why risk must apply the rule at its own size.

**An honest result for the owner and Phase 4 (C97).** On a pump.fun curve at 1.25% per side the round trip loses
about 1 - 0.9875^2 = 248 bps, slippage adds 200 bps, so 448 bps of the 500 are gone before the fixed costs; the fixed
costs (network 250,000 plus rent share 151,384) need s >= 401,384 x 10,000 / 51.6, about 78,000,000 lamports (0.078
SOL), above the hard per-trade cap of 0.06 SOL, even with kept rent at 0. So under today's s.5 items and caps **no
bonding-curve coin passes the cost rule**; PumpSwap pools pass when their total fee per side is below about 1.16% at
0.06 SOL (for example from about 0.017 SOL at 0.30%). These follow from approved numbers; nothing here changes them.
Any change that lets curve coins pass (the 1% slippage placeholder, network at the hard caps, p_fail 0.20, the 0.06
SOL cap) loosens a limit and is the owner's decision in Phase 4.

**The gap, and the least change (3e-4).** s.5.5 item 9 says "Risk applies the rule again exactly at its own size
(RISK_POLICY s.6)". It does not: `risk.costRuleBps` appears only in config/caps.ts and config/tunables.ts (Grep), and
risk uses the vet's `poolMinTrade` only as a minimum (risk/sizing.ts tradeMinimum). A minimum is not the rule: the
entry step's read is later than the vet's (a pass lives 60 s), and the pass set can end above the minimum (the `all`
switch). Two options were weighed:
- a Phase 4 condition (no code touched now; nothing enters before Phase 4); or
- **chosen**: 3e-4, the smallest code change that makes the sentence true, in reviewed step 8 code with D14's full
  review. app/entry-step.ts, after `quotedOut`, computes `costBps = deps.cost.costBpsAt(read, inAmount, rent)` on its
  own read at the plan's input and puts it in the market; data-plane's `entryCostOf` is costAt with the tunables in
  force (ok: its costBps; not ok: null). risk/approve.ts reads `costBps` once with `quotedOut` and passes it to the
  plan re-check; risk/recheck.ts refuses a buy with 'cost-above-rule' when costBps is null, not a safe integer >= 0,
  or above min(caps.costRuleBps, HARD_CAPS.costRuleBps). previewBuy does not read it; exits are never checked.
  RISK_POLICY s.12's limit 14 row says so in the same commit.
It only adds a refusal (stricter, P51); it trusts app's number exactly as risk already trusts app's `quotedOut`
(both from one read, by one file); no HARD_CAPS change. Its own test is a size above PumpSwap's `all` switch, refused
at T1 though the vet's poolMinTrade passed.

```mermaid
sequenceDiagram
  participant E as app/entry-step.ts
  participant PR as PoolReader (P1)
  participant C as EntryCost (data-plane: safety/cost.ts)
  participant T as T1 (risk/approve.ts, recheck.ts)
  E->>PR: read(pool, mint)
  PR-->>E: PoolRead (checkedRead)
  E->>E: preview, inAmount, quotedOut = exactOut('buy', inAmount, read)
  E->>C: costBpsAt(read, inAmount, rent for tokenAccountBytes)
  C-->>E: costBps or null
  E->>T: approveBuyTx(plan, market {..., quotedOut, costBps})
  T-->>E: refused 'plan:cost-above-rule' when null or above min(caps, HARD 500); else as today
```

### 18.8 VetVerdict, C87 and entryVerdictOf (C39, C72)

VetVerdict's fields are s.18.1's. `liquidityLamports` = read.quoteReserve; `extensionTypes` the facts' types in TLV
order; `tokenAccountBytes` = accountBytesFor(facts) (C39); `estCostBps` = {atMin, atMax}; `holders` the HolderStats;
`checkedAt` = `wall.now()` when the vet starts running, not when it was queued (P54); `expiresAt` = checkedAt +
ttlOf(v) (busy: checkedAt).

**C87.** Only CheckResults, counts, HolderStats, a Tag and the request's own mint and pool leave the vet. The holder
list and the creator's address live in the call's locals and reach only `holdersOf`, the tagger (bytes) and the probe.
No dep receives an address but these: `firstSeen` gets the request's mint; `notes` and `voidVenues` get venue and
program names. A throw's message is never kept. The test: over every fixture (each pass and reject path, with a stub
pass probe), `assertNoAddress(verdict, [mint, pool], 'vet-verdict')` passes, every argument the notes, voidVenues,
rent and rules deps receive passes `assertNoAddress(arg, [], ...)`, and no holder account, owner or creator address
appears in the verdict as base58 text.

**entryVerdictOf(v, nowMs, ruleVersion, reserve)** returns null unless all of these hold (P53), each read once:
1. `verdict` 'pass', `reason` null, `busy` null, `passed(checks)` (C88);
2. `checkedAt` <= nowMs < `expiresAt`, and expiresAt - checkedAt <= 60,000;
3. `ruleVersion` equals the one passed in (the version in force);
4. `venue` 'pump-curve' or 'pumpswap'; `mint` and `pool` canonical addresses;
5. `poolMinTrade` set, at least HARD minTradeFloorLamports and at most HARD positionLamports;
6. `tokenAccountBytes` 165 with `tokenProgram` 'spl', or 170 with 'token-2022' (C39);
7. `creatorKey` set; `probe.outcome` 'pass'.
Then `SafetyVerdict` {pool: {id: pool, venue, quoteMint: wSOL}, poolMinTrade, newPositionP95ExitCost:
positionExitBudget(reserve) (3,380,000 at today's caps: 27 x 125,000 + 5,000), wsolHelper: **true on both venues**
(a curve position exits on PumpSwap after graduation; stricter than s.5.5's PumpSwap only, P52), tokenAccountBytes}.
Tests import app/data-plane.ts directly (A4 scans src/ only).

**C72 through the real entry step.** With safety/cache.ts's service built in the test with a stub pass probe and a
fixed first-seen (never wired in production: data-plane's own test pins NOT_BUILT and NEVER_SEEN), a pump create_v2
fixture passes the vet, entryVerdictOf gives a SafetyVerdict and app/entry-step.ts's entryStep reaches T1 with a plan.
The same fixture with a TransferFeeConfig (type 1, 0 bps, null authorities) rejects at 'extensions', entryVerdictOf is
null and no plan exists. 3f repeats it with the real probe (C95).

**creatorKey through the real entry step and T1.** The caller passes `creatorKey` as EntrySignal's `creator` (C99).
With the tag in T1's blocked creators the entry is refused 'creator-blocked'; without it, sent; after a sent entry no
stored row holds the tag (a scan of every text cell).

### 18.9 safety/cache.ts: the cache and the service

The cache: a Map keyed `mint + '|' + pool`. `get` returns the entry only when its `venue` is the one asked, its
`ruleVersion` is the version in force, and checkedAt <= nowMs < expiresAt (a wall clock stepped back makes it a miss:
stricter). `put` stores nothing whose ttlOf is null, first drops expired entries, then the oldest while at 2,048.
TTLs (s.5.8): pass 60,000 ms; any result 'error' among the checks (or reason 'internal'): 30,000; any other reject
300,000; busy: never cached. `voidVenue(v)` drops that venue's entries and raises its generation; `voidAll()` drops
all and raises the global generation.

The service's `vet(r)`, in this order:
1. the request checked (s.18.2 step 1): `'bad-request'` (P56);
2. `rules.snapshot()` read once (a throw: a reject 'internal', uncached); a cache hit: returned;
3. the same (mint, pool, venue) running or queued: the caller joins that promise and takes no slot;
4. one running and 20 waiting: a reject, reason 'busy', busy 'queue-full', checks [], uncached;
5. else queued, FIFO; when it runs, the generations of its venue and of all are read, `vetOnce` runs, and if either
   changed meanwhile (the deploy watch, a 'newer' layout, a settings change) the verdict is returned with verdict
   'reject', reason 'busy', busy 'voided', expiresAt = checkedAt, its checks kept for the counts, uncached (P55);
   joiners get the same object. Else it is put and returned. A throw anywhere is a reject 'internal'.
The deploy watch's and the vet's `voidVenues` go to `cache.voidVenue`. Phase 4's caller (or 3h) calls `voidAll` on a
settings change; the version check makes it a backstop.

`ruleVersionOf(t)` (app/data-plane.ts, which may use node:crypto; safety/ may not): "r1-" + the first 16 hex
characters of sha256 over canonical JSON (keys sorted, bigints as digits) of: HOLDER_RULES, MINT_RULES,
EXTENSION_POLICY, PUMP_SUPPLY, METAPLEX_RULES, PROGRAM_DATA_RULES, DEPLOY_SLOTS, DEPLOY_RULES, COST_RULES,
CACHE_RULES, VET_CHECKS, FEE_RULES, and the tunables `safety.*`, `risk.tokenAgeMs`, `risk.curveProgressBps`,
`risk.costRuleBps`, `paper.pFailBps`. The vet never sees the hash function, only the snapshot's string.

### 18.10 Purity and architecture rules (A1, A3, A5, A11, A12, A13)

- A1: every new safety/ and venues/ file is pure: no timers, no clock (the clocks are injected types), no node:
  module but venues' createHash (metaplex.ts through pda.ts). safety/cache.ts needs only promises.
- A3: no new `simulate` caller (NOT_BUILT reads nothing).
- A5: execution/, exits/, risk/ import nothing from safety/ (3e-4 hands risk a number, not a file); safety/ reaches no
  storage/ file; config/caps.ts stays the only config import (cost.ts, vet.ts read HARD_CAPS; tunables are a type).
- A11: unchanged; policy.ts's two new exports import types only.
- **A12 (new)**, RUNTIME_IMPORTS_ONLY for the new files (types are free):
  - safety/cost.ts: venues/math.ts, venues/fees.ts, config/caps.ts, core/units.ts;
  - safety/deploy.ts: venues/program-data.ts, venues/pda.ts, venues/programs.ts, core/solana.ts, safety/policy.ts;
  - safety/vet.ts: SAFETY_JUDGE_IMPORTS, core/units.ts, core/redact.ts, config/caps.ts, safety/mint.ts,
    safety/holders.ts, safety/policy.ts, safety/cost.ts, safety/deploy.ts, ingest/pools.ts, venues/metaplex.ts,
    venues/pump-curve.ts, venues/pumpswap.ts;
  - safety/cache.ts: safety/vet.ts, safety/policy.ts, safety/deploy.ts, core/solana.ts, core/units.ts.
  Canaries: cost.ts importing execution/paper-model.ts's exactOut; vet.ts importing chain/client.ts's
  createReadClient; deploy.ts importing ingest/pools.ts; cache.ts importing chain/rpc.ts; each as a namespace, a
  default, a dynamic import and a re-export, as A11's.
- **A13 (new)**: ALLOWED.safety gains 'ingest'; a file rule allows a runtime import of ingest/ from safety/ only in
  safety/vet.ts and only of ingest/pools.ts (the pool-read rules of s.16.3 live there). ingest/ is pure, so the
  meta-test (ALLOWED targets of a pure folder are pure) still holds. Canaries: safety/x.ts importing ingest/pools.ts;
  safety/vet.ts importing ingest/logs.ts; safety/policy.ts importing ingest/pools.ts (A11 too). Flagged (P58): a
  wider graph for the security reviewer; the alternative, the three functions injected from app/, is more wiring for
  the same code.
- A4: app/data-plane.ts keeps its rule (app/engine.ts and cli/). venues/metaplex.ts and program-data.ts fall under
  venues' rules. A6: the allowlist gains METAPLEX_PROGRAM and Fartcoin's Metaplex PDA (s.14) with their reasons, if
  absent.

### 18.11 Failure modes and budgets

No row touches an exit: exits never call safety/ (A5), and 3e-4 checks buys only.

| What fails | Detected by | What the bot does |
|---|---|---|
| a program redeployed, its ProgramData missing or malformed | deploy watch (P1, at most every 10 min) | `venue-changed`; latched; the venues it affects voided; `deployChanged` note (3h: VENUE_CHANGED, alert); entries on that venue stop until a restart with reviewed slots (3h: paper self-test, C91) |
| the deploy read fails or is unjudged | s.18.2's judgement | error, 30 s TTL; nothing latched or cached as good; the next vet reads again |
| PumpSwap pool absent, not canonical, another mint, disabled | learnPoolKeys or poolReadOf | `venue-unsupported` or `venue-disabled` (C71, C4) |
| a newer venue layout at P1 | poolReadOf 'newer' | `layout-newer`; `layoutNewer` note; venue voided |
| batch answer short, without a context slot, stale or unjudged | s.18.2 | `read-failed` or `stale-read`, 30 s |
| mint account absent | null in the batch | `mint-malformed` why `missing` |
| SPL coin without decodable immutable Metaplex data | decodeMetaplexMetadata | `metadata-unreadable` or `metadata-mutable` |
| any account at a Token-2022 coin's Metaplex PDA (griefing included) | the batch | `second-metadata` reject (fail closed, counted) |
| first-seen unknown (restart; 3e wires none) | FirstSeen null | `too-young` |
| curve fields inconsistent; progress definition unknown | supply 0 or real above it; U35 | `curve-progress` (upper bound) |
| rent unknown | RentSource null | 'cost-rule' `read-failed`, 30 s |
| kept rent unknown (U36) | COST_RULES | `cost-rule` why `kept-rent-unknown`, on every vet until C93 |
| no size passes, or the passing sizes lie between doubling points | smallestPassing | `cost-rule` reject (a possible false reject, never a false pass) |
| the pool moved, or risk's size fails though poolMinTrade passed | 3e-4 at T1 | refused 'plan:cost-above-rule', recorded by T1 |
| creator unreadable | null creator | `creator-unreadable`; no holder reads (C31) |
| holder answer too large, stale, failed, or not summing to supply | holdersOf | s.17.4's codes |
| no probe (3e) | NOT_BUILT | `probe-inconclusive` why `not-built`: every vet rejects |
| queue full | 20 waiting | busy `queue-full`, uncached |
| a void or a settings change during a vet | generations | busy `voided`, uncached |
| wall clock stepped back | checkedAt > now | cache miss; entryVerdictOf null |
| a dep throws (rules, rent, tagger, firstSeen, probe) | try/catch | 'internal' error, 30 s; notes' throws ignored |
| a third-party address in a verdict | the vet's assertNoAddress | 'internal' reject (P59); 3i's writer refuses as well |
| a client call that never settles (a chain/ bug) | none in safety (no timers) | the queue fills and every vet is busy (fail closed); 3h alerts on a vet over 60 s (C100) |

Budgets ((s.18) for s.9's vet row), each call P1 `safety`, one at a time:

| Call | Curve vet | PumpSwap vet |
|---|---|---|
| deploy check, gMA of 4 x 45 B | at most once per 10 min (and again after a failed one) | same |
| gMA [pool] | 0 | 1 (300 B) |
| gMA batch | 1, 5 keys | 1, 7 keys |
| gPA holders | 1 (SPL) or 2 (Token-2022) | same |
| simulate | 0 in 3e ((s.19) 3f: 0 to 2, plus 1 to 3 pre-reads, s.19.10) | same |
| CPU | at most 29 costAt evaluations, each at most 2 x 128 candidates; holders up to 20,000 accounts | same |

At most 3 gMA and 2 gPA per vet against P1's reserves of 6 gMA and 4 gPA per 10 s: still "about one vet per 10 s at
most" with the entry step's own P1 reads. Memory: at most 2,048 cached verdicts, 20 queued requests, one holder list.

### 18.12 UNVERIFIED, design points, conditions, owner questions

Still UNVERIFIED, each designed around (researcher, read-only, counts only, P7):
- U35 (new): pump.fun's initial real token reserves (Global) and its progress definition. Around: the upper bound
  (s.18.6), C96.
- U36 (new): whether a pump.fun or PumpSwap buy creates an account for the buyer that it keeps (the user volume
  accumulator, RISK_POLICY s.5), its size and rent, per wallet or per buy. Around: kept rent unknown fails every
  size (C93).
- U37 (new, C79's sample): on recent create_v2 mints (aim 50), how many have any account at their Metaplex PDA (owner
  and size only); on recent SPL pump mints, that the Metaplex account decodes with s.15's layout to `is_mutable` 0.
  Before 3e-3 is final; any loss of real coins is a design review, never a quiet change.
- Carried: graduation timing (limit 23); what the 2026-12-04 redeploys changed; Metaplex accounts other than 607 B
  (the decoder needs no fixed length).

Design points for the reviewers (P39 to P59; each stricter or equal unless flagged):
- P39, read order, one call at a time, and no vault-key memory in the vet: +1 gMA per PumpSwap vet. Equal or stricter.
- P40, the four ProgramData in one read; Token-2022 judged for every mint (stricter than s.5.5 item 0); a change
  latched until a restart with reviewed slots (stricter than D4 (8) until C91); a failed read never latches.
- P41, unjudged answers are `stale-read`, a missing context slot `read-failed` (stricter).
- P42, the cost rule before the holders and the creator-null stop before the holder reads (s.5.5 had holders and
  creator first). Equal on what passes; fewer reads on rejects; C78 sees no holder numbers on coins rejected earlier.
- P43, curve progress as an upper bound (stricter).
- P44, age from an injected first-seen; unknown is too young; 3e wires none (stricter).
- P45, the Metaplex decoder is stricter than the program's reader (UTF-8, the verified byte, `is_mutable` not the last
  byte); any account at a Token-2022 coin's PDA rejects, System-owned lamports included (griefable, fails closed).
- **P46 (flagged, an interpretation)**: s.5's "venue fees, both legs" and "price impact, both legs ... our own buy
  included in the exit quote" are counted as one round trip, s - n(s): the lamports a buy and an immediate sell at
  the read's reserves lose, both fees and both impacts included. The sell fee is taken on the real gross (stricter
  than "on expected proceeds at an unchanged price", which is smaller). A per-leg reading against each leg's own
  pre-trade price would add t x (P1 - P0), about 2 s^2 / Q (for example 4 bps at s = 0.06 SOL and Q = 30 SOL); not
  adopted because that move is not money lost and the 1% slippage allowance covers adverse moves; the reviewers may
  ask for it (stricter, small).
- P47, slippage on s for both legs (stricter); network at the hard caps over 1 - p with p at least 2,000 (equal to
  s.5.5); the paper model's +2,000 for a bid clamped under the p75 is not added (equal to s.5's 1/(1 - p_fail): the
  rule prices the hard CU caps, which no p75 clamps; flagged in case a reviewer reads it otherwise); rent share
  rounded up (equal); kept rent unknown fails (stricter); extra sells 0 (equal, C94).
- P48, the search runs from the HARD floor to min(HARD per-trade cap, the HARD pool share of 2 x quoteReserve):
  sizing can never go above it (equal).
- P49, the search is sound, exact on up-sets, else stricter (a larger minimum or none).
- P50 (main session, replacing the architect's copy of paper-model's k = 1 pricing): cost.ts prices through an
  injected `Pricer`; production wires paper-model's new `exactQuote` (exactOut's body, returning the venue fee too;
  exactOut unchanged in behaviour). One pricing for the fill, T1's quote and the cost rule, so they cannot drift; the
  cost of it is a small refactor of reviewed step 8 code (D14's full review), against a copy of about 100 lines of
  money math guarded only by a property. Equal.
- P51, 3e-4: T1 applies the cost rule at the plan's own size on its own read (stricter; makes s.5.5 item 9 true).
- P52, `wsolHelper` true on both venues (stricter).
- P53, entryVerdictOf's conditions beyond s.5.5's (time order, TTL bound, version, bytes against the program,
  creatorKey, probe pass) (stricter).
- P54, a verdict's life counts from the vet's start (stricter).
- P55, the cache: venue must match; a vet voided while running is busy and uncached; 2,048 entries (equal or
  stricter).
- P56, `vet` returns `'bad-request'` for a malformed request (equal: no verdict, no entry, never a throw).
- P57, the probe is a seam (ProbeStep); production wires NOT_BUILT (equal to s.5.5 item 10); tests use a stub pass
  only to reach the pass path.
- **P58 (flagged)**, A13 lets safety/vet.ts import ingest/pools.ts at run time: one new edge.
- P59, the vet scans its own verdict with assertNoAddress before returning it (stricter, C87).

Against s.5.5, s.5.8 and s.17: looser in none. Two points are interpretations flagged above (P46, P47's clamp), one
a graph widening (P58).

Conditions met here: C4 (every null account mapped: ProgramData `missing`, curve or pool `venue-unsupported`, mint
`mint-malformed`, Metaplex `absent`; an empty fee list is no quote), C31 (stage E), C39 (s.18.8), C59 (s.18.2), C71
(s.18.6, s.18.7), C72 (s.18.8, with 3f's end-to-end in C95), C79 (s.18.2, s.18.5, U37), C87 (s.18.8), C88 (s.18.4,
s.18.8). Checked: C45 (the vet reads through the client, whose calls carry their own timeouts; the 6 s pool-read
bound is the entry step's), C48 (P1 is never shed; a denial is `read-failed`), C49 (the deploy check at P1 in the
vet; 'newer' noted from P1), C55 and C68 (counted in 3h: C100), C85 (unaffected: cost.ts uses a buy overlay only; it
stays due before a paper soak, and 3e runs none).

New conditions:

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C91 | s.18.3, s.18.9 | 3h wires createSafety in app/engine.ts (the counting client, the daily rent cache, app/tags.ts's Tagger, the notes to VENUE_CHANGED with its alert, voidAll on a settings change, 3g's first-seen) and D4 (8) for paper: a latched deploy change clears after the venue's builder self-test passes (live waits for the owner), never by a restart alone | 3h | app/data-plane.ts, app/health.ts |
| C92 | s.18.3 | before 3e-2 is final the researcher re-reads the four ProgramData (slice 0..45) and confirms the venue layouts still match s.13; DEPLOY_SLOTS take that row, cited in the test | 3e-2 | VERIFIED_FACTS |
| C93 | s.18.7, U36 | U36 recorded and COST_RULES.keptRentLamports set from it with a test, before any strategy's paper run; until then every cost check fails `kept-rent-unknown`; more in s.21.20 | Phase 4 | safety/cost.ts |
| C94 | RISK_POLICY s.5 | an exit policy that plans a partial sell or keeps a moonbag adds its extra-sell costs and kept rent to cost.ts in the same change, or no entry may use it | Phase 5 | safety/cost.ts |
| C95 | C72 | with 3f's probe, the C72 test runs end to end without a stub probe | 3f | tests |
| C96 | s.18.6, U35 | the curve-progress bound changes only after U35 is recorded, through a reviewed change with tests at the new edges | after U35 | safety/vet.ts |
| C97 | s.18.7 | Phase 4's strategy designs state what the cost rule leaves tradeable (today: no curve coin at 0.06 SOL); a change that lets one pass loosens a limit and is the owner's decision | Phase 4 | the strategy design notes |
| C98 | P50 | cost.ts prices only through the injected Pricer, and app/data-plane.ts wires paper-model's exactQuote for the vet and entryCostOf alike (a test pins both); the agreement property (roundTrip's overlay against overlayOf) runs with any change to either file (C85's fix included) | always | tests/unit/safety/cost-agreement.test.ts |
| C99 | s.18.8 | Phase 4's T1 caller takes a verdict only from SafetyService.vet and entryVerdictOf with the version in force, never from storage (3i's rows are records, not approvals), and passes `creatorKey` as the signal's creator | Phase 4 | the T1 caller |
| C100 | s.18.11, s.18.14 | 3h counts 3e's codes for C78 (venue-changed by program and why, curve-progress by why and by the curve's mayhem flag (P60), too-young by why, cost-rule by why, metadata-unreadable by why and source, busy by why) and alerts on a vet running over 60 s | 3h | app/health.ts |

Owner questions: none. Nothing here loosens a limit, and DECISIONS.md already answers the rest (D4 (8) for the
deploy check). For the owner to know (STATUS, plain English, no decision now): "The safety check is complete except
the test sale, so for now it refuses every coin on purpose. Its cost check shows that, with today's limits, coins
still on pump.fun's bonding curve cannot pass: fees and safety margins eat about 4.5% of a trade before network
costs, and our largest allowed trade (0.06 SOL) is too small to cover the rest. Coins that have moved to PumpSwap
can pass. Whether to change that is a Phase 4 question for you, not now."

### 18.13 The split of 3e, and the tests to write first

Four parts, each with tests first, its own commit, its own planted-bug run, "as built" notes here and TEST_PLAN s.3,
and D14's full review. All are **M**. R3 reviews them with 3f, in this order, each its own commit range.

| Step | M | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|---|
| 3e-1 | M | safety/cost.ts; A12 for it; execution/paper-model.ts's exactQuote (P50: exactOut's body, exactOut its `out`) | exactQuote's out equals exactOut and its venueFee the fill's rule on random reads (P: the best candidate's fee); a pricer that throws or answers a non-bigint, t = 0 or fb above s is `no-quote` (P); each s.5 item pinned: network 87,500 and 162,500 at p 2,000 from HARD_CAPS (P: p not raised to 2,000, x(1 + p) for /(1 - p), floor, the exit CU price on the buy, tip 1,000); slippage 100 bps on s for both legs (P: one leg, on n); rent share 151,384 at 170 B (P: floor, whole rent); kept rent null fails (P: read as 0); costBps rounded up (P); the rule min(tunable, 500) at rule and rule + 1 (P: `<`, a tunable above 500 used); the round trip with our buy in the exit quote (P: the sell on the unmoved read, quoteAdded = s); worst candidate on both legs (P: best, first); the 1% switch on the sell counting the overlay (P); the payout cap (P); venue loss never negative (P); the agreement property against exactOut and overlayOf (P: `near` only on the sell); smallestPassing by brute force on every threshold over ranges up to 600 (P: returns lo, mid off by one, last doubling not clamped to cap, cap never tried) and on 10,000 random sets: the result passes, result - 1 fails or result = floor, null only when no doubling point passes (P); at most 29 evaluations at the real range (P: a linear scan); poolCost's bounds from quoteReserve and HARD values (P: effectiveQuote, the tunable share), atMin and atMax, `pool-too-small`; the curve result of s.18.7 pinned as a property of the rule (not a goal); never a throw (property) | 3c, 3d |
| 3e-2 | M | venues/program-data.ts, venues/metaplex.ts, pda.ts's export, safety/deploy.ts, policy.ts's checkResult and metadataCheck; A12 for deploy.ts; the fixtures | decodeProgramData at each edge (P: owner, 44 and 46 B, tag 2 and 4, Option tag 2, the slot read big-endian); DEPLOY_SLOTS pinned to C92's row (P: any slot off by one); the watch: 599,999 ms cached, 600,000 re-read (P: never re-read), a backward mono re-reads, one call of four keys with slice 0..45 at P1 safety (P: no slice, P0), each why per program (P), latched with no further read (P: cleared by a good read), which venues each program affects (P: pump-fees for one venue), notes and voids once per new latch (P: on every vet), a throwing note (P), a failed read never latches or caches (P); metadataPda equal to Fartcoin's s.14 PDA (P: seed order); every Metaplex layout rule at its edge (P each: key 3 and 5, 32/33, 10/11, 200/201, a length past the end, invalid UTF-8, creators tag 2, count 6, verified 2, flags 2, `is_mutable` as the last byte), the offset formula at 323 and 361 (P: off by one), `mint-differs` only after a valid layout (P), no address in any parse (property); metadataCheck's rows (P: mutable passes, a System-owned PDA ignored for Token-2022, SPL's null kept) | 3e-1; C92; U37 for the Metaplex counts |
| 3e-3 | M | safety/vet.ts, safety/cache.ts (cache and service), app/data-plane.ts (createSafety, ruleVersionOf, entryVerdictOf, entryCostOf, NEVER_SEEN, NOT_BUILT); A12 for vet.ts and cache.ts; A13 with its canaries | the read order and one call at a time with a recording client (C59, P: Promise.all, the PDA missing for Token-2022, the mint twice for a pool, P0); each answer rule of s.18.2 (P each); the PoolRefusal table (C71, P: not-canonical to venue-disabled), 'newer' notes and voids (P); curve-complete, progress at limit - 1 and limit (P: `<=`), unreadable (P); stage stop rules: D runs all its checks (P: stops at the first), creator null makes no gPA (C31, P), a cost reject makes no gPA (P); the 13-name rule and `reason` (C88, P each: a missing name, a duplicate, SPL's null, a null size); liquidity on quoteReserve at the limit and one under (C71, P); age null, at limit, one ms under (P); creatorKey from the creator's bytes (P: the mint, text); 165 and 170 (C39, P); C87's property (P: the holder list or a throw's message in the verdict); the cache's TTLs at each edge, busy uncached, version and venue mismatch, wall clock back, voidVenue only that venue, voided in flight to busy for every joiner, joins take no slot, 20 waiting then queue-full, FIFO, 2,048 (P each); a deploy change voids both venues for pump-fees (P); ruleVersionOf changes with each listed input and only those (P: one left out); entryVerdictOf: each condition removed in turn (P each), the fields, 3,380,000, wsolHelper on a curve (P); createSafety wires NOT_BUILT and NEVER_SEEN and every vet over the fixtures rejects (P: a stub wired); C72 and the creatorKey through entryStep and T1 (s.18.8, P: type 1 allowed, the tag stored) | 3e-2; U37 |
| 3e-4 | M | the cost rule at risk's own size: risk/approve.ts, risk/recheck.ts, app/caps.ts, app/entry-step.ts, data-plane's entryCostOf wired into EntryStepDeps; RISK_POLICY s.12 limit 14's row | 'cost-above-rule' at rule + 1, a pass at the rule, null refused, a non-integer refused, HARD 500 over a tunable of 500, a tunable of 200 applied (P each: `<`, null passes, the tunable ignored); never on an exit (P); approveBuy reads costBps once and previewBuy not at all (P); the entry step's figure at the plan's inAmount on its own read (P: at poolMinTrade, on another read); a PumpSwap size above the `all` switch refused at T1 though poolMinTrade passed (P); exitPlanCapsOf's field (P); step 8's tests changed only by the new field, never a loosened assertion (the diff reviewed) | 3e-1, 3e-3 |

This design is UNREVIEWED: review R3 reads it with 3e-1 to 3e-4 and 3f.

### 18.14 What the 3e research found, and what it changes (2026-12-14; UNREVIEWED, to review R3)

The researcher's pass (VERIFIED_FACTS s.17, docs/research/phase3e-vet.md; 718 read-only calls) closes C92 and U37,
settles most of U35 and U36, and found one fact that moved: **rent**. The main session re-read rent itself
(getMinimumBalanceForRentExemption, 2026-12-14 14:41Z: 0 B 329,600; 137 B 682,375; 165 B 754,475; 170 B 767,350).
Nothing found loosens a limit, and no owner question follows.

- **C92, met.** The four ProgramData read at 09:49Z and again at 14:47Z: the slots of s.18.3's DEPLOY_SLOTS, the
  same upgrade authorities, and the venue accounts at s.13's lengths and discriminators. The table stands; 3e-2's test
  cites VERIFIED_FACTS s.17. decodeProgramData never reads the authority's body (s.18.3), which the finding that
  Metaplex's ProgramData keeps a non-zero body under tag 0 confirms is right.
- **U37 / C79, met.** 0 of 1,382 Token-2022 pump coins (150 fresh create_v2 mints read twice up to 15.4 h old, and
  1,247 coins seen trading, up to 16.3 days old) have any account at their Metaplex PDA, so s.18.5's
  `second-metadata` reject costs no coin seen. On the SPL side, 19 trading coins and the 4 public vectors all decode
  with s.15's layout to `is_mutable` 0 (19 pass, 0 rejects). Lengths 607 B and **679 B**: s.18.5 already needs no
  fixed length (the copy must equal `space`, and `is_mutable` must not be the last byte); 3e-2's tests add a 679 B
  vector (zeros after the fields). SPL coins are a small share (18 of 312 trading pools, 0 of 996 curves).
- **U35, partly met.** Each curve starts from Global's values (I = 7.931e14 of S = 1e15; docs, SDK and 920 live curves
  agree). pump publishes no progress metric, so s.18.6's bound stays (P43, C96): on a non-mayhem curve it reads
  0.2069 + 0.7931 p, 2,069 bps at creation, and the HARD 9,500 fires at p of about 93.7% sold (stricter, as designed).
  **Mayhem curves break the bound's premise** (R above I on 232 of 482, above S on 81). Every such coin still rejects
  ('mayhem' in stage D by the curve's flag), but stage C stops first, so about 17% of active mayhem curves carry
  `curve-progress` {why: 'unreadable'} instead of `mayhem` (P60 below). C96 stays open for the progress definition.
- **U36, met in substance; C93 stays Phase 4.** A first buy on pump.fun creates the buyer's user volume accumulator
  (seeds ["user_volume_accumulator", user], 137 B, 682,375 lamports at today's rent), kept by the venue; PumpSwap keeps
  its own (same seed under its program, same size). One per wallet per program, not per buy; closable only by the user,
  its lamports returning to the user (from the account list; the close conditions UNVERIFIED). 3e keeps
  `COST_RULES.keptRentLamports` null (every cost check fails `kept-rent-unknown`), as designed: 3e rejects every coin
  anyway (NEVER_SEEN, NOT_BUILT), and the value is a Phase 4 decision with a test (C93). **Recommendation for C93**:
  count the rent of one 137 B account per venue on every entry (stricter than once per wallet, and true until the bot
  closes its accumulators), priced from the node's rent at 137 B rather than a constant (the rate moved within two
  weeks), so the caller passes `rentFor(137)` as `keptRentLamports`; the input of s.18.1 already allows it.
- **Rent fell to (128 + bytes) x 2,575 lamports** (Rent sysvar: 2,575 per byte-year, threshold 1.0; 5,080 on
  2026-11-29). The bot already takes rent from the node (chain/client.ts; RentSource), so no amount was wrong; lower
  rent only makes every rent margin wider. Two follow-ups:
  - chain/decode.ts's `RENT_LAMPORTS_PER_BYTE = 5_080n`, the formula the client compares against, is stale, so the
    `chain-rent-formula` event fires on every rent read. **3e-0** (its own commit, reviewed code, R3): the constant
    becomes 2,575 with VERIFIED_FACTS s.17 cited, and the tests that pin the formula follow; nothing else changes.
  - s.18.7's worked figures at today's rent: rent share 76,735 at 170 B and 75,448 at 165 B (the formula is
    unchanged; tests pin it at any rent). **C97 recomputed**: on a curve at 1.25% per side the fixed costs are now
    250,000 + 76,735 = 326,735, needing s of about 63,400,000 lamports (0.063 SOL) with kept rent 0: still above the
    0.06 SOL cap, so **still no bonding-curve coin passes**, now by a narrow margin. PumpSwap at 0.30% per side passes
    from about 0.0136 SOL with kept rent 0, or about 0.042 SOL with C93's recommended 682,375 counted on every entry.
    The plain-English note of s.18.12 stays true.
- **A 115 B graduated curve exists** (2 of 1,247; s.13 knew 150, 166 and 206 B). The curve decoder refuses it, which
  is harmless while a graduated coin's venue comes from its pool; 3e-3's tests pin that a 115 B curve is
  `venue-unsupported` {why: 'malformed'}, never a pass (fail closed).

New design point:
- **P60 (counting only)**: stage C ('venue') runs before 'mayhem', so a mayhem curve whose real reserve is above its
  supply field rejects as `curve-progress` {why: 'unreadable'}, not `mayhem`. Equal on what passes (nothing). Not
  reordered: moving the mayhem test ahead of 'venue' would put a mint parse before the curve read, against s.18.2's
  order. C100 (3h) counts `curve-progress` {why: 'unreadable'} by the curve's mayhem flag so C78 can tell the two apart.

Still UNVERIFIED after s.17, each designed around: pump's progress definition (U35, C96); mayhem's initial reserves;
which PumpSwap buy kinds create the accumulator alone; the accumulator's close conditions; when and why rent fell.

### 18.15 As built in steps 3e-0 and 3e-1 (2026-12-14; UNREVIEWED, to review R3)

Built as s.18.1, s.18.7 (amended with `keptRentLamports`) and s.18.14 say, in two commits, with these notes for the
reviewers:
1. **3e-0** (its own commit): chain/decode.ts's `RENT_LAMPORTS_PER_BYTE` is 2,575 (VERIFIED_FACTS s.17), the
   comment cites it; nothing else changed. The formula is only compared with the node's answer (the chain's value
   wins), so this only stops `chain-rent-formula` firing on every rent read. Tests first (the test-engineer):
   decode.test.ts, decode-7h.test.ts (its table is now s.17's six live values, 0 to 170 B; the 82 B row, never read
   live at the new rate, is gone) and client.test.ts's formula-backed fake. Rents used as plain inputs elsewhere are
   inputs, not the formula, and stay.
2. **3e-1 files**: safety/cost.ts (COST_RULES, Pricer, CostInputs, CostParts, CostAt, PoolCost, legAttemptLamports,
   roundTrip, costAt, smallestPassing, poolCost); execution/paper-model.ts's `exactQuote` (exactOut's body returning
   the worst candidate's frozen {out, venueFee}; exactOut is now its `out`, behaviour unchanged, P50); rule A12's
   entry for cost.ts (runtime imports only venues/math.ts, venues/fees.ts, config/caps.ts, core/units.ts; cost.ts
   uses the last two) with a canary test of every import form. Nothing calls cost.ts yet (3e-3 and 3e-4 will).
3. **Readings of open points, now the contract** (the test-engineer's R1 to R10, named in the test headers):
   - R1 the steps in order, the first failure answers (bad-input, then kept-rent-unknown, then no-quote);
   - R2 a throwing input read is bad-input; R3 costAt does not judge the read (the pricer does: no-quote);
   - R4 both answers must be two u64 bigints, the sell's venueFee included, and fb equal to s is a quote;
   - R5 poolCost: a quoteReserve that is not a u64 is bad-input (maxSize 0); R6 pool-too-small before any pricing,
     atMax null then; R7 a buy with no answer is the only pricer call; R8 smallestPassing returns null for a floor
     under 1 (the doubling of 0 never grows);
   - R9, settled by the main session after the planted-bug run: only an answer of exactly `true` passes (1, 'yes'
     or an object is a fail; stricter), with a test;
   - R10 a total past 2^64 - 1 (only with a kept rent or size near 2^64): the exact bigint sums, never a throw.
   Main-session choices, each tested: `costRuleBps` any integer (`Number.isInteger`, as the text says; a huge one is
   500, a negative one passes nothing); `costBps` is the formula's number, `Number(ceil(10,000 x total / s))`, exact
   up to 2^53 and judged for `passes` on the exact bigint (a first version clamped it to 2^53 - 1, which the
   reference property caught about one run in ten; fixed); the pricer's `exactQuote` is read once in the input check
   and that function is the one called; roundTrip refuses a size of 0 or outside u64 before any pricer call; poolCost
   prices each size once (a size the search revisits, M or the minimum, is not priced again), so at most 29 costAt
   calls at today's caps, as s.18.7 counts.
4. **Two text points the tests settled**: s.18.7 step 3 lists "over the curve's real tokens" among no-quote, but the
   fill's rule (exactOut's, the pricer's) caps such a buy at the real tokens and quotes it, the unspent input counted
   in fb and so in the venue loss (stricter); the tests follow the pricer. RISK_POLICY s.5 prices the sell fee "at an
   unchanged price"; the tests follow P46 (our own buy in the exit quote: stricter).
5. **C97 at today's rent** (s.18.14): a pump.fun curve at 1.25% a side costs 502 bps at 0.06 SOL with kept rent 0, so
   "no curve coin passes" now holds by 2 bps: a token-account rent of 685,170 (about 9% below today's 754,475 or
   767,350) makes it exactly 500, a pass (pinned in cost.test.ts). That is the rule working (lower real costs), not
   a loosened limit; with C93's recommended kept rent (682,375 a venue, on every entry) it stays far above. Phase 4's
   C97 note must say so. Pinned at today's rent: DEEP_POOL's minimum trade 13,604,020 (42,015,040 with the
   accumulator kept); on a 1,000 SOL pool the 1.20% fee tier passes at 0.06 SOL and 1.25% does not.
6. **Tests first**: written by the test-engineer from s.18 without reading cost.ts (D14). It disclosed that it read
   paper-model.ts in full early in its task, before it was told to keep to its exported types; the exactQuote tests
   hold it to an independent oracle and to exactOut. It checked its tests on a stand-in of its own (88 tests, 52 of 56
   planted bugs at first, then a test added). Against the real code, all passed on the first run but one property
   (a costRuleBps of 2^53: the code then demanded a safe integer; fixed as item 3 says).
   - tests/unit/safety/cost.test.ts (61; 2 added by the main session after the planted-bug run, see item 7): every s.5
     item pinned by hand-worked numbers and fake pricers (network 87,500 + 162,500 at p 2,000, slippage on s for both
     legs, rent share at both rents, kept rent, every ceiling, the rule at rule and rule + 1 with HARD 500 over a
     tunable), the input checks in order, every no-quote case, roundTrip's two calls and overlay, poolCost's bounds
     from quoteReserve and the HARD values, smallestPassing by hand, C93 (null on both venues), C97 at both rents.
   - tests/unit/safety/cost-agreement.test.ts (8, C98): roundTrip with paper-model's exactQuote equals exactOut on the
     buy and exactOut with overlayOf([that buy]) on the sell, on random curve and pool reads; the 1% switch counts our
     own buy; the payout cap after our buy; the worst candidate on both legs.
   - tests/unit/execution/paper-model-quote.test.ts (10): exactQuote's out equals exactOut on every read; its fee is
     the fill's rule (the worst set's own fee, capped at the budget on a buy, the larger fee on a tie); it throws where
     exactOut throws, with the same codes. tests/unit/execution/paper-model.test.ts's exact export list gained
     `exactQuote` (one line in a reviewed test: for the reviewers).
   - tests/property/safety/cost.property.test.ts (11): costAt and poolCost equal tests/unit/safety/cost-ref.ts (a
     reference that imports nothing from src/) on random reads, sizes and inputs, each property reaching the pass
     path at least 30 times in 1,000 runs; smallestPassing against brute force on ranges up to 600 and on random sets
     (the result passes, the size below fails or is the floor, null only when no doubling point passes, at most 29
     evaluations at the real range); never a throw and every result frozen and well formed on hostile input; C97 at
     rents of 754,475 and more.
   - Every random test was repeated to look for flakiness (the hostile-input property 40 times, the property file 15,
     the agreement and quote files 10 each, the unit file 5): no failure.
7. **Planted bugs** (ops/mutate.py, each `old` checked unique): 96 against cost.ts and exactQuote (s.18.13's 3e-1 row
   and the test-engineer's 62 targets), 93 caught; three of them (a floor of 0 unguarded, a linear scan, mid - 1)
   only by the runner's 600 s timeout, as the targets file foresaw. Of the 3 survivors, 2 gained a test each and are
   now caught: roundTrip's own size-0 guard removed (a fake pricer answering tokens for 0 lamports) and a truthy
   predicate answer taken as a pass (R9). The one left removes inputsOf's "not an object" guard: every input the
   contract names still answers bad-input (costAt's catch turns the failed read of null or undefined into it, and a
   primitive has no fields); only a function object carrying valid fields would be accepted, which no caller makes.
   A12 on the real file: 4 of 4 (exactOut, the tunables, chain/ imported at run time; a clock read). 3e-0: 5 of 5
   (the old rate, the rate off by one each way, the overhead off by one or dropped).
8. **Checks** (2026-12-14), all exit 0: typecheck; lockfile; 3,535 of 3,535 with the coverage gate (99.71% lines;
   cost.ts 99.31%, lines 242-243 unreached: smallestPassing's outer catch, which the predicate's own catch makes
   unreachable; paper-model.ts 99.55%, the same lines 533-534 and 579-580 unreached as before; decode.ts 100%); the
   root pytest, ruff, mypy and the 47 guard-hook tests.

### 18.16 As built in step 3e-2 (2026-12-14; UNREVIEWED, to review R3)

Built as s.18.1, s.18.3 and s.18.5 say, with these notes for the reviewers:
1. **Files**: venues/program-data.ts (PROGRAM_DATA_RULES, decodeProgramData); venues/metaplex.ts (METAPLEX_PROGRAM,
   METAPLEX_RULES, metadataPda, decodeMetaplexMetadata, MetaplexParse, MetaplexRead; METAPLEX_PROGRAM is not added
   to PROGRAMS); venues/pda.ts's loader constant exported as UPGRADEABLE_LOADER (value unchanged); safety/deploy.ts
   (DEPLOY_SLOTS, DEPLOY_RULES, VENUE_PROGRAMS, DeployNotes, DeployWatch, createDeployWatch); safety/policy.ts's
   checkResult, metadataCheck and CHECK_RESULT_RULES (its runtime imports unchanged: A11 holds). Nothing calls them
   yet (3e-3's vet will). venues/metaplex.ts imports core/encode.ts at run time (base58Exact for the PDA seeds and
   the mint compare), beside s.18.1's three files: A12's entry names it; node:crypto only through pda.ts. C92 is
   met: DEPLOY_SLOTS are VERIFIED_FACTS s.17's re-read rows, which deploy.test.ts cites. C79's Metaplex half (the
   decoder and the 'metadata' row) is built; its read in the batch comes with 3e-3's vet.
2. **checkResult and A11 (main session).** s.18.1 asks that every string pass assertNoAddress and that policy.ts's
   runtime imports stay as they are; core/redact.ts is not among them. Chosen: a bound stricter than the scan,
   CHECK_RESULT_RULES = at most 16 entries, each key and each string at most 31 characters, so that no text can hold
   the scan's run of 32 base58 characters; numbers must be a plain object (Object's prototype, no symbol key, own
   enumerable data properties only: a getter is never called), finite numbers or such strings. A test pins the link
   (a run of 31 base58 characters is not address-like, one of 32 is; if the scan ever looks for shorter runs it fails
   and the rule must follow). Every result s.18 names fits (the longest strings are 20 digits). The rejected options:
   a reviewed A11 change adding core/redact.ts (wider graph), or a copy of the scan (drift). The vet's last act stays
   the scan itself (P59).
3. **Readings of open points, now the contract** (the test-engineer's, named in each test header):
   - checkResult: R1, settled: a name that is no SafetyCheck gives error `internal` {} named 'deploy' (never the bad
     name, never a throw); R2 the internal error's numbers are {}; R3 numbers are copied, the caller's object
     untouched; R4 finite numbers only; R5 plain data only (above).
   - metadataCheck: a `metaplex` that is not a well-formed MetaplexRead is `internal` {} on both programs (R6 allowed
     second-metadata after a Token-2022 pass too; the code refuses it first, the stricter of the two); R7 a Token-2022
     in-mint result is passed on unchanged; R9 it judges metadata only. Facts are read once: inMintMetadataCheck's
     steps moved into a private helper both use (no behaviour change; its tests unchanged).
   - decodeMetaplexMetadata: R1 an unreadable account is `layout` at null before the owner; R2 `space` compared
     strictly; R3 the owner as the exact string; R4 each field read once; R5 to R7 the offsets: null for `owner` and a
     length not `space`, 0 for the key, each string at its u32 length, the creators' tag, then the count (a count cut
     short is at the count, 322 with s.15's padded strings), each verified byte, primary sale, is_mutable at
     isMutableAt (also when it is missing or the last byte), `mint-differs` at 33; R8, partly settled by the main
     session: the creators are read in order and a creator cut short is `layout` at its own start (tested); a header
     under 65 bytes is at 33 (not pinned); R9 metadataPda on a bad mint is a TypeError that does not repeat the
     value; R10 a bad mint is never ok; R11 a creator count of 0 is accepted; R12 empty strings and NUL bytes are
     valid.
   - decodeProgramData: R1 `space` a safe integer of at least 45; R2 a u64 above 2^63 - 1 is `layout`; R3 hostile
     input is never ok; R4 each field read once; R5 the owner as the exact string.
   - createDeployWatch: R1 voidVenues once per newly latched program; R2, settled: "no change among the four" is
     read literally, so a read that still shows an already latched change is not a good read and the other venue
     reads on each vet until all four are the known versions again (stricter: more P1 reads, never a missed
     change), with a test; R3 a read failure's numbers are exactly {why}; R4 `judged` exactly true, checked before
     the context slot; R5 a throwing voidVenues changes nothing; R6 frozen all the way down; R7 a throwing or NaN
     monotonic clock never passes without a read (a throw is `internal`); R8 a venue other than the two is
     `internal`, no note, no void; R9 a latch keeps its first why; R11 all four judged whichever venue asked.
     Options that cannot be read make a watch whose every check is `internal`; notes and voidVenues are each called
     in their own try/catch, so a note or a void that is no function changes nothing (the latch holds).
4. **Tests first**: written by the test-engineer from s.18 without reading the new code (D14). It checked them on a
   stand-in of its own in the scratchpad (226 tests, 50 planted bugs caught) and found three mistakes in its own
   tests there. Against the real code, all passed on the first run but one: a creators count cut short was reported
   at the tag (321) where the tests read the count's own offset (322); the code follows the tests. A later full run
   then failed one Metaplex property (seed 1533121243, after two full runs had passed): with three creators in an
   account cut short inside the third and the first creator's verified byte 2, the code reported the count (it
   checked the whole list's length first) where the reference reads the creators in order, as borsh does, and finds
   the verified byte first. Both refuse; only the offset differed. The code now reads the creators in order (a
   creator cut short is `layout` at its start), a unit test pins the case, and the property passed 40 runs in a row.
   - tests/unit/venues/program-data.test.ts (36; 1 added by the main session, item 5): the layout byte by byte, the
     live shapes of VERIFIED_FACTS s.14 and s.17 (a tag 0 with a non-zero body is `none`), the order of the
     refusals, UPGRADEABLE_LOADER and the four PDAs, hostile input, the exact export list.
   - tests/unit/venues/metaplex.test.ts (63; 1 added by the main session, above) with metaplex-ref.ts (a builder and
     reference decoder, no src/ import): the 607 and 679 B live shapes (s.17), every cap at max and max + 1, UTF-8,
     creators 0 to 5 and 6, each flag 0, 1, 2 and 255, isMutableAt by the formula on a grid, the mint compare (all 32
     bytes, never the update authority, only after a valid layout), four live PDA vectors and the seed order, hostile
     input, no text or address in any parse.
   - tests/unit/safety/policy-metadata.test.ts (33; 2 added and 1 extended by the main session: items 2 and 5, and an
     extension value that throws when read, which the coverage run showed untested once inMintMetadataCheck's steps
     moved into the helper): checkResult's rules and readings; metadataCheck's rows for both programs, end to end
     through parseMint and decodeMetaplexMetadata.
   - tests/unit/safety/deploy.test.ts (86; 2 added by the main session: R2, and options that cannot be read): one P1
     `safety` call of the four PDAs with the {0, 45} slice; the cache at 599,999 and 600,000 ms and a clock going
     back; every program and why, latched, noted and voided once, on the right venues; the first program in order
     reported; every failed read of s.18.2, nothing latched or cached; hostile venues, clients, clocks, notes and
     voids; every result scanned.
   - Properties: program-data (2) and metaplex (9) against the references on random and one-byte-changed bytes;
     deploy (1: 300 random sequences of up to 30 checks against invariants: one read only when due, every change
     latched once, a latch never cleared, never a pass on a latched venue); policy-metadata (2: checkResult against a
     test-only oracle built on assertNoAddress, metadataCheck never a pass outside its two passing rows). Each of the
     four files was run 15 more times after the creators fix: no failure.
   - tests/architecture/import-graph.test.ts: A12 entries for safety/deploy.ts, venues/program-data.ts and
     venues/metaplex.ts with canaries of every import form; fixture-scan.test.ts's allowlist gains METAPLEX_PROGRAM,
     four Metaplex PDAs (Fartcoin's, the pump docs' example coin's, two FAQ coins') and the two FAQ mints, each with
     its reason.
5. **Planted bugs** (ops/mutate.py, five sets, each `old` checked unique; the test-engineer's 97 targets and s.18.13's
   3e-2 row): 114, 109 caught on the first runs; each of the 5 survivors gained a test and is now caught, so 114 of
   114: decodeProgramData judging the caller's bytes in place (equivalent for a plain array, as the parse keeps only
   numbers; a view whose `length` lies now tells them apart), checkResult keeping a hidden (non-enumerable)
   property, metadataCheck taking a parse with 6 creators (or a negative count, or a fractional offset) as well
   formed, and, after the creators fix, the first version's whole-list check and a creator cut short read past the
   end (both refuse, at another offset; now pinned). By set: program-data and the loader 20 of 20; metaplex 32 of
   32; policy 22 of 22; deploy 33 of 33; A11 and A12 import rules 7 of 7 (each new file importing node:crypto,
   programs.ts, config/caps.ts or safety/mint.ts at run time, and policy.ts importing metaplex.ts at run time).
6. **Checks** (2026-12-14), all exit 0: typecheck; lockfile; 3,769 of 3,769 with the coverage gate (99.71% lines;
   program-data.ts, deploy.ts and policy.ts 100%; metaplex.ts 98.68%, lines 68-69 unreached: the catch around the
   parse of a copied array, which reads only in-range bytes and a fatal decoder it catches itself; pda.ts 100%); the
   root pytest, ruff, mypy and the 47 guard-hook tests.

### 18.17 As built in step 3e-3 (2026-12-15; UNREVIEWED, to review R3)

Built as s.18.1, s.18.2, s.18.4, s.18.6, s.18.8 and s.18.9 say, with these notes for the reviewers:
1. **Files**: safety/vet.ts (at run time exactly NOT_BUILT, VET_CHECKS, passed, vetOnce; the s.18.1 types),
   safety/cache.ts (CACHE_RULES, ttlOf, createVerdictCache, createSafetyService), app/data-plane.ts (NEVER_SEEN,
   createSafety, ruleVersionOf, entryVerdictOf, entryCostOf; the EntryCost type, which 3e-4 moves to entry-step.ts).
   Nothing in src/ calls createSafety yet (3h wires it into the engine); A4 holds (nobody imports data-plane.ts).
   Runtime imports are A12's entries exactly; safety/vet.ts is the one safety/ file that imports ingest/, and only
   ingest/pools.ts (A13), with canaries of every import form. app/ still never names positionExitBudget (C2).
2. **Main-session choices, for the reviewers**:
   - **A kept-rent dep (the test-engineer's R1).** As s.18.1 is written no vet can pass the cost rule (C93 keeps both
     venues' kept rent null), so the pass path, stages F and G, C87 "each pass path" and C72 could not be tested.
     VetDeps gains `keptRent: {keptRentFor(venue)}`; createSafety fixes it to COST_RULES.keptRentLamports[venue]
     (null today, so in production every coin that got that far would reject 'cost-rule'), the tests set 0. A source
     test pins the wiring (firstSeen NEVER_SEEN, probe NOT_BUILT, the paper pricer, COST_RULES' kept rent), since no
     behaviour shows it while every vet stops at 'age'.
   - **P61 (new): newPositionP95ExitCost by a local copy.** s.18.8 says positionExitBudget(reserve), but the reviewed
     import rule C2 (review L) refuses that name anywhere in app/. data-plane.ts computes the same sum from what C2
     allows (reserveCapsInEffect, attemptCost): retryWindows x attemptsPerWindow x attemptCost(exit signatures, max CU
     price, max CU limit, no tip) + landedTipMax. A test pins it by value against positionExitBudget itself, at
     today's caps (3,380,000) and at a raised config, so a drift fails. The alternative, for R3 to choose: a reviewed
     C2 exception for data-plane.ts.
   - **The TTLs are set by the vet.** R13 reads s.18.8 literally (expiresAt = checkedAt + ttlOf(v) on every verdict of
     vetOnce), but cache.ts imports vet.ts, so vet.ts keeps a private copy of the three TTLs; tests pin both copies to
     the same values (60,000, 30,000, 300,000). The service keeps the vet's expiresAt and only replaces it for busy.
   - **Two request checks.** R2 forbids a fourth runtime export from vet.ts, so cache.ts has its own requestOf (the
     same rules: canonical mint and pool, the three venues, P1, 'safety'); both are tested on the same bad requests.
     vetOnce meets a bad request only when called directly: it answers a reject 'internal' with no check, empty
     addresses, a life of 0 and no read or dep call (a test pins it).
   - **passed()** checks 13 entries, each a pass with a null code, naming all 13 checks; the separate "seen twice" test
     was dropped as redundant (13 entries naming 13 names cannot repeat one), after a planted bug showed it changed
     nothing.
3. **Readings of open points, now the contract** (the test-engineer's R1 to R25, each named in its test file's
   header): R1 above; R2 the export lists; R3 a non-canonical PumpSwap pool is refused before its first read (no
   batch); R4 s.18.6's "a second decode fails" row sits where the decode is, before the progress rows (the decode
   gives the curve's supply); R5 a deploy answer that is not a 'deploy' CheckResult is 'deploy' internal; R6, settled
   by the main session: a thrown holder read is 'holders' read-failed {why: 'throw', query: n}; R7, settled: anything
   wrong from the probe is 'sell-probe' internal {why: 'probe'}; R8 a vet that ends before stage G carries NOT_BUILT's
   summary shape; R9 the final scan's refusal: a reject, reason 'internal', an internal {why: 'address'} on the check
   that was running (P59), the creator tag, holders and probe cleared; R10 a negative age is internal, checked before
   'young'; R11 a throwing tagger is 'creator' internal and ends the vet; R12 a cost reject pins only numbers.why;
   R13 above; R14 passed() is exact (any 14th entry, non-array or throwing entry is false); R15 the creator tag is
   taken before the cost rule; R16 put's "expired" is judged at the new verdict's checkedAt (the cache has no clock);
   R17 a snapshot that throws is a reject 'internal', uncached, and (main session) never replaces a cached verdict;
   R18 busy verdicts carry the request's mint, venue and pool, queue-full with checks [], voided with the vet's;
   R19 cache.ts's exports; R20 one running and 20 waiting, then queue-full; R21 data-plane.ts's exports; R22 what
   no behaviour shows is pinned by parsing the source (identifiers only); R23 above (P61); R24 entryVerdictOf reads
   each field once and never throws; R25 the service's wall clock is the entry step's clock.
   Further as-built points: an unknown chain-failure kind longer than 31 characters cannot be a CheckResult string
   (s.18.16 item 2), so it becomes that check's internal error (fails closed); the internal error of a throw inside
   the stages goes on the check that was running, replacing its result if it had one.
4. **Defensive lines no test reaches** (left in, each fails closed), all in vet.ts: requestOf's catch (a request
   whose fields throw when read); the PoolRefusal switch's default (every refusal kind has its case); a curve whose
   second decode returns null, and that decode's catch; accountBytesFor null after stage D passed; holderQueries null
   for a mint that parsed; base58Exact null on a creator the decoder gave; the liquidity check's catch, which only
   some property runs reach. Coverage: vet.ts 98.05% lines, cache.ts 100%, data-plane.ts 100% (one function never
   called: the kept rent's, as every vet through createSafety stops at 'age').
5. **Tests first**: written by the test-engineer from s.18 without reading the new code (D14), checked on a stand-in
   of its own in the scratchpad first. Against the real code all 225 tests of the seven files passed on the first run
   (one cache run failed three join tests only because it ran while a planted "no joins" bug was in the file; clean,
   25 of 25). The main session added 9 tests and tightened 3 (marked in the files) for the planted-bug survivors and
   coverage:
   - tests/unit/safety/vet-reads.test.ts (44): the read order and one call at a time on each venue and program, the
     batch keys and the PDA's place, each answer rule of s.18.2 in order, the PoolRefusal table, 'newer' notes and
     voids (and none on any other refusal, a throwing note or void changing nothing), curve-complete, progress at
     limit - 1 and limit, unreadable, the second decode (R4), the export list, a bad request.
   - tests/unit/safety/vet-stages.test.ts (51): the stop rules (D runs all seven, a null creator and a cost reject make
     no holder read), every stage-D row end to end, age and liquidity at their edges, the creator tag from the
     creator's bytes, 165 and 170, the cost rule's pass and reject, the holder reads one by one (a throw at query 1 or
     2), the probe step (hostile answers, a summary copied and frozen), NOT_BUILT, passed() and `reason`, the TTLs, a
     throw inside each stage, the final address scan, the verdict's fields.
   - tests/property/safety/vet.property.test.ts (4): C87 and C88 over ~30 faults on random venues, programs and
     indexes; passed() against an oracle; never a throw on hostile deps.
   - tests/unit/safety/cache.test.ts (29): ttlOf; the cache's TTL edges, a clock stepped back, version and venue,
     busy never stored, replacement, voids and generations, 2,048 and expired-first eviction (a live oldest entry
     kept); the service's request check, snapshot (a throw neither cached nor replacing), hits, joins, the queue of
     20, FIFO, checkedAt at run time, voided vets and joiners, a hostile cache (a throwing get, voids or generation),
     hostile input to ttlOf, get and put, a snapshot version that is no string.
   - tests/unit/app/data-plane.test.ts (25): exports and the source pins (R22, the wiring); ruleVersionOf (shape, each
     listed input, nothing else); entryVerdictOf's seven conditions one by one, its fields, 3,380,000, a raised
     config, hostile verdicts; entryCostOf (null today at every size, never a throw); createSafety (NEVER_SEEN and
     NOT_BUILT wired, the real deploy watch through the client, a settings change, a pump-fees redeploy voids both
     venues, a newer layout noted).
   - tests/unit/app/safety-entry.test.ts (3): C72 and C99 through the real entry step and T1.
   - tests/architecture/import-graph.test.ts: A12 for vet.ts and cache.ts (RUNTIME_IMPORTS_ONLY), A13, canaries.
6. **Planted bugs** (ops/mutate.py, three sets, each `old` checked unique; the test-engineer's targets and s.18.13's
   3e-3 row): 128 (vet 79, cache 25, data-plane 24), 119 caught on the first runs. Of the 9 survivors, 8 gained a
   test and are now caught: a 'venue-disabled' that also noted and voided; a throw at the second holder query reported
   as query 1; a wrong probe answer without {why: 'probe'}; a probe summary kept as given (an extra field, not
   frozen); put not dropping expired entries first (the old test's expired entry was also the oldest); a snapshot
   throw's internal verdict cached over a good one; a throw escaping the service's runner (the queue stuck for good);
   a kept rent of 0 wired by createSafety (caught by the source pin only, item 2). The ninth, passed() without its
   "seen twice" test, changed no answer: the test was dropped from the code and the mutant replaced by one that drops
   the 13-name check (caught). Two cache bugs (a queue of 21, no joins) had been caught only by the runner's timeout;
   with the tests' `within()` helper they now fail fast. Final: 128 of 128, none by timeout.
7. **Checks** (2026-12-15), all exit 0: typecheck; lockfile; 3,929 of 3,929 with the coverage gate (99.67% lines);
   the root pytest, ruff, mypy and the 47 guard-hook tests.

### 18.18 As built in step 3e-4 (2026-12-16; UNREVIEWED, to review R3)

Built as s.18.7's "The gap, and the least change (3e-4)" says, in reviewed step 8 code (D14's full review at R3):
1. **Changes**: risk/recheck.ts: PlanCaps.costRuleBps, BuyPlanContext.costBps, the problem 'cost-above-rule' (the
   last problem of a buy), checkCaps reads the rule with bps() and keeps min(rule, HARD 500); risk/approve.ts:
   BuyMarket.costBps, read once with quotedOut and simulatedCu and copied into the buy context as given; previewBuy
   never reads it; app/caps.ts: exitPlanCapsOf's `costRuleBps` = t.risk.costRuleBps (buyCapsOf's plan caps by way of
   it); app/entry-step.ts: `EntryCost` (moved here from data-plane.ts, which now imports it), EntryStepDeps.cost, and
   right after quotedOut `costBps = deps.cost.costBpsAt(read, inAmount, rent)` on the checked read, at the plan's
   inAmount, with the token account's rent; the figure goes into the request's market unchanged (the preview's
   market carries null, unread). app/approve-tx.ts needed nothing: it spreads the buy market through. RISK_POLICY
   limit 14 and s.5 say where the rule is applied. No HARD_CAPS change; exits are never checked.
2. **Main-session answers to the test-engineer's questions**:
   - a caps.costRuleBps that is not a Bps throws (RiskError via bps()), on buys and exits alike, like every other
     malformed cap in checkCaps: exitPlanCapsOf builds it from validated tunables, so only a bug can reach it, and
     the existing caps already behave so;
   - above 10,000 or Infinity is not a Bps: a throw; 501 to 10,000 counts as 500 (R2);
   - a deps.cost that throws is the step's existing 'step-error' (nothing recorded, the window not spent): entryCostOf
     itself never throws;
   - the step passes any answer through unchanged and T1 refuses what is not a safe integer within the rule (R10).
3. **Readings, now the contract** (the test-engineer's, in the headers of tests/unit/risk/cost-rule.test.ts, R1 to
   R8, and tests/unit/app/entry-cost.test.ts, R9 to R15): R1 the path BuyMarket.costBps -> BuyPlanContext.costBps,
   the rule PlanCaps.costRuleBps; R2 min(caps, HARD 500), never a throw for 501 to 10,000; R3 a pass is a safe integer
   from 0 to the rule (0 passes), anything else 'cost-above-rule', never a throw; R4 a malformed rule never lets a buy
   pass; R5 'cost-above-rule' last; R6 never on an exit; R7 read once in approveBuy, never in previewBuy; R8 refused
   at stage 'plan' after blocks and sizing; R9 one call per intent sent, on the checked read, at the plan's inAmount,
   with the account's rent (never the wSOL helper's); R10 the step judges nothing; R11 no not-run outcome calls
   deps.cost; R12 a throwing or missing deps.cost is 'step-error'; R13 EntryCost lives in entry-step.ts only; R14 a
   lowered tunable applies to the next entry; R15 the production wiring (kept rent null) refuses every entry with
   exactly 'plan:cost-above-rule', recorded.
4. **What it means today**: with C93's kept rent null, entryCostOf answers null, so every real entry would be refused
   at T1 for the cost rule, besides the vet's own refusals (NEVER_SEEN, NOT_BUILT). With kept rent 0 (the tests'
   seam), s.18.13's own case holds: a PumpSwap read whose pool minimum (13,603,960) and 20,000,000 pass (424 bps at
   20M) but whose plan size, the pool-share cap of 21,500,000, prices its sell at the `all` switch (507 bps) is refused
   'plan:cost-above-rule' at T1 though the vet's poolMinTrade passed; with near-only fee sets the same plan costs 412
   and is approved. These numbers are pinned on purpose (a change of cost.ts or the rent must update them).
5. **Tests first**: written by the test-engineer from s.18.7 and s.18.13's row without the new code (D14), checked on a
   stand-in of its own in the scratchpad (34 planted bugs, all caught). Against the real code all passed on the first
   run. New: tests/unit/risk/cost-rule.test.ts (30), tests/property/risk/cost-rule.property.test.ts (4, 1,000 runs
   each), tests/unit/app/entry-cost.test.ts (17), tests/property/app/entry-cost.property.test.ts (1, 200 runs, a fresh
   database each), tests/unit/app/entry-cost-fixtures.ts. Step 8's tests changed only by the new fields (17 lines
   added, one line rewritten to add a field; reviewed: no assertion loosened): risk fixtures, recheck, approve and its
   property, planner and its property, tx-world, caps, entry-step, paper-step, steps' property, and 3e-3's
   safety-entry test (the real rule with kept rent 0, matching the vet's seam).
6. **Planted bugs** (ops/mutate.py, `old` checked unique; the test-engineer's 34 adapted to the real code): 29, 28
   caught on the first run. The one left changes no answer: dropping `typeof cost === 'number'` from the check, which
   Number.isSafeInteger already implies (it is false for every non-number); the typeof stays for the type checker.
   Caught: `<` for `<=`, rule + 1, null passing, a fraction, a negative, the tunable ignored, HARD 500 not applied, a
   rule of 0 read as 500, a malformed rule falling back to 500, the problem not last, the rule on PumpSwap only, exits
   refused under a lower rule, the figure replaced by 0 in the context, read twice in approveBuy, dropped, null turned
   into 0, a constant rule in exitPlanCapsOf, the figure at poolMinTrade, on the raw read, with the wSOL rent, a throw
   turned into null, two calls, the figure left out of the market or fixed at 0, the step judging it, a call before
   quotedOut, entryCostOf with kept rent 0.
7. **Checks** (2026-12-16), all exit 0: typecheck; lockfile; 3,981 of 3,981 with the coverage gate (99.68% lines;
   recheck.ts, caps.ts, entry-step.ts and data-plane.ts 100%; approve.ts 99.74%, lines 714-715 the existing hard-limit
   backstop throw); the root pytest, ruff, mypy and the 47 guard-hook tests.

## 19. The 3f design detail (UNREVIEWED, to review R3)

Architect, 2026-12-16. Design only, no code. Facts used: VERIFIED_FACTS s.3 and s.14 (protocol PDAs), s.11 (the
simulation shape, attribution by the first `failed` line, token error codes), s.13 (venue layouts, rounding), s.17
(rent 2,575 per byte: 0 B 329,600, 137 B 682,375, 165 B 754,475; the user volume accumulators; deploy slots), and
**s.18 (2026-12-15/16)**: the account lists of `sell_v3`, `sell_v2` and PumpSwap `sell` with its remaining accounts, the
payout currency, ATA `CreateIdempotent` and SPL Token `CloseAccount`, the error codes, the first live probes, the
14-key simulation result under chain/rpc.ts's config, and its "what s.5.7 must change" list (docs/research/
phase3f-probe.md, [p3f]). Code read: safety/vet.ts (ProbeStep, ProbeContext, ProbeSummary, NOT_BUILT, stage G,
probeStage), safety/holders.ts (HolderAccount, the list's order), safety/cost.ts (Pricer, the zero overlay),
safety/policy.ts (RejectCode, checkResult), app/data-plane.ts (createSafety), chain/rpc.ts (calls.simulate,
checkedUnsigned), chain/client.ts (simulate, the client's own minContextSlot, classifyFailure), chain/decode.ts
(SimResult, TxError, TokenBalance, MAX_LOG_LINES), chain/limits.ts (simulateTransaction 4 / 2 / 2), venues/pda.ts,
pump-curve.ts, pumpswap.ts, spl.ts, programs.ts, ingest/logs.ts (Frame, LogFailure, parseLogs), core/redact.ts
(assertNoAddress), core/tags.ts, config/caps.ts (`safety.maxProbeLossBps` [0, 500], HARD positionLamports),
tests/architecture/import-graph.test.ts (A2, A3, A4's `safety/probe-tx.ts` entry with its `buildSellTx` and `ProbeTx`
canaries, A12, A13). Where this section and s.5.7, s.3's ProbeRequest, s.8's probe rows, s.9's vet row, s.11's 3f row
or s.18.1's ProbeContext differ, this section wins; the exact edits are at the end ("Amendments to existing sections").

Nothing here loosens an approved rule. Three points are flagged for the reviewers instead of decided quietly: the
quote basis (P62: the venue's own event, a new dependency), one more runtime edge from safety/ to ingest/ (P73), and the
cashback-pool sell form enabled on an account order seen only in the SDK (P81). Every other choice is equal to s.5.7 or
stricter, and is marked so.

What 3f builds, in one paragraph: the sell probe that replaces NOT_BUILT. `safety/probe.ts` takes the vet's pool read
and holder list (stage G), picks up to three random ordinary holders, and for each reads its wallet and token account
(one `getMultipleAccounts` at P1 `safety`), builds an unsigned v0 sell of `plannedTokens` with `safety/probe-tx.ts`,
simulates it (`sigVerify false`, `replaceRecentBlockhash true`, at most two simulations per probe), and judges the
answer: a pass, a token reject (honeypot, mismatch, loss too high, curve complete, sells disabled, log flood), a next
holder, or an error. Only a `CheckResult` and a `ProbeSummary` leave it. `venues/events.ts` (new) decodes the two sell
events the probe needs, and three venue decoders and venues/pda.ts gain the fields and addresses the sells need.
`app/data-plane.ts` wires the real probe into createSafety. **Honest status after 3f: production vets still reject every
coin**, but now earlier than the probe: 3g's first-seen source is not wired (`too-young`) and C93's kept rent is null
(`cost-rule`), so in production the probe never runs until both land. It runs in tests, in C95's end-to-end test and in
U29's live gate (s.19.14).

### 19.1 Interfaces

Every returned object is frozen; every field `readonly` (left out for width). No export throws on any input the types
allow: a hostile input gives the result named. Amounts are bigint base units; bps, counts and indexes are numbers.

```ts
// ---- venues/pumpswap.ts (3f-1, reviewed 3c-2 code; runtime imports unchanged)
// SwapPool gains     cashback: boolean                  // byte 244 (already in POOL_BOOLS), VERIFIED_FACTS s.18
// SwapGlobalConfig gains buybackRecipients: readonly Address[]   // 643..899, 8 x 32, zero keys dropped, in order

// ---- venues/pump-curve.ts (3f-1, reviewed 3c-2 code)
// PumpGlobal gains   buybackRecipients: readonly Address[]       // 741..997, 8 x 32, zero keys dropped, in order

// ---- venues/pda.ts (3f-1, reviewed 3c-2 code): new exports, each findPda over the seeds named (VERIFIED_FACTS s.18)
function ataPda(wallet: Address, tokenProgram: Address, mint: Address): Address;  // [wallet, program, mint] under ATA
function pumpGlobalPda(): Address;                         // ["global"] under pump.fun     (= 4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf)
function swapGlobalConfigPda(): Address;                   // ["global_config"] under PumpSwap (= ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw)
function eventAuthorityPda(p: 'pump' | 'pumpswap'): Address; // ["__event_authority"] (= Ce6TQq... / GS4CU5..., s.18)
function userVolumeAccumulatorPda(p: 'pump' | 'pumpswap', user: Address): Address; // ["user_volume_accumulator", user]
function creatorVaultPda(creator: Address): Address;       // ["creator-vault", creator] under pump.fun (hyphen)
function coinCreatorVaultAuthorityPda(coinCreator: Address): Address; // ["creator_vault", c] under PumpSwap (underscore)
function sharingConfigPda(mint: Address): Address;         // ["sharing-config", mint] under pump fees
function poolV2Pda(mint: Address): Address;                // ["pool-v2", mint] under PumpSwap
// feeConfigPda (exists) gives 8Wf5Ti... (pump.fun) and 5PHirr... (PumpSwap); pinned with the rest by vector tests.

// ---- venues/events.ts (3f-1, new; 3g adds the other events). Runtime imports: venues/bytes.ts, core/solana.ts. Pure.
const EVENT_RULES = Object.freeze({ tradeEvent: 'bddb7fd34ee661ee', sellEvent: '3e2f370aa503dc2a',
  maxStringBytes: 64 });                                   // offsets: U38's rows (C101), never guessed
interface CurveSellEvent { mint: Address; user: Address; isBuy: boolean; tokenAmount: TokenUnits;
  solAmount: Lamports; virtualSolAfter: Lamports; virtualTokenAfter: TokenUnits; netOut: Lamports; bytes: number }
interface SwapSellEvent { pool: Address; user: Address; baseAmountIn: TokenUnits; userQuoteOut: Lamports;
  poolBaseBefore: TokenUnits; poolQuoteBefore: Lamports; virtualQuote: bigint; bytes: number }
type EventParse<T> = { ok: true; event: T } | { ok: false; why: 'discriminator' | 'short' | 'malformed' };
function decodeCurveTradeEvent(payload: Uint8Array): EventParse<CurveSellEvent>;  // pump.fun TradeEvent (37 fields)
function decodeSwapSellEvent(payload: Uint8Array): EventParse<SwapSellEvent>;     // PumpSwap SellEvent
// (U38, VERIFIED_FACTS s.18 "U38 addendum") Each payload is one `Program data:` part: bytes 0..7 the event
// discriminator, the fields from byte 8 (no event-CPI prefix). Offsets below count from byte 8; integers little-endian.
// TradeEvent: mint 0, sol_amount 32 u64, token_amount 40 u64, is_buy 48 bool, user 49, virtual_sol_reserves 89 u64,
//   virtual_token_reserves 97 u64, fee 161 u64, creator_fee 209 u64, ix_name 250 (u32 length n, then n bytes;
//   n at most maxStringBytes, else 'malformed'), cashback 263 + n u64: the last field read, so the payload is at least
//   8 + 271 + n bytes, else 'short'. Both reserves are post-trade. No payout field: netOut = sol_amount - fee -
//   creator_fee - cashback (live on all 3 curve sells; the cashback goes to the seller's accumulator, not the wallet);
//   a negative result is 'malformed'. is_buy must be 0 or 1 ('malformed'); the bytes skipped between fields are not
//   judged.
// SellEvent (no string or vec): base_amount_in 8 u64, pool_base_token_reserves 40 u64, pool_quote_token_reserves
//   48 u64 (both pre-trade, equal to the vaults' pre balances), user_quote_amount_out 104 u64, pool 112, user 144,
//   virtual_quote_reserves 384 i128 signed (the pool's own value in the simulation): the last field read, so at least
//   8 + 400 bytes. Live payloads are 449 B (one more zero u64 than the IDL's 441).
// Bytes past the last field read are not judged (the prefix rule: appended fields are 'newer', counted by 3g only).

// ---- safety/probe-tx.ts (3f-2, new). RESTRICTED (A4): safety/probe.ts only. Runtime imports: A12 (s.19.12). Pure.
type SellKind = 'sell-v3' | 'sell-v2' | 'swap-sell';
interface CurveSell { kind: 'sell-v3' | 'sell-v2'; mint: Address; tokenProgram: TokenProgram; seller: Address;
  sellerTokenAccount: Address; buybackRecipient: Address;
  feeRecipient: Address | null;        // sell-v2 only (null for v3)
  creator: Address | null;             // sell-v2 only: the curve's creator (creator vault seed)
  amount: TokenUnits;
  curve: Address; expectedCreator: Address; mayhem: boolean }  // (3f-2, readings R1-R3, s.19.19) ctx request.pool,
                                       // ctx creator (sell_v2's must equal it) and the pre-read's mayhem flag
interface SwapSell { kind: 'swap-sell'; pool: Address; mint: Address; tokenProgram: TokenProgram; seller: Address;
  sellerTokenAccount: Address; baseVault: Address; quoteVault: Address; coinCreator: Address;
  protocolFeeRecipient: Address; buybackRecipient: Address; cashback: boolean; amount: TokenUnits;
  expectedCreator: Address; mayhem: boolean }                  // (3f-2, R2-R3, s.19.19)
interface ProbeTx {
  bytes: Uint8Array;                   // the whole unsigned transaction (a fresh copy per read)
  keys: readonly Address[];            // the message's account keys, in order (payer at 0)
  sellIndex: 0 | 1;                    // the sell's top-level instruction index (1 on PumpSwap: after the ATA create)
  sellerTokenIndex: number;            // the seller's token account's key index
  helperIndex: number | null;          // PumpSwap: the seller's WSOL ATA key index; null on a curve
  watched: readonly number[];          // key indexes that must already exist (accumulator; cashback pair)
  venueProgram: 'pump' | 'pumpswap'; kind: SellKind }
type BuildRefusal = 'input' | 'mayhem' | 'creator' | 'signer' | 'program-writable' | 'size';
function buildSellTx(s: CurveSell | SwapSell): ProbeTx | { refused: BuildRefusal };
function probeKeys(venue: 'pump-curve' | 'pumpswap', seller: Address, mint: Address, tokenProgram: TokenProgram)
  : { tokenAccount: Address; sellerWsol: Address; accumulator: Address; accumulatorWsol: Address };
  // the addresses the pre-read needs, derived here so the builder and the pre-read agree by construction

// ---- safety/probe.ts (3f-3, new). Runtime imports: A12 (s.19.12). Pure apart from its injected reads.
const PROBE_RULES = Object.freeze({
  maxExamined: 64, maxPreReads: 3, maxSimulations: 2, slotWindow: 25, top: 10,
  signatureFee: 5_000n, minOut: 1n, minPoolBytes: 300, maxLossBpsHard: 500,
  selfTest: Object.freeze({ windowMs: 1_800_000, errors: 5 }),
  judge: JUDGE_TABLE });               // s.19.6 as data: part of ruleVersionOf (P79)
interface UnitInterval { unitInterval(): number }          // app/ hands in core/rng.ts's (A4: only app/ and cli/ may)
interface ProbeNotes {                                     // 3h maps them (C103); each called in its own try/catch
  builderSuspect(venue: 'pump-curve' | 'pumpswap'): void;  // five probe-wrong results in 30 min, no pass since
  sellDisabled(venue: 'pumpswap'): void }                  // a 6021 or set disable flags: the venue-disabled alert
interface ProbeDeps {
  client: Pick<ReadClient, 'accounts' | 'simulate'>;      // the only value outside chain/ whose type holds simulate (C60)
  rent: RentSource;                                        // rentFor(0), rentFor(165): the node's rent (C8's cache)
  pricer: Pricer;                                          // createSafety fixes paper-model's exactQuote (P50)
  random: UnitInterval; mono: MonoClock; notes: ProbeNotes }
interface ProbeService extends ProbeStep {
  selfTest(venue: 'pump-curve' | 'pumpswap'): 'green' | 'not-green' }  // for part 2's held probe (C104); unused in 3f
function createProbe(d: ProbeDeps): ProbeService;

// ---- safety/vet.ts (3f-3, reviewed 3e-3 code): ProbeContext gains two fields, filled in stage G
interface ProbeContext { request: VetRequest; read: PoolRead; holders: readonly HolderAccount[]; creator: Address;
  tokenProgram: TokenProgram;          // facts.program, the vet's own mint parse (P72)
  maxLossBps: number }                 // tunables.safety.maxProbeLossBps from the vet's one rule snapshot (P72)
// ProbeStep, ProbeSummary, ProbeOutcome, NOT_BUILT and probeStage unchanged.

// ---- app/data-plane.ts (3f-4, reviewed 3e-3 code)
interface SafetyWiring { client: Pick<ReadClient, 'accounts' | 'programAccounts'>;   // unchanged: no simulate in it
  probeClient: Pick<ReadClient, 'accounts' | 'simulate'>;                          // new: handed only to createProbe
  random: UnitInterval;                                                            // new
  mono: MonoClock; wall: WallClock; rent: AccountRent; tagger: Tagger; tunables(): Tunables;
  notes: VenueNotes & DeployNotes & ProbeNotes }                                   // ProbeNotes added
// createSafety: probe = createProbe({ client: w.probeClient, rent, pricer: PAPER_PRICER, random, mono, notes }),
// passed to createSafetyService instead of NOT_BUILT. ruleVersionOf's input gains PROBE_RULES and EVENT_RULES.
```

```mermaid
sequenceDiagram
  participant V as safety/vet.ts (stage G)
  participant P as safety/probe.ts
  participant Q as Pricer (paper-model exactQuote)
  participant C as probe client (P1, safety)
  participant X as safety/probe-tx.ts (pure)
  participant L as ingest/logs.ts, venues/events.ts (pure)
  participant N as ProbeNotes (3h)
  V->>P: run({request, read, holders, creator, tokenProgram, maxLossBps})
  P->>Q: exactQuote('buy', HARD positionLamports, read, zero overlay) -> plannedTokens
  P->>P: cheap filter (amount, rank > 10, not the creator), lazy shuffle, then on-curve and ATA checks (<= 64 examined)
  loop at most 3 pre-reads and 2 simulations
    P->>C: accounts(venue account, Global or GlobalConfig, wallet, token account, ... ) one call
    C-->>P: pre-read at slot s0 (judged as s.18.2)
    P->>P: qualify (s.19.4); unfit -> next candidate
    P->>X: buildSellTx(sell input from the pre-read)
    X-->>P: ProbeTx (unsigned v0) or refused
    P->>C: simulate(tx.bytes)
    C-->>P: SimResult at slot s1
    P->>L: parseLogs(logs); the venue's depth-1 frame; decode its one event
    P->>Q: exactQuote('sell', plannedTokens, read at the event's pre-trade reserves)
    P->>P: judge (s.19.6, s.19.7, s.19.8): pass | token reject | next holder | error
  end
  P->>N: builderSuspect / sellDisabled (venue names only), when due
  P-->>V: {check: 'sell-probe' CheckResult, summary: ProbeSummary} (assertNoAddress passed)
```

### 19.2 The probe's steps, in order

`run(c)` never throws and never rejects its promise; any throw inside it is the 'sell-probe' error `internal` {why:
'probe-throw'} (the message is never kept; the vet turns any `internal` from the probe into {why: 'probe'}, s.18.17
R7). In this order:
1. The context, each field read once: `request.venue` 'pump-curve' or 'pumpswap'; `tokenProgram` 'spl' or
   'token-2022'; `maxLossBps` a safe integer in [0, 500] (bound = min(maxLossBps, PROBE_RULES.maxLossBpsHard)); `holders`
   an array; `creator` an address. Else `internal` {why: 'context'}.
2. `plannedTokens` = `pricer.exactQuote('buy', HARD_CAPS.positionLamports, read, ZERO_OVERLAY).out` (s.5.7: the
   tokens of the hard per-trade cap at the vet's reserves). Not a quote, or out of `[1, 2^64 - 1]`, or a throw:
   `probe-inconclusive` {why: 'planned'}. ZERO_OVERLAY is probe.ts's own frozen zero (as cost.ts's).
3. Candidates (s.19.4). None: `probe-no-holder` {why: 'none', examined}.
4. For each candidate in order, while pre-reads < 3 and simulations < 2: the pre-read (s.19.4); a read failure ends the
   probe as an error; an unfit candidate goes to the next; a stop at the venue account (s.19.4 table) ends the probe;
   else build (s.19.3), simulate, judge (s.19.6 to s.19.9). A judged `next` goes on; any other judged outcome ends it.
5. No pass and no stop: `probe-no-holder` {why: 'unfit', tried} when no simulation was made, else `probe-inconclusive`
   {why: the last attempt's why, attempts, tried}.
6. The self-test bookkeeping (s.19.11) and the notes, each note in its own try/catch.
7. The result: `checkResult('sell-probe', ...)` and the summary {method 'holder-sim', instruction: the last built kind
   (or the venue's planned kind when none was built: 'swap-sell' on PumpSwap; on a curve the kind its decoded pre-read
   curve names, and null before any curve was decoded (R3 risk finding 1: the cashback flag is known only from the
   pre-read)), outcome, attempts: simulations made (0 to 2), lossBps (pass and
   loss-high only, else null), simSlot (the last simulation's context slot, else null)}; both through
   `assertNoAddress(x, [], 'probe-check' | 'probe-summary')` (P80); a refusal there is `internal` {why: 'address'}.

### 19.3 safety/probe-tx.ts: the three sells and the wSOL helper, byte by byte

**The transaction** (unsigned legacy-free v0, no lookup tables; it passes chain/rpc.ts's `checkedUnsigned` by
construction, and calls.simulate checks it again):

```
tx       = [0x01] ++ 64 x 0x00 ++ message                        // one signature, all zero bytes
message  = [0x80] ++ [1, 0, R] ++ cu16(N) ++ key[0] .. key[N-1]   // 32 B each; R = readonly unsigned keys
           ++ 32 x 0x00                                          // zero blockhash: replaceRecentBlockhash
           ++ cu16(I) ++ ix[0] .. ix[I-1] ++ cu16(0)             // no address table lookups
ix       = [programIndex u8] ++ cu16(M) ++ accountIndex[0..M-1] (u8 each) ++ cu16(D) ++ data[0..D-1]
cu16(n)  = n < 128 ? [n] : [(n & 0x7f) | 0x80, n >> 7]           // n < 16,384; every count here is under 128,
                                                                 // both forms built and tested at 127 and 128
```

Keys: the payer (the seller, writable signer) first; then every account of every instruction in instruction order,
each instruction's program id after its accounts, deduplicated with flags merged by OR (writable if any use is,
signer if any use is). Order: writable signers (the payer only), readonly signers (none), writable non-signers in
first-appearance order, readonly non-signers in first-appearance order; header [1, 0, readonly non-signers]. Refused:
a signer other than the payer (`signer`), a program id that ends up writable (`program-writable`), more than 64 keys
or more than 1,232 bytes (`size`; the largest form, the 26-account cashback sell, is about 1,006 B, [p3f] s.6). The
blockhash and signature bytes are zero; nothing is ever signed. Every amount is written u64 little-endian from a
bigint in [1, 2^64 - 1] (`input` otherwise).

Instruction data (discriminators VERIFIED_FACTS s.11 and s.18):

| Instruction | Program | Data |
|---|---|---|
| `sell_v3` | pump.fun | `1c92de7726c469d5` ++ u64le(plannedTokens) ++ u64le(1) (24 B) |
| `sell_v2` | pump.fun | `5df6823ce7e940b2` ++ u64le(plannedTokens) ++ u64le(1) (24 B) |
| PumpSwap `sell` | PumpSwap | `33e685a4017f83ad` ++ u64le(plannedTokens) ++ u64le(1) (24 B) |
| ATA `CreateIdempotent` | ATA | `01` (1 B) |
| SPL Token `CloseAccount` | SPL Token | `09` (1 B) |

Minimum out is 1, never 0: the program must not fail on our slippage, and a zero payout fails with 6003 or 6004,
judged as `loss-high` (s.19.6). Constants: WSOL `So11111111111111111111111111111111111111112` (venues/ gains one
exported constant beside PROGRAMS, the same value ingest/pools.ts and app/data-plane.ts hold today); SPL Token, ATA,
System, pump fees, pump.fun and PumpSwap from venues/programs.ts.

**`sell_v3`** (non-cashback SOL curves; 17 accounts; one instruction; `sellIndex` 0). Sources: "pre" = the probe's
pre-read of this attempt, "ctx" = ProbeContext, "der" = venues/pda.ts.

| # | Account | w | s | Source |
|---|---|---|---|---|
| 0 | global | | | der `pumpGlobalPda()` |
| 1 | base_mint | | | ctx `request.mint` |
| 2 | quote_mint | | | WSOL (a SOL curve stores the zero key) |
| 3 | base_token_program | | | ctx `tokenProgram` -> PROGRAMS id |
| 4 | quote_token_program | | | SPL Token |
| 5 | bonding_curve | w | | ctx `request.pool`, which must equal der `curvePda(mint)` (else `input`) |
| 6 | associated_base_bonding_curve | w | | der `ataPda(curve, base program, mint)` |
| 7 | associated_quote_bonding_curve | w | | der `ataPda(curve, SPL Token, WSOL)` (need not exist) |
| 8 | user | w | s | pre: the qualified holder's owner (= payer, key 0) |
| 9 | associated_base_user | w | | pre: the holder's token account, which must equal der `ataPda(owner, base program, mint)` |
| 10 | associated_quote_user | w | | der `ataPda(owner, SPL Token, WSOL)` (need not exist; not created) |
| 11 | user_volume_accumulator | w | | der `userVolumeAccumulatorPda('pump', owner)`; must exist (P65); in `watched` |
| 12 | fee_config | | | der `feeConfigPda(pump)` |
| 13 | buyback_fee_recipient | w | | pre: Global `buybackRecipients[0]` (C76; never a constant) |
| 14 | system_program | | | System |
| 15 | event_authority | | | der `eventAuthorityPda('pump')` |
| 16 | program | | | pump.fun (also the instruction's program id) |

**`sell_v2`** (cashback SOL curves only, chosen by the curve's cashback flag, P63; 26 accounts; `sellIndex` 0).

| # | Account | w | Source |
|---|---|---|---|
| 0-4 | global, base_mint, quote_mint, base_token_program, quote_token_program | | as `sell_v3` 0-4 |
| 5 | associated_token_program | | ATA program |
| 6 | fee_recipient | w | pre: Global `feeRecipients[0]` (fee_recipient, else the first of fee_recipients[7]; C76) |
| 7 | associated_quote_fee_recipient | w | der `ataPda(6, SPL Token, WSOL)` |
| 8 | buyback_fee_recipient | w | pre: Global `buybackRecipients[0]` |
| 9 | associated_quote_buyback_fee_recipient | w | der `ataPda(8, SPL Token, WSOL)` |
| 10 | bonding_curve | w | as `sell_v3` 5 |
| 11 | associated_base_bonding_curve | w | as `sell_v3` 6 |
| 12 | associated_quote_bonding_curve | w | as `sell_v3` 7 |
| 13 | user | w, s | the payer |
| 14 | associated_base_user | w | as `sell_v3` 9 |
| 15 | associated_quote_user | w | as `sell_v3` 10 |
| 16 | creator_vault | w | der `creatorVaultPda(pre curve.creator)`; pre curve.creator must equal ctx `creator` |
| 17 | associated_creator_vault | w | der `ataPda(16, SPL Token, WSOL)` |
| 18 | sharing_config | | der `sharingConfigPda(mint)` (may be uninitialized) |
| 19 | user_volume_accumulator | w | as `sell_v3` 11 (in `watched`) |
| 20 | associated_user_volume_accumulator | w | der `ataPda(19, SPL Token, WSOL)` |
| 21 | fee_config | | der `feeConfigPda(pump)` |
| 22 | fee_program | | pump fees |
| 23-25 | system_program, event_authority, program | | as `sell_v3` 14-16 |

**PumpSwap `sell`** (canonical WSOL pools of 300 B and more with a coin creator: 24 accounts, 26 on a cashback pool;
the transaction is [ATA `CreateIdempotent`, `sell`, SPL Token `CloseAccount`]; `sellIndex` 1).

| # | Account | w | s | Source |
|---|---|---|---|---|
| 0 | pool | w | | ctx `request.pool` (the vet's canonical pool) |
| 1 | user | w | s | the payer |
| 2 | global_config | | | der `swapGlobalConfigPda()` |
| 3 | base_mint | | | pre Pool.baseMint, which must equal ctx mint (else the probe stops, s.19.4) |
| 4 | quote_mint | | | pre Pool.quoteMint, which must equal WSOL |
| 5 | user_base_token_account | w | | pre: the holder's token account (= its ATA, P65) |
| 6 | user_quote_token_account | w | | der `ataPda(owner, SPL Token, WSOL)`: created by ix 0, the payout, closed by ix 2; `helperIndex` |
| 7 | pool_base_token_account | w | | pre Pool.baseVault |
| 8 | pool_quote_token_account | w | | pre Pool.quoteVault |
| 9 | protocol_fee_recipient | | | pre GlobalConfig `protocolFeeRecipients[0]` (C76) |
| 10 | protocol_fee_recipient_token_account | w | | der `ataPda(9, SPL Token, WSOL)` |
| 11 | base_token_program | | | ctx `tokenProgram` |
| 12 | quote_token_program | | | SPL Token |
| 13 | system_program | | | System |
| 14 | associated_token_program | | | ATA program |
| 15 | event_authority | | | der `eventAuthorityPda('pumpswap')` |
| 16 | program | | | PumpSwap |
| 17 | coin_creator_vault_ata | w | | der `ataPda(18, SPL Token, WSOL)` |
| 18 | coin_creator_vault_authority | | | der `coinCreatorVaultAuthorityPda(pre Pool.coinCreator)`; Pool.coinCreator must equal ctx `creator` |
| 19 | fee_config | | | der `feeConfigPda(pumpswap)` |
| 20 | fee_program | | | pump fees |
| r0 | (cashback only) the accumulator's WSOL ATA | w | | der `ataPda(r1, SPL Token, WSOL)`; must exist (P65); in `watched` |
| r1 | (cashback only) user_volume_accumulator | w | | der `userVolumeAccumulatorPda('pumpswap', owner)`; must exist; in `watched` |
| next | pool_v2 | | | der `poolV2Pda(mint)` (always: a zero coin creator never reaches the probe, C31) |
| last-1 | buyback recipient | | | pre GlobalConfig `buybackRecipients[0]` |
| last | its WSOL ATA | w | | der `ataPda(last-1, SPL Token, WSOL)` |

So 21 + pool_v2 + 2 = 24, or 26 with the cashback pair in front of pool_v2 (the SDK's order, MEDIUM: P81). The 23-account
form (a zero coin creator) is never built: the vet's stage E rejects a zero creator before the probe (C31), and the
builder refuses one (`creator`). `extend_account` is never built: a pool under 300 B stops the probe (P67).

**The wSOL helper** (PumpSwap only: pump.fun pays native SOL, VERIFIED_FACTS s.18):

| Instruction | Accounts, in order | Data |
|---|---|---|
| ix 0: ATA `CreateIdempotent` | funding = payer (w, s); the ATA = key `helperIndex` (w); wallet = payer; mint = WSOL; System; SPL Token | `01` |
| ix 2: SPL Token `CloseAccount` | account = key `helperIndex` (w); destination = payer (w); owner = payer (s) | `09` |

The helper runs only for a holder with no WSOL ATA (P65), so ix 0 always creates it and ix 2 always closes it: its rent
is paid and refunded inside the transaction, and the payout (wSOL) unwraps into the payer.

**Refusals** (`{refused}`, never a throw; probe.ts turns each into `probe-inconclusive` {why: 'build', refused},
counted for the self-test, P77): `input` (an address that is not one, an amount outside u64 or 0, a curve that is not
the mint's curve PDA, a holder account that is not its ATA, a missing recipient or creator for the form), `mayhem`
(the pre-read's mayhem flag: the reserved recipient lists are never used, P68), `creator` (a zero or differing
creator), `signer`, `program-writable`, `size`.

`probeKeys(venue, seller, mint, tokenProgram)` gives the pre-read's derived keys (the seller's expected token account,
its WSOL ATA, the venue's accumulator and the accumulator's WSOL ATA) from the same derivations, so the pre-read and the
builder cannot disagree.

### 19.4 Candidates and the pre-read

**Candidates** (no read; ctx.holders is holdersOf's list: the excluded owner (the curve or pool) already left out,
amounts above 0, largest first). In this order:
1. The cheap filter over the whole list: `amount >= plannedTokens`, `rank > 10` (the top 10 owners out, s.5.7),
   `owner !== creator`. Launch-slot buyers: none are known in Phase 3 (P1).
2. A lazy Fisher-Yates over the filtered list with `random.unitInterval()`: draw i = floor(u x remaining) for the next
   position only when the next candidate is needed. A `u` that is not a finite number in [0, 1): `internal` {why:
   'random'}. (Shuffled as s.5.7 says, so a griefer cannot plant the holder we will pick.)
3. Each drawn candidate is examined: its owner on the ed25519 curve (`isOnCurve`: a key pair's wallet, never a PDA;
   P65), and its account equal to `ataPda(owner, tokenProgram, mint)` (P65). A failing candidate is skipped without a
   read. At most 64 candidates examined per probe (CPU bound: each examination is a few sha256 and one modular
   exponentiation); after 64, or when the list ends, the probe goes on with the qualified ones it has.

**The pre-read**, one `client.accounts(keys, {priority: 'P1', feature: 'safety'})` per candidate, no slice, base64:

| Venue | Keys, in this order |
|---|---|
| curve | [0 curve (`request.pool`), 1 Global, 2 wallet (owner), 3 token account, 4 pump.fun accumulator] |
| PumpSwap | [0 pool, 1 GlobalConfig, 2 wallet, 3 token account, 4 the wallet's WSOL ATA, 5 PumpSwap accumulator, 6 its WSOL ATA] |

(5 keys, at most about 1,800 B of data on a curve; 7 keys, about 1,500 B on a pool. Keys 5 and 6 are read on every
PumpSwap pre-read so the read does not depend on the pool's cashback flag.) The answer is judged as s.18.2 judges the
vet's reads, in order, each an error that **ends the probe** (a provider problem, not the holder's): a throw: error
`read-failed` {read: 'pre', why: 'throw'}; a failure of kind 'stale': `stale-read` {read: 'pre', why: 'stale'}; any
other: `read-failed` {read: 'pre', why: kind}; `judged` not true: `stale-read` {why: 'unjudged'}; no context slot:
`read-failed` {why: 'no-context'}; a value not an array of exactly as many entries: `read-failed` {why: 'length'}.
The context slot is `s0` for this attempt (the client keeps its own minimum context slot, so s0 is never below the
vet's batch slot).

Then the venue's accounts, each failure a **stop** (the same accounts for every holder):

| Check, in order | Stop as |
|---|---|
| curve: `decodeCurve` null or 'newer' / PumpSwap: `decodeSwapPool` null or 'newer' | `probe-inconclusive` {why: 'venue-read'}, self-test |
| curve `complete` | reject `curve-complete` {} (the pool path is vetted on its own) |
| curve or pool `mayhem` | `probe-inconclusive` {why: 'build', refused: 'mayhem'} |
| curve `creator` / Pool `coinCreator` null or not ctx `creator` | `probe-inconclusive` {why: 'creator-moved'} |
| PumpSwap: Pool.baseMint not the mint, quoteMint not WSOL | `probe-inconclusive` {why: 'venue-read'}, self-test |
| PumpSwap: the pool's `bytes` under 300 | `probe-inconclusive` {why: 'pool-short'} (P67) |
| Global (`decodePumpGlobal`) / GlobalConfig (`decodeSwapGlobalConfig`) null or 'newer' | `probe-inconclusive` {why: 'config'}, self-test |
| PumpSwap: GlobalConfig `disableFlags` not 0 | reject `probe-venue-disabled` {why: 'flags'}; `notes.sellDisabled` (C76) |
| the recipient lists the form needs empty (C4) | `probe-inconclusive` {why: 'recipients'}, self-test |

Then the holder, each failure an **unfit** candidate (the next one, no simulation; counted as `unfit` by why):

| Check, in order | Why |
|---|---|
| wallet null | `wallet-missing` |
| wallet owner not System, `space` not 0, or `executable` | `wallet-kind` |
| wallet lamports below the floor: rent(0) + 5,000, plus rent(165) on PumpSwap (the WSOL ATA funded mid-transaction); rent unknown is no candidate but an error `read-failed` {why: 'rent'} that ends the probe | `wallet-floor` |
| token account null, or `decodeTokenAccountBase` null (malformed or frozen, state 2) | `account-unfit` |
| its program not ctx `tokenProgram`, its mint not the mint, its owner not the candidate's owner | `account-unfit` |
| its amount below `plannedTokens` (the holder sold since the list) | `balance` |
| curve: the pump.fun accumulator null or not owned by pump.fun | `accumulator` |
| PumpSwap: the wallet's WSOL ATA not null | `wsol-exists` |
| PumpSwap cashback pool: the PumpSwap accumulator (owner PumpSwap) or its WSOL ATA (owner SPL Token) null | `cashback-accounts` |

The floor at today's rent: 334,600 lamports on a curve, 1,089,075 on PumpSwap (s.5.7 named 650,240 for the 0-byte rent,
stale since VERIFIED_FACTS s.17; the node's value is used, P75). Protocol accounts are never payers: they are
program-owned and fail `wallet-kind`, and PDAs fail the curve test before any read.

The instruction: a curve whose pre-read cashback flag is 1 takes `sell_v2`, else `sell_v3` (P63); a pool takes the
PumpSwap `sell` (26 accounts when the pool's cashback flag is 1, else 24).

### 19.5 The simulation and its first judgement

`client.simulate(tx.bytes, {priority: 'P1', feature: 'safety'})` (A3: the one call in src/ outside chain/). The client
sends `minContextSlot` = its own mark (never below s0) and chain/rpc.ts's fixed config (`sigVerify false,
replaceRecentBlockhash true, innerInstructions false`, never `accounts`). The answer, in this order:

| # | Answer | Outcome | The probe |
|---|---|---|---|
| J1 | the call throws or its promise rejects | error `read-failed` {read: 'sim', why: 'throw'} | ends |
| J2 | failure `bad-response` code `lines` (more than 2,048 log lines; 'TOKEN' class, C29) | reject `probe-log-flood` {} | ends |
| J3 | any other failure (`denied` included: P1's simulate room is 2 per 10 s) | error `stale-read` {why: 'stale'} for 'stale', else `read-failed` {read: 'sim', why: kind} | ends |
| J4 | `judged` not true; no context slot | error `stale-read` {why: 'unjudged'}; `read-failed` {why: 'no-context'} | ends |
| J5 | `executed` false (no fee: the payer refused, or no units and no logs) | inconclusive {why: 'not-executed'} | next |
| J6 | `parseLogs(logs)` throws | `internal` {why: 'logs'} | ends |
| J7 | the parse `broken` (C62) or `truncated` | inconclusive {why: 'logs-broken' or 'logs-truncated'} | next |
| J8 | `err` not null | s.19.6 | per row |
| J9 | `err` null | s.19.7 to s.19.9 | per row |

The context slot of the answer is `s1`. Logs are read only by ingest/logs.ts (A2); the probe sees frames, payload
copies and the first failure, never text.

### 19.6 Judging a failed simulation, in order, every code with its program

| # | Condition | Outcome | Next or stop | Self-test |
|---|---|---|---|---|
| F1 | `err.kind` not 'instruction' (a transaction-level error: fee, rent, account in use, ...) | inconclusive {why: 'tx-error'} | next | no |
| F2 | no first failure in the logs (C62) | inconclusive {why: 'no-failed-line'} | next | no |
| F3 | the first failure's `topIndex` is not `err.index`, or its Custom code is not `err.custom` (both null counts as equal) | inconclusive {why: 'attribution'} (P70) | next | no |
| F4 | `err.index` is not `sellIndex` (the wSOL create or close failed) | inconclusive {why: 'helper', index} | next | no |
| F5 | the first failure is `insideToken2022` (a Token-2022 frame among its callers: a transfer hook), whatever program it names | reject `probe-honeypot` {why: 'hook'} (P66) | stop | never (C57) |
| F6 | Custom code null (a builtin error: compute budget, account data, ...) | inconclusive {why: 'non-custom'} | next | no |
| F7 | by the first failure's program and Custom code, the table below | | | |

| Program (the first `failed` line) | Code | Name | Outcome | Next or stop | Self-test |
|---|---|---|---|---|---|
| token-2022 | 17, 37, 67 | AccountFrozen, NonTransferable, MintPaused | reject `probe-honeypot` {why: 'token', code} | stop | no |
| spl-token | 17 | AccountFrozen | reject `probe-honeypot` {why: 'token', code} | stop | no |
| spl-token, token-2022 | 1 | InsufficientFunds (the holder's balance moved) | inconclusive {why: 'balance'} | next | no |
| token-2022 | 42 | CpiGuardTransferBlocked (the holder's own setting) | inconclusive {why: 'holder-guard'} | next | no |
| spl-token, token-2022 | 3, 4, 11, 18 | MintMismatch, OwnerMismatch, NonNativeHasBalance, MintDecimalsMismatch | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| spl-token | 37, 42, 67 (impossible: SPL Token has 0 to 19) | | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| spl-token, token-2022 | any other | | inconclusive {why: 'code', program, code} | next | no |
| pump | 6005 | BondingCurveComplete | reject `curve-complete` {} | stop | no |
| pump | 6023 | NotEnoughTokensToSell (the holder sold: pump checks before any token CPI) | inconclusive {why: 'balance'} | next | no |
| pump | 6003 | TooLittleSolReceived (with minimum out 1: a zero payout) | reject `probe-loss-high` {why: 'zero-out'} | stop | no |
| pump | 6094 | CashbackCoinNotSupported (on `sell_v3`: our cashback reading was wrong; on `sell_v2`: impossible) | inconclusive {why: 'probe-wrong', program, code}; never a `sell_v2` retry (P63) | next | yes |
| pump | 6022, 6057, 6062, 6072, 6073, 6074 | SellZeroAmount, BuybackFeeRecipientNotAuthorized, BuybackFeeRecipientMissing, MissingCashbackAccounts, InvalidCashbackAccumulator, InvalidBondingCurveV2 | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| pump | 100 to 5999 | Anchor framework (a constraint our accounts broke) | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| pump | any other | | inconclusive {why: 'code', program, code} | next | no |
| pumpswap | 6021 | DisabledSell (protocol-wide) | reject `probe-venue-disabled` {why: 'sell'}; `notes.sellDisabled('pumpswap')` | stop | no |
| pumpswap | 6004 | ExceededSlippage (with minimum out 1: a zero payout) | reject `probe-loss-high` {why: 'zero-out'} | stop | no |
| pumpswap | 6063 | InsufficientRealQuoteReserves (a liquidity outcome on boost pools, not a honeypot) | inconclusive {why: 'liquidity'} | next | no |
| pumpswap | 6001, 6013, 6053, 6058, 6059, 6060, 6061, 6062, 6079, 6080 | ZeroBaseAmount, InvalidProtocolFeeRecipient, BuybackFeeRecipientNotAuthorized, BuybackFeeRecipientMissing, MissingCashbackAccounts, InvalidCashbackAccumulator, InvalidCashbackAccumulatorAta, InvalidPoolV2, CashbackCoinNotSupported (v2 only), MayhemPoolNotSupported (v2 only) | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| pumpswap | 100 to 5999 | Anchor framework | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| pumpswap | any other | | inconclusive {why: 'code', program, code} | next | no |
| pump-fees | any (it runs inside `sell_v2` and PumpSwap `sell`: a fee config or account of ours) | | inconclusive {why: 'probe-wrong', program, code} | next | yes |
| system, ata | any (outside F4: a payer short of lamports inside the sell) | | inconclusive {why: 'code', program, code} | next | no |
| other (not inside Token-2022) | any | | inconclusive {why: 'code', program: 'other', code} | next | no |

The table is data (`PROBE_RULES.judge`), so ruleVersionOf versions it (P79). Codes are those of VERIFIED_FACTS s.11 and
s.18 (pump.fun 6000 to 6113, PumpSwap 6000 to 6087, SPL Token 0 to 19, Token-2022 0 to 68, Anchor 100 to 5000 within
the 100 to 5999 superset). The held-position rule of s.5.7 ("honeypot changes a held position only while the venue's
self-test is green") is part 2's (C104); 3f's probe judges entries only.

### 19.7 The quote basis: the state the simulation saw (P62, flagged)

**The problem** (VERIFIED_FACTS s.18): s.5.7 quoted from the pre-read and called proceeds above the quote by more than
the bound `inconclusive`. Live, the two successes on actively traded coins read -915 bps (the curve's virtual SOL rose
4.10 SOL in 11 slots) and -235 bps (the pool moved in 7 slots) against a bound of 100: both would have been
inconclusive, on exactly the coins the bot wants. The state moves between any read and any simulation; no slot window
can make that gap zero.

**Chosen**: the quote is our venue math, through the injected Pricer (the fill's one pricing, P50), on the pre-trade
reserves **the venue's own event in this simulation reports**, with the vet's fee candidates. In all three live runs
s.13's rounding on those reserves reproduced the event's amounts exactly, and proceeds equalled the event's net. So the
loss check no longer depends on timing, and both sides of the bound stay meaningful: a loss above the bound is a real
shortfall against the program's own state, and an excess above the bound means our model is wrong (counted for the
self-test), not that the price moved.

The event, in order (each failure inconclusive {why: 'event'}, next holder, counted for the self-test):
1. The frames of the parse with `depth` 1 and `topIndex` = `sellIndex`: exactly one, its program the venue ('pump' or
   'pumpswap'), else {why: 'event', at: 'frame'}.
2. That frame's `data` (the `Program data:` payloads of exactly one part, copies made by the parser) holds exactly one
   payload and its `oddData` is 0 (stricter: a second event in the frame is not guessed at; U38 confirms one on each of
   the three forms).
3. The payload decodes with the expected decoder (curve: `decodeCurveTradeEvent`; pool: `decodeSwapSellEvent`).
4. Its fields bind it to this sell: curve `mint` = the mint, `user` = the seller, `isBuy` false, `tokenAmount` =
   `plannedTokens`; pool `pool` = the pool, `user` = the seller, `baseAmountIn` = `plannedTokens`.
5. Pre-trade reserves: curve vq = `virtualSolAfter + solAmount`, vt = `virtualTokenAfter - tokenAmount` (vt at least 1,
   else {why: 'event', at: 'reserves'}); pool B = `poolBaseBefore`, Q = `poolQuoteBefore` + the event's own
   `virtualQuote` (U38: the event carries the pool's value in the simulation, while the pre-read's can be stale: three
   reads of one pool over 11 hours gave three values), a signed addition; B or Q at most 0: {why: 'event', at:
   'reserves'}. The pre-read Pool's value is used only for `moveBps` below.
6. The event's payout (`netOut` on the curve, `userQuoteOut` on the pool) must equal `proceeds` (s.19.8), else reject
   `probe-mismatch` {why: 'event-net'} (P69: what the program says it paid and what reached the payer differ: never
   a pass).

The quote: `pricer.exactQuote('sell', plannedTokens, R, ZERO_OVERLAY).out`, where R is the vet's PoolRead with only its
reserve fields replaced: on a curve `curve.virtualQuote` = vq and `curve.virtualToken` = vt; on a pool `tokenReserve` =
B, `effectiveQuote` = Q and `quoteReserve` = min(the vet's `quoteReserve`, Q). A non-quote ('curve-complete',
'bad-reserves'), a throw, or an out of 0: inconclusive {why: 'quote'}, next, counted. (The fee candidates stay the vet's:
the worst candidate is taken as everywhere, so a cheaper real tier shows as a small excess, a dearer one as a small loss;
adjacent PumpSwap tiers differ by a few bps, well inside the default bound of 100.)

Also computed, never judged: `moveBps` = ceil((Qpre - Qsim) x 10,000 / Qsim), Qpre the same quote on the pre-read's
reserves (the curve or pool account of this attempt), Qsim the quote above; a number in the CheckResult for 3h's counts
(C103), so the soak shows how far state moves in a probe's few slots. (R3, C102 difference 2: meaningful on curves
only. The pool pre-read holds no vaults, so on a pool Qpre differs from Qsim only by the virtual quote's drift and
moveBps reads near 0 whatever traded; 3h decides whether the pool pre-read gains the two vaults or C103 counts
moveBps on curves only.)

**Rejected alternatives** (for the reviewers):
- Keep the pre-read quote and pass any excess ("pass if the decrease is exact and the loss is not above the bound"):
  simpler and uses no event, but it drops s.5.7's upper side (a looser rule) and turns every price fall between the
  reads into `loss-high` (a false reject); on the live numbers about half of active-coin probes would reject. Not chosen.
- Widen the bound: loosens a tunable's meaning; the owner's limit. Not chosen.
- Read the reserves from the simulation's own balances: exact for PumpSwap's vaults (their pre token balances are in
  the answer), but a curve's virtual reserves are not in any balance. Used only as U38's cross-check, not as the basis.

What it costs: an event decoder per venue (venues/events.ts, built from the IDL at `e244b35` and U38's record), and the
event's layout becomes part of the probe's contract: a layout change makes every probe inconclusive (fail closed) and,
five in 30 minutes, a builder-suspect note (VENUE_CHANGED in 3h).

### 19.8 A successful simulation: proceeds and the checks before the quote

In this order (S1 to S9; S6 to S8 are s.19.7's event and quote):

| # | Check | Failure |
|---|---|---|
| S1 | the slot window: s1 - s0 from 0 to 25 (s.5.7; live 7 and 11) | inconclusive {why: 'slot', slots} (next) |
| S2 | `balances` not null with pre and post as long as `tx.keys`; `fee` not null; both token lists not null | inconclusive {why: 'shape'} (next) |
| S3 | exactly one entry with `accountIndex` = `sellerTokenIndex` in each token list; each with `mint` = the mint and `owner` = the seller; pre amount - post amount = `plannedTokens` exactly | reject `probe-mismatch` {why: 'decrease'} (stop; s.5.7) |
| S4 | every `watched` index has a pre balance above 0 (the accumulator, and on a cashback pool its WSOL ATA: they existed, nothing was created); PumpSwap: the WSOL ATA's pre and post balances both 0 and no post token entry at `helperIndex` | inconclusive {why: 'accumulator'} or {why: 'helper'} (next) |
| S5 | proceeds (below) above 0 | reject `probe-loss-high` {why: 'zero-out'} (stop) |
| S6, S7 | the event (s.19.7 steps 1 to 6) | as s.19.7 |
| S8 | the quote (s.19.7) | as s.19.7 |
| S9 | the loss (below) | below |

**Proceeds**, bigint lamports, signed until S5: proceeds = post[0] - pre[0] + fee, plus on PumpSwap (post - pre) of
`helperIndex` (0 by S4, kept in the formula so it stays right if S4 is ever loosened, C107). The post balances already
have the fee taken (VERIFIED_FACTS s.11 and s.18: the fee is charged in simulation, errors too). No accumulator rent is
ever added: S4 and P65 mean the sell creates none, and a cashback coin's creator share goes to the seller's accumulator,
which the quote already deducts (live: exact).

**The loss** (S9): lossBps = ceil((quote - proceeds) x 10,000 / quote), quote above 0, computed in bigint (ceil for a
negative numerator is the truncated quotient), then a Number. (R3 note 4: on the positive side lossBps is at most
10,000; on the far negative side, proceeds far above the quote, it and moveBps can pass 2^53 and the reported Number is
then imprecise. No answer changes: both are judged only by sign or against the bound. 3h clamps the reported numbers,
C103.) bound = min(ctx.maxLossBps, 500):
- lossBps above bound: reject `probe-loss-high` {lossBps, bound} (stop);
- lossBps below -bound: inconclusive {why: 'above-quote', lossBps, bound} (next, counted: our model is wrong);
- else **pass** (stop).

### 19.9 What a probe returns

| Outcome (ProbeSummary) | CheckResult | TTL (s.18.9) |
|---|---|---|
| `pass` | pass, numbers {instruction, attempts, tried, lossBps, moveBps, slots, quote, proceeds} | 60 s |
| `honeypot` | reject `probe-honeypot` {why, program?, code?, attempts, tried} | 5 min |
| `mismatch` | reject `probe-mismatch` {why, attempts, tried} | 5 min |
| `loss-high` | reject `probe-loss-high` {why or lossBps and bound, attempts, tried} | 5 min |
| `curve-complete` | reject `curve-complete` {attempts, tried} | 5 min |
| `venue-disabled` | reject `probe-venue-disabled` {why} | 5 min |
| `log-flood` | reject `probe-log-flood` {attempts, tried} | 5 min |
| `no-holder` | reject `probe-no-holder` {why: 'none' or 'unfit', examined, tried, plus one count per unfit why} | 5 min |
| `inconclusive` | reject `probe-inconclusive` {why, program?, code?, attempts, tried} | 5 min |
| `build-failed` | reject `probe-inconclusive` {why: 'build', refused} (P77) | 5 min |
| `read-failed` | error `read-failed` or `stale-read` {read, why} | 30 s |
| (a throw, a bad context or random value) | error `internal` {why} (the vet makes it {why: 'probe'}, s.18.17 R7; the summary is NOT_BUILT's shape) | 30 s |

Numbers obey s.18.16's CheckResult bound (at most 16 entries, each key and string at most 31 characters, finite
numbers): every key above, the program names of venues/programs.ts, codes as numbers, amounts (`quote`, `proceeds`) as
decimal digits of our own planned sale (never a holder's balance). No address, no log text, no bytes.

### 19.10 Budgets and priorities

Every probe call is P1, feature `safety`, one at a time (C59's form, as the vet's), never awaited by anything on the
exit path (A5: exits never call safety/).

| Call | Per probe | Size |
|---|---|---|
| getMultipleAccounts (pre-read) | 1 to 3 (5 keys curve, 7 PumpSwap; no slice) | under 2 KB of account data each |
| simulateTransaction | 0 to 2 | request at most 1,232 B (live 692 to 989 B); answer capped at 256 KiB by METHOD_TABLE (live logs 7 to 49 lines, at most 3,801 B) |
| CPU | 1 buy quote (plannedTokens); per simulation 2 sell quotes (Qsim, Qpre); at most 64 candidate examinations (isOnCurve plus ataPda each); one parse of at most 2,048 lines | bounded |

Why 2 simulations, not s.5.7's 3 (P64, stricter): simulateTransaction's rule is 4 per 10 s with 2 kept for P0, so P1 has
2 per 10 s; a third simulation inside the window would be `denied` and end the vet as `read-failed`. A vet now uses at
most deploy 1 (every 10 min) + pool 1 (PumpSwap) + batch 1 + pre-reads 3 = 6 getMultipleAccounts (P1 has 12 of the 20
not kept for P0) and 2 simulations: still "about one vet per 10 s at most" (s.9). A second probing vet inside the same
10 s meets `denied` and is an error with a 30 s TTL (fails closed; the queue of one vet at a time makes it rare). The
rent the probe asks (0 B and 165 B) is in C8's daily cache (sizes 0, 165, 170, s.5.4): no new rent read.

### 19.11 The builder self-test (s.5.4 VENUE_CHANGED (d))

probe.ts keeps, per venue, in memory: the monotonic times of results marked "self-test: yes" in s.19.6, s.19.4 and
s.19.7, and the time of the last pass. On each counted result: times older than 30 minutes (by `mono.nowMs()`) or before
the last pass are dropped; with 5 or more left and no note since the last pass, `notes.builderSuspect(venue)` is called
once (its own try/catch; a throwing note changes nothing). A pass records its time and clears the list and the noted
flag. `selfTest(venue)` is 'green' only when a pass is under 30 minutes old by a clock reading that is a finite number
at or after it; anything else (no pass, a clock going back, NaN, a throw) is 'not-green' (fail closed). C57: a hook
failure (F5) never counts, never notes. 3h maps the note to VENUE_CHANGED (d) with its alert and the D4 (8) clearing
(C103); 3f latches nothing and keeps probing (a pass is what clears it).

### 19.12 What stays inside the call (D13, C19, C22, C87), and the import rules

Inside `run`, in locals only, never in a log, event, alert, error, the AI review, the database, a CheckResult, a summary
or a note: the holder list, every candidate's owner and token account, the pre-read accounts (wallet lamports
included), the recipients, the creator, the transaction bytes and keys, the SimResult, the parse (frames, payload
copies) and the decoded event (its `user`, `mint`, `pool`). The deps receive only: the client, the keys and transaction
it must send (the data server sees which holder we simulate, as s.12 already tells the owner); `rent` byte counts;
`random` nothing; `pricer` the vet's PoolRead or its reserve-replaced copy (the request's own mint and pool, no person's
address); `notes` venue names. No throw's message is kept. The probe scans its own check and summary (P80), and the
vet scans them and the verdict again (s.18.4 stage G, P59). C87's test for 3f: over every fixture and fault of
s.19.13's 3f-3 row, `assertNoAddress(x, [], ...)` passes on the check, the summary and every argument the notes, rent
and random deps receive, and no holder account, owner, recipient or creator address appears in any of them as base58,
and none of the event payload's bytes appears in them in any form of s.5.9's list (base64, hex, a number list).

**Import rules** (tests/architecture/import-graph.test.ts):
- **A4** (exists): `safety/probe-tx.ts` only from `safety/probe.ts`, static, no re-export (its canaries already name
  `buildSellTx` and `ProbeTx`). No other change.
- **A12** (RUNTIME_IMPORTS_ONLY), new entries (types are free):
  - `safety/probe-tx.ts`: venues/pda.ts, venues/programs.ts, core/encode.ts, core/solana.ts;
  - `safety/probe.ts`: safety/probe-tx.ts, safety/policy.ts, ingest/logs.ts (A13), venues/events.ts,
    venues/pump-curve.ts, venues/pumpswap.ts, venues/spl.ts, venues/pda.ts, venues/programs.ts, core/encode.ts,
    core/solana.ts, core/units.ts, core/redact.ts, config/caps.ts;
  - `venues/events.ts`: venues/bytes.ts, core/solana.ts.
  Not allowed at run time: chain/ (types only), execution/ (the Pricer is injected; the zero overlay is probe.ts's
  own), safety/vet.ts (the ProbeStep types only: vet.ts never imports probe.ts at run time, so the seam stays injected),
  safety/cost.ts, ingest/pools.ts. Canaries for each new entry: probe-tx.ts importing chain/rpc.ts (to "check itself"),
  probe.ts importing execution/paper-model.ts's exactQuote, probe.ts importing safety/vet.ts at run time, events.ts
  importing venues/pda.ts; each as a named, namespace, default and dynamic import and a re-export, as A11's.
- **A13** (widened, P73, flagged): SAFETY_INGEST becomes a list of exactly two edges: safety/vet.ts -> ingest/pools.ts
  and **safety/probe.ts -> ingest/logs.ts** (a static named import of `parseLogs` only). Canaries: safety/probe.ts
  importing ingest/pools.ts; safety/x.ts importing ingest/logs.ts; safety/vet.ts importing ingest/logs.ts (exists); a
  namespace or dynamic import of ingest/logs.ts from probe.ts; a re-export of parseLogs from safety/. ingest/ is pure,
  so the meta-test holds.
- **A2** (exists): probe.ts never imports chain/decode.ts's `untrustedText` (its canary names safety/probe.ts).
- **A3** (exists) and **C60** (3f is its step): SIMULATE_CALLERS stays {safety/probe.ts}; the one call is
  `client.simulate(...)` there. C60's rule, added: outside chain/, a value whose type holds ReadClient's `simulate` may
  flow only to a position whose contextual type also holds it (ReadClient, or a Pick or intersection with it); any
  other destination is flagged: an argument of `Object.values`, `Object.entries`, `Object.assign`, `Object.keys`,
  `Reflect.*` or a spread; a spread into an object literal; `as` and `satisfies` to a type without it (the double cast
  `as unknown as X` included); a parameter or variable typed `unknown`, `object`, `{}`, `any`, a Record, or a Pick of
  ReadClient without `simulate`. Canaries, one per shape. On today's src/ no file outside chain/ holds such a value
  (Grep: only Picks without simulate), so the rule passes; after 3f exactly two places do: data-plane's `probeClient`
  field and probe.ts's deps. **That is why SafetyWiring keeps two client fields**: the vet and the deploy watch get the
  narrow `client`, the probe gets `probeClient`, and 3h's engine must hand the ReadClient only to `probeClient` and
  views without simulate to everything else (C106).
- **A1**: probe.ts, probe-tx.ts and events.ts are pure (no timers, no clock of their own, no node: module).
- **A5**: unchanged (safety/ reaches no storage/; execution/, exits/, risk/ import nothing from safety/).
- **A6**: the fixture scan's allowlist gains the two event authorities (Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1,
  GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR) and WSOL if absent, each with its reason (VERIFIED_FACTS s.18); every
  holder, recipient and creator in 3f's fixtures is `synth(...)` (s.7).

### 19.13 createSafety, NOT_BUILT and what changes for 3e's tests

- createSafety builds `createProbe({client: w.probeClient, rent: w.rent, pricer: PAPER_PRICER, random: w.random, mono:
  w.mono, notes: w.notes})` and hands it to createSafetyService as `probe`. NEVER_SEEN and COST_KEPT_RENT stay wired, so
  **every production vet still rejects before stage G** (`too-young`, and `cost-rule` with kept rent unknown): the probe
  is wired but makes no call in production until 3g and C93 (P74). A test pins it: over the fixtures through
  createSafety with a recording probeClient, every vet rejects and `simulate` is never called.
- **NOT_BUILT stays** exported from safety/vet.ts, unchanged: vet.ts's export list (R2) and its own tests keep it, and
  NONE_SUMMARY (its summary) is still the shape of every verdict that ends before stage G (R8). app/data-plane.ts stops
  importing it.
- 3e tests that change (each diff reviewed, no assertion loosened): data-plane.test.ts's source pins (R22) now require
  `createProbe` wired with `w.probeClient` and forbid NOT_BUILT in data-plane.ts; its createSafety tests add a fake
  `probeClient`, `random` and ProbeNotes; ruleVersionOf's listed inputs gain PROBE_RULES and EVENT_RULES (a test that
  each changes the version); vet-stages.test.ts's probe-step tests check the two new ProbeContext fields
  (`tokenProgram` from the parse, `maxLossBps` from the snapshot, P72); safety-entry.test.ts gains C95 (below).
- **C95**: tests/unit/app/safety-entry.test.ts runs C72 end to end with the real createProbe (a fake probeClient that
  answers the pre-read and `simulate` from 3f's synthetic fixtures, a fixed first-seen and kept rent 0 as s.18.8's
  test does): a pump create_v2 fixture passes the vet with a probe pass, entryVerdictOf gives a SafetyVerdict and the
  entry step reaches T1 with a plan; the same with TransferFeeConfig rejects at 'extensions' and the probe client is
  never called.
- Held positions (s.5.7's last bullet): 3f builds nothing for them. The probe's internal path takes `priority: 'P1'`
  only (a type); part 2 widens it to P0, sells the position's own token amount and reads `selfTest` (C104). Nothing in
  3f writes `stuck` (C37 stays with its writer, A5).

### 19.14 Failure modes

No row blocks or delays an exit: exits never call safety/ (A5).

| What fails | Detected by | What the bot does |
|---|---|---|
| no holder holds `plannedTokens` outside the top 10 and the creator | the cheap filter | `probe-no-holder` {why: 'none'}: reject, 5 min |
| holders are PDAs, use non-ATA accounts, lack the accumulator, or hold a WSOL ATA | examination and the pre-read (P65) | skipped; with none left `probe-no-holder` {why: 'unfit'} (fail closed; counted by why, C103) |
| a holder sold between the list and the pre-read, or the pre-read and the simulation | `balance` unfit; pump 6023, token 1 | next holder |
| the pre-read or the simulation fails, is stale, unjudged, short, or denied by the budget | s.18.2's rules; J1, J3, J4 | `read-failed` or `stale-read` error: the vet ends, 30 s TTL; counted by FAILURE_RULES at P1 |
| more than 2,048 log lines (a flooding hook or program) | `lines` (C29; 'TOKEN', never a breaker) | `probe-log-flood` reject |
| logs broken or truncated, no `failed` line, index or code disagree | J7, F2, F3 (C62, P70) | inconclusive, next holder |
| a transfer hook fails inside Token-2022 | F5 | `probe-honeypot` reject; never counted for the self-test (C57) |
| a frozen account, a non-transferable or paused mint mid-sell | F7 token rows | `probe-honeypot` reject |
| our builder is wrong (account order, a rotated recipient, the SDK-only cashback order, a changed event layout) | probe-wrong codes, `event`, `quote`, `above-quote`, `config`, `build` | inconclusive; 5 in 30 min with no pass: `builderSuspect` note (3h: VENUE_CHANGED (d), alert) |
| fee or buyback recipients rotate | read live from Global / GlobalConfig on every attempt (C76) | the new list is used; an empty list `recipients` inconclusive (C4) |
| PumpSwap sells disabled | `disableFlags` in the pre-read (C76) or 6021 | `probe-venue-disabled` reject; `sellDisabled` note (3h: alert) |
| the curve completes during the vet | pre-read `complete` or 6005 | `curve-complete` reject |
| a pool under 300 B | the pre-read's `bytes` (P67) | `probe-inconclusive` {why: 'pool-short'} reject (counted, C103; U39 before any loosening) |
| the state moves between the pre-read and the simulation | the event's reserves (P62) | no effect on the judgement; `moveBps` recorded; over 25 slots: inconclusive |
| the event is missing, doubled, of another kind, or does not bind to this sell | s.19.7 steps 1 to 5 | inconclusive, counted |
| the payer got other than the event's payout | s.19.7 step 6 (P69) | `probe-mismatch` reject |
| the seller's decrease is not exactly `plannedTokens` | S3 | `probe-mismatch` reject |
| the sale pays less than our quote at the program's own state, beyond the bound | S9 | `probe-loss-high` reject |
| a zero payout | 6003, 6004 or proceeds at most 0 | `probe-loss-high` {why: 'zero-out'} reject |
| it pays more than our quote beyond the bound | S9 | inconclusive {why: 'above-quote'}, counted (our model) |
| rent unknown (C8's cache empty) | `rentFor` null | `read-failed` {why: 'rent'} error |
| the pricer throws or refuses | step 2, s.19.7 | `planned` or `quote` inconclusive |
| the random source answers outside [0, 1) or throws | step 3 | `internal` error (vet: {why: 'probe'}) |
| a client call never settles (a chain/ bug) | none in safety (no timers) | the vet never ends, the queue fills, every vet `busy` (fail closed); 3h's 60-s vet alert (C100) |
| a third-party address reaches the check or the summary | the probe's and the vet's assertNoAddress (P80, P59) | `internal` reject, nothing kept |
| a popular coin's holder answer over 2 MiB (VERIFIED_FACTS s.18: 4,995,100 B, 15,467 accounts) | getProgramAccounts `too-large` at stage F | `holders-too-many` before the probe (s.19.15) |

### 19.15 The 5.0 MB holder answer (s.5.6's 2 MiB cap)

What it means for the vet: getProgramAccounts' `maxResponseBytes` is 2 MiB (chain/limits.ts), and the transport stops
reading there, so a 5 MB answer is never downloaded: it is `too-large`, 'TOKEN' class (never RPC_ERRORS), and holdersOf
makes it `holders-too-many` at stage F (s.5.6, s.17.4). At about 323 B per account in the answer, the cap binds near
6,500 token accounts per query, well before HOLDER_RULES.maxAccounts (20,000). So a pool coin popular enough to have
more than about 6,500 holder accounts is rejected before the probe, every time, even if it is safe. That fails closed
and is how s.5.6 was approved; the probe never sees such a coin.

What changes in 3f: **nothing**. The probe needs the full list (its candidates come from it), and the shares need it
too; the probe cannot work around the cap and must not. What follows from it: 3h counts `holders-too-many` per vet
(C55, C103) and the shadow run shows how many otherwise-passing coins it costs; Phase 4's strategy notes state it
(C105). Raising the cap (for example to 8 MiB) is a budget change, not a risk limit, but it would let one vet take
most of P1's 8 MiB data reserve for 30 s; it is a reviewed change with the owner told, never a quiet one.

### 19.16 UNVERIFIED, design points, conditions

Still UNVERIFIED, each designed around (researcher, scratchpad, read-only, counts only, P7):
- **U38: settled 2026-12-16** (VERIFIED_FACTS s.18 "U38 addendum", [p3f] s.9; s.19.1's offsets and s.19.7 step 5
  amended from it: netOut subtracts `cashback`, and the SellEvent's own `virtual_quote_reserves` replaces the
  pre-read's). Still open from it: a second live `sell_v3` event, holder-rewards, block-0-taxed and token-quoted
  payouts, a cashback pool's SellEvent (U40), a negative virtual quote live. The original entry: **U38 (new, before
  3f-1 is final, C101)**: from pump-public-docs `e244b35`'s IDLs and the live events of [p3f] (#11,
  #18, #36): the exact byte offsets of the TradeEvent fields the probe reads (mint, sol_amount, token_amount, is_buy,
  user, virtual_sol_reserves, virtual_token_reserves, and the payout: a field, or sol_amount - fee - creator_fee) and of
  the SellEvent fields (pool, user, base_amount_in, user_quote_amount_out, pool_base_token_reserves,
  pool_quote_token_reserves, and whether it carries virtual_quote_reserves), with any string or vec before them; that
  the SellEvent's reserves are pre-trade and equal the vaults' pre token balances in the same simulation; that each of
  the three sells writes exactly one `Program data:` payload, in the venue's depth-1 frame; that `netOut` equals
  proceeds on `sell_v2` too. Around it: no offset is guessed; a decoder that disagrees makes every probe inconclusive.
- **U39 (new)**: a PumpSwap `sell` on a pool under 300 B without `extend_account`. Around it: P67 stops the probe there.
- **U40 (new)**: a PumpSwap `sell` on a cashback pool with the two remaining accounts in the SDK's order (MEDIUM, SDK
  and docs only), live. Around it: a wrong order can only fail (6059 to 6061, probe-wrong), never pass (P81); U29
  includes it when such a holder is found.
- **U41 (new)**: holders outside P65's filters (a pre-existing WSOL ATA, a token account that is not the ATA, no
  accumulator, a PDA owner), and PumpSwap's error for a balance below the amount. Around it: such holders are skipped;
  needed only before any loosening (C107).
- U29 (narrowed): the gate below (C102). U23: settled by VERIFIED_FACTS s.18 for `sell_v3`, `sell_v2` and the 24-account
  PumpSwap `sell`; the cashback-pool order is U40.
- Carried: a frozen account (17), a paused mint (67) and a hook failure live (fixtures stay synthetic from s.11); 6005,
  6021 and 6063 live; mayhem sells (never built).

Design points for the reviewers (P62 to P81; each equal or stricter unless flagged):
- **P62 (flagged, a new dependency)**: the quote from the event's pre-trade reserves (s.19.7). Keeps both sides of
  s.5.7's bound against the program's own state; the pre-read quote would have made the live probes on active coins
  inconclusive. The rejected one-sided alternative is looser. (U38) The pool's virtual quote also comes from the
  event, not the pre-read, and the curve's payout subtracts `cashback`: without either, the event's payout or quote
  would miss on live data (VERIFIED_FACTS s.18 "U38 addendum").
- P63: the curve's instruction by its cashback flag: `sell_v2` directly on a cashback curve, else `sell_v3`; a 6094 is
  our probe wrong, never retried with `sell_v2`. Equal on cashback curves (one simulation, not two), stricter on a
  6094 from a curve whose flag is 0.
- P64: at most 3 pre-reads and 2 simulations per probe (s.5.7: 3 and 3). Stricter; forced by P1's simulate room.
- P65: candidates must be on-curve wallets with their ATA; a curve holder must already have pump.fun's accumulator; a
  PumpSwap holder must have no WSOL ATA; a cashback-pool holder must have PumpSwap's accumulator and its WSOL ATA; at
  most 64 examined. Stricter: no unverified path (a created accumulator, a swept WSOL ATA, a PDA payer) ever runs.
- P66: any failure inside a Token-2022 frame is `honeypot` (s.5.7: only a program that is neither a venue nor a token
  program). Stricter; C57 holds (never counted).
- P67: a pool under 300 B stops the probe (`pool-short`), no `extend_account`. Stricter.
- P68: mayhem coins and zero creators are never built (the vet rejects both earlier). Stricter.
- P69: the event's payout must equal proceeds, else `mismatch`. Stricter.
- P70: the logs' first failure must agree with `err` on index and Custom code. Stricter (C62).
- P71: each recipient is the first entry of its live list, read on every attempt. Equal (C76).
- P72: ProbeContext gains `tokenProgram` and `maxLossBps` from the vet's parse and its one rule snapshot. Equal.
- **P73 (flagged, a graph widening)**: A13 adds safety/probe.ts -> ingest/logs.ts. The alternative, the parser injected
  from app/, is more wiring for the same pure code.
- P74: NOT_BUILT kept for tests; production wires createProbe; production vets still reject before the probe. Equal.
- P75: the wallet floor from the node's rent: rent(0) + 5,000, plus rent(165) on PumpSwap. Stricter than s.5.7's
  stale constant (650,240 was a higher number at the old rate, but the node's value is the true floor).
- P76: 6003 and 6004 are a zero payout (`loss-high`), 6063 inconclusive, pump 6023 and Token-2022 42 the next holder.
  Equal or stricter (VERIFIED_FACTS s.18).
- P77: a builder refusal is a `probe-inconclusive` reject {why: 'build'} (5 min) counted for the self-test, not an
  `internal` error (30 s). Stricter (longer reject, and visible in the counts).
- P78: the holder cap: no change in 3f (s.19.15). Equal.
- P79: the judging table is data inside PROBE_RULES, versioned by ruleVersionOf (a change voids cached verdicts).
  Stricter.
- P80: the probe scans its own check and summary before returning. Stricter (the vet scans again).
- **P81 (flagged)**: the 26-account cashback-pool sell is enabled on the SDK's account order (MEDIUM). A wrong order
  fails with a cashback-account code (probe-wrong), never a pass; P65 keeps any account creation out. Disabling it
  would be stricter and cost the shrinking set of cashback pools; the reviewers may ask for it until U40.

Conditions met here: C18 (s.19.6; a held position changes only on an instruction error: part 2, C104), C19 and C22
(s.19.12, the property test), C29 (J2), C34 (U29's gate, C102), C57 (F5, s.19.11), C60 (s.19.12), C62 (J7, F2, F3), C76
(s.19.3, s.19.4), C87 (s.19.12), C95 (s.19.13).

New conditions:

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C101 | s.19.7, U38 | (met 2026-12-16: VERIFIED_FACTS s.18 "U38 addendum") U38 recorded in VERIFIED_FACTS before 3f-1 is final; venues/events.ts's tests cite it; no offset from memory | 3f-1 | the researcher, then tests first |
| C102 | U29, C34 | the live gate with our own code before 3f is final: the researcher runs the built buildSellTx and probe.ts's judgement (a scratch harness importing the src files read-only, a paced read-only client) on a non-cashback curve (`sell_v3`), a cashback curve (`sell_v2`), a normal canonical pool (24) and, if a qualifying holder is found, a cashback pool (26): each a pass with \|lossBps\| within the bound and every s.19.7 binding holding; counts only; any difference is a design review before R3 closes 3f | before 3f is final | docs/research, VERIFIED_FACTS |
| C103 | s.19.9 to s.19.11 | 3h counts probe outcomes by why (unfit whys, `pool-short`, `build`, the probe-wrong codes by program, `moveBps`), maps `builderSuspect` to VENUE_CHANGED (d) with its alert and D4 (8)'s clearing, maps `sellDisabled` to its alert, and counts `holders-too-many` per vet | 3h | app/health.ts, app/data-plane.ts |
| C104 | s.5.7, s.19.13 | part 2's held probe: P0, the position's own tokens, never awaited by an exit, `honeypot` changes a position only while `selfTest` is 'green', C37 with the writer | part 2 | its design |
| C105 | s.19.15 | Phase 4's strategy notes state what the 2 MiB holder cap costs (from 3h's counts); raising it is a reviewed budget change, told to the owner | Phase 4 | the strategy design notes |
| C106 | C60, s.19.12 | 3h's engine hands the ReadClient only to SafetyWiring's `probeClient`; every other consumer gets a view without simulate; the C60 rule passes on all of src/ | 3h | app/engine.ts, A3 |
| C107 | P65, P67 | any loosening of P65's candidate filters, P67's pool-short stop or S4 only after a live simulation of that path (U39 to U41) and a reviewed change, with tests at the new edge | after U39 to U41 | safety/probe.ts |
| C108 | P79 | ruleVersionOf's input includes PROBE_RULES (the judging table included) and EVENT_RULES; a test that each changes the version | 3f-4 | app/data-plane.ts |

Owner questions: none for 3f. Nothing here loosens a limit. To ask before Phase 4 (not now, C105): "Coins with very
many holders (over about 6,500 wallets) are always refused, because their holder list is too big for the data limit
we set. Should we raise that limit, using more of the free data budget, once we know how many good coins it costs?
Recommended: not yet; measure first in the paper run."

For the owner to know (STATUS, plain English, no decision): "The test sale is built: before any paper buy, the bot
pretends to be a random ordinary holder and asks the network what would happen if that holder sold, without sending
anything. It refuses coins that cannot be sold, that pay less than our maths says, or that behave oddly. It still
refuses every coin for now, on purpose, because two other parts (the coin-age clock and the kept-rent figure) come
later."

### 19.17 The split of 3f, and the tests to write first

Four parts, each with tests first (written by the test-engineer from this section without reading the new code, D14),
its own commit, its own planted-bug run (ops/mutate.py, each `old` checked unique), "as built" notes here and TEST_PLAN
s.3, and D14's full review. All are **M**. R3 reviews them after 3e-1 to 3e-4, in this order, each its own commit
range; C102's live gate runs after 3f-4 and before R3 closes 3f.

| Step | M | Contents | Tests to write first (P: planted bugs aimed here) | Needs |
|---|---|---|---|---|
| 3f-1 | M | venues/pumpswap.ts (`cashback`, `buybackRecipients`), venues/pump-curve.ts (`buybackRecipients`), venues/pda.ts (ataPda and the eight PDA helpers), the exported WSOL constant, venues/events.ts (EVENT_RULES, the two decoders); A12 for events.ts; A6 allowlist entries; synthetic event fixtures from U38's record | cashback at byte 244 for 0, 1 and 2 (P: read at 243, the mayhem byte); each buyback list's range and order, zero keys dropped, an all-zero list empty (P: off by 32, zero keys kept, the protocol list read instead); PDA vectors from VERIFIED_FACTS s.18 and s.14: Global, GlobalConfig, both event authorities, both fee configs (P: seed text, program swapped); "creator-vault" under pump.fun and "creator_vault" under PumpSwap (P: swapped); the accumulator under each program (P: one program for both); ataPda's seed order (P: mint before program) against U38's or s.14's recorded ATA vector; each event field at its U38 offset (P: off by one, big-endian, is_buy at the wrong byte, a string length not skipped); (U38) netOut with a non-zero `cashback` (P: cashback not subtracted, the
pump-sdk formula) and a negative result 'malformed'; `ix_name` lengths 0, 4, 64 and 65 (P: no bound); `virtualQuote`
negative and positive (P: read unsigned, read as u64); the discriminator by decoder (P: a BuyEvent or the TradeEvent accepted by the swap decoder); a payload one byte short of the last field (P: accepted); extra bytes accepted and not judged; hostile input never throws (property); the reviewed decoders' existing tests unchanged | U38 (C101) |
| 3f-2 | M | safety/probe-tx.ts (buildSellTx, probeKeys); A12 for it | golden bytes for `sell_v3`, `sell_v2`, the 24- and 26-account PumpSwap sells with the helper, from synthetic keys, written from s.19.3's tables (P: any two adjacent accounts swapped, for every pair; the cashback pair swapped; pool_v2 after the buyback pair); each writable and signer flag (P: each writable dropped, the payer not a signer, a second signer); header counts (P: readonly count off by one); key order groups and first-appearance order, dedupe with OR'd flags (P: last appearance, AND); data bytes (P: min out 0, amount big-endian, a discriminator from another sell, ATA `00`, close `0a`); close destination and owner the payer (P: destination the ATA); zero blockhash and signature (P: non-zero byte); cu16 at 127 and 128 (P: one-byte form at 128); the lookup count present (P: omitted); every built transaction accepted by chain/rpc.ts's calls.simulate (P: v0 prefix missing); each refusal (`input` for amount 0 and 2^64, a non-ATA holder account, a curve that is not the mint's PDA; `mayhem`; `creator` zero or differing; `size`) never a throw (P: a refusal built anyway); probeKeys equal to the builder's own keys (property) | 3f-1 |
| 3f-3 | M | safety/probe.ts (PROBE_RULES, createProbe, the self-test); vet.ts's two ProbeContext fields; A12 for probe.ts; A13's second edge; C60's rule in A3, with canaries | the context checks; plannedTokens at HARD positionLamports through the pricer (P: the tunable cap, a pricer copy); the cheap filter (P each: rank >= 10, `>` for the amount, the creator kept); the lazy shuffle draws from `random` and a bad `u` is internal (P: no shuffle, the first 3 taken); on-curve and ATA examinations, at most 64 (P: a PDA owner accepted, a non-ATA accepted, no bound); pre-read keys and order per venue, P1 `safety`, no slice (P: P0, keys 5 and 6 only on cashback pools); each pre-read answer rule ends the probe (P: next holder instead); each venue stop and each unfit row (P each), the floors at rent - 1 and rent (P: the old constant, the ATA rent missing on PumpSwap, rent null read as 0); the instruction by the cashback flag (P: v3 first then v2 on 6094); at most 3 pre-reads and 2 simulations (P: 3 simulations); J1 to J7 in order (P: `lines` read as read-failed, broken logs attributed, C62); F1 to F6 (P: a hook failure attributed to its program or counted, C57; the helper index judged by code; index or code disagreement ignored); every row of F7 code by code with its program (P: each code moved to its neighbour class; 37 from spl-token a honeypot; 6094 retried; 6079 inconclusive uncounted; 6063 a honeypot; 6021 without the note); S1 at 25 and 26 slots and a negative gap (P: `<`, the gap unchecked on success); S3 at plannedTokens +/- 1, two entries, an owner differing (P each); S4 (P: a created accumulator passed); proceeds with the fee and the helper term (P: fee dropped, helper term dropped); the event rules 1 to 6 (P each: depth 2 accepted, two payloads accepted, user or amount unchecked, net mismatch inconclusive instead of mismatch); the quote on the event's reserves (P: on the pre-read's, on post-trade reserves; (U38) Q with the pre-read Pool's virtual quote instead of the event's; Q at most 0 accepted); lossBps at bound and bound + 1, -bound and -bound - 1, ceil on negatives (P: `>=`, floor, the bound above 500 used); the self-test: the fifth counted result in 30 minutes notes once, a pass clears, 29:59 and 30:00, a clock going back, NaN never green, a throwing note (P each); the summary's fields and every CheckResult within s.18.16's bound; C87's property over every fixture and fault (P: the holder or a recipient in the numbers, a throw's message kept); never a throw on hostile deps (property); A12, A13 and C60's canaries | 3f-2; U38 |
| 3f-4 | M | app/data-plane.ts (createSafety wires createProbe; SafetyWiring's `probeClient`, `random`, ProbeNotes; ruleVersionOf's inputs); the 3e test changes of s.19.13; C95 | the source pins: createProbe with `w.probeClient`, no NOT_BUILT import, PAPER_PRICER, NEVER_SEEN and COST_KEPT_RENT still wired (P: NOT_BUILT kept, the narrow client handed to the probe, `probeClient` handed to the vet); every production vet over the fixtures rejects and `simulate` is never called (P: the probe moved before stage A); ruleVersionOf changes with PROBE_RULES, the judging table and EVENT_RULES (P: one left out, C108); C95 end to end with the real probe (P: a stub probe left in) and the TransferFeeConfig case with no probe call; C60 passes on all of src/ | 3f-3 |
| gate | | C102: U29 live with our own code | the researcher's runs of s.19.16's C102 row, counts only | 3f-4 |

This design is UNREVIEWED: review R3 reads it with 3e-1 to 3e-4 and 3f-1 to 3f-4.

### 19.18 As built in step 3f-1 (2026-12-16; UNREVIEWED, to review R3)

Built as s.19.1 says, after U38 (C101 met, s.19.1 and s.19.7 amended from it first):
1. **Changes**: venues/pumpswap.ts: SwapPool `cashback` (byte 244, already one of the pool's strict bools, so a byte
   above 1 still makes the pool null); SwapGlobalConfig `buybackRecipients` (643..899) through a local
   `nonZeroKeys(d, from, count)` that the protocol fee list now uses too (same bytes, same order). venues/pump-curve.ts:
   PumpGlobal `buybackRecipients` (741..997). Both lists: zero keys dropped, the rest in order, duplicates kept,
   frozen. venues/pda.ts: ataPda ([wallet, token program, mint] under ATA; a PDA wallet is derived, not refused),
   pumpGlobalPda, swapGlobalConfigPda, eventAuthorityPda, userVolumeAccumulatorPda (each venue its own program),
   creatorVaultPda ("creator-vault" under pump.fun), coinCreatorVaultAuthorityPda ("creator_vault" under PumpSwap),
   sharingConfigPda ("sharing-config" under pump fees), poolV2Pda ("pool-v2" under PumpSwap); a venue other than 'pump'
   or 'pumpswap', or a bad key, is a TypeError, as curvePda's bad key is (no input the types allow throws).
   venues/programs.ts: `WSOL` beside PROGRAMS (a mint, not a program). venues/events.ts (new): EVENT_RULES
   {tradeEvent, sellEvent, maxStringBytes: 64}, decodeCurveTradeEvent and decodeSwapSellEvent at U38's offsets; the
   payload copied once by bytes.ts's accountBytes; the order of refusals: not bytes or not copyable 'malformed', under
   8 bytes 'short', another discriminator 'discriminator', then the lengths ('short'), an `ix_name` longer than 64 or
   an is_buy byte above 1 or a negative netOut 'malformed'. Runtime imports: venues/bytes.ts only (core/solana.ts and
   core/units.ts for types). ingest/pools.ts and app/data-plane.ts keep their own WSOL constant (s.19 does not move
   them; a later tidy-up, not a 3f need).
2. **Main-session answers to the test-engineer's readings** (R1 to R10, in the headers of the new test files), all
   accepted as written: R1 the discriminator before the length from 8 bytes on; R2 an `ix_name` of 65 'malformed'
   when the payload holds it, a huge length 'malformed' or 'short'; R3 non-bytes not ok, the why not pinned (but see
   4: bytes that cannot be copied are pinned 'malformed'); R4 netOut 0 accepted (a zero payout already fails in the
   program with min out 1, s.19.3), skipped bytes and zero keys not judged; R5 the answers' exact shapes, frozen; R6
   unknown venue and bad key a TypeError; R7 buyback duplicates kept; R8 WSOL in venues/programs.ts, the literal once in
   venues/; R9 pumpswap.ts's runtime imports pinned by a source test (no A12 entry in s.19.12); R10 ataPda derives for a
   PDA wallet (the curve's, the vaults', the accumulator's ATAs need it).
3. **Tests first**: written by the test-engineer from s.19 without the new code (D14), checked on a throwaway stand-in
   of its own in the scratchpad (56 planted bugs, all caught; it found and fixed three weak tests of its own), then
   deleted. Against the real code all passed on the first run. New: tests/unit/venues/sell-fields.test.ts (39),
   pda-sell.test.ts (39), wsol.test.ts (3), events.test.ts (83, plus 2 by the main session, item 4),
   event-layouts.ts (the payload encoder from the IDL order and U38's offsets, its tables proved to tile the layout);
   tests/property/venues/sell-fields.property.test.ts (4), pda-sell.property.test.ts (4), events.property.test.ts (9).
   Changed: architecture/fixture-scan.test.ts (A6: both event authorities with their reasons, and a test pinning
   them and WSOL), architecture/import-graph.test.ts (A12's venues/events.ts entry and its canary); the reviewed
   decoders' tests only by the new fields (layouts.ts's expected shapes, the exact-shape literals of pumpswap.test.ts
   and pump-curve.test.ts, decoders.property.test.ts's GlobalConfig arbitrary): no assertion loosened, the old "byte
   244 at 1 changes nothing" now expects `cashback: true` and still pins 269 and 270.
4. **Planted bugs** (ops/mutate.py, every `old` checked unique; scratchpad mut-3f1.py): 70 against the real code, 68
   caught at first. One survivor was real: a decoder reading the caller's bytes in place instead of copying them;
   the main session added a test per decoder (a Proxy of a good payload, a detached view, an out-of-bounds view of a
   shrunk resizable buffer, a Proxy whose getPrototypeOf throws: each `{ok: false, why: 'malformed'}`, never a throw),
   as the other venue decoders already have; rerun, caught. The other changes no answer: the first length check
   (`FIELDS + IX_NAME + 4`, kept so that no read leaves the data, bytes.ts's contract) is implied by the second, which
   refuses every payload under 8 + 271 bytes. Final: 69 of 70.
5. **What it means today**: nothing calls these yet; 3f-2's builder and 3f-3's probe use them. No production path
   changes, and the reviewed decoders answer exactly as before apart from the new fields.

### 19.19 As built in step 3f-2 (2026-12-16; UNREVIEWED, to review R3)

Built as s.19.3 says, with s.19.1's inputs completed by the readings below:
1. **Changes**: safety/probe-tx.ts (new): `buildSellTx` (the unsigned v0 `sell_v3`, `sell_v2` and PumpSwap `sell`
   with the ATA create and close helper, s.19.3's tables in order), `probeKeys` (the seller's ATA, its WSOL ATA, the
   venue's accumulator and the accumulator's WSOL ATA; the builder takes the same derivations, so the pre-read and
   the builder agree by construction) and `cu16` (exported for its own test, R8). The input is read field by field
   once into a plain snapshot, every type checked ('input' otherwise); then 'mayhem'; then the creator (sell_v2's
   `creator` or the pool's `coinCreator` zero or differing from `expectedCreator`: 'creator'); then the holder's
   account must be its ATA of this mint under this token program and the curve the mint's curve PDA ('input'); then
   the message is compiled (the payer first, keys by first appearance in any use, flags merged by OR, writable before
   readonly), refusing a second signer ('signer'), a writable program id ('program-writable') and more than 64 keys
   or 1,232 bytes ('size'). A throw anywhere (a hostile getter or proxy, a derivation refusing a bad key) is 'input'.
   `bytes` is a fresh copy on every read. Runtime imports: venues/pda.ts, venues/programs.ts, core/encode.ts (types
   from core/solana.ts, core/units.ts and venues/spl.ts). A12's entry; A4 unchanged in rule, with more canaries.
2. **Main-session answers to the test-engineer's readings** (R1 to R13, in the header of
   tests/unit/safety/probe-tx.test.ts), all accepted as written: R1 CurveSell gains `curve` (ctx request.pool), which
   must be curvePda(mint); R2 both inputs gain `mayhem` (true: 'mayhem'); R3 both gain `expectedCreator`, sell_v2
   without its fee recipient or creator is 'input', sell_v3's creator fields are not read; R4 a wrong type, a non-object
   or a throwing getter or proxy is 'input'; R5 each field read once; R6 first appearance in any use; R7 a top-level
   program id merged writable is 'program-writable'; R8 `cu16` exported; R9 `watched` compared as a set, sell_v2 the
   accumulator only; R10 'signer' and 'size' unreachable from any input, kept as backstops (the 1,232 limit pinned in
   the source); R11 probeKeys throws a TypeError on a bad venue, token program or key, as venues/pda.ts does; R12 the
   builder takes the pool and vaults as given (the vet's canonical pool, the pre-read's vaults; 3f-3's probe checks
   the pool read, s.19.4); R13 the v0 prefix pinned on its own (calls.simulate also takes legacy). s.19.1's interface
   block now shows the three fields.
3. **Tests first**: written by the test-engineer from s.19 without the new code (D14), checked on a throwaway stand-in
   in the scratchpad (68 planted bugs, 66 caught, the two left equivalent there), then deleted. Against the real code
   all passed on the first run. New: tests/unit/safety/probe-tx.test.ts (109), probe-tx-fixtures.ts (an encoder
   written from s.19.3's tables alone: its sizes and headers equal the live ones of VERIFIED_FACTS s.18, 692 B with
   [1, 0, 9], 989 B and 940 B, and s.19.3's 1,006 B for the cashback form), tests/property/safety/probe-tx.property
   .test.ts (7, 150 to 300 runs each: a build costs about 30 ms). Changed: architecture/import-graph.test.ts (A12's
   entry and canary; A4's canaries for probeKeys, a look-alike importer, case, a dynamic import, `export *`).
4. **Planted bugs** (scratchpad mut-3f2.py): 65 against the real code, 60 caught. The five left change no answer,
   each refused by a second layer: the payer's flags are set both when it is listed first and in every instruction
   that uses it (two mutants); a sell_v2 without its fee recipient and a token program outside the union make a
   venues/pda.ts derivation throw, which the builder's catch turns into 'input' (two); a non-object input has no
   `kind` and is 'input' anyway (one). The layers are kept on purpose (fail closed twice).
5. **What it means today**: nothing calls the builder yet; 3f-3's probe does. No production path changes.
6. **Checks** (2026-12-16), all exit 0: typecheck; lockfile; 4,283 of 4,283 with the coverage gate (99.66% lines;
   probe-tx.ts 98.57%, its uncovered lines exactly the three backstops R10 calls unreachable: a second signer, more
   than 64 keys, more than 1,232 bytes); the root pytest, ruff, mypy and the guard-hook tests. Step 3f-1's (s.19.18)
   were 4,166 of 4,166 (99.68%; the new and changed venue files at 100% lines).


### 19.20 As built in step 3f-3 (2026-12-20; UNREVIEWED, to review R3)

Built as s.19.2 and s.19.4 to s.19.12 say, with the open points settled as below:
1. **Changes**: safety/probe.ts (new): `PROBE_RULES` (s.19.1's numbers, with s.19.6's F7 table as data under
   `judge`: per program, rows of code lists or code ranges, each with its class; plain frozen arrays and objects, so
   3f-4's ruleVersionOf can hash it), `UnitInterval`, `ProbeNotes`, `ProbeDeps`, `ProbeService` and `createProbe`.
   `run` reads the context once (venue, token program, maxLossBps in [0, 500], holders an array, the creator, and
   also the request's mint and pool as addresses: all 'context'), takes plannedTokens at HARD positionLamports with a
   zero overlay of its own, filters, draws lazily (Fisher-Yates with `random.unitInterval()`, one draw per candidate
   needed) and examines each draw (on-curve owner, its ATA), then for each candidate: the pre-read, the venue's stops,
   the holder's fitness, the build, the simulation and the judgement (judgeFailure for F1 to F7, judgeSuccess for S1
   to S9 with the event and the quote of s.19.7). The result goes through checkResult and both it and the summary
   through assertNoAddress; any throw is `internal` {why: 'probe-throw'}. The self-test state is per venue in the
   service's closure. safety/vet.ts: ProbeContext gains `tokenProgram` (facts.program) and `maxLossBps`
   (tunables.safety.maxProbeLossBps of the vet's one snapshot), filled at stage G (P72). Runtime imports: 13 of A12's
   14 (core/solana.ts for types only). Nothing calls createProbe in production yet: 3f-4 wires it.
2. **Main-session choices where s.19 and the tests leave it open** (the test-engineer's readings R1 to R30, in the
   headers of the new test files, all accepted):
   - Examination failures are counted as unfit whys `off-curve` and `not-ata`; a probe that ends with no pre-read
     after examination failures is `probe-no-holder` {why: 'unfit'} (s.19.2 step 5 and s.19.14), 'none' only for an
     empty cheap filter (R2).
   - The rent error is {why: 'rent'}, no `read` (R6); a rent that is not a u64 bigint is unknown.
   - A build refusal ({why: 'build', refused}) and a venue-disabled reject ({why}) carry no attempts or tried
     (s.19.9's rows, R7); every other reject carries both. A token honeypot is {why: 'token', code} (F7's row), a hook
     {why: 'hook'}.
   - The event's `at`: 'frame', 'payload', 'decode', 'bind', 'reserves' (R16 pins the first and the last).
   - moveBps on a pool (R14): Qpre on the event's pool base and pre-trade quote vault plus the pre-read Pool's own
     virtual quote (the one value of the pre-read that is not also in the event); left out of the numbers when that
     quote fails or its Q is not above 0. On a curve: the pre-read curve's virtual reserves.
   - The mayhem stop at the pre-read is not counted for the self-test (R10); a builder refusal is (P77).
   - The self-test: a counted result read at a clock that is not a finite number (or throws) is not counted; a pass
     at such a reading records no pass (never green, R26). The noted flag is set before the note is called (a
     throwing note counts as made, R25). The counts, then the pass, then the venue-disabled note are applied after the
     result is final, each note in its own try/catch.
   - A pre-read entry that is not an Account reads as missing (fail closed); the WSOL-exists test looks at the raw
     entry (any non-null entry is unfit). A holder entry of the wrong shape is skipped by the cheap filter. A known
     program outside the table's list (Jupiter) is judged as 'other'.
3. **Tests first**: written by the test-engineer from s.19 without the new code (D14), checked on a throwaway
   stand-in (10 planted bugs, all caught), then deleted. Against the real code the first run had one finding, in the
   code: a local named `global` tripped the pure-code rule's bare-global check (renamed `pumpGlobal`); then all
   passed. New: tests/unit/safety/probe.test.ts (116), probe-sim.test.ts (142), probe-selftest.test.ts (41),
   probe-fixtures.ts (synthetic worlds over vet-fixtures.ts, the pre-read map, a scripted pricer that answers the
   event-basis quote only on exactly s.19.7's replaced reserves, simulations made from the transaction the probe
   sent, decoded by probe-tx-fixtures.ts, log lines through chain/decode.ts), tests/property/safety/probe.property
   .test.ts (4: C87's no-leak over specs, candidates, about 48 faults, `u` and maxLossBps; hostile deps never throw;
   the S9 loss law; the slot gap). Changed: vet-stages.test.ts (+3, P72); import-graph.test.ts (A12's entry and
   canary; A13 as a list of two edges with the named-import rule and its canaries; C60's rule in the simulate check,
   with a canary of 32 flagged shapes and 12 allowed; two A3 canary entries that were allowed, a spread of a
   ReadClient and a return typed without simulate, are flagged now: stricter). After the planted-bug run the main
   session appended 18 tests (item 4): 317 in the three unit files now.
4. **Planted bugs** (scratchpad mut-3f3.py, 144 on the real code over the three unit files): 131 caught at first.
   Of the 13 left, 2 change no answer: `lossBps` in the summary is null on every final but a pass and loss-high
   whatever the guard says, and a run with no simulation has no last result either. One was a weak mutant of mine
   (a third accepted token program 'x' no test sends): replaced by one that drops the token-program check, which
   the tests catch. The other 10 were real gaps (a second candidate or a later run hid each), closed by 18
   main-session tests appended to the three files (marked as such): the PumpSwap mayhem stop at the first pre-read,
   the wallet floor at exactly its value (and the old 650,240 constant), Jupiter named, a decode failure not
   counted, results before the last pass kept, a pass that does not clear, an infinite clock counted, a throwing note
   breaking the run, the planned kind named over the built one; plus three hostile shapes (a payer balance that is
   not a bigint, a token entry or a simulation value that is not an object), already caught by other rows, pinned
   directly. The follow-up run of those 11 (scratchpad mut-3f3b.py) caught 11 of 11.
5. **What it means today**: the probe exists and is tested; no production path calls it until 3f-4, and even then
   every production vet still rejects before stage G (`too-young`, `cost-rule`; s.19.13).
6. **Checks** (2026-12-20), all exit 0: typecheck; lockfile; 4,609 of 4,609 with the coverage gate (99.64% lines;
   probe.ts 98.99%, its uncovered lines five backstops: a read answer that is not an object, a pre-read entry that
   is an object of the wrong fields, the self-test's catch, and the two address-scan catches; vet.ts 98.31%); the
   root pytest, ruff, mypy and the guard-hook tests.

### 19.21 As built in step 3f-4 (2026-12-20; UNREVIEWED, to review R3)

Built as s.19.13 says, in app/data-plane.ts only:
1. **Changes**: SafetyWiring gains `probeClient: Pick<ReadClient, 'accounts' | 'simulate'>` (the only field whose type
   holds simulate; the narrow `client` stays the vet's and the deploy watch's, C60, C106), `random: UnitInterval` (from
   safety/probe.ts; core/rng.ts's unitInterval in production) and `notes: VenueNotes & DeployNotes & ProbeNotes`.
   createSafety reads each member once (one destructuring) and builds `createProbe({ client: probeClient, rent,
   pricer: PAPER_PRICER, random, mono, notes })`, handed to createSafetyService as `probe`. data-plane.ts no longer
   imports NOT_BUILT (it stays exported from safety/vet.ts, unchanged). ruleVersionOf's input gains PROBE_RULES (the
   judging table inside it) and EVENT_RULES: 14 constants (P79, C108). NEVER_SEEN, PAPER_PRICER and COST_KEPT_RENT stay
   wired, so every production vet still rejects before stage G (P74). Nothing calls createSafety in production yet
   (3h's engine does, C106).
2. **Main-session choices**: none beyond s.19.13; the test-engineer's readings R26 to R36 (headers of the two test
   files) are all accepted, among them: each wiring member but `tunables` read exactly once (R29, the file's "each read
   once" made a test); the service's deps an inline literal of exactly VetDeps' members (stricter than 3e-3's pin);
   C108 shown by behaviour (R31: a second copy of data-plane.ts loaded through `registerHooks` over a changed rules
   file, in memory only; a PROBE_RULES number, a judging code, a judging class and EVENT_RULES' maxStringBytes each
   move the version, a probe.ts constant outside PROBE_RULES does not; the test names the text it edits and fails if
   that text is reformatted); P74 over 8 worlds through createSafety with a recording probeClient that receives no
   call, `random` never drawn, no probe note (R32).
3. **Tests first**: written by the test-engineer from s.19.13 and s.19.17 without the new code (D14), checked on a
   throwaway stand-in (32 planted bugs and 9 follow-ups; one gap found and closed in its own tests: stage D's stop
   is now asserted, since a TransferFeeConfig coin is also stopped later by the cost rule), then the stand-in was
   removed. On HEAD exactly the 10 tests that need the change failed; against the real change all passed on the first
   run. tests/unit/app/data-plane.test.ts 25 to 34 (source pins for createProbe's deps, the two clients and
   SafetyWiring's member types; four C108 behaviour tests; P74; reads once; three existing pins rewritten to the new
   truth, one strengthened, none loosened). tests/unit/app/safety-entry.test.ts 3 to 8 (C95: the real createProbe with
   the production pricer and a fake probeClient answering from 3f's synthetic fixtures, a pass with lossBps 12 checked
   against the paper model's quote on the vet's read, on a curve and a pool with each token program, entryVerdictOf a
   SafetyVerdict and the entry step at T1 with a plan; a TransferFeeConfig coin rejects at 'extensions' with no probe
   call). The C60 rule already runs over all of src/ and passes (R33); no architecture change.
4. **Planted bugs** (scratchpad mut-3f4.py, on the real code): 19 of 19 caught (NOT_BUILT kept, the narrow client to
   the probe, probeClient to the vet or the deploy watch, PROBE_RULES, EVENT_RULES or the judging table left out of the
   version, a stub pricer, random, rent or notes for the probe, a member read twice, each of the three wiring types
   wrong, canonical not walking arrays, a first-seen source or kept rent 0 wired, two probes built).
5. **What it means today**: the probe is wired; production still refuses every coin before it, on purpose ('too-young'
   until 3g's first-seen source, 'cost-rule' until C93's kept rent).
6. **Checks** (2026-12-20), all exit 0: typecheck; lockfile; 4,623 of 4,623 with the coverage gate (99.65% lines;
   data-plane.ts 100% lines); the root pytest, ruff, mypy and the guard-hook tests.

### 19.22 C102 as run (2026-12-20; the live gate with our own code)

The researcher ran the built `createProbe(...).run` (HEAD 33961ae) live, read-only, through the production read client
and `calls.simulate`'s config (docs/research/phase3f-probe.md s.10, VERIFIED_FACTS s.18's C102 addendum; 142 paced
requests, nothing signed or sent, no address written). **7 simulated probes on 6 coins, all `pass`, lossBps 0 against
the bound 100, every s.19.7 and s.19.8 binding holding**: `sell_v3` on 3 curves (Token-2022, and an SPL Token coin, the
first live `sell_v3` on one), `sell_v2` on a cashback curve (twice, 2.5 h apart; the 30 bps cashback reached the
seller's accumulator exactly), the 24-account PumpSwap sell on 2 pools. The cashback pool (26 accounts) was not
reached: no candidate in 3 pools, so U40 stays open (P81 holds: a wrong order can only fail). Nothing differed in the
builder, the judging order, the event decoders, the quote basis or the proceeds formula.

Differences, for review R3 (the C102 row: any difference is a design review before R3 closes 3f); none changes a
verdict:
1. **Code, reporting only**: on a cashback curve, a probe that ends before any pre-read reports `instruction:
   'sell-v3'` (the cashback flag is known only from the pre-read; s.19.2 step 7 says the venue's planned kind). 4 of 4
   such runs. 3h's counts by instruction would be wrong. Recommendation: `instruction: null` when no pre-read was read
   (the type allows it), with a test; or pass the vet's curve flag in the context.
2. **As built (3f-3 R14), never judged**: on a pool, moveBps shows only the virtual quote's drift, never a trade (the
   pool pre-read holds no vaults), so C103's "how far state moves" reads near 0 on pools. Recommendation: document
   moveBps as meaningful on curves only until 3h decides whether the pool pre-read gains the two vaults.
3. **Fail closed, but costly**: 8 of 14 coins ended `probe-no-holder {why: 'none'}` (1 of 4 normal curves, 4 of 5
   cashback curves, 3 of 3 cashback pools): nobody outside the top 10 held the planned sale (HARD positionLamports'
   tokens). Every coin with a candidate passed. Not loosened (C107); 3h's soak measures the rate.
4. **By design (s.19.9)**: a pass carries no unfit counts, so why an earlier candidate was unfit is not kept.
Side findings (UNVERIFIED causes): active non-mayhem cashback curves grew to at least 7,612 (6,828 on 12-16); 17,288
cashback pools exist, none of 100 sampled held 50 SOL. Still UNVERIFIED: every s.19.6 failure row live through our
code (no simulation failed), a pass while the state moved, each unfit reason live, an existing WSOL ATA, a sell that
creates the accumulator, a negative virtual quote, mayhem coins, U40.

### 19.23 Review R3 and its fix round (2026-12-20)

R3 (fresh risk-guardian and security-auditor over c287145^..bab42f5 with the 3e and 3f designs, C102 and ed114ae's
fix round, s.17.13): both **APPROVED WITH FINDINGS**, nothing blocking, nothing HIGH or MEDIUM (REVIEWS.md, the two R3
rows). Fixed in this round (tests first by the test-engineer, D14; the code after):
1. **Risk 1 (LOW, C102 difference 1)**: safety/probe.ts's summary named `sell-v3` on a cashback curve that ended
   before any pre-read. Now RunState has `kindKnown` (true from the start on PumpSwap, set when a pre-read's curve is
   decoded); `instruction` = the built kind, else the known kind, else null. s.19.2 step 7 amended.
2. **Security 2 (NOTE)**: venues/bytes.ts accountBytes now asks `ArrayBuffer.isView(data)` before `instanceof`, inside
   the try: a Proxy (or an object made from Uint8Array.prototype) whose traps supply their own iterator or length is
   refused instead of copied from what it showed; a real Uint8Array, a subclass and a Buffer view are still copied.
3. **Risk 2 (LOW)**: P61's "pinned over random caps" is now true: a fast-check property (600 runs) over random caps
   that reserveCapsInEffect accepts checks newPositionP95ExitCost = positionExitBudget(caps), and null where the budget
   leaves the u64 range.
4. **Risk note 6**: a test links PROBE_RULES.maxLossBpsHard to TUNABLE_BOUNDS.safety.maxProbeLossBps[1].
5. **Security 1 (LOW)**: the C60 rule (tests/architecture/import-graph.test.ts) now also flags a simulate-holding value
   at a position with no expected type (an unannotated object, array, tuple, spread, closure, function or class
   field), except an unannotated variable's initializer, a member's receiver and the operand of a test, and a value
   passed through a generic parameter unless the call's result still holds simulate (Map, Set, Promise.resolve, a
   generic class or function, push): 17 new flagged canaries (2 of them already flagged before), allowed controls
   mirroring data-plane.ts's wiring and probe.ts's use; the 32 flagged and 12 allowed canaries and the run over src/
   still pass. Left open (R34): a container with a written-out type (`const a: ReadClient[] = [client]`) widened later.
6. **Docs**: RISK_POLICY s.3a's worked reserve corrected (risk note 3: 27,040,000 at N = 4, the 2 x p95 term with a new
   position at the full budget, the helper rent 754,475; stricter than the old text, no limit changed); s.19.7's
   moveBps marked meaningful on curves only (C102 difference 2); s.19.8's lossBps text corrected (risk note 4).
Tests: probe.test.ts 118 to 307 (the early endings in 7 worlds, R31 to R33; one build-refusal test strengthened; R8
narrowed), probe.property.test.ts 4 to 5, bytes.test.ts 35 to 56 (six refused shapes, never a throw, the real copies,
nine decoders refusing proxied bytes), data-plane.test.ts 34 to 35 (R37), import-graph.test.ts 82 to 83 (R34 to R36). On
HEAD exactly the 81 tests of items 1 and 2 failed; all passed on the first run with the fixes. Planted bugs on the real
fixes (scratchpad mut-r3fix.py): 8 of 8; the test-engineer's stand-in runs 8 of 8 and 8 of 8 (one gap of its own
closed: the check outside the try), the rule change's C1 to C7 caught (C8 changes no answer).
**Carried, not fixed now** (each with its step): risk note 4 (clamp the reported lossBps and moveBps, 3h, C103); risk
note 5 (the pool quote's payout cap on the event's poolQuoteBefore instead of the vet's reserve: optional, a false
reject only); risk note 7 (C93, Phase 4: count kept rent for both accumulators on a curve entry until a sell creating
PumpSwap's accumulator is verified); risk note 8 (C99, Phase 4: T1 checks verdict mint = signal mint); risk note 9 (C91,
3h: VENUE_CHANGED checked inside T1's blocks); risk note 10 and C102 difference 4 (3h: unfit counts outside the
CheckResult); C102 difference 3 (3h's soak measures the no-holder rate; the owner hears it before Phase 4); security
note 3 (C106, 3h: SafetyWiring.random is core/rng.ts's crypto unitInterval, the vet's client a runtime view without
simulate, both pinned when app/engine.ts calls createSafety; and, from the confirmation, the stricter C60 rule refuses
`Object.freeze({ ..., probeClient })` even under an annotated variable, since Readonly<...> hides simulate: 3h passes
the typed literal directly or freezes a variable of the wiring type, and annotates any function returning the client;
the rule stays strict); security note 5 (shorten protocol keys in future notes).
Checks (2026-12-20), all exit 0: typecheck; lockfile; 4,836 of 4,836 with the coverage gate (99.66% lines; probe.ts
99.40%, bytes.ts 98.31%, only backstops uncovered); the root pytest, ruff, mypy and the guard-hook tests. Both
reviewers CONFIRMED the round (REVIEWS.md; the risk-guardian's own planted bugs 4 of 4, its suite 4,836 tests; the
security-auditor's 642 of 642 on seven files). **Review R3 closed (2026-12-20).**

## 20. The 3g design detail (reviewed in R4)

Architect, 2026-12-21. Design only, no code. Facts used: VERIFIED_FACTS s.1 (FOMO's marker, signer and fee account; the
routers), s.11 (the log grammar, discriminators keyed by program, U19), s.13 (PumpSwap layouts, non-SOL quotes, C74),
s.18 with its U38 addendum (the TradeEvent offsets to `cashback` at 263 + n, the SellEvent offsets), and **s.19
(2026-12-20)** with its research note docs/research/phase3g-flow.md ([p3g]): U22 live, the 37-field TradeEvent tail,
the BuyEvent's `ix_name` at 393 and the +8 B SDK lengths, the accumulator events, multi-hop routes, the OKX router's
shared event user, DFlow's id (MEDIUM), non-SOL curve legs (39.1%), rates, audits at limit 1,000, the sandbox's
WebSocket drops (34 an hour) and the duplicate-subscription answer. Code read at HEAD 7b69221: venues/events.ts,
venues/bytes.ts, venues/programs.ts, ingest/logs.ts, core/redact.ts, core/tags.ts, core/rng.ts, core/encode.ts,
chain/ws.ts (LogsNote, StreamStats, the one global `seq`), chain/rpc.ts and chain/decode.ts (MAX_SIGNATURES 100),
chain/limits.ts (getSignaturesForAddress 3 / 2 / 0, 256 KiB), execution/paper-model.ts (overlayOf), app/data-plane.ts
(createSafety, NEVER_SEEN, SafetyWiring), safety/vet.ts (FirstSeen, ageCheck), tests/architecture/import-graph.test.ts
(ALLOWED, PURE, RESTRICTED_FILES, A12, A13, the C60 rule) and fixture-scan.test.ts (A6, A8). Where this section and
s.3, s.5.1 to s.5.4, s.5.9, s.8, s.9 or s.10 differ, this section wins.

**Decisions taken by the main session, applied here** (not re-opened):
1. DFlow's `DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH` and the OKX-labelled router
   `proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u` are accepted **as labels only**, each MEDIUM (VERIFIED_FACTS s.19): they
   name a trade's router for reporting and for the no-user rule, and never touch money. They live in their own file,
   venues/labels.ts, which only the log parser may import (s.20.1, A4). The id-independent backstop is decided in
   s.20.5 (adopted in one form, rejected in another).
2. Window completeness under frequent drops: (a) the drop rate measured on the VPS (Phase 7 soak, or a run from the
   owner's PC) is a condition before FOMO_SIGNAL can let crowd flow enter, enforced in code by a signal reason
   (s.20.10, C110); (b) the fallback is designed and built now: a window with only loss gaps counts as complete when
   the stream audit's cross-generation coverage over it is at least 95% (s.20.9). Research item 8 is applied: a
   new-generation gap starts 15 s before the last moment the old connection was seen live (s.20.3).

Flagged for the reviewers, not decided quietly: **P82** (rule (b) is looser than s.5.1's "no gap at all", by the
main session's decision), **P89** (the on-curve backstop drops the user tag of a PDA trader), **P97** (the marker page
at limit 1,000 needs a chain/ bound raised: the owner question in s.20.18). Every other choice is equal to s.5.1 to
s.5.4 or stricter, and is marked so.

What 3g builds, in one paragraph: the pure readers of FOMO's stream, from a drained note to a crowd-flow snapshot,
with no timer, no network call and no storage. `ingest/notes.ts` takes each drain of the stream (notes and stats),
judges every note in its own try/catch (slot, dedupe), parses it, and hands it to `fomo/trades.ts`, which decodes the
pump.fun and PumpSwap trade events (new flow decoders in `venues/events.ts`) into legs with completeness flags, a
router and per-boot tags. `ingest/gaps.ts` keeps the gap ledger and a slot ring. `fomo/flow.ts` adds legs into 1, 5
and 15 minute windows with sybil metrics, and judges each window complete by the strict rule and by rule (b), with
`fomo/audit.ts`'s stream audit. `fomo/anchors.ts` holds anchor rates, learned baselines and the FOMO_SIGNAL rule.
`fomo/first-seen.ts` is the stream's first-seen source for the vet's age check, and `app/data-plane.ts` wires it into
createSafety. `app/tags.ts` is the one Tagger. **Honest status after 3g:** production vets stop rejecting at
'too-young' for coins the stream has seen for 3 minutes, and now reject one stage later, at 'cost-rule' (C93's kept
rent is still null), so the probe still makes no call in production (P74 holds; s.20.11). Nothing runs the readers
until 3h wires the marker subscription, the 250 ms tick, the P3 reads and the breakers; nothing is stored until 3i.

### 20.1 Interfaces

Every returned object is frozen; every field `readonly` (left out for width). No export throws on an input the types
allow, except where a TypeError is named (a construction-time refusal). Amounts are bigint base units; bps, counts,
slots in arithmetic and monotonic times are numbers. No type below that leaves process memory holds another person's
address or a signature (D13): those exist only as `Address` values inside one call, or as `Tag`s that expire (s.20.12).

```ts
// ---- venues/labels.ts (new; 3g-1). RESTRICTED (A4): ingest/logs.ts only. Runtime imports: core/solana.ts. Pure.
// Labels, never money: they name a frame for reporting and the no-user rule; no builder, quote or check uses them.
export const ROUTER_LABELS = Object.freeze({
  dflow: address('DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH'),      // MEDIUM (VERIFIED_FACTS s.19): its own
                                                                      // on-chain IDL, Helius and Bitquery; DFlow's docs unread
  'okx-router': address('proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u'), // MEDIUM: its on-chain IDL's name only
});
export type RouterLabel = keyof typeof ROUTER_LABELS;

// ---- ingest/logs.ts (3b code, 3g-1): the frame names gain the two labels; nothing else changes
// type FrameProgram = KnownProgram | RouterLabel | 'other'
// Frame gains   parent: number | null   // index in `frames` of the frame that invoked it; null at depth 1

// ---- venues/events.ts (3f-1 code; 3g-1 adds the flow decoders; the two sell decoders and EVENT_RULES unchanged)
export const FLOW_EVENT_RULES = Object.freeze({
  tradeEvent: 'bddb7fd34ee661ee', buyEvent: '67f4521f2cf57777', sellEvent: '3e2f370aa503dc2a',
  maxStringBytes: 64, maxShareholders: 16,
  knownPump: KNOWN_PUMP_EVENTS,          // the 32 names and discriminators of pump.json's `events` at e244b35 (C109)
  knownPumpSwap: KNOWN_PUMPSWAP_EVENTS,  // the 27 of pump_amm.json's `events` (C109)
  sizeIncompleteWith: ['CompleteEvent', 'PostCompleteBuyEvent'] });  // s.20.5 rule L6
// Not in ruleVersionOf: no safety check reads it (EVENT_RULES, which the probe reads, stays as it is).
interface CurveTradeLeg { mint: Address; user: Address; isBuy: boolean; tokens: TokenUnits; solAmount: Lamports;
  quoteMint: Address | null /* zero key = SOL */; quoteAmount: bigint; fee: Lamports; creatorFee: Lamports;
  multiHop: boolean /* ix_name is exactly "multi_hop_swap" */; newer: boolean; bytes: number }
interface SwapBuyLeg { pool: Address; user: Address; baseOut: TokenUnits; quoteIn: bigint; multiHop: boolean;
  newer: boolean; bytes: number }
interface SwapSellLeg { pool: Address; user: Address; baseIn: TokenUnits; quoteOut: bigint; newer: boolean; bytes: number }
type EventClass =
  | { kind: 'trade'; leg: EventParse<CurveTradeLeg | SwapBuyLeg | SwapSellLeg> }  // a trade discriminator; it may fail
  | { kind: 'known'; name: string }       // a listed non-trade event: counted, never decoded
  | { kind: 'unknown' };                  // outside the venue's list: DECODE and VENUE_CHANGED (b)
function classifyEvent(program: 'pump' | 'pumpswap', payload: Uint8Array): EventClass;  // keyed by (program, disc)
function decodeCurveTradeLeg(payload: Uint8Array): EventParse<CurveTradeLeg>;
function decodeSwapBuyLeg(payload: Uint8Array): EventParse<SwapBuyLeg>;
function decodeSwapSellLeg(payload: Uint8Array): EventParse<SwapSellLeg>;

// ---- fomo/addresses.ts (new; 3g-2). RESTRICTED (A4, exists): fomo/, ingest/, app/. The three literals (A8).
export const FOMO = Object.freeze({ marker: address('...'), signer: address('...'), feeAccount: address('...') });
                                                     // VERIFIED_FACTS s.1 rows 1 to 3 (FOMO's infrastructure)
export const STREAM_LOGS: readonly Address[] = Object.freeze([FOMO.marker]);  // C35: 3g sets it, 3h subscribes it

// ---- app/tags.ts (new; 3g-2). RESTRICTED (A4, exists): app/engine.ts and cli/. Runtime: node:crypto createHmac,
// core/rng.ts. The only implementation of core/tags.ts's Tagger.
function createTagger(key: Uint8Array): Tagger;  // TypeError unless 32 bytes, not all zero; the key is copied
function bootTagger(): Tagger;                   // createTagger(core/rng.ts newBootKey()), once per process
// tag(d, b) = base64url(first 16 bytes of HMAC-SHA256(key, utf8(d) || 0x00 || b)): 22 characters, no padding.
// A domain other than 'user' | 'sig' | 'creator', or b not a Uint8Array of 1 to 64 bytes: TypeError (the note's
// try/catch turns it into note-unreadable).
// core/rng.ts gains newBootKey(): Uint8Array   // 32 bytes through the same draw and filter as newApprovalKey

// ---- fomo/first-seen.ts (new; 3g-2). Runtime imports: none (types only). Pure apart from its injected clock.
export const FIRST_SEEN_RULES = Object.freeze({ maxMints: 20_000 });
export class FirstSeenBook {                     // an ES private field makes the type nominal: no literal fits it
  constructor(mono: MonoClock);
  see(mint: Address): void;                      // stamps mono.nowMs() the first time; later calls only refresh recency
  firstSeenMono(mint: Address): number | null;   // safety/vet.ts's FirstSeen, structurally
  size(): number;
  static isBook(x: unknown): x is FirstSeenBook; // `#seen in x`, never a throw
}

// ---- fomo/trades.ts (new; 3g-3). Pure; tags through the injected Tagger.
type Router = RouterLabel | 'jupiter-v6' | 'direct' | 'other';
type NoUser = 'router' | 'pda';                   // s.20.5 rules L4 and L5
interface FomoLeg { venue: 'pump-curve' | 'pumpswap'; side: 'buy' | 'sell'; mint: Address | null;
  pool: Address | null;                           // PumpSwap only: the mint comes from the pool cache (s.20.7)
  userTag: Tag | null; noUser: NoUser | null; tokens: TokenUnits | null;
  lamports: Lamports | null;                      // a SOL curve leg's solAmount; null on every other leg (R23, R24)
  quoteAmount: bigint | null;                     // in the quote token: a non-SOL curve leg's amount, a pool buy's quoteIn, a
                                                  // pool sell's quoteOut (the reader moves it to lamports once the quote is WSOL)
  quote: 'sol' | 'other' | 'pending';             // a pool leg is 'pending' until its pool's quote mint is known
  hop: 'single' | 'multi'; zeroFee: boolean; sizeComplete: boolean; newer: boolean }
interface FomoTrade { sigTag: Tag; slot: Slot; monoMs: number; late: boolean; failed: boolean;
  family: 'pump' | 'other' | 'unknown'; router: Router; truncated: boolean; legs: readonly FomoLeg[];
  undecodedLegs: number;                          // trade discriminators in venue frames that did not decode
  venue: { unknown: { pump: number; pumpswap: number }; newer: { pump: number; pumpswap: number }; known: number };
  decode: { legs: number; decoded: number } }     // DECODE's numerator and denominator for this note (s.20.10)
function tradeOf(note: NoteMeta, parsed: ParsedLogs, tagger: Tagger): FomoTrade;
interface NoteMeta { slot: Slot; monoMs: number; late: boolean; failed: boolean; signatureBytes: Uint8Array }

// ---- ingest/gaps.ts (new; 3g-4). Pure.
type GapCode = 'seq-jump' | 'new-round' | 'new-generation' | 'shed' | 'malformed' | 'late-id' | 'queue-dropped'
  | 'oversize' | 'logs-missing' | 'stream-down' | 'note-unreadable' | 'stale-note' | 'ahead-note' | 'note-broken'
  | 'note-truncated' | 'dedupe-overflow' | 'pool-unresolved' | 'mint-evicted';   // (s.20) four new codes
const HARD_GAPS: readonly GapCode[] = ['dedupe-overflow', 'pool-unresolved', 'mint-evicted'];   // never excused (s.20.9)
interface GapEvent { code: GapCode; fromMono: number; toMono: number | null /* open */; count: number;
  fromSlot: Slot | null; toSlot: Slot | null;     // from the slot ring; null: unknown (never excused)
  mint: Address | null }                          // mint-evicted only; in memory only
interface SlotRing { watermarkAt(monoMs: number): Slot | null }   // null before the ring's first drain or past 20 min,
                                                                  // or when that drain's tip was unknown (P103)
interface GapLedger { observe(d: DrainView): readonly GapEvent[];
  note(n: NoteSeq, monoMs: number): { keep: boolean; events: readonly GapEvent[] };   // keep false: drop the note
  point(code: GapCode, count: number, fromMono: number, toMono: number, slot?: Slot): GapEvent;   // slot: P104
  open(): readonly GapEvent[]; ring(): SlotRing }
interface DrainView { monoMs: number; stats: StreamStats; asked: number; watermark: Slot | null /* the drain's tip, P103 */;
  named?: Slot | null /* the highest slot any note of the drain names, dropped ones too, P120 */ }
interface NoteSeq { seq: number; round: number; generation: number }
const GAP_RULES = Object.freeze({ preCloseMs: 15_000, ringMs: 1_200_000, ringMax: 6_000, padSlots: 150 });
function createGapLedger(): GapLedger;

// ---- ingest/notes.ts (new; 3g-4). Pure; every dependency injected.
const NOTE_RULES = Object.freeze({ maxPerDrain: 500, aheadSlots: 150, staleSlots: 150, lateSlots: 10,
  dedupeMax: 20_000, dedupeTtlMs: 900_000, poolCacheMax: 1_024, poolBatchMax: 100, pendingMaxMs: 60_000,
  pendingMax: 5_000 /* P109 */ });
interface IngestDeps { tagger: Tagger; firstSeen: Pick<FirstSeenBook, 'see'>; flow: FlowSink }   // fomo/flow.ts
interface Ingest {
  tick(i: { notes: readonly LogsNote[]; stats: StreamStats; asked: number; feedSlot: Slot | null; monoMs: number })
    : IngestCounts;                               // numbers only (3h's health inputs)
  pendingPools(): readonly Address[];             // at most 100, oldest first: 3h's P3 'crowdflow' read
  learnPools(answer: readonly { pool: Address; owner: Address | null; data: Uint8Array | null }[] | 'failed',
    monoMs: number): IngestCounts;
  oldestPendingMono(): number | null;            // the longest waiting leg's receive time (P108)
  delivered(t: Tag): 'counted' | 'uncounted' | null;   // the audit's lookup, cross-generation
  ledger(): GapLedger }
function createIngest(d: IngestDeps): Ingest;
interface IngestCounts { notes: number; accepted: number; duplicates: number; ahead: number; stale: number; late: number;
  unreadable: number; broken: number; truncated: number; failed: number; failedWithEvents: number; markerNotes: number;
  family: Record<'pump' | 'other' | 'unknown', number>; router: Record<Router, number>;
  legs: { total: number; multi: number; zeroFee: number; noUserRouter: number; noUserPda: number; nonSol: number;
    pending: number; resolved: number; unresolved: number; sizeIncomplete: number };
  decode: { legs: number; decoded: number }; venue: FomoTrade['venue']; oddData: number }

// ---- fomo/audit.ts (new; 3g-5). Pure.
const AUDIT_RULES = Object.freeze({ markerLimit: 1_000, tailSlots: 10, minExpected: 50, keepMs: 1_200_000,
  degradedBps: 9_500, lowBps: 8_000 });
interface AuditSegment { monoMs: number; lowerSlot: Slot; upperSlot: Slot; holeBefore: boolean;
  entries: readonly { slot: Slot; seen: boolean }[] }   // numbers only: no tag, no signature
interface StreamAudit { monoMs: number; fromSlot: Slot | null; toSlot: Slot | null; expected: number; seen: number;
  coverageBps: Bps | null; skipped: 'feed-unknown' | 'page-short' | 'stream-down' | 'unread' | null }
function auditOf(i: { page: readonly SigEntry[] | null /* null: the P3 read failed or was shed */;
  feedSlot: Slot | null; streamLive: boolean; previousUpper: Slot | null; monoMs: number },
  d: { tagger: Tagger; delivered(t: Tag): 'counted' | 'uncounted' | null }): { audit: StreamAudit; segment: AuditSegment | null };
const COMPLETENESS_RULES = Object.freeze({ minAuditedEntries: 100, coverageBps: 9_500 });
type CompletenessWhy = 'gap-free' | 'audited' | 'pending' | 'hard-gap' | 'open-gap' | 'slot-unknown' | 'unaudited'
  | 'too-few' | 'coverage-low';
function windowCompleteness(w: { fromMono: number; toMono: number; mint: Address }, gaps: readonly GapEvent[],
  pending: boolean, ring: SlotRing, segments: readonly AuditSegment[])
  : { complete: boolean; gapFree: boolean; coverageBps: Bps | null; why: CompletenessWhy };
const NEVER_EXCUSED: readonly GapCode[];   // equal to ingest/gaps.ts HARD_GAPS (a test): no run-time edge to ingest/ (A12)
function touches(g: GapEvent, w: { fromMono: number; toMono: number; mint: Address }): boolean;   // the one rule for
  // "this gap touches this window": windowCompleteness and FlowWindow.gaps both use it

// ---- fomo/flow.ts (new; 3g-5). Pure.
const FLOW_RULES = Object.freeze({ settleMs: 10_000, everyMs: 5_000, maxMints: 2_000, tagTtlMs: 910_000,
  sharedLegs: 100 });
interface FlowLeg { mint: Address; monoMs: number; slot: Slot; late: boolean; venue: 'pump-curve' | 'pumpswap';
  side: 'buy' | 'sell'; userTag: Tag | null; tokens: TokenUnits; lamports: Lamports | null; quote: 'sol' | 'other' }
interface FlowWindow { minutes: 1 | 5 | 15; fromMono: number; toMono: number;
  complete: boolean; gapFree: boolean; why: CompletenessWhy; coverageBps: Bps | null; gaps: readonly GapCode[];
  legs: number; buys: number; sells: number; lateTrades: number;
  legsWithUser: number; noUserLegs: number; distinctBuyers: number; distinctSellers: number;   // users: legs with a tag
  solLegs: number; solLegShareBps: Bps;           // lamport metrics cover these legs only (P90)
  buyLamports: Lamports; sellLamports: Lamports; netLamports: SignedLamports; medianBuyLamports: Lamports | null;
  topBuyerShareBps: Bps | null; sameSlotBuyShareBps: Bps | null; identicalSizeShareBps: Bps | null }
interface CrowdFlowSnapshot { mint: Address; atMono: number; watermarkSlot: Slot | null; firstSeenMono: number | null;
  windows: readonly FlowWindow[]; accelerationBps: number | null;
  evidence: { fomoSignalOpen: boolean; baselineReady: boolean; auditAgeMs: number | null } }  // 3h fills `evidence`
interface FlowSink { add(l: FlowLeg): void; gap(g: GapEvent): void;
  expire(monoMs: number): void }                // every tick, P110. 3g-4 declares FlowLeg and FlowSink (types)
interface SnapshotContext { ring: SlotRing; segments: readonly AuditSegment[];
  pendingSince: number | null;                  // ingest's oldestPendingMono(), P108
  firstSeenMono: number | null; evidence: CrowdFlowSnapshot['evidence'] }   // what the book cannot know, P111
interface FlowBook extends FlowSink {
  snapshot(mint: Address, nowMono: number, c: SnapshotContext): CrowdFlowSnapshot | null;   // null: no leg held
  mints(): readonly Address[]; sharedSuspects(nowMono: number): number; tagCount(): number }
function createFlowBook(): FlowBook;
interface FlowMinuteRecord { mint: Address; atMono: number; accelerationBps: number | null;
  windows: readonly Omit<FlowWindow, 'fromMono' | 'toMono'>[] }
function minuteRecordOf(s: CrowdFlowSnapshot): FlowMinuteRecord;   // numbers and codes only: 3i's row (C112)

// ---- fomo/anchors.ts (new; 3g-6). Pure.
type Anchor = 'marker' | 'signer' | 'fee-account';
interface AnchorReading { anchor: Anchor; monoMs: number; entries: number; spanSec: number | null }  // null: unread
function anchorOf(a: Anchor, page: readonly SigEntry[] | null, monoMs: number): AnchorReading;
function ratioBps(num: AnchorReading, den: AnchorReading): Bps | null;    // rate(num) / rate(den), floor
interface HourReading { hourUtcMs: number; markerPerMin: number | null; decodeShareBps: Bps | null;
  signerRatioBps: Bps | null; feeRatioBps: Bps | null }                // numbers only: 3i stores them (C112)
interface Baselines { markerPerMin: number | null; decodeShareBps: Bps | null; signerRatioBps: Bps | null;
  feeRatioBps: Bps | null; hoursOfReadings: number; ready: boolean /* P115 */ }
const BASELINE_RULES = Object.freeze({ minLiveMs: 2_700_000, minAudits: 3, minReadings: 2, sameHourDays: 7, keep: 168 });
interface MinuteCounts { markerNotes: number; liveMs: number; decode: { legs: number; decoded: number } }
interface AuditRatios { signerRatioBps: Bps | null; feeRatioBps: Bps | null }
interface BaselineBook { minute(utcMs: number /* when the minute began */, m: MinuteCounts): void;
  audit(utcMs: number, r: AuditRatios): void; current(utcMs: number): Baselines; readings(): readonly HourReading[];
  load(r: readonly HourReading[], utcMs: number): number /* how many were refused, P116 */ }
function createBaselines(): BaselineBook;
type FomoSignalReason = 'marker-silent' | 'rate-low' | 'ratio-moved' | 'coverage-low' | 'logs-missing'
  | 'drops-unmeasured';                           // (s.20) new: decision (a), C110
const FOMO_SIGNAL_RULES = Object.freeze({ silentMs: 600_000, rateLowBps: 3_000, rateLowMs: 600_000,
  rateClearBps: 7_000, rateClearMs: 1_800_000, rateLiveBps: 7_500 /* P117 */, ratioMovedBps: 2_000,
  ratioApartMs: 600_000, auditStaleMs: 3_600_000, coverageLowBps: 8_000, coverageClearBps: 9_500,
  logsMissingMs: 30_000, dropRateMeasured: false });   // false until C110: a reviewed change, never a tunable
interface FomoSignal { open: boolean; reasons: readonly FomoSignalReason[]; degraded: boolean; since: number | null }
function createFomoSignal(): { step(i: SignalInput): FomoSignal };
interface AuditResult extends AuditRatios { stream: StreamAudit }             // P117: the ratios travel with it
interface SignalInput { monoMs: number; streamLive: boolean; markerNotes: number /* since the last step */;
  logsMissingSince: number | null; baselines: Baselines; audit: AuditResult | null /* one new audit, if any */ }

// ---- app/data-plane.ts (3f-4 code; 3g-7)
// SafetyWiring gains   firstSeen: FirstSeenBook   // the stream's book (3h's engine hands the same object to createIngest)
// createSafety: TypeError at construction unless FirstSeenBook.isBook(w.firstSeen); the book replaces NEVER_SEEN in
// the service's deps. NEVER_SEEN stays exported (tests and data-plane.test.ts's pins).
```

s.3's `VenueEvent`, `MarketEvent`, `FomoTrade`, `FomoLeg`, `GapCode`, `GapEvent`, `FlowWindow`, `CrowdFlowSnapshot`,
`AnchorReading`, `StreamAudit`, `Baselines`, `FomoSignalReason` and `FomoSignal` are superseded by the block above.
`MarketEvent` is gone: the reader calls the flow book and the first-seen book directly, which is simpler to test.

```mermaid
sequenceDiagram
  participant E as 3h loop (app/)
  participant N as ingest/notes.ts
  participant G as ingest/gaps.ts
  participant L as ingest/logs.ts
  participant T as fomo/trades.ts (venues/events.ts)
  participant B as fomo/first-seen.ts
  participant F as fomo/flow.ts (fomo/audit.ts)
  loop every 250 ms (3h)
    E->>N: tick(drainLogs(500), stats(), asked, feedSlot, now)
    N->>G: observe(stats): seq, round, generation, deltas, live, state; ring(now, watermark)
    loop each note, in its own try/catch
      N->>N: sigTag; slot judgement; dedupe (15 min, 20,000)
      N->>L: parseLogs(lines)
      N->>T: tradeOf(meta, parsed, tagger)
      T-->>N: FomoTrade: family, router, legs, counts
      N->>B: see(mint) for each resolved leg of a successful note
      N->>F: add(leg) for single-hop, fee-paying, resolved, successful legs
    end
    N->>F: gap(each new or closed GapEvent), then expire(now)
  end
  E->>N: every 5 s: pendingPools() -> P3 accounts -> learnPools(answer)
  E->>F: every 5 s: snapshot(mint, now, SnapshotContext) per mint
  E->>F: every 2 min: auditOf(marker page) -> segment kept 20 min
```

**Who may import what** (types are always free; tests/architecture/import-graph.test.ts):

| File | Runtime imports allowed (A12, new entries) | Imported at run time by (A4) |
|---|---|---|
| venues/labels.ts | core/solana.ts | ingest/logs.ts only (new RESTRICTED_FILES entry) |
| venues/events.ts | venues/bytes.ts, core/solana.ts (unchanged) | ingest/, fomo/, safety/probe.ts (as today) |
| fomo/addresses.ts | core/solana.ts | fomo/, ingest/, app/ (exists) |
| fomo/first-seen.ts | none | app/data-plane.ts, app/engine.ts (new entry) |
| fomo/trades.ts | venues/events.ts, venues/pda.ts (isOnCurve only), venues/programs.ts, core/encode.ts | ingest/notes.ts |
| fomo/audit.ts | core/encode.ts | fomo/flow.ts, app/ |
| fomo/flow.ts | fomo/audit.ts | ingest/ (types), app/ |
| fomo/anchors.ts | none | app/ |
| ingest/gaps.ts | none | ingest/notes.ts, fomo/ (types), app/ |
| ingest/notes.ts | ingest/logs.ts, ingest/gaps.ts, fomo/trades.ts, venues/pumpswap.ts, venues/programs.ts, core/encode.ts | app/ |
| app/tags.ts | node:crypto (createHmac), core/rng.ts | app/engine.ts, cli/ (exists) |

A13 is unchanged: safety/ still reaches ingest/ only by its two edges, and nothing of fomo/ (ALLOWED.safety holds no
fomo). C60: no 3g file holds a value whose type holds ReadClient's `simulate`; the 3h loop's P3 reads use a view
without it (C106 stands). The C60 rule runs over all of src/ and must still pass.

New architecture rules, each with canaries (a named, namespace, default and dynamic import and a re-export where the
rule is about imports, as A11's):
- **A1** (extended): fomo/addresses.ts, first-seen.ts, trades.ts, flow.ts, audit.ts, anchors.ts, ingest/gaps.ts,
  notes.ts and venues/labels.ts are pure (no timer, no clock of their own, no node: module, no global beyond
  ES_GLOBALS). Canaries: `Date.now()` in fomo/first-seen.ts, `setTimeout` in ingest/notes.ts, `node:crypto` in
  fomo/trades.ts, `performance` in fomo/flow.ts.
- **A4** (two entries): `venues/labels.ts` only from `ingest/logs.ts`; `fomo/first-seen.ts` only from
  `app/data-plane.ts` and `app/engine.ts`. Canaries: safety/probe-tx.ts, execution/paper-model.ts, fomo/trades.ts and
  app/x.ts importing labels.ts; ingest/notes.ts, safety/vet.ts and app/x.ts importing first-seen.ts at run time; a
  look-alike name and a case variant; a re-export from ingest/logs.ts. Allowed controls: ingest/logs.ts, app/engine.ts,
  app/data-plane.ts, and `import type` anywhere.
- **A8** (extended, fixture-scan.test.ts): the two router ids appear only in src/venues/labels.ts (ONLY_IN), and A6's
  allowlist gains both, each with its reason ("a router label, MEDIUM, VERIFIED_FACTS s.19; never money"). Canary: one
  of them written in src/fomo/trades.ts.
- **A14 (new), the first-seen writer**: a call of `see` on a value whose type is FirstSeenBook (or a Pick holding
  `see`) is allowed in ingest/notes.ts only (the typed member rule A3 uses for `simulate`, with C60's erasure shapes:
  a FirstSeenBook may flow only to a position whose type also holds `see`, or to createSafety's `firstSeen`).
  Canaries: app/x.ts calling `book.see(mint)`; a `see` handed through `Object.values`, a spread, `as unknown as`; a
  destructured `const { see } = book`. Allowed controls: ingest/notes.ts's call; app/data-plane.ts reading
  `firstSeenMono`; app/engine.ts passing the book to both.
- **A15 (new), no tag written**: storage/ never imports core/tags.ts, fomo/ or ingest/ even as types (a row type that
  holds a `Tag` cannot be written down). Canaries: storage/x.ts with `import type { Tag } from '../core/tags.ts'`, and
  with `import type { FlowWindow } from '../fomo/flow.ts'`. 3i's rows take minuteRecordOf's and readings()' plain types,
  declared in storage/ itself.

### 20.2 Note intake: the try/catch, slot judgement, dedupe (C25, C28, C30)

`tick` reads its input once (each field one read), then, in this order:
1. **The ledger first**: `ledger.observe({monoMs, stats, asked, watermark})` (s.20.3), `watermark` being the drain's
   tip (P103). A throw there is a bug: the whole tick throws, its notes are dropped, and 3h maps the throw to DATA_STALE
   and the `bug` alert (s.8's last-but-three row). **P106**: the next tick that does not throw adds the dropped notes to
   its `unreadable` count (at least 1 per tick that threw) and opens a `note-unreadable` gap over (the last good drain,
   this drain] with that count. A gap already made is never lost to a throw: it goes to the flow book with the next tick.
2. **Each note in its own try/catch** (C30). A throw (a cloned or foreign line, a bad signature, a tagger refusal) is
   `note-unreadable`, a gap over (previous drain, this drain], count 1; the next note goes on. Notes never cross
   threads.
3. **The sequence**: `ledger.note({seq, round, generation}, monoMs)` (s.20.3, codes seq-jump, new-round,
   new-generation); `keep` false drops the note here (it is in no count but `notes`).
4. **The signature**: `base58Exact(signature, 64)` (else note-unreadable), `sigTag = tagger.tag('sig', bytes)`. The
   signature string is never kept past this step.
5. **Slot judgement** (s.5.1, changed by research s.5.1 "Slot judgement", P98). With F = `feedSlot` and H = the
   highest accepted note slot of this generation:
   - **ahead**: F known and slot > F + 150, or F unknown and H known and slot > H + 150: dropped, counted `ahead`,
     and a gap `ahead-note` (new: a dropped note is lost data, so it must touch completeness; s.5.1 only counted it).
     "Ahead" is judged against F alone when F is known, so accepted notes can never ratchet the bound up.
   - **stale**: slot < max(F, H) - 150 (the newer of the two, as the research asks: the feed can trail notes by up to
     60 slots after a reconnect): dropped, counted, a `stale-note` gap.
   - **late**: slot < W - 10, W the watermark (the highest accepted slot overall): accepted, `late: true`, counted in
     its windows and left out of acceleration.
   With F unknown and H unknown (the generation's first note with no feed), the note is accepted; DATA_STALE is open
   anyway (3h).
6. **Dedupe** (C25): a map sigTag -> {slot, monoMs, counted}. A tag already present: dropped, counted `duplicates`,
   no gap. Entries expire 15 minutes (900,000 ms) after their `monoMs` (D13, P94) and the map holds at most 20,000
   (oldest `monoMs` evicted first). An eviction by the size bound of an entry whose slot is F - 150 or above (F unknown:
   W - 150; R123: a note at exactly F - 150 is not stale, so a copy of it would be accepted again) is a `dedupe-overflow` gap (hard, s.20.9: a duplicate could then be counted twice, which coverage
   cannot see). Live: no note came twice across 36 generations and a duplicate subscription returns the same id (VERIFIED_FACTS s.19),
   so the map's work is cross-generation insurance and Phase 4's second subscription.
7. **Parse**: `parseLogs(note.logs)` (the only reader of log text, A2). Log text is never compared outside it (C28:
   dedupe is by sigTag, never by lines).
8. **Trade**: `tradeOf({slot, monoMs, late, failed: err !== null, signatureBytes}, parsed, tagger)` (s.20.4 to s.20.6).
9. **Counted**: the dedupe entry's `counted` is true only when the note was parsed, not broken, not truncated and
   step 8 returned. A broken note adds a `note-broken` gap, a truncated one a `note-truncated` gap (both new, P84).
   Because "seen" in the audit means "counted" (s.20.10), every note the reader received but could not fully use is
   measured by the audit as missing, so these gaps are excusable under rule (b) exactly as notes that never arrived.
10. **Legs out** (s.20.5): for a successful note only, each leg with a resolved mint calls `firstSeen.see(mint)`; each
    single-hop, fee-paying, resolved leg goes to `flow.add`; a PumpSwap leg whose pool is not cached waits in the
    pending list (s.20.7).
11. **Gaps out**: every gap the ledger opened or closed during the tick goes to `flow.gap` once per change (a closing
    gap is sent again with its `toMono`). **P107**: closed gaps of one code over one interval go out as one event, their
    counts added (the lowest fromSlot, the highest toSlot, null if either is null), so a flood of bad notes is one event
    per drain. An open gap and its close in one tick are two events, in that order.

At most 500 notes are drained per tick (3h's drainLogs(500), STREAM_RULES' queue of 5,000): more than 500 waiting is
not a loss (they come next tick), so no gap; a full queue is counted by ws.ts and becomes `queue-dropped`.

### 20.3 The gap ledger and every gap code (C27)

**Intervals.** Every gap has [fromMono, toMono] on the injected monotonic clock. A loss seen as a stats delta or at a
note happened somewhere between two drains, so it covers (previous drain's monoMs, this drain's monoMs]; a state that
lasts (stream down, logs missing) is an open gap until the drain that sees it end. A window [from, to) is touched by a
gap when the intervals overlap (an open gap overlaps everything after its start).

**The slot ring.** At every drain the ledger records (monoMs, the drain's tip): at most 6,000 pairs, none older than
20 minutes (ringMs, against the newest drain). `watermarkAt(m)` is the tip of the last drain at or before m; null when m
is before the ring's first pair, older than 20 minutes, or that drain's tip was unknown (fail closed: such a gap or
window has no slot interval and is never excused). A gap's `fromSlot` = watermarkAt(fromMono) - 150 (at least 0) and
`toSlot` = watermarkAt(toMono) + 150 (padSlots: the slot judgement's own bound, so every note the gap could have lost
lies inside; P82's safety margin); an open gap's toSlot is null.

**The drain's tip (P103, corrected before 3g-4).** The first text recorded W, the highest accepted slot *before* the
drain's notes. After a long outage W is old: a `new-generation` gap that ended at the first new note would have got a
toSlot far below the slots it lost, and rule (b) could have excused it without auditing them. So the reader passes the
newest slot it knows of: the highest of F, W and the slots of this drain's good notes (P120); with F unknown and no
good note in the drain, null.

**Dropped notes and the tip (P120, corrected by 3g-4's tests).** The first text let every note of the drain raise the
tip, dropped ones included. That tip is also the start of the *next* gap, so one note naming a slot far ahead (a node's
mistake) would have put that gap's `fromSlot` above the slots it lost, and an audit of the wrong slots could have
excused it. A good note is one that will pass the slot judgement (s.20.2 step 5) and is no copy; only good notes raise
the tip. The other direction still holds: with the feed trailing the chain, a dropped `ahead` note is a sign that the
gap which ends here lost slots above the tip. So the reader also passes `named`, the highest slot any note of the drain
names, and a gap's `toSlot` is max(tip, named) + 150 at its end (null while the tip is null). `watermarkAt` answers the
tip alone.

**A tip that goes down (P121).** The feed's slot can go back (another node, a fork). A gap's slots then hold both ends:
`fromSlot` = min(tip at the start, tip at the end) - 150, `toSlot` = max(the same two, named) + 150. Without this the
interval would run backwards and an audit that covered none of it could pass s.20.9's coverage test.

**A lost note's own slot (P104, corrected before 3g-4).** A stale note lies below W - 150 and an ahead note above F + 150
by definition, so outside the padded interval. `point` therefore takes the note's slot when it is known (stale-note,
ahead-note, note-broken, note-truncated, note-unreadable) and widens the interval to hold it.

| Code | Source (compared with the previous drain) | Count | Interval |
|---|---|---|---|
| seq-jump | a note's `seq` > the last note's seq + 1 (ws.ts's one global counter: a number taken by a note that was then lost); a seq at or below the last: the note is dropped too | jump - 1 (the dropped note: 1) | (prev drain, this drain] |
| new-round | a note's `round` > the last note's round, same generation (a re-subscribe after a shed) | 1 | (the last note's drain, this drain] |
| new-generation | `stats().generation` > the last seen, or a note of a newer generation (item 8, P82) | 1 | [lastLive - 15,000, the first note of the new generation's drain]; open until that note. lastLive = the last drain at which the old generation was seen with state 'live' |
| shed | `stats().logs.sheds` delta > 0 | delta | (prev, this]; the time without logs is `logs-missing` |
| malformed | `stats().logs.malformed` delta, and the delta of what `dropped.malformed` holds beyond it (P119) | delta | (prev, this] |
| late-id | `stats().logs.late` delta (notes of shed ids) | delta | (prev, this] |
| queue-dropped | `stats().logs.dropped` delta | delta | (prev, this] |
| oversize | `stats().dropped.oversize` + `dropped.binary` deltas (either could have been a note) | delta | (prev, this] |
| logs-missing | state 'live' and `stats().logs.live` < asked | 1 | open from the first such drain to the first drain without it |
| stream-down | state other than 'live' | 1 | open from the first such drain to the first 'live' drain |
| note-unreadable | a throw in a note's try/catch, or a tick throw (s.20.2) | 1 per note | (prev, this] |
| stale-note | s.20.2 step 5 | 1 per note | (prev, this] |
| ahead-note (new) | s.20.2 step 5 | 1 per note | (prev, this] |
| note-broken (new) | parseLogs' `broken` | 1 | (prev, this] |
| note-truncated (new) | parseLogs' `truncated` | 1 | (prev, this] |
| note-undecoded (added by s.21.8) | a trade event that did not decode, or family 'unknown', in a good note | 1 per note | (prev, this], its slot held |
| dedupe-overflow | s.20.2 step 6 (hard) | 1 per eviction | (prev, this] |
| pool-unresolved (new) | a pending leg dropped after 60 s or on an unreadable pool (s.20.7; hard) | legs | [the leg's monoMs, this drain] |
| mint-evicted | the flow book evicts a mint (its own windows only; hard) | 1 | [now - 15 min 10 s, now] |

A counter that goes backwards (a new StreamClient, a bug) is read as a delta of 1 in its own code and 1 more in
`malformed` (fail closed; R41: `logs.malformed` going back is therefore 2); a non-finite or non-integer stat is a tick throw. `dropped.unknownSub` (a notification for an id that is not
ours) is not a gap: it is counted for health (C11). The first drain of a process has no previous: its deltas are taken
against zero only for the `stream-down` and `logs-missing` states, and the counters are just recorded.

Made exact before 3g-4 (P107):
- One event per code and drain, its count the sum: `malformed` adds 1 for each counter that went back, `oversize` adds
  the oversize and the binary delta.
- `observe` reads and checks every value before it changes anything: a number that is not a whole number from 0, a
  monoMs that is not finite or is below the last drain's, or a tip that is no slot is a TypeError, and the ledger is as
  before the call. `note` does the same with seq, round and generation (the note's try/catch then counts it).
- `new-generation`: ws.ts raises the generation at the close itself and again at the new connection, so the gap opens at
  the first drain after the close, from the last drain that saw the old generation live, minus 15,000 ms (never live:
  from the process's first drain). It closes at the first note whose generation is at least the newest the stats have
  shown; an older note still in the queue never closes it, and a second drop before any note keeps the one gap open from
  its first start. A generation that goes back is one `malformed` more and a new connection whose seq and round start
  again.
- In the first drain "previous drain" is the drain itself (a gap [this, this]).
- **P119 (a hole in the table, found by 3g-4's tests)**: a message cut off on the wire is not JSON, so the client can
  only count it in `dropped.malformed`: it cannot say it was a note, and no `seq` was taken, so neither
  `logs.malformed` nor a jump shows it. It could have been a note, so it is `malformed` too. `dropped.malformed` holds
  `logs.malformed` as well: what both hold counts once.
- What the numbers are (R40, R42, R43): `asked` and every count of the stats are checked, those no gap reads too;
  `lastSlotAtMs` is a time (null or any finite number, fractions included: `performance.now()` gives them); other fields
  rising is no gap. A client counts its notes from 1, so a first note with seq s is a jump of s - 1.
- A dropped note changes nothing and closes no gap (R44). A note of a generation the stats have not shown yet makes the
  gap and closes it (R45). A generation going back opens `new-generation` or keeps the open one, and "the newest" starts
  again at the lower number (R46). An open `logs-missing` closes at the drain where `stream-down` opens (R47).
  "lastLive" is the last drain that saw the stream live on any connection, and a gap kept open is not sent again (R48).
- `point` refuses a count under 1, times that run backwards or are not finite, and a slot that is no slot: a NaN time
  would touch no window (R49). `note` refuses a time below its drain's and any note before the first drain (R50). An
  unknown side of a gap stays null even when the lost note's own slot is known.

Why 15 s before the last live drain: the research saw the notes of the last about 5 s before a close never arrive
(a median 23 slots behind), and each drop cost about 10 s of chain time. 15 s is three times the observed loss before
the close; the reconnect itself is inside the gap anyway.

### 20.4 The family rule (C63) and the router

`tradeOf` reads `parsed.broken` **first** (C63):
1. broken: family `unknown`, no legs, router 'other'; DECODE counts it as one undecoded leg (so a venue change that
   breaks the grammar still moves DECODE).
2. else, any pump.fun or PumpSwap frame (by program id, at any depth) holding a trade discriminator (decoded or not):
   `pump`.
3. else, any discriminator in such a frame outside that venue's known list: `unknown` (counted for DECODE as one
   undecoded leg, and per venue for VENUE_CHANGED (b)).
4. else truncated: `unknown` (legs may be after the cut), one undecoded leg for DECODE.
5. else `other` (no venue frame, or only listed non-trade events such as the accumulator pair).

**Router** (research item 6): the first depth-1 frame whose program is 'dflow', 'okx-router', 'jupiter-v6', 'pump' or
'pumpswap'; the two venues give 'direct'; none gives 'other'. Live, every top level reads [ATA create], the router,
[`prepare_vault`], SPL Token, System (VERIFIED_FACTS s.19), so the plumbing before the router never wins. A broken
note's router is 'other'.

`failed` (err not null) is decided from the note, not the logs. A failed note gets its family and router computed (for
health) but no leg reaches a window or the first-seen book, and its legs are not in DECODE (research s.5.4): 120 an
hour carry events written before the failure.

### 20.5 Legs (U22)

Rules in order, per note (the decoders' offsets are s.20.6):
- **L1, one trade event = one leg** (one that does not decode: a `note-undecoded` gap, s.21.8). Legs come only from `Frame.data` payloads of frames whose program is pump.fun
  (TradeEvent) or PumpSwap (BuyEvent, SellEvent), by (program, discriminator) through `classifyEvent`. A frame is not
  a leg: a multi-hop PumpSwap frame holds 2 or 3. The `oddData` lines (DFlow's two-part line) are counted, never a
  leg. A Raydium CPMM or CLMM `40c6cde8260871e2` and a LaunchLab `bddb7fd34ee661ee` sit in other programs' frames and
  are never decoded (keyed by program).
- **L2, multi-hop.** Every leg of the note is `hop: 'multi'` when any of: a decoded TradeEvent or BuyEvent has
  `ix_name` exactly "multi_hop_swap"; a PumpSwap frame holds 2 or more trade events; a pump.fun frame has a PumpSwap
  frame among its ancestors (Frame.parent, s.20.1). `ix_name` alone would miss the 21 of 89 pool-only sell routes
  (VERIFIED_FACTS s.19). Multi legs never reach a window (C74: the middle coin's leg looks like an ordinary SOL trade);
  their mints still go to the first-seen book (the coin exists); counted `legs.multi`.
- **L3, failed notes give no legs** to windows or the first-seen book (s.20.4).
- **L4, the router no-user rule** (decision 1): every leg of a note whose router is 'okx-router' has `userTag` null,
  `noUser: 'router'`. Live, one shared account was the event user in every OKX-routed note (2,374 of 2,374).
- **L5, the on-curve backstop** (decision 1's question; P89): a leg whose event `user` is off the ed25519 curve
  (venues/pda.ts `isOnCurve` false) has `userTag` null, `noUser: 'pda'`. FOMO's users sign their trades, so their
  keys are on the curve; the OKX shared account is a PDA in every sample. This catches a shared program account
  whatever router id it comes through, so a moved or new router cannot make one account the "top buyer" of every coin.
  **Rejected**: the research's other form, "a user seen across too many legs or mints is shared": it would drop the
  tag of a real wallet that trades a lot, and hiding that wallet lowers `topBuyerShareBps` on the coin it pumps, which
  is looser. **Kept as a detector only**: `sharedSuspects(now)` counts on-curve tags with 100 or more legs in the last
  15 minutes; 3h raises an info alert asking for the labels to be re-checked (C111). No tag is changed by it.
- **L6, completing buys** (research item 3, changed; docs only, U42): when a pump.fun frame that holds a TradeEvent
  also holds a `CompleteEvent` or `PostCompleteBuyEvent` (listed non-trade events), that frame's legs have
  `sizeComplete: false`, `tokens` and `lamports` null (mint and side kept). No decoder for PostCompleteBuyEvent: its
  layout was never seen live. Such a leg reaches the first-seen book but no window (it has no size).
- **L7, non-SOL legs** (research item 12): a curve leg with a non-zero `quote_mint` has `quote: 'other'`, `lamports`
  null and `quoteAmount` set; it counts in legs, buys, sells and the distinct counts, and in no lamport metric. A
  PumpSwap leg is `quote: 'pending'`, its amount in `quoteAmount` and `lamports` null, until its pool is cached: nobody
  can read it as SOL before then (R23). When the pool's quote mint is WSOL (venues/programs.ts) the reader makes it 'sol'
  and moves the amount to `lamports`; else 'other', the amount left where it is. At most one of the two is ever set
  (R24). 39.1% of curve legs live are non-SOL.
- **L8, zero-fee curve legs** (C74): a single-hop curve leg with `fee` 0 and `creatorFee` 0 is `zeroFee: true` and
  reaches no window (the mayhem agent's form; live 2 an hour, both non-SOL). Its mint goes to the first-seen book.
  PumpSwap legs are not judged for zero fees: the SellEvent's fee offsets are not recorded (U45).
- **L9, partial legs** (research item 13): a PumpSwap leg's amounts are the venue's part, which can be only part of a
  routed trade (4 of 21 samples differed from the user's change). Windows add venue parts; nothing calls a leg "the
  user's trade size" (field names say `lamports`, the docs say "venue part").
- **L10, completeness per leg** (s.3's flags): `side` always (from the event kind or `isBuy`); `mint` for a curve
  leg, or after the pool cache for a pool leg; `size` = `sizeComplete` and tokens and (lamports or quoteAmount) set;
  `user` = a tag or a known no-user reason. DECODE's "decoded" (s.20.10) is all four with a known no-user counting as
  decoded, and a non-SOL `quoteAmount` counting as size.
- **L11, the user's tag**: `tagger.tag('user', base58Exact(user, 32))` at once; the Address is never kept past
  `tradeOf`.

### 20.6 The event decoders, byte by byte (venues/events.ts; VERIFIED_FACTS s.18 U38 and s.19)

A payload is one `Program data:` part: bytes 0..7 the discriminator, the fields from byte 8. Offsets below count
from byte 8 (as events.ts's FIELDS); integers little-endian; each decoder copies the payload once (accountBytes) and
checks every length before any read. Refusal order, as 3f-1's: not copyable 'malformed', under 8 bytes 'short',
another discriminator 'discriminator', then the lengths in order ('short'), then 'malformed' for a bound or a bool.

**decodeCurveTradeLeg** (pump.fun TradeEvent `bddb7fd34ee661ee`, 37 fields, IDL e244b35):

| Field | Offset | Read |
|---|---|---|
| mint | 0 | key |
| sol_amount | 32 | u64 |
| token_amount | 40 | u64 |
| is_buy | 48 | bool (else 'malformed') |
| user | 49 | key |
| fee | 161 | u64 |
| creator_fee | 209 | u64 |
| ix_name | 250 | u32 length n (n > 64 'malformed'), then n bytes; multiHop = the bytes equal "multi_hop_swap" |
| shareholders | 287 + n | u32 count k (k > 16 'malformed'), then 34 B each (skipped, not judged) |
| quote_mint | 291 + n + 34k | key; the zero key = SOL (null) |
| quote_amount | 323 + n + 34k | u64 |
| end of the known layout | 387 + n + 34k | payload length 8 + 387 + n + 34k = 395 + n + 34k |

Lengths: under 8 + 254 'short' (before n is read); under 8 + 291 + n (before k); under the known end 'short'. A
payload longer than the known end is decoded and `newer: true` (fields are only appended, s.5.2). Live: 2,334 events,
every one exactly 395 + n with k = 0 (`buy` 398, `sell` 399, `buy_exact_quote_in` 413, `buy_exact_sol_in` 411,
`multi_hop_swap` 409). Unlike 3f's decodeCurveTradeEvent there is no netOut check: a non-SOL leg has sol_amount 0 and
non-zero fees, which 3f's decoder refuses 910 times of 912 (VERIFIED_FACTS s.19). 3f's decoder and EVENT_RULES are
not touched (the probe's judgement stays as reviewed). **The 35-field form** (ending at `creator_fee_unclaimed`, IDL
639b87f) is shorter than the known end: 'short', undecoded, counted in DECODE. It was never seen live (15,793 notes)
and is kept only as a fixture pinning that rule (P101).

**decodeSwapBuyLeg** (PumpSwap BuyEvent `67f4521f2cf57777`): base_amount_out 8 u64, quote_amount_in 56 u64, pool 112
key, user 144 key, `ix_name` **393** (u32 n, n > 64 'malformed'; multiHop as above). Known end: the SDK layout, 41
fields, 486 + n (the IDL's 478 + n plus `quote_transfer_fee`, research item 5), payload 494 + n. Under 8 + 397 'short'
(before n), under 494 + n 'short', longer `newer`. Live: all 4,135 are exactly 494 + n (`buy_v2` 500,
`buy_exact_quote_in_v2` 515, `buy_exact_quote_in` 512, `multi_hop_swap` 508, `buy` 497), so `newer` stays false today
and the info alert stays quiet.

**decodeSwapSellLeg** (PumpSwap SellEvent `3e2f370aa503dc2a`, no string): base_amount_in 8 u64,
user_quote_amount_out 104 u64, pool 112 key, user 144 key. Known length 449 (the IDL's 441 plus one u64, as s.18):
under 449 'short', longer `newer`. A sell's `hop` comes from the note (L2), never from the event.

Which lamports a leg carries (L7): a curve SOL leg `sol_amount` (the trade's own amount, fees outside it), a pool
buy `quote_amount_in`, a pool sell `user_quote_amount_out`. These are the offsets on record; they differ from each
other by at most the venue fee (about 1.25%), which no crowd-flow metric is sensitive to (shares, medians, equality
within one venue).

**Known non-trade events** (research item 4): `classifyEvent` looks a pump.fun frame's payload up in
`knownPump` (the 32 events of pump.json at e244b35) and a PumpSwap frame's in `knownPumpSwap` (27). The trade events
are in those lists too and are routed to their decoders; every other listed event is `{kind: 'known'}`, counted
(`venue.known`), never decoded and never length-judged. Live, the accumulator events alone are 9,926 an hour, more than
the trade events. The lists are pinned by C109: each entry's discriminator equals the first 8 bytes of
sha256("event:" + name) (the Anchor rule recorded in VERIFIED_FACTS' superseded row for `40c6...`), the counts are 32
and 27, and the names are the IDLs'.

**VENUE_CHANGED (b)** (research s.5.4): only `{kind: 'unknown'}`, a discriminator outside the venue's list, counts
(`venue.unknown.pump` / `.pumpswap`). `newer` never counts for it (it counts for its own info alert), nor does a known
non-trade event, nor a trade event that failed to decode (that counts for DECODE). Live: 0 unknown in 15,036 notes. 3h
applies "five in 10 minutes" (C111).

### 20.7 The pool-to-mint cache (pending legs)

ingest/notes.ts keeps its own pool -> {baseMint, quoteMint} cache, 1,024 entries, least recently used evicted (the
research: 434 distinct keys in 25 minutes, a 256-entry LRU lost nothing; the mapping never changes). It is separate
from app/pool-reader.ts's 256-entry key cache (a different purpose).
- A PumpSwap leg whose pool is cached gets its mint and quote at once.
- Otherwise it waits in a pending list with its note's `monoMs`, `slot`, `late` and tag. `pendingPools()` gives at
  most 100 distinct pools, oldest first (live: median 1, at most 9 new pools per 5 s).
- `learnPools(answer)`: each account is decoded with venues/pumpswap.ts (owner PumpSwap, the prefix rule). A decoded
  pool fills the cache and releases its legs, each added to the flow book **at its own note's monoMs** and its mint
  to the first-seen book (stamped now, not back-dated: s.20.11). A null account, a wrong owner, a null decode or
  'newer' (a P3 read's 'newer' is only a null, C49) drops that pool's legs with one `pool-unresolved` gap (hard).
  `'failed'` (shed, denied, timed out) changes nothing: the legs stay pending.
- A pending leg older than 60 s (pendingMaxMs, twelve 5 s batches) is dropped with a `pool-unresolved` gap.
- At most 5,000 legs wait (pendingMax, P109; live about 150 in a minute if every read failed): past it the longest
  waiting are dropped as after 60 s. Each drop of one pool's legs is one `pool-unresolved` gap from its oldest leg's
  `monoMs` to now, its count the legs. Multi-hop pool legs wait too (their mint goes to the first-seen book); a pool leg
  is never zero-fee or size-incomplete (L6 and L8 are curve rules). The 60 s are judged at each tick; a release or an answer for a pool nothing waits for only fills the
  cache.
- `oldestPendingMono()` is the longest waiting leg's `monoMs` (P108): how the flow book learns that a leg is pending.
- Pending legs never count against DECODE (s.5.2) and a P3 failure never feeds a breaker (C49).
- Windows are computed 10 s behind now (settleMs, s.20.8), so a leg released by the next batch is in place before any
  window that covers it is judged; a leg still pending when its window is judged makes the snapshot incomplete
  (`why: 'pending'`) for **every** mint, since its mint is unknown.

### 20.8 Flow windows and sybil metrics (fomo/flow.ts)

- **What enters**: `add(leg)` takes single-hop, fee-paying, sized, resolved legs of successful notes (L2, L3, L6, L8);
  everything else is counted by the reader and never reaches the book. A leg carries its note's receive `monoMs`.
- **Windows**: for a mint, at `now`, the window end is E = now - 10,000 (settleMs, P85): 1, 5 and 15 minutes ending at
  E, by receive time. A decision at t uses only legs received by t (no look-ahead; the delay only makes it older). Legs
  are dropped from the book 910,000 ms (tagTtlMs) after their receive time, with their tags (s.20.12).
- **Counts** (every leg in the window): `legs`, `buys`, `sells`, `lateTrades`; `legsWithUser`, `noUserLegs`;
  `distinctBuyers` and `distinctSellers` over legs with a tag only (research item 10).
- **Lamport metrics, on SOL legs only, and the snapshot says so** (research item 12, P90): `solLegs` and
  `solLegShareBps` = floor(solLegs x 10,000 / legs) (0 legs: 0); `buyLamports`, `sellLamports`, `netLamports` over SOL
  legs; `medianBuyLamports` the lower median of SOL buys (none: null). The sybil shares, each rounded **up** (a higher
  share looks more like a sybil pump, so up is the stricter side), each null with no qualifying leg:
  - `topBuyerShareBps` = ceil(the largest single tag's SOL buy lamports x 10,000 / SOL buy lamports of legs with a
    tag). The denominator leaves out no-user legs, which makes the share larger (stricter).
  - `sameSlotBuyShareBps` = ceil(buys (all quotes) sharing their slot with another buy of this mint x 10,000 / buys).
  - `identicalSizeShareBps` = ceil(SOL buys whose lamports equal another SOL buy's x 10,000 / SOL buys).
- **Acceleration**: distinct buyers in [E - 1 min, E) x 5 x 10,000 / distinct buyers in [E - 6 min, E - 1 min),
  rounded down (a higher value invites an entry, so down is the stricter side), late legs left out; null when the
  prior count is 0 or either span is not complete by the rule of s.20.9.
- **Cap**: at most 2,000 mints (live median 331 keys in 15 minutes); the least recently traded is evicted with a
  `mint-evicted` gap for it alone.
- **sharedSuspects(now)**: on-curve tags with 100 or more legs in [now - 15 min, now) across all mints (L5's detector).
- **minuteRecordOf(snapshot)** (3i's row, C112): the mint (the record's own, allowed by the scan), the minute, and per
  window the numbers and gap codes above. No tag, no gap's mint, no slot of anyone else's trade.

### 20.9 Window completeness: the strict rule and rule (b) (decision 2)

Each window gets two answers, `gapFree` (s.5.1's strict rule) and `complete` (rule (b)), and `why`.
`windowCompleteness(w, gaps, pending, ring, segments)`, in this order:
1. A pending leg received before w.toMono and still pending: `complete` false, `gapFree` false, why 'pending'. (P108: the
   caller's `pending` = pendingSince is not null and below w.toMono; the longest waiting leg decides for all.)
2. A hard gap touching w (`dedupe-overflow`, `pool-unresolved`, or `mint-evicted` of this mint): false, false,
   'hard-gap'.
3. No gap touches w: `complete` true, `gapFree` true, why 'gap-free'. (The strict rule, unchanged.) **P105**: only when
   watermarkAt(w.fromMono) is known; else false, false, 'slot-unknown'. A window that starts before the process's first
   drain has no gap to touch and yet no data: "a restart (the ring starts empty)" below promises it is incomplete, and
   steps 1 to 5 alone did not keep that promise when the first drain already saw the stream live.
4. From here `gapFree` is false. An open gap touching w: 'open-gap'.
5. Any touching gap with a null `fromSlot` or `toSlot`, or watermarkAt(w.fromMono) or watermarkAt(w.toMono) null:
   'slot-unknown'.
6. The audited slots: the union of the segments (s.20.10) no older than 20 minutes (**P113**: w.toMono - the segment's
   monoMs is at most 1,200,000; this function has no clock). Every touching gap's interval
   [fromSlot, toSlot] (already padded by 150) must lie inside that union, with no hole between segments over it; else
   'unaudited'. An interval that runs backwards (the ledger gives none, P121) is never inside (R78). A gap in the window's last minutes, newer than the newest audit's upper slot (F - 10 at that audit),
   is never inside: such a window stays incomplete until the next audit covers it (up to about 2 minutes).
7. Coverage over the window: the window's slot range is [watermarkAt(from), watermarkAt(to)]; expected = the
   segments' entries with a slot in it, seen = those with `seen` true (counted by the reader, in any generation).
   Expected under 100 (minAuditedEntries): 'too-few'.
8. seen x 10,000 >= 9,500 x expected (integers): `complete` true, why 'audited', `coverageBps` = floor(seen x
   10,000 / expected); else 'coverage-low', `coverageBps` set.

Why this measures the right thing: every loss kind that remains (notes that never came, notes dropped as stale or
ahead, notes the reader could not parse or tag) leaves its signature unseen or uncounted, so the audit sees it; the
hard gaps are exactly the losses an audit cannot see (a double count, a leg whose mint is unknown, a mint's history
evicted). Segments carry no tag and no signature (slot and a flag only), and do not overlap (s.20.10), so no entry is
counted twice.

**How it fails closed**: no audit, a failed or shed audit, an audit older than 20 minutes, a hole between audits, a
restart (the ring starts empty), a gap still open, a slot unknown, too few entries: each gives `complete` false. Only
integers and comparisons; no rounding decides it except the final floor of the reported bps, which is reporting only.

**What it costs and what it allows** (P82, flagged): a 15-minute window with four 10 s drops (about 4% lost) counts as
complete; a 1-minute window with one 10 s drop (about 17% lost) does not. Under the strict rule, the research's hour had
not one gap-free 15-minute window. Rule (b) is looser than s.5.1, by decision; it is limited to loss gaps, needs a
fresh audit of at least 100 entries over the window, and the strict answer travels beside it (`gapFree`), so Phase 4
can choose the strict rule if (a) shows the VPS stable (C110, C114).

**How it is tested** (3g-5's list, s.20.19): a table of windows over synthetic rings, gaps and segments flipping each
of steps 1 to 8 at its edge (9,499 and 9,500 bps; 99 and 100 entries; a gap interval one slot outside the union; a
hole of one slot; an open gap; a ring that starts one drain after the window; a segment 20 minutes and 1 ms old); and
properties: `gapFree` implies `complete`; `complete` and not `gapFree` imply coverage >= 9,500 with at least 100
expected and every gap inside the union; adding an unseen entry (once the window has its 100: at 99 seen, one unseen
more makes 100 at 9,900 bps, which is complete by step 8, R77) or a hard gap never turns incomplete into complete;
removing a gap never turns complete into incomplete; the answer is the same whatever the order of gaps and segments.

**(a), the drop-rate gate**: `FOMO_SIGNAL_RULES.dropRateMeasured` is false, so FOMO_SIGNAL is open with reason
`drops-unmeasured` (s.20.10) and crowd flow cannot enter, whatever the windows say. It becomes true only by a reviewed
change after C110's measurement is in VERIFIED_FACTS, never by a tunable or Telegram.

### 20.10 Anchors, the stream audit, baselines, FOMO_SIGNAL and DECODE

**The stream audit** (fomo/audit.ts; s.5.4 changed): every 2 minutes 3h reads the marker page with limit 1,000 (P97;
the owner's yes: D24; until 3h makes the change the call stays at 100 and the rule below works the same, with shorter
segments and more 'unaudited' windows) and calls `auditOf`:
- skipped, no segment: page null ('unread'), F unknown ('feed-unknown'), stream not live ('stream-down');
- **P112**: the segment's upper = min(F - 10 (tailSlots), the page's newest slot): a node behind the feed lists nothing
  above its own newest slot, and silence there is not "no transactions". Its lower = max(the page's oldest slot + 1,
  previousUpper + 1): a page is cut at its limit, maybe inside its oldest slot, so only the slots above it are listed
  whole. `holeBefore` is true when lower is above previousUpper + 1 (unaudited slots between) and when previousUpper is
  null. An empty page, or upper below lower: 'page-short' with no segment (expected and seen 0);
- its entries: the page entries with a slot in [lower, upper]; each signature is tagged in this call
  (`tagger.tag('sig', ...)`) and looked up with `delivered`; `seen` = 'counted'. The tag and the signature are dropped
  at once: the segment holds {slot, seen} only;
- fewer than 50 entries: 'page-short' (no coverage, but the segment is still kept for rule (b), whose own minimum is
  over the window);
- `coverageBps` = floor(seen x 10,000 / expected) of the segment. Under 9,500 is degraded; under 8,000 in two
  successful audits running is `coverage-low` (s.5.4 unchanged).
Segments older than 20 minutes are dropped. At 4.2 notes/s a 1,000 page spans about 4 minutes, so 2-minute audits
overlap and the union has no hole; at early-November rates (up to 11.6/s) a page spans under 2 minutes and holes
appear: windows touching them are 'unaudited' (fail closed).

**Anchors** (fomo/anchors.ts): the marker page above (1,000) and one page each for the signer and the fee account at
limit 100 (research: ratio noise of a few percent against the 20% rule). `anchorOf` counts the entries with a block
time; spanSec = newest minus oldest block time (null with under 2 such entries or a span of 0). `ratioBps(a, b)` =
floor((a.entries - 1) x b.spanSec x 10,000 / ((b.entries - 1) x a.spanSec)): the marker over the signer (live 85% to
90%) and the fee account over the marker (live 97% to 108%).

**Baselines** (learned, never seeded; s.5.4 unchanged in substance, made exact): `minute()` takes, per wall minute,
the accepted marker notes, how long the stream was live, and DECODE's two counts; `audit()` takes each successful
audit's two ratios. An **hour reading** is made when a UTC hour ends, only if the stream was live at least 45 of its
60 minutes: markerPerMin = floor(notes / live minutes); decodeShareBps = floor(decoded x 10,000 / legs) (legs 0:
null); the two ratios = the lower median of that hour's audit ratios (fewer than 3 audits: null). `current(utcMs)`:
per metric, the lower median of the last 7 days' readings at the same UTC hour; with none, the lower median of every
reading of the last 24 hours; `hoursOfReadings` = the readings of the last 7 days (**no baseline before 2 complete
hours**: between 2 and 3 hours after the first start; 3i's stored readings shorten it after a restart). At most 168
readings kept. Made exact while 3g-6 was drafted:
- **P115**: with under 2 readings in the last 7 days every metric is null. `ready` = every one of the four metrics has a
  baseline, not only "2 readings": two readings from three days ago at other hours count 2 and give no rate, and a
  signer page that never came gives no ratio; in both cases a rule of FOMO_SIGNAL could not open, so crowd flow waits.
  This is evidence that crowd flow reads, like the audit's age, not a breaker (C49).
- **P116**: the book has no clock. An hour ends when any call carries a time in a later hour; a minute or an audit of an
  hour already ended is ignored. `load(readings, now)` refuses, and returns how many: a value that is not whole numbers
  in range (or null) on a whole hour, an hour not over yet, one older than 7 days, and one already held. A reading the
  book makes itself must pass the same test, else none is made.

**FOMO_SIGNAL** (scope crowdflow; s.5.4's reasons, made a pure state machine; 3h maps `open` to the breaker):
- `drops-unmeasured` (new, decision (a)): open while `dropRateMeasured` is false. Never clears by itself.
- `marker-silent`: no accepted marker note for 10 minutes while the stream is live. Clears with the next note after
  30 minutes of the rate at 70% of baseline, or (no baseline) after 30 minutes with notes every 10 minutes.
- `rate-low` (only with a baseline): the marker rate over the last 10 minutes under 30% of baseline. Clears after 30
  minutes at 70% or more.
- `ratio-moved` (only with a baseline): two successful audits at least 10 minutes apart, each with a ratio more than
  20% (2,000 bps of the baseline) away. Clears on a later successful audit with both ratios within 20%, or after 60
  minutes with no successful audit (the audit-age rule of s.5.3 keeps crowd flow out meanwhile).
- `coverage-low`: as above. Clears on a successful audit at 95% or more, or after 60 minutes with no successful audit.
- `logs-missing`: `logsMissingSince` 30 s or more ago.
`degraded` = the last successful audit under 95%. `since` = when it last went from closed to open (null while closed). No
reason waits on a P3 read to clear a breaker (C49): a missing audit only ages, and crowd flow waits through
`auditAgeMs` (s.5.3).
Made exact while 3g-6 was drafted:
- **P117, what is judged**. (a) Live time: a step adds the time since the last step when the stream is live at it, else
  none. Silence is counted in live time, so a stream that is down neither opens nor clears `marker-silent`. (b) The
  10-minute rate = the notes over the live minutes of the steps in (now - 10 min, now]; it is judged only once the
  machine has run for 10 minutes and at least 75% of them were live (rateLiveBps, the 45 of 60 of an hour reading; the
  live link drops 34 times an hour, so "live throughout" would never be true). Not judged: `rate-low` keeps its answer.
  (c) An audit carries its two ratios (AuditResult), as StreamAudit has none. The three reads fail apart, so
  "successful" is per rule: for coverage, `coverageBps` is not null; for the ratios, either one ratio is away from its
  baseline (moved) or both are known and within 20% (normal). One ratio within and the other unknown says nothing: it
  neither opens, nor clears, nor counts as an audit for the 60 minutes.
- **P118, how it clears**. `marker-silent` and `rate-low` clear at the first step where the last 30 minutes were all
  good: at every step the rate was judged, the marker was not silent, and the rate was at 70% or more of the baseline
  (with no baseline: not silent). One step that is not good, or not judged, starts the 30 minutes again.
  `ratio-moved`'s two audits: the first moved one since the last normal one (or since the 60 minutes ran out), and a
  moved one 10 minutes or more after it. Two low coverages "running": skipped audits between them do not break the run.
- A step whose time is not finite or goes back, or whose note count is not a whole number, is our own bug: a TypeError
  (3h maps it to `bug`), never a silent "all is well".

**DECODE** (research s.5.4, item 12): per note, `decode.legs` = the trade legs of a successful pump-family note plus
one per successful 'unknown'-family note (C63); `decode.decoded` = legs with side, mint (or pending), size (lamports
or a non-SOL quoteAmount, `sizeComplete`) and user (a tag, or a known no-user reason: an OKX leg is not a decode
failure). Failed notes and listed non-trade events are outside it. 3h compares the share with its baseline (20 points
under for 10 minutes, s.5.4).

### 20.11 The first-seen source (P44, P74)

- `FirstSeenBook.see(mint)` is called by the reader only (A14), for each leg with a known mint in a **successful**
  note that passed slot judgement and dedupe, multi-hop, zero-fee, non-SOL, size-incomplete and OKX legs included (each
  proves the coin existed), and for each pool leg when its pool is learned. A failed note never counts: its state was
  rolled back, and a coin created in a failed transaction does not exist.
- The book stamps the time itself, from its own injected clock, the first time it sees a mint; later calls only
  refresh its place in the eviction order. No caller can hand it an earlier time, so the age it gives is never more
  than the time since the bot really first saw the coin, and the true age is never less (P91, stricter than a
  back-dated note time). A clock reading that is not a finite number at or after the last one is ignored (that mint
  stays unseen, fail closed).
- At most 20,000 mints (about 15 hours at the live rate); the least recently seen is evicted and becomes unseen
  ('too-young' again). A restart empties it, so every coin is 'too-young' for at least 3 minutes after a start (as
  s.5.5 item 6 says).
- **Wiring (3g-7)**: SafetyWiring gains `firstSeen: FirstSeenBook`; createSafety refuses, with a TypeError at
  construction, anything for which `FirstSeenBook.isBook` is false (a cast literal, a proxy, a stub), so production
  can only wire the real book (the boot fails closed). The vet's ageCheck is unchanged. 3h's engine makes one book and
  hands the same object to createSafety and createIngest (C111).
- **What it changes in production**: a coin the stream has seen for at least max(risk.tokenAgeMs, 180,000 ms) now
  passes 'age' and is rejected at 'cost-rule' (`kept-rent-unknown`, C93), still before the probe: **P74 holds**, the
  wired probe makes no call in production until C93 (Phase 4). 3f-4's P74 test is extended: with the real book having
  seen every fixture mint long enough, every production vet rejects at 'cost-rule' and `simulate` is never called;
  with an empty book, at 'age'.

### 20.12 Tags and D13 (s.5.9, C61)

- `createTagger(key)`: HMAC-SHA256 under a 32-byte key, domain-separated ('user', 'sig', 'creator', each followed by
  a 0x00 byte), the first 16 bytes as base64url, 22 characters: passes T1's `isIdText`, and is never address-like (22
  characters, under the scan's 32). `bootTagger()` draws the key from core/rng.ts once per process; the key is never
  stored, logged, returned or sent, and nothing exports it. **Tags differ across boot keys** (a new process, new tags)
  and are equal under one key for the same domain and bytes.
- **Tags expire**: user tags leave with their legs 910,000 ms (15 minutes plus the 10 s settle, P85) after receipt;
  sig tags leave the dedupe map 900,000 ms after receipt; audit segments hold no tag; the shared-account detector reads
  the book's legs. After 15 minutes and 10 s with no new note, `tagCount()` is 0 (tested). **P110**: the book has no
  clock, so the reader calls `expire(now)` at the end of every tick, notes or none. **P114**: at exactly 910,000 ms a leg
  is still held (it is the first leg of the 15-minute window that ends 10 s before now); 1 ms later it is gone.
- **No third-party address or signature ever leaves process memory**: user, mint, pool and signature values exist
  only inside `tick`, `tradeOf` and `auditOf` (and as the book's own mint keys, which 3i may write only as a record's
  own allowed mint). IngestCounts, FlowWindow, minuteRecordOf, StreamAudit, AuditSegment, HourReading, FomoSignal and
  every 3g number handed to 3h hold numbers, codes and program-name labels only. Decoder refusals carry a why, never
  bytes.
- **C61's property test (3g-7)**: over random notes built by the fixture helpers (random synthetic users, mints, pools,
  signatures and payload bytes, every router, failed, truncated, broken, multi-hop and non-SOL shapes), every object
  3g hands on for writing or alerting (IngestCounts, minuteRecordOf of every snapshot with its mint removed,
  StreamAudit, AuditSegment, readings(), FomoSignal, every GapEvent with its mint removed) passes
  `assertNoAddress(x, [], ...)`, holds no Uint8Array, and contains none of the payloads' 32-byte windows, the users,
  mints, pools or signatures in any encoding of s.5.9's list: base58, base64, base64url, hex in either case, a list of
  byte numbers, or the decimal digits of the window read as a big- or little-endian integer. minuteRecordOf with its
  mint passes the scan with that mint allowed. The 64-byte signature is checked the same way.

### 20.13 C85 (overlayOf): not inside 3g

C85 asks for the overlay fix "at the latest before the 3e or 3g paper soak". 3g changes no execution/ code, and the
run after 3g (R4's 30-minute shadow, s.2.3 item 5) is a read-only data-plane run that books no paper fill. So C85 is
not done in 3g. It is due before the first run that books paper fills: part 2's process entry or Phase 4's first local
paper run, whichever comes first, as its own small M step (an ENGINE_DESIGN s.4 "Own impact" note first, which fee
parts of a sell stay in the pool by VERIFIED_FACTS s.13, then tests first with C98's agreement property, D14's full
review). C113 records the new due point.

### 20.14 The research's recommendations ([p3g] s.5): decisions

| Item | Verdict | Reason |
|---|---|---|
| 1 TradeEvent quote fields, `hop`, a new decoder | accept | s.20.6; 3f's decoder kept for the probe; the zero-fee rule (L8) added for C74 |
| 2 BuyEvent's `ix_name` at 393, `hop` | change | the string is always read (n bounded): `hop` and the known length both need n |
| 3 PostCompleteBuyEvent | change | no decoder: such a frame's legs are size-incomplete (L6); the layout was never seen live (U42) |
| 4 the IDL event lists as known non-trade events | accept | s.20.6; pinned by C109 before 3g-1 is final |
| 5 Buy and Sell known lengths from the SDK (+8 B) | accept | else `newer` on every PumpSwap event |
| 6 `dflow` and `okx-router` labels, `router` | accept | decision 1: labels only, MEDIUM, in venues/labels.ts (A4, A8) |
| 7 FomoLeg `hop` and `quote`; OKX legs no user | accept | L4, plus the on-curve backstop L5 |
| 8 the marker page at limit 1,000 | accept, owner first | P97: chain/'s MAX_SIGNATURES 100 must rise; the owner question (s.20.18); 3h makes the change |
| s.5.1 dedupe across subs | accept | the sigTag map stays (15 min, s.20.2); "never subscribe the same params twice" is 3h's (C111) |
| s.5.1 new-generation gap from 15 s before the close | accept | s.20.3, decision 2 |
| s.5.1 completeness (a), (b), (c) | accept (a) and (b), reject (c) | decision 2; (c) is a strategy's choice of window, Phase 4's, not a data rule |
| s.5.1 slot judgement against the newer of F and H | change | the newer for 'stale', F alone for 'ahead' (no ratchet, P98) |
| 9 a leg is one event; multi-hop by three tests | accept | L1, L2 |
| 10 OKX legs: user counts only over legs with a user | accept | s.20.8 |
| 11 failed notes: health only; a fixture | accept | L3, s.20.15 |
| 12 non-SOL legs; lamport metrics on SOL legs; DECODE | accept | L7, s.20.8, s.20.10 |
| 13 partial legs documented | accept | L9 |
| 14 synthetic fixtures of the listed shapes | accept | s.20.15 |
| s.5.3 the 2,000-mint cap | accept | unchanged |
| s.5.3 a separate pool-to-mint cache of 1,024 | accept | s.20.7 |
| s.5.3 sybil metrics are lamport-based, say so | accept | `solLegs`, `solLegShareBps` (P90) |
| s.5.4 coverage thresholds 95% and 80% | accept | unchanged; flapping on the VPS is (a)'s measurement |
| s.5.4 baselines learned, 2-hour warm-up | accept | s.20.10 |
| s.5.4 DECODE's denominator | accept | s.20.10, with OKX's known no-user counted as decoded |
| s.5.4 VENUE_CHANGED (b) only outside the lists | accept | s.20.6 |
| s.5.4 s.9's stream row | accept | s.20.17 |

### 20.15 Fixtures: all synthetic

No recorded note is committed. Every fixture is built at run time by helpers that encode the layouts of s.20.6 (an
extension of tests/unit/venues/event-layouts.ts, 3f-1's encoder from the IDL order), with keys from `synth(name, i)`
(s.7: sha256 of a label and an index, re-hashed onto the curve for a user, or a PDA of synthetic seeds for the OKX
shared account), so no real address of any person or coin appears; program ids come from venues/programs.ts and
venues/labels.ts (allowed, A6); any "other" program id is a synthetic key. Signatures are 64 synthetic bytes.

Helpers (tests/unit/fomo/flow-fixtures.ts, new): `tradeEvent({...})` (any n, k, quote mint, fees, extra bytes),
`buyEvent({...})`, `sellEvent({...})`, `knownEvent(program, name)` (the C109 discriminator and the IDL length of zeros:
80 B for the accumulator events, 72 B ClaimCashbackEvent, 96 B ExtendAccountEvent), `note({frames, err, truncate,
slot, seq, round, generation})` building the `Program <id> invoke [n]` / data / success lines as chain/decode.ts makes
them (UntrustedText through the real decoder), `stats({...})` for StreamStats, `page([...])` for SigEntry lists.

| Fixture (research s.5 item 14) | Built as | Expected |
|---|---|---|
| DFlow curve buy and sell | [ATA create], dflow (its 3-byte line), pump init accumulator, pump `buy` TradeEvent at depth 2, pump close accumulator, SPL Token, System | router 'dflow', one leg, known events 2, oddData 0 |
| PumpSwap buy (`buy_v2`, 500 B) and sell (449 B) | under jupiter-v6 | 'jupiter-v6'; pending until the pool is learned |
| non-SOL curve trade | quote mint synthetic, sol 0, fees set | quote 'other', lamports null, decoded |
| OKX trade with the shared user | okx-router at top level; user an off-curve synthetic PDA | noUser 'router' (and 'pda' when the router id is replaced by an "other" id: L5) |
| 2- and 3-hop routes, the seven live shapes, a pool-sell + curve route | SellEvents with no ix_name in one PumpSwap frame; the curve frame at depth 3 under it, logged after the SOL-side SellEvent | every leg 'multi'; nothing in windows; mints in first-seen |
| accumulator events in pump frames | knownEvent | counted 'known'; family 'other' when alone |
| failed note with a TradeEvent and a BuyEvent | err set | no legs out; failedWithEvents 1 |
| DFlow's two-part data line (4 + 56 B) | a data line of two parts in the dflow frame | oddData 1, never a leg |
| CPMM `40c6...` (170 B) and LaunchLab `bddb...` (147 B) outside pump frames | in "other" frames | never decoded |
| a 35-field TradeEvent | the 37-field payload cut at `creator_fee_unclaimed`'s end | 'short', undecoded, DECODE counts it |
| a completing buy | TradeEvent + CompleteEvent + PostCompleteBuyEvent in one pump frame | sizeComplete false (U42: docs only) |
| zero-fee curve leg | fee 0, creator_fee 0 | zeroFee, no window |
| a broken and a truncated note | an end off the stack; `Log truncated` | family 'unknown'; note-broken, note-truncated gaps; uncounted |

**Golden values from the live counts** (VERIFIED_FACTS s.19, used as fixture sizes and layout checks, never as tuned
thresholds): TradeEvent 395 + n (398, 399, 413, 411, 409 by `ix_name`); BuyEvent 494 + n (500, 515, 512, 508, 497);
SellEvent 449; the non-trade event sizes above; the seven multi-hop shapes and their counts; DFlow's 3-byte and 4 + 56
lines; CPMM 170 B, CLMM 221 B, LaunchLab 147 B. Replay sets (s.2.3 item 3) use rates near the live ones (4 notes/s,
about 146 legs a minute, 331 keys per 15 minutes) so the caps and the cache are exercised at realistic load.

### 20.16 Failure modes

No row blocks or delays an exit: exits never call ingest/, fomo/ or safety/ (A5), and 3g adds no read on the exit path.

| What fails | Detected by | What the bot does |
|---|---|---|
| the connection drops (34 an hour in the sandbox) | generation change | `new-generation` gap from 15 s before the last live drain; windows over it incomplete unless rule (b) excuses them after the next audit |
| notes lost in the queue, as malformed, oversize, of a shed id, or a seq jump | stats deltas, seq | loss gaps; the audit measures them; rule (b) may excuse them |
| a note unreadable, broken or truncated | try/catch, parseLogs | its gap; uncounted, so the audit sees it as missing; family 'unknown' counts for DECODE |
| a note ahead of the feed or stale | slot judgement | dropped, counted, `ahead-note` / `stale-note` gap (P83) |
| a duplicate note | sigTag map | dropped, counted; an early eviction is `dedupe-overflow` (hard) |
| a pool not cached | pool cache miss | leg pending; snapshots 'pending' until the next batch; after 60 s or an unreadable pool, `pool-unresolved` (hard) for 15 minutes |
| a P3 read (pools, audit, anchors) shed or failed | 'failed', page null | nothing counted; legs stay pending, the audit ages, rule (b) cannot excuse; never a breaker (C49) |
| an unknown discriminator in a venue frame | classifyEvent | counted per venue; its note is uncounted (P146); one opens VENUE_CHANGED (b) (P143, s.21.20) |
| a longer event payload | known length | decoded by prefix, `newer` counted; 3h's info alert after five in 10 minutes |
| the IDL lists change (a new event) | 'unknown' counts | VENUE_CHANGED (b) at the first (P143); C109's lists re-recorded by a reviewed change |
| the OKX router moves to a new id | L5 (off-curve user) | no tag for the shared account anyway; `router` reads 'other'; the label is re-verified |
| a shared on-curve account appears | sharedSuspects | info alert (3h); tags unchanged (rejected tag-dropper, L5) |
| non-SOL legs dominate a coin | solLegShareBps | lamport metrics cover few legs; the snapshot says so; Phase 4 decides (C114) |
| a completing buy (docs only) | L6 | size incomplete; no window |
| the audit page spans less than 2 minutes (high rates) | holeBefore | windows over the hole 'unaudited' |
| the drop rate on the VPS unknown | `dropRateMeasured` false | FOMO_SIGNAL open (`drops-unmeasured`): no crowd-flow entry (C110) |
| baselines not learned | under 2 hour readings | `baselineReady` false: crowd flow waits |
| the first-seen book empty (restart) or a mint evicted | null | 'too-young' (fail closed) |
| the clock goes back or is not finite | the book's check | `see` ignored: that mint stays unseen |
| a non-book wired into createSafety | `FirstSeenBook.isBook` | TypeError at construction: no safety service, the boot fails |
| a throw inside a tick | the tick's own catch (3h) | DATA_STALE, `bug` alert; the stream and exits go on (s.8) |
| a tagger refusal | the note's try/catch | note-unreadable |
| memory: mints, tags, segments, the ring | caps (2,000 and 20,000 legs / 20,000 and 15 minutes / 20 minutes / 6,000) | eviction, with a gap where data is lost (P147) |
| another provider truncating at 10,000 B (about 3% of notes) | `note-truncated` | more gaps, excusable only by audit (C116) |
| a third-party address or payload reaches a 3g output | C61's property; 3i's assertNoAddress and assertNoSecrets | the test fails; at run time 3i refuses the write and raises `bug` (C64) |

### 20.17 Budgets (s.9 rows changed)

| Loop | Cadence | Calls | Priority | Per 10 s (cap / P0 / P1) |
|---|---|---|---|---|
| ingest drain, decode, flow | 250 ms; snapshots every 5 s | none | - | - ; CPU: one isOnCurve per leg (about 2.5 legs/s live), one HMAC per note and per leg |
| pool to mint | 5 s, at most 100 pools (live median 1, max 9) | getMultipleAccounts | P3 `crowdflow` | at most 2 (20 / 8 / 6), unchanged |
| anchors and the stream audit | 2 min | getSignaturesForAddress x 3: the marker at limit 1,000 (about 224 KB, under the method's 256 KiB answer cap), the signer and the fee account at 100 (about 22 KB each) | P3 `anchors`, `audit` | 0.25 (3 / 2 / 0), unchanged (changed by s.21.6: 15 s apart; too large steps the limit down); bytes about 2.2 KB/s, well inside the shared 40 MB per 30 s. An answer over 256 KiB is `too-large`: P3, uncounted, the audit skipped (fail closed) |
| stream | always | slotSubscribe + 1 logs (the marker) | P0 / shared | (s.20) 4.18 notes/s and 29.3 KB/s over one hour (Sunday 21:24Z), minute peak 44 KB/s, 267 KB in one second; s.1's 54 KB/s stays the planning ceiling |
| memory | - | - | - | legs about 2,200 per 15 minutes; dedupe at most 20,000; pool cache 1,024; segments at most 10 x 1,000 numbers; first-seen 20,000; ring 6,000 |

### 20.18 UNVERIFIED, design points, conditions, the owner question, and what 3g hands on

Still UNVERIFIED, each designed around:
- **U42 (new)**: a completing v3 buy's three events, and a curve hop that completes a curve, live (docs only). Around
  it: L6 (size incomplete).
- **U43 (new)**: the WebSocket drop rate and its cause on the VPS (the sandbox's proxy may be the whole cause). Around
  it: decision (a) in code (`drops-unmeasured`) and rule (b).
- **U44 (new)**: how many legs a real FOMO user makes in 15 minutes (DFlow live: 4,973 note-user pairs over 2,173
  users an hour, so the 100-leg detector is far above the mean, but the tail is unmeasured). Around it: alert only.
- **U45 (new)**: the SellEvent's fee offsets and PumpSwap zero-fee legs (a mayhem pool agent). Around it: pool legs
  are not judged for zero fees; multi-hop middle hops (0 fees) are excluded by L2.
- Carried: DFlow's id from DFlow's docs and the OKX router's from OKX's (both MEDIUM, labels only); what
  `prepare_vault`'s program and `BiSoN...` are; the public node's exact log limit; the FOMO rate over a whole day and at
  peak; the 4 differing pool legs and the one base-vault mismatch; U16 and the fork residual (s.5.1).

Design points for the reviewers (P82 to P102; each equal or stricter unless flagged):
- **P82 (flagged, looser by decision)**: rule (b) (s.20.9) and the gaps' 150-slot pads.
- P83: a note dropped as ahead is a gap (s.5.1 only counted it). Stricter.
- P84: unreadable, broken and truncated notes are uncounted, so the audit measures them (s.5.2 counted a truncated
  note's legs and said nothing of the audit). Equal for legs, stricter for coverage.
- P85: windows end 10 s behind now and tags live 15 minutes 10 s. Stricter for completeness (pending legs settle);
  the tag life is 10 s longer than s.5.2's 15 minutes, which the D13 test pins at 910,000 ms.
- P86: a pool unresolved after 60 s or unreadable is a hard gap for every mint. Stricter.
- P87: multi-hop legs excluded from windows. Equal to C74.
- P88: the router labels in venues/labels.ts, restricted to the parser, MEDIUM stated. By decision; never money.
- **P89 (flagged)**: the on-curve backstop drops the tag of an off-curve trader, which could hide a PDA-held real
  wallet's concentration (looser for that rare case); it makes a shared account harmless whatever its router.
- P90: lamport metrics on SOL legs only, shares rounded up, the top buyer's denominator over legs with a user.
  Stricter.
- P91: first-seen stamped by the book's own clock, successful notes only. Stricter.
- P92: createSafety takes only the real book, checked at run time; NEVER_SEEN leaves production. As planned (P44).
- P93: decision (a) enforced in code by `drops-unmeasured`. Stricter.
- P94: the dedupe map expires at 15 minutes as well as at 20,000. Equal (no note is younger than its 150-slot bound).
- P95: completing buys size-incomplete instead of joined. Stricter.
- P96: zero-fee curve legs excluded. Equal to C74.
- **P97 (flagged, owner first)**: the marker page at limit 1,000 (chain/rpc.ts MAX_SIGNATURES 100 -> 1,000, the node's
  own maximum; METHOD_TABLE unchanged). Answered yes on 2026-12-22 (D24): 3h makes the change.
- P98: 'stale' against the newer of F and H, 'ahead' against F alone. Stricter (no ratchet).
- P99: VENUE_CHANGED (b) counts only discriminators outside the IDL lists. Equal to the rule's intent.
- P100: Buy and Sell known lengths from the SDK. Equal.
- P101: a 35-field TradeEvent is undecoded. Stricter.
- P102: the shared-account detector is an alert only. Equal.

Corrections found while 3g-4 was drafted (main session, 2026-12-21; before its tests were written):
- P103: the slot ring records the drain's tip (F, W and the drain's own notes), not W before the drain. Stricter.
- P104: a gap at a note whose slot is known holds that slot. Stricter.
- P105: no window whose start the ring does not know is complete, gaps or not. Stricter.
- P106: what a tick that threw leaves behind (the count, the gap from the last good drain). Makes s.20.2 exact.
- P107: one gap event per code and drain; the ledger's refusals change nothing; when `new-generation` closes. Exact.
- P108: the flow book learns of waiting pool legs through `oldestPendingMono()` (the first text gave it no way).
- P109: at most 5,000 legs wait for their pool. Stricter.
- P110: `FlowSink.expire(now)`, called every tick: tags leave on time with no note arriving. Makes s.20.12 exact.
- P111: the snapshot context carries first-seen and the evidence, which the book cannot know. Exact.
- P112: an audit covers only slots its page surely lists whole (not the page's oldest slot, nothing above its newest).
  Stricter: fewer slots excused, and no slot judged on a partial list.
- P113: a segment's age is taken against the window's end (windowCompleteness has no clock): 1,200,000 ms is still
  used, 1 ms more is not. 10 s looser than against now, and exact.
- P114: a leg lives 910,000 ms inclusive. Exact.
- P115: `ready` needs a baseline for each of the four metrics. Stricter.
- P116: an hour ends by the time in the calls; `load` takes now and refuses what is malformed, unfinished, old or held.
- P117: live time, when a rate is judged, and which audit counts for which rule. Makes s.5.4 exact.
- P118: 30 good minutes running, not an average over them. Stricter.
- P119: a message the client could not read at all counts as `malformed` (it may have been a note). Stricter.
- P120: a dropped note never raises the drain's tip (so never the start of the next gap), but a gap that ends at its
  drain reaches above it. Stricter on both sides.
- P121: a gap over a tip that went down holds both ends. Stricter.
- For R4 to weigh: a PumpSwap pool whose base mint is WSOL would put its legs under WSOL as the coin. None was
  looked for, and whether the vet refuses WSOL as a coin is not tested here: R4 decides if the reader should drop it.
- For R4 to weigh (3g-4's tester; settled by s.21.8 (i)): **one wild slot while the feed is unknown lasts.** With neither the feed nor an
  accepted note to judge by, the first note is taken whatever its slot. One far too high makes every later note of that
  connection stale, and keeps the tip (and so the slots of every gap) too high until a restart. It fails closed: such a
  gap never lies in audited slots, so its windows are never complete, and `late` legs stay out of the acceleration; but
  crowd flow is off until then. Forgetting H and W once the known feed is more than 150 below them would end it; that
  also changes what a feed going back 151 slots or more does, which the tests pin, so it was not done in passing.
- For R4 to weigh (3g-4's tester; settled by s.21.8 (ii)): **a trade event that does not decode leaves no gap.** Its note is read whole, so the
  audit counts it as seen, and only DECODE's share moves (s.20.10): a window can lack that one leg and still be
  complete. Live 0 of 2,334 (VERIFIED_FACTS s.19), so a gap for it would cost nothing today and close crowd flow the
  moment pump.fun changes the event.
- For 3i (3g-5's tester): A15 keeps storage/ from naming a file whose types hold tags, but safety/vet.ts's `creatorKey`
  is a tag and storage/ may name safety/ types. C112's write-time check, or a rule on types, has to cover it. And
  assertNoAddress alone does not (3g-7's tester): a tag has 22 characters, the address scan starts at 32.

Conditions met here: C25 (s.20.2 step 6), C27 (s.20.3), C28 (s.20.2 step 7), C30 (s.20.2 step 2), C35 (STREAM_LOGS,
3g's half), C61 (3g's property, s.20.12; 3i's half stays), C63 (s.20.4 step 1), C74 (L2, L7, L8); U22 settled
(VERIFIED_FACTS s.19) with the multi-hop and completing-buy exceptions designed in.

New conditions:

| # | Source | Condition | Step | How it is met |
|---|---|---|---|---|
| C109 | s.20.6, research item 4 | the researcher records in VERIFIED_FACTS the names and discriminators of pump.json's 32 and pump_amm.json's 27 events at e244b35 (sha256("event:" + name), first 8 bytes); FLOW_EVENT_RULES' lists cite that row and a test pins the counts and each discriminator | before 3g-1 is final | VERIFIED_FACTS, venues/events.ts tests |
| C110 | decision (a), U43 | the drop rate is measured where the bot will run (Phase 7's VPS soak, or a run from the owner's PC without the sandbox proxy) over at least 24 hours and recorded; then a reviewed change sets `dropRateMeasured` and the crowd-flow strategy design states whether it reads `complete` (rule (b)) or `gapFree` | before any crowd-flow entry (Phase 4 paper included) | VERIFIED_FACTS, fomo/anchors.ts, the strategy design |
| C111 | s.20 | 3h wires 3g: one FirstSeenBook to createSafety and createIngest; one bootTagger; the marker subscription from STREAM_LOGS, never twice with the same params; tick every 250 ms with drainLogs(500), the feed slot and asked = 1; pendingPools / learnPools every 5 s at P3 'crowdflow'; anchors and auditOf every 2 minutes at P3 (limit 1,000 after the owner's yes, MAX_SIGNATURES with it); FOMO_SIGNAL to the breaker; DECODE against its baseline; VENUE_CHANGED (b) at five in 10 minutes; the `newer` and `sharedSuspects` info alerts; a tick throw to DATA_STALE and `bug`; IngestCounts in /status and the soak | 3h | app/engine.ts, app/health.ts, app/data-plane.ts |
| C112 | s.20.8, s.20.10 | 3i stores minuteRecordOf rows (s.22.1: of the ten busiest coins, the fields listed there) and readings() (hourly), and loads readings at boot through `load`; storage row types declared in storage/ (A15); assertNoAddress (the row's own mint allowed) and assertNoSecrets at each write (C61, C64); more in s.21.20 | 3i | storage/repo-flow.ts |
| C113 | C85, s.20.13 | C85's overlay fix is due before the first run that books paper fills (part 2's process entry or Phase 4's first paper run, whichever first), as its own M step with C98's property | that step | execution/paper-model.ts |
| C114 | s.20.8, s.20.9 | Phase 4's crowd flow enters only on windows complete by the rule C110 names, FOMO_SIGNAL closed, `baselineReady`, `auditAgeMs` at most 10 minutes (P3's condition), and states how it treats a low `solLegShareBps`; sizes are venue parts, never a user's trade; more in s.21.20 | Phase 4 | the strategy design |
| C115 | s.2.3 item 5 | R4's 30-minute shadow records, counts only: notes/s, gap codes, audits and coverage, the share of windows `complete` and `gapFree`, pending, resolved and unresolved legs, router mix, no-user legs by reason, sharedSuspects, first-seen size, vets ending at 'too-young' and at 'cost-rule' | after R4 | STATUS |
| C116 | VERIFIED_FACTS s.19 | a provider change (Helius under D21, or any node at agave's 10,000 B default) re-measures the truncated share before crowd flow runs on it | the provider change | the researcher |

**Owner question** (one, with a recommendation; P97): "To check that the bot's live feed is not silently losing FOMO
trades, it compares what it received with a list of FOMO's recent transactions that it asks the free data server for
every 2 minutes. That list is capped at 100 entries today (about 20 seconds of FOMO activity), so most losses fall
outside it. I recommend raising the cap to 1,000, the server's own maximum (about 4 minutes): about 220 KB every 2
minutes, free, far inside our data budget, and no money is involved. Without it, most crowd-flow windows after a
connection drop stay marked incomplete. Reply yes or no." **Answered yes on 2026-12-22 (D24).** Until 3h makes the
change, 3g's rules work at 100 (more windows stay incomplete: fail closed).

For the owner to know (STATUS, plain English, no decision): "The bot can now read FOMO's live trades and add them up per
coin, still without trading. It sees full detail for about 60% of FOMO trades (those on pump.fun and PumpSwap); for a
quarter of trades, those through one router, the trader cannot be told apart, so they count as trades without a
trader. Crowd flow stays switched off until the connection's drop rate is measured on the server, because in our test
machine the connection dropped every 2 minutes. The coin-age check now works, so the safety check refuses coins one
step later than before, at the cost check, which still refuses every coin on purpose until Phase 4."

**Carried** (each with its step): to 3h, C111, C103, C100, C106 and the VENUE_CHANGED and FOMO_SIGNAL breakers; to 3i,
C112 and C61's write half; to R4, this design and 3g-1 to 3g-7, then C115's shadow; to Phase 4, C110, C114, C93 (kept
rent: the last stop before the probe runs in production), C99, C105; to part 2 or Phase 4, C113.

### 20.19 The split of 3g, and the tests to write first

Seven parts, each with tests first (written by the test-engineer from this section without reading the new code,
D14), its own commit, its own planted-bug run (ops/mutate.py, each `old` checked unique), "as built" notes here and
TEST_PLAN s.3, and D14's full review (s.11 marks 3g '-', but every part reads network data and 3g-7 touches the vet's
wiring). R4 reviews them with 3h, in this order, each its own commit range. Each part is testable on its own: later
parts use only the earlier parts' types and the fixture helpers.

| Part | Files | Needs |
|---|---|---|
| 3g-1 | venues/events.ts (FLOW_EVENT_RULES, classifyEvent, the three flow decoders), venues/labels.ts, ingest/logs.ts (the two labels, Frame.parent), the fixture helpers' event encoders; A4, A6, A8 entries | C109 |
| 3g-2 | app/tags.ts, core/rng.ts newBootKey, fomo/addresses.ts, fomo/first-seen.ts; A1, A4 entries | - |
| 3g-3 | fomo/trades.ts; the note builder of the fixture helpers | 3g-1, 3g-2's types |
| 3g-4 | ingest/gaps.ts, ingest/notes.ts; A12, A14 | 3g-3 |
| 3g-5 | fomo/audit.ts, fomo/flow.ts; A15 | 3g-4's types |
| 3g-6 | fomo/anchors.ts | 3g-5's StreamAudit |
| 3g-7 | app/data-plane.ts (firstSeen); the replay tests (s.2.3 item 3); C61's property; P74's extension | 3g-1 to 3g-6 |

**3g-1, tests first** (unit, property; P marks a planted-bug target):
- decodeCurveTradeLeg at each U38 and s.19 offset with distinct byte values per field (P: off by one at each field;
  big-endian; is_buy read at 49; user at 48); `ix_name` n = 0, 4, 14 ("multi_hop_swap"), 64 and 65 (P: no bound; the
  string compared by prefix, so "multi_hop_swapx" counted multi); k = 0, 1, 16, 17 (P: the 34-byte stride as 32; no
  bound); quote_mint zero -> null, non-zero kept (P: zero kept as an address); quote_amount at 323 + n + 34k (P: the n
  or k term dropped); lengths: 395 + n + 34k decodes, one byte less 'short', one more `newer` (P: `newer` on the exact
  length; 'short' accepted); the 35-field payload 'short' (P: prefix-decoded); sol_amount 0 with fees set decodes (P:
  3f's netOut check copied in).
- decodeSwapBuyLeg: fields at 8, 56, 112, 144; `ix_name` at 393 (P: read at 392 or 397); 494 + n exact, -1 'short',
  +1 `newer` (P: the IDL length 486 + n taken as known, so every live event `newer`); 500, 515, 512, 508, 497 golden
  sizes decode with newer false.
- decodeSwapSellLeg: 8, 104, 112, 144; 449 exact, 448 'short', 450 `newer` (P: 441 taken as known).
- classifyEvent: keyed by program: a TradeEvent discriminator in a PumpSwap frame is 'unknown' (P: discriminator
  alone); every listed name 'known' for its own venue only (P: the two lists merged); a discriminator outside both
  'unknown'; the lists' counts 32 and 27 and each discriminator = sha256("event:" + name) first 8 bytes (C109; P: one
  name misspelt).
- Refusal order (not bytes, short, discriminator, lengths, malformed) and never a throw on hostile input (proxies,
  detached views, resized buffers) (property; P: the payload read in place, not copied).
- ingest/logs.ts: a frame of each label is named 'dflow' / 'okx-router' (P: label missing, so 'other'); `parent` for
  depth 1 null, nested frames their invoker's index across siblings (P: the previous frame taken as parent); 3b's
  tests unchanged; the probe judges a label-named failing program as 'other' (P: a label added to its table).
- Architecture: A4's labels.ts canaries; A8's ONLY_IN canary; A6's two entries with reasons; 3f's decoders and
  EVENT_RULES byte-identical (a source pin).

**3g-2, tests first**:
- createTagger: 22 characters of base64url, `isIdText` true, not address-like; equal for the same key, domain and
  bytes; different across two keys, across the three domains, and when one byte changes (P: domain not mixed in; the
  0x00 separator missing so ('user', 'x') equals ('userx', '') ... tested with domain-boundary inputs; the key not
  copied, so a caller's later change moves tags); 16 bytes taken (P: 15 or the full 32); a key of 31 or 33 bytes or
  all zeros TypeError (P: accepted); a bad domain or 0 or 65 bytes TypeError; the key never reachable from the tagger
  (no property, no prototype member, frozen) (P: the key kept on the object); known-answer vectors from node's HMAC
  computed in the test from the formula.
- newBootKey: 32 bytes, through the same filter as newApprovalKey (P: a zero key passes).
- FirstSeenBook: first see stamps the clock, a later see keeps it (P: the latest kept); unseen null; a clock going
  back or NaN ignored (P: stamped anyway); 20,000 then one more evicts the least recently seen, not the oldest
  first-seen (P: oldest stamped evicted; recency not refreshed); `isBook` true only for a real instance, false for a
  literal with the same members, a proxy of a book, null, and never a throw (P: a duck-typed check).
- fomo/addresses.ts: the three values equal VERIFIED_FACTS s.1's (pinned through the A8 scan's list), STREAM_LOGS is
  exactly [marker] and frozen (P: the signer subscribed).
- Architecture: A1 canaries for fomo/first-seen.ts; A4's first-seen.ts canaries; app/tags.ts may use createHmac and
  nothing else of node:crypto (canary: randomBytes).

**3g-3, tests first** (fomo/trades.ts, over the fixture table of s.20.15):
- C63: a broken note is family 'unknown', router 'other', no legs, decode {legs 1, decoded 0} even when the cut-off
  lines held events (P: broken read after the frames, so 'other').
- The family rule's five steps in order, each with its fixture (P each: unknown discriminators read as 'other'; a
  truncated note with a decoded leg 'unknown' instead of 'pump').
- Router: the first of the five at depth 1, plumbing first ignored, 'direct' for a venue at depth 1, 'other' with
  none (P: a depth-2 router taken; the last instead of the first).
- L1: two events in one frame are two legs; a CPMM or LaunchLab event in an "other" frame is never decoded (P:
  discriminator alone; one leg per frame).
- L2: each of the three multi-hop tests alone marks every leg 'multi', including the pool-sell + curve route with no
  ix_name and the curve frame at depth 3 logged second (P each: each test removed in turn; only the hop legs, not
  all legs, marked).
- L3: a failed note's legs are not handed out (the trade says failed) (P: legs handed out).
- L4: an okx-router note gives userTag null, noUser 'router', on every leg (P: only the first leg).
- L5: an off-curve user gives noUser 'pda' under any router; an on-curve user is tagged (P: isOnCurve inverted).
- L6: a frame with CompleteEvent or PostCompleteBuyEvent beside a TradeEvent: sizeComplete false, tokens and
  lamports null, mint kept (P: only one of the two names checked; the whole note marked).
- L7: non-SOL quote 'other', lamports null, quoteAmount set (P: lamports from sol_amount 0); a pool leg 'pending', its
  amount in quoteAmount (R23).
- L8: fee 0 and creator 0 zeroFee; fee 0 and creator 30 not (P: either alone).
- L10 and DECODE: each flag removed in turn drops `decoded` by one; an OKX leg counts as decoded; a non-SOL leg
  counts; failed notes and known events are outside (P each).
- L11: the tagger receives the 32 user bytes in the 'user' domain and the 64 signature bytes in 'sig' (P: the mint
  tagged; base58 text tagged).
- Venue counts: unknown per venue, newer per venue, known (P: newer counted as unknown).
- Property: hostile ParsedLogs and payloads never throw out of tradeOf except a tagger TypeError (which the reader
  catches); every output is frozen and holds no Address beyond legs' mint and pool fields.

**3g-4, tests first** (ingest/gaps.ts and notes.ts, with stats and notes built by the helpers):
- Every gap code of s.20.3's table from its exact source, count and interval (P each: a delta read as the total; the
  interval as [this, this]; binary not counted with oversize); a counter going backwards a `malformed` gap; a non-finite stat a tick throw.
- new-generation: starts at lastLive - 15,000 exactly (P: 0 margin; the close time used instead of the last live
  drain), open until the new generation's first note, then closed with that drain's time (P: never closed).
- logs-missing and stream-down open and close on the first drain that shows the change (P: closed one drain late).
- Seq: a jump of 3 is count 2 (P: 3); a seq at or below the last dropped with count 1.
- Slot judgement at F + 150 accepted and F + 151 ahead (P: `>=`); with F unknown against H; stale at max(F, H) - 150
  accepted and - 151 stale (P: F alone; min); late at W - 10 accepted not late and W - 11 late (P); an accepted note
  never raises the 'ahead' bound (P: H used when F is known).
- Dedupe: a second note with the same signature and different lines dropped as a duplicate (C28; P: compared by
  lines); 15 minutes exactly kept, plus 1 ms expired (P: no expiry); the 20,001st evicts the oldest; an eviction above
  F - 150 is `dedupe-overflow`, below it none (P: inverted).
- A throwing note (a cloned line, a bad signature, a tagger throw) is note-unreadable and the next note is decoded
  (C30; P: the tick ends).
- `counted`: true only for a parsed, unbroken, untruncated note; `delivered` answers across generations (P: per
  generation).
- Legs out: a successful note's resolved legs call `see` once per leg and `flow.add` only for single-hop, fee-paying,
  sized legs; a failed note calls neither (P each).
- Pool cache: hit, miss to pending, pendingPools at most 100 oldest first, learnPools releasing legs at their own
  monoMs and calling `see` for their mint (P: released at now); a null account or 'newer' drops with
  `pool-unresolved` (P: kept pending); 'failed' keeps them; 60 s exactly kept, plus 1 ms dropped (P); WSOL quote 'sol',
  any other 'other' (P: quote from the event); 1,024 LRU (P: FIFO).
- The ring: watermarkAt at, between and before drains, null past 20 minutes and before the first (P: the next drain's
  value); gaps' slots padded by 150 (P: unpadded).
- P119: `dropped.malformed` beyond `logs.malformed` is a `malformed` gap (P: not read).
- P120, P121: a note dropped as ahead does not raise the tip or the next gap's fromSlot (P: raised), and the gap that
  ends at its drain reaches 150 above it (P: the tip alone); a copy gives no tip while F is unknown; a tip that went down
  gives a gap that holds both ends, never one that runs backwards (P: each end from its own drain).
- P103 to P109: after an outage of 1,000 slots the `new-generation` gap's toSlot is above the new notes' slots (P: W
  before the drain recorded); an unknown tip is null at that drain (P: the last known one kept); a stale and an ahead
  note's gap holds the note's slot (P each: not widened); a bad stat, then a good drain: the dropped notes counted
  unreadable and the gap from the last good drain (P: from the drain that threw; the count lost); 100 broken notes in
  one drain are one event of count 100 (P: 100 events); a second drop before any note keeps one open gap, and an old
  generation's queued note never closes it (P each); a generation that goes back does not drop every later note (P: the
  old seq kept); oldestPendingMono (P: the newest); the 5,001st waiting leg drops the longest waiting (P: no bound).
- A12 and A14 canaries.

**3g-5, tests first** (fomo/audit.ts and fomo/flow.ts):
- auditOf: each skip reason (P: a null page read as 0 coverage); upper = F - 10 (P: F) or the page's newest slot when
  lower (P112; P: F - 10 always); the page's oldest slot left out (P112; P: kept); lower above previousUpper and
  holeBefore (P: overlap counted twice); `seen` = 'counted' only ('uncounted' unseen; P: any entry present seen); under
  50 'page-short' with the segment kept; coverage floor; the segment holds only slot and seen (P: a tag kept: checked by
  the C61 helper on the segment).
- windowCompleteness: a window that starts before the ring's first drain, no gap in sight, is 'slot-unknown' (P105; P:
  'gap-free'); pendingSince at w.toMono - 1 and at w.toMono (P108); s.20.9's table and properties, every step at its edge (P each: a step skipped; `>` for `>=` at
  9,500; 100 entries; a gap interval one slot outside the union; a hole; an open gap; a 20 minutes plus 1 ms segment
  used; a hard gap excused).
- Flow: windows end at now - 10,000 (P: at now); a leg at E - 1 min exactly in the 1-minute window and one at E out (P:
  closed end); legs and tags held at 910,000 ms, gone 1 ms later by `expire` alone, with no add (P110, P114; P: 900,000
  or never; P: only at the next add); NEVER_EXCUSED equal to ingest/gaps.ts HARD_GAPS; distinct counts over tagged legs
  only (P: null tags counted as one user); lamport metrics over SOL legs only (P: non-SOL lamports as 0 counted);
  solLegShareBps floor; each sybil share ceil and its denominator (P: floor; top buyer over all SOL buys); the lower
  median; acceleration floor, null when the prior count is 0 or a span incomplete, late legs out (P: late in; ceil);
  2,000 mints then eviction with `mint-evicted` for that mint only (P: a global gap); sharedSuspects at 99 and 100 legs,
  off-curve excluded (P: counted).
- minuteRecordOf: numbers and codes only, the C61 helper passes with the mint allowed (P: a tag in it).
- Out-of-order `add` (a released pending leg) gives the same snapshot as in-order (property).
- A15 canaries.

**3g-6, tests first** (fomo/anchors.ts):
- anchorOf: entries with block times only; span null under 2 or 0 (P: entries without block time counted); ratioBps
  floor and its formula on hand values (P: num and den swapped).
- Baselines: an hour reading only with 45 or more live minutes (P: 44 accepted); markerPerMin floor over live minutes;
  ratios the lower median of 3 or more audits (P: mean; 2 accepted); the same-hour median over 7 days, else the
  24-hour median (P: the fallback used when the hour exists); ready at exactly 2 readings, not 1 (P: 1); 168 kept;
  load refuses non-integers, out of range and future readings (P: accepted).
- FOMO_SIGNAL: each reason opens and clears from its evidence at its edges (600,000 ms silence, 30% and 70%, 10 and
  30 minutes, 20%, two audits 10 minutes apart, 8,000 twice running, 60 minutes without an audit, 30 s of logs
  missing) (P each: `<` for `<=`, one audit enough, cleared by a skipped audit); rate-low and ratio-moved never open
  without a baseline (P); `drops-unmeasured` open while the constant is false and never cleared by any input (P:
  cleared after a good audit); `since` and `degraded` (P).
- Property: no input sequence makes `open` false while `dropRateMeasured` is false.

**3g-7, tests first**:
- createSafety: a real FirstSeenBook is wired into the vet (seen by what the vets answer: a recording book would be
  refused, as no subclass is a book) (P:
  NEVER_SEEN still wired); a literal with the same members, a proxy, null: TypeError at construction (P: accepted);
  NEVER_SEEN still exported (P: removed).
- P74 extended: with the real book having seen every fixture mint 180,000 ms ago, every production vet rejects at
  'cost-rule' and `simulate` is never called; at 179,999 ms 'age' (P: the probe reached; the limit off by one); 3f-4's
  source pins updated, no assertion loosened (the diff reviewed).
- Replay (s.2.3 item 3): a scrubbed synthetic recording through createIngest and the flow book at 1x and 10x on a fake
  clock gives identical snapshots; every note twice, and shuffled within 20 slots, gives identical snapshots (P:
  dedupe off; order-dependent median).
- C61's property (s.20.12) over every fixture shape and random notes (P: a user tag or a mint in IngestCounts; a
  payload byte list in a gap; the signature in a segment).
- D13: after 15 minutes 10 s with no new note `tagCount()` is 0 and the dedupe map is empty (P: either kept).
- The whole of src/ passes A1, A4, A8, A12, A13, A14, A15 and C60.

**Planted-bug anchors** (where a mutant could change an answer; each `old` checked unique per run): every offset
constant of s.20.6 and its n and k terms; the two known lengths and the 449; `classifyEvent`'s program key; the three
multi-hop tests; the order of the family rule (broken first); the router's depth-1 filter; L4 to L8's conditions;
DECODE's flag list; the 15,000 pre-close margin and lastLive; each stats delta; the seq arithmetic; 150, 150 and 10 of
the slot judgement and which of F and H each uses; the dedupe TTL, size and the F - 150 test; `counted`'s three
conditions; pendingMaxMs and the WSOL test; the ring's lookup and the 150 pad; HARD_GAPS; each step of
windowCompleteness and its two minimums; settleMs, tagTtlMs; each share's rounding direction and denominator;
acceleration's rounding and nulls; the mint cap and evicted mint; auditOf's upper (F - 10), lower and `seen`; the
baselines' 45 minutes, 3 audits and 2 readings; every FOMO_SIGNAL threshold and `dropRateMeasured`; the book's
earliest-kept and clock checks; `isBook`; createSafety's refusal; the tagger's domain, separator and 16 bytes.

This design is UNREVIEWED: review R4 reads it with 3g-1 to 3g-7 and 3h.

### 20.20 As built in step 3g-1 (2026-12-21; reviewed in R4)

Built as s.20.1 and s.20.6 say:
1. **Changes**: new **venues/labels.ts** (ROUTER_LABELS: `dflow` and `okx-router`, MEDIUM, labels only; RouterLabel;
   one runtime value, imported only by ingest/logs.ts, A4; the two ids written only there, A8). **ingest/logs.ts**:
   FrameProgram gains RouterLabel (the name table holds PROGRAMS and the two labels); Frame gains `parent` (the index
   in `frames` of the open frame that invoked it, null at depth 1; a Frame has six fields). A failing program that is
   a label is named by it in LogFailure; the probe's own name set already judges any name outside it as 'other' (its
   table is unchanged, pinned by tests). **venues/events.ts**: the two IDL event lists of C109 as module-private frozen
   records {name: discriminator hex} in IDL order (32 and 27, read through FLOW_EVENT_RULES.knownPump and
   .knownPumpSwap), FLOW_EVENT_RULES (eight keys, frozen through), the leg types CurveTradeLeg, SwapBuyLeg and
   SwapSellLeg, EventClass, decodeCurveTradeLeg, decodeSwapBuyLeg, decodeSwapSellLeg and classifyEvent. 3f's
   decodeCurveTradeEvent, decodeSwapSellEvent and EVENT_RULES are unchanged (a source pin holds them; only the file's
   header comment grew).
2. **Main-session choices**: each decoder copies its payload once and checks every length before a read; a bound (n
   over 64, k over 16) is refused right after its length is read, the bool last (as 3f-1's order); classifyEvent
   copies the payload once to read the discriminator and hands that copy to the decoder (which copies again: each
   decoder stands alone); a payload that is not bytes or is under 8 bytes is 'unknown'; a known non-trade event matches
   at any length (never length-judged); `multiHop` compares all n bytes against the 14 of "multi_hop_swap" after
   checking n is 14; FLOW_EVENT_RULES.maxStringBytes is written as EVENT_RULES.maxStringBytes (R2 pins them equal, and
   3f-4's C108 test edits the text "maxStringBytes: 64," in memory, which must stay unique). The test-engineer's
   readings R1 to R12 (header of tests/unit/venues/flow-events.test.ts and the other new files) are all accepted; R1's
   shape (the lists as {name: hex} records, not exported by name) replaced the first draft's arrays. One main-session
   test: a program name outside the two venues is 'unknown' (the last line of classifyEvent).
3. **Tests first**: written by the test-engineer from s.20 without the new code (D14), checked only against throwaway
   in-memory stubs; on HEAD every new file failed for a missing module, export or field only. Against the code all
   passed on the first run (400 of 400 over the 11 files, the 3b and 3f files included). New:
   tests/unit/fomo/flow-fixtures.ts (the event encoders `tradeEvent`, `buyEvent`, `sellEvent`, `knownEvent` taking each
   length from its own program's table, the C109 rows, synthetic keys only); tests/unit/venues/flow-events.test.ts
   (114: each field at its offset with distinct bytes, `ix_name` n = 0 to 65, k = 0 to 17, the zero quote mint, every
   length edge, the 35-field payload 'short', non-SOL legs decoded, the golden live sizes 398, 399, 413, 411, 409, 500,
   515, 512, 508, 497 and 449 with newer false, classifyEvent keyed by program, the counts, every discriminator =
   sha256("event:" + name), names in one list only and the 9 shared ones, the refusal order, hostile views);
   tests/property/venues/flow-events.property.test.ts (18); tests/unit/ingest/logs-labels.test.ts (12) and
   tests/property/ingest/logs.property.test.ts (2: the labels, `parent` over random invoke forests);
   tests/unit/safety/probe-labels.test.ts (30: a label-named failing program judged 'other');
   tests/unit/venues/labels.test.ts (3); tests/architecture/events-pin.test.ts (18: 3f's declarations byte-identical).
   Changed: import-graph.test.ts (A4 and A12 entries for labels.ts, a canary), fixture-scan.test.ts (A6 entries with
   reasons, ONLY_IN for the two ids, 3 tests). No existing assertion changed.
4. **Planted bugs** (scratchpad mut-3g1.py, on the real code): 45, 43 caught at first. e18 (the multi-hop length check
   loosened to `<`) was equivalent: the loop still compares all n bytes, so a longer name still differs; a stronger
   form (14 bytes compared, mut-3g1b.py) was caught. e36 (the 8-byte floor of classifyEvent removed, and a 7-byte form)
   changes no answer: a shorter payload is read with zero bytes after it, and no listed discriminator ends in a zero
   byte.
5. **What it means today**: nothing calls the flow decoders yet (3g-3's fomo/trades.ts will); the log parser now names
   the two routers and each frame's parent; the probe judges exactly as before.
6. **Checks** (2026-12-21), all exit 0: typecheck; lockfile; the coverage run with the gate, over a scratch checkout
   of exactly this change: 5,037 tests, 5,036 passed, 0 failed, 1 skipped (a storage test that needs a folder another
   user can read, which the scratch checkout is not), 99.66% lines (venues/events.ts 99.79%, its one open line the
   last of classifyEvent, which the main-session test then covered: 115 of 115 in its file; labels.ts 100%;
   ingest/logs.ts 99.22%); the root pytest, ruff, mypy and the guard-hook tests.

### 20.21 As built in step 3g-2 (2026-12-21; reviewed in R4)

Built as s.20.1, s.20.11 and s.20.12 say:
1. **Changes**: new **app/tags.ts** (createTagger and bootTagger, nothing else exported; the key copied and held only in
   the closure; the tagger a frozen object with the one member `tag`), **fomo/addresses.ts** (FOMO's three literals and
   STREAM_LOGS = [marker], both frozen), **fomo/first-seen.ts** (FIRST_SEEN_RULES and FirstSeenBook).
   **core/rng.ts**: newBootKey, its own draw through drawKey (the approval key's draw and filter).
2. **Main-session choices**: bootTagger wipes the drawn key once createTagger has copied it, and makes a new tagger
   each call: the engine must call it once per process (C111). The refusals name the rule, never the key or the bytes.
   A book stamps only a reading at or above its highest stamp; an ignored `see` at the cap evicts nothing.
   The test-engineer's readings R13 to R22 are all accepted. R17: a book is frozen (its private fields still move).
   **R18, a real gap in s.20.1's text**: `#seen in x` alone is true for a subclass, whose own firstSeenMono could
   answer an earlier time and pass createSafety's refusal (P92), so isBook also asks that the prototype is exactly
   FirstSeenBook.prototype. Stricter than the design.
3. **Tests first**: written by the test-engineer from s.20 without the new code (D14); on HEAD every new file failed for
   a missing module or export only. Against the code, with R17 and R18 applied, all passed on the first run. New:
   tests/unit/core/rng-boot.test.ts (5: scripted draws, the approval key as the control), tests/unit/app/tags.test.ts
   (17: known answers from the formula, four in fresh processes) and tests/property/app/tags.property.test.ts (6),
   tests/unit/fomo/first-seen.test.ts (18, one of them the main session's, for R18) and
   tests/property/fomo/first-seen.property.test.ts (3), tests/unit/fomo/addresses.test.ts (3). Changed:
   import-graph.test.ts (A4: first-seen.ts only from app/data-plane.ts and app/engine.ts; A12 entries for the three
   files; app/tags.ts takes createHmac alone from node:crypto; 4 canary tests), fixture-scan.test.ts (addresses.ts's
   three literals against A8's list), rng.test.ts (the export pin gains newBootKey). Nothing loosened.
4. **Planted bugs** (scratchpad mut-3g2.py, on the real code): 39, 37 caught. The two left change no answer: the drawn
   key overwritten with ones instead of zeros (it is gone either way), and the book's own check that a reading is a
   number (Number.isFinite already refuses anything else).
5. **What it means today**: nothing uses these four pieces yet. The vet still reads NEVER_SEEN (3g-7 wires the book), and
   nothing subscribes STREAM_LOGS (3h).
6. **Checks** (2026-12-21), all exit 0: typecheck; lockfile; the coverage run with the gate: 5,095 tests, 5,095 passed,
   99.66% lines (tags.ts, addresses.ts and rng.ts 100%; first-seen.ts 97.10%, its two open lines an empty-map guard
   that cannot be reached); the root pytest, ruff, mypy and the guard-hook tests.

### 20.22 As built in step 3g-3 (2026-12-21; reviewed in R4)

Built as s.20.1, s.20.4, s.20.5 and s.20.10 say:
1. **Changes**: new **fomo/trades.ts** (`tradeOf`, its one run-time export; the types Router, NoUser, FomoLeg, FomoTrade
   and NoteMeta). It imports three of the four files A12 allows it (venues/programs.ts was not needed).
2. **Main-session choices**: the walk from a frame up to its callers follows `Frame.parent` only backwards and at most
   as many steps as there are frames, so a forged list of parents ends it; the answer and everything in it is frozen; an
   event user that is no 32-byte key throws a TypeError (no decoder can give one). The test-engineer's readings R23 to
   R34 (header of tests/unit/fomo/trades.test.ts) are all accepted. **R23 changed the design's text**: a PumpSwap leg's
   amount is in `quoteAmount`, never in `lamports`, until the pool's quote mint is known; s.20.1 had put it in `lamports`
   at once, where a pool quoted in another token would have been read as SOL. s.20.1, L7, s.20.7 and s.20.19 now say so.
   R27: a broken, truncated or unknown note counts one undecoded leg only when the transaction succeeded.
3. **Tests first**: written by the test-engineer from s.20 without the new code (D14); on HEAD every new file failed for
   the missing module only. Against the first draft the tests aimed at R23 failed (the draft followed the old text); with
   R23 applied all passed. New: tests/unit/fomo/trades.test.ts (58), tests/property/fomo/trades.property.test.ts (7:
   random frame trees through the real decoder and parser, notes cut at any line, hostile frames and payloads, a tagger
   that refuses, no address out but the legs' mints and pools), tests/unit/fomo/flow-fixtures.test.ts (12: the note
   builder against the real parser). Changed: flow-fixtures.ts (the note builder, the seven live multi-hop shapes),
   import-graph.test.ts (the A12 entry; a new rule, NAMED_IMPORTS_ONLY, by which trades.ts takes `isOnCurve` alone from
   venues/pda.ts; 3 canary tests). Nothing loosened.
4. **Planted bugs** (scratchpad mut-3g3.py, on the real code): 62, 60 caught. The two left change no answer: a completing
   event looked for in PumpSwap frames too (no PumpSwap event has either name), and DECODE not asking `sizeComplete` (such
   a leg has no token amount, which is asked).
5. **What it means today**: nothing calls `tradeOf` yet (3g-4's ingest/notes.ts will).
6. **Checks** (2026-12-21), all exit 0: typecheck; lockfile; the coverage run with the gate, over a scratch checkout
   of exactly this change: 5,175 tests, 5,174 passed, 0 failed, 1 skipped (a storage test that needs a folder another
   user can read, which the scratch checkout is not), 99.65% lines (trades.ts 98.59%: its four open lines are two guards
   that cannot be reached, a hole in the frame list and an event user that is no key); the root pytest, ruff, mypy and
   the guard-hook tests.

### 20.23 As built in step 3g-4 (2026-12-22; reviewed in R4)

Built as s.20.1, s.20.2, s.20.3, s.20.5, s.20.7 and s.20.11 say. 3g-4, 3g-5 and 3g-6 name each other's types (the reader
writes to 3g-5's FlowSink, the audit judges 3g-4's gaps), so they are one commit.
1. **Changes**: new **ingest/gaps.ts** (GAP_RULES, HARD_GAPS, `createGapLedger`; no run-time import) and
   **ingest/notes.ts** (NOTE_RULES, `createIngest`: tick, pendingPools, learnPools, oldestPendingMono, delivered,
   ledger).
2. **The design's text changed four times, each found by a test or a tester**: P119 (a message that names no kind, so it
   may have been a note), P120 (a dropped note never raises the drain's tip; what it names lifts only the end of the gap
   that ends there), P121 (a gap over a tip that went down holds both ends), R123 (a tag at exactly F - 150 evicted early
   is an overflow too). Each is stricter than the text it replaces.
3. **Main-session choices**: each note is read once, into plain values, before anything is judged, so a hostile getter
   cannot answer twice; a note's counts join the tick's only when the whole note succeeded, so one that throws is
   `unreadable` and nothing else (R121); a gap leaves the outbox only once the flow book took it; the legs of a pool go
   out one at a time, each off the waiting list only once it is out, so a throw loses none (R130); the unreadable count of
   thrown ticks is kept until a tick ends well (R124, R129); events of one code over one interval are one event, so a
   flood stays one event a drain. Readings R40 to R53 (gaps.test.ts, gaps.property.test.ts) and R120 to R134
   (notes.test.ts) are all accepted.
4. **Tests first**: by two runs of the test-engineer from s.20 without the new code (D14); on HEAD the new files failed
   for the missing modules only. Against the first draft of the reader 13 failed: a few were
   stricter than the design and the tester loosened them, the rest were real: legs lost when the book threw during a release, the unreadable count forgotten after two failed ticks, a gap that ended below its own
   start, a tick that threw on an absurd slot, a bad time taken by learnPools, the F - 150 edge. New:
   tests/unit/ingest/gaps.test.ts (107), notes.test.ts (158), stream-fixtures.ts, notes-fixtures.ts,
   tests/property/ingest/gaps.property.test.ts (5), notes.property.test.ts (7), tests/architecture/reader-rules.test.ts
   (10: A12 for both files, A14 with its canaries). Six of the 287 are the main session's: P119 twice, and four after the
   first planted-bug run.
5. **Planted bugs** (scratchpad mut-3g4.py, on the real code): 138, 136 caught; four of these only after their tests were
   added (the last live time over two drops; the legs of a pool leaving together; a bad time beside a good answer; a note
   with no err field). The two left change no answer: an old time asked of the ring (the ring drops such drains itself)
   and `sizeComplete` not asked (such a leg has no token amount, which is asked).
6. **What it means today**: nothing calls the reader yet (3h's engine will, every 250 ms). Two weak spots it leaves are
   in s.20.18, for R4.

### 20.24 As built in step 3g-5 (2026-12-22; reviewed in R4)

Built as s.20.1, s.20.8, s.20.9, s.20.10 (the stream audit) and s.20.12 say:
1. **Changes**: new **fomo/audit.ts** (AUDIT_RULES, COMPLETENESS_RULES, NEVER_EXCUSED, `auditOf`, `touches`,
   `windowCompleteness`; run-time import core/encode.ts) and **fomo/flow.ts** (FLOW_RULES, `createFlowBook`,
   `minuteRecordOf`; run-time import fomo/audit.ts).
2. **Main-session choices**: closed gaps of one code (and coin) that touch or overlap are kept as one, holding the time
   and the slots of both, an unknown slot staying unknown: never looser, and a stream that keeps dropping cannot grow the
   list. A window's judgement is kept for one moment and one context, because every coin's windows are the same spans; a
   coin with an eviction of its own is always judged alone. `touches` is one more export than s.20.1 had. Readings R60 to
   R78 (audit.test.ts, flow.test.ts, audit.property.test.ts) are all accepted; R77 corrected s.20.9's list of properties
   and R78 (with P121) added a line to its step 6.
3. **Tests first**: by the test-engineer from s.20 without the new code (D14); on HEAD the new files failed for the missing
   modules only. New: tests/unit/fomo/audit.test.ts (41), flow.test.ts (59, four of them the main session's after the
   planted bugs), flow-window-fixtures.ts (builders and a slow second implementation),
   tests/property/fomo/audit.property.test.ts (6), flow.property.test.ts (7), import-graph.test.ts (A12 for audit.ts,
   flow.ts and anchors.ts, A15, 3 canary tests). One older control in import-graph.test.ts used fomo/flow.ts as a file
   that may load fomo/addresses.ts; A12 now forbids that, so the control names another file. Nothing loosened.
4. **Planted bugs** (scratchpad mut-3g5.py, on the real code): 106, 104 caught; six of these only after their tests were
   added (an answer kept for another ring or another waiting leg; a joined gap's first or last slots; an eviction's gap
   with no length; a leg already too old). The two left change no answer: a shorter segment cutting the range (segments
   never overlap) and an answer kept at a new time (the span holds the time).
5. **What it means today**: nothing writes to the book yet (3h wires it to the reader and to the snapshots).

### 20.25 As built in step 3g-6 (2026-12-22; reviewed in R4)

Built as s.20.1 and s.20.10 say:
1. **Changes**: new **fomo/anchors.ts** (`anchorOf`, `ratioBps`, BASELINE_RULES, `createBaselines`, FOMO_SIGNAL_RULES,
   `createFomoSignal`; no run-time import).
2. **Readings** R90 to R107 (anchors.test.ts) are all accepted. The ones that decide a number: the rate is floor(notes x
   60,000 / live ms), the live minutes not rounded first (R92); one bad minute spoils its hour (R94); the 7 days and the
   24 hours are measured from the start of the hour asked about (R95); an audit that comes in the step where the 60
   minutes run out is judged first (R105); the 60 minutes clear `coverage-low` but not the run of low audits (R106).
3. **Tests first**: by the test-engineer from s.20 without the new code (D14); one slip in a test (10 a minute for 9) was
   the tester's and is mended. New: tests/unit/fomo/anchors.test.ts (107), tests/property/fomo/anchors.property.test.ts (5).
4. **Planted bugs** (scratchpad mut-3g6.py, on the real code): 84, all caught.
5. **What it means today**: FOMO_SIGNAL is open whatever it is fed (`drops-unmeasured`, C110), so crowd flow stays out of
   every decision until the drop rate is measured where the bot will run.

**Checks of 3g-4 to 3g-6 together** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly
this commit: 5,690 tests, 5,689 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.67%
lines (notes.ts 99.65%, one guard no trade can reach; the other four 100%); root pytest, ruff, mypy, guard-hook tests.

### 20.26 As built in step 3g-7 (2026-12-22; reviewed in R4)

Built as s.20.1, s.20.11, s.20.12 and s.20.19 say; with it the 3g code is complete:
1. **Changes**: **app/data-plane.ts** only: SafetyWiring gains `firstSeen: FirstSeenBook`; createSafety reads it once,
   throws a TypeError that names it unless `FirstSeenBook.isBook`, before anything is built, and hands that book to the
   vet in place of NEVER_SEEN, which stays exported for tests.
2. **Main-session choice**: the draft wrapped the book in a view without `see`; dropped for the design's text (the book
   itself): the vet's type shows only the reading member, the book is frozen, and A14 keeps `see` to the stream reader.
3. **Readings** R150 to R159 are all accepted. Those that say more than the design did: a replay ten times faster gives
   the same snapshots for notes that arrive where both loops drain; for the rest a gap reaches further back and a coin
   looks up to one drain younger, never the other way (R152); the 20-slot shuffle (R153, s.2.3 item 3 corrected); a
   window of a payload that reads as a number under 39 digits is not searched for as decimals, since a real amount can
   equal it (R156); every text in what 3g hands on is one of its codes (R157); the 1 ms edge of the expiry is P114's
   (R158).
4. **Tests first**: by the test-engineer from s.20 without the new code (D14); on the tree before the wiring 10 of the 42
   data-plane tests failed, all for the missing wiring. No assertion was loosened: four now ask for the book where they
   asked for NEVER_SEEN or for the old list of members, and NEVER_SEEN's export is required where it was allowed. New:
   tests/property/ingest/replay.property.test.ts (9, against a slow second implementation, so that two wrong replays
   cannot agree), no-address.property.test.ts (10: C61, seven of them canaries), tests/unit/ingest/reader-expiry.test.ts
   (4), leak-scan.ts, replay-fixtures.ts. C61's notes make no `dedupe-overflow` and no `mint-evicted` gap (they need
   20,000 notes and 2,000 coins).
5. **Planted bugs** (scratchpad mut-3g7w.py, mut-3g7r.py, on the real code): the wiring 12, all caught; the pipeline
   against the replay, expiry and C61 tests: 9, 8 caught there and the ninth (a pool asked for again on every
   trade, which no replay can see) by notes.test.ts.
6. **What it means today**: a coin the stream has seen for 3 minutes now passes 'age' and stops at 'cost-rule' (the kept
   rent is unknown, C93), still before the probe, so P74 holds: no simulated sale is sent in production. Nothing builds
   the safety service yet; 3h's engine will, with one book for it and the reader, on one clock (C111).

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit: 5,720
tests, 5,719 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.67% lines (data-plane.ts
100%); root pytest, ruff, mypy, guard-hook tests.

## 21. The 3h design detail (reviewed in R4)

Architect, 2026-12-22. Design only, no code. Facts used: VERIFIED_FACTS s.2 (the public endpoint's limits), s.9 and s.10
(the client; getSignaturesForAddress: limit 1 to 1,000, about 242 B an entry in one sample), s.19 (stream rates, new pools
per 5 s, anchors, drops, and "Page sizes at limit 1,000", 2026-12-22). Code read at HEAD ca11241: app/ engine, data-plane,
pool-reader, approve-tx, paper-step, slots, time-guard, faults, telegram-loop, snapshot; risk/blocks.ts; chain/ client,
events, ws, budget, limits, rpc; ingest/ notes, gaps; fomo/ audit, flow, anchors, first-seen; safety/ cache, vet, deploy,
probe, policy; core/clock.ts; tests/architecture/import-graph.test.ts. Where this section and s.5.4, s.6 (diagram c), s.8,
s.9, s.18.12, s.19.16 or s.20.17 differ, this section wins. All "ms" times are the injected monotonic clock unless "wall"
is said.

What 3h builds: the timers that run what 3e, 3f and 3g built, the breakers of RISK_POLICY s.8 that come from data, the
alerts, and the engine's wiring. It adds no strategy, no order, no key, no migration (3i) and nothing live.
**Honest status after 3h:** the bot can watch the chain and FOMO's stream for hours and say whether an entry would be
allowed. No entry can happen: no strategy exists, `drops-unmeasured` holds crowd flow off (C110), every vet stops at
'cost-rule' (C93, P74), and nothing in cli/ starts the engine (part 2).

### 21.1 What the older design had wrong

1. **The anchor reads** (s.5.4, s.9, s.20.17: three getSignaturesForAddress together every 2 min). METHOD_TABLE's 3 / 2 / 0
   leaves P3 **one** per 10 s, so two of three would be denied every time. They are spaced (21.6).
2. **Rent, genesis and block time are 1 per 10 s, P0 only.** Three rent sizes read together would deny our own P0 reads,
   and a P0 denial opens RPC_ERRORS. They are spaced (21.6).
3. **C91's clearing of a deploy change cannot work as built.** A latched program rejects at the vet's first check, so no
   probe runs that could turn the self-test green; the deploy watch has no way to accept a new slot; createSafety does not
   show `selfTest`; and until C93 no probe runs at all. Decided in 21.4: such a change stays latched for the process.
4. **s.5.4's "one probe on that venue passes" is looser than RISK_POLICY s.8** ("self-test passes 30 min"). RISK_POLICY wins.
5. **RISK_POLICY s.7's 5 minutes after a breaker closes** (`BreakerState.until`) are nowhere in s.5.4. Added to every breaker.
6. **"chain-health wraps the read client"** (s.5.4, s.11): a wrapper would have to call `simulate`, which A3 allows in
   safety/probe.ts only. The client reports its outcomes itself (21.2).
7. **P1 and P2 denials**: s.5.4 counts "each P0 to P2 result"; RISK_POLICY s.8 and chain/client.ts's FAILURE_RULES comment
   count a denial for P0 only. RISK_POLICY's reading is kept (P123).
8. **C100 wants `curve-progress` split by the mayhem flag**, but that CheckResult carries none (21.8).
9. **C89's length**: a `tlv-malformed` reject holds `why` and `at`; the 357 is in the same verdict's 'token-program' pass.
10. `needsClusterCheck()` is false once the client is latched on a wrong cluster, so CLUSTER also reads `chain-wrong-cluster`.
11. **getSlot at P0**: CHAIN_DESIGN s.8's polling every 2 s (5 per 10 s) plus one chainTime and its retry make 7, over the
    cap of 6. 3h polls nothing; part 2 must share the plan (C117).
12. PaperEngineOptions takes `rent` and `breakers` ready-made, but both need the guard, feed and latch the engine makes.

### 21.2 Interfaces

```ts
// ---- chain/client.ts (3h-1): one outcome per request made or refused; never throws into a read
export interface ReadOutcome {
  readonly method: ReadMethod; readonly feature: Feature; readonly priority: Priority;
  readonly failure: ChainFailure | null;      // null: answered (chainTime's skipped or missing block too, R165, 3h-1)
  readonly bytes: number }                    // decoded bytes settled; 0 when nothing was sent
export interface OutcomeSink { outcome(o: ReadOutcome): void }
// ReadClientOptions gains `readonly outcomes?: OutcomeSink` (createDataPlane always passes one)

// ---- app/loops.ts (3h-2): one timer chain. Pure
export type LoopName = 'tick' | 'health' | 'p0' | 'p3';
export interface LoopOptions { readonly name: LoopName; readonly everyMs: number; readonly timers: Pick<Timers, 'after'>;
  readonly mono: MonoClock; step(): void | Promise<void>; threw(name: LoopName): void }
export interface Loop { start(): void; stop(): void;
  beatMs(): number | null;                    // when the last step ended without a throw; start() sets it; null before
  busySinceMs(): number | null;               // when the step now running began
  stats(): { readonly steps: number; readonly throws: number; readonly latestMs: number } }  // latestMs: the worst lateness
export function createLoop(o: LoopOptions): Loop;

// ---- app/chain-health.ts (3h-2): P0 to P2 results. Runtime imports: chain/client.ts (classifyFailure) only
export const CHAIN_HEALTH_RULES: { readonly windowMs: 120_000; readonly shareOneIn: 5;
  readonly tokenWindowMs: 1_800_000; readonly tokenMin: 5; readonly tokenShareBps: 5_000 };
export interface ChainEvidence { readonly rpcBad: boolean; readonly rpcFailed: boolean; readonly behind: boolean;
  readonly bug: boolean; readonly tokenHigh: readonly ReadMethod[] }
export interface ChainHealth extends OutcomeSink {
  take(): ChainEvidence;                      // rpcFailed, behind, bug and a P0 denial: since the last take
  counts(): ChainCounts }                     // written out below
export function createChainHealth(o: { readonly mono: MonoClock }): ChainHealth;

// ---- app/health.ts (3h-2 the breakers, 3h-3 the alerts and counts)
export const HEALTH_RULES: { readonly quietMs: 300_000; readonly staleSlotMs: 5_000; readonly beatMs: 5_000;
  readonly dataClearMs: 60_000; readonly rpcClearMs: 300_000; readonly venueClearMs: 1_800_000;
  readonly decodeClearMs: 1_800_000; readonly decodeWindowMs: 600_000; readonly decodeLiveBps: 7_500;
  readonly decodeBelowBps: 2_000; readonly clusterOverdueMs: 600_000; readonly venueEvents: 5;
  readonly venueWindowMs: 600_000 };
export interface HealthSources {
  readonly mono: MonoClock; readonly clock: Clock; readonly guard: VerdictGuard;
  readonly stream: Pick<StreamClient, 'stats' | 'recycle'>; readonly slots: Pick<SlotFeed, 'currentSlot'>;
  clusterDue(): boolean;                      // ReadClient.needsClusterCheck
  selfTest(v: ProbeVenue): 'green' | 'not-green'; voidVenue(v: Venue): void;
  beats(): { readonly tick: number | null; readonly health: number | null };
  openPositions(): number | null;             // null or a throw: treated as "some are open"
  readonly latch: Pick<EntryLatch, 'set'>; readonly alerts: AlertSink; readonly log: HealthLog;
  readonly limiter: AlertLimiter }            // from 3h-3 on; the plane's one limiter
export interface HealthLog { change(c: { readonly breaker: BreakerName; readonly venue: ProbeVenue | null;
  readonly to: 'open' | 'quiet' | 'closed'; readonly why: string }): void }    // codes only; wired in part 2 (C119)
export interface Health extends BreakerSource, ChainEvents {
  readonly outcomes: OutcomeSink; readonly notes: VenueNotes & DeployNotes & ProbeNotes;
  reported(c: SlotChannel): void;             // each slot report, before the feed gets it
  clusterOk(): void;                          // a verifyCluster that answered mainnet-beta
  ingested(c: IngestCounts, streamLive: boolean, feedKnown: boolean): void;   // either false: DATA_STALE tripped (P132, P140)
  decodeBaseline(b: Bps | null): void;
  signal(s: FomoSignal): void; threw(l: LoopName): void;
  entryRefusal(k: 'token-expired' | 'money-check-stale'): void;  // callers: part 2 (C119)
  step(): void; breakers(): readonly BreakerState[]; counts(): HealthCounts }
export function createHealth(s: HealthSources): Health;

// ---- app/health-alerts.ts (3h-3). Pure
export const CHAIN_ALERTS: Readonly<Record<ChainEventCode, 'count' | AlertSeverity>>;   // all 28 codes (21.7)
export type AlertKey = ChainEventCode | 'chain-event-unknown' | `chain-p0-blind:${ReadMethod}`   // every key there is
  | 'health-bug' | `health-loop-bug:${LoopName}` | `loop-stuck:${'p0' | 'p3'}` | 'logs-missing' | 'stream-share-recycles'
  | `token-refusals:${ReadMethod}` | `venue-events-newer:${ProbeVenue}` | 'vet-stuck' | 'sell-disabled'
  | 'flow-shared-suspects' | 'audit-page-too-large' | 'slot-unknown-positions' | 'slot-one-channel'
  | 'entry-expired-slot-known' | 'money-check-stale';
export interface AlertLimiter { send(a: Alert & { readonly code: AlertKey }, key?: AlertKey): boolean;   // true: sent
  suppressed(): number }                      // 1 per key per 600,000 ms; no key given: the alert's code
export function createAlertLimiter(o: { readonly mono: MonoClock; readonly alerts: AlertSink; readonly latch: EntryLatchSet }): AlertLimiter;

// ---- app/vet-tally.ts (3h-3). Pure
export interface VetTally { wrap(s: SafetyService): SafetyService; runningMs(): number | null; counts(): VetCounts }
export function createVetTally(o: { readonly mono: MonoClock }): VetTally;

// ---- app/data-jobs.ts (3h-4): what to read next. Pure, no clock of its own: every call takes the time
export type P0Job = { readonly kind: 'cluster' } | { readonly kind: 'clock' } | { readonly kind: 'rent'; readonly bytes: 0 | 165 | 170 };
export type P0Result = 'ok' | 'failed' | 'none' | 'ahead-of-feed';
export interface P0Plan { next(now: number, clusterDue: boolean): P0Job | null;
  done(j: P0Job, r: P0Result, now: number, retryAtMs: number | null): void; blocked(on: boolean): void }
export function createP0Plan(): P0Plan;
export type P3Job = { readonly kind: 'marker' | 'signer' | 'fee-account'; readonly limit: number } | { readonly kind: 'pools' };
export interface P3Plan { next(now: number, s: { readonly ready: boolean; readonly pendingPools: number }): P3Job | null;
  done(j: P3Job, r: 'ok' | 'too-large' | 'failed', now: number): void; markerLimit(): number }
export function createP3Plan(): P3Plan;
export interface RentBook { learn(bytes: 0 | 165 | 170, v: Lamports): void; readonly rent: RentSource & AccountRent }
export function createRentBook(o: { readonly mono: MonoClock }): RentBook;

// ---- app/data-plane.ts (3h-5)
export interface DataPlaneOptions {
  readonly endpoint: ProviderEndpoint; readonly transport: HttpTransport; readonly socket: SocketFactory;
  readonly timers: Timers; readonly mono: MonoClock; readonly rawWall: WallClock; readonly clock: Clock;
  readonly time: { readonly guard: VerdictGuard; note(r: ChainTimeReading): void }; readonly slotFeed: SlotFeed;
  readonly latch: EntryLatch; readonly alerts: AlertSink; readonly log: HealthLog; readonly tagger: Tagger;
  readonly random: UnitInterval; tunables(): Tunables; openPositions(): number | null }
export interface DataPlane { start(): void; stop(): void;
  readonly breakers: BreakerSource; readonly rent: RentSource & AccountRent;
  readonly safety: SafetyService; readonly pools: PoolReader;
  crowd(mint: Address): CrowdFlowSnapshot | null; mints(): readonly Address[];
  entryRefusal(k: 'token-expired' | 'money-check-stale'): void; report(): DataPlaneReport }
export function createDataPlane(o: DataPlaneOptions): DataPlane;
export function createSafety(w: SafetyWiring): SafetyService & Pick<ProbeService, 'selfTest'>;   // the selfTest is new

// ---- app/engine.ts (3h-6)
// PaperEngineOptions: `rent` leaves; `data: Pick<DataPlaneOptions, 'endpoint' | 'transport' | 'socket' | 'timers'>` and
// `log: HealthLog` come; `breakers` stays and is JOINED to the data plane's, never instead of them.
// PaperEngine gains `readonly data: DataPlane`; close() first stops it.
export interface ShadowOptions { readonly data: PaperEngineOptions['data']; readonly wall: WallClock; readonly mono: MonoClock;
  readonly slotOptions: PaperEngineOptions['slotOptions']; readonly tunables: Tunables; readonly maxVets: number }  // 0 to 40
export interface ShadowRun { stop(): void; report(): ShadowReport }
export function startReadOnlyShadow(o: ShadowOptions): ShadowRun;
```
**The reports**, each type in the file of the function that returns it:
```ts
// A Record has every key from the start, at 0; a Partial only the keys that were counted. All since construction.
export interface ChainCounts {
  readonly read: { readonly answered: number; readonly failed: number };       // P0 to P2; a denial is in neither
  readonly denied: { readonly P0: number; readonly P1: number; readonly P2: number };              // RPC_ERRORS; P123
  readonly token: Readonly<Partial<Record<ReadMethod, number>>>;               // P0 to P2, class 'TOKEN' (C55)
  readonly background: { readonly answered: number; readonly failed: number;   // P3 and P4 (C49)
    readonly denied: Readonly<Partial<Record<DenyReason, number>>> };
  readonly httpBytes: number;                                                  // the sum of ReadOutcome.bytes
  readonly simulations: number }              // outcomes of simulateTransaction, any priority, refused ones too: must be 0

export type BreakerKey = 'data-stale' | 'fomo-signal' | 'decode' | 'rpc-errors' | 'provider-blocked' | 'cluster'
  | 'venue-changed:pump-curve' | 'venue-changed:pumpswap' | 'clock';
export interface HealthCounts {
  readonly events: Readonly<Record<ChainEventCode, number>>;                   // C5
  readonly breakers: Readonly<Record<BreakerKey, {
    readonly trips: number;                   // closed to open, the start's too; opening again while quiet is not a new one
    readonly openMs: number; readonly quietMs: number }>> }                    // up to the moment of the call

export interface VetCounts {
  readonly vets: number; readonly passed: number;                              // verdict objects, each once, busy ones too
  readonly codes: Readonly<Record<string, number>>;   // 21.8's keys: +1 a verdict; `unfit:<why>` adds its number of holders
  readonly lossBps: Extent; readonly moveBps: Extent }                         // from the probe's check, passed or not (C103)
export interface Extent { readonly count: number; readonly highest: number | null }                // null: none counted

export interface DataPlaneReport {
  readonly runMs: number;                     // since start(); 0 before it; it stands still after stop()
  readonly chain: ChainCounts; readonly health: HealthCounts; readonly vets: VetCounts;
  readonly pools: PoolReadCounts;             // app/pool-reader.ts, as it is (C68)
  readonly ingest: IngestCounts;              // ingest/notes.ts, as it is: the sums over tick and learnPools
  readonly gaps: Readonly<Record<Exclude<GapCode, 'mint-evicted'>, number>>;   // the sum of `count`; an open gap once
  readonly stream: { readonly bytes: number; readonly reconnects: number; readonly shareRecycles: number };
  readonly audits: { readonly done: number;                                    // those with a coverage
    readonly skipped: Readonly<Record<NonNullable<StreamAudit['skipped']>, number>>;
    readonly lowestBps: number | null; readonly medianBps: number | null;      // over the last 720 done; null: none
    readonly markerLimit: number };
  readonly windows: Readonly<Record<1 | 5 | 15, Readonly<Record<CompletenessWhy, number>>>>;       // the minute sample
  readonly signal: Readonly<Record<FomoSignalReason, { readonly opened: number; readonly openMs: number }>>;   // C115, s.21.20
  readonly sharedSuspectsHighest: number; readonly firstSeen: number;          // firstSeen: the book's size now
  readonly clockAheadOfFeed: number;                                           // chainTime's 'ahead-of-feed' (C16)
  readonly loops: Readonly<Record<LoopName, { readonly steps: number; readonly throws: number; readonly latestMs: number }>>;
  readonly alertsSuppressed: number }

export interface ShadowReport { readonly data: DataPlaneReport;
  readonly alerts: Readonly<Record<string, number>> }                          // by Alert.code, as the sink got them
```
- Windows: judged = the sum of the nine whys, gapFree = 'gap-free', complete = 'gap-free' + 'audited'; so only the whys
  are there. An even number of audits: the median is the lower of the middle two.
- `gaps`: the data plane counts in the FlowSink it hands to createIngest, after the flow book took the gap. An open gap
  (`toMono` null) counts when it opens, not again when it comes back closed (same code and `fromMono`). 'mint-evicted' is
  made inside the flow book and never passes there: left out rather than shown as a false 0.
- `stream.bytes`: the sum of what the stream client gives `chargeStream`, counted in the one-function object it gets.

`EntryLatchSet` is `Pick<EntryLatch, 'set'>`. Every returned object is frozen, the reports in depth; they hold numbers and
fixed codes only. A TypeError at construction for a missing part;
after that no exported function throws, except createLoop's `step` errors, which it catches.

**Construction, in this order, inside createDataPlane** (this ends the cycle of 21.1 item 12): governor -> limiter -> health (its
sources are closures over what follows) -> stream client (`logs: STREAM_LOGS`, slots = the recording reporter below) -> read
client (`wall: rawWall`, as the guard's; `outcomes: health.outcomes`) -> first-seen book, flow book, ingest, baselines,
signal -> rent book -> createSafety -> tally -> pool reader -> loops. The engine calls it after the boot and the fault sink,
before `deps` is frozen, inside the try that closes the database on a throw.
- The recording reporter calls `health.reported(channel)` and then `slotFeed.report`. app/slots.ts is unchanged.
- **C106**: `const client: ReadClient` goes whole to `probeClient`, as a property of a literal typed SafetyWiring, and
  nowhere else. The vet gets `Pick<ReadClient, 'accounts' | 'programAccounts'>`, the pool reader and the pool jobs
  `Pick<.., 'accounts'>`, the P0 loop `verifyCluster, needsClusterCheck, chainTime, rentExemptMinimum`, the P3 loop
  `recentSignatures`: each a new object of arrow functions, so at run time too it has no `simulate` and no `transaction`.

### 21.3 The loops (point 1)

`engine.data.start()` starts the stream client and the four loops; the process entry (part 2) or the shadow calls it. A
data plane never started has null beats, so DATA_STALE is open. `stop()` (from `close()`) cancels every timer, stops the
stream, and is final.

| Loop | Every | One step |
|---|---|---|
| tick (sync) | 250 ms | feed slot F = currentSlot(). F known: `ingest.tick({notes: drainLogs(500), stats, asked: 1, feedSlot: F, monoMs})`. **F null: the same call with `notes: []`, and the notes stay in the stream's queue** (P132). Then `health.ingested(counts, state is 'live', F known)`, and the minute's sums |
| health (sync) | 1 s | `health.step()`. Every 10 s also (the first 10 s after the start: 3h-5, R270): the FOMO_SIGNAL step, `decodeBaseline`, and `ruleVersionOf(tunables())`: changed -> `safety.voidAll()` (C91). Every 60 s also: `baselines.minute`, and the window sample of 21.9 |
| p0 (async) | 1 s | at most one job of the P0 plan |
| p3 (async) | 1 s | at most one job of the P3 plan |

**Held notes (P132).** Notes held while F is null get the time of the drain that takes them (as R152 says of drains), so
their legs look younger than they are. How much: a note 150 slots below F becomes a `stale-note` gap, which is about 33 s
at s.19's 4.61 slots/s, and 60 s if the chain ran at 2.5. Harmless, because a null slot opens DATA_STALE. The tick itself
says so (`feedKnown` false), so a null too short for the 1 s health step counts too, and a note is only ever held by a tick
that said it. No entry then passes for at least 6 minutes after the last such tick (60 s + 5 min). By that time the 1 and 5
minute windows no longer hold those legs; a 15 minute window can hold one for that half minute past its true time.

Rules of createLoop, all on injected clocks:
- `start()`: beat = now, first step through `after(0)`. A second start, or a start after stop, does nothing.
- The next `after(everyMs)` is set only when the step has ended (its promise settled), so a loop never overlaps itself. No
  catch-up: a loop that comes late runs one step, not the ones it missed. Lateness = now minus the due time.
- A step that throws or rejects: `threw(name)` once, in its own try/catch; the beat is not moved; the loop goes on.
- A step that ends after stop() sets no timer. A timer that fires after stop() does nothing.
- An `after` that throws: `threw(name)`; that loop is dead, and its beat or the evidence it fed goes stale.

**A throw in any loop** -> `health.threw`: DATA_STALE is tripped (open for at least 60 s) and the alert
`health-loop-bug:<name>` ('bug', limited). A 'bug' alert, not the latch: s.8's row for a tick that throws. An `our-bug`
result of the read client is the latch 'bug' (C6), at any priority.
**Behind, dead or asleep**: `breakers()` reads the tick's and the health loop's beats itself: 5,000 ms old or more, or null
-> DATA_STALE. So a process frozen by a long computation, or a PC that slept, refuses entries at its first call after
waking, before any loop has run. A p0 or p3 step running for 60 s raises `loop-stuck:<name>` ('warn'); what it feeds
fails closed by itself: the clock at 10 min, the cluster check at 10 min overdue, rent at 25 h, the audit by its age.
**A PC that sleeps**: whether the monotonic clock runs during sleep on the owner's Windows PC or the VPS is UNVERIFIED (C120).
If it runs, the beats and the slot are old: DATA_STALE. If it stands still, the wall clock has moved over 10 s against it:
the guard's 'wall-mono-skew', a HALT only the owner lifts once part 2's observation stores it (existing rule, not
loosened). Both stop entries.

### 21.4 The breakers (point 2)

One rule for all. A breaker is a **cell** with `badAt` (the last time its evidence was bad) and `clearMs`:
- open (`until: null`) while now - badAt < clearMs, or while its evidence is bad now;
- then quiet for 300,000 ms: `until` = ceil(clock.now() + the quiet time left); an unreadable wall clock gives null;
- then absent from the list.

`trip` sets badAt = now whatever the state. `touch` sets it only while the cell is open (at the last look, or tripped since:
3h-2, R214). What is told (an event, a note, a tick, a signal) counts from the moment it was told, and what is told while
no clock can be read counts from the first look that can (R210, R212). A clock that goes back keeps it open.
`breakers()` and `step()` both call the same `refresh()`: it takes the new evidence and reads the live sources at that moment,
so nothing waits for the next health step.

Scopes, as risk/blocks.ts's BreakerScope: "all" = `{kind: 'all'}`; "crowdflow" = `{kind: 'strategy', strategy: 'crowdflow'}`;
"that venue" = `{kind: 'venue', venue: 'pump-curve'}` or `{kind: 'venue', venue: 'pumpswap'}`.

| Breaker, scope | Trips (T) and touches (t) | clearMs |
|---|---|---|
| DATA_STALE, all | T: stream state not 'live' (P140); a tick whose `streamLive` or `feedKnown` is false; `lastSlotAtMs` null or now - it >= 5,000; currentSlot() null; a beat null or >= 5,000 old; a loop threw; class DATA_STALE from a P0 to P2 result ('stale', 'node-behind'); `chain-our-bug` **with no method** (the stream's, C10) | 60,000 |
| RPC_ERRORS, all | T: counted failures x 5 > counted results in (now - 120,000, now]; any P0 denial. t: any counted failure | 300,000 |
| PROVIDER_BLOCKED, all | T while blocked: from `chain-blocked` to `chain-unblocked` | 0 |
| CLUSTER, all | T while: no `clusterOk` in this run; `chain-wrong-cluster` seen (for good); no `clusterOk` since the last `chain-unblocked`; `clusterDue()` true for 600,000 ms or more | 0 |
| CLOCK, all | T while guard.verdict(clock.now()) is not 'trusted' (the one verdict with the action 'none' in VERDICT_ACTIONS; 3h-2), **read at the call** (C13); a throw counts as bad | 0 |
| VENUE_CHANGED, that venue | T: `deployChanged` (and then T at every refresh until the process ends); `layoutNewer`; `builderSuspect`; five or more `venue.unknown` of that venue in (now - 600,000, now]. t: `selfTest(venue)` not 'green' | 1,800,000 |
| FOMO_SIGNAL, crowdflow | T while the last signal's `open`, or no signal yet | 0 |
| DECODE, crowdflow | T: judged and low. t: not judged | 1,800,000 |

- **RPC_ERRORS counts** (P0 to P2 only, by classifyFailure): an answer, or the class 'DATA_STALE' (a result that opens
  DATA_STALE itself), is a result; the class 'RPC_ERRORS' is a result and a failure; a P1 or P2 **denial** (our own governor
  said no) is tallied and is neither (P123); 'TOKEN', 'PROVIDER_BLOCKED', 'CLUSTER', 'STOPPING' are neither; 'BUG' sets the
  latch. No minimum sample: one failure alone opens it. A P3 or P4 outcome goes to its own tally and changes nothing else.
  chainTime's 'not-readable' is an answer (3h-1, R165): CHAIN_DESIGN s.23 and s.26 keep it out of RPC_ERRORS (risk 7).
- **DECODE**: over the ingest counts of the last 600,000 ms. Judged when the plane has run 600,000 ms, the stream was live
  for at least 75% of them, the legs are 1 or more, and there is a baseline. Low: decoded x 10,000 <= (baseline - 2,000) x
  legs, in integers. With no baseline it never opens; crowd flow then waits by `baselineReady` (C114).
- **VENUE_CHANGED** on each change from closed or quiet to open: `voidVenue`. Clearing (c), (b), (d) follows RISK_POLICY: the
  self-test green at every refresh for 30 minutes and no new evidence. In production that cannot happen before C93 (no
  probe runs), so until then an open VENUE_CHANGED lasts until a restart. A restart does not hide it: a deploy change is
  found again by the first vet; an entry needs a fresh read (a 'newer' layout refuses itself) and a passed probe (which is
  the self-test). A deploy change (a) stays latched even with a green self-test: stricter than C91 (carried, C118).
- **No breaker waits on a P3 read** (C49): the audit reaches only FOMO_SIGNAL, whose own rules (s.20.10) clear audit reasons
  after 60 minutes without one.
- `breakers()` never throws. If `refresh` throws or the monotonic clock is not finite, the answer is one DATA_STALE, all,
  `until: null`, with the limited alert `health-bug` ('bug'), and it trips DATA_STALE (3h-2, R211: else entries would be
  back at once, without the 5 minutes of RISK_POLICY s.7). An `our-bug` result sets the latch before the read's caller goes on
  (R215: the gates read the latch before they ask `breakers()`). Order: BREAKER_NAMES; for VENUE_CHANGED pump-curve then pumpswap.
- Not computed here: TELEGRAM_DOWN and RESOURCES (part 2 joins them through the `breakers` option, C119; the beats are a
  stricter part of RESOURCES), PRICE_DIVERGENCE (Phase 4), SEND_FAILURES (Phase 8).
- **The join**: the engine's `breakers()` is the plane's list, then the option's, nothing merged or dropped. If the option
  also reports one of the plane's names (two DATA_STALE, say), both entries are there: entryBlocks and the buy gate refuse
  while either applies (the union), and entryBlocks names the breaker once. So the option can add a block, never end one.
  If the joined source throws: the plane's list, then one DATA_STALE, all, null.

### 21.5 The start (point 3) and the exits (point 4)

DATA_STALE, RPC_ERRORS, CLUSTER, CLOCK and FOMO_SIGNAL begin with badAt = the moment of construction. PROVIDER_BLOCKED,
VENUE_CHANGED and DECODE begin closed: nothing was refused yet; an entry needs a vet, whose first check reads the deploy
slots; crowd flow is held by FOMO_SIGNAL.

| After start | Still open, and why | Quiet until |
|---|---|---|
| 0 to about 3 s | all five: no slot, no cluster check, no clock reading, no FOMO signal; rent unknown, so T1 also refuses by itself | |
| about 1 min | DATA_STALE closes after 60 s with the slot moving; CLUSTER closed at its first good check; CLOCK closed at the first block-time reading (about 16 s: the first try usually finds no slot yet) | about 6 min |
| 5 min | RPC_ERRORS closes with no counted failure | **10 min: the first moment any entry could pass** |
| 2 to 3 hours | `baselineReady` (two full UTC hours; s.20.10) | |
| until C110 | FOMO_SIGNAL (`drops-unmeasured`) | |

**Exits** never ask any of this. Guaranteed by: approveExitTx and exit-step.ts read no breaker and no latch; the executor
gives exits NEVER_ASKED; exits' pool reads are P0 through the pool reader, which has no gate of its own; the P0 plan is one
request at a time, far under every P0 cap (21.6). Tested in 3h-6: a paper exit is approved with every breaker open, the
latch set, `breakers()` replaced by a function that throws, and the data plane stopped; and a P0 pool read is granted in
the 10 s after each kind of P0 job, while the P3 loop holds a request.

### 21.6 The reads, their spacing and the 1,000-entry page (points 5 and 8)

**The P0 plan.** One job at a time; ranks cluster, clock, rent. All waits run from the end of the last try of that kind.
- cluster: at once; while never good, or `clusterDue`, or not good since an unblock: every 15,000 ms. While blocked it is the
  only job, every 60,000 ms: the governor refuses it until 15 minutes are over, then it is the probe that finds the
  provider open again. No other job runs before the first good check.
- clock (`chainTime`, P0 'clock'; every reading goes to `time.note`): 300,000 ms after a 'time' reading; after `none`
  15,000 ms while no 'time' reading ever came, else 60,000 ms. After 'ahead-of-feed' one try 3,000 ms later (C12), then as
  after any `none`. The retry costs one getSlot: chainTime answers 'ahead-of-feed' before it asks for the block time.
- rent: 165, 170, 0, each try 15,000 ms after the last rent try of any size; asked again at 86,400,000 ms old; given out
  while under 90,000,000 ms old, then null. `rentFor(165)` is `wsolHelperRent()`; any other size is null.
- A denial's finite `retryAtMs` moves that kind's next try to it, at most 60,000 ms ahead and never sooner than the rule above.

**The P3 plan.** `ready` = a good cluster check and not blocked. A due page goes before pools.
- pages: a cycle begins every 120,000 ms (counted from the last cycle's start; a late one begins at once, none is made
  up): marker at markerLimit(), signer at 100 no sooner than 15,000 ms after the marker's end, fee account at 100
  15,000 ms after the signer's. Features: marker 'audit', the others 'anchors'. A cycle still running when the next is due
  is finished first, and the next marker too waits 15,000 ms after the last page's end (3h-4, R190: without it the
  governor refuses a marker that follows a late page).
- At the marker's end: `auditOf` with the feed's slot and state of that moment; the segment is kept 1,200,000 ms. After the
  fee account's end: the two ratios, `baselines.audit` when one is known, and one AuditResult for the next signal step.
- pools: `pendingPools()` not empty and 5,000 ms since the last pools read: one `accounts` call at P3 'crowdflow', then
  `learnPools` (a missing account: owner and data null; any failure: 'failed').

**The page that is too large.** s.19 "Page sizes at limit 1,000" (2026-12-22): 8 pages of 223,617 to 224,713 bytes, 85.3 to
85.7% of the method's 262,144-byte cap; 6 to 33 failed entries a page, no memo, the longest entry 269 bytes. So a page
goes over only if almost every entry failed or many carry memos. The cap stays. `markerLimit()` is a ladder 1,000, 500,
250, 100: 'too-large' steps one down **for the next cycle** (no second try in this one) with the info alert
`audit-page-too-large`; ten 'ok' marker pages running at a lower step step one up; 100 stays 100; 'failed' (denied, timed
out) moves nothing. A smaller page reaches less far back, so the slots between audits stay unaudited and the windows with
a gap there stay incomplete (s.20.9): fail closed, crowd flow only, no breaker. At 1,000 a page spanned 357 to 468 s on
2026-12-22 and 180 to 247 s on 2026-12-20, both over the 120 s between audits.

| Read | Rate | P and cap for it (10 s) | Bytes |
|---|---|---|---|
| getGenesisHash | 1 an hour; at worst 1 per 15 s | P0, 1 | under 1 KiB |
| getSlot + getBlockTime | 1 each per 5 min; at worst 2 + 1 in 10 s | P0, 6 and 1 | under 1 KiB each |
| getMinimumBalanceForRentExemption | 3 a day; at worst 1 per 15 s | P0, 1 | under 1 KiB |
| getSignaturesForAddress | 3 per 2 min, never two within 15 s | P3, 1 | about 224 KB + 2 x 22 KB per 2 min |
| getMultipleAccounts (pools) | at most 1 per 5 s | P3, 6 (20 less 8 and 6) | s.19: median 1, at most 9 new pools per 5 s |
| getMultipleAccounts, getProgramAccounts (vets) | on demand, one vet at a time | P1 | as s.18.13; no simulation (P74) |
| the stream | 4.2 notes/s, 29 KB/s (s.19) | its share of the data bucket | about 0.9 MB of 50 MB per 30 s |

No getBlockHeight, no getTransaction, no `slot()` poll, no simulateTransaction in production until C93.

**Memory and work, at most**: chain-health 720 samples (60 grants per 10 s for 2 minutes); TOKEN and venue counts in 30 and
60 buckets; DECODE 60 buckets of 10 s; 12 segments of up to 1,000 {slot, seen}; the stream queue 5,000 notes; the limiter one
time per key (keys: a fixed list, under 100); vet keys 300, then 'other'; the rest as s.20.17. The window sample reads at
most 2,000 coins once a minute; its time with 2,000 coins and 15 minutes of legs is not measured: 3h-5 records it, and over
250 ms is a finding for the architect.

### 21.7 Alerts (C5, C9, C10, C11, C24, C52, C55, C56, C68, C103)

- **Breakers**: `breaker-open:<name>` ('warn') when a cell goes from closed to open, `breaker-clear:<name>` ('info') when it
  goes from quiet to closed; VENUE_CHANGED adds `:pump-curve` or `:pumpswap`. `<name>` is lower case with dashes
  (`data-stale`). Not limited: a cycle lasts at least 5 minutes. Opening again during the quiet time is the same trip
  (logged, no second message: entries never came back). A breaker open since the start sends `open` only if still open
  after 900,000 ms, and `clear` only after an `open`. HealthLog gets every change, the start's too; a trip that began and
  ended between two looks is told whole, an open and a clear (3h-3, R235).
- **CHAIN_ALERTS**: 'fatal': chain-p0-blind (key = its method, so at once for each), chain-wrong-cluster. 'bug':
  chain-our-bug, chain-ticket-bug. 'warn': chain-blocked, chain-p0-denied, chain-limit-learned, chain-budget-80, chain-shape,
  chain-rent-formula, chain-ws-flapping, chain-ws-sub-refused, chain-ws-share-recycle. 'info': chain-429, chain-unblocked,
  chain-api-version, chain-stale, chain-ws-stall, chain-ws-oversize, chain-ws-unknown-sub, chain-ws-recycle,
  chain-ws-logs-shed. 'count' (no message, D17): chain-ws-up and chain-ws-down (34 drops an hour in the sandbox;
  chain-ws-flapping speaks for them), chain-shed-up and chain-shed-down (chain-budget-80 and chain-429), chain-ws-logs-back,
  chain-time-none (CLOCK's own alert). Every event is counted, limited or not. A code not in the table (a cast): 'bug', sent as
  `chain-event-unknown`, in no count.
- **Logs missing**: stream live and `logs.live` < 1 for 30,000 ms: `logs-missing` ('warn'), and FOMO_SIGNAL through
  `logsMissingSince`; for 60,000 ms and not `shedding`: `stream.recycle()`, at most once per 300,000 ms.
- **Others**, each through the limiter: `stream-share-recycles` 'warn' when `shareRecycles` rose by 2 or more in 900,000 ms
  (C56; counted from the first value seen: 3h-3); `token-refusals:<method>` 'info' when that method has at least 5 'TOKEN' results in 1,800,000 ms and they are at
  least half of its P0 to P2 results (C55); `vet-stuck` 'warn' when a vet has run 60,000 ms or more (C100);
  `venue-events-newer:<venue>` 'info' at 5 `newer` in 600,000 ms; `flow-shared-suspects` 'info' when the sample finds any;
  `sell-disabled` 'warn' (C103); `loop-stuck:<name>`; with positions open (C52): `slot-unknown-positions` 'warn' when the slot has been unknown for
  over 30,000 ms, `slot-one-channel` 'warn' when exactly one channel reported in the last 30,000 ms; `entry-expired-slot-known`
  'warn' on `entryRefusal('token-expired')` with currentSlot() known; `money-check-stale` 'warn' on the other kind.
- Who sends: health, but for `loop-stuck`, `vet-stuck`, `flow-shared-suspects` and `audit-page-too-large`, which the data
  plane sends (it holds their evidence). One limiter for both; its keys are AlertKey (21.2). A `chain-p0-blind` that names no
  method has its code as key.
- Limits: a second alert of one key within 600,000 ms is dropped and counted; at exactly 600,000 it goes. An alert sink that
  throws sets the latch 'bug', as alertSafely does.

### 21.8 Small changes to earlier parts (point 6)

- **(i) A wild slot while the feed is unknown: fixed by the loop**, not in ingest/: no note is judged while F is null (21.3),
  so H and W are only ever set by notes within 150 slots of a known feed. Notes that waited too long become `stale-note`
  gaps (fail closed). ingest/'s own rule for F null stays, tested, and unreached.
- **(ii) A trade event that does not decode: fixed in ingest/notes.ts.** GapCode gains `note-undecoded` (soft: not in
  HARD_GAPS). For a note that succeeded, is not broken and not truncated (those two have a gap of their own), and has
  `trade.undecodedLegs` > 0 or `trade.family` 'unknown': one point gap of count 1 at its slot, however many events, and
  `counted` false, so the audit reads it as unseen. Its good legs still go out. DECODE's numbers do not change. Live cost
  today: none (s.19: 0 of 2,334 undecoded; 0 unknown discriminators in 15,036 notes).
  Not `decoded` < `legs`: that is also true of a completing buy (L6), which was read and not missed. L6 keeps it out of
  every window on purpose (first-seen book only, counted in `legs.sizeIncomplete`), and a gap would make every coin's
  windows incomplete for one coin's last curve buy.
- **(iii) Tags in safety/vet.ts's types: left to 3i** (C112), whose write-time check needs the row types it adds.
- safety/vet.ts: `curve-progress` {why: 'unreadable'} gains `mayhem: 0 | 1` from the same decoded curve (C100). The
  {progressBps, limit} form is unchanged. No verdict changes; the numbers are no rule, so ruleVersionOf does not move.
- app/data-plane.ts: createSafety also returns the probe's `selfTest`.
- **D24**: chain/rpc.ts `MAX_SIGNATURES = 1_000`, with the texts "1 to 100" at rpc.ts lines 9 and 545 and the comment at 37,
  client.ts line 205, decode.ts lines 527 and 533 (`rpc.ts:523`, `client.ts:195` and `decode.ts:422` are about account keys:
  not touched); tests rpc-7h.test.ts lines 2, 57 to 64 and decode-7h.test.ts lines 168 and 169; CHAIN_DESIGN line 1535.
  METHOD_TABLE does not change.

**Vet counts** (C78, C89, C100, C103). Each verdict object is counted once (a WeakSet: the cache and joiners hand out the
same one). For each check that did not pass, the key is its code, then those of its numbers `program`, `source`, `read`,
`why`, `refused`, `type`, `code`, `mayhem` that are there, in this order, joined with ':'; a text must match
`/^[a-z0-9-]{1,40}$/`, a number be a whole one from 0 to 4,294,967,295, else 'odd'. `tlv-malformed:header` gets `:357` when the
same verdict's 'token-program' check passed with bytes 357. Busy verdicts count as `busy:<busy>` and nothing else, and a key
counts once a verdict (3h-3, R241, R242). `probe-no-holder` adds
`unfit:<why>` for each of its other numbers but `why`, `examined`, `tried`, `attempts`. `lossBps` and `moveBps`: count and highest, clamped to -10,000 to 10,000.
runningMs = now - max(the last settle, the oldest unsettled call), null with none.

### 21.9 The read-only shadow (point 7, C115)

`startReadOnlyShadow` is in app/engine.ts, because only that file may make the time guard. It builds the guard, the slot
feed, a memory-only entry latch, an alert sink that keeps codes and counts, and createDataPlane, and starts it. It opens no
database and touches no file; it makes no authority, token, redeemer or executor, so there is nothing that could place an
order, and `openPositions` is 0. Vets, at most `maxVets`: the first 3 coins as soon as the stream shows them (to see
'too-young'), then every 60 s one coin the stream has known for 240,000 ms: the curve (curvePda), and on `curve-complete` the
canonical pool (canonicalPoolPda, WSOL). A coin is vetted once.

`report()` is the ShadowReport of 21.2, numbers and fixed codes only; `chain.simulations` **must be 0** (P74). Never a coin,
a pool, a tag, a slot or a signature. Rates (notes/s) are for the reader to divide.

Who: the main session, after R4, for 30 minutes, with a scratchpad script outside src/ that builds chain/http.ts's transport,
chain/ws-socket.ts's factory and core/clock.ts's clocks for PUBLIC_MAINNET and prints `report()`. Needs: HTTPS and WSS to
api.mainnet-beta.solana.com; no key, no login, no write to fomo-bot/data. The counts go to STATUS. In this sandbox the
connection drops about every 2 minutes (s.19), so its breaker times say nothing about the VPS (C110).

### 21.10 How it runs

```mermaid
sequenceDiagram
  participant E as engine or shadow
  participant D as data plane loops
  participant C as read client
  participant H as health
  E->>D: start()
  D->>C: P0: verifyCluster, chainTime, rent 165, 170, 0 (15 s apart)
  C-->>H: outcome per request; events
  D->>H: tick 250 ms: ingested(counts); health 1 s: step()
  D->>C: P3: marker, +15 s signer, +15 s fee account; pools at most every 5 s
  D->>H: 10 s: signal(fomo.step(audit, baselines))
```
```mermaid
sequenceDiagram
  participant T as approveBuyTx or the buy gate
  participant H as health.breakers()
  participant G as time guard
  T->>H: breakers()
  H->>H: beats, stream state, slot age, new outcomes
  H->>G: verdict(clock.now())
  H-->>T: open (until null) or quiet (until) breakers
  T->>T: entryBlocks: any one refuses the buy; exits never call this
```

**Failure modes**

| What fails | Detected by | What the bot does |
|---|---|---|
| the stream drops, stalls or stops | state, slot age 5 s | DATA_STALE; back 60 s + 5 min after it is healthy |
| a loop throws, dies or the process freezes | `threw`, beats 5 s old | DATA_STALE, alert; the loop goes on |
| the PC sleeps | old beats, or the guard's drift | DATA_STALE, or a HALT for the owner (C120) |
| a clock step of over 2 s | the guard, at the call | CLOCK at once (C13) |
| the node errs or times out | over 20% of P0 to P2 in 2 min | RPC_ERRORS |
| our budget refuses a P0 read | the outcome | RPC_ERRORS, alert |
| our budget refuses a P1 read | the vet's error verdict | no entry for that coin; tallied (P123) |
| HTTP 403 | `chain-blocked` | PROVIDER_BLOCKED; one probe a minute after 15 min; then CLUSTER until re-checked |
| another cluster | the genesis hash | CLUSTER until a restart, 'fatal' alert |
| a venue is redeployed | the vet's deploy check | VENUE_CHANGED until a reviewed restart; its verdicts voided |
| unknown events, a newer layout, our builder wrong | stream counts, notes | VENUE_CHANGED; before C93 until a restart |
| P3 reads shed, denied or too large | the tally, the ladder | nothing opens; audits age, windows stay incomplete |
| the logs subscription is missing | `live` < 1 | alert at 30 s, recycle at 60 s, FOMO_SIGNAL |
| rent never read | null | T1 refuses 'rent-unknown'; vets fail 'read-failed' |
| the settings change | the rule version, every 10 s | every cached verdict voided |
| the alert sink throws | the limiter | latch 'bug': entries off until a restart |
| health itself throws | breakers()'s own catch | DATA_STALE, all |

### 21.11 Points, conditions, what is unverified

Design points against what they replace (looser than RISK_POLICY, caps.ts or an accepted condition: **none**):
- P122: outcomes reported by the client, no wrapper. Equal.
- **P123 (flagged)**: P1 and P2 denials outside the error share. Equal to RISK_POLICY s.8 and FAILURE_RULES' own comment;
  narrower than s.5.4's words. Counting them would let our own budget close entries while the chain is fine.
- P124: 5 minutes of quiet after every breaker. Equal to RISK_POLICY s.7, stricter than s.5.4.
- P125: VENUE_CHANGED clears after 30 green minutes; a deploy change not at all in a process. Stricter than s.5.4 and C91.
- P126: five breakers open at the start. Stricter. P127: the beats. Stricter.
- P128: P0 jobs one at a time and spaced. Equal. P129: the anchor reads 15 s apart. Equal in number; makes them possible.
- P130: the page ladder. Equal (fail closed). P131: `note-undecoded`. Stricter. P132: no note judged without a feed. Stricter.
- P133: snapshots on demand and in a minute sample, not every 5 s: no reader exists before Phase 4 (s.5.3's 5 s is then the
  strategy's choice). Equal.
- **P134 (flagged)**: six chain events are counted without a message (D17), each covered by another alert. Equal in effect.
- P135: one message per trip and per clear; the start's only after 15 minutes. Equal to RISK_POLICY s.8, read with D17.
- P136: A4 lets app/data-plane.ts import app/pool-reader.ts: one more importer, itself importable only by the same two. Equal.
- P137: chainTime asked again after 60 s when a reading fails (s.5.4: 5 min). Equal; more readings, none less strict.
- P138: the engine makes `rent` itself and joins `breakers`. Stricter: no caller can wire "no breaker".
- P139: the shadow starts from app/engine.ts. Equal: the guard's rule stays.
- **P140 (flagged)**: DATA_STALE trips at once when the stream is not 'live', and at once when the feed has no slot (2 s
  after its last new one); RISK_POLICY s.8 says 5 s without a slot. Stricter. What it costs: each reconnect, however short
  (its wait is at least 1 s, so a 250 ms tick sees it), and each such pause keeps entries off until 6 minutes after it
  ended. At the sandbox's 34 drops an hour that is nearly always. C115's shadow and the soak count it
  (`health.breakers['data-stale']`'s openMs and quietMs against runMs, and `stream.reconnects`: a reconnect while quiet is
  no new trip) before anyone proposes otherwise.

Conditions:

| # | How |
|---|---|
| C5, C9, C11 | met by 21.7: every event mapped, limited and counted; `chain-p0-blind` at once. One breaker name from both the plane and the `breakers` option: both entries kept, the union applies (21.4, the join) |
| C6, C7, C10 | met by 21.4: classifyFailure, CLUSTER, the stream's `chain-our-bug` |
| C8 | met by 21.6: rent per size for a day, no getBlockHeight, the plan's P0 property |
| C12, C13, C16 | met by 21.4 and 21.6: cadence, retry, note, CLOCK at the call; the count of 'ahead-of-feed' in the report. C15 stays carried |
| C20 | met: no getTransaction in 3h-5's two-hour run |
| C24, C35 | met by 21.7 and STREAM_LOGS (once: STREAM_RULES already refuses an address twice) |
| C48, C49 | met by 21.4: P3 and P4 only tallied |
| C51 | carried to part 2: the process entry; 3h gives it `breakers`, `log`, `data.start` |
| C52 | the first two alerts met by 21.7; for the last two the rule is built and tested, the callers carried to part 2 (C119): nothing in 3h asks T1 |
| C55, C56, C100 | met by 21.7 and 21.8 |
| C58 | met in 3h-6's commit: the RISK_POLICY row below |
| C66 | was met in 3c-1 |
| C68, C78, C89 | met by 21.8 and the pool reader's counts in the report; the numbers come with the shadow |
| C86 | carried to Phase 5, as its row says |
| C91 | met but for one part: createSafety wired, notes, voidAll, clearing for (b), (c), (d); clearing a deploy change carried to Phase 4 with C93 (C118), because no probe can run there today |
| C103 | met by 21.4, 21.7, 21.8 (clamped, `holders-too-many` by its code). Unfit whys of a result that is not `probe-no-holder` are not in the CheckResult: carried to Phase 4 with C93, before the first probe runs |
| C106 | met by 21.2 |
| C111 | met by 21.2, 21.3, 21.6, 21.7, but /status: `report()` has the counts, the text is part 2's (C119) |
| C115 | 21.9 builds it; the main session runs it after R4 and s.21.20, which adds counts to it |
| s.19.23's | crypto unitInterval as `random`; the vet's client a view; VENUE_CHANGED inside T1's blocks (approve-tx reads breakers() for its snapshot); the no-holder rate in the soak |

| New | Condition | Step |
|---|---|---|
| C117 | the 2 s slot poll (CHAIN_DESIGN s.8) goes through the P0 plan, which skips polls so that getSlot stays at 6 per 10 s with a clock try and its retry; the P0 property run with it; `slot-one-channel` too (s.21.20) | part 2 |
| C118 | D4 (8)'s clearing of a deploy change: a reviewed way for the watch to try a new slot and for a probe to run on it | Phase 4, with C93 |
| C119 | part 2 joins TELEGRAM_DOWN and RESOURCES, wires HealthLog to the decision log, calls `entryRefusal`, and shows `report()` in /status | part 2 |
| C120 | how the monotonic clock behaves while the machine sleeps: read in Node's docs, then tried on the owner's PC; the Phase 7 guide says how to keep the machine awake | before the first run on the owner's PC |

UNVERIFIED, and how checked: sleep (C120); the VPS's drop rate (C110) and so how much of the day DATA_STALE leaves open; how
often the public node errs on P0 to P2 reads (the shadow's trips; no minimum sample makes RPC_ERRORS touchy); FOMO's rate
over a full day; memos on marker pages (none in 8,000); timer lateness on a small VPS (the report).

**Owner questions**: none. D24 answered the one 3h needed, and no limit moves.

For the owner, in plain words: "This step gives the bot its pulse. It checks every second that its data is fresh, that the
clock is right and that the free data server answers, and it refuses to buy when any of that is in doubt. Selling is never
blocked by these checks. After every start it waits about 10 minutes before a buy could be allowed, and after each problem
5 more minutes. If the connection drops as often as it does on our test machine, the bot would be waiting most of the time;
how often it drops on your server is something we measure before any strategy runs. It still cannot trade."

**Edits older text needs**: this file's older sections carry their markers ("s.21"). Left, made
in 3h-6: RISK_POLICY s.8, a new row: "| CLUSTER | the provider's genesis hash not yet confirmed as mainnet in this run; its hourly
re-check 10 min overdue; no re-check since a block lifted; another cluster's hash | all entries | the next good check;
another cluster's hash: a restart |".

### 21.12 The split of 3h, and the tests to write first

Each part: tests first by an agent who sees only this section, one commit, its own planted-bug run, both reviewers (D14).

| Part | Files | Needs |
|---|---|---|
| 3h-0 | chain/rpc.ts and D24's texts and tests (21.8) | - |
| 3h-1 | chain/client.ts (`outcomes`); ingest/gaps.ts, ingest/notes.ts (`note-undecoded`); safety/vet.ts (`mayhem`); createSafety's `selfTest` | - |
| 3h-2 | app/loops.ts, app/chain-health.ts, app/health.ts (cells, breakers) | 3h-1 |
| 3h-3 | app/health-alerts.ts, app/vet-tally.ts, health.ts's alerts and counts | 3h-2 |
| 3h-4 | app/data-jobs.ts | - |
| 3h-5 | app/data-plane.ts (createDataPlane, the loops' steps, the report) | 3h-0 to 3h-4 |
| 3h-6 | app/engine.ts (wiring, startReadOnlyShadow), RISK_POLICY's row, C13's test | 3h-5 |

**Architecture rules** (each with canaries): A4 entries: app/health.ts, app/chain-health.ts, app/health-alerts.ts,
app/vet-tally.ts, app/data-jobs.ts and app/loops.ts only from app/data-plane.ts (health.ts may import chain-health.ts and
health-alerts.ts); app/pool-reader.ts also from app/data-plane.ts. **A16**: outside chain/, createReadClient,
createStreamClient and createBudgetGovernor are named only in app/data-plane.ts (canaries: a call, an alias, a namespace
import, a re-export). A12 entries: loops.ts and data-jobs.ts import nothing at run time (types, and fomo/audit.ts's
AUDIT_RULES for data-jobs.ts); chain-health.ts chain/client.ts only. A3 and C60 unchanged: data-plane.ts passes them as is.

**3h-0**: 1,000 accepted and on the wire, 1,001, 0 and 1.5 a TypeError before any request (P: 100 left; `<` for `<=`); an answer
of `limit` entries decodes, one more is refused; METHOD_TABLE's row for the method pinned: 3, 2, 0, 5,000, 262,144.

**3h-1**
- Outcomes: exactly one per request, per closed gate (failure 'unverified' or 'wrong-cluster', bytes 0), per builder
  refusal ('our-bug'), per denial; a good chainTime makes two (getSlot, getBlockTime), 'unjudged' none, 'ahead-of-feed' one;
  the failure is the one the caller got (P: only failures reported; the gate forgotten; the outcome sent before the slot
  check, so 'stale' reads as answered); a sink that throws changes no result (P).
- `note-undecoded`: 1 of 2 trade events undecoded: one gap, count 1, holding the note's slot; `delivered` 'uncounted'; the
  good leg in its window (P: hard; counted left true). An unknown discriminator and no trade: one gap, 'uncounted' (P: only
  undecodedLegs read). Controls that give none: a completing buy, its coin in the first-seen book, no leg in a window (L6),
  `delivered` 'counted' (P: decoded < legs used); an unknown discriminator beside a decoded trade, 'counted' (P: the venue's
  unknown count used); a failed note, with an undecoded event and with an unknown one (P: also for failed notes); a broken
  and a truncated note, which keep their own single gap (P: a second one). DECODE's sums as before in every case.
- `mayhem` 0 and 1 on 'unreadable' only. selfTest: 'not-green' with no probe run.

**3h-2**, with a fake clock and hand-fired timers
- Loops: the rules of 21.3 one by one: no second step while a promise is pending (P: setInterval's overlap); one step after 10
  missed periods (P: catch-up); a throw and a rejection each call `threw` once and the next timer is set (P: the loop ends);
  the beat not moved by a throw (P); stop during a pending step (P: a timer set after stop); start twice.
- chain-health: 1 failure of 5 is not over the share, 2 of 9 is (P: >=); a result exactly 120,000 ms old is out, 1 ms younger
  in; 'TOKEN' and P1 and P2 'denied' in neither number (P each); a P0 'denied' alone: rpcBad (P); any P3 or P4 failure of
  every kind: evidence unchanged except `bug` for 'our-bug' (property, over all failure kinds; P). TOKEN: 4 no, 5 of 10 yes,
  5 of 11 no.
- Cells, each breaker of 21.4: bad at t: open at t + clearMs - 1, quiet at t + clearMs with `until` = wall + 300,000, last ms
  of quiet, gone after (P: until missing; quiet counted from the trip; `>` for `>=`). Slot age 4,999 ok, 5,000 stale. Beats
  the same. RPC_ERRORS: a counted failure under the share, while open, restarts the 5 minutes; while quiet it does nothing.
- DATA_STALE from the tick: one `ingested` with `feedKnown` false, or `streamLive` false, and every source good again before
  the next step: open for 60 s, then quiet (P: only the step's look counts). Scopes: each breaker's as 21.4's literals.
- counts(): 21.2's shapes, field by field; a re-opening while quiet adds no trip; openMs and quietMs between two steps.
- CLOCK read at the call: the guard turns bad between two steps, `breakers()` shows it with no step (P: the step's copy used).
- CLUSTER: open before the first clusterOk; after `chain-unblocked` until the next one (P); due 599,999 no, 600,000 yes;
  `chain-wrong-cluster` for good, later clusterOk calls included (P).
- VENUE_CHANGED: each of the four reasons; only its venue (P: both); 4 unknown no, 5 yes, the fifth at 600,000 ms after the
  first no; green for 30 minutes clears (c), one 'not-green' refresh starts again (P); a deploy change never (P); voidVenue
  once per opening.
- DECODE: 2,000 bps under opens, 1,999 not; no baseline, 0 legs or 74% live: not judged; not judged keeps an open one open.
- breakers(): every source throwing in turn gives DATA_STALE and no throw (P); the first call after construction has the
  five of 21.5; frozen; every `until` is null or passes entryBlocks (property: the real entryBlocks takes every answer).
- Property: any sequence of events in any order: no P3 or P4 outcome and no missing audit ever changes breakers()' answer (P).

**3h-3**
- CHAIN_ALERTS has every ChainEventCode with 21.7's class; each event counted even when limited. Limiter at 599,999 and
  600,000; two methods' chain-p0-blind both go (P: limited by code); a sink that throws sets the latch.
- Breaker alerts: one open, one clear per cycle; none for a re-opening in quiet; the start's at 900,000 ms (P: at once).
- Each other alert of 21.7 at its edge; recycle at 60,000 ms, not while shedding (P), the second one 300,000 ms later;
  shareRecycles 2 in 900,000; openPositions null treated as open (P).
- Tally: the same object through the cache counts once (P); every key form of 21.8; 'odd'; the 357 case with 356 and 358 as
  controls; key 301 is 'other'; clamps; runningMs with two waiting vets. Leak test: verdicts with addresses and tags in every
  text field leave none in counts() (P).

**3h-4**
- The P0 plan by table: every wait at its edge; nothing but cluster before the first good check and while blocked (P); one
  retry after 'ahead-of-feed', a second one waits 15 or 60 s (P: endless 3 s retries); rent 24 h and 25 h edges.
- **Property (C8)**: 48 simulated hours, random results, blocks and denials, through the **real** governor: the plan's own reads
  never meet 'method-cap' or 'total-cap' (P: rent sizes 5 s apart; the clock retry spaced as rent).
- The P3 plan: spacing 15,000 from the end of each; never two getSignaturesForAddress grants refused by the real governor
  (P: the three together); a late cycle not made up; pages before pools; the ladder: down once per too-large, never under
  100, up after 10 in a row, a 'failed' between resets nothing but does not count as good.

**3h-5**, the real client, stream, governor and safety over a fake transport and socket
- Two hours on a fake clock with the fixtures of s.20: only the methods of 21.6 on the wire: no getTransaction (C20, P), no
  getBlockHeight, no simulateTransaction (P74); no P0 denial. One logsSubscribe per connection with FOMO's marker (P: twice).
- Feed null: no note taken from the queue, the next tick with a feed gets them all (P: drained and judged), at that drain's
  time; a null that one tick alone saw leaves DATA_STALE open (P132).
- report(): 21.2's shape; an open gap that closes counts once (P: twice); stream.bytes the sum of the messages' bytes.
- One book: a coin the stream shows passes 'age' after 3 minutes (C111). The marker page is audited with the slot of its own
  end; one AuditResult per cycle, given to one signal step (P: given again every step).
- A settings change voids the cache within 10 s; a tick that throws: DATA_STALE, 'bug' alert, the next tick runs.
- C106: the objects handed to the vet, pool reader and loops have no `simulate` and no `transaction` at run time.
- stop(): no timer left, the socket closed, a late answer changes nothing. report(): assertNoAddress, assertNoSecrets and a
  22-character tag scan on its JSON (P: a coin's address as a key).

**3h-6**
- **C13 (hard)**: engine deps with every breaker closed: approveBuyTx approves. The wall clock steps 2,001 ms and at once
  approveBuyTx refuses, stage 'blocked', reasons with 'breaker:clock', nothing issued (P: 2,000 refuses too, or the verdict
  cached). The buy gate stops a second attempt the same way.
- The exit tests of 21.5 (P: a breaker read in the exit path). The joined `breakers`: both lists there (P: the option
  replaces the plane's); the option reporting a DATA_STALE that is over while the plane's is open, and the other way round:
  two entries, the entry refused (P: merged by name); a throw in it: the plane's list and one DATA_STALE.
- Order: no request and no timer before start(); a createDataPlane that throws closes the database; close() stops first.
- The shadow: no file made (a temp folder watched), no database; maxVets 0, 40, and 41 a TypeError; the curve first, the pool
  only on `curve-complete`; the leak scan on report(); its object has no `deps`, `redeemer` or `issuer`.

### 21.13 As built in step 3h-0 (2026-12-22; reviewed in R4)

Built as s.21.8's D24 item says:
1. **Changes**: chain/rpc.ts `MAX_SIGNATURES` 100 -> 1,000, and the texts that named 100 in chain/rpc.ts, chain/client.ts,
   chain/decode.ts and CHAIN_DESIGN. METHOD_TABLE does not change: a full page of the live shape fits the 262,144 bytes the
   method had (measured 223,617 to 224,713, s.21.6). The 100 of getMultipleAccounts (keys) is another limit
   and stays.
2. **Readings**: R160, a bad limit is a TypeError in the builder and the decoder, and 'our-bug' with code 0 at the client,
   nothing sent or spent; R161, the full page and the unchanged cap. Both accepted.
3. **Tests first**: by the test-engineer from s.21 without the new code (D14); 5 of the 35 failed on the tree before the
   change, all for the old limit. New: tests/unit/chain/signatures-limit.test.ts (6). Changed: rpc-7h.test.ts and
   decode-7h.test.ts, the limit only.
4. **Planted bugs** (scratchpad mut-3h01.py, SET=h0, on the real code): 8, all caught.
5. **What it means today**: nothing reads such a page yet; 3h-4 plans it and 3h-5 runs it.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
5,726 tests, 5,725 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.67% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.14 As built in step 3h-1 (2026-12-22; reviewed in R4)

Built as s.21.2 and s.21.8 say:
1. **Changes**:
   - **chain/client.ts**: `ReadOutcome`, `OutcomeSink` and the option `outcomes`. One request is `attempt` (as before) and its
     one outcome; the checks that came after a request (a transaction far above the feed, the genesis hash) run inside it,
     so the outcome is what the caller gets. A closed gate names the first request the read would have made.
   - **ingest/gaps.ts** `note-undecoded` (soft) and **ingest/notes.ts**: s.21.8 (ii)'s rule.
   - **safety/vet.ts**: `curve-progress` {why: 'unreadable'} gains `mayhem` (C100). **safety/probe.ts** exports ProbeVenue.
   - **app/data-plane.ts**: createSafety also returns the probe's `selfTest`.
2. **One point the design had wrong** (found by the test-engineer, R165): an outcome that carried chainTime's 'not-readable'
   would have opened RPC_ERRORS for one skipped block, because the rule has no minimum sample, against CHAIN_DESIGN s.23
   and s.26 (review Z, risk 7). chainTime's two requests now tell a skipped or missing block as answered; a 'not-readable'
   of any other read stays a failure. No reading comes of it either way, so CLOCK judges the missing time as before.
3. **Readings** R160 to R171 are all accepted. For R4, R166: `accounts`, `priorityFees` and `rentExemptMinimum` throw a
   TypeError at their caller for a bad argument (since 7e), as does a transport that throws, so these give no outcome and
   no BUG latch. Inside a loop the throw reaches `threw` (DATA_STALE, 3h-2); inside a vet it is a reject.
4. **Tests first**: by the test-engineer from s.21 without the new code (D14); 49 of the 460 in its files failed on the tree
   before the change, all for the missing behaviour; the draft, with R165 built in, passed all on their first run. New:
   tests/unit/chain/client-outcomes.test.ts (21), tests/property/chain/client-outcomes.property.test.ts (1),
   tests/unit/ingest/note-undecoded.test.ts (25), outcome-fixtures.ts; +4 in data-plane.test.ts, +1 in vet-reads.test.ts.
   Pins that changed with the design: the two drains whose trade event cannot be read now have the new gap, the list of
   gap codes, and the vet's numbers.
5. **Planted bugs** (scratchpad mut-3h01.py, on the real code): 53. 51 caught at first; the two left (createSafety's
   voidVenue and voidAll not reaching the cache) had no test of their own and now have one: 53 of 53.
6. **What it means today**: nothing is told yet; 3h-2's chain-health.ts is the sink. A note with a trade that cannot be read
   now costs its coin a complete window, which fails closed (P131).

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
5,778 tests, 5,777 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.68% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.15 As built in step 3h-4 (2026-12-22; reviewed in R4)

Built as s.21.2 and s.21.6 say:
1. **Changes**: **app/data-jobs.ts** (new): `createP0Plan` with P0_RULES, `createP3Plan` with P3_RULES, `createRentBook`. It
   imports AUDIT_RULES at run time and nothing else. A4 and A12 entries in import-graph.test.ts, and the second row of
   NAMED_IMPORTS_ONLY.
2. **Main-session choices**: `next` of the P0 plan changes nothing (the job stays due until its `done`); the P3 plan's `next`
   notes a cycle's start when it gives out the marker. A rent of 0 is not kept: it would make every buy look cheaper than
   it is. The ladder's first step is AUDIT_RULES.markerLimit.
3. **Readings** R180 to R196 are all accepted. Those that say more than the design did: a clock try that failed waits like
   `none` (R180); one quick retry per ordinary try (R181); a failed 165 is asked again before 170, since no buy is possible
   without it (R182); a null, infinite or past retry time changes nothing (R187); the ladder's ten are counted anew after
   every step (R193); an unreadable clock is no rent (R195). R190 is now in s.21.6. R196 stays open: where a block ends
   while a denial still holds the cluster check back, both timings are accepted.
4. **For 3h-5**: `done` must be called for every job, also when the read threw, or the plan gives the same job again every
   second and meets the method's cap (R194).
5. **For R4**, from the 48-hour runs: a header limit learned from the node of 5 or less for getSignaturesForAddress leaves P3 no
   grant for the whole run, and one of 2 or 3 for getSlot refuses the quick clock retry; pools' reads are refused while
   exits and vets use getMultipleAccounts. All three fail closed: no audit, no early clock reading, a `pool-unresolved` gap.
6. **Tests first**: by the test-engineer from s.21 without the new code (D14). New: tests/unit/app/data-jobs.test.ts (52),
   tests/property/app/data-jobs.property.test.ts (7: C8, 48 simulated hours through the real governor), 2 canaries. On the
   first run of the code 57 of the 59 passed; the two left were real: a rent book with no clock was not refused, and one
   whose clock throws threw at its reader (T1 would have caught it and refused the buy).
7. **Planted bugs** (scratchpad mut-3h4.py, on the real code): 62. 61 caught at first; the one left (a rent of 0 kept) had no
   test and now has one: 62 of 62.
8. **What it means today**: nothing asks the plans yet; 3h-5's loops will.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
5,840 tests, 5,839 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.67% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.16 As built in step 3h-2 (2026-12-22; reviewed in R4)

Built as s.21.2 to s.21.5 say, with four sentences of s.21.3 and s.21.4 made exact:
1. **Changes** (all new): **app/loops.ts** (`createLoop`), **app/chain-health.ts** (`createChainHealth`, `isOurBug`),
   **app/health.ts** (`createHealth`: the nine cells, `breakers()`, `counts()`). No alerts yet (3h-3), and nothing uses them yet.
2. **Readings** R200 to R225 (in the tests' headers) are all accepted. Those that decide something: R201 a loop whose clock is
   unreadable makes no beat, so its old beat goes stale; R204 an outcome no read client makes is our own bug; R205 a counted
   failure no clock can place is bad on its own, an answer like it is not counted; R206 a P0 denial is also a result and a
   failure of the share; R213 a time from the future is not fresh; R218 health is refused at construction (TypeError) when
   the monotonic clock cannot be read; R222 the 10 minutes of DECODE run from health's construction; R225 after a clock went
   back, an open breaker stays its whole time from the next look.
3. **Main-session choices**: health.ts does not import VERDICT_ACTIONS: A4 keeps app/time-guard.ts to the engine, so 'trusted'
   alone is good, and a test compares that with VERDICT_ACTIONS verdict by verdict. Windows are kept by exact times, not in
   the buckets of s.21.2; DECODE's keeps running sums, so a look does not add up 2,400 ticks. The latch is set inside `outcome()`; if the latch throws, every later look tries again and answers
   DATA_STALE until it holds.
4. **What the tests found** in the first code, all fixed: an open FOMO signal that closed before the next look was forgotten; a
   failure just before RPC_ERRORS ended did not keep it open; times from the future counted as fresh; the latch waited for
   the next look; a wall clock giving null made an end; unknown events told while no clock could be read were lost; missing
   parts were not refused.
5. **Tests first**: by the test-engineer from s.21 without the new code (D14). New: tests/unit/app/loops.test.ts (19),
   chain-health.test.ts (21), health.test.ts (48), health-breakers.test.ts (44), health-fixtures.ts,
   tests/property/app/health.property.test.ts (6: the real entryBlocks takes every answer; bad evidence holds its whole time
   through failing sources and clocks; DECODE against a reference), 6 canaries (A4 and A12 of the three files). Seven of the
   tests are the main session's, written for planted bugs that survived.
6. **Planted bugs** (scratchpad mut-3h2.py, on the real code): 148. Nine survived at first, all where a
   clock could not be read, a sink failed once or a tick was longer than its window, and have a test now.
7. **What it means today**: nothing calls health yet. 3h-5 makes one per process, and 3h-6 puts its list into the engine.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
5,984 tests, 5,983 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.68% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.17 As built in step 3h-3 (2026-12-22; reviewed in R4)

Built as s.21.2, s.21.7 and s.21.8 say, with three sentences of s.21.7 and s.21.8 made exact:
1. **Changes**: new **app/health-alerts.ts** (`CHAIN_ALERTS`, `ALERT_RULES`, `createAlertLimiter`) and **app/vet-tally.ts**
   (`createVetTally`); **app/health.ts** now tells the owner: the breakers' messages, the chain events by their class, and
   the conditions that need time (looked at in `step()` only). Its new source is `limiter`.
2. **Readings** R230 to R246 (in the tests' headers) are all accepted. Those that decide something: R231 a latch that threw
   is asked again at the next message, whatever its key; R233 a breaker's message goes at the latest at the next look; R234 a
   start breaker that is quiet at 900,000 ms and opens again before it ever closed is told then; R235 above; R237 of an
   unknown event only 'chain-event-unknown' is told, never its text; R240 only a plain 0 means that no position is open;
   R244 a verdict the count cannot read still reaches its caller; R246 a running time is never below 0.
3. **Main-session choices**: health.ts may take only the two tables from app/health-alerts.ts (A12, with canaries): a second
   limiter would let every message go twice. The timed conditions are not judged in a step whose refresh failed: that step
   says `health-bug` and opens DATA_STALE. Each cell keeps the changes nobody has heard, and the next look tells them all.
4. **What the tests found** in the first code, all fixed: a trip that began and ended between two looks was never told; a
   start breaker that closed before the first look never spoke again within 15 minutes; an event that was no object threw; a
   stream count that did not begin at 0 was read as new recycles; the limiter let the latch's throw out and took Infinity as
   a time; missing parts were not refused; an unreadable verdict was lost to its caller.
5. **Tests first**: by the test-engineer from s.21 without the new code (D14). New: tests/unit/app/health-alerts.test.ts (11),
   health-messages.test.ts (44), vet-tally.test.ts (21), tests/property/app/health-alerts.property.test.ts (4: one message of a
   key in 10 minutes under any calls; each trip of the log told once; the start; no address in `counts()`), 3 canaries.
   One test and three assertions are the main session's, written for planted bugs that survived.
6. **Planted bugs** (scratchpad mut-3h3.py, on the real code): 123. Two survived at first (a trip that ended unseen
   before the next one began; a loss that is no number) and have a test now; a third was the same program, and its line went.
7. **For R4 to weigh**: health and the data plane each keep their own time of the missing logs; a condition that lasts is sent at
   every step, so `suppressed()` mostly counts seconds; `slot-one-channel` may come often while http reports are over 30 s
   apart (3h polls nothing); a voided busy verdict loses the codes of its checks; an all-lowercase tag would pass the text
   rule of the counts (about 1 in a million).
8. **What it means today**: nothing calls it yet. 3h-5 makes one limiter for health and the data plane.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
6,068 tests, 6,067 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.69% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.18 As built in step 3h-5 (2026-12-22; reviewed in R4 part 2)

Built as s.21.2, s.21.3 and s.21.6 say, with one sentence of s.21.3 made exact (when the first signal step comes):
1. **Changes**: **app/data-plane.ts** gains `createDataPlane` and `PLANE_RULES`: one governor, stream, read client, health, set of
   books, rent book, safety service, tally and pool reader, and the four loops. **app/health.ts** loses a field that said the
   same as another. Two architecture rules: only app/data-plane.ts imports app/pool-reader.ts (P136), and outside chain/ only it
   may make a read client, a stream client or a governor (A16), so there is never a second budget beside the first.
2. **Readings** R270 to R282 (in the tests' headers) are all accepted. Those that decide something: R271 a read that throws is
   a failed job (`done` is still called, R194) and a throw of its loop; R272 settings that cannot be read are a throw of the
   health loop, so DATA_STALE; R273 after a block lifts, P3 waits for the next good cluster check; R274 `crowd()` answers from
   the flow book, null once nothing came for 910 s; R275 `auditAgeMs` runs from the end of the marker's page of the last audit
   that had a coverage; R276 the whole client is named once, as `probeClient` (C106); R281 a note held back while the feed was
   null is booked at the later drain (P132).
3. **Left as it is**: the first marker page goes out about 1 s after the start, before any slot is known, so its audit says
   'feed-unknown' and the next comes 2 minutes later. A rule to wait would only save those 2 minutes of the at least 15 that
   the longest window needs anyway.
4. **What the tests found** in the first code, fixed: the first signal step came at the very first look, not after 10 s.
5. **Measured**: one window sample over 2,000 coins and 4,000 to 16,000 legs takes 35 to 109 ms, under the tick's 250 ms
   (s.21.6 asks for the number). Most of a quiet tick is the gap ledger's ring moving its whole list; s.21.20 makes it cheaper.
6. **Tests first**: by the test-engineer from s.21 without the new code (D14). New: tests/unit/app/data-plane-loops.test.ts,
   data-plane-report.test.ts (two hours on a fake clock through the real client, stream, governor and safety, over a fake
   transport and socket), their shared fake world, tests/property/app/data-plane.property.test.ts, and canaries for the two rules.
   Two tests and one line are the main session's, written for the planted bugs that survived.
7. **Planted bugs** (scratchpad mut-3h5.py, on the real code): 88. Three survived at first and have a test now: a start after a stop, the hourly cluster check that is never due, and a tick that hides a dead stream from health.
8. **For R4 part 2 to weigh**: a vet that is still running at `stop()` ends by itself and is not waited for (no test); while the
   provider blocks us, refused cluster tries count as P0 denials, so RPC_ERRORS opens beside PROVIDER_BLOCKED (stricter);
   `report().health`'s open times go on after `stop()` while `runMs` stands still.
9. **What it means today**: nothing starts it yet. 3h-6 gives it to the engine and to the read-only shadow.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
6,122 tests, 6,121 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.69% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.19 As built in step 3h-6 (2026-12-22; reviewed in R4 part 2)

Built as s.21.5 and s.21.9 say:
1. **Changes**: **app/engine.ts** alone. `openEngine` makes the one data plane (it does not start it), gives the authority the
   plane's breakers joined with the option's (a list in a row, never merged by name; when the option throws or
   gives no list, DATA_STALE on everything is added) and the plane's rent, and `close()` stops the plane before the database closes, also when stopping
   throws. New options `data` and `log`; the option `rent` is gone. `startReadOnlyShadow` as s.21.9 says.
2. **Readings**: R310 to R330 (in the tests' headers) are all accepted. Those that decide something: R313 a refused buy
   writes its refusal and nothing else; R316 a wrong entry in the option's list is passed on, and T1 refuses the buy; R317 open and
   exiting positions count as open for the plane's money loop; R318 a sale needs a known slot, whatever the plane does; R320 after
   close() the plane sends nothing by itself; R328 a shadow coin whose vet threw or was 'busy' is not asked again; R329 `maxVets`
   counts vet calls, a pool's included.
3. **What the tests found**: in the first code: `data`'s endpoint was taken without its three texts; an option `breakers` that throws left the
   list without a word of it; the shadow's looks waited for a running vet, its first three coins for the next look, and a coin that
   left and came back was new again; after stop() a vet still on its way could ask on, raise an alert and change the report. In the
   design of an older step: item 8.
4. **Tests first**: by the test-engineer from the text above without the new code (D14). New files: tests/unit/app/engine-data.test.ts, shadow.test.ts and engine-world.ts. By the main session: **A17**,
   tests/architecture/shadow-rules.test.ts, with canaries: startReadOnlyShadow may name only what stands on a list (no storage, no
   authority, no run file, no global with a way out), only app/engine.ts and cli/ may name it, and createDataPlane is called in
   app/engine.ts only, once by the engine and once by the shadow (P138).
5. **Planted bugs** (scratchpad mut-3h6.py, on the real code): 41. All are caught, one of them ("three young coins a look, not three in all") by a test written for it.
6. **What it means today**: an engine that is opened cannot approve a buy until someone starts its plane and the plane has been
   healthy for ten minutes. Nothing starts it yet: the command that does is Phase 4's. No sale waits for the plane.
7. **RISK_POLICY s.8** gains the row CLUSTER (a new stop on entries; nothing looser).
8. **C121, before the first paper trade** (found by the tests; step 8e's design, not 3h's): a paper order whose inputs are 200 ms old
   or more never fills at real chain speed, buys and sells alike. ENGINE_DESIGN s.17 takes the quote's slot at the decision, when
   the inputs' age D has already passed, then asks for a pool state at quote + ceil((D + n x 2,000) / 400) slots but waits only
   n x 2,000 ms: that state does not exist yet, so each attempt ends `read-failed`. The unit tests hide it: their pool answers at
   any slot. Proposed: the floor counts from the quote what is really waited after it, ceil(k x n x 2,000 / 400). The fill is then
   still never earlier than the wait. R4 part 2's risk-guardian decides; tests first, then the code.
9. **C122, for the exit loop (Phase 4)**: s.21.5's "exits never ask any of this" holds for the breakers and the latch, but a sale does
   need two things: a known slot (none while both channels are down, or for about 1 s after a clock step), and a client whose
   cluster was confirmed once in this run (asked at the start and every 15 s until it is). And a pool read that comes back newer
   than the slot the step asked first is `stale-read` for a sale too. The loop must ask again at once, and tell the owner when a
   sale stays impossible.
10. **For R4 part 2 to weigh**: C13's refusal cannot be seen as `blocked` after a clock step over 2,000 ms, because the slot is too old
   by then as well ('slot-unknown'); nothing is approved either way. A shadow vet that runs at the plane's first look at the
   settings ends 'busy' and its coin is spent (counts only).

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
6,309 tests, 6,308 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.68% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.20 R4 part 1's fix round (design, 2026-12-22; tests first, then code)

R4 part 1 read 8bca383..8da5396 (3g and 3h-0 to 3h-4). Both reviewers: APPROVED WITH FINDINGS (docs/REVIEWS.md). Nothing
trades on a window today (C93, C110, no strategy), so nothing was at risk. This part fixes the findings before the engine
runs the loops of 3h-5 on a real node, and before C115's shadow. Every change is stricter; no owner decision is needed.
Where this text and an older one differ, this one holds.

**P141 A window without a known gap is judged by the audit too** (risk 1, HIGH). `seq` is our own client's number, so a trade
the node never sent leaves no gap: only the audit can see it. `windowCompleteness`, in this order:
1. `pending`; a touching gap that is never excused: `hard-gap`; an open touching gap: `open-gap`.
2. The slot of the window's start or of its end unknown, the end's below the start's (the feed went back: no entry could lie
   between them), or a touching gap without slots: `slot-unknown` (the end's slot is new for a window without a gap).
3. A touching gap not wholly inside fresh audited slots: `unaudited`.
4. Count the fresh segments' entries between the two slots. Under 100: `too-few` with a touching gap, else complete,
   `gapFree` true, `gap-free`, coverage null.
5. Under 95% of them seen: not complete, `gapFree` false, `coverage-low` with the coverage, gap or no gap.
6. Else complete with the coverage: `audited` and `gapFree` false with a touching gap; `gap-free` and `gapFree` true without.

The newest two minutes are never audited yet, so a window of 1 minute mostly stays at step 4. Hence `FlowEvidence` gains
`auditCoverageBps: Bps | null` (the newest audit that has a coverage; 3h's plane fills it), and C114 asks that it is at least
9,500 and at most 10 minutes old.

**P142 FOMO_SIGNAL opens at the first bad audit and clears after 30 good minutes** (risk 2). RISK_POLICY s.8 says it so; s.5.4
asked for two audits and cleared on one. In `createFomoSignal`:
- `coverage-low` opens at one audit under 8,000. `ratio-moved` opens at one audit with a side over 20% from its baseline.
- Each closes at an audit that is good when every audit that says anything was good for 1,800,000 ms before it, with at most
  600,000 ms between two of them (a longer hole starts the 30 minutes again). Good: coverage of at least 9,500; both sides
  read and within 20%. A side without a baseline has nothing to have moved from: it counts as within. A side whose page
  was not read says nothing: such an audit neither counts as good nor starts the time again, and opens only when the other
  side is over 20% away (R353).
- Audits that do not come open nothing (C49) and close nothing: the 60-minute rule goes. Crowd flow is out then anyway,
  by the audit's age. `ratioApartMs` and `auditStaleMs` leave FOMO_SIGNAL_RULES; `auditClearMs: 1_800_000` and
  `auditHoleMs: 600_000` come.
- One page of 100 may be a noisy measure of a ratio. C115 and the soak count how often each reason opens. If the rule proves
  too nervous, a looser one goes to the owner with those numbers.

**P143 One unknown event opens VENUE_CHANGED** (risk 2). `HEALTH_RULES.venueEvents` 5 becomes 1, as RISK_POLICY s.8 says. Live
cost: 0 of 15,036 notes had one. The info message for longer known events (five in 10 minutes) stays.

**P144 A baseline is learned only from an hour proven good** (risk 3). An hour gives a reading when all hold: live for 45
minutes (as before); `markerPerMin` at least 1; at least 3 audits with a coverage, which together saw at least 95% of what they
expected; no minute with a measured reason of FOMO_SIGNAL open (every reason but `drops-unmeasured`); its decode share, if
it has legs, at least 9,000. `load` refuses a reading with `markerPerMin` 0 or a decode share under 9,000. Interfaces:
`MinuteCounts` gains `signalOpen: boolean`; `BaselineBook.audit(utcMs, r: AuditResult)` takes the whole result;
`BASELINE_RULES` gains `coverageBps: 9_500` and `decodeShareBps: 9_000`.
The price: when FOMO changes its ways for good, crowd flow stays out until the old readings are 7 days old. Safe, and the
message says which reason is open. A way to start the baselines anew belongs to Phase 4.

**P145 DECODE sees trades that are no longer recognised** (risk 4). With a baseline, and the stream live for 75% of the 10
minutes: at least 100 marker notes with fewer than 5 legs per 100 of them is low (live: 57 per 100). `HEALTH_RULES` gains
`decodeNotesMin: 100` and `decodeLegsBps: 500`. With fewer than 100 notes and no leg: not judged, as before. The old rule
goes on beside it.

**P146 An unknown event leaves its note uncounted** (risk 5). A successful, whole note with an unknown discriminator in a venue
frame gives `note-undecoded` and is 'uncounted', also when a trade beside it was decoded (s.21.8 (ii) counted it as seen).

**P147 Work and memory have limits** (security 1, MEDIUM). Measured: one `isOnCurve` takes 0.36 ms. A hostile node could have
put about 120 trades in a message, 500 messages in a drain: 21 s in one piece, and 1.7 million legs kept.
- fomo/trades.ts `TRADE_RULES = { maxLegs: 32 }`: a successful note with more decoded trades has `overLimit: true` (new field of
  FomoTrade, false else), no leg, decode 1 leg and 0 decoded, and no user is looked at (no `isOnCurve`).
- ingest/notes.ts: `maxPerDrain` 500 becomes 100 (400 notes a second; the busiest second seen had 33); more waiting is no loss.
  New `legsPerTick: 200`: once a tick has built that many legs, its other notes are not parsed: slot judgement and
  dedupe as ever, remembered as 'uncounted', not `accepted`.
- Added while building (2026-12-22, measured): `charsPerTick: 800_000`. Once a tick has parsed notes with that many characters of
  log text (ingest/logs.ts's new `logChars`, the note that crosses the line included), its other notes are not parsed either, with
  the same count and gap. Without it 100 notes of 100 trades took 1.4 s, and 100 of 400 empty frames 0.7 s, though they build no
  leg. 100 real notes have about 700,000 (median 6,943 bytes a note, VERIFIED_FACTS s.19), so a backlog is still read whole.
- All three cases: the new count `overLimit` (notes) and the new gap code `over-limit`, at the note's slot, never hard; no
  `note-undecoded` beside it. ingest/gaps.ts and the plane's list of codes gain it.
- fomo/flow.ts `maxLegs: 20_000` over all coins, P149's left-out ones too (live about 2,200). Over it the coin that holds the most
  leaves, with its hard `mint-evicted` gap. At most 500 such gaps are kept by coin: the next one turns them all into one with
  `mint: null`, which touches every coin. A leg finds its place by halving, not by walking.
- app/health.ts sends `notes-over-limit` (warn, by the limiter) in the step after a tick with `overLimit` over 0.
- The longest tick is then about 231 `isOnCurve`, 83 ms, against 21 s. Measured on the built code: at most 0.2 s for every kind
  of flood tried (trades, unknown events, log lines, empty frames).

**P148 Only a coin's canonical pool counts** (security 2, risk's point on WSOL). Anyone can open a PumpSwap pool for any coin and
trade with themselves in it for next to nothing. `learnPools` calls a pool canonical when `index` is 0 and `creator` is
`poolAuthorityPda(baseMint)`. A leg of any other pool goes nowhere: no window, no first-seen stamp, no gap; it counts in the new
`legs.foreign`. A pool with base WSOL is never canonical, by a check of its own (what a node sends could carry the PDA of WSOL as
its creator), so WSOL is never a coin. The share of foreign legs is not known:
C115 counts it.

**P149 A window says what it left out** (security 6, risk's point on L6). `FlowSink` gains `leftOut(l: { mint, monoMs, why:
'unsized' | 'other' })`: 'unsized' for a leg whose size is not known (a curve's completing buy), 'other' for one of several
hops or without fees. `FlowWindow` and the minute record gain `unsizedLegs` and `leftOutLegs`, by the window's own bounds. A
coin with left-out legs only has no snapshot and is not in `mints()`. Left-out entries expire as legs do. `leftOutLegs` counts all
of them, `unsizedLegs` those of unknown size among them (R350).

**P150 A rent far too low is not learned** (security 5). `learn` keeps a value only from a tenth of `rentFormula(bytes)` up, and says
whether it kept it (never when its clock cannot be read); the plane then ends the job as failed, and it is asked again. A value too high only refuses vets.

**P151 No tag fits the vets' texts** (security 4, risk 6). A tag has 22 characters. The longest code has 21, so `PLAIN` takes 1 to 21
and the rest reads 'odd'. (s.21.17 item 7 gave odds of 1 in a million for a tag in lower case; about 5 in a million is right: the last character has only four forms.)

**Conditions changed**: C93 also: the vet counts get a cap of their own for keys with a program's error number. C112 also: every
text of a stored row is one of a fixed list of codes, the row's own mint apart, with a test that plants a tag. C114 also:
`auditCoverageBps` at least 9,500 on an audit at most 10 minutes old; the top buyer's share counts as unknown while `unsizedLegs`
is over 0; the design says how it treats `leftOutLegs`. C115 also counts `overLimit`, `legs.foreign`, the left-out legs (the ingest
counts `multi`, `zeroFee`, `sizeIncomplete`), and how often and how long each FOMO_SIGNAL reason was open (`report().signal`). C117 also: `slot-one-channel` must not become a lasting message while a
position is open.

12. **A failed read's word** (found by the full run of this round, not by the reviewers; since 3e-2 and 3f-3). The sell probe,
    the vet and the deploy watch handed on whatever text stood in a failed answer's `kind` as `why` (the probe cut it at 31
    characters). The client only ever gives its own 16 words, so nothing wrong was written so far; but C87 says that no text from
    outside is kept, and nothing enforced it here. policy.ts's `failureWord` now gives the word only when it is one of
    ChainFailure's kinds (complete by type), else 'unknown'. The probe's random test found it about once in a hundred runs,
    because the first of up to nine hostile answers ends most probes; a new test tries each hostile answer alone, every time.

**Accepted as they are** (both reviewers): P62, P123, P134, P136, P140, R166, R206, R211, R215, R216, R220, R225, 3h-4's three
starvation points, s.20.18's points (i) to (iii) with the changes above, and the removal of health.ts's second `open` field.
A node that answers a P3 read with -32602 latches entries off until a restart: loud and safe, kept.

**Tests to write first** (test-engineer, from this text; P: property):
- audit: the six steps at their edges (99, 100 entries; 9,499, 9,500), with and without a gap; the pinned case (no gap, 500 of
  500 unseen) is `coverage-low`; the end's slot unknown; P: for the same entries a window with no gap is never complete where
  one with an excusable gap is not for coverage; P: the answer never gets better when an entry turns unseen.
- anchors: P142 at its edges (7,999, 8,000, 9,499, 9,500; 1,799,999, 1,800,000 ms; a hole of 600,000 and 600,001), no audit for
  hours closes nothing, a side with no baseline, a page not read; P144 each condition alone, the reviewer's case (first hour
  silent, second normal: no baseline, not ready), the 7-day end of a lasting change, `load`.
- health: one unknown event trips its venue only; P145 at its edges; `notes-over-limit` once by the limiter.
- trades: 32 and 33 trades; a failed note with 33; users not looked at over the limit (a user that would make the tagger throw).
- notes: P146; P147's two tick limits, legs and characters, each at its edge, with the notes after it (uncounted, not accepted,
  one gap a drain, the next tick reads on); P148 for
  index, creator, WSOL base, a pool from the cache, a waiting leg; P149's three kinds; a hostile drain of 100 notes with 120
  trades each builds no leg, one of 100 notes with 32 each at most 231, and both end within 2 s.
- flow: 20,000 and one more; the coin that leaves; the 501st gap by coin; left-out legs at a window's edges, their expiry, no
  snapshot; a leg that comes late finds its place (P: any order gives the same windows).
- data-jobs: a tenth of the formula and 1 less, the answer of `learn`. vet-tally: 21 and 22 characters, every reject code fits.
- data-plane, after 3h-5: `drainLogs(100)`, `auditCoverageBps`, `signalOpen`, a refused rent asked again, the new code and count.
- The C61 property and the replay run on with the new fields.

**As built** (2026-12-22; reviewed in R4 part 2). All eleven points are built as written above, and point 12:
1. **Changes**: fomo/audit.ts, fomo/anchors.ts, fomo/trades.ts, fomo/flow.ts, ingest/notes.ts, ingest/gaps.ts, ingest/logs.ts,
   app/health.ts, app/health-alerts.ts, app/data-jobs.ts, app/vet-tally.ts, app/data-plane.ts; for point 12 safety/policy.ts,
   safety/vet.ts, safety/deploy.ts and safety/probe.ts. app/data-jobs.ts may now take
   `rentFormula`, and only that, from chain/decode.ts, and ingest/notes.ts `poolAuthorityPda`, and only that, from
   venues/pda.ts (A12, with canaries). ops/mutate.py runs the tests once without a planted bug first and stops when they fail:
   a failing test of our own had made every planted bug of one set look caught (that set was run again).
2. **Beyond the text**: the characters a tick may parse (P147, measured); `report().signal` for C115; the gap ledger's ring
   drops its old drains 256 at a time (moving the whole list at every tick was most of a quiet tick's work); the plane gives
   the baselines the very AuditResult the signal gets.
3. **Readings**: R350 to R366 (in the tests' headers) are all accepted. Those that decide something: R350 `leftOutLegs` counts every
   leg left out, the unsized ones too; R352 the 30 good minutes run from the first good audit; R353 an audit with a side over 20%
   away opens `ratio-moved` even when its other page was not read (P142's text can be read both ways: the stricter one holds);
   R356 a note over the limit keeps its family, router and venue counts; R357 a note over 32 trades is accepted, one that a full
   tick skipped is not; R359 the 200 legs include waiting, foreign and left-out ones; R363 marker notes count for P145 also in a
   tick without a leg; R366 broken, cut, failed and over-32 notes add their text to the 800,000, copies and refused ones do not.
4. **What the tests found**: in the first code: `leftOutLegs` missed the unsized legs, and WSOL needed a check of its own (P148). In this design:
   a window whose end slot lies below its start slot (the feed went back) read gap-free although nothing could be judged, now
   `slot-unknown` (P141); a rent read while the clock cannot be read was called learned, now asked again (P150).
5. **Tests first**: by the test-engineer from the text above without the new code (D14); the data plane's by the main session.
   New files: tests/unit/app/data-plane-limits.test.ts, tests/property/ingest/notes-limits.property.test.ts. The main session's own
   tests beside them: the feed that went back, the one eviction gap's reach, an hour of the ring, both left-out numbers in the
   minute record, the signal's times.
6. **Planted bugs** (scratchpad mut-r4.py, on the real code): 112. 108 are caught (three of them by a test written for them). The other four change nothing that can be seen: the order of two
   legs of the same millisecond, a search that starts earlier and finds the same drain, and two that only keep memory longer.

**Checks** (2026-12-22), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
6,247 tests, 6,246 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.69% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.21 R4 part 2's fix round (design, 2026-12-22; tests first, then code)

R4 part 2 read 8da5396..6822274 (3h-5, part 1's fix round, 3h-6). Both reviewers: APPROVED WITH FINDINGS, no blocker
(docs/REVIEWS.md); part 1's findings are all confirmed fixed. C115's shadow was cleared to run on 6822274 for 30 minutes on
the public node. This part fixes the findings. Every change is stricter; no limit moves; no owner decision is needed.

**P152 The flow book's gaps: a limit, and once per moment** (security A, MEDIUM; the reviewer reckoned 0.5 to 2 s, measured by
the main session: **8.2 to 8.5 s** for one minute sample of 2,000 coins with 14,560 gaps; 0.06 s without gaps). A node that
breaks every second tick makes 1,820 gaps a code in 910 s, and `snapshot` went through all of them up to eight times a coin.
- Closed gaps that touch every coin are kept 200 a code (`FLOW_RULES.maxGapsOfCode`). When one more would stand for itself,
  the two of that code that ended first become one: the earlier start, the later end, the counts added, the lower and the higher
  slot (null when either is). It covers what lay between them too: stricter, never looser, and the newest gaps stay exact. Open
  gaps are not counted and never merged.
- The gaps are gone through once per span and moment, for the judgement and for the window's `gaps` codes alike, not once per coin.
- A coin's own `mint-evicted` gap is kept by coin (at most 500, then one that touches every coin, as P147 says; a second one of
  the same coin widens the first). It answers for that coin only: `pending` first, then `hard-gap`, and its code joins the others.
- What a snapshot says for a list of at most 200 gaps a code is exactly what it said before, but for a coin with two holes of its own that
  do not touch (the book makes none: each reaches back 910 s). Past 200 it is stricter for longer: after 45 minutes of one gap a second the
  15-minute window was `audited` again at minute 57 instead of 48 (one every 4 s: 47 instead of 46).

**P153 25 pools a read** (security B, risk 2, LOW). `NOTE_RULES.poolBatchMax` 100 becomes 25: each pool costs one address
derivation, measured 0.07 s for 100 ordinary ones and 0.2 s for slow ones; chosen by a hostile node perhaps 0.6 s, every 5 s.
25 every 5 s is 300 a minute; live, about 150 legs a minute would wait if every read failed.

**P154 The shadow remembers 20,000 coins** (security C, risk 3, LOW). `known` in startReadOnlyShadow takes no coin past
20,000 (`SHADOW.maxKnown`): a coin it does not know is never vetted after its 4 minutes. The first three are not concerned.

**P155 A17 and data-plane.ts, tighter** (security D, risk 4, LOW; tests only):
- An inner name of startReadOnlyShadow that equals an import or a top-level name of app/engine.ts is refused, so no scope can
  hide one (the reviewer's case: `const f = (helper) => helper; helper();`).
- Each imported name on the list is bound to its file and its own name there: `import { bootStorage as createSlotFeed }` is refused.
- What stands on the list of engine.ts itself (`isDataParts`, `SHADOW`) is judged like the shadow's own body.
- app/data-plane.ts gets a RUNTIME_IMPORTS_ONLY entry with exactly today's files, so that no storage, authority or run file can
  enter the shadow through it. 3i hands its storage in as an option, never as an import there.

**P156 The paper order's wait and read floor** (C121; risk 1, HIGH, due before the first paper trade; formula by the
risk-guardian, made stricter by it on 2026-12-22 after the tests' author's finding). ENGINE_DESIGN s.4 and s.17 are corrected by this. Two premises were wrong. The quote's slot is the pool read's
`contextSlot`, which may trail the feed by up to 23 slots, so a floor counted from it can lie before the decision. And a slot
takes about 214 ms (VERIFIED_FACTS s.4; the shadow measured 217 to 240), not 400: at 400 ms no attempt with inputs 200 ms old or
more could fill, at 214 ms some could be filled with a state from before the decision. That flatters.
With k = 1 (real) or 2 (shadow), n the attempt, X = extraLatencyMs, D = the inputs' age (X when unknown), Q = quoteSlot; the
same for buys and sells:
1. **Wait** w(n) = (k - 1) x D + k x n x X from the run's start (`attemptDelayMs` gains D; w(n) + D = L(n), so the shadow's extra D
   is waited, not only counted).
2. **The feed is read three times**: A once at the run's start (all attempts use it), S0 when the wait has ended, S1 when the settle has
   ended; each with its moment on the monotonic clock.
3. **Settle**: 1,000 ms from S0's reading (`PAPER_RULES.settleMs`), so that a node slightly behind can catch up. In the shadow the slowest
   answer trailed the stream by 864 ms; it may be raised on evidence, never lowered.
4. Then, in this order: a buy's gate (closed: `gate-closed`, no fee, the order stops); for n >= 2 the window by S1 (unknown, or past
   `lastFeedSlot`: `window-passed`, no fee, expired); from here on the attempt is sent and pays its fees.
5. **Floor** F = max(Q + ceil(w(n) / 400), A + floor(max(w', w(n)) / 250), S0, S1 - ceil(e / 200)), with w' the ms that really passed from A's reading to
   S0's (so a stalled event loop is covered too; w(n) at the least, as a timer may fire just under 1 ms early: 141 of 400 waits measured) and e those from S0's to S1's. A, S0 or S1 unknown, or S1 not above S0 (no new slot in a
   settle where four or five are due): `read-failed`, no read made. F past `endSlot`: `read-failed`, expired, no read made. Else the
   pool is read with F as its minimum slot; an answer below F is `read-early`, one past `endSlot` `read-failed` and expired.
6. An account close reads no pool: it takes S1, as before the feed's slot when its wait was over.
7. **A unknown** ends a buy or a sell after its first attempt: that attempt runs as above (wait, settle, a buy's gate) and is `read-failed` with
   its fees, the order is `failed`, and no second attempt is made, because waiting longer cannot make A known and only holds up the exit
   loop. S0 or S1 unknown, or a feed that stood still, ends only its attempt. An account close does not use A and goes on as before.
8. **Nothing is waited for in vain**: judged before the wait of attempt n, and before item 7: when Q + ceil(w(n) / 400) is above `endSlot`, no pool state
   could do, and for an account close the chain is past the end by then at any speed seen (for it this is only stricter). Without the wait,
   the settle or a read: a buy asks its gate first (closed: `gate-closed`, as above); then the attempt is `read-failed` with its fees and the order
   `expired`. The same for a sell and an account close, 1x and 2x, any n. (A shadow of a sale with 10-minute-old inputs slept 10 minutes for nothing.)
Why four terms: the feed keeps its last slot for 2,000 ms, so S0 alone can be old (found by the tests' author, measured with the real
feed: a sale filled 1.3 s too early). A + w' / 250 says how far the chain must have come since the start, whatever the feed says (217 to
240 ms a slot measured, so 250 seldom refuses a healthy read); S1 - e / 200 says where it was at S0's moment, counted back at no more
than 5 slots a second (4.7 measured), and corrects a feed that was silent and came back. Left, and accepted by the risk-guardian: with a
silent feed a real order's fill can still be about 2 slots early at n = 1, 4 to 5 at n = 3 (the shadow's, which waits longer, about 9); a feed already late at the start and staying equally late
is not seen (C123 counts those fills).
Unchanged: L(n) (`latencyMs`, the fill's too), `endSlot` = Q + 150, `lastFeedSlot` = `endSlot` - ceil(L(n) / 400), prices, fees, rolls.
`attemptWindow(quoteSlot, latency)` keeps `lastFeedSlot` and `endSlot` and loses `minReadSlot`. `attemptDelayMs(n, decidedAt, inputsAsOf,
model)` takes what `latencyMs` takes, checks it the same way, and gives w(n). A new pure `readFloor(quoteSlot: Slot, waitedMs: number,
start: FeedReading, waited: FeedReading, settled: FeedReading): Slot | null` gives F, with `FeedReading = { slot: bigint | null, atMs: number }`;
null when a slot is unknown (not a bigint, or below 0) or the third is not above the second. A bad quote slot or wait is a PaperModelError as
in `attemptWindow`; so are moments that are not finite or go back (`bad-time`). `PAPER_RULES` gains `settleMs: 1_000`, `slowSlotMs: 250`
and `fastSlotMs: 200` (ms a slot at the slowest and the fastest that this rule believes).

| Case (settle 1,000 ms, X = 2,000) | w | Q + ceil(w / 400) | A + floor(w' / 250) | S0 | S1 - ceil(e / 200) | F | |
|---|---|---|---|---|---|---|---|
| A: buy, 214 ms a slot, D = 1,000, Q = 1,000, the feed at 1,020 at the start, 1x n = 1 | 2,000 | 1,005 | 1,028 | 1,029 | 1,029 | 1,029 | read at 3,000 ms; a node 20 behind answers 1,014: refused |
| A, 2x n = 1 | 5,000 | 1,013 | 1,040 | 1,043 | 1,043 | 1,043 | |
| B: sell, 400 ms a slot, D = 200, Q = 1,000 = the feed, 1x n = 1 | 2,000 | 1,005 | 1,008 | 1,005 | 1,002 | 1,008 | 1,007 answers: refused (a chain this slow is not believed) |
| B, 2x n = 1 | 4,200 | 1,011 | 1,016 | 1,010 | 1,008 | 1,016 | 1,013 answers: refused |
| B at 214 ms a slot, 1x n = 1 | 2,000 | 1,005 | 1,008 | 1,009 | 1,009 | 1,009 | 1,014 answers: fills |
| B at 214 ms a slot, 2x n = 1 | 4,200 | 1,011 | 1,016 | 1,019 | 1,019 | 1,019 | 1,024 answers: fills |
| C: the feed and the chain at 850 at the start, the stream silent from 300 ms, one old slot in the settle; w = 2,000 | 2,000 | | 858 | 851 | 847 | 858 | read at 3,000 ms; a node 9 behind answers 855: refused |

What it means for paper results: the price can no longer come from before the wait has ended, but for the few slots named above. A buy lost to `read-failed` or
`read-early` also misses its possible loss, so those are counted and shown beside every paper result, sales too (C123).

**P157 An emptied curve is a finished one** (found by C115's shadow: 14 of its 29 vets; no reviewer finding). When a coin moves to PumpSwap,
pump.fun leaves its curve account in place with `complete` 1 and all four reserves 0 (seen live on 2026-12-22 and 2026-12-23, every finished curve
looked at; VERIFIED_FACTS s.17 had the real reserves only). The reader refused it as `malformed`, so the vet said `venue-unsupported`,
the shadow never went on to the coin's pool, and Phase 4's exit of a coin that moved while held could not have told a finished curve
from a broken one. It failed closed; nothing was at risk.
- `PoolRefusal` gains `curve-complete`. `poolReadOf` gives it for a curve that is `complete` with its virtual and real reserves all four 0, after
  the checks for `newer`, `malformed` and `quote-not-sol`, before the fees. Every other curve is judged as before: a complete one that still has its
  virtual reserves is read, one with a virtual reserve 0, or an emptied one that is not `complete`, is `malformed`.
- The vet's venue result for it is what a complete curve already gives: `reject`, `curve-complete`, `{}`. The pool reader counts it under its own
  code and answers null, as for every refusal, so one read alone still does not tell an exit why: C122 grows by that (Phase 4's exit asks for the reason). The 115 B curves (s.18's note) stay refused as `malformed`.

**Conditions, new or changed**
- C121: closed by the risk-guardian on 2026-12-23, on P156 as built.
- C122 (Phase 4's exit loop) grows: after a 403 the pool reads stop for about 15 minutes, and a restart meanwhile never confirms the
  cluster, so no sale is possible at all: its own message to the owner. A wrong cluster lasts until a restart. `slot-unknown`
  is not in exit-step.ts's BLOCKED set, so it never counts toward `exit-blocked`: it must. A node that keeps the slot feed silent stops every
  paper sale while each try pays its fees (P156): the owner's message covers it. So does a stream that trails: a slot below the accepted one does not
  move the feed, S1 then equals S0 unless an HTTP answer comes in the settle, and most paper sales are refused; C123's report shows the count. After `failed` or `expired`
  the exit loop never sends a new order at once: a pause and a limit first. A coin that finished its curve while the
  bot was down is sold on C73's canonical pool.
- **C123**: beside every paper result Phase 4's report shows, for buys and for sells: orders that ended `read-failed` or `read-early` (a refused
  buy misses its possible loss; a refused sale keeps a position that may recover); fills that came after a refused read (about 2 s later, cheaper in a
  falling coin); the `below-min` answers of the real order's own fill reads (the pool reader turns a state below F into null, so the engine stores
  `read-failed`; the reader's total also has the entry and exit steps' reads and the shadow's); and fills made while the stream was not live at the start.
  The report also says that a slow chain stops paper sales: a fill is certain only up to about 375, 312 and 291 ms a slot for n = 1, 2 and 3.
  And Phase 4's exit loop must hand over fresh inputs: at X = 2,000 the shadow of a sale whose inputs are known to be over 56 s old always
  expires (with an unknown age it waits 6 s and can land), and a shadow sale that does not land is worth 0, which would say nothing about the market.
  The other way round it could flatter: an unknown age is taken as 2 s. So Phase 4 always hands over the inputs' real age, for buys and sales, and
  the report counts the orders whose age was unknown.

- **C125** (security's confirmation, LOW, tests only; first thing in 3i, before it adds storage): A17 looks one level deep. A test must follow the runtime
  imports from A17's files and refuse storage/, app/run-files.ts, app/authority.ts, app/storage-boot.ts, app/approve-tx.ts, signer/, telegram/, ops/ and
  cli/. Today one storage file is loaded, not used: app/faults.ts takes the class `StorageError` from storage/sqlite.ts; a file of its own for that class
  removes the exception. No database is opened by the shadow.

**Accepted as they are** (both reviewers): R270 to R282, R310 to R330, R350 to R366, the 800,000 characters, the first page's
`feed-unknown`, a vet still running at stop(), RPC_ERRORS beside PROVIDER_BLOCKED, open times that go on after stop(), the joined
breakers, close(), `failureWord`, s.21.19 item 10 and the CLUSTER row.

**Tests to write first** (test-engineer, from this text; P: property):
- flow (P152): 200 and 201 gaps of one code; which two merge, and what the one says; open gaps not counted; codes apart; the windows'
  answers with at most 200 a code equal a plain reference; P: with any gaps a window is never complete, nor gap-free, where the
  reference without a limit is not, and `gaps` holds every code the reference has; a coin's own hole answers for it alone, before,
  on and after the window's edges, with and without `pending`; two of the same coin; 501 of them; 2,000 coins with a full list
  end within 1 s (a generous bound: today's code needs 8 s).
- notes (P153): 25 and 26 waiting pools; the 26th comes after the first are learned.
- the shadow (P154): coin 20,001 is never vetted by the 4-minute rule; the ones before it are.
- A17 (P155): the reviewer's two cases as canaries, and a name bound to another file; a body of `isDataParts` that names storage.
- the emptied curve (P157): complete and all four 0 on each layout: `curve-complete` from `poolReadOf`, from the vet, and in the reader's counts;
  each single reserve not 0, and `complete` 0 with all four 0: as before; the shadow then vets the canonical pool, once.
- the paper wait (P156): the cases above to the ms and the slot, 1x and 2x, buy and sell, n = 1 to 3; a stalled event loop (w' far above w); A, S0 or S1
  unknown; S1 equal to S0; P: F is never below A + floor(max(w', w) / 250); a 214 ms world with a node 23
  slots behind; an unknown feed at S0 or S1 (fees, no read), at the window check; a gate that closes during the settle; F on `endSlot` and one
  past it; a slow first read; D null; an account close; P: no landed fill's slot is below S0 or below Q + ceil(w / 400), whatever the
  node, the feed and the clock do; P: w(n) + D = L(n). Items 7 and 8: A unknown for a buy, a sell, a close and the shadow; the wait that ends on
  `endSlot` and one slot past it, at each n, gate open and closed; a shadow with 10-minute-old inputs sets no timer.

**As built** (2026-12-23; confirmed by both reviewers, docs/REVIEWS.md). P152 to P157 are built as written above:
1. **Changes**: fomo/flow.ts (P152), ingest/notes.ts (P153), app/engine.ts (P154), execution/paper-model.ts and execution/paper-exec.ts (P156),
   ingest/pools.ts, app/pool-reader.ts and safety/vet.ts (P157). P155 is tests only. No limit in config/ or risk/ moved.
2. **Measured**: the minute sample of 2,000 coins with 14,560 gaps: 0.04 to 0.07 s, was 8.2 to 8.5 s; the slowest tick that brings gaps 6 ms.
3. **What the tests found**: in this design: S alone could be 2 s old (P156 got its four terms), timers fire just under 1 ms early (max(w', w)), P157's
   first text was too wide. In the first code: a gap that was open and then closed passed the limit of 200; a coin's own hole told open
   stayed open when it closed; a moment given as a text was taken for a number.
4. **Readings** R370 to R381 (P152 to P155, P157) and R390 to R406 (P156; R400 replaced by item 7), in the tests' headers, are all accepted. Those that decide something:
   R373 two closed holes of one coin are one, over what lay between; R379 only the flag and the four reserves decide; R391 the settle is
   1,000 ms from S0's reading, also when a slow read used up the next wait; R392 an unknown feed ends only its attempt, F past the end the order;
   R398 the real pool reader turns a state below F into null, so the engine stores `read-failed`, never `read-early`; R403 item 8 is judged before item 7; R406 an account
   close with A unknown makes all its attempts.
5. **Tests first**: by two test-engineers from the text above without the new code (D14). The main session's own beside them: old holes leave, and
   after the 501 are one a later eviction is its own coin's again (flow-gaps.test.ts); the floor with a timer that fires early (paper-model.test.ts).
   At 400 ms a slot a paper order no longer fills, so the engine tests that need a fill run at 214 ms, as mainnet does.
6. **Planted bugs** (scratchpad mut-r5.py, on the real code): 91 (flow book 32, notes, shadow and curve 14, paper wait 45), 89 caught, two of them only
   after the main session's two tests above. The 2 left change no answer: merging by start instead of by end covers the same time, and a
   merged gap's count shows nowhere. The testers' own, on their own versions: 175 (108 paper, 67 the rest), all caught.

**Checks** (2026-12-23), all exit 0: typecheck, lockfile check; coverage in a scratch checkout of exactly this commit:
6,411 tests, 6,410 passed, 0 failed, 1 skipped (the storage test that a scratch checkout skips), 99.69% lines; root pytest, ruff, mypy, guard-hook tests.

### 21.22 C115: the read-only shadow's 30 minutes (2026-12-22, on 6822274)
Public node, from the build sandbox, no key, nothing stored, both reviewers' conditions met. Numbers only.

| What | Result |
|---|---|
| Notes | 10,263 (5.7 a second), all accepted; 0 broken, truncated, unreadable, over a limit or ahead |
| Legs | 4,382, 4,381 decoded; pools resolved 369, unresolved 118; no unknown or newer layout |
| Loops | 0 throws; longest block 74 ms, none over 100 ms; 160 MB |
| Requests | 305 answered, 2 failed, 67 shed at the lowest rank, 0 denied to buys, sales or vets; 2 answers "too many"; **0 simulations** |
| Audits | 10 done, 5 skipped; coverage median 87.6%, lowest 72.1% |
| Stream | **17 reconnects**, 18 spells down |
| Entries blocked by DATA_STALE | **1,572 of 1,800 s**; FOMO_SIGNAL all of it (`drops-unmeasured`, as expected until C110) |
| Windows gap-free | 1 minute 3,115 of 7,445; 5 minutes 340; 15 minutes 0 |
| Vets | 29: 14 emptied curves (P157), 8 not quoted in SOL, 3 to the end (`kept-rent-unknown`, P74), 4 `stale-read` |
| Slots | 216 ms each; an HTTP answer trailed the stream by at most 4 slots and 864 ms (n = 238) |

**What the stream numbers do and do not say.** An 8-minute check with a second stream that carried slots only: both fell behind the HTTP answers
after about a minute (10 to 30 slots, up to 44) and ended with code 1006 after 11 to 136 s, independently, while HTTP answered in 25 to 31 ms at the
newest slot. So it is not our load. The sandbox's own notes list WebSocket upgrades as not supported by its proxy, so neither the node nor the
bot can be judged from this. The health rules did what they should: no entry was possible for most of the time.
- **C124**: the shadow runs again, 30 minutes, on the machine and with the provider the bot will use, before any paper result counts (Phase 7 at the
  latest; possible on the owner's computer before). It must show: reconnects an hour, the share of time DATA_STALE blocks, windows complete, and the
  stream's lag behind HTTP. **If the stream trails HTTP by more than 5 slots in over 1% of
  samples, the risk-guardian looks at P156's floor again** (A, S0 and S1 would trail with it); if the 99th percentile of the answers' lag is above
  1,000 ms, the settle is raised.

### 21.23 C125: the shadow's imports, followed all the way (2026-12-23; tests first, then code)

A17 (s.21.9, P155) judges what startReadOnlyShadow names and where those names come from. It does not see what those files import in
turn. Before this step that reached 70 files, one of them storage/sqlite.ts: app/faults.ts takes the class `StorageError` from it. No database is
opened, but node:sqlite and node:fs are loaded, and a later import in app/slots.ts or app/time-guard.ts could reach a run file unseen.

**The class gets a file of its own**, core/storage-error.ts: `StorageError`, `StorageErrorCode` and `cleanDetail` (now exported, sqlite.ts uses it too) move there unchanged
(same texts, codes, name, 200 characters). It imports nothing. storage/sqlite.ts takes them from there and re-exports `StorageError`
and `StorageErrorCode`, so storage/ and every other importer stay as they are and there is one class, whichever file it is taken from.
app/faults.ts takes it from core/. app/telegram-loop.ts stays as it is (it uses storage anyway).

**The rule (A17, one more part).** Start from the files A17's list names (`FROM_FILES`) and follow every import that is there when the
bot runs. The files reached, the first ones included, must keep to this:
1. No file of storage/, signer/, telegram/, ops/, cli/, strategies/, exits/, research/, reports/ or ai-review/.
2. Of app/, only the files on an exact list: today chain-health, data-jobs, data-plane, faults, health-alerts, health, loops, pool-reader,
   slots, tags, time-guard and vet-tally. So app/engine.ts, run-files.ts, authority.ts, storage-boot.ts, approve-tx.ts and every other app/
   file are refused. The list says no more than is reached: a name on it that is not reached fails the test too.
3. risk/approval.ts is refused.
4. Of Node's own modules only node:crypto (with or without `node:`); a package is refused.
There is no exception.

**What counts as an import when the bot runs**: `import` and `export ... from` in every form, `import './x.ts'` alone, `export *`, and
`import { type A } from './x.ts'`, because Node still loads the file (it drops the names, not the import). Only `import type ...` and `export type
... from` as a whole do not count. An `import()` call, a `require` or an `import x = require()` in a reached file is refused, whatever it names.
A path that leaves src/, or names no file there, is refused, never skipped.

A refusal names the chain that led there (for example `app/faults.ts > storage/sqlite.ts`), so that the reader sees which import to remove.

**Tests to write first**
- The rule as a function over a set of files given as text, so that canaries need no file on disk; then the real src/.
- Canaries, each alone: a storage file one, two and three levels deep; each refused folder; each app/ file named above; risk/approval.ts; node:sqlite,
  node:fs, `fs`, a package; each form of import, `import { type A }` and `export *` among them; `import()`; a path out of src/, one that does not
  exist; a loop of imports ends; a whole `import type` is allowed; a listed app/ file that is no longer reached.
- The real src/ with app/faults.ts taking the class from storage/sqlite.ts again is refused (today's code fails here).
- core/storage-error.ts: the class from both files is the same one, `instanceof` holds both ways, the text is cleaned and cut as before, it imports nothing.

**As built (2026-12-23).** The rule is `reachProblems` in shadow-rules.test.ts, over a src/ given as text. Its readings are R410 to R414: a chain
ends at the refused file; `require` is refused by name, called or not; a path must name a .ts file of src/ letter by letter; a listed app/
file that only an `import type` leads to counts as not reached; the new file imports no type either. The real src/ reaches 70 files,
none of storage/, and of Node only node:crypto. Planted bugs: 97 by the test's author in a trial copy, 14 in the committed code, all caught.
What it does not say:
- **It limits what the shadow's makers can reach, not what the process loads.** startReadOnlyShadow stands in app/engine.ts, which imports
  storage for the paper engine, so node:sqlite and node:fs are still loaded in a process that runs the shadow. A17 keeps them out of its body.
- The refused folders are a list, so a new top-level folder is not on it; import-graph.test.ts refuses a folder it does not know, and
  `process.getBuiltinModule` in every file.

## 22. The 3i design detail (UNREVIEWED, to review R5)

### 22.0 In plain English

The bot now writes three things to its database: what each safety check of a coin said, once a minute how the ten busiest coins
were traded, and once an hour what "normal" looks like for FOMO's activity. The last one lets the bot wait minutes, not hours,
after a restart before it knows what normal is. The rest is for tuning and for looking back.

- These rows are notes, never permissions. No code in the bot reads a stored safety verdict back.
- A coin whose passed check could not be written down is not bought. A failed write never opens a door, it only closes one.
- No person's address, signature or tag is stored: numbers, a few fixed words, and the coin's own address.
- When the disk is slow or the database is busy, the notes stop for five minutes, and entries with them. Exits go on.
- About 6 MB a day, about 185 MB after a month; then the oldest leave.

Nothing here changes a limit. There is no question for the owner.

### 22.1 What is stored, and what is not

| Table | One row is | Kept | Read back by |
|---|---|---|---|
| `safety_verdicts` | one finished vet | 30 days | nothing in the bot |
| `flow_minutes` | one window (1, 5 or 15 minutes) of one coin in one minute sample | 30 days | nothing in the bot |
| `flow_baselines` | one UTC hour's reading | 8 days | the data plane, once a start |

**Which vets (P158).** Every finished vet, each verdict object once: passes and rejects. The brief (s.8) asks for every rejection with
its reason, and a pass without its rejects shows nothing. It is cheap: the shadow made 29 in 30 minutes, and s.9's ceiling of one per
10 s is 8,640 rows a day. Not stored: a `busy` answer (`queue-full`, `voided`), which judged no coin, and 'bad-request'. Both are counted by the tally already.

**Which coins (P160).** The book holds up to 2,000 coins; the shadow sampled about 250 a minute. All of them, three windows each, would be
about a million rows a day. So one sample stores the **10 coins with the most distinct buyers in their 5-minute window**
(ties: more legs in that window, then the mint's text in code unit order) out of those with at least one leg in it. The choice uses only what was known at that
moment, so it favours no coin that did well later. Each row also holds `coins`, how many had a leg, so a reader sees that the sample was cut.

**Left out on purpose:**
- `creatorKey` and every other tag, holders, owners, the pool's address (it follows from mint and venue), signatures, raw notes, gap lists.
- **A check's `numbers`, its `why` included (P159)**: about 85 words in seven files would each have to be on a list. The reason, the
  check that failed and the figures below answer "which rule, by how much". The words stay in the report's counts (vet-tally).
- Of a window: `sells` (legs minus buys), `netLamports` (buys minus sells), `complete` (`why` is 'gap-free' or 'audited'), `gapFree`
  (`why` is 'gap-free'), `coverageBps`, `gaps`, `lateTrades`, `legsWithUser` (legs minus no-user legs), `solLegShareBps`, and
  `unsizedLegs` (inside `leftOutLegs`). FOMO_SIGNAL's state is not in the record either.
- The tables `tokens`, `creator_blocklist`, `health_events` and `budget_usage` of ARCHITECTURE s.7: nothing needs them now.
- **A price.** These rows do not say what a coin was worth later. The brief's "measure what rejected tokens did" needs price samples; that is Phase 4's (C127).

### 22.2 Migration 4 (`storage/schema-v4.ts`)

`SCHEMA_V4: Migration = { version: 4, name: 'schema-v4', sql }` and the frozen `SCHEMA_V4_COPIES`, built as schema-v3.ts builds its own.
Three tables and three triggers. No index, no row, no ALTER, no foreign key. All three tables are STRICT.
`text oneOf X` below means a CHECK `IN` the list X of the copies; `mint` is the new codec fragment of s.22.3.

```sql
CREATE TABLE safety_verdicts (
  id INTEGER PRIMARY KEY CHECK (id >= 1),
  at INTEGER NOT NULL              -- ms: when it was written down, so when the bot knew it
  mint TEXT NOT NULL               -- mint
  venue TEXT NOT NULL              -- oneOf venues
  verdict TEXT NOT NULL            -- oneOf verdicts
  reason TEXT                      -- null, or oneOf reasons
  failed_check TEXT                -- null, or oneOf checks
  rule_version TEXT                -- null, or exactly 'r1-' and 16 of 0-9a-f (19 characters)
  slot INTEGER                     -- null, or slot
  token_program TEXT               -- null, or oneOf tokenPrograms
  liquidity TEXT                   -- u64OrNull
  pool_min_trade TEXT              -- u64OrNull
  cost_min_bps INTEGER             -- null, or 0 to 2^53 - 1
  cost_max_bps INTEGER             -- the same
  holder_accounts INTEGER          -- null, or 0 to 20,000
  holder_owners INTEGER            -- the same
  top10_bps INTEGER                -- null, or 0 to 10,000
  largest_bps INTEGER              -- the same
  venue_held_bps INTEGER           -- the same (HolderStats.excludedBps)
  creator_bps INTEGER              -- the same
  probe_outcome TEXT               -- null, or oneOf probeOutcomes
  probe_attempts INTEGER           -- null, or 0 to 3
  probe_loss_bps INTEGER           -- null, or -(2^53 - 1) to 2^53 - 1
  CHECK ((verdict = 'pass') = (reason IS NULL))
  CHECK (failed_check IS NOT NULL OR verdict = 'pass' OR reason = 'internal')
  CHECK (verdict = 'reject' OR (failed_check IS NULL AND rule_version IS NOT NULL AND pool_min_trade IS NOT NULL AND probe_outcome IS 'pass'))
  CHECK (the five holder columns before creator_bps are all null or all set)
  CHECK (creator_bps IS NULL OR holder_accounts IS NOT NULL)
  CHECK ((probe_outcome IS NULL) = (probe_attempts IS NULL))
  CHECK (probe_loss_bps IS NULL OR probe_outcome IS NOT NULL)
) STRICT

CREATE TABLE flow_minutes (
  at INTEGER NOT NULL              -- ms: when the sample was taken; its windows end 10 s before
  mint TEXT NOT NULL               -- mint
  minutes INTEGER NOT NULL         -- 1, 5 or 15
  coins INTEGER NOT NULL           -- 1 to 2,000
  why TEXT NOT NULL                -- oneOf whys
  legs, buys, no_user_legs, sol_legs, distinct_buyers, distinct_sellers, left_out_legs   -- INTEGER NOT NULL, 0 to 20,000
  buy_lamports, sell_lamports      -- TEXT NOT NULL, u64
  median_buy TEXT                  -- u64OrNull
  top_buyer_bps, same_slot_bps, same_size_bps   -- INTEGER, null or 0 to 10,000
  acceleration_bps INTEGER         -- null, or 0 to 2^53 - 1
  PRIMARY KEY (at, mint, minutes)
  CHECK (buys <= legs AND no_user_legs <= legs AND sol_legs <= legs)
  CHECK (acceleration_bps IS NULL OR minutes = 1)
) STRICT, WITHOUT ROWID

CREATE TABLE flow_baselines (
  hour INTEGER PRIMARY KEY         -- ms, a whole UTC hour (hour % 3600000 = 0): the hour's start; known one hour later
  marker_per_min INTEGER           -- null, or 1 to 1,000,000
  decode_bps INTEGER               -- null, or 9,000 to 10,000
  signer_ratio_bps, fee_ratio_bps  -- INTEGER, null or 0 to 1,000,000
) STRICT
```
Real SQL has a CHECK where a remark stands here; scripts carry no comments. `flow_baselines.hour` is NOT NULL too, which does nothing: SQLite
gives a null INTEGER PRIMARY KEY the next number, and only the whole-hour CHECK refuses that.
Each table has one trigger, `<table>_no_update`: BEFORE UPDATE, abort. Messages: 'a safety verdict is never changed', 'a flow row is
never changed', 'a baseline hour is never changed'. A DELETE has no trigger, because the database cannot know the time; rule A9 holds it (s.22.8).
**An INSERT OR REPLACE gets past these triggers** (SQLite fires no update trigger for it, also with recursive triggers on). Only A9 stops it.

**Why `at` and not the minute (P161).** A label rounded down to the minute would say that the bot knew something up to 59 s before it did.
Research on such rows would look ahead. `at` is the true moment.

**Why WITHOUT ROWID (P167).** The key is 50 of the row's 120 bytes. A second copy of it in an index would add about 40%. Rows arrive in key order.

**The copies**, each tied to its source by a test, not by an import (storage/ takes no value from those folders):

| Copy | Values | Source |
|---|---|---|
| `venues` | 3 | risk/plan.ts VENUES |
| `verdicts` | pass, reject | VetVerdict |
| `reasons` | every RejectCode but `busy`: 36 | safety/policy.ts |
| `checks` | 13 | safety/vet.ts VET_CHECKS |
| `tokenPrograms` | spl, token-2022 | venues/spl.ts |
| `probeOutcomes` | 11 | safety/vet.ts ProbeOutcome |
| `whys` | 9 | fomo/audit.ts CompletenessWhy |
| `minutes` | 1, 5, 15 | fomo/flow.ts |
| `maxCoins`, `maxLegs`, `maxAccounts` | 2,000; 20,000; 20,000 | FLOW_RULES, HOLDER_RULES |
| the ranges of `flow_baselines` | above | fomo/anchors.ts readingOf |

A test that reads a union type does it with a `Record<Union, 1>` in the test, so a new member does not compile until the test names it.
**A new code later (P171)** needs a new migration: the CHECK lists are pinned and ALTER is refused. That migration makes a table of a new
name; the old one is dropped after its 30 days or in the same script. A forgotten one fails the tie tests, and at run time the write is refused, so no buy.

**The upgrade.** Nothing in `migrate` changes but the list: `MIGRATIONS = [V1, V2, V3, V4]`. What must hold, with a test each:
- From 3 with rows in every table: the health check, one copy `pre-migration-v3-v4-<stamp>.sqlite`, checked by `checkCopy` at version 3 (8a's C16), then
  migration 4 in its own transaction with its version row, then the health check. Every old row is byte for byte as before.
- From 1 or 2: one copy, then each missing migration in order. Killed between two of them: the next start goes on from the last whole one, with a new copy.
- Killed or failed inside migration 4: none of its tables and no version row; version 3 still opens with the old code.
- A copy that is not sound: no migration runs, the file is kept as `.unsound.sqlite`, the start is refused.
- Version 5 or a changed hash: `schema-newer`, `schema-edited`; the start is refused, nothing is written.
- **The old code refuses a version 4 file** (`schema-newer`). Going back to the old build therefore means restoring the copy, by the owner's hand.
- The engine's start sees it as `BootReport.schemaVersion` 4 and nothing else: no new required row, no new boot step.
- The hash of `SCHEMA_V4.sql` is pinned as `PINNED_V4` in schema-v4.test.ts and listed in fixture-scan.test.ts, set by the author of the code and checked by both reviewers.

### 22.3 The two repositories

New shared parts:
- codec.ts: `mint(c)`, the CHECK fragment: ASCII text of 32 to 44 characters, only base58 ones. `mintParam(v: string): string`: exactly a canonical 32-byte
  address, else `bad-param`. The fragment is looser than the writer on purpose (SQL cannot decode base58), as for JSON.
- repo-util.ts: `assertRecord(record: object, mint: string | null, what: string): void`, the two scans of C22 and C61, in this order: `mintParam(mint)`
  when it is not null; `assertNoAddress(record, mint === null ? [] : [mint], what)`; `assertNoSecrets(text, what)` on every string in the record, inner ones too, each alone, **but the value of its field `mint`**. The labels are 'verdict-row', 'flow-row' and 'hour-row'.

**The coin's own address is not searched for secrets (P165).** The secret filter refuses any text that holds a word such as "secret" or "apikey" in any case.
A coin's maker chooses its address, and six letters are cheap to find. Such a coin would raise `bug`, and anyone could switch off all
entries for the price of one coin. `mintParam` is the check for that field: 32 bytes as base58 are exactly what is wanted there. So these two files do not
use `idParam` or `codeParam` for it. (T1 still refuses to buy such a coin, with a warning only: idParam.)

```ts
// storage/repo-safety.ts (types only from safety/ are allowed; it takes none: a plain record is enough)
export type VerdictReason = (typeof SCHEMA_V4_COPIES.reasons)[number];        // and Venue, Check, Outcome alike
export interface VerdictRecord {
  readonly at: number;
  readonly mint: string;
  readonly venue: VerdictVenue;
  readonly verdict: 'pass' | 'reject';
  readonly reason: VerdictReason | null;
  readonly failedCheck: VerdictCheck | null;
  readonly ruleVersion: string | null;
  readonly slot: bigint | null;
  readonly tokenProgram: 'spl' | 'token-2022' | null;
  readonly liquidity: bigint | null;
  readonly poolMinTrade: bigint | null;
  readonly costMinBps: number | null;
  readonly costMaxBps: number | null;
  readonly holders: { readonly accounts: number; readonly owners: number; readonly top10Bps: number; readonly largestBps: number; readonly venueHeldBps: number; readonly creatorBps: number | null } | null;
  readonly probe: { readonly outcome: VerdictOutcome; readonly attempts: number; readonly lossBps: number | null } | null;
}
export const VERDICT_KEEP_MS = 2_592_000_000;                                 // 30 days
export function addVerdict(tx: Tx, r: VerdictRecord): void;
export function pruneVerdicts(tx: Tx, now: number): number;                   // rows deleted, at most 1,000

// storage/repo-flow.ts
export interface FlowRow {
  readonly mint: string; readonly minutes: 1 | 5 | 15; readonly why: FlowWhy;
  readonly legs: number; readonly buys: number; readonly noUserLegs: number; readonly solLegs: number;
  readonly distinctBuyers: number; readonly distinctSellers: number; readonly leftOutLegs: number;
  readonly buyLamports: bigint; readonly sellLamports: bigint; readonly medianBuy: bigint | null;
  readonly topBuyerBps: number | null; readonly sameSlotBps: number | null; readonly sameSizeBps: number | null;
  readonly accelerationBps: number | null;
}
export interface FlowSample { readonly at: number; readonly coins: number; readonly rows: readonly FlowRow[] }
export interface HourRow { readonly hourUtcMs: number; readonly markerPerMin: number | null; readonly decodeShareBps: number | null; readonly signerRatioBps: number | null; readonly feeRatioBps: number | null }
export const FLOW_KEEP_MS = 2_592_000_000;                                    // 30 days
export const HOUR_KEEP_MS = 691_200_000;                                      // 8 days
export function addFlowSample(tx: Tx, s: FlowSample): boolean;                // false: `at` is not later than the newest stored one
export function addHour(tx: Tx, h: HourRow): boolean;                         // false: that hour is stored already (it stays as it was)
export function readHours(r: Reader, now: number): readonly HourRow[];        // hours in [now - 7 days, now), the newest 168, oldest first
export function pruneFlow(tx: Tx, now: number): { readonly flow: number; readonly hours: number };
```

**What each writer does, in this order.** Everything before step 5 happens before the first statement, so a refusal leaves nothing written.
1. The fields of the type, the inner ones too, are read once into a plain frozen copy; any other field is not read. Not an object, a missing field (`undefined`), or a throwing getter: `bad-param`.
2. `mintParam`: `bad-param`. 3. `assertNoAddress`: an AddressError. 4. `assertNoSecrets`: a SecretError.
5. Every field against its list or range, then the CHECKs between fields of s.22.2: `bad-param`. A 22-character tag in any text field ends here.
6. The write, with `expectChanges`.

So the first fault decides: a foreign address in `reason` is an AddressError, a tag there is `bad-param`, a text with "sk-ant-" a SecretError.
`addFlowSample` checks every row before it writes one. It refuses more than 30 rows, a (mint, minutes) twice, a mint without exactly its three windows,
`coins` below the number of mints, and rows with `coins` 0. A sample of no rows writes nothing and returns true.
`readHours` treats a cell it cannot read as `bad-cell` and gives none: a stored value is never guessed.

**The deletes** (constant text, these and no others):
```sql
DELETE FROM safety_verdicts WHERE at < ? AND id < (SELECT min(id) FROM safety_verdicts) + 1000
DELETE FROM flow_minutes WHERE at < ? AND at < (SELECT min(at) FROM flow_minutes) + 3600000
DELETE FROM flow_baselines WHERE hour < ?
```
The parameter is `now` minus the keep time, at least 0. A row exactly that old stays. One pass takes at most 1,000 verdicts and one hour of samples (1,800 rows),
so a bot that was off for a month catches up in half a day and no pass is long.

**No reader of verdicts or flow rows (P168).** Nothing in the bot needs one, and a function that does not exist cannot turn a stored verdict into an approval (C99). The tests read with plain SQL.

### 22.4 The writer: `app/records.ts`

```ts
// app/data-plane.ts: what the plane may do with storage; a new required field of DataPlaneOptions
export interface PlaneRecords {
  /** True exactly when this verdict is stored. Never throws. */
  verdict(v: VetVerdict): boolean;
  /** Every coin's record of one minute sample. Never throws. */
  sample(coins: readonly FlowMinuteRecord[]): void;
  /** Stores the hours not stored yet. Never throws. */
  hours(rs: readonly HourReading[]): void;
  /** Oldest first; [] when there are none or they could not be read. Never throws. */
  readHours(): readonly HourReading[];
}
//   readonly records: PlaneRecords | null;      null: nothing is stored, and no pass is usable

// app/records.ts
export const RECORD_RULES = Object.freeze({ topCoins: 10, slowMs: 250, pauseMs: 300_000, alertEveryMs: 3_600_000 });
export interface RecordCounts {
  readonly verdicts: number; readonly samples: number; readonly flowRows: number; readonly hours: number; readonly pruned: number;
  /** Calls that wrote nothing: the clock was not trusted; a pause; `at` not later than the newest. */
  readonly noClock: number; readonly paused: number; readonly notLater: number;
  readonly failed: number; readonly slow: number;
  /** The longest write, in ms. */
  readonly longestMs: number;
}
export interface Records extends PlaneRecords { counts(): RecordCounts; close(): void }
export function createRecords(o: { readonly db: Db; readonly clock: Clock; readonly guard: TimeGuard; readonly mono: MonoClock; readonly faults: FaultSink; readonly alerts: AlertSink }): Records;
```

The file reads the clock, asks the guard, runs one transaction, and handles what goes wrong. It is made by `startPaperEngine` alone, after the fault sink and before the plane.

**One write, the same for all three kinds:**
1. After `close()`: nothing, silently. In a pause: nothing, `paused` + 1.
2. `now = clock.now()`; `guard.trusted(now)` must be true, else nothing, `noClock` + 1 (P166). No alert: the CLOCK breaker says it already.
3. `m0 = mono.nowMs()`, then one `db.transaction`, then `m1`.
4. **It threw**: `failed` + 1, a pause starts, and the fault goes on by its kind:
   - `busy`: not reported to the fault sink. Three busy faults in ten minutes store the disk halt, which only the owner lifts; a note that waited must not do that.
   - every other: `faults.report('record', classify(e))`. An AddressError or SecretError is `error:unexpected`: the `bug` latch and alert (C64). A `bad-param` or `constraint` is a bug alert.
     A full disk or an I/O error latches entries and stores the disk halt, as everywhere.
5. **It took more than 250 ms** (`m1 - m0`, the lock's wait included): `slow` + 1 and a pause starts. What was written counts as written.
6. A pause lasts 300 s from `m1`. A pause that starts for `busy` or slowness sends the alert `records-paused` (warn, `codes: ['busy']` or `['slow']`), at most once an hour.
   When the monotonic clock cannot be read, the write counts as slow and the pause lasts until it can be read and 300 s have passed.

`FaultSite` gains `'record'`. It is no exit site.

**verdict(v)**: `busy` not null: false, nothing is written. A verdict object already stored (a WeakSet): true, nothing is written. Else `addVerdict` with
`verdictRecordOf(v, now)`; true only after the commit, and only then the object is remembered, so a pass from the cache is tried again after a pause.
`verdictRecordOf` reads each field of the verdict once:
- `reason` as it is. `failedCheck`: the name of the first check whose result is not 'pass'; null when there is none.
- `ruleVersion`: null for ''. `costMinBps`, `costMaxBps`: `estCostBps`. `holders`: null, or HolderStats' numbers without the slots and `queries`.
- `probe`: null unless a check named 'sell-probe' is in the list (before that the summary's 'inconclusive' says only that no probe ran).
- `creatorKey`, `pool`, `checks`, `extensionTypes`, the probe's slot and instruction are not taken.

**sample(coins)**: keeps the coins with at least one leg in their 5-minute window, counts them (`coins`), takes the first 10 in P160's order, and makes three
rows of each; the acceleration goes on the 1-minute row. Then in **one transaction**: `addFlowSample`, `pruneVerdicts`, `pruneFlow`. All or nothing, one disk flush a minute.
With no such coin the pruning still runs. When `addFlowSample` says false, `notLater` + 1, and the pruning is kept.
So the rows of one `at` are always a whole sample. Two neighbouring `at` more than 90 s apart mean that nothing was recorded between them, not that nothing was traded.
(A minute in which no coin had a trade looks the same. The live stream had about 146 trades a minute.)

**hours(rs)**: those whose hour is not in the set of stored hours, oldest first, one transaction for all; then they are in the set. A failed write tries again after the pause.
**readHours()** gives the repository's rows as HourReadings and fills that set. It ignores a pause and asks no guard (the plane has asked). A throw is handled as in item 4, and the answer is [].

### 22.5 Who calls it, and when

```mermaid
sequenceDiagram
  participant E as Entry (Phase 4)
  participant P as Data plane (the wrap)
  participant S as Safety service
  participant R as records.ts
  participant D as SQLite
  E->>P: safety.vet(request)
  P->>S: vet
  S-->>P: verdict (fresh, joined or from the cache)
  alt busy or bad-request
    P-->>E: as it is, nothing stored
  else
    P->>R: verdict(v)
    R->>R: closed, paused, clock trusted?
    R->>D: BEGIN, INSERT safety_verdicts, COMMIT
    alt stored
      R-->>P: true
      P-->>E: the verdict
    else not stored
      R-->>P: false
      P-->>E: a reject as it is, a pass as reject busy voided
    end
  end
  Note over E: entryVerdictOf refuses everything but a fresh pass, then T1 and the risk engine
```

**In app/data-plane.ts:**
- `safety` becomes `recorded(tally.wrap(vetting))`. The tally stays inside, so its counts are the vets' own. `recorded` hands 'bad-request', busy answers and rejects on
  whatever the write did. A **pass** is handed on only when `records` is not null and `records.verdict(v)` gave exactly `true`; a throw is no.
  Otherwise the caller gets `{...v, verdict: 'reject', reason: 'busy', busy: 'voided', expiresAt: v.checkedAt}`, frozen, the form safety/cache.ts gives a voided vet (P162).
  `entryVerdictOf` refuses it on three fields. The cached verdict itself is not touched.
- The minute sample hands `minuteRecordOf(snapshot)` of every coin to `records.sample`, after it has counted the windows.
- The signal step (every 10 s) first asks, once a process, for the stored hours (s.22.6), then goes on as before, and at its end calls `records.hours(baselines.readings())`.
- Each call stands in its own try/catch. A recorder that throws against its contract changes no breaker: the health loop's throw would open DATA_STALE.
- The TypeError for a missing part covers `records`: null or an object with the four functions. `undefined` is refused, so a forgotten one is seen.

**In app/engine.ts:** `startPaperEngine` makes the records and hands them in; `PaperEngine` gains `records: { counts(): RecordCounts }`; `close()` stops the plane, closes the records, then
closes the database, so a vet that ends late writes nothing and raises nothing. `startReadOnlyShadow` passes `records: null`.

**What this costs the exits (P164).** Everything runs on one thread, so a write holds up the tick and the exits while it lasts. No writer here is called by an exit, and none is waited for by one.
Bounded: 1 write a minute, 1 an hour, and 1 per vet; each a few milliseconds of work plus one disk flush. After one slow or busy write there is none for 5 minutes.
**Not bounded**: how long one flush takes, and the lock's wait of up to 5 s when another process (a terminal command) is writing. An exit in that moment would wait for the same lock with its own write,
and the equity observation runs the same risk every few seconds already. A second handle with no wait would add a way to fail and give the exits nothing. Worker threads are forbidden in src/.

### 22.6 Loading the hours after a start

At the start the wall clock is not proven: the time guard says 'no-reading' until chainTime has answered. So the plane does not load at construction.
In the signal step, while it has not loaded: `now = clock.now()`; when `time.guard.trusted(now)`, it calls `records.readHours()` and `baselines.load(rs, now)`, once, also when the answer was []
or some were refused. It never tries again: the bot then learns anew in 2 to 3 hours, and crowd flow waits.

- **How old**: `readHours` gives [now - 7 days, now); `load` judges again (a whole hour that has ended, ranges, no duplicate, at most 168) and refuses the rest. Both must hold.
- **Wrong values**: a cell out of its type or range is `bad-cell`: no hour is loaded, the fault is reported (`bug`). A CHECK makes it impossible but for a damaged or edited file.
- **What it can do at worst**: a baseline too low makes `rate-low` and DECODE slower to open. A loaded baseline makes `baselineReady` true, one of the conditions of C114, before the marker rate has been judged in this process; P172 (s.22.14) keeps FOMO_SIGNAL open until it has. Only hours proven good (P144) are ever stored.
- **FOMO moves its addresses**: the old ratios no longer fit, `ratio-moved` opens, crowd flow stops. Right, and it says so.

| Clock case | What happens |
|---|---|
| normal restart | the hours come back in the first signal step after the first good chainTime; the broken hour gives no reading (under 45 minutes) |
| wall clock wrong at the start | not trusted: nothing loaded, stored or pruned until it is right |
| the clock jumps ahead while running | the guard stops trusting at once: nothing is written, and above all nothing is pruned |
| a small step back (under 2 s) | `addFlowSample` refuses an `at` not later than the newest; one sample is lost |
| the bot was off for 8 days | the hours are too old: no baseline, as after the first start |

Everything about age uses the guarded wall clock; everything about duration (the slow rule, the pause, the 60 s of the sample) the monotonic one. `FlowMinuteRecord.atMono` is never stored: it means nothing after a restart.

### 22.7 The read-only shadow

It stores nothing and cannot: its plane gets `records: null`, its body may not name `createRecords` (A17: the name is not on the list, and it stays off it), app/data-plane.ts may not import app/records.ts or storage/ (P155: the list does not change), and
C125's test follows the imports. With `records` null every pass becomes `voided`, so even a shadow wired to an entry step by mistake could not buy. The report still counts the passes, because the tally is inside.

### 22.8 Architecture rules

| Rule | Change | Canaries (must be refused) |
|---|---|---|
| A9, imports | repo-safety.ts, repo-flow.ts at run time: storage/codec.ts, repo-util.ts, schema-v4.ts and the file C125 gives the class `StorageError`; **sqlite.ts leaves the list** (types only) | sqlite.ts, schema-v3.ts, each other, repo-flags.ts, repo-book.ts, node:fs, core/tags.ts, in each form the present canaries use |
| A9, tables | OWN_TABLES: `safety_verdicts` for the one, `flow_minutes` and `flow_baselines` for the other; the list is exact | the other's table; intents; halt_reasons; an UPDATE of its own |
| A9, deletes | the three WHERE texts of s.22.3, token by token | no WHERE; `WHERE at < ?` alone; `WHERE mint = ?`; an OR |
| A9, conflicts | `ON CONFLICT (hour) DO NOTHING` in addHour only, as the present conflict rule allows | OR REPLACE, OR IGNORE |
| **A18 (new)**, C99 | a stored verdict is never read: `safety_verdicts` stands in no SQL but schema-v4.ts's and repo-safety.ts's INSERT and DELETE | `SELECT verdict FROM safety_verdicts` in repo-safety.ts, repo-explain.ts and app/x.ts; a JOIN on it; a mixed-case name |
| A4 (RESTRICTED_FILES) | repo-safety.ts and repo-flow.ts only from app/records.ts; app/records.ts only from app/engine.ts | app/data-plane.ts, app/approve-tx.ts, cli/x.ts; a re-export; a look-alike |
| A12 (RUNTIME_IMPORTS_ONLY) | app/records.ts: storage/repo-safety.ts, storage/repo-flow.ts, app/faults.ts, no more | storage/repo-orders.ts, app/approve-tx.ts, core/clock.ts, safety/vet.ts, fomo/flow.ts as values |
| A15 | unchanged: storage/ never names core/tags.ts, fomo/ or ingest/, not even as types; records.ts may name their types | as today |
| A17 | unchanged; two canaries more | `createRecords` in the shadow's body; the real file with the shadow's `records: null` replaced by a call |

The write rules' reader (`sqlWrites`) must read a subquery in a DELETE's WHERE. If it cannot, it must refuse, not pass; the canary of the OR covers it.
A18 is a tripwire like the others: a later report that needs the table is a reviewed change of the rule, and runs outside the engine (C126).

### 22.9 What can fail

| What fails | How it is seen | What the bot does |
|---|---|---|
| another process holds the write lock | `busy` after up to 5 s | not stored, pause 5 min, `records-paused`; passes unusable; no halt from it alone |
| a slow disk | the write took over 250 ms | stored; pause 5 min, `records-paused` |
| disk full, I/O error | `full`, `io` | latch `storage` and the disk halt, as every write; entries off; exits as RISK_POLICY and D5 say |
| the file is damaged | `corrupt`, `bad-cell` | latch, alert; never repaired by the bot |
| the handle is broken | `poisoned` | fatal, as everywhere: the run loop exits, the boot checks |
| a tag or an unknown code in a record | the code lists, then the CHECKs | refused, `bug` alert, no pass; five in ten minutes latch entries |
| a foreign address in a record | `assertNoAddress` | refused, latch `bug`, alert (C22, C64) |
| a secret-like text in a record | `assertNoSecrets` | the same |
| a mint that spells "secret" | `mintParam` only | stored like any other; T1 refuses that coin |
| the clock is not trusted | the guard | nothing written, pruned or loaded; passes unusable |
| the stored hours cannot be read | `readHours` gives [] | learns anew; crowd flow waits |
| killed during a write | SQLite's rollback | a whole sample or none; a verdict stored just before the kill buys nothing: after the restart a coin is vetted anew |
| more than 10 active coins | `coins` above 10 | cut by rule; the row says so |
| a new reject code without a migration | the tie test; else `bad-param` | does not build; else refused, no pass |
| records.ts forgotten or null | TypeError for undefined; null | no pass is usable |
| the pruning falls behind | `pruned`, the row counts | bounded passes catch up; nothing else depends on it |

### 22.10 Budgets

Reckoned from s.21.22 and row sizes counted by hand (2 to 10 bytes an amount or time, 44 a mint). **UNVERIFIED until U46 to U48.**

| | Rows a day | Bytes a row | A day | At the end of its keep |
|---|---|---|---|---|
| flow_minutes | at most 43,200 (10 coins x 3 x 1,440) | about 135 | 5.8 MB | 1.30 million rows, 175 MB |
| safety_verdicts, one a minute | 1,440 | about 210 | 0.3 MB | 9 MB |
| safety_verdicts, s.9's ceiling | 8,640 | about 210 | 1.8 MB | 54 MB |
| flow_baselines | 24 | about 30 | under 1 KB | 192 rows |

The most it can be is about 230 MB. Freed pages are used again; the file does not shrink. Time a write, by the pattern of 17,280 rows pruned in 20 ms (STORAGE_DESIGN s.17.12): under 10 ms for a sample
with its pruning, plus the flush.

Measured on 2026-12-23 in the build container, with synthetic rows (43,200 samples of 30 rows and 50,000 verdicts): 147 bytes a flow row, 157 a
verdict without a probe, a file of 199 MB. `quick_check` 6.8 s, `foreign_key_check` under 1 ms, `VACUUM INTO` 0.35 s. A minute's transaction with its
pruning, 1,000 times: median 1.9 ms, 99th percentile 4.1 ms, highest 4.8 ms. **The 6.8 s are close to U47's 10 s**, and two test runs shared the machine,
so U47 is asked again on the bot's own machine, with U48.

The checks, each with its state:
- **U46** (done, above): the real bytes a row and the file after 1.3 million flow rows and 50,000 verdicts. A script in the scratchpad after 3i-2, synthetic mints.
- **U47** (done here, open on the bot's machine): `quick_check`, `foreign_key_check` and `VACUUM INTO` on that file: the start's time. If the checks need more than 10 s on the owner's server, the keep of flow_minutes goes down (a reviewed change).
- **U48** (open, with C124): the time of one flush, of a sample's transaction and of its longest pruning pass, 1,000 times, on the machine the bot will use (with C124). If the 99th percentile is over 50 ms, the reviewers look again at P164.
- **U49** (done: both hold; 3,500 old verdicts went 1,000, 1,000, 1,000, 500): that SQLite reads the subquery of the deletes once, before the first row goes, and that STRICT with WITHOUT ROWID passes our authorizer and script rules. The first tests of 3i-1 and 3i-2 show it. If not: a rowid table with a plain primary key (about 55 bytes a row more).

### 22.11 The parts, in build order

Tests are written first, from this text alone (D14). P: property test.

**3i-0** (main session, done: s.21.23): C125, and the class `StorageError` in a file of its own.

**3i-1 The schema.** Files: storage/schema-v4.ts, storage/migrations.ts (the list), storage/codec.ts (`mint`, `mintParam`). Needs 3i-0.
- the pinned hash; frozen; each copy equal to its source; the longest text of every list is at most 21 characters, so no tag fits one;
- `mint`: P: every canonical address passes both; 31 and 45 characters, a 0, O, I, l, a NUL, a space, a number are refused by the fragment; 32 to 44 characters that are no 32 bytes by `mintParam`; "secret" inside a mint passes;
- each column of each table at its edges by direct SQL: one inside, one outside; null where it may and may not be; text in an INTEGER, a blob; each CHECK between columns, both ways;
- a tag (22 base64url characters) in each text column by direct SQL: refused; UPDATE of each table: refused; DELETE: allowed;
- a rule version with 15, 17, upper-case hex, 'r2-': refused;
- the upgrade: s.22.2's list, from 1, 2 and 3 with rows in every table; P: a fault at each write of the upgrade leaves version 3 and its rows whole; an old list of three migrations refuses the new file.

**3i-2 The repositories.** Files: storage/repo-safety.ts, storage/repo-flow.ts, storage/repo-util.ts (`assertRecord`), import-graph.test.ts (A9, A18, the two A4 entries). Needs 3i-1.
- P: every valid record is stored, and each cell read by plain SQL equals its field; P: every record with one field broken is refused with nothing written;
- P (C22, C61, C64): a random address, a 64-byte signature as base58, a key-like text and a 22-character tag planted in each text field, one at a time: the error class of s.22.3 for each, no row; the messages repeat none of them;
- the mint allowed in its own field only: in `reason` it is `bad-param`; a mint with "secret", "apikey" and "mnemonic" inside is stored; a foreign address as `mint` is just another coin (it cannot be told apart, and the caller takes it from the verdict);
- getters: a field that answers differently the second time; a throwing one; a missing one; an extra field that holds an address (never read: the row is stored without it);
- addFlowSample: 0, 3 and 30 rows; 31, 33; a coin with two windows, with one twice; `coins` below the coins and at 2,000 and 2,001; `at` equal to, before and after the newest; the last row bad: no row of the sample stays;
- addHour twice with other numbers: false, the first stays; a half hour refused; readHours at both edges of 7 days, 168 and 169 hours, order, an empty table, a bad cell (through a file edited by the test);
- the deletes: a row exactly at the keep, one ms older; 1,000 and 1,001 old verdicts; samples over 59, 60 and 61 minutes; a second pass goes on; an empty table; P: no pass deletes a row younger than its keep;
- the canaries of s.22.8's A9, A18 and A4 rows.

**3i-3 The writer.** Files: app/records.ts, app/faults.ts (the site). Needs 3i-2.
- verdictRecordOf: each field; no 'sell-probe' check gives a null probe; an empty rule version; a reject of `internal` with no checks; P: any verdict the real vet gives over the present vet fixtures is stored or, if busy, is not; P: its creatorKey, planted, is in no cell of the file;
- verdict: true only after a commit; twice the same object one row; the same coin in a second object a second row; busy ones; false in a pause, with an untrusted clock, after close; a pass refused in a pause is stored after it;
- sample: P: the chosen ten equal a plain reference for any coins, whatever their order; ties by legs, then mint; a coin with no leg in 5 minutes but one in 15 is left out; none left: the pruning still runs; one transaction (count BEGINs); a fault at each write leaves nothing;
- hours: new ones only; after a failure they come again; after readHours the loaded ones are not written again;
- the pause: 250 and 250.1 ms; 299,999 and 300,000 ms after; a slow write that succeeded returns true; the alert once an hour, with its word; `busy` three times in ten minutes stores no halt and no latch; `full` does both; an AddressError latches `bug` and alerts (C64);
- P: whatever the database, the clocks, the guard, the sink and the input do (throw, wrong types), no function throws, and `verdict` is true only when the row is there;
- the canaries of s.22.8's A12 and A4 rows.

**3i-4 The wiring.** Files: app/data-plane.ts, app/engine.ts, the shadow rules' canaries. Needs 3i-3.
- `records` missing, undefined, without one function: a TypeError; null: allowed;
- the wrap: a pass with true goes through, the same object; with false, a throw, null, 1 and 'true' it is the voided form, frozen, and `entryVerdictOf` gives null; a reject and a busy answer unchanged whatever the recorder did; P: over any verdict and any recorder, what comes out is a pass only if the recorder said true;
- the entry step with the real T1 on a file database: a stored pass can buy on paper (with the tests' kept rent of 0), the same pass with a refused write cannot, and `safety_verdicts` edited to 'pass' by plain SQL changes nothing (C99);
- the sample hands over every coin once a minute; the load happens once, only after the guard trusts, before the first use of the baselines; [] and a throw: once all the same; a second start of the engine on the same file has its baselines within the first signal steps;
- a recorder that throws in each function: no breaker opens, every loop goes on; a write that takes 5 s: the next tick runs, and there is no second write for 5 minutes;
- engine: close in s.22.5's order, a vet that ends after close writes and alerts nothing; the boot reports version 4; the shadow gets null and leaves no file.

**3i-5 Measured** (main session, no code): U46, U47 here; U48 with C124. Then review R5.

### 22.12 For the reviewers

Points that need a decision from risk-guardian or security-auditor:
- **P158** every finished vet is a row, once; busy answers are not. **P159** no `why`, no check numbers.
- **P160** ten coins a sample, by distinct buyers in 5 minutes. It is a choice of what research will see: quieter coins, and a coin whose buyers have left, are not there. The rows can tune the crowd flow's floors, not show how the average coin ends.
- **P161** the true time instead of the minute. **P162** an unrecorded pass is handed on in the form of a voided one, instead of a new word in safety/vet.ts.
- **P163** a pause after one slow, busy or failed write; `busy` is kept from the fault sink. Entries stop with it. The other way, reporting it, lets notes store a halt that only the owner lifts.
- **P164** the same database handle and its 5 s lock wait. The residual is s.22.5's last paragraph.
- **P165** the coin's own mint is kept out of the secret filter. **P166** no write, no delete and no load without a trusted clock.
- **P167** WITHOUT ROWID. **P168** no reader. **P169** `records: null` instead of a recorder that does nothing: one is seen in the types, the other looks like a working one.
- **P170** 30 days for the verdicts too, passes included: what a trade was allowed on must be in the trade's own rows (C129). **P171** a new code needs a new migration.

**Conditions met here when built**: C19, C22, C61 and C64 (their 3i halves), C112 and its additions of s.21.20, C125 (3i-0), s.21.8 (iii).

**New conditions:**
- **C126** (Phase 5's reports, and any later reader): `safety_verdicts` and `flow_minutes` are read outside the engine's process (a full pass over them would block the exits), or on a copy; never as an approval (C99, A18).
- **C127** (Phase 4): "what rejected tokens did" needs price samples of rejected and entered coins at fixed times after the decision. These tables hold none. Until then no report may claim it.
- **C128** (the step that builds the daily backup, the weekly Telegram copy and the daily `quick_check`): the weekly copy leaves `flow_minutes` and `safety_verdicts` out; seven daily copies need about 1.3 GB at the size above; the daily check is measured first, because it blocks the one thread.
- **C129** (Phase 4's T1 caller): the entry's own inputs hold the verdict's numbers (liquidity, top ten, creator's share, cost, probe loss, rule version), so a trade can be explained after the verdict row has gone.
- **C119** also: /status shows `records.counts()` and an open pause.

**Owner questions**: none.

### 22.13 As built

**3i-1 (2026-12-23).** storage/schema-v4.ts, the list in migrations.ts, `mint` and `mintParam` in codec.ts. The text of s.22.2 as it stands; PINNED_V4 is
`fa049331...78f2`. Tests: schema-v4 (23), schema-v4-upgrade (10, with real kills of a child process) and its property file (3), more in codec and
storage-boot. Planted bugs: 543 by the tests' author in a trial version (9 change no answer, the rest caught) and 28 in the committed code, all caught
with the hash test left out. Readings R420 to R431 stand in the test files. What the tests showed:
- A fault or a kill while a file goes from 1 or 2 leaves the last finished version, not the one it started from.
- A full disk inside a migration can be seen as `poisoned` instead of `full`, because SQLite ends the transaction itself. The start is refused
  either way and the file is whole at its last finished version.
- A text or null in `id` or `hour` is SQLite's datatype mismatch, code `other`. The two repositories never bind one.
- **For the reviewers:** no CHECK says that holders are not more than their accounts, the largest share not above the top ten's, or buyers not
  more than buys. All three hold where the numbers are made (safety/holders.ts, fomo/flow.ts). A later CHECK needs a new table (P171).

**3i-2 (2026-12-23).** storage/repo-safety.ts, storage/repo-flow.ts and `fieldsOf`, `wholeParam` and `assertRecord` in repo-util.ts, as s.22.3 has them. The
rules A9 (the whole statement is read: its own INSERT, its own DELETE to the token, or a SELECT; what cannot be read is refused), A18 and A4's two rows are
in import-graph.test.ts. Tests: repo-safety (19 and 4), repo-flow (29 and 5), five more in repo-util. Planted bugs: 152 by the tests' author in a trial
version and 47 in the committed code, all caught in the end. Readings R440 to R450 stand in the test files. What the tests showed:
- My first code let two things through, both fixed: the catch in `fieldsOf` did not end with a throw (C32's rule for storage/), and an element
  of the rows whose getter throws got its own error out, text and all. The rows and their count are now read like fields.
- "The newest 168" in `readHours` can never bite: the window of 7 days holds at most 168 whole hours. It stays as a second bound.
- **For the reviewers:** the pass over the verdicts starts at the lowest id. One row there with a time in the future (a clock that was wrong and
  trusted) keeps every row from 1,000 ids later on, until it is old itself. In flow_minutes such a row makes each later sample "not later", which
  `notLater` counts. Both cost disk space or notes, never a decision. Nothing was changed.

**3i-3 and 3i-4 (2026-12-23).** app/records.ts, the site `record` in app/faults.ts, `recorded` and the hand-overs in app/data-plane.ts, the recorder in
app/engine.ts, as s.22.4 to s.22.7 have them. Tests: records (33), records-pause (21) and its property file (3), data-plane-records (19), engine-records (8),
`recorded` as a property (1), and the changed files of the plane, the engine, the faults and the shadow. Planted bugs: 113 by the tests' author in a trial
version and 42 in the committed code, all caught. Readings R460 to R479 stand in the test files. Settled on the way:
- C32 wants each transaction written in place, so the three writes share their beginning (pause, clock) and their end (slow, pause), not one function.
- A verdict already stored gives true in a pause and after close too: the interface says "true exactly when stored". Nothing is written then.
- A stored hour read back at the start is not held to the 250 ms rule: s.22.4 speaks of writes. A throw there starts a pause.
- **For the reviewers:** a lock held at the very moment the hours are first read is not tried again (s.22.6). The bot then learns anew in 2 to 3 hours
  and no pass is usable for 5 minutes: slower, never less safe.

**3i-5** (measured as far as the build container allows, s.22.10): U46 and U49 are done. U48, and U47 again, are asked on the bot's own machine, together
with C124.

### 22.14 Review R5, part 1, and its fix round

Both reviewers APPROVED WITH FINDINGS over c1bf603^..f781d9d (REVIEWS.md): 1 MEDIUM (risk 1), 4 LOW. Nothing trades on this yet. The fixes, tests first; each is
stricter or keeps a fault smaller; no limit moves.

- **P172** (risk 1, MEDIUM): with the hours loaded at the start, `baselineReady` is true in the first minute, but the marker rate is judged only after 10 minutes and `rate-low` is
  forgotten at a restart. So FOMO_SIGNAL could close while the rate was still low. A new reason, **`rate-unproven`**, stands after 'logs-missing' in FomoSignalReason:
  - open from the first step of the process, until one step (R500, R501: the silence itself now; the marker's own baseline, `ready` or not) in which there is a baseline, the 10-minute rate is judged (P117), the marker is not silent and the rate is at least the clear line
    (`rateClearBps`, 70%). From that step on it is closed for the life of the process; `rate-low` and `marker-silent` do the rest as before.
  - No baseline: it stays open. (`baselineReady` is false then, so crowd flow waits anyway.)
  - It is **not** counted by P144: like 'drops-unmeasured' it says that something is not known, not that the hour was bad. Counted, the very first hours of a new bot would never teach a
    baseline and the reason would never close. A rate that is really low opens `rate-low`, which does count.
  - The two cases of the review: (a) the rate at 20% and a restart: open until 'rate-low' opens beside it; (b) 50% after a restart: open, as without the restart.
  - Cost: after a start crowd flow waits at least 10 minutes for the rate and then FOMO_SIGNAL's own 5 quiet minutes. Selling and the other strategies do not wait for it.
- **P173** (security 1, LOW; confirmed by running it): a data server that invents trades can make a coin's sum larger than any amount the chain can hold. `busiest` leaves such a coin out
  (a window whose bought, sold or median lamports are over 2^64 - 1), of the rows and of `coins`, and gives their number; RecordCounts gains **`impossible`**, counted when the sample was
  written, also when no other coin was in it (R502) and also for a coin without a trade in 5 minutes (R503). The other coins' rows and the pruning go on; no fault, no pause. The limit is a
  constant of app/records.ts itself, which may not import core/units.ts at run time (A12).
- **P174** (security 2, LOW, not reachable before C93): the two cost fields of a verdict row hold at most 2^53 - 1; a larger number is written as that. The verdict itself is judged on the exact number, as before.
- (security 3, a note): a test over the migrated database: no table, index, or trigger but `safety_verdicts` and its own trigger names it, so a later migration is held to it too. A view cannot name it either: the wrapper refuses CREATE VIEW, in a migration too.

**s.22.6 corrected**: "It opens nothing by itself" left out that the hours of learning were also the time in which the rate got judged; P172 puts that back.

**New conditions:**
- **C124 and U48 also** (risk 2, LOW): the share of the time spent in a pause of the recorder, and how many passes were voided for it. On a slow disk the 250 ms rule can make most passes unusable; that is
  safe, but the paper result would then show too few entries for a reason that is not the strategy's. **Phase 5's report** shows `paused` and `slow` beside the number of passes, and `impossible`: above zero it is direct evidence that the data server invents trades.
- **C130** (risk 3, LOW; before the bot first runs on the owner's machine): the runbook says how to go back to older code: stop the bot, keep the newer file, put the copy from before the
  migration back, and check halts and positions by hand before the start, because everything written since is missing from the copy.
- **C110's change** also waits for P172 being built (it is, with this round), and for C133.
- **C133** (risk, on the fix round, LOW; before C110's change or the first crowd-flow entry, whichever is first; it adds to **C114**): `ratio-moved` is forgotten at a restart too, and an audit counts as fresh
  and good by the marker page alone. With loaded hours and a signer or fee page that keeps failing, everything C114 asks can hold although no ratio was judged in this process. So: the newest audit, at most 10
  minutes old, has **both** ratios, and the plane hands that over in its evidence; or a reason like `rate-unproven` for the ratios. Also for C114: a coin with an impossible sum (P173 keeps it out of
  the notes only, `crowd()` still hands it on) is no signal.
- **A restart shortens the recovery** (accepted by risk): without one `rate-low` clears after 30 minutes at 70%; after one, a rate measured afresh over 10 minutes at 70% and 5 quiet minutes are enough.
- **For the next change of the recorder's tests** (risk, note): the records property takes `pruned` as the recorder reports it; add that it is 0 while the clock has not moved past a keep.

Tests to write first (P: planted bugs aimed here): `rate-unproven` at each of its four conditions alone, at 69.99% and 70%, never back once closed, in both cases of the review with loaded hours
through the plane (P); a new bot still learns its first baseline with it open (P: P144 counting it); the order of the reasons and every count of them (P); `busiest` at 2^64 - 1 and 2^64 in each field and window,
alone, beside ten others and as all there is (P); the recorder then has no fault and no pause; the costs at and over 2^53 - 1; the database test.

**As built (2026-12-23), with the fixes of review R5, part 2 (3j).** P172 to P174 as written, in fomo/anchors.ts, app/data-plane.ts and app/records.ts. Readings R493 to R504 stand in the test files.
- Tests: data-plane-rate (new, 5: the review's two cases and a new bot, through the plane), anchors (132, 10 new), records (42, 9 new), schema-v4 (25, 2 new), the records property (4, 1 new).
  Planted bugs: 58 by the tests' author, 9 more at the repaired property, 22 in the committed code; none left.
- **A test that failed by chance** (about 1 run in 17, in f781d9d): the records property took the correct pruning of old rows after a jump of the clock for a change of another table. Every missing row must
  match the `pruned` count now. The recorder was right.
- **The brand rule** (security 1 of part 2): a function of checked updates is judged by the slot it is put in, and a predicate counts as a source only beside a real one. The hole was wider than the review saw
  (`map`, `flatMap`, `forEach` and `then` on raw values too). **A new rule** (security 3 of part 2): src/ never names globalThis or global at run time and never assigns to a name the file does not bind.
  import-graph.test.ts: 126; 90 planted bugs of the two rules, none left.
- For the reviewers: two older passing cases (`globalThis.encodeURIComponent`, `globalThis.JSON`) are refused now; `us.every(isTap)` and `Array.from(us, same)` on real lists are refused though harmless, as before.
- Not seen, written in the rules: a handler written as a method or held in an object assigned as a whole, a function handed over by a spread, a write into what a global holds (`URL.prototype.x = ...`), packages in
  node_modules.

## 23. Step 3j: the runtime brand of a checked update, and the brand rule's gaps

C50 (ENGINE_DESIGN s.36.1 security (c), s.36.2 (a) to (f) and (h)). Written 2026-12-23, UNREVIEWED until R5. No owner question.

### 23.1 Why

The compiler and a test say today that only telegram/auth.ts makes an `OwnerUpdate` or a `PairClaim`. Both look at the text of the code. Nothing at run time stops a
value that got past them, and Phase 3 to 5 bring more commands and parsers. So the maker keeps a list of what it made, and the owner's handler takes nothing else.

### 23.2 telegram/auth.ts

```ts
/** True only for an update this file's checkOwner made, by identity. Never throws and reads no field. */
export function isOwnerUpdate(v: unknown): boolean;
/** True only for a claim this file's pairClaimOf made, by identity. Never throws and reads no field. */
export function isPairClaim(v: unknown): boolean;
```

- Two module-private WeakSets, one per kind. `checkOwner` puts each update in the first, `pairClaimOf` each claim in the second: the frozen object itself, before it is returned.
- They return `boolean`, not a type predicate: a predicate would be a new way to make the type (s.23.4).
- A copy, a spread, a proxy around a made one, an object made to look like one, a drop, the check's own result object: all false. A claim is no update and an update no claim.
- The sets are not exported, and there is no function that adds to them. The start flag `--frozen-intrinsics` keeps WeakSet's own methods as they are.

### 23.3 Who asks

- **app/owner.ts**, `handleOwnerUpdate`: the first thing it does, before any field of `u` is read. When `isOwnerUpdate(u)` is not true: nothing of `u` is read, no command runs, no
  confirmation is touched, no transaction begins, no reply is queued. A fault goes to `faults.report('owner', classify(new TypeError(...)))` with a fixed text; that is
  `error:unexpected`, a bug: it latches entries and alerts. The answer is `{ code: <the fault's code>, answerQuery: null }`, frozen. As ever it does not throw.
  The paired id is not asked again there: the check compared it, and a confirmation compares it again. `/cancel`, which acts without one, does not: the loop checks and handles each update with no wait between, once (C132).
- **app/telegram-loop.ts**, `tryClaim`: a claim goes to the store only when `isPairClaim` is true for the very object handed over; else it is dropped as `not-pair`. The store itself may not
  import telegram/ (its layer is core only). It still compares the code's hash in constant time, so a claim without the code is worth nothing.
- **The import rule** (RESTRICTED_FILES, telegram/auth.ts): app/telegram-loop.ts as before, and app/owner.ts for the one name `isOwnerUpdate` (a static named import; checkOwner,
  pairClaimOf and the code functions stay refused there; not re-exported).

### 23.4 The brand rule (A10): the six gaps

In tests/architecture/import-graph.test.ts, `checkedUpdateProblems`. Outside telegram/auth.ts, in all of src/:

- **(a)** no declaration file (`.d.ts`, `.d.mts`, `.d.cts`) in src/ at all: the rule does not read them, and the project has none.
- **(b)** `new` expressions and tagged templates are held to the rules of calls: type arguments, and a generic result that carries the brand from nothing.
- **(c)** a call of a generic predicate or `asserts` signature: when the resolved signature's predicate type carries the brand and the declared one does not, the argument must already be a checked update of that kind.
- **(d)** an input that carries the brand excuses a generic call only when the brand of the result can come from it: a branded argument beside an unrelated raw one does not.
- **(e)** an assertion from a function type whose parameter carries the brand to one whose parameter does not (a handler cast so that it takes raw values).
- **(f)** a predicate's parameter must be assignable to the kind it names: from `CheckedUpdate` or a `PairClaim` to `OwnerUpdate` is refused, from `OwnerUpdate` to its 'tap' is fine.
- The root of (b) to (d): an assertion to a bare type parameter (`x as T`) whose constraint admits the brand is what lets a generic helper make one. It is flagged too, unless src/ has such
  helpers for other reasons; then each is named in a list of file and function, with its reason, and the list may only shrink.

Written limits that stay: a Proxy or Reflect, method-parameter bivariance, a brand nested deeper than 6. The runtime brand is the lock behind them.

### 23.5 Failure modes

| What | What happens |
|---|---|
| code hands the handler something it made up | refused by identity, entries latched, the owner alerted; no command ran |
| the set loses an entry | it cannot while the update is alive (WeakSet); the loop holds it until the handler returns |
| two copies of telegram/auth.ts in one process (a second import path) | the other copy's updates are refused: closed, not open. The import rule allows one path |

### 23.6 Tests to write first (P: planted bugs aimed here)

- auth: every made update and claim is known, by identity (P); copies, spreads, proxies, look-alikes, drops, result objects, primitives, null, a revoked proxy: false and no throw (P); each kind refused as the other (P);
  a proxy whose every trap throws: false, no trap runs (P).
- owner: each look-alike of a text and of a tap: nothing read (a getter that counts), no row changed in any table, no reply, entries latched, one alert, `answerQuery` null (P: the check after a read, the
  check dropped, the check on a copy); a made one works as before, for every command and tap.
- loop: a made claim pairs as before; the update handed to the handler is the very object checkOwner made.
- the import rule: owner.ts with `isOwnerUpdate` passes; with any other name, a namespace, a dynamic import, a re-export: refused.
- the brand rule: (a) to (f) and the root, each with canaries that fail for their own reason and passing cases beside them; the whole of src/ passes.

### 23.7 As built (2026-12-23)

As written. telegram/auth.ts keeps the two sets; app/owner.ts asks before it reads anything; app/telegram-loop.ts asks of the very claim it hands to the store. Tests: auth (21, 8 of
them new), owner (29, 6), telegram-loop (48, 2), import-graph (123, 5). Planted bugs: 112 by the tests' author in a trial version and 19 in the committed code, all caught (two of the first 112 only after one more case each). Readings
R480 to R492 stand in the test files. What came out on the way:
- The loop's drop cannot be reached at run time (pairClaimOf makes every claim the loop sees), so a small check of the source holds it: the claim asked about and the claim stored are the same expression.
- The import rule needs two entries: RESTRICTED_FILES lets app/owner.ts in, NAMED_IMPORTS_ONLY holds it to `isOwnerUpdate`.
- The old brand rule had one more hole: a predicate whose parameter is `any` passed. It is refused now.
- `plus` in app/data-plane.ts is the only helper on the root's list; it adds up two reports of counts.
- Still not seen, written in the rule: a predicate to `never`, a handler cast inside an object that holds it, a helper bounded by a container. The runtime brand stands behind them.
- Refused though harmless, written there too: an empty collection of checked updates, a promise that resolves to one through its executor, a generic function handed over as a callback.
- For the reviewers: a refused update leaves no `owner` decision line; the fault sink's alert and the entry latch are its record.
- **C131** (R5 part 2, risk 1 and 2, both LOW; part 2's design, before /kill, /pause, /panic or /sell is built): (a) a refused update has its own code and its own fixed text, which says that nothing ran
  and names the way at the server; (b) the design says what a refusal means for each stop command, as the entry latch ends at a restart and is no sale; (c) stop commands are exempt from
  the loop's 20-a-minute limit.
- **C132** (R5 part 2, security 2, LOW; before any command that acts without a confirmation: /pause, /kill, /sell, /panic): each checked update keeps the id of the owner it was checked for (a WeakMap
  in telegram/auth.ts), the handler asks `isOwnerUpdate(u, ownerId)`, and an update can be used once.

## 24. Part 2 in detail: the process entry, the run loop, the exit loop and the stop commands (steps 3k-1 to 3k-9)

Written 2026-12-23 against commit 262171d, UNREVIEWED until R6. Scope: s.2.2, first bullet. Not here: strategies and T1's buy caller (Phase 4), anything live, Docker and the server
(Phase 7). Paper only. Owner questions: one (s.24.15).

### 24.1 In plain English

Until now every part of the bot has been built and tested alone. Nothing starts it. This step adds the program the owner starts, the clock work that keeps it honest, the part that sells, and
the owner's stop buttons.

- **The start** checks the machine, the files and the books, and only then connects to anything. Any doubt: it does not start and says why.
- **The run loop** compares the books with themselves, watches the KILL file, counts equity and watches the machine.
- **The exit loop** prices each open position every 5 seconds and sells when a rule says so. Kill, halt, pause and breakers never stop it.
- **/pause, /kill, /panic, /sell** work also when the bot has been told too many things in one minute.

It still cannot buy. No code calls T1 for a buy (Phase 4), and C93 refuses every vet before the probe. So in the first run there is no position, and the exit loop has nothing to do. **What
part 2 proves on the owner's machine is the start, the loops, Telegram and the stop. The selling is proven in tests only.**

### 24.2 Where a text and the code differ (the code counts)

| # | The text says | The code as built | What part 2 does |
|---|---|---|---|
| 1 | `fomo pair`, `fomo kill`, `fomo reset-halt`, a run lock and a setup exist or are assumed (RISK_POLICY s.8, STORAGE s.16.6) | there is no src/cli/ at all; the boot only checks `runLock.held === true` and refuses an unprepared database | builds them (3k-8): without them the bot cannot start, and a KILL could never be lifted |
| 2 | ENGINE s.36.1: entries wait for the first good poll | `lastPollOk` starts at the creation, so `down()` is false right after a start | a new `ready()` on the Telegram loop; TELEGRAM_DOWN stays open until it is true |
| 3 | RISK_POLICY s.9: an owner's exit is not bound by the fee budget | risk/recheck.ts knows `{kind:'owner'}`; app/approve-tx.ts takes 'automatic' only and returns `auto-exits-stopped` before it looks at the origin | T1 takes an owner order, proven by a stored row (s.24.7) |
| 4 | KILL can come from Telegram | storage has the source 'telegram'; `persistKillTx` takes 'sentinel' and 'cli' only | the stop transaction writes it (s.24.6) |
| 5 | RISK_POLICY s.9: an unsellable position is `stuck` | no such status in the ledger; one row with it makes every book read throw | not written in part 2 (P188): it lives in memory and in an alert, its value falls to 0 by the age of its mark |
| 6 | ARCHITECTURE s.8: /pause and /resume are a pair | /resume takes `peak` or `streak` only; nothing in Telegram ends a pause | `/resume pause`, with the button (the table already asks for one) |
| 7 | ARCHITECTURE s.8: /panic and /kill are confirmed; C132 speaks of commands that act without a confirmation | neither is built; /sell is missing in the table | s.24.6 decides; the table gets a /sell row |
| 8 | ARCHITECTURE s.11 and ENGINE s.7: a 409 from Telegram ends the process | the loop stops polling and stops entries, the process goes on | stays as the code has it (P186): exits run without Telegram, so ending the process would only stop them |
| 9 | ARCHITECTURE s.12: a failed exit is sent again "at the next tick" | C122 forbids it | s.24.8's waits |
| 10 | RISK_POLICY s.9: `exit-blocked` counts what blocks a sale | exit-step.ts's BLOCKED leaves out `slot-unknown` and `read-error` | both are added |
| 11 | an alert names its codes (interface `Alert`) | the Telegram sink keeps `code` and `severity`: the owner never learns which position | one position id is kept (s.24.9) |
| 12 | D4 (11): paper on the owner's PC runs in Docker Desktop | the boot refuses a Docker Desktop bind mount, and Docker is Phase 7 | the owner question; answered yes for the first paper runs (D25) |
| 13 | STORAGE s.17.7: the jump check at the server comes in Phase 3 | only `confirmJumpTx` exists | Phase 4, C134: without a position equity cannot jump |
| 14 | ARCHITECTURE s.2: equity every minute, one batched mark read | `observeDayTx` is made for 5 s; the pool reader reads one pool | 5 s, one read per position |
| 15 | root CLAUDE.md rule 3: kill "stops the bot" | RISK_POLICY s.8 and s.9 (owner-approved): KILL stops buys, exits go on | KILL does not end the process. To end it: Ctrl+C |
| 16 | the held probe runs at P0 (s.5.7) | limits.ts: `getProgramAccounts` is never P0 | the holder list at P1, the simulation at P0 |
| 17 | the start command | package.json has none, and its test script lacks `--disable-sigusr1`, which core/runtime-check.ts requires of the bot | fomo.cmd gives all three flags; the test script stays (nothing there runs the check on itself) |

### 24.3 Every condition, its step and how it is met

| # | Step | How it is met |
|---|---|---|
| C2, C81 | 3k-3, 3k-4 | the reader's new `readWhy` gives `judged`; an unjudged read is no mark; a negative age or an 'ahead' slot is no mark |
| C1, C54 (CD s.17 r2, s.25 r2) | 3k-4 | `mark.at` = guarded now minus (feed slot - context slot) x 400 ms; never the receipt time |
| C36 | 3k-9 | the exact hook changes are in s.24.12; made only through the owner's approval prompt, before the first run that writes a real data folder |
| C37, C54 (ST risk 7) | all | nothing writes `stuck`; a test greps the SQL of src/ for it and finds the schema's list only |
| C40, C41, C73 | 3k-3, 3k-5 | s.24.8: the pool comes from the position's own landed orders, or is the canonical pool of its mint; checked in the exit step and again in T1 |
| C42 | 3k-8 | chain/http.ts, chain/ws-socket.ts and telegram/transport.ts: `cli/start.ts` by name, no longer all of cli/ |
| C43 | 3k-7, 3k-8 | the boot order (s.24.5); one shared `running` set; the loop catches every rejection; `recoverAtBoot` is called once, before the exit loop exists, and throws a TypeError if `running` is not empty |
| C44 | 3k-7, 3k-8 | app/log-wiring.ts in RESTRICTED_FILES (cli/start.ts only); the boot line has the count of future-dated day files; one alert per process when a rotation is skipped, naming the fix |
| C45 | 3k-7 | the 6 s bound exists; the run loop alerts once for an order held over 5 minutes (`order-held-long`) |
| C46 | 3k-5 | `inputsAsOf` = the mark's `at`, or the guarded now for a rule without a mark; a spent budget waits for the next Athens day or an owner's order |
| C47 | 3k-2, 3k-3; R6 | own review round; the stop path reads neither TELEGRAM_DOWN nor the 3-per-10 count; typed slots with a canary each; 409 is not fatal (P186) |
| C51 | 3k-7, 3k-8 | runtime check first; token from the environment, deleted, transport at once; entries wait for `ready()`; restart counter; `idle()` with a limit; `ShadowRunner.start` from app/paper-step.ts only; exit code never imports the Telegram loop |
| C53 | 3k-3, 3k-7 | the entry step gets a required `observe()` which it calls on the line before `approveBuyTx`; the run loop hands in the real one, on the engine's guard; `config-clock-behind` at most once an hour |
| C54 (ST risks 6, A) | 3k-6, 3k-7 | C117's slot poll, always on, not only while a position is open; reads stay 'processed' or 'confirmed'; tests with the stream a few slots ahead and with a stream gone for over 15 s |
| C54 (ST risk 8; review U) | 3k-3, 3k-5 | the owner's sale runs with a spent budget (test); no new order at once; a shortest wait per position (test) |
| C54 (ST risk C) | 3k-5 | a feed 150 slots behind refuses every token: the message `exits-blind-slot`; no way around it |
| C104 | 3k-6 | the held probe, never awaited by an exit |
| C105 | 3k-6 | a coin over about 6,500 holders gives a list too large: `unclear`, nothing changes |
| C113 (C85) | 3k-1 | own step, first of all |
| C117 | 3k-6 | a `slot` job in the P0 plan |
| C119 | 3k-7 | TELEGRAM_DOWN and RESOURCES through `breakers`; HealthLog to the decision log; `entryRefusal` called by the wrapper Phase 4 must use; /status shows `report()` and `records.counts()` |
| C120, C124, U47, U48 | 3k-9 | the first runs on the owner's machine (s.24.13) |
| C122 | 3k-3, 3k-5 | its own owner messages, `slot-unknown` counted, no order at once after a failure, a stale read asked again soon, the canonical pool after a completed curve, the reader's reason |
| C123 (exit half) | 3k-5 | the exits hand over real ages; the report itself is Phase 4's |
| C130 | 3k-8 | the runbook's page "going back to older code" |
| C131 | 3k-2, met | s.24.6, last table; s.24.19 |
| C132 | 3k-2, met | s.24.6, s.24.19 |
| s.21.20 `slot-one-channel` | 3k-6 | the poll is a second channel, so the alert does not stand |
| ST s.17.6 `observeDayTx` 5 s, `applyDueTx` 1 min | 3k-7 | the run loop |
| ST security on D11 (C13): no start before a real run lock | 3k-8 | the lock is taken first |

**They wait for Phase 4:** C93, C118 (what a buy needs), C99 (T1's buy caller), C110, C114, C133 (crowd flow), C127 (prices of rejected coins), C129 (the verdict's numbers in the entry's own inputs), the report half of C123. **Why:** they
concern buys or results, and no buy exists here. **Later still:** C126 (Phase 5's reports), C128 (the step that builds the backup), C15 (a second provider). New ones: s.24.16.

### 24.4 The files

| File | New | What | Who may import it |
|---|---|---|---|
| cli/start.ts | yes | the process entry: composes, starts, stops. No rule of its own | nobody |
| cli/setup.ts, pair.ts, kill.ts, reset-halt.ts | yes | the owner's commands at the machine, one program each | nobody |
| cli/terminal.ts | yes | arguments (exact list, no abbreviations), the TTY check, the typed code | cli/ |
| storage/run-lock.ts | yes | the single-instance lock | cli/start.ts, cli/setup.ts, cli/reset-halt.ts |
| storage/schema-v5.ts, storage/repo-requests.ts | yes | the owner's requests (s.24.6) | migrations.ts; app/owner.ts, app/approve-tx.ts, app/exit-loop.ts (reads), storage/repo-telegram.ts (one read) |
| exits/universal.ts | yes | the rules, pure | app/exit-loop.ts |
| app/marks.ts | yes | the book of marks | app/exit-loop.ts, cli/start.ts |
| app/exit-pool.ts | yes | which pool a position may be sold in | app/exit-loop.ts, exit-step.ts, approve-tx.ts |
| app/exit-loop.ts | yes | the exit loop | cli/start.ts |
| app/run-loop.ts | yes | the run loop | cli/start.ts |
| app/late.ts, app/log-wiring.ts | yes | alerts and lines before their sinks exist; the decision log and its lines | cli/start.ts |
| app/loops.ts | changed | `createLoop<N extends string>`; `LoopName` stays the plane's four | + app/run-loop.ts, app/exit-loop.ts |
| app/approve-tx.ts, exit-step.ts, entry-step.ts, pool-reader.ts, paper-step.ts, owner.ts, telegram-loop.ts, data-plane.ts, data-jobs.ts, engine.ts, run-files.ts, telegram/auth.ts, commands.ts, format.ts, safety/probe.ts, execution/paper-model.ts, ops/decision-log.ts | changed | below | as today |

No npm package is added.

**Interfaces (types only).**

```ts
// storage/run-lock.ts
export interface RunLock { readonly held: true; release(): void }
/** null: another process holds it. Throws a StorageError when the file cannot be used. */
export function takeRunLock(file: string): RunLock | null;

// app/late.ts: until bind(), at most 200 kept (the oldest first), the rest counted; bind() hands them on once; never throws
export interface Late<T> { readonly sink: T; bind(real: T): { readonly lost: number } }
export function lateAlerts(also: (a: Alert) => void /* the console: codes only */): Late<AlertSink>;
export function lateHealthLog(): Late<HealthLog>;

// app/pool-reader.ts: `read` stays as it is; one call beside it, same bound, same counts
export type PoolReadWhy = { readonly read: PoolRead; readonly judged: boolean } | { readonly code: PoolReadCode };
export interface ReasonedPoolReader extends PoolReader { readWhy(want: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolReadWhy> }

// app/exit-pool.ts
export interface ExitPoolRecord { readonly venue: Venue; readonly pool: string; readonly mint: string; readonly migrated: boolean }
/** The pool of the newest LANDED order of the position; `migrated`: a curve position whose newest landed order was in the canonical pool. */
export function exitPoolRecord(r: Reader, positionId: string): ExitPoolRecord | null;
/** True for the record's pool; for a curve record also for canonicalPoolPda(mint, WSOL) on 'pumpswap'. Nothing else. */
export function exitPoolAllowed(rec: ExitPoolRecord, pool: ApprovedPool): boolean;

// app/marks.ts (MarkReader is approve-tx.ts's)
export type NoMark = PoolReadCode | 'unjudged' | 'ahead' | 'slot-unknown' | 'no-quote' | 'overlay-error' | 'position-moved' | 'cannot-sell';
export interface MarkBook extends MarkReader {
  /** One result for one position; `quoteReserve` feeds the liquidity rule. */
  took(positionId: string, m: { readonly mark: Mark; readonly quoteReserve: bigint; readonly mono: number } | { readonly none: NoMark; readonly mono: number }): void;
  view(positionId: string): MarkView | null;
  keep(positionIds: ReadonlySet<string>): void;
}
export interface MarkView { readonly mark: Mark | null; readonly lastNone: NoMark | null; readonly reserveHigh60s: bigint | null; readonly reserveNow: bigint | null; readonly goodMono: number | null }

// exits/universal.ts (pure: no clock, no import but core/ and types)
export interface HeldFacts {
  readonly status: 'open' | 'exiting';
  readonly costBasis: bigint; readonly openedAt: number; readonly now: number;
  /** Null: no mark that counts (none, other token amount, or in the future). */
  readonly value: bigint | null;
  /** On the monotonic clock: since the last good mark, or since the loop saw the position first. */
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null; readonly reserveHigh60s: bigint | null;
  readonly owner: { readonly kind: 'panic' | 'sell'; readonly requestId: number } | null;
}
export interface ExitCall { readonly urgency: 'normal' | 'protective' | 'emergency'; readonly reason: 'owner-panic' | 'owner-sell' | 'liquidity-drop' | 'hard-stop' | 'marks-stale' | 'time-stop' | 'close-rest' }
export function exitCall(f: HeldFacts, t: Pick<Tunables['exits'], 'hardStopBps' | 'timeStopMin' | 'timeStopMinGainBps'>): ExitCall | null;

// app/approve-tx.ts
export type ExitOrigin = { readonly kind: 'automatic'; readonly sellSimPassed: boolean } | { readonly kind: 'owner'; readonly requestId: number };

// app/exit-loop.ts
// ExitLoopDeps and ExitLoop: as in s.24.23 (step 3k-5b)

// safety/probe.ts, handed on by createSafety and DataPlane
export interface HeldRequest { readonly mint: string; readonly venue: ProbeVenue; readonly pool: string; readonly tokens: bigint }
export interface HeldOutcome { readonly kind: 'sells' | 'honeypot' | 'unclear'; readonly code: string }

// app/run-loop.ts
export interface RunLoop {
  start(): void; stop(): void;
  readonly breakers: BreakerSource;             // TELEGRAM_DOWN, RESOURCES
  /** The one way to a buy in Phase 4: observes, then the entry step, in the same tick as T1 (C53). */
  observe(): void;
  running(): ReadonlySet<string>;
}
```

### 24.5 The start, step by step

```mermaid
sequenceDiagram
  participant O as Owner
  participant C as cli/start.ts
  participant L as run lock
  participant E as engine (boot)
  participant X as exit loop
  participant T as Telegram loop
  O->>C: fomo start
  C->>C: 1 runtimeRefusals (exit 78)
  C->>C: 2 arguments, LIVE refused, 3 token taken out of the environment
  C->>L: 4 take (exit 2 when held)
  C->>C: 5 restart counter, 6 late sinks, marks, breakers
  C->>E: 7 startPaperEngine (every boot check)
  C->>E: 8 decision log and boot line, 9 recoverAtBoot
  C->>E: 10 the plane starts
  C->>X: 11 exit loop, then the run loop
  C->>T: 12 Telegram; late alerts are handed on
  T-->>O: 13 "Started (paper)"
  Note over C,T: buys stay refused until the first good poll and every breaker is closed
```

1. `runtimeRefusals`, before anything is read. A refusal prints `refusalText` and exits with 78. No module does anything on import (a test loads every file of src/ and counts files, timers and requests).
2. The arguments: `--data <absolute path>` and nothing else. The variable `LIVE` set to anything: refused, exit 78. There is no `--mode`: a live start does not exist in the code.
3. The token: read from `FOMO_BOT_TOKEN`, deleted from `process.env`, checked for its shape (a fixed message if wrong), given to `createBotTransport` at once, kept in no other variable. The runtime check runs
   again after this. **No token**: the bot starts without Telegram, says so on the console, and TELEGRAM_DOWN stays open for good, so it can never buy (P176).
4. The run lock, `run/lock.sqlite` in the data folder. Held by another process: exit 2, "already running". No such folder: "run fomo setup first".
5. The restart counter: `run/starts.json`, the start times of the last 30 minutes. Written to a second file and renamed. Unreadable: counted as too many (RESOURCES open for 10 minutes, one alert).
6. `lateAlerts` (it also prints each code on the console), `lateHealthLog`, the marks book, the breakers. TELEGRAM_DOWN is open from here on.
7. `startPaperEngine`: every check of s.16.6. A BootError: its code on the console, exit 2. The same `mono` goes to everything.
8. The decision log on the guarded clock, its health lines bound, one `boot` line: schema version, warnings, halts, KILL, future-dated day files, starts in 30 minutes.
9. `recoverAtBoot`, once. 'halted': the halt is set, exits go on. 'error': one alert, and the start goes on; the orders it could not settle still count as in flight, so nothing is sold twice, and the reconciler fails
   them after its 120 seconds.
10. `engine.data.start()`: the first request leaves the machine here.
11. The exit loop, then the run loop. Its first turn observes, applies due changes and reconciles.
12. The Telegram loop: made, bound to the late alerts, `run()` started. A rejection of `run()` is caught, alerted on the console and in the log, and `down()` is true from then on.
13. The alert `bot-started`.

**A throw anywhere from 7 to 12**: what was started is stopped in the order of s.24.10, exit 1. The handlers for an uncaught error and an unhandled rejection are set after step 1. They print one fixed code, never the error's
text (it could hold the token's address), latch entries and run the stop.

**The other commands** (each: `runtimeRefusals` first; exact arguments; ASCII; no network):

| Command | What it does | Refuses when |
|---|---|---|
| `fomo setup` | makes the folders, the database (`allowFresh`), config version 1 and the paper account. Prints the paper amount, wants it typed again, and says that it cannot be changed later (D7) | the database exists; not a TTY; the boot's path rules fail |
| `fomo pair` | writes a code's hash, shows the code | not a TTY; not set up. It works while the bot runs |
| `fomo kill` | makes the KILL file. Needs no lock, no database and no TTY. The bot sees it within a second, or at its next start | the run folder does not exist |
| `fomo reset-halt [--clear-kill]` | takes the run lock, shows every halt and KILL in words, wants a code typed that it just drew, then `resetHalts` or `clearKill` or both; the KILL file goes only with `--clear-kill`, and only the one that was shown (R6: C147) | the bot runs; not a TTY; nothing is set; `resetHalts` refuses (a held jump) |

`reset-halt --clear-kill` deletes the file only after the COMMIT. If it dies in between, the next start sets KILL again: safe, and doing it once more helps. `fomo.cmd` holds the three Node flags and the default data folder.
`fomo.cmd` is a .cmd because Windows runs it without a change of the PowerShell policy.

### 24.6 The stop commands

**Decided (P177 to P182).**

| | /pause | /kill | /panic | /sell <position id> | /resume pause |
|---|---|---|---|---|---|
| Button | no | yes | yes | yes | yes |
| What the message alone does | stops new buys, stored | **stops new buys, stored** (a pause), then asks | **the same**, then asks | nothing yet | nothing yet |
| What the button does | - | stores KILL, source `telegram` | stores the order "sell everything that is open now" | stores the order "sell this one" | ends the pause; not KILL, not a halt, not a panic |
| Sells | no | **no** | every position opened before the button, all of it, as `emergency` (10% cap) | that one, all of it, as `protective` (10% cap) | no |
| Survives a restart | yes | yes | yes, until every such position is closed or gave up (each by itself, P208) | the same | - |
| What ends it | /resume pause | only `fomo reset-halt --clear-kill` at the machine | itself; the pause stays | itself | - |
| 20 a minute | does not count | does not count | does not count | does not count | counts |
| 3 confirmed in 10 minutes | no | no | no | no | counts |
| Works when TELEGRAM_DOWN is open | yes, if the message arrives | yes | yes | yes | yes |

- **Why a button for /kill and /panic, and a pause at once.** ARCHITECTURE s.8 asks for the confirmation: /kill can be undone only at the machine, and /panic sells at up to 10% slippage. But a stop that waits for a second message
  may come too late. So the first message already stops buying. After "Cancel" or 60 seconds the pause stays, and the text says so. This only tightens.
- **/kill sells nothing**, and the reply says so and names /panic. After KILL the exit rules go on (RISK_POLICY s.9). `/kill` and then `/panic` is root rule 3's `kill --flatten`.
- **A buy in flight** stops at its next attempt: the buy gate reads pause and KILL before each one. One that already landed is a position, and /panic covers it when it was opened before the button.
- **/panic with nothing open**: the pause, and "nothing to sell"; no request stays open.
- **A second /panic or /sell** while one runs: a new request; the older open one ends as `superseded` if the new one covers the same position. /panic beats /sell.
- **/sell of an unknown, closed or opening position**: a fixed text, nothing stored.

**What is stored: migration 5** (add only; `confirmations` cannot take a new action without being rebuilt).

```sql
owner_requests (
  id INTEGER PRIMARY KEY, kind 'kill'|'panic'|'sell'|'unpause',
  position_id NULL unless kind = 'sell' (foreign key), nonce, chat_id, created_at, expires_at (= created_at + 60,000),
  confirmed_at NULL, audit_id NULL, finished_at NULL,
  outcome NULL|'expired'|'cancelled'|'superseded'|'done'|'gave-up'
) STRICT
```

- One open question per chat (a partial unique index, as for `confirmations`). A /set question does not push out a /kill question, and the other way round.
- Triggers: a row opens only for the paired owner. `confirmed_at` is set once, inside the 60 seconds, by the paired owner, and only when the newest audit row is that kind's owner row (`owner:kill`, `owner:panic`, `owner:sell`,
  `owner:unpause`), which `audit_id` names. **So the engine cannot confirm a request for itself.** No row is ever changed back or deleted while open; closed ones are pruned after 30 days, questions nobody confirmed after one (R6).
- The button and its effect are **one transaction**: owner row, `confirmed_at`, then KILL or the pause (each with its own row, as migration 1 and 2 ask). A crash leaves all of it or nothing.
- /panic's row and the pause are written together. The exit loop reads open, confirmed requests each second.
- `queueReply` accepts a nonce that is open in either table. A tap looks here first, then in `confirmations`.

```ts
// storage/repo-requests.ts
export function openRequest(tx: Tx, at: number, ownerId: bigint, nonce: string, r: { readonly kind: RequestKind; readonly positionId: string | null }): void;
export function useRequest(tx: Tx, at: number, ownerId: bigint, tap: { readonly nonce: string; readonly confirm: boolean }): RequestUse; // 'confirmed' | 'cancelled' | 'expired' | 'unknown'
export function activeOrders(r: Reader): readonly { readonly id: number; readonly kind: 'panic' | 'sell'; readonly positionId: string | null; readonly confirmedAt: number }[];
export function requestCovers(r: Reader, requestId: number, positionId: string): boolean;
export function finishRequest(tx: Tx, at: number, requestId: number, outcome: 'done' | 'superseded' | 'gave-up'): void;
```

**C132.** telegram/auth.ts keeps a WeakMap from each update to the owner id it was checked for. `isOwnerUpdate(u, ownerId)` compares both; `takeOwnerUpdate(u, ownerId)` does the same and answers true **once**. The handler
uses the second, first of all. app/owner.ts may import these two names and nothing else.

**The 20 a minute (C131 c).** Before the limit the Telegram loop asks `isStopUpdate(db, u)` (exported by app/owner.ts): a text that parses as /pause, /kill, /panic or /sell, or a tap whose nonce is in `owner_requests` with
kind kill, panic or sell. Such an update is handled whatever the count is, and does not add to it. `/resume pause` and its tap are ordinary.

**A refusal, and what it means (C131 a, b).** The handler refuses an update it cannot prove. It writes nothing, latches entries as today, and raises the new alert `owner-update-refused` with a fixed text: "A message was refused.
Nothing ran: no stop, no sale. To stop the bot, type fomo kill at the PC." The alert goes to the paired owner only.

| Refused | What still holds |
|---|---|
| /pause | the entry latch stops buys **until a restart**; no pause is stored. Send it again, or `fomo kill` |
| /kill | the same; no KILL is stored, so after a restart buys could come back. `fomo kill` |
| /panic, /sell | **nothing is sold by it.** The rules of s.24.8 go on. There is no sale at the PC: send it again, or start the bot again and send it |
| the button of any of them | the pause of the first message is stored; the question runs out after 60 seconds |

If the database refuses the write of a stop command: buys are latched in memory (`kill-write-failed` for /kill), and the reply or the console says that it is **not stored** and names `fomo kill`.

### 24.7 Origin and pool: what T1 now checks itself

- **An owner order is proven, not claimed.** `{kind:'owner', requestId}`: T1 asks `requestCovers` inside its transaction. It is true only for a confirmed, unfinished request of kind 'sell' for this position, or of kind 'panic' with
  the position opened at or before `confirmed_at`. False: not-run `owner-order-missing`, a bug alert, no exit number used. So a mistake in the loop cannot lift the budget.
- The early budget stop (`budget.left === 0n || budget.stopped`) applies only to `automatic`. risk/recheck.ts already leaves the budget, the 2-day stop and the sell simulation out for an owner. It is not changed.
- **The pool is checked in T1 too**: `exitPoolAllowed(exitPoolRecord(tx, id), market.pool)`, else not-run `wrong-pool` with a bug alert.
- An owner's order ends for a position after **10 settled orders without a landing** that T1 stamped with the request, counted by exit number from the stored orders, so neither a restart nor a clock starts the count again (P182, P222). Then this position gave up (P208: decided per position; T1 counts too, P209), the owner is told, and the position
  is back with the automatic rules; these may be off until the next Athens day, because the failed orders' fees count in their budget (R6: the message says so, and that /sell works at once). RISK_POLICY sets no limit here, so this is stricter: 10 orders cost at most 10 x 3 x 125,000 = 3,750,000 lamports.

### 24.8 The exit loop

One loop, every 1 s, and its step never waits: reads and orders run beside it, one read and one order per position. So a read that hangs, or an order that takes a minute, holds up no other position.

```mermaid
sequenceDiagram
  participant X as exit loop (1 s)
  participant P as pool reader (P0)
  participant U as exits/universal
  participant S as exit step
  participant T1 as T1
  participant R as paper step (T2, run, T3)
  X->>X: positions, open owner orders, tunables (one read transaction)
  X-)P: a mark read, every 5 s per position
  P--)X: read and judged, or the reason
  X->>U: exitCall(facts)
  U-->>X: urgency and reason, or none
  X->>X: is an order running? is the wait over?
  X->>S: signal, pool of the record
  S->>P: its own fresh read
  S->>T1: plan
  T1-->>S: approved, refused or not-run
  S-->>X: outcome
  X->>R: every answer of T1 (P230): its lines; when approved: use, run, book
  R-->>X: landed, failed, expired: sets the next wait
```

**Marks.** Every 5 s a read of the position's pool at P0. The value is what a sale of all its tokens would bring now: `exactOut` with our own overlay, less the venue fee and one exit's network fee. It becomes a mark only when the read was `judged`,
its age by slots is not negative, and the position still holds the same number of tokens. Any other result is counted by its reason and changes nothing.

**Which pool.** The pool of the newest landed order. When the reader says `curve-complete`: at once the canonical pool of the mint on PumpSwap (computed each time, never stored). If a landed order was already there, that is the record. Never a pool the
loop was told by anyone.

**The rules** (exits/universal.ts), first match wins:

| # | When | Urgency | From |
|---|---|---|---|
| 1 | an owner order covers it: /panic, then /sell | emergency; protective | s.24.6 |
| 2 | status `exiting` (all sold, the account still open) | normal, `close-rest` | today's planner |
| 3 | the pool's SOL is over 30% below its highest of the last 60 s | emergency | ARCHITECTURE s.12 |
| 4 | value at or below cost less `hardStopBps` (35%) | protective | RISK_POLICY limit 25 |
| 5 | no good mark for over 60 s | protective: it sells at the next fresh read, never on an old price | RISK_POLICY s.9 |
| 6 | held `timeStopMin` (30) and the gain is under `timeStopMinGainBps` (10%), or unknown | normal | RISK_POLICY limit 26 |

Each sells everything. Take profit, the trailing stop, a creator's sale and a changed mint need Phase 4 (C134): they need the entry's facts, and no position can exist before.

**Origin.** Rule 1: `owner`. All others: `automatic`, with `sellSimPassed` from the held probe's memory: true at the start, false after `honeypot`, true again after `sells`; `unclear` changes nothing. While it is false the loop does not ask T1 for
an automatic exit (it would be refused and use up an exit number), the position gets no new mark (so it is worth 0 for the stops after 5 minutes), and the owner is told once: `exit-honeypot`. The owner's own order still goes.

**The held probe.** 60 s after the loop first saw the position, then every 5 minutes, one at a time. It simulates a sale of exactly the tokens held. `honeypot` counts only while `selfTest(venue)` is green. Never awaited by a sale. The holder list at P1, the
simulation at P0.

**When it asks again** (per position, by the monotonic clock, in memory; a restart begins at zero, and its first order comes at the earliest 10 s after the start):

| What happened | Next try | Counts toward `exit-blocked` |
|---|---|---|
| `slot-unknown`, `stale-read`, `pool-read-failed` (`read-error`: after 15 s, P221) | after 2 s, from the fourth in a row 5 s (P227) | yes |
| the reader said `curve-complete` | at once, once, on the canonical pool; then 2 s | yes |
| `overlay-error`, `no-quote`, `step-error`, `wrong-read`, `bad-read` | after 15 s | yes |
| a failed or expired order | after 15 s, then 30 s, then 60 s each; back to 15 s after a landing | yes |
| refused by risk (`plan:...`) | after 60 s | yes |
| `exit-fee-budget`, `auto-exits-stopped` | the next Athens day; an owner's order at once | yes, once a day |
| `sell-sim-not-passed` | when the probe says `sells` | told by `exit-honeypot` |
| an order of this position is still in flight (also after no fill, a T3 that did not book) | when the reconciler settled it; looked at every 5 s, no order sent | after 5 minutes |
| `position-not-sellable` | the position is read again; no order | no |

A more urgent reason, or an owner's order, may shorten a wait to 15 s from the last order, never below it.

**When nothing can be sold at all.** With a position open and no good mark for 60 s, one message per cause, again every 30 minutes, and one when it is over (`exits-see-again`):

| Alert | Cause | Text (short) |
|---|---|---|
| `exits-blind-provider` | a 403 | "The data server blocks the bot for about 15 minutes. It cannot sell until then. Restarting makes it worse." |
| `exits-blind-cluster` | the cluster is not confirmed, or it is another one | "The data server did not prove which chain it is on. The bot cannot sell. If this stays for 10 minutes, restart it." |
| `exits-blind-slot` | the feed is silent, or a new channel is over 150 slots behind | "The chain's clock is not visible. Paper sales stop until it is." |
| `exits-blind-pool` | the pool cannot be read; its code is in the log | "This coin's pool cannot be read. The bot keeps trying." |

**The rest after a sale.** When all tokens are gone but the account is open: `close-account`, by the same way. The pool cannot be read: it stays `exiting`, the rent stays booked as locked, one alert a day, a try every 5 minutes. Nothing is written off by itself.

### 24.9 The run loop, and what the owner sees

One loop, every 1 s, all synchronous; each job in its own try, so one that throws stops no other.

| Job | Every | Notes |
|---|---|---|
| the KILL file | 1 s | present: `markKill`, then `persistKillTx('sentinel')` until stored |
| `observeDayTx` through `createDayWatch` | 5 s | also `observe()`, right before every buy (C53) |
| orders held over 5 minutes | 1 s | one alert per order; nothing is done to it: the run ends by itself, and the reconciler leaves it alone |
| loop lateness | 1 s | over 5 s late for 30 s: RESOURCES until 10 minutes are normal |
| owner requests (dropped: the exit loop ends them, P224) | 1 s | a /panic with no COVERED position left, or a /sell whose position is closed: `done`; with one that gave up: `gave-up` (P208) |
| `applyDueTx` | 60 s | paper has nothing due today; `config-clock-behind` at most hourly |
| openings without an order | 60 s | only when over 120 s old: `abandonOpeningTx` |
| `reconcilePaperTx` | 5 min | with the shared `running`; also 130 s after a failed `recoverAtBoot` |
| free disk space | 5 min | under 300 MB: the disk-db halt (RISK_POLICY s.8) |
| `pruneBans`, old requests | 24 h | |

- **RESOURCES** also opens when there were more than 3 restarts in 30 minutes, for 10 minutes after the start. **TELEGRAM_DOWN** = not `ready()`, or `down()`, or either throws.
- **Lines**: a `health` kind for breaker changes, and builders for `boot` and `flag`, in app/decisions.ts and ops/decision-log.ts. Codes and numbers only.
- **An alert may name one position.** The Telegram queue takes the first of `codes` that is a position id by its grammar; format.ts gives it a typed slot ("position: <id>, see /why"). Equal alerts are counted per code and position.
  app/paper-step.ts adds the position id to its three trade alerts. Everything else in `codes` is dropped, as today.
- **/status** gains: open breakers with their names, waiting stop orders, positions that cannot be sold now, "chain seen: yes or no", the recorder's `paused`, `slow`, `impossible` and `notLater`, and the restarts. Cut to 1,000 characters by `fitted`: flags and halts first.
- **/help** gains five lines.

### 24.10 The stop

Ctrl+C, SIGTERM, or the first fatal fault:

1. No new buy (`RESOURCES` open), no new exit order, no new read. The run loop stops.
2. Running orders get at most 20 s. One that does not end stays 'submitted'; the next start books its worst case (C67). A second Ctrl+C, or a fatal fault of the database, skips this wait.
3. `shadow.idle()`, at most 5 s. No exit path waits for it.
4. `bot-stopped` with the reason's code: a last send of at most 5 s, then the shutdown signal ends the Telegram loop.
5. `engine.close()`: the plane, the records, the database. The run lock goes last.
6. Exit 0 after Ctrl+C; 1 after a fault. The bot never starts itself again in part 2.

**Open positions stay open while the bot is off.** Nobody watches them. The message says how many there are and names /panic for next time. Closing the window, a power cut or Windows Update is a crash: s.24.5 step 9 handles it.

### 24.11 Failure modes

| What fails | What the bot does | What the owner sees |
|---|---|---|
| the runtime is not clean, `LIVE` is set, a wrong argument | no start, exit 78 | the reason on the console |
| a second start | exit 2; the first is not touched | "already running" |
| the lock file is broken | exit 2 (never "free") | `run-lock` |
| the books or the audit chain do not hold | no start, **no exit either** | `boot:...` and the runbook's page for it |
| the token is missing | starts, can never buy | `telegram-off` on the console |
| the token is refused, or a second copy polls (409) | no polling, no buys; exits go on | `telegram-unauthorized`, or `telegram-conflict` with what to do |
| Telegram cannot be reached | exits go on; after 30 minutes no buys; alerts wait in the outbox | nothing, until it is back; `fomo kill` works |
| `recoverAtBoot` errs | goes on; no double sale; the reconciler does it | `recover-failed` |
| the books disagree with themselves | the paper-ledger halt; exits go on | `paper-reconcile` |
| one exit order fails or expires | waits, s.24.8 | `paper-sell` with its position; five in a row: `exit-blocked` |
| the day's exit fee budget is spent | automatic exits stop until the next Athens day | `exit-fee-budget`, with /sell as the way |
| a 403, a wrong cluster, a silent feed | no sale is possible; entries closed | the messages of s.24.8 |
| a mark read hangs | ends after 6 s; other positions go on | nothing, or `exits-blind-pool` |
| the data server lies about a price | the next marks and the step's own fresh read judge again; a lie that lasts can cause a bad sale within the 10% cap, or hide a stop. One server only (C15) | nothing: a known limit |
| the held probe is wrong | "honeypot": automatic exits of that coin wait; /sell works. "sells": orders fail inside the budget | `exit-honeypot`, or `exit-blocked` |
| the exit loop's step throws | the next step runs a second later; five in a row: a bug alert and the entry latch | `exit-loop-failed` |
| the database is busy or full | T3's retries, then submitted for the reconciler; full: the disk halt | `settle-busy`, `disk-db` |
| the process dies | the next start: worst case booked, a /panic goes on, KILL and the pause hold | `paper-orders-restarted`, `bot-started` |
| it dies again and again | more than 3 restarts in 30 minutes: no buys for 10 minutes | `restart-loop` |
| the PC sleeps | on waking: marks are stale, so protective exits; the clock guard judges the jump and may halt | `loop-late`, `CLOCK`. U52 first |
| the KILL file cannot be read | counted as present (run-files.ts) | KILL is set; only the machine lifts it |

### 24.12 The guard hook (C36): exact changes, none made here

The conditions are REVIEWS.md's of 2026-11-08, A1 to A5. All are in `.claude/hooks/guard.py` and tests/test_guard_hook.py, one commit, with the owner's approval prompt. **Each only blocks more, but A5.**

| # | Change | Why now |
|---|---|---|
| A1 | in `check_shell`: when the command names `fomo-bot` or runs inside it, a write that names `data`, `data/...` or `./data` as a path, or the bare name `KILL`, is refused. The path check gets rid of `/./` and `x/../` first, and the Edit and Write check too | `cd fomo-bot && rm -rf data` passes today |
| A2 | `SHELL_WRITE_HINT_RE` also knows Node's `writeFile`, `appendFile`, `createWriteStream`, `rmSync`, `cpSync`, `renameSync`, `mkdirSync`, `copyFile`, `truncate`, and `sqlite3` | `node -e` writes are not seen today |
| A3 | `PROTECTED_IN_SHELL_RE` also matches the bare names `caps.ts` and `go-live-checklist.md` beside a write | the same after a `cd` |
| A4, the part due now | `FOMO_OWNER_ONLY_RE` also refuses `fomo` or `fomo.cmd` with `setup`, `start`, `pair` or `reset-halt`, and `cli/pair.ts` and `cli/reset-halt.ts` run by node. `fomo kill` stays allowed (root rule: Claude may stop the bot) | these programs exist only now. The /srv, /etc and docker parts of A4 stay due before any key exists |
| new | node with `cli/start.ts` or `cli/setup.ts` counts as a write: refused with a path under `fomo-bot/data` or `fomo-bot\data`, allowed with a temp folder | the sandbox runs of 3k-9 need it |
| new | `.claude/settings.json`: `Read(./fomo-bot/data/**)` beside today's Edit rule | the database holds the owner's Telegram id |
| A5 | false positives: only those with a test that shows a harmless command refused today | optional |

The owner's data folder is `%LOCALAPPDATA%\fomo-bot\data`: under the user profile, outside OneDrive (D5), outside the checkout, and today's pattern `fomo-bot[/\\]+data` already covers it when it is written out.

### 24.13 What this sandbox cannot prove, and the first run

| Not provable here | Why | What stands in for it |
|---|---|---|
| hours on the live stream | the container drops the connection | the tests' fake chain (s.24.14); a short run of start.ts on a temp folder without a token; then the owner's PC |
| Windows: the lock, Ctrl+C, the window's close button, paths, sleep, fetch and WebSocket | Linux only | U50 to U54, on the owner's PC, each with a line that says pass or fail |
| the real Telegram | no token may be here | the tests' fake; the first run |
| a sale of a real position | no position can exist in production | the drill: tests on a file database with a position made through T1 to T3 with the tests' kept rent, then every rule, stop command and restart against a fake chain |

**The first run on the owner's PC (paper; the owner types everything).** The runbook, docs/RUNBOOK.md, gives each command and what must appear. In order:

1. Node 26.13.0 from nodejs.org; `node --version`. No npm package is needed to run.
2. A **new** Telegram bot from BotFather, used for this only.
3. `fomo.cmd check` (built in 3k-9): a program that uses a temp folder only and tests U50 to U53. It prints codes. A failure ends the preparation.
4. `fomo.cmd setup`. The paper amount is asked here; proposed: 0.55 SOL (RISK_POLICY's figure).
5. In the same window: `$env:FOMO_BOT_TOKEN = Read-Host "Token"`, so that the token is not in the command history. The token never goes into a file or into this chat. The window is closed afterwards.
6. `fomo.cmd start`; `fomo.cmd pair` in a second window; /pair in Telegram.
7. The stop test: /status, /pause, /resume pause, /kill with Cancel, /panic with Confirm ("nothing to sell"), /kill with Confirm, Ctrl+C, `fomo.cmd start` (KILL still on), Ctrl+C, `fomo.cmd reset-halt --clear-kill`.
8. 30 minutes with /status at the start and the end: C124 (U47, U48: lost seconds of the stream, the recorder's pauses).
9. One sleep of the PC for 5 minutes (C120, U52). Then a night without sleep.

It cannot buy in any of this. The PC being off is normal and does no harm while there is no position.

**Going back to older code (C130), a page of the runbook**: stop the bot; keep the newer database file under another name; put the copy from before the migration back; look at halts and positions by hand, because everything written since is missing; then start.

### 24.14 The split

M: a step on the money path (both reviewers before the next M step is used). Tests first, by someone who sees only this text (D14). P: planted bugs aimed there.

| Step | M | What and files | Tests to write first |
|---|---|---|---|
| 3k-1 | M | **C113.** A note in ENGINE s.4, then execution/paper-model.ts `overlayOf`: a sale takes out of the pool what the formula gave, not only what we got after the competition's share. The stored fill has only our part, rounded down, so the full amount is taken as `ceil((output + 1) x 10,000 / (10,000 - c))` with c the largest share the config allows: never less than the truth. The same for the haircut when the plan's fee is above the read's (it is taken off the output too): the author checks that the bound covers it | C98's property over random part sales: the overlay never leaves more SOL in the pool than the exact replay (P); 0 and the largest share (P); one sale: no change; the shadow at 2x |
| 3k-2 | M | **The stop commands.** schema-v5, repo-requests, auth (C132), commands, format, owner, telegram-loop (`isStopUpdate`, `ready`, the position slot) | each trigger alone, by plain SQL (P: confirm without the owner row, after 60 s, twice, by another chat); one transaction: a throw after each write leaves nothing (P); the 21st command in a minute: /kill runs, /status not (P); 3 confirmed changes, then /panic (P); TELEGRAM_DOWN open (P); Cancel leaves the pause (P); a used update again, another owner's id (P); /resume pause leaves KILL, halts and a panic (P); every text through the message rule; a canary per slot; migration from a filled version 4 |
| 3k-3 | M | **What T1 and the exit step check.** approve-tx (origin, pool), exit-pool, exit-step (codes, the reader's reason, BLOCKED), pool-reader `readWhy`, entry-step `observe`, paper-step's alerts | an owner origin without a row, with an unconfirmed, finished or other position's row, a position opened after the /panic: not-run, no exit number (P); a spent budget: automatic refused, owner approved (P); the budget after an owner sale counts its fees (P); each foreign pool, a non-canonical one, the canonical one for a PumpSwap record (P); `read` answers as before for all 17 codes; `observe` runs before T1 in the same tick, a throw there: no buy (P) |
| **R6** | | both reviewers over 3k-1 to 3k-3 | |
| 3k-4 | M | exits/universal.ts, app/marks.ts | every rule at its edge and one unit beside it (P); the order of the rules (P); unknown value with each rule (P: read as 0 or as profit); a mark with other tokens, in the future, unjudged, ahead (P); the age by slots, not by receipt (P); property: with more loss or more age the answer never gets less urgent |
| 3k-5 | M | app/exit-loop.ts, loops.ts | the drill of s.24.13; each row of the "asks again" table, time by a fake clock (P: at once after a failure, a wait lost, two orders at once, a day counted in UTC); one position's hanging read, the three others sold (P); a sale while `down()` is true, under KILL, halt, pause, every breaker and a latched entry (P); /panic, a kill of the process at each point, a restart: all sold, none twice (P); 10 failed owner orders, over a restart (P); a curve that finished while the bot was off (P); a coin gone from every pool; the import rule: no path from the exit loop to telegram-loop or shadow `idle` |
| 3k-6 | | the held probe (probe.ts, createSafety, the plane); C117's slot job (data-jobs) | exactly the tokens held (P); `honeypot` with a self-test that is not green changes nothing (P); too many holders; no sale waits for it (P); the P0 property with the slot job: getSlot at most 6 in any 10 s, a clock try never starved (P); stream gone for 20 s: the slot is known |
| **R7** | | both over 3k-4 to 3k-6: the largest round | |
| 3k-7 | M | app/run-loop.ts, late.ts, log-wiring.ts, decisions and decision-log kinds, engine.ts (hands on `held`, `readWhy`) | each job throws, the others run (P); the KILL file seen in 1 s and stored after a busy database (P); an order of `running` is never failed by the reconciler (P); RESOURCES at 5 s, 30 s, 3 and 4 restarts (P); TELEGRAM_DOWN before the first poll and on a throw (P); 201 early alerts; two hundred lines before the log |
| 3k-8 | | storage/run-lock.ts, cli/ (five programs and terminal.ts), fomo.cmd, run-files (the KILL file, starts.json, free space), the runbook, the import rules by name | as child processes on temp folders: every refusal and its exit code before any file or request (P: order); two starts, a kill -9 and a start (P); the token in no output, line, file or later `process.env` (P); `LIVE` set (P); reset-halt while the bot runs, without a TTY, with a wrong code, dying between COMMIT and the file (P); setup twice; the stop: with an order that never ends, a second Ctrl+C; canaries for every narrowed import |
| **R8** | | both over 3k-7 and 3k-8, and the hook change's diff. **No run on a real data folder before it is closed** | |
| 3k-9 | | the hook (s.24.12, with the owner's prompt); `fomo.cmd check`; one hour of start.ts in the sandbox on a temp folder without a token; then the owner's first run | tests/test_guard_hook.py: each row of s.24.12 both ways; every test of today still passes |

3k-1 stands alone and could be built first of all. 3k-2 and 3k-3 touch different files but for approve-tx's use of repo-requests: 3k-2 goes first.

**Reads.** getMultipleAccounts: a mark every 5 s for at most 4 positions = 8 in 10 s, of 20 (P0 may use all 20). The rest is for the exit orders' own reads, the vets and the pools. A PumpSwap pool's first read costs 2.
getSlot: 5 in 10 s, of 6; a clock try takes the place of a poll. Held probes: per position 1 getProgramAccounts and up to 4 simulations in 5 minutes.

### 24.15 The owner's question, and what the owner should know

**The question: may the first paper runs on your PC go without Docker Desktop, directly in Windows?** You agreed earlier (decision D4, point 11) that paper on your PC runs in Docker Desktop. The bot's start check refuses the way Docker Desktop usually shares a
Windows folder, because a database there can break; and the Docker files come only in Phase 7. **Recommended: yes**, for these first runs only. The bot needs only Node, no other packages, and holds no key. What you give up: Docker's
wall between the bot and your other files. What limits that: it is our own code with no foreign packages, a separate Telegram bot, a data folder of its own. If you say no, the first run waits for Phase 7's container files.

**Answered 2026-12-23: yes** (D25), for the first paper runs only.

For the owner to know, no decision needed:

- /kill and /panic stop buying with your first message and ask once more before the rest. /kill does not sell. /panic does, at up to 10% below the price seen, and it goes on after a restart.
- A KILL can be lifted only at the PC. A pause can be lifted in Telegram.
- When the data server blocks the bot, or the PC sleeps or is off, nothing can be sold. No button changes that.
- `fomo setup` fixes the paper amount for good (D7).
- The question of s.12 about creator bans that survive a restart stays for Phase 4.

### 24.16 Decisions, new conditions, facts to verify

**Decisions, for both reviewers** (R: riskiest):

- P175 (R): `sellSimPassed` is true at the start and after a restart, until a probe says `honeypot`. The other way round (false until a probe passed) a probe that cannot run would stop every stop-loss. The cost of being wrong is bounded by the day's fee budget.
- P176: no token: the bot runs and can never buy. It makes a sandbox run possible without any secret.
- P177: /kill and /panic pause at the first message, and that stays after Cancel.
- P178: `/resume pause` with a button, for paper. ARCHITECTURE s.8 has it so; live's 24 hours are Phase 8's.
- P179: one new table holds the question and the order, not a rebuilt `confirmations`.
- P180 (R): the button and its effect in one transaction, unlike /set (two). The audit order inside it: owner row, request, engine row for KILL.
- P181: stop commands have no limit of their own. The update batch (20) and Telegram's own pace bound them.
- P182: an owner's order gives up for one position after 10 settled orders without a landing, counted by T1 from the orders it stamped (P208, P209, P222). The other positions of a /panic go on.
- P183 (R): T1 proves an owner's order from the stored row; the loop's word is not enough.
- P184: marks and exits in one loop with a step that never waits. A loop per position was rejected: more timers, the same effect.
- P185 (R): the rule for stale marks after a restart counts from the time the loop first saw the position, on the monotonic clock. So after a start every position has 60 s to get a mark before it is sold as protective.
- P186: a 409 is not fatal, also now. ENGINE s.7 and ARCHITECTURE s.11 are corrected.
- P187: rule 3 judges the pool's SOL against its high of 60 s in our own memory. A normal large sale on a small curve can trigger it: an exit too early, never too late.
- P188: `stuck` is not written. Everything RISK_POLICY asks of it (value 0 after 5 minutes, a probe every 5 minutes, steps for the owner) happens without it. Live needs it: C137.
- P189 (R): the run lock is an exclusive transaction on a small SQLite file of its own, held for the life of the process. Node has no file lock. The operating system frees it when the process dies (U50). A file with a process number was rejected: after a crash it lies.
- P190: the first runs have no FeeSource: `p75` is always null. The planner then bids the most allowed and the executor adds its extra failures: paper looks worse than real. chain/client.ts has the call; the wiring is C135.
- P191: `reset-halt` needs the bot stopped. The entry latch in memory would outlive a reset otherwise.
- P192: closing the window is treated as a crash, not as a stop.
- P193: the hook lets Claude run `fomo kill`, not the other commands.

**Conditions**

| # | Condition | Due |
|---|---|---|
| C134 | before the first buy: take profit and the trailing stop; the mint read again every 60 s (a freeze or mint authority that comes back: emergency); a creator's sale and the creator ban (with the owner's answer, s.12); the jump check at the server (STORAGE s.17.7) | Phase 4 |
| C135 | a real FeeSource (p75 per pool, 30 s, at P1, null when unsure), before paper results are read as a judgement | Phase 4 |
| C136 | the hook changes of s.24.12 are in and tested before start.ts or setup.ts runs on any folder but a temp one | 3k-9 |
| C137 | before live: `stuck` with its settlement pairs (C37), and the owner's manual steps; an owner's order against the chain's balance; a way to sell without Telegram | Phase 8 |
| C138 | Phase 4's buy caller goes through `RunLoop.observe` and calls `entryRefusal`; the import rule names its one file | Phase 4 |
| C139 | U50 to U54 pass on the owner's PC (`fomo.cmd check`) before `fomo.cmd setup` | 3k-9 |
| C140 | in a container the lock, the signals (SIGTERM and its waiting time against s.24.10's 30 s) and the restart rule are checked again; a restart rule must not hide a crash loop | Phase 7 |
| C141 | Phase 4's report shows how long positions had no mark, by reason, and exits by rule: rule 3 and rule 5 can cost money for no reason of the market | Phase 4 |

**Facts to verify first** (none may be assumed; VERIFIED_FACTS gets each answer)

| # | Fact | Who | How | Until then |
|---|---|---|---|---|
| U50 | an exclusive SQLite transaction keeps a second process out, and is free at once after the first is killed; on Linux, and on Windows (NTFS) | researcher: SQLite's docs, a try here; the owner's PC for Windows | two processes and a kill | 3k-8 is not final; if it fails, no start on Windows |
| U51 | what Node 26.13.0 does on Windows at Ctrl+C, a second one, the window's close button and a shutdown | researcher: Node's docs; the owner's PC | `fomo.cmd check` | everything but Ctrl+C counts as a crash (P192) |
| U52 | the monotonic clock and timers while Windows sleeps (C120) | the same | a 5 minute sleep | the PC does not sleep during a run |
| U53 | fetch and WebSocket on Windows against the public node and Telegram's address (no token: the request's shape only) | the owner's PC | `fomo.cmd check` | VERIFIED_FACTS says UNVERIFIED |
| U54 | the boot's Windows paths (s.16.12 V4): `realpath`'s drive letter, `%LOCALAPPDATA%`, OneDrive's variables, free space by `statfs` | the owner's PC | the same | a wrong guess refuses the start |
| U55 | deleting a name from `process.env` on Windows and Linux takes it out of what the process and its children see; what stays readable from outside | researcher: Node's docs, a try here | | the runbook says: close the window |
| U56 | the creator the held probe needs can be taken from the pool or curve account (no position stores one, and ingest/pools.ts compares creators and drops them, D13, so the probe has to read the account itself; the address stays in memory for that one probe) | execution-engineer, in 3k-6, from the decoders | a fixture for each venue | else the held probe is `unclear` for that venue |

**For the risk-guardian**: P175, P182, P185, P187, the waits of s.24.8, rule 5 after a restart, 3k-1's rounding; that nothing in s.24.9 can lift a flag; that no limit moved (none did: 35%, 10%, 30 minutes, 3,375,000 are read, not set).
**For the security-auditor**: P180, P183, P189, migration 5's triggers, the token's way through start.ts, what the console may print, `isStopUpdate` as a way past the limit, the narrowed import rules, s.24.12.

**Older texts to correct when this is built**: ARCHITECTURE s.8 (a /sell row, `/resume pause`, the pause at the first message), s.11 (409, the lock), s.12 (the next tick); ENGINE s.7 (409, the command list); RISK_POLICY s.9 (one sentence: the 10 orders of P182;
"then pauses" becomes "pauses first"); CLAUDE.md of fomo-bot needs nothing.

### 24.17 Step 3k-1 in detail: what a paper sale takes out of the pool (C85, C113)

**The fault.** `fillAt` prices a sale in three steps: the venue's exact rule gives `p.out` and `p.venueFee`; the plan's extra fee takes a haircut off the output and adds the same amount to the venue fee; then the
competition share comes off the output, rounded down, and is stored nowhere. `overlayOf` takes `out + venueFee` out of the pool, so the competition share stays in it. A later part sale of the same position then sees
slightly more SOL than there would be: paper looks a little better than it should.

**The haircut needs nothing** (the open point of s.24.14): it is already inside the stored venue fee. With `kept` the output after the haircut, `kept + venueFee = p.out + p.venueFee`, the whole amount of the formula. Only `kept - out` is missing.

**The rule.** In `overlayOf`, for a landed sale in the pool asked for:

    full = ceil((out + 1) x 10,000 / (10,000 - C))      C = TUNABLE_BOUNDS.paper.competitionBpsPerLeg's upper bound (300)
    quoteRemoved += full + venueFee

- **Never less than the truth**: `out = floor(kept x (10,000 - c) / 10,000)` with c at most C, so `kept < (out + 1) x 10,000 / (10,000 - c) <= full`.
- **At most how much more**: with c at its lowest (50) about 2.6% of the output, and two lamports. It only makes a later sale of the same position look worse, **or refuses it** (`bad-reserves`) when nearly all the SOL the pool can
  still pay is our own: after a buy of 0.05 SOL on a curve and a sale in two halves, the second half gets no fill with at most 100,000 lamports of other people's SOL in it, and does with 500,000. Accepted: it errs on the pessimistic
  side, it needs an emptied pool, and part 2 sells everything at once. **C142** (Phase 4, before the first part sale, C134's take profit): decide what a paper position does whose rest gets no fill for this reason. No limit and no stored number changes.
- C is read from config/caps.ts, not written again. The bound may be raised later; it must not be lowered while a position with older sales is open (its share could then be above the new bound).
- Buys, failed and expired fills, closes and other pools: as today. What is refused with `bad-overlay`: as today, with the same checks and order.
- `exactOut`, `exactQuote`, `fillQuote`, the shadow and safety/cost.ts do not change. The shadow halves the reserves after the same overlay.
- Only one fill is ever short of this: a paper model made by hand with a share over C (the config cannot hold one).

**ENGINE_DESIGN s.4, "Own impact"** says instead: `- sum of sells (the output before the competition share, at its largest, + venue fee)`; s.4's note 4 the same.

**Tests to write first** (P: planted bugs aimed here):
- one landed sale by hand: out 19,000,000 and fee 60,000 give quoteRemoved 19,647,630 (P: the old rule; floor for ceil; `out` for `out + 1`; 50 for 300; the fee scaled too; the haircut added twice). An output of 0: 2 and the fee.
- several sales in one pool, and in two pools: each scaled alone, then summed (P: the sum scaled).
- a buy, a failed or expired sale, a close: unchanged.
- **the property**: random reads of both venues, 2 to 5 part sales one after the other, each priced by `fillQuote` on the overlay of the ones before, with random competition shares from 50 to 300, plan fees above and at the read's, at 1x:
  the overlay's `quoteRemoved` is never below the sum of the amounts the formula gave (`fillQuote` with no share cannot be had, so the test works the whole amount out by itself: the exact rule's gross on the market after the exact replay), and at most
  that times 10,300 / 10,000 and 2 lamports a sale more (P: each of the bugs above but floor for ceil, which cannot break this bound; the numbers by hand and "the least whole number" catch it).
- a sale in parts through the overlay never brings more SOL in total than the whole at once, but for 2 lamports of rounding, and with one fee list (P: the old rule: it breaks it every time). With PumpSwap's 1% switch the whole can pay a
  higher fee than its first part, so parts can bring more there; that is the chain's rule, not the overlay's.
- C98's agreement tests (safety/cost-agreement) and the round-trip property hold unchanged.

**As built (2026-12-23).** `beforeCompetition` in execution/paper-model.ts, used by `overlayOf` alone. Tests: paper-model (78, 8 new, 2 corrected: they held the old number), its properties (22, 3 new), settle-tx (21, 1 new); C98's
agreement tests unchanged. Readings R505 to R511. Planted bugs: 25 by the tests' author, 12 on the real code, none left. A fixed example: 100 SOL in the pool, twice 5% of the tokens: the old rule gave 1,070,386 lamports more than one sale.

### 24.18 What the research of 2026-12-23 changes (U50, U51, U52, U55; VERIFIED_FACTS s.20)

The Linux halves are proven here. The Windows halves are read in the sources and stay UNVERIFIED until `fomo.cmd check` on the owner's PC (C139). docs/research/pc-check.mjs is its base.

- **P194, the run lock (P189 holds, with this added; 3k-8).** The handle lives in a module-level variable of storage/run-lock.ts: a handle nobody holds is garbage collected, and the lock with it. `journal_mode = DELETE`, then
  `BEGIN EXCLUSIVE`; "busy" (errcode, low byte 5) at either step is "held", anything else throws. A busy timeout of 2 s, since Windows may free a dead process's lock late. Nothing in the bot, backups included, opens, copies or
  deletes `run/lock.sqlite` with node:fs: on Linux the holder's own close of the file drops the lock. An architecture rule names the file's one user. A local disk only.
- **P195, the signals (P192 holds; 3k-8).** SIGINT with `on`, never `once` (with `once` the second Ctrl+C kills). SIGBREAK counts like SIGINT. No SIGHUP listener on Windows: it buys about 5 s against a stop of up to 30 s.
  The stop is tried through fomo.cmd too: cmd.exe may ask its own question and lose the exit code.
- **P196, a gap (corrects the sleep row of s.24.11; itself corrected in s.24.21; 3k-5 and 3k-7).** On Windows the monotonic clock counts the sleep, so both clocks jump together: no clock halt is expected there, and old beats open DATA_STALE. On Linux the wall clock
  jumps alone, and the guard judges it. So the loops look for a gap themselves: more than 5 s between two steps, on either clock.
  - Exit loop: after a gap every position gets its 60 s to find a mark again, as after a start (P185). Otherwise rule 5 would sell everything on waking before one fresh price was tried. Every other rule works at once with the first fresh mark.
    Only a gap does this, never a slow or failing read; two gaps within 10 minutes give it once.
  - Run loop: a gap over 60 s opens RESOURCES for 10 minutes and gives one alert, `slept`, with its length.
- **P197, the token (s.24.5 item 3 holds for the process and its later children).** No copy of the environment is made before the delete. The other fomo commands delete the name too. The runbook: after the last stop
  `Remove-Item Env:FOMO_BOT_TOKEN`, then close the window. On a Linux server the starting value stays readable to the same user and root: Phase 7 decides how the token gets in (C140 also).
- **The console**: the runbook asks for Windows Terminal, and says not to click into a classic window: selected text can hold back output, and with it the bot.

**For the risk-guardian also**: P196, the 60 s after a gap. **For the security-auditor also**: P194, P197.

### 24.19 Step 3k-2 in detail: the stop commands (C47 in part, C131, C132)

s.24.6 decides what each command does. This part fixes names, order and texts, and changes s.24.6 in five places (P198 to P202). Nothing here sells: the exit loop (3k-5) reads the orders.

**Changed against s.24.6**

- **P198, the pause first, alone.** The message /kill or /panic stores the pause in a transaction of its own, then opens the question in a second one. A fault in the question (the nonce, the reply, the outbox) can then not undo the stop. A crash between
  the two leaves the pause: the same as Cancel.
- **P199, two storage files.** storage/repo-requests.ts: what the engine may use (read, finish, prune); it imports no audit writer. storage/repo-owner-requests.ts: open and use; it writes the owner's rows, and only the owner's handler imports it. So the
  engine cannot even load the code that confirms a request.
- **P200, a used button** answers "already used", never "send the command again": people tap twice.
- **P201, what a /panic covers** is stored: `covers_to` = the later of the button's time and the newest `opened_at` of the active positions. A clock that stepped back a second leaves no position out.
- **P202, one changing question at a time.** An open `/resume pause` question and an open /set, /rollback or /resume peak|streak question close each other (`superseded`). Otherwise both could be open at 2 of 3, and 4 changes would pass in 10 minutes.
  A kill, panic or sell question touches no open confirmation, and the other way round; it does replace any open question of its own table (one per chat).

**storage/schema-v5.ts** (`SCHEMA_V5`, name `schema-v5`, one table, two unique indexes, triggers; no ALTER, no row; `SCHEMA_V5_COPIES` = kinds, outcomes, confirmMs 60,000, idMax)

```
owner_requests: id INTEGER PRIMARY KEY >= 1; kind; position_id -> positions(id); nonce (cf_ + 32 hex) UNIQUE; chat_id (a person's id);
  created_at; expires_at; confirmed_at; covers_to; audit_id UNIQUE; finished_at; outcome      STRICT
CHECK: (kind = 'sell') = (position_id set); expires_at = created_at + 60000; confirmed_at and audit_id both or neither; finished_at and outcome both or neither;
  covers_to set exactly when kind = 'panic' and confirmed, and >= confirmed_at; 'expired' and 'cancelled' only unconfirmed; 'done' and 'gave-up' only confirmed;
  'gave-up' only panic and sell; a confirmed kill or unpause is 'done' in the same write
index owner_requests_one_question: (chat_id) where unconfirmed and unfinished
index owner_requests_one_order: (kind, coalesce(position_id, '')) where confirmed and unfinished
trigger owner_requests_open (INSERT): refused unless confirmed_at, covers_to, audit_id, finished_at and outcome are all null and chat_id is the paired owner
trigger owner_requests_fixed (UPDATE): refused when the old row is finished; when id, kind, position_id, nonce, chat_id, created_at or expires_at changes; when confirmed_at, covers_to or audit_id changes after it was set;
  when neither confirmed_at nor finished_at becomes set
trigger owner_requests_confirmed (UPDATE, confirmed_at becomes set): refused unless created_at <= confirmed_at < expires_at, chat_id is still the paired owner, the newest audit row is 'owner:' || kind by 'owner-telegram', and audit_id is its id
trigger owner_requests_kept (DELETE): refused while finished_at is null
```

**storage/repo-owner.ts**: the actions gain `owner:kill`, `owner:panic`, `owner:sell`. `pause(tx, at, actor, command: 'pause' | 'kill' | 'panic'): boolean`: the row `owner:pause` with detail `{ command }`, then the flag; false and nothing written when paused already.

**storage/repo-owner-requests.ts**

```ts
export type RequestKind = 'kill' | 'panic' | 'sell' | 'unpause';
/** Closes any open question of this table as superseded, then opens one. bad-param before any write: a nonce that is no own one, an owner who is not the paired one, a position id without 'sell' or the other way round. */
export function openRequest(tx: Tx, at: number, ownerId: bigint, nonce: string, r: { readonly kind: RequestKind; readonly positionId: string | null }): void;
/** The kept row this nonce names (every row compared, in constant time, no early exit); `open`: not confirmed, not finished. */
export function requestByNonce(r: Reader, nonce: string): { readonly kind: RequestKind; readonly open: boolean } | null;
export type RequestUse =
  | { readonly kind: 'confirmed'; readonly request: 'kill'; readonly was: 'set' | 'already-set' }
  | { readonly kind: 'confirmed'; readonly request: 'panic'; readonly positions: number }   // 0: nothing left to sell
  | { readonly kind: 'confirmed'; readonly request: 'sell'; readonly positionId: string; readonly closed: boolean }
  | { readonly kind: 'confirmed'; readonly request: 'unpause' }
  | { readonly kind: 'cancelled' | 'expired' | 'already'; readonly request: RequestKind }
  | { readonly kind: 'not-paused' } | { readonly kind: 'unknown' };
export function useRequest(tx: Tx, at: number, ownerId: bigint, tap: Extract<OwnerUpdate, { kind: 'tap' }>): RequestUse;
export function supersedeUnpause(tx: Tx, at: number): number;
export function confirmedUnpauses(r: Reader, since: number): number;
```

`useRequest`, in this order: no kept row with the nonce: `unknown`. A confirmed row: `already`. A finished, unconfirmed row: `expired`. Out of its 60 seconds, another chat, or that chat no longer the paired owner: closed as expired, `expired`. Cancel: closed as cancelled. Confirm:
- **kill**: row `owner:kill` with detail `{ request: id }`; the request confirmed, finished, `done` in one write; `setKill(tx, at, 'telegram')`. KILL already set: the same without a second KILL.
- **panic**: row `owner:panic`; every confirmed, unfinished request (panic and sell) closed as `superseded`; the request confirmed with `covers_to`. With no active paper position (`opening`, `open`, `exiting`): `done` in the same write, `positions: 0`.
- **sell**: row `owner:sell`; an older confirmed, unfinished sell of the same position closed as `superseded` (a running /panic stays); confirmed. The position is closed meanwhile: `done` in the same write, `closed: true`.
- **unpause**: no pause: closed as cancelled, `not-paused`, no owner row. Else row `owner:unpause` (one row for both), the flag, confirmed and `done`. KILL, halts and orders are not touched.

**storage/repo-requests.ts**

```ts
export function activeOrders(r: Reader): readonly { readonly id: number; readonly kind: 'panic' | 'sell'; readonly positionId: string | null; readonly confirmedAt: number }[]; // by id; frozen
/** Confirmed, unfinished, and: a sell of exactly this position, or a panic with opened_at <= covers_to. A position that is not there: false. */
export function requestCovers(r: Reader, requestId: number, positionId: string): boolean;
/** Only a confirmed, unfinished panic or sell; anything else throws. */
export function finishRequest(tx: Tx, at: number, requestId: number, outcome: 'done' | 'superseded' | 'gave-up'): void;
/** First every question past its 60 seconds is closed as expired; then finished rows created over 30 days ago are deleted. An open order is never deleted, however old. */
export function pruneRequests(tx: Tx, at: number): number;
```

**storage/repo-telegram.ts**: `queueReply` takes a nonce that is open in either table; `supersedeConfirmations(tx, at): number`; `AlertText` stays, and equal alerts are now those with the same code, severity **and text**, both for the count and for the 10 minutes.

**telegram/auth.ts** (C132): `isOwnerUpdate(u, ownerId)`: true only for an update checkOwner made for exactly that id and not yet taken. `takeOwnerUpdate(u, ownerId)`: the same, true once; afterwards both are false for it. Never throw, read no field, for any two values
(P: `undefined` for both must be false). A wrong id does not use it up.

**telegram/commands.ts**: `/pause`, `/kill`, `/panic` (no argument), `/sell <position id>` (its exact grammar), `/resume peak|streak|pause`.

**app/owner-stop.ts** (only app/owner.ts imports it): the stop commands and their buttons. **app/owner.ts**: takes the update first of all (`takeOwnerUpdate`); refused: as today, and the alert `owner-update-refused`, severity `fatal`. Exports `handleOwnerUpdate` and
`isStopUpdate(r: Reader, ownerId: bigint, u: OwnerUpdate): boolean`: false for an update that is not that owner's; a text that parses as one of the four; a tap whose nonce names a kept kill, panic or sell row, open or not. A read that throws: true (a stop is never lost; the handler reports the fault). It writes nothing and uses nothing up.
A tap asks `requestByNonce` first, then the confirmations.

| Command or button | Order | Codes of the `owner` line |
|---|---|---|
| /pause | the pause; reply | `paused`, `already-paused` |
| /kill | the pause (own transaction); question and reply in one | `confirm-open` |
| /panic | the pause; then as /kill; no active paper position: reply only | `confirm-open`, `nothing-to-sell` |
| /sell | the position is `open` or `exiting`: question and reply; else reply | `confirm-open`, `refused:no-position`, `refused:opening` |
| /resume pause | no pause: reply; 3 in 10 minutes (confirmations and unpauses together): slow down; else closes an open confirmation, question and reply | `confirm-open`, `refused:not-paused`, `slow-down` |
| /set, /rollback, /resume peak, streak | as today, the 3 count unpauses too, and an open unpause question is closed | as today |
| the button | one transaction: `useRequest` | command `kill`, `panic`, `sell` or `resume`; `kill-set`, `kill-already-set`, `panic-on`, `nothing-to-sell`, `sell-on`, `already-closed`, `unpaused`, `refused:not-paused`, `tap:cancelled`, `tap:expired`, `tap:already` |

After every write of an owner row the anchor moves (`anchorAfter`). After KILL is stored: `latch.markKill()`. A fault (never a throw out of the handler; reported at `owner`):
- the pause of /pause, /kill or /panic fails: latch `pause-write-failed` (new reason), alert `pause-write-failed` (fatal), no question, the text below;
- the question fails after the pause was stored: no latch; the text says that the pause holds;
- the button of a kill fails: latch `kill-write-failed`, alert `kill-write-failed` (fatal), the text; `markKill` only when stored;
- /sell, or the buttons of panic and sell: the text; an unpause: today's failed text.

**telegram/format.ts** (every text through the message rule; exact words)

| Text | Words |
|---|---|
| `pauseText(already)` | "Paused: no new buys. Selling goes on. /resume pause ends it." With `already`: "Already paused: no new buys. ..." (the rest the same) |
| `confirmText` kill | "New buys are stopped now (paused). Set KILL too? Only the PC can lift it. It sells nothing; /panic sells." + the tap line |
| panic, `{ positions, maxSlippageBps }` | "New buys are stopped now (paused). Sell all 2 open positions now, at up to 10% below the price seen?" ("Sell the 1 open position now" for one) + the tap line |
| sell, `{ id, mint, maxSlippageBps }` | "Sell all of <id> <short mint> now, at up to 10% below the price seen?" + the tap line |
| unpause | "End the pause? New buys may start again, unless something else stops them (/status)." + the tap line |
| `stopRefusedText` | `nothing-to-sell`: "New buys are stopped (paused). There is nothing to sell." `no-position`: "No such open position. /positions shows the ids. Nothing changed." `opening`: "That position is still being bought. Try again in a minute. Nothing changed." `not-paused`: "There is no pause to end. Nothing changed." |
| `stopOutcomeText(use)` kill | "KILL is set: no new buys until it is lifted at the PC. Nothing was sold: the exit rules go on, and /panic sells. The pause stays too." Already set: "KILL was set already. " + the same from "Nothing was sold" |
| panic | "Selling everything that is open now: 2 positions. /positions shows what is left. New buys stay paused; /resume pause ends that." With 0: "There is nothing left to sell. New buys stay paused; /resume pause ends that." |
| sell | "Selling <id> now. /positions shows it until it is sold." Closed: "That position is closed already: nothing to sell." |
| unpause | "The pause is lifted. /status shows what else stops new buys." |
| cancelled | kill: "Cancelled: no KILL is set by it. New buys stay paused; /resume pause ends that." panic: "Cancelled: nothing is sold by it. New buys stay paused; /resume pause ends that." sell: "Cancelled: nothing is sold by it." unpause: "Cancelled: the pause stays." |
| expired | "This button has expired: send the command again. /status shows what is stopped." |
| already | "This button was used already. /status shows what is stopped." |
| `stopFailedText({ command, code, paused })` | pause: "/pause failed (<code>): it is NOT stored. New buys are stopped only until a restart. Send it again, or type fomo kill at the PC." kill: "/kill failed (<code>): KILL is NOT stored. " then paused: "New buys are paused. " or not: "New buys are stopped only until a restart. " then "Send it again, or type fomo kill at the PC." panic: "/panic failed (<code>): nothing is sold by it. " then the same middle, then "Send it again." sell: "/sell failed (<code>): nothing is sold by it. Send it again." |
| alerts | `owner-update-refused`: "A message was refused. Nothing ran: no stop, no sale. To stop the bot, type fomo kill at the PC." `pause-write-failed`: "A pause could not be stored: new buys are stopped only until a restart. Send /pause again, or type fomo kill at the PC." `kill-write-failed`: "KILL could not be stored: new buys are stopped only until a restart. Type fomo kill at the PC." |
| `alertText({ code, severity, count, position? })` | with a position a last line: "Position: <id> (/why shows it)" |
| `helpText` | five more lines: /pause, /kill, /panic, /sell <position id>, /resume pause; the whole help still one message |

The slippage is `HARD_CAPS`' emergency sell cap, handed in by app/owner-stop.ts; a whole percent, or a bad slot.

**app/telegram-loop.ts**: `ready(): boolean`, true from the first good poll of this process on, false once `run()` ended (nothing uses it before 3k-7). Before the 20 a minute: `isStopUpdate`; true: handled whatever the count is, and not counted. The alert sink keeps the first of `codes` that is
a position id by its grammar and passes the message rule; anything else in `codes` is dropped as today; an alert never fails because of its position.

**Import rules**: repo-owner-requests.ts only from app/owner.ts and app/owner-stop.ts; repo-requests.ts only from app/approve-tx.ts, app/exit-loop.ts, app/run-loop.ts (the last two do not exist yet); app/owner-stop.ts only from app/owner.ts; repo-owner.ts also from
repo-owner-requests.ts; repo-telegram.ts and format.ts also from app/owner-stop.ts where they are restricted; app/owner.ts takes `isOwnerUpdate` and `takeOwnerUpdate` from telegram/auth.ts and nothing else. SQL: only the two repositories write owner_requests; only repo-owner-requests.ts inserts or sets confirmed_at, covers_to, audit_id;
only repo-requests.ts deletes. app/owner-stop.ts is held to the same transaction rules as app/owner.ts (C32).

**Tests to write first** (P: a planted bug goes there)
- schema-v5, each trigger, CHECK and index alone, by plain SQL: a confirm without the owner row (P), with an engine's or an older owner row (P), with another kind's row (P), at 59,999 and 60,000 ms (P), twice, by another chat, after a new pairing (P); an insert that is confirmed at once (P); a changed or reopened row; a delete of an open order (P);
  a second order for one position (P). The upgrade from a filled version 4: nothing old changed.
- repo: each line of `useRequest`; one transaction: a throw after each write leaves nothing (P); a KILL that is set already; a panic over older orders; covers_to with a clock behind (P), a position opened after the button is not covered (P); the prune at 30 days and one ms beside it, and an open order that is a year old (P).
- auth: another id, a used update, a copy, `undefined` twice (P).
- the handler: every row of the table; the pause stays after Cancel, after 60 seconds and after a fault in the question (P); /kill twice; /resume pause leaves KILL, a halt and a panic (P); 3 changes in 10 minutes in every mix with an unpause (P), then /panic runs (P); /sell of an unknown, closed, opening and a foreign-looking id; each fault, its latch, alert and text (P: a text that says "Nothing changed" after a pause);
  a used button (P); the same update twice (P); another owner's id (P).
- the loop: the 21st command in a minute: /kill runs, /status does not (P); a stop does not use up the 20 (P); TELEGRAM_DOWN open, a latched entry, KILL, a halt: each stop command still works (P); `ready` before and after the first good poll, and after a malformed one (P); the position slot: the first one, a hostile `codes`, two positions with one code are two messages (P).
- every text, exactly, through the message rule; a canary per slot; the help under 1,000 characters.
- architecture: each rule above, with its canaries; the counts of files and rules that the test holds.
- property: random runs of commands, taps, faults, clock steps and engine calls against a small model of your own: never a KILL, an unpause or an order without its owner row; buying is never freed by anything but a confirmed `/resume pause`; at most one question and one panic open.

**As built (2026-12-23).** Everything above, with these additions and corrections:

- **A lost answer.** When a stop ran and only its answer could not be queued: "The answer to /<command> was lost (<code>). /status shows what is stopped." It claims nothing about what is stored.
- **No time.** When the clock gives none, /pause, /kill and /panic store nothing: latch and fatal alert `pause-write-failed`, no reply.
- **P207, a failed button and the pause.** Between the message and the button the owner may end the pause at the PC. So the handler reads the pause again. It holds: the answer says so, and only a failed Confirm of a kill latches (`kill-write-failed`).
  It does not hold, or cannot be read: a failed kill or panic button latches `pause-write-failed` with its fatal alert, so the words "stopped only until a restart" are true. A failed Cancel of a kill whose pause holds raises no alarm.
- `sameText` and `tapParts` live in storage/repo-util.ts; repo-owner-requests.ts takes `readOwnerId` alone from repo-telegram.ts, and app/owner-stop.ts takes `pause` from repo-owner.ts (both are import rules now).
- Readings R512 to R542 (heads of the test files). The main ones: a live position does not count for /panic; KILL already set is marked again by the button; a press of a used stop button is still a stop for the 20 a minute; the id of a request can come back once everything older was pruned.

**Accepted, for R6 to judge**: a tap whose first read fails has an unknown kind: the answer is today's "/tap failed ... Nothing changed" and nothing new latches (the pause of a kill or panic is stored by then). A busy database is not tried again beyond its own wait: the owner is told and sends it again.
The parser stays exact: `/Kill` or `/kill now` is an unknown command, and says so. Replies to stops have no limit of their own; the outbox keeps its 500. A stop cannot arrive once polling has ended for good (401, 409): the alert names the PC (runbook, C130).

**New conditions**
- **C143** (before anything can write a `stuck` position): `readActivePositions` refuses every list that holds one, so /panic, /sell and /status would fail; and `stuck` must count as something to sell or be named.
- **C144** (3k-5): /status shows an order of the owner's that is still running; the texts send the owner there.
- **C145** (before live, Phase 8): the count of a /panic and `requestCovers` speak of paper positions only; decide the mode.

Tests: 168 in ten new files and 18 in old ones, all by the test author but ten (seven in owner-stop-lost, the pin of migration 5, two in the repositories' files); three found real gaps in the texts, fixed in the code. Planted bugs: 123 and 17 on the author's trial version (one left, which a second rule refuses), 79 on the real code, all caught. C131 and C132 are met.

Found on the way (not of this step): the full run failed once in tests/property/app/health.property.test.ts, by a random case of the 3h-2 test. The bot was right, the test's model was not: evidence told while no clock could be read counts from the first look that can,
also when another part fails at that look. The model now says so; the case and 45,000 fresh ones pass.

### 24.20 Step 3k-3 in detail: what T1 and the exit step check (C2, C40, C41, C47, C53, C54, C73, C81, C122 in part)

s.24.7 decides what is checked. This part fixes names, order and codes. Nothing here starts an exit by itself: the exit loop (3k-5) does.

**Changed against s.24.4 and s.24.7**

- **P203, an order that ended meanwhile is no bug.** Between the loop's read of the orders and T1 lies a pool read of up to 6 s. In that time the owner may press /sell or /panic again, and the older order is `superseded`. T1 then answers `owner-order-over` without an
  alert, and the loop asks again with the new order. Only an order that was never one, or covers another position, is `owner-order-missing`: a bug alert. Otherwise the owner's second press would alert as a bug.
- **P204, the pool record has no `migrated`.** Nothing reads it. `ExitPoolRecord` = `{ venue, pool, mint }`.
- **P205, "newest" is the order written last** (the order of the rows, as /why reads them), not the latest time: a clock that stepped back cannot bring back the pool of before the move.
- **P206, the exit step may sell on a read that was not judged.** It checks the read's slot against the feed itself (`stale-read`). Only a mark needs `judged` (3k-4).

**storage/repo-requests.ts** gains `requestOver(r: Reader, requestId: number, positionId: string): boolean`: a /panic or /sell that was confirmed, covered this position as `requestCovers` asks it, and is finished. Anything else is false: an unknown id, a question however it ended, a used kill or unpause, another position's sell.

**storage/repo-orders.ts** gains `newestLandedOf(r: Reader, positionId: string): { readonly venue: Venue; readonly pool: string } | null`: from the stored plan of the position's last written order with status `landed` (buy, sell or close); null without one. A plan
without a known venue or an id-shaped pool: `bad-cell`.

**app/exit-pool.ts** (new; only app/approve-tx.ts, app/exit-step.ts and app/exit-loop.ts import it)

```ts
export interface ExitPoolRecord { readonly venue: Venue; readonly pool: string; readonly mint: string }
/** The pool of the position's newest landed order, with the position's own mint; null: no landed order. A position that is not there: row-missing. */
export function exitPoolRecord(r: Reader, positionId: string): ExitPoolRecord | null;
/** True for exactly the record's pool; for a pump-curve record also for the canonical PumpSwap pool of its mint, computed now. Nothing else; never throws for plain values. */
export function exitPoolAllowed(rec: ExitPoolRecord | null, pool: ApprovedPool): boolean;
```

`exitPoolAllowed`: the venue, the id and the quote mint (wSOL) must all match, exactly. A null record, a value that is no pool, a mint that is no address: false. A PumpSwap record never allows a curve.

**app/approve-tx.ts**

`ExitOrigin` replaces `ExitOrigin6d`: `{ kind: 'automatic', sellSimPassed: boolean } | { kind: 'owner', requestId: number }`. `readExit` copies it; another kind, or a request id that is not a whole number from 1: `bad-request`. T1, inside its transaction, in this order:
1. slot, position, its status and mode: as today;
2. `owner`: `requestCovers(tx, requestId, p.id)`; false: `requestOver(tx, requestId, p.id)` true: throw `owner-order-over`; else throw `owner-order-missing`;
3. `exitPoolAllowed(exitPoolRecord(tx, p.id), x.market.pool)`; false: throw `wrong-pool`;
4. the budget: the early stop (`left === 0n || stopped`) for `automatic` only;
5. the rest as today; risk gets `{ kind: 'owner' }` for an owner order.

2 and 3 are thrown before the position counts as read, so: not-run, nothing written, no exit number. The codes in the outcome are the faults' (`error:owner-order-missing`, `error:owner-order-over`, `error:wrong-pool`). Three new AppError codes: `owner-order-missing` and `wrong-pool` are a bug of this intent (an alert; five in ten minutes latch entries, as every bug does), `owner-order-over`
is told to no one: not to the fault sink, not to the exit watch. The caller's pool is copied field by field when the request is read, so the pool that is checked is the pool risk judges. A sale that is retried without its inputs keeps its origin and is checked again.

An owner order's failed fees are booked and counted against the day's budget as every sale's; the budget of a later automatic exit is smaller by them.

**app/exit-step.ts**

- `ExitSignal.origin: ExitOrigin`. `ExitStepDeps.pools: Pick<ReasonedPoolReader, 'readWhy'>`.
- In step 2's transaction also the pool record; not allowed: the not-run `wrong-pool` (new code) and the fault `wrong-pool`, before any read.
- `pool-read-failed` carries `why: PoolReadCode` (a reader that throws, or answers with neither a read nor a known code: `error`). No other not-run has the field.
- `BLOCKED` gains `slot-unknown`, `read-error` and `wrong-pool`. For the first two the position was not read: the watch gets the signal's position id when it has the grammar of one, else nothing.

**app/pool-reader.ts**: `ReasonedPoolReader extends PoolReader` with `readWhy(want, minSlot, priority): Promise<PoolReadWhy>`, `PoolReadWhy = { read, judged } | { code }`, frozen. `CountingPoolReader extends ReasonedPoolReader`. `read` is `readWhy` without the reason: one read, one count, the same state changes. Never throws.

**app/entry-step.ts**: `EntryStepDeps.observe: () => void`, required, called once, directly before `approveBuyTx`, with no wait between them. A throw: `step-error`, no buy. It is not called when the step ends earlier. (The run loop hands in the real one in 3k-7.)

**app/paper-step.ts**: the three trade alerts (`paper-buy`, `paper-sell`, `paper-close`) carry the position id as the first of `codes`.

**app/decisions.ts** `exitLines`: one more code, `origin:automatic` or `origin:owner`, after the urgency, in the approved and refused lines. The request's number is not in it.

**The tests' own worlds.** Many tests sell a position that was opened by plain SQL without a landed order. With 3 in T1 such a position has no pool and is refused. The worlds get a landed buy (its intent, decision, token, order and fill) in the pool they sell in. No check is made softer for a test.

**Tests to write first** (P: a planted bug goes there)
- T1 with an owner order, each alone: no row; a question; confirmed for another position; a kill's or an unpause's row; a /panic and a position opened one ms after `covers_to` (P); finished as done, superseded and gave-up (P: `owner-order-over`, no alert); not a whole number, 0, a text. Each: not-run, not one row written, the exit number the same.
- the budget: spent, and the 2-day stop: automatic not-run as before; owner approved (P); after an owner sale that failed the budget left is smaller (P); an owner order does not need the sell simulation, an automatic one does.
- the pool: a foreign pool on the same venue; the right id with the other venue; another quote mint; for a curve record the canonical pool (allowed), a non-canonical PumpSwap pool, the canonical pool of another mint; for a PumpSwap record the curve; no landed order; a newest landed order whose time is before the older one's (P205, P); a failed newer order in another pool does not
  count (P); T1 and the exit step each alone (P: one of the two removed).
- a request superseded while the step waits for its pool read: `owner-order-over`, no alert, no number (P).
- the exit step: `why` for each of the 17 codes; the watch for each of the ten codes that count, and for the three that do not; a hostile reader; five `slot-unknown` in a row raise `exit-blocked` (P).
- the pool reader: `read` and `readWhy` give the same for all 17 codes and for a good read, one count each; `judged` true and false; frozen.
- the entry step: the order observe, then T1, in one tick (P); a throw; not called on each earlier end; a halt that observe sets refuses the buy (P).
- the paper step's three alerts; the lines' origin.
- architecture: who may import app/exit-pool.ts and storage/repo-requests.ts; canaries.
- property: random origins, requests, pools and budgets against a small model: an owner approval exists only for a confirmed, unfinished request that covers the position; every approved exit is in the record's pool or the canonical one; a not-run changes no row.

**As built (2026-12-23).** Everything above, with these additions and corrections:

- **Both proofs ask for the position.** `requestOver` takes the position too: a /sell of another coin, a used kill or an unpause never was an order for this position, so it is `owner-order-missing` (a bug), not `owner-order-over`.
- **The caller's pool is copied**, in T1 when the request is read and in the exit step at its start: the pool that is checked is the pool that is read, judged and sold in.
- **A live position is refused first**, as before this step: recorded, its number used, before the order and the pool are asked.
- **A reader that answers without a read** (none, null) is `pool-read-failed` with `why: 'error'`; a read of another coin or pool stays `wrong-read`.
- The 17 reasons are written out in app/exit-step.ts (its import rule allows no run-time import of the pool reader); a type and a test hold the two lists together.
- An order that ended (`owner-order-over`) is told to neither the fault sink nor the exit watch: asked for a dozen times it raises no `exit-blocked` and latches nothing.
- Readings R560 to R570 (heads of the test files).

**Accepted, for R6 to judge**: five `owner-order-missing` or `wrong-pool` in ten minutes latch new entries, as every bug of ours does (exits go on). On a refusal line with very many problems the `origin:` code can fall off the end, as any late code can.
`observe` is typed `() => void`: a promise it returned would not be waited for; the run loop that hands it in is ours (3k-7).

Tests: exit-pool, the exit-origin property and additions in ten files, all by the test author but four (the ended order asked for a dozen times, requestOver per position, two sells with the clock set back between them, the import rule of app/exit-pool.ts). The author's report corrected this section in five places before the join; the joined run found four more gaps in the code, fixed.
Planted bugs: 76 on the author's trial version, 49 on the real code, all caught (one only after a new test: the newest by time). C40, C41, C47, C53, C54, C73 and C122: this step's part is done, the rest is 3k-5 to 3k-7's.

### 24.21 Review R6 (2026-12-23): what it changes

Both reviewers approved 3k-1 to 3k-3 (9c6a8ba) with findings; none stops 3k-4. All items "Accepted, for R6 to judge" of s.24.19 and s.24.20 are accepted by both, and C142 to C145 as worded. Built in the fix round:

- **The newest order wins (risk F1).** /pause, /kill and /panic close an open "End the pause?" question in the pause's own transaction, also when buying is paused already and when there is nothing to sell. Before, the old button could free buying within its 60 s although a newer stop was sent.
  If closing it fails, the pause is not stored: the latch and the fatal alert, as for any failed pause.
- **A tap costs the same however many requests are kept (security F1).** A nonce is compared with the newest 200 rows only; a button of an older question names nothing. A question nobody confirmed is deleted after one day, a confirmed request after 30 days as before.
- Accepted in writing: each confirmed /kill adds an audit row and checks the chain again, also when KILL was set already. It takes the owner's own two presses each time.

**Decided for the later steps**

- **P208, `gave-up` is per position (3k-5, 3k-7).** A /panic covers several positions. Ten failed orders of one must neither stop the sales of the others nor leave that one without a bound. Whether a position gave up is computed from its stored orders. The request ends when every covered position is closed or gave up: `gave-up` when at least one did, else `done`.
  The message names each position that gave up, and says that its automatic sales may be off until the next Athens day and that /sell works at once.
- **P209, T1 counts the ten orders itself (3k-5).** An owner's order skips the budget, the 2-day stop and the sell simulation, so this count alone bounds its fees. In its own transaction T1 counts the position's settled exit orders since the request was confirmed and after its last landing, by the order of the rows, never by time. At ten: not-run, a code of its own, no exit number.
  It is a new, stricter limit. Where its number lives is decided in 3k-5: config/caps.ts only with the owner's OK.
- **P196, corrected.** A gap clears the pool's 60 s high of every position: on Linux the monotonic clock stands still in a sleep, and an old high could start an emergency sale. The 60 s grace of rule 5 needs a gap of over 30 s, not 5 s, so that one long wait for the database does not grant it. Still once in 10 minutes. (3k-4 and 3k-5.)

**New conditions**

| # | Condition | Due |
|---|---|---|
| C146 | a superseded question's unsent reply is dropped or skipped, so the live buttons are shown in time; no stop is ever limited; `pruneRequests` is called once a day; `observe` handed to the entry step is proven synchronous; /help says "No answer means it was NOT done: send it again, or type fomo kill at the PC", and an unknown command that looks like a stop adds "Nothing was stopped"; /status names covered positions that gave up; the alerts for 401 and 409 name `fomo kill` | 3k-7 |
| C147 | `reset-halt` without `--clear-kill` never touches the KILL file; a file that is there counts and is shown as KILL, also when the database has none; with the flag only the file seen at the question goes (same identity and time), a newer one stays and the command says so | 3k-8 |
| C148 | the lock: `fomo setup` takes it too; it sits in the resolved path of the database's folder; the boot may `lstat` it, never open it; its device and inode are compared once a minute, a difference stops the bot (by Phase 7 at the latest; pc-check first shows whether Windows lets the held file go). The token: `Clear-Host` after it is typed, no transcript, no picture of that window; a wrong token, a failed request and an uncaught error print fixed codes only. The runbook: other programs of the same Windows user can read the data folder, and the token while the bot runs; a token that was ever shown: /revoke in BotFather; no answer to a stop means it was NOT done. One bot per wallet: Phase 8 | 3k-8 |
| C149 | s.24.12 grows, before `fomo setup` runs on the owner's PC: reads as well as writes of any path with `fomo-bot/data` are refused (Read, Grep, Glob, shell), with a settings rule for the AppData folder; start.ts and setup.ts only when the command itself names a temp folder; no command of Claude's sets `FOMO_BOT_TOKEN`; A4 also matches `.\fomo.cmd`, a full path, `cmd /c fomo` and both slash forms. Each new rule has a test both ways. With the owner's approval prompt | 3k-9 |

### 24.22 Step 3k-4 in detail: the rules and the marks (C1, C2, C54 in part, C81)

Written 2026-12-23 against f44862d, UNREVIEWED until R7. Two new files. `exits/universal.ts` says whether a position must be sold, and how urgently: pure arithmetic. `app/marks.ts` turns one pool read into a mark (what the position would bring now), keeps the last
mark and the last minute of the pool's SOL per position, and says what is known now. Neither reads the chain, starts a timer, writes, alerts or sends an order: the exit loop (3k-5) does. No limit moves: 35%, 10% and 30 minutes come from the settings, 60 s from `HARD_CAPS`.

**What exists and is reused.** `portfolio/equity.ts`: the type `Mark` and the only freshness rule for equity (30 s, 5 min); not touched but for one comment. `execution/paper-model.ts`: `checkedRead`, `exactOut`, `PAPER_RULES.slotMs`. `app/caps.ts`: the cost of one exit attempt.
No migration has a table for marks (ARCHITECTURE's `marks` row is later work): they live in memory, and a restart begins without any.

**Decided, and changed against s.24.4 and s.24.8**

- **P210, no fee is taken off twice.** `exactOut` already gives the SOL after the venue fee. The mark is `exactOut` less one exit attempt at the hard fees, 125,000 lamports (`EXIT_ATTEMPT`, the number behind the fee budget), never below 0. The competition share is not in it: RISK_POLICY s.4 names the venue and network fees only.
- **P211, the position and our overlay are read after the pool read, together.** The mark is of the tokens held then. So s.24.8's comparison "still the same number of tokens" is not needed: tokens and overlay always fit each other. A position no longer `open`, or without tokens: `position-moved`.
- **P212, one place says what counts.** `view()` becomes `facts()`: it gives the value only while the mark is of the tokens held, not in the future and at most 60 s old **on both clocks**. An older one is unknown. Otherwise a profit from before a sleep could keep a position.
- **P213, a mark is as old as its slot, on the monotonic clock too.** s.24.4's `goodMono` was the receipt. It is now the receipt less the age by slots, so a node that lags cannot hold off rule 5.
- **P214, a read without a quote still shows the pool's SOL.** When the liquidity is pulled, a full sale often has no quote (`bad-reserves`), and s.24.4 would have dropped the read: rule 3 would miss its own case. The SOL of every judged read counts, with or without a mark.
- **P215 (R), a drop that was seen is kept.** The window slides: 60 s after a 40% drop the new level is the high, and a sale that failed meanwhile would never be asked for again. So the high that showed the drop stays until the SOL is back at 70% of it or more, the pool is another one, or a gap.
- **P216, the high belongs to one pool.** After a move from the curve to its pool the samples begin again.
- **P217, the holding time is the longer of two**: the wall clock since `openedAt`, and the monotonic time since the loop first saw the position. A wall clock that steps back an hour cannot put off the time stop.
- **P218, unknown value.** Rule 4 does not fire (unknown is no loss), rule 6 does (unknown is no gain), rule 5 does after 60 s. After a start or a gap rule 6 alone could sell a winner before its first price: s.24.8's 10 s without a first order covers the start, and must cover a gap too (C152).
- **P219 (R), after a graced gap the marks are dropped too**, not only the highs. On Windows both clocks count the sleep: after more than 5 minutes every mark would be worth 0 for the stops, and the daily stop or the peak halt could trip on waking with no loss at all.
  RISK_POLICY s.4 already treats a restart so: no mark is unknown, never 0. Entries stay blocked meanwhile, because equity is unknown.

**A gap (P196 as corrected in s.24.21): who holds what**

| Part | Held by |
|---|---|
| seeing the gap on either clock, its length, "once in 10 minutes" | the loop |
| every gap over 5 s: all samples and kept highs of every position are cleared | the book: `gap(false)` |
| a gap over 30 s that gets the grace: the same, and every mark is dropped | the book: `gap(true)` |
| the 60 s grace of rule 5: `since` is set to the gap's end, for every position | the loop, handed to `facts` |
| `firstSeen` (P217) never moves | the loop |

#### exits/universal.ts (new, pure)

Imports at run time: `config/caps.ts` and `core/time.ts` only (s.24.4's "nothing but core/" is corrected, so that neither 60 s nor what a timestamp is stands written twice). Types: `PlanUrgency` of risk/plan.ts, `Tunables`.

```ts
export const EXIT_RULES = Object.freeze({ liquidityDropBps: 3_000 }); // ARCHITECTURE s.12: "reserves down over 30% in 1 min"
export interface HeldFacts {
  readonly status: 'open' | 'exiting';
  readonly costBasis: bigint;
  readonly openedAt: number;
  /** The guarded clock; null: it gave no time. */
  readonly now: number | null;
  /** Monotonic ms since the loop first saw the position (P217). */
  readonly watchedMs: number;
  readonly value: bigint | null;       // null: unknown
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null;
  readonly reserveHigh60s: bigint | null;
  readonly owner: { readonly kind: 'panic' | 'sell'; readonly requestId: number } | null;
}
export type ExitReason = 'owner-panic' | 'owner-sell' | 'close-rest' | 'liquidity-drop' | 'hard-stop' | 'marks-stale' | 'time-stop';
export interface ExitCall { readonly urgency: PlanUrgency; readonly reason: ExitReason }
export type ExitSettings = Pick<Tunables['exits'], 'hardStopBps' | 'timeStopMin' | 'timeStopMinGainBps'>;
/** now x 10,000 < high x 7,000; false when either is null or no bigint from 0. */
export function liquidityDropped(now: bigint | null, high: bigint | null): boolean;
export function exitCall(f: HeldFacts, t: ExitSettings): ExitCall | null;
```

The first rule that matches wins; every answer is one of seven frozen constants.

| # | Rule | Exactly | Answer |
|---|---|---|---|
| 1 | the owner | `owner.kind` is 'panic'; is 'sell'. Before anything else is looked at | emergency `owner-panic`; protective `owner-sell` |
| 2 | the rest | status 'exiting' | normal `close-rest` |
| 3 | liquidity | `liquidityDropped(reserveNow, reserveHigh60s)` | emergency `liquidity-drop` |
| 4 | hard stop | value known and `value x 10,000 <= costBasis x (10,000 - hardStopBps)` | protective `hard-stop` |
| 5 | no mark | `unmarkedMs > HARD_CAPS.markProtectiveMs` (60,000) | protective `marks-stale` |
| 6 | time stop | held >= `timeStopMin x 60,000`, and value unknown or `value x 10,000 < costBasis x (10,000 + timeStopMinGainBps)` | normal `time-stop` |

- `held` = the larger of `now - openedAt` and `watchedMs`; one that cannot be read (now null or no timestamp, a number not finite or below 0) is left out; both unreadable: rule 6's time counts as reached.
- **It never throws for an object with these fields, whatever they hold.** What is malformed never counts as a gain: a value or cost basis that is no bigint from 0 makes the value unknown (so rule 4 is quiet and rule 6 sells at its time); `unmarkedMs` not finite or below 0 counts as over 60 s;
  a setting that is no whole number inside `TUNABLE_BOUNDS.exits` is taken as the bound that sells first (hard stop 1,000 bps, 5 minutes, gain 2,000 bps). A setting inside the bounds is used as it is. An owner of another kind is no owner. A status other than 'exiting' is judged as 'open'.
- The cost basis holds the locked rent and the fees of failed orders, the value does not: the stop comes a little before the price itself fell 35%, and nearer with each failed order. That is limit 25's "from cost basis".

#### app/marks.ts (new)

Imports at run time: `execution/paper-model.ts` (checkedRead, exactOut, PAPER_RULES), `exits/universal.ts` (liquidityDropped), `config/caps.ts`, `core/time.ts`, `core/units.ts`, `app/caps.ts` (EXIT_ATTEMPT). No storage, no pool reader, no clock: handed in or types.

```ts
export type NoMark = PoolReadCode | 'unjudged' | 'wrong-read' | 'bad-read' | 'slot-unknown' | 'ahead' | 'no-time'
  | 'position-error' | 'position-moved' | 'cannot-sell' | 'overlay-error' | 'no-quote';
export const NO_MARK_CODES: readonly NoMark[];   // every code once, from a Record<NoMark, true>
export interface ReserveSeen { readonly pool: string; readonly quoteReserve: bigint; readonly seenMono: number }
export type MarkResult =
  | { readonly kind: 'mark'; readonly mark: Mark; readonly reserve: ReserveSeen; readonly mono: number }
  | { readonly kind: 'none'; readonly code: NoMark; readonly reserve: ReserveSeen | null; readonly mono: number | null };
/** BORDER: the loop makes it once. */
export interface MarkSource {
  readonly slots: SlotSource; readonly clock: Clock; readonly mono: MonoClock;
  readonly position: (id: string) => Pick<StoredPosition, 'status' | 'tokenUnits'>;   // readPosition on the engine's db
  readonly overlays: OverlaySource;                                                   // exit-step.ts's
}
export interface MarkWant { readonly positionId: string; readonly target: ReadTarget; /** false: the held probe said honeypot. */ readonly sells: boolean }
/** Called once, in the same turn the read came back. Synchronous; never throws. */
export function markOf(s: MarkSource, w: MarkWant, r: PoolReadWhy): MarkResult;

export const MARK_RULES = Object.freeze({ windowMs: 60_000 }); // the "1 min" of ARCHITECTURE s.12
export interface MarkFacts {
  readonly value: bigint | null;
  /** The mark's `at` while its value counts, else null: the loop's `inputsAsOf` (C46). */
  readonly markAt: number | null;
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null; readonly reserveHigh60s: bigint | null;
  readonly lastNone: NoMark | null;    // null after a mark, and before any result
}
export interface MarkBook extends MarkReader {
  took(positionId: string, r: MarkResult): void;
  /** `since`: the monotonic time the loop first saw the position, or the end of the last graced gap. */
  facts(positionId: string, at: { readonly tokenUnits: bigint; readonly now: number | null; readonly mono: number; readonly since: number }): MarkFacts;
  gap(marksToo: boolean): void;
  keep(positionIds: ReadonlySet<string>): void;                                       // forgets every other position
  counts(): { readonly marks: number; readonly none: Readonly<Record<NoMark, number>> }; // C141
}
export function createMarkBook(): MarkBook;
```

**markOf, in this order.** The first that fails gives its code. Steps 1 to 5: `reserve` null; from step 6 on the reserve is always handed on.

1. `r` has a code: that code; one that is not the pool reader's own, or an `r` that is no object: `error`. 2. `judged` is not true: `unjudged` (C2, C81). 3. `checkedRead(r.read, w.target)`: `wrong-read` or `bad-read`; then a curve that is complete: `curve-complete` (as built: without its reserve).
4. The feed's slot now: null, no bigint or a throw: `slot-unknown`; below the read's context slot: `ahead`.
5. The two clocks, each read once: `now` a timestamp (core/time.ts), `mono` finite, neither throws; else `no-time`. Then `age = (feed slot - context slot) x PAPER_RULES.slotMs` (400), worked out as a bigint; `at = max(0, now - age)`; `seenMono = mono - age`. The receipt is never the mark's time.
6. The reserve: `{ pool: target.pool, quoteReserve: read.quoteReserve, seenMono }`, the chain's own number, without our overlay.
7. The position: a throw: `position-error`; not `open`, or no tokens: `position-moved`.
8. `sells` is not true: `cannot-sell`.
9. The overlay of the position in the read's pool, then `exactOut('sell', tokenUnits, read, overlay)`: a throw of either: `overlay-error`; an answer that is no amount: `no-quote`.
10. The mark, frozen: value `lamports(out > EXIT_ATTEMPT ? out - EXIT_ATTEMPT : 0n)`, `tokenUnits`, `at`.

`mono` in a 'none' is null when the monotonic clock was not read or gave nothing. Nothing is reported to the fault sink here: a mark is tried every 5 s, and five faults in ten minutes would latch entries for a cause that the exit step reports itself. The reasons are counted.
A value of 0 is known, not unknown: rule 4 fires on it.

**The book.** Per position: the last mark with its `seenMono`, `lastNone`, the samples of one pool, the kept high.

- `took` with a mark replaces the mark, also when the new one's time is earlier (the newest answer counts), and clears `lastNone`. A 'none' sets `lastNone` and leaves the mark as it is.
- `took` with a reserve: (a) another pool than the samples': samples and kept high cleared; (b) samples with `seenMono < mono - 60,000` dropped, the new one added; (c) high = the largest sample or the kept high, whichever is more; (d) `liquidityDropped(this reserve, high)`: the high is kept; else none is kept (P215).
- `facts`: `reserveNow` = the newest sample taken, null when its `seenMono < mono - 60,000`; `reserveHigh60s` = the largest sample still inside the 60 s or the kept high, null whenever `reserveNow` is null.
  `value`: P212: `tokenUnits` equal, `now` a timestamp, `at <= now`, `now - at <= 60,000` and `mono - seenMono <= 60,000`; else null. `unmarkedMs` = `max(0, mono - max(since, seenMono of the last mark))`; without a mark `max(0, mono - since)`; a `mono` or `since` that is not finite: `Infinity`, and value and reserves null. An unknown position: no mark, no sample.
- `marks()` is a new Map each time, of the last marks, old ones too: equity.ts judges their age. So a dead feed still goes to 0 for the stops after 5 minutes, and a coin that cannot be sold too. **After a restart, or `gap(true)`, a coin that never gets a mark is unknown for the stops, not 0**; entries are blocked either way.
- `gap(false)`: samples and kept highs of all positions. `gap(true)`: marks too. `lastNone` and the counts stay. The book throws for nothing its own types allow.

| What goes wrong | What it causes | Why it is acceptable |
|---|---|---|
| one read with far too much SOL in the pool, then true ones | an emergency sale (P187) | too early; at the price of the step's own fresh read, within 10% |
| one read with far too little | the same, or a hard stop | the same |
| a value far too high | hides rule 4 and rule 6 until the next mark, 5 s; equity too high for as long | sizing uses the lower of the day's start and now; a server that keeps lying is C15 |
| a node that lags N slots | the mark is N x 400 ms old; over 150 slots the client refuses | slots measured 217 to 250 ms, so 400 makes marks older than they are: too early |
| the wall clock jumps ahead | marks look old until the next one: value unknown | the loop sees a gap; 10 s without orders (C152) |
| the wall clock steps back | marks are in the future: unknown until the next one | the next mark has the new time; P217 keeps the time stop |
| no clock, no slot, no overlay | no mark; rule 5 after 60 s | the sale itself needs the slot and the clock too; the loop's alerts say so |

#### Other files

- `app/caps.ts`: `EXIT_ATTEMPT` is exported (125,000; same value, same name; R571: no other use changes).
- `portfolio/equity.ts`, comments only: a mark's `at` is "the time of the chain state it was priced on (its slot's age taken off the receipt)", no longer "when it was received"; the contract in the head the same.
- tests/architecture: RESTRICTED_FILES `exits/universal.ts`: app/exit-loop.ts and app/marks.ts; `app/marks.ts`: app/exit-loop.ts and cli/start.ts, by name (types free). RUNTIME_IMPORTS_ONLY for both files: the lists above.
  Canaries: each importer passes; app/engine.ts, app/exit-step.ts, cli/setup.ts and a look-alike `app/Exit-loop.ts` are refused; a re-export is refused; marks.ts importing storage/repo-book.ts, app/pool-reader.ts, app/exit-step.ts or core/clock.ts at run time is refused, as a type it passes; universal.ts importing app/caps.ts or risk/plan.ts at run time is refused.

#### Tests to write first (P: a planted bug goes there)

Fakes: a `SlotSource` with a slot that can be set, null or throwing; the guarded clock from `createTimeGuard` over a settable wall and monotonic clock (or the tests' own cast), each able to throw or give NaN; `position` and `overlays` as functions that return or throw; pool reads by hand, a curve and a PumpSwap pool, as `{ read, judged }`.
No database is needed, but for one agreement test.

- **Each rule at its edge**, all else quiet (settings 3,500, 30, 1,000):
  cost 40,000,000: value 26,000,000 sells, 26,000,001 does not (P: `<` for `<=`); cost 40,000,001: the same two values, the same answers (P: a division that rounds); high 100 SOL: 70 SOL no, one lamport less yes (P: `<=`); unmarked 60,000 no, 60,001 yes (P);
  held 1,799,999 no, 1,800,000 yes (P); value 43,999,999 at 30 minutes sells, 44,000,000 does not (P). The liquidity edge with 7 and 10, and with 2^64 - 1 (P: a Number).
- **The order**: for every pair of rules that can hold together, the earlier one answers (P: each neighbour swapped); /panic and /sell on an `exiting` position, and with every other fact malformed.
- **Unknown value** with each rule: rule 4 quiet, rule 6 sells, rule 5 by its time; a value of 0 is known: hard stop (P: null read as 0; null read as profit; 0 read as unknown). A high of 0 or null, a reserve of 0 under a high (emergency).
- **Holding time**: the wall clock an hour back with 30 minutes watched sells (P); now null; `openedAt` in the future; both unreadable. **Malformed**: each field and each setting, one at a time: no throw, and exactly the fallback written above (value and cost basis: as unknown; `unmarkedMs`: over 60 s; a setting: the bound named; a reserve: no drop).
- **markOf**: each code alone, and the order of the steps by two faults at once (P); judged false, missing and 'true' as text (P); feed one below the context slot, equal, ten above: `at` = now - 4,000 and `seenMono` = mono - 4,000 (P: the receipt; the slots read before the feed moved; 400 as another number); each clock throwing, NaN, a fraction, after 2200;
  a position sold, closing or throwing; 'none' from step 7 on carries the reserve, before it does not (P); a finished curve, with its reserves or without: `curve-complete`, not `no-quote`, and never a reserve (P); a part-sold position is quoted for what is left, with the overlay (P: without the overlay; with the tokens from before the read);
  out one below, at and one above 125,000 gives 0, 0 and 1 (P: the fee twice, the venue fee twice, a negative value).
- **Agreement**: for random reads, holdings and overlays the mark's value + 125,000 is the `quotedOut` the exit step puts in its request on the same read, whenever that is over 125,000. Through `valueEquity` the mark is fresh at 30,000 ms and not at 30,001 of `now - at`.
- **The book**: value at 60,000 ms and 60,001 on each clock alone (P: one clock only); other tokens (P); one ms in the future (P); a later 'none' keeps the mark; a newer mark with an earlier time replaces it; `since` later and earlier than the mark (P); a mark 50 s old at its receipt: rule 5 fires 10,001 ms later (P: the receipt).
  Samples at 60,000 and 60,001 ms (P); a drop seen, then 90 s of the low level with no sale: still dropped (P); back at exactly 70%: over, one lamport below: not; another pool: no drop from the old one (P); `gap(false)` clears highs, kept ones too, and keeps marks (P); `gap(true)` clears both (P), and `valueEquity` then gives null for the stops, not 0;
  two positions never mix (P); `keep`; a Map from `marks()` that is changed changes nothing.
- **Properties**: more loss, a lower reserve, more unmarked time or more holding time, one alone, never gives a less urgent answer (emergency over protective over normal over none), for known values. Over random runs of results, silences and gaps against a model that keeps every sample:
  a value is never given for a mark over 60 s old, of other tokens or from the future; and from the 60,001st ms after `since` without a new mark there is always an answer.
- Architecture: the rules above with their canaries.

#### Needs from, offers to

**The loop (3k-5) must**: call `markOf` in the turn the read comes back, then `took`; ask for `facts` and `exitCall` with tokens, status and cost basis from one read transaction, and one reading of each clock; hand `since` and `firstSeen` as in the gap table; call `keep` with the open positions each step; use `markAt ?? now` as `inputsAsOf`;
on `lastNone` = `curve-complete` ask for the canonical pool (also when the curve still has its reserves: until the move that pool is `missing`, and nothing can be sold). It takes no mark of an `exiting` position. A value of 0 with a quote of 0 is refused by risk (`worthless-exit`) and uses up an exit number each time: its 60 s wait counts there.

**Offers**: `createMarkBook()` needs nothing, so cli/start.ts makes it before the engine and hands it in as `marks`. The held probe (3k-6) reaches the marks only through `sells`.

**New conditions**

| # | Condition | Due |
|---|---|---|
| C150 | before the first part sale: right after it the old mark is of other tokens, so the value is unknown, and rule 6 would sell the rest of a position over 30 minutes old at once. Decide what the loop does until the next mark | Phase 4, with C134 and C142 |
| C151 | the run loop makes no equity observation after a gap before the exit loop has called `gap`; test: both clocks 6 minutes ahead, a position open, whichever loop wakes first: no stop trips | 3k-5, 3k-7 |
| C152 | after a gap over 30 s with the grace, no automatic order for 10 s, as after a start; the owner's order goes | 3k-5 |
| C153 | the 30% in 1 minute stands in ARCHITECTURE s.12 only. It gets a row in RISK_POLICY s.3; before the repository could be public, RISK_POLICY s.12's rule for emergency values applies to it | documents: with this step; the rest before Phase 8 |

**For the reviewers**: P215 (one false high keeps asking for a sale until it is sold); P219 (after a graced gap a dead feed is unknown for the stops, not 0; at most once in 10 minutes); P214; P218 with C152; the fallbacks for malformed facts.

**For the owner, no decision needed**: the bot may sell a good position too early when the data server gives one wrong answer or the pool swings by more than 30% in a minute. The other way round it could miss a real collapse.

**Not verified**: whether slots can be slower than 400 ms for long (then marks look younger than they are); how often a normal small curve moves 30% in a minute (C141 will show it); how both clocks behave in a Windows sleep (U52). Nothing here was run: this is a design.

**As built (2026-12-23).** Everything above, with these additions and corrections:

- **The SOL of a finished curve never counts.** Found by the test author: it leaves for the new pool, and step 9 handed it on, so rule 3 could have called a move an emergency. `markOf` now says `curve-complete` right after the read's own check, without a reserve. The pool reader answers the same for most of these reads already.
  Whether the chain shows such a curve with its SOL gone and its virtual reserves still there was not checked: the code no longer depends on it.
- `exits/universal.ts` may import `core/time.ts` too: else the year-2200 limit of a timestamp stood in two places.
- An answer that has a `code` at all, also an empty one, or one of this file's own codes, is `error`: only the reader's 17 are its reasons.
- Without a mark `unmarkedMs` is never below 0.
- The cost 40,000,001 cannot show a cost side that is rounded down (the answers are the same); the time stop has the case that does: 44,000,001 sells, 44,000,002 does not.
- `unmarkedMs` goes by the last mark also when that mark no longer counts (other tokens, a time in the future): the read was good, its value is what is unknown. `keep` forgets a position's `lastNone`, never the counts.
- C153's first half is done: RISK_POLICY s.3, row 31.
- Readings R571 to R587 (heads of the test files).

**For later**: research/ may not import `exits/universal.ts` under the by-name rule. The first backtest that shares these rules (CLAUDE.md: the same strategy and risk code) adds itself to the list, with its canary.

**For R7, besides the list above**: the finished curve without its reserve. A position there is unmarked, so rule 5 asks for its sale after 60 s, and none can happen before the coin's new pool is there (3k-5 looks for it).

Tests, all by the test author from this section alone: universal (33) and marks (57), their properties (4 and 2, one against the exit step itself), 4 canaries. Changed at the join: the finished curve's cases, the import list. Planted bugs: 65 on the author's trial version, 64 of 64 on the real code.
C1, C2, C54 and C81: the marks' part is done, asking for them in time is 3k-5's.

### 24.23 Step 3k-5 in detail: the exit loop (C40, C41, C46, C54, C73, C122, C144, C151 in part, C152)

Written 2026-12-24 against 1fc4e63, UNREVIEWED until R7. This step adds `app/exit-loop.ts`, the only thing that sells. Once a second it looks at every open position, asks the rules of `exits/universal.ts`, and starts a sale when one says so; every 5 seconds it asks for a new price.
It carries out /panic and /sell, also after a restart, and ends them. T1 gets one more check: an owner's order stops after ten failed orders. /status shows an order that still runs. It does not start the loop (3k-8), build the held probe (3k-6) or observe the equity (3k-7). No limit is loosened.

#### Decided, and changed against s.24.4, s.24.8 and s.24.21

- **P220, one step, no waiting, no transaction for reading.** The step is synchronous. Reads, orders and probes are started and never awaited. It reads through `engine.db` directly, without `transaction`: every transaction of ours is BEGIN IMMEDIATE and can block for 5 s when another program holds the file; plain reads in WAL mode do not wait.
  The reads of one step still agree: nothing of ours runs between them, and by the run lock only this process writes positions, orders and requests.
- **P221, a database that is locked holds up everything, for at most 5 s a write.** SQLite is synchronous here, so no design of the loop changes that. What it can do is ask seldom: `read-error` waits 15 s, not s.24.8's 2 s, because the exit step's own read is such a transaction.
- **P222 (R), T1 stamps the order, and counts by the stamp.** P209 wants "since the request was confirmed" by the order of the rows, but a request and an order share no row order; only their times could be compared. So T1 itself adds `ownerRequest: <id>` to the inputs of an owner's exit intent, after the proof, also in the retry without inputs. The count is: the position's
  settled orders with this stamp, newest exit number first, until one that landed. No time, no rowid (a VACUUM may renumber those). An automatic order that was running when the button was pressed does not count: at most one, and it was paid from the budget.
- **P223 (R), the number ten.** It is a hard limit of kind H, so it belongs in config/caps.ts. **The owner said yes (D26, 2026-12-24); it stands there.** The exact line, after `exitAttemptsPerWindow: 3,`:
  `  ownerExitOrders: 10, // a /panic or /sell: settled orders of one position without a landing, then it gives up`
  Without the OK: app/caps.ts has `export const OWNER_EXIT_ORDERS = 10;`. With it the same line reads `= HARD_CAPS.ownerExitOrders;`. Everything else takes it from app/caps.ts, so the code behaves the same either way and does not wait for the answer.
- **P224, one place ends a request: this loop.** s.24.9 gives the run loop a job "owner requests"; it is dropped. Two parts that end the same row would need the same count twice.
- **P225, the gap is looked for by `look()`**, called first in every step and by the run loop directly before each equity observation. Whoever wakes first clears the book before anyone values with it (C151).
- **P226 (R), the move to the new pool can go back.** `curve-complete` makes the loop ask the canonical pool. `missing` from that pool makes it ask the curve again. So one wrong `curve-complete` cannot leave a position with a pool that never comes. Nothing of it is stored.
- **P227, an exit try takes the turn of a mark read.** Four positions failing every 2 s with marks beside them would ask 28 times in 10 s, of 20 allowed: P0 would deny its own exits. So after a try starts, the next mark read of that position comes 5 s later at the earliest, and from the fourth quick failure in a row the wait is 5 s. Most: 16 in 10 s.
- **P228, a sale for nothing.** `worthless-exit` waits 60 s the first time and 5 minutes from the second in a row (RISK_POLICY s.3a's 5 minutes). Every refusal uses up an exit number and sends an alert. A mark above 0 ends the long wait. An owner's order is not bound by that rule and goes.
- **P229, `inputsAsOf`.** The mark's time only for rules that used the mark: `liquidity-drop`, `hard-stop`, `time-stop` (`markAt ?? now`). For `owner-panic`, `owner-sell`, `close-rest` and `marks-stale`: now. The paper model takes the age of the inputs off the order's window: with a 55 s old mark a /panic would lose its second and third attempt.
- **P230, the paper step is called for every answer of T1**, not only for an approval (s.24.8's diagram): it writes T1's lines. Its own first check ends there for a refusal.
- **P231, the memory of the held probe is the loop's**; the probe itself is a function handed in (3k-6). One at a time; an answer after 60 s is dropped, so a probe that hangs cannot stop the next one.
- **P232, an order left behind is settled in minutes, not at the next round.** The reconciler takes an order after 120 s but runs every 5 minutes, so a position could stand unsellable for 7. `needsReconcile()` tells the run loop.
- **P233, the first ten seconds.** After `start()` and after a graced gap no automatic order goes for 10 s (C152). An owner's order goes at once, but in the 10 s after a start not while the slot is unknown: five quick failures would raise `exit-blocked` at every start.
- **C159 (R), a read is judged by the slot after it, not before it.** Found while this was designed. exit-step.ts and entry-step.ts read the feed's slot, then wait for the pool, then call a read with a higher slot `stale-read`. A confirmed read is one or two slots behind, so a quick one passes; one that takes over about half a second does not, although it is the freshest there is.
  With a slow server the bot would not sell just when it must. Both steps now read the feed's slot again after the wait and judge the read's age by that one, both edges as before: above it, or more than the window below it, is `stale-read`; no slot then is `slot-unknown`. The slot asked for as the lowest stays the one from before.
- **P234, the cut.** Two parts, tests first in each. **3k-5a**: the count in T1, app/caps.ts, repo-orders, /status, loops.ts, C159. (The alert texts moved to 3k-5b, whose loop raises them.) **3k-5b**: app/exit-loop.ts with its rules. 5a stands alone and is safe without 5b: no owner's sale can start before it.

#### The step, in order

1. `mono` is read: not finite or a throw, the step throws (nothing can be timed). `now` is read: a throw gives null.
2. `look()`.
3. The world, plain reads: `readActivePositions` (paper only; a live one is left alone, C145), `readActiveConfig(...).tunables.exits`, `activeOrders`, and for each order and position `requestCovers` and `ownerTriesOf`. A throw here ends the step.
4. New positions get their memory (`firstSeen` = `since` = mono). Those gone lose it; `marks.keep`.
5. Orders that gave up are told, requests that are over are ended (below).
6. The sales. `open` and `exiting` positions, in this order: covered by a /panic, by a /sell, then by urgency, then by id. Each in its own try.
7. The mark reads that are due (`open` only), each in its own try. 8. The probe, if one is due. 9. The blind alerts and the counts.

A throw in one position's try: `faults.report('t1-exit', classify(e))`, that position waits 15 s, the others go on, and the step counts as failed. Five failed steps in a row: `exit-loop-failed` and `latch.set('bug')`. The loop itself never ends by a throw.

| What hangs or fails | Holds up | For how long |
|---|---|---|
| a pool read (mark or sale) | that position's reads, or its sale | 6 s: the reader's own bound |
| an order's run | that position's next order; its marks go on | three attempts and T3's retries, about a minute; the run loop names it after 5 minutes |
| a write on a locked file (T1, T2, T3, ending a request) | the whole process | 5 s each; then `busy`: that position waits 15 s, T3 has its own retries |
| the held probe, the 2x shadow, Telegram | nothing | - |

#### Files

**storage/repo-orders.ts** gains
```ts
/** Settled exit orders of this position that T1 stamped with this request, newest first by exit number, until one that landed. */
export function ownerTriesOf(r: Reader, positionId: string, requestId: number): number;
```
Orders joined to their intents, kinds `sell` and `close-account`, `ORDER BY i.exit_seq DESC`; `approved` and `submitted` are passed over; `failed` and `expired` count when `inputs_json` has `ownerRequest` equal to the number.
A restart's worst case is stored as `failed`, so it counts. Inputs that are no object: `bad-cell`. No stamp: not counted. The number is checked as in repo-requests.ts (`bad-param`).

**app/caps.ts**: `OWNER_EXIT_ORDERS` (P223).

**app/faults.ts**: the AppError code `owner-order-spent` (intent, no bug, no warning).

**app/approve-tx.ts**, in T1 after `requestCovers` and before the pool: for an owner's order `ownerTriesOf(tx, p.id, requestId) >= OWNER_EXIT_ORDERS` throws `owner-order-spent`. It is treated exactly as `owner-order-over`: not-run `error:owner-order-spent`, nothing written, no exit number, no fault, no exit watch.
The intent's inputs: `origin.kind === 'owner' ? { ...x.inputs, ownerRequest: origin.requestId } : x.inputs`; a caller's own `ownerRequest` is overwritten, and one in an automatic exit makes it `bad-request` (P: else a bug in the loop could use up the owner's tries). A refusal recorded after a throw has no inputs and no order, so it never counts.

**app/exit-step.ts** (C159): directly after the pool read came back, in the same turn, `const seen = e.slots.currentSlot()`; null: not-run `slot-unknown`, counted for the exit watch as today; then `fresh(read, seen, caps)`. The first reading still gives the lowest slot asked for, and null there still ends the step before any read.
**app/entry-step.ts** (C159): the same, read where `fresh` is called, after every wait of the step. The preview's snapshot keeps the slot it has today. T1 reads the slot itself in both cases, as before.

**app/loops.ts**: `LoopOptions<N extends string = LoopName>` (`name: N`, `threw(name: N)`), `createLoop<N extends string>(o: LoopOptions<N>): Loop`. `LoopName` stays the plane's four; nothing else changes.

**app/owner.ts, telegram/format.ts (C144)**: `StatusView` gains `orders: readonly { readonly kind: 'panic' | 'sell'; readonly positionId: string | null; readonly left: number; readonly gaveUp: number }[]`, read in the status transaction from `activeOrders`, `requestCovers`, `ownerTriesOf`. `left`: active paper positions it covers that did not give up.
A line under "KILL", only when there is one: `Selling by your order: /panic (2 left, 1 gave up), /sell <id>`; the bracket's second part only above 0. `listLine` with 200 characters. This also does C146's "/status names covered positions that gave up" as a number; the ids are in the alert.

**app/exit-loop.ts** (new)

```ts
export const EXIT_LOOP_RULES = Object.freeze({
  everyMs: 1_000, markEveryMs: 5_000,                       // s.24.8
  quickMs: 2_000, quickSlowMs: 5_000, quickSlowAfter: 3,    // s.24.8, P227
  mediumMs: 15_000, failedMs: [15_000, 30_000, 60_000],     // s.24.8
  refusedMs: 60_000, worthlessMs: 300_000, restMs: 300_000, // s.24.8, RISK_POLICY s.3a (P228)
  afterOrderMs: 15_000,                                     // s.24.8: never below it
  gapMs: 5_000, graceGapMs: 30_000, graceEveryMs: 600_000, quietMs: 10_000, // P196, C152
  probeFirstMs: 60_000, probeEveryMs: 300_000, probeLostMs: 60_000,         // s.24.8, P231
  leftBehindMs: 130_000, leftBehindTellMs: 300_000,         // the reconciler's 120 s and 10; s.24.8
  blindEveryMs: 1_800_000, restTellMs: 86_400_000, badSteps: 5,             // s.24.8, s.24.11
});
/** BORDER with 3k-6: it makes the function; the types live here until then. */
export interface HeldRequest { readonly mint: string; readonly venue: 'pump-curve' | 'pumpswap'; readonly pool: string; readonly tokens: bigint }
export interface HeldOutcome { readonly kind: 'sells' | 'honeypot' | 'unclear'; readonly code: string }
export interface ExitLoopDeps {
  readonly steps: ExitStepDeps; readonly paper: PaperStepDeps; readonly marks: MarkBook;
  readonly held: (p: HeldRequest) => Promise<HeldOutcome>;
  /** BORDER with 3k-6 (from the plane). A throw or another answer counts as null. */
  readonly why: () => 'provider-blocked' | 'cluster' | 'slot' | null;
  readonly mono: MonoClock; readonly timers: Pick<Timers, 'after'>;
}
export interface ExitLoop {
  start(): void;
  /** Final. No new read, order or probe; a sale already begun goes on to its end. */
  stop(): void;
  /** BORDER with 3k-7: directly before every equity observation. Never throws. */
  look(): void;
  /** Sales begun and not ended (s.24.10 waits for 0, at most 20 s). */
  running(): number;
  /** BORDER with 3k-7: an order of a position that no run here holds has been in flight for over 130 s. */
  needsReconcile(): boolean;
  report(): ExitLoopReport;
}
export interface ExitLoopReport {
  readonly positions: number;
  /** By rule: orders T1 approved, those that landed, those that did not. */
  readonly sales: Readonly<Record<ExitReason, { readonly approved: number; readonly landed: number; readonly lost: number }>>;
  /** Tries that made no order, by code. */
  readonly notSold: Readonly<Record<string, number>>;
  /** C141: how long open positions had no value that counts, by the last reason ('none-yet' before any). */
  readonly unvaluedMs: Readonly<Record<string, number>>;
  readonly waiting: Readonly<Record<string, number>>;
  /** Position ids: no mark for over 60 s, a honeypot answer, or the day's budget spent. */
  readonly cannotSell: readonly string[];
}
export function createExitLoop(d: ExitLoopDeps): ExitLoop;
```

`createExitLoop` throws a TypeError for a missing part, when `steps.engine !== paper.engine`, or when `engine.marks !== marks`: two books would value one thing and sell by another. `deps.engine` and `deps.pools` of s.24.4 are gone: both are inside `steps`. After `stop()` a mark that comes back is dropped without touching the database. No member but `createExitLoop` throws.

#### The gap (P196, P219, C151, C152)

`look()` compares both clocks with its own last call. The gap is the larger of the two differences; a clock that went back or cannot be read gives none (the last readable wall time is kept). The first call only remembers. `start()` calls it.

| Gap | `marks.gap` | `since` of all | No automatic order |
|---|---|---|---|
| 5,000 ms or less | - | - | - |
| over 5,000 | `gap(false)` | stays | - |
| over 30,000, and none was graced in the last 600,000 ms on the monotonic clock | `gap(true)` | now | for 10,000 ms |
| over 30,000, graced less than that ago | `gap(false)` | stays | - |

`firstSeen` never moves. A start is no gap: it does not use up the grace. The ten minutes go by the monotonic clock alone, the stricter one: it stands still in a Linux sleep.
A locked database makes a gap of 5 to 10 s: the highs are lost, nothing is graced. A wall clock set forward by 40 s counts as a gap with grace: rule 5 comes up to 60 s later, once in 10 minutes.

#### From the rule to the order

For one position: no sale of it running; `facts` (tokens, now, mono, since) and `exitCall` with `watchedMs = mono - firstSeen` and the owner's order. **The owner's order of a position** is the active /panic that covers it and did not give up, else the active /sell that covers it and did not; else none, and the automatic rules decide. So after a /panic gave up, /sell works at once.
No call: nothing. Else, in this order, the first that holds stops it: 1. an exit order in flight (`exitsInFlight(...).count > 0`), or a token that still counts (`outstandingExitApprovals` at the feed's slot, when it is known); 2. the quiet time (P233); 3. automatic, status `open`, the probe said honeypot; 4. its wait.

Then `exitStep(steps, signal, pool)`, and for `sent` `paperStep(paper, { kind: 'exit', request, outcome })`. Signal: `fractionBps` 10,000; urgency from the call; `reasons: [call.reason]`; `inputs`: `value`, `costBasis`, `unmarkedMs`, `heldMs`, `reserveNow`, `reserveHigh` (whole numbers, null when unknown or not finite);
`inputsAsOf` by P229; `origin`: `{ kind: 'owner', requestId }` or `{ kind: 'automatic', sellSimPassed: true }` (false never gets here but for `exiting`, where risk does not ask it). Neither step throws; if one did, the wait is 15 s.

**The waits.** Per position one wait `{ kind, until }` on the monotonic clock, `lastOrder` (the end of the last try that reached T1), the rank it was set for, and two counters: quick failures and lost orders in a row. In memory: a restart has none.

| Outcome | Wait | Next |
|---|---|---|
| step not-run `slot-unknown`, `stale-read`, `pool-read-failed`; T1 not-run `error:slot-unknown` | `quick` | 2 s; from the 4th in a row 5 s |
| `pool-read-failed` with `curve-complete` | none, once per position and process | at the next step, on the canonical pool; later ones `quick` |
| any of the first row for an `exiting` position | `rest` | 5 min |
| `read-error`, `wrong-read`, `bad-read`, `overlay-error`, `no-quote`, `step-error`; T1 `error`; any other T1 not-run; a throw | `medium` | 15 s |
| `bad-request`, `wrong-pool`, `nothing-to-sell`; T1 `error:wrong-pool`, `error:owner-order-missing`, `error:bad-request` | `refused` | 60 s |
| T1 refused, whatever the problems but the next two rows | `refused` | 60 s |
| T1 refused with `worthless-exit` | `worthless` | 60 s, then 5 min each; over at once when `value > 0n` (but 15 s after `lastOrder`) |
| T1 not-run `auto-exits-stopped`, or refused with `exit-fee-budget` or `auto-exits-stopped` | `day` | when `athensDay(now)` is another than when it was set; an unknown now: goes on waiting |
| `error:owner-order-over`, `error:owner-order-spent`, `position-not-sellable`, `error:position-not-sellable` | none | the next step reads again |
| settled, landed | all cleared | - |
| settled, failed or expired | `lost` | 15 s, 30 s, then 60 s each |
| `redeem-refused`, `not-run` of the paper step | `medium` | 15 s, and not before the unused token is out (check 1) |
| `no-fill`, `not-submitted`, `unsettled`, `halted` | `medium` | 15 s, and not before the order is settled by the reconciler (check 1) |

- **Shorter, never below 15 s.** Ranks: owner-panic 5, owner-sell 4, emergency 3, protective 2, normal 1. A call of a higher rank than the wait's, or an owner's order with another request number, may go at `min(until, lastOrder + 15,000)`. This also ends a `day` wait: the owner's order is not bound by the budget. A call of the same or a lower rank changes nothing.
- **Any landing** clears everything, a `day` wait too. A mark clears no wait but `worthless`.
- Every not-run in s.24.8's list reaches the exit watch from the steps themselves. The loop adds one case: an order in flight that no run here holds, for over 5 minutes: `exitWatch.failed(id)`, once a minute.

#### The owner's orders: when they end (P208, P209)

In step 5, from the reads of step 3. For each active request, over the active paper positions (`opening`, `open`, `exiting`) it covers: `spent` = `ownerTriesOf >= OWNER_EXIT_ORDERS` and no order of it in flight.
1. For each spent one, first the alert `owner-order-gave-up` with its id, once per request and position in this process.
2. A covered position that is not spent is left: the request stays open. An `opening` one counts as left: it is sold when it is open, or the run loop abandons it.
3. None is left: `finishRequest(tx, now, id, outcome)` in one transaction per request, written in place: `gave-up` when a spent one is still held, else `done`. A /sell whose position is closed: `done`. No `now`: later. A throw: `faults.report('owner', ...)`, again after 15 s (three busy ones in ten minutes would set the disk halt).

A position that gave up and was then sold by a rule is `done`: its last order landed. A new /panic or /sell is a new request and starts its own ten; it takes the owner's two presses.
Ten orders cost at most 10 x 3 x 125,000 = 3,750,000 lamports a request. They count against the day's budget of 3,375,000 too, so after a give-up the automatic sales can be off until the next Athens day.

**An order whose pool cannot be read uses up none of the ten**: nothing was sent. It stays open, over restarts, until the pool is back. /status shows it. Nothing but a newer order replaces it (C157).

**The process dies**

| When | What is stored | After the start |
|---|---|---|
| before T1's COMMIT | nothing | the loop asks again: an owner's order at once, an automatic one after 10 s |
| after T1, before T2 | an exit number, an unused token | the token runs out in 25 slots; then again. Not counted |
| after T2, submitted or not | an order in flight | `recoverAtBoot` books three failed attempts; it counts as one of the ten |
| the same, and `recoverAtBoot` erred | the order still in flight | no second sale; `needsReconcile` after 130 s |
| after T3's COMMIT | the fill | sold; not asked again |
| all sold, the request not ended | an open request | ended in the first step |
| after a give-up's alert, before the request ends | the orders | the alert comes a second time |

#### Which pool, and the move

`exitPoolRecord(db, id)`; null: alert `exit-no-pool`, 60 s, and `exitWatch.failed`. For a PumpSwap record always its pool. For a curve record: its curve, or while `moved` is true `{ id: canonicalPoolPda(mint, WSOL), venue: 'pumpswap', quoteMint: WSOL }`, worked out each time.

| A mark or a sale said | Asked where | Then |
|---|---|---|
| `curve-complete` | the curve | `moved = true`; the first time in this process the next read and the next sale go at once |
| `missing` | the canonical pool | `moved = false`: the curve is asked next, at the usual pace |
| anything else | either | no change |

- Between the curve's end and the new pool nothing can be sold: the two are asked in turn, rule 5 asks for a sale after 60 s, the owner gets `exits-blind-pool`. Once a sale landed in the new pool, that pool is the record.
- The book starts a new high for the new pool by itself (P216). The overlay is of that pool alone: none of our trades. T1 allows exactly this pool (s.24.20).
- A coin that finished while the bot was off: the first read says `curve-complete`, the second goes to the new pool.
- `exiting`: the same pool rule; no marks, so only its own tries learn of the move, every 5 minutes.

#### Marks and the probe

A mark read of an `open` position is due 5 s after the last read or try began, one at a time: `steps.pools.readWhy(target, slot(0n), 'P0')`, then in the same turn `markOf` and `marks.took`. The lowest slot is 0: a mark is as old as its slot, and the client refuses a node over 150 slots behind.
The probe: 60 s after `firstSeen`, then every 5 minutes per position, the longest due first, one at a time in the whole loop; not for `raydium-cpmm`, not for `exiting`. `honeypot`: `sells = false`; `sells`: true again; `unclear`, a rejection, another answer or none after 60 s: no change.

#### What the owner hears, and what is only counted

All through `alertSafely`; the key and the time of the last message are the loop's, on the monotonic clock. `codes[0]` is the position's id where one is named.

| Alert, severity | Key | How often | Text |
|---|---|---|---|
| `exits-blind-provider` warn | the code | 30 min while it lasts | "The data server blocks the bot for about 15 minutes. It cannot sell until then. Restarting makes it worse." |
| `exits-blind-cluster` warn | the code | the same | "The data server did not prove which chain it is on. The bot cannot sell. If this stays for 10 minutes, restart it." |
| `exits-blind-slot` warn | the code | the same | "The chain's clock is not visible. Paper sales stop until it is." |
| `exits-blind-pool` warn | code and position | the same | "This coin cannot be priced now, so it cannot be sold. The bot keeps trying." Second code: `why:<NoMark>` |
| `exits-see-again` info | - | once, when every open position is priced again after any of the four | "Every open position can be priced again." |
| `exit-honeypot` warn | position | once per change to false | "A test sale of this coin fails. Automatic sales of it wait until one works. /sell still tries." |
| `owner-order-gave-up` warn | request and position | once per process | "Ten sales in a row failed, so your order for this position stopped. Its automatic sales may be off until the next day (Athens). /sell tries again at once." |
| `exit-rest-locked` warn | position | 24 h | "Sold, but its account could not be closed yet: the rent stays locked. The bot keeps trying." |
| `exit-no-pool` bug | position | 30 min | "The bot does not know where it bought this coin, so it cannot sell it." |
| `exit-loop-failed` bug | the code | 30 min | "The part that sells failed five times in a row. New buys are off until a restart. It keeps trying." |

- Blind: an `open` position with `unmarkedMs > 60,000`. The cause: `why()`; else `lastNone` is `slot-unknown`, `ahead` or `unjudged`: slot; `cannot-sell`: no message (honeypot said it); else pool. A position that is gone ends its message without `exits-see-again`.
- Already there, unchanged: `paper-sell`, `paper-close`, `exit-refused`, `exit-fee-budget`, `exit-blocked`, `paper-order-stale`.
- Only counted (C141, `report()`): each wait, each not-run by code, sales by rule, the time without a value by reason (at most 5 s added per step, so a gap adds no hours).

#### Rules to add or change

- RESTRICTED_FILES: `app/exit-loop.ts`: cli/start.ts. `app/loops.ts`: also app/exit-loop.ts and app/run-loop.ts, by name. `storage/repo-requests.ts`: also app/owner.ts, and NAMED_IMPORTS_ONLY lets it take `activeOrders` and `requestCovers` alone (never `finishRequest`).
- RUNTIME_IMPORTS_ONLY `app/exit-loop.ts`: app/loops.ts, app/marks.ts, app/exit-step.ts, app/exit-pool.ts, app/paper-step.ts, app/approve-tx.ts (NAMED: `alertSafely`), app/caps.ts, app/faults.ts, app/snapshot.ts, exits/universal.ts, storage/repo-book.ts, storage/repo-orders.ts, storage/repo-requests.ts, config/caps.ts, core/day.ts, core/solana.ts, core/time.ts, venues/pda.ts, venues/programs.ts.
- **Reach**: a walk over the run-time imports from app/exit-loop.ts meets no file of telegram/, not app/telegram-loop.ts, app/owner.ts, app/owner-stop.ts or app/shadow-step.ts. The words `idle` and `pending` do not stand as a member name in app/exit-loop.ts, app/exit-step.ts or app/paper-step.ts.
- The transaction rules of C32 hold for app/exit-loop.ts. No SQL there.
- Canaries: each importer passes; app/engine.ts, app/run-loop.ts and `app/Exit-loop.ts` importing it are refused; a re-export; app/owner.ts taking `finishRequest`; the loop importing `approveExitTx`, app/settle-tx.ts, app/telegram-loop.ts or core/clock.ts; a made-up chain of two files that ends at telegram-loop.

#### Tests to write first (P: a planted bug goes there)

**Fakes.** One settable wall and monotonic clock behind `createTimeGuard`; `timers.after` that runs by that clock; a pool reader `readWhy` with an answer, a delay or no answer per pool, that records each call; a slot feed that can be set or null; `held` and `why` as functions; alert, latch and exit watch that record.
A file database with positions bought through T1 to T3 (s.24.13's drill), the real exit step, paper step and mark book.
"By the clock" below means: advance in steps of 1 s, and the calls of the fake reader and the stored orders are what is checked.

*3k-5a*
- `ownerTriesOf`: 9 and 10 stamped; other stamps, none, automatic ones between them; a landing between; one in flight; the clock set back an hour between orders (P: by time); two requests; a buy; a restart's fill counts (P); inputs that are no object.
- T1: at 9 approved, at 10 not-run `error:owner-order-spent`, no row, the same exit number, no alert, no exit watch (P each); another position of the same /panic still approved (P); a new /sell after it approved; the stamp is stored, also after the retry without inputs (P), and a caller's own number does not win (P); an automatic exit with the name is refused.
- /status: none, one /panic, a /panic and three /sell, with one that gave up, an `opening` one, the text exactly; still under 1,000 characters with everything else at its longest.
- loops.ts: today's tests unchanged; a name of one's own type-checks.
- C159, both steps: the feed moves on while the pool read runs: a read 5 slots above the first reading and at or below the second one is used (P: judged by the first); one above the second is `stale-read` (P); at 23 slots below the second it passes, at 24 not (P: the first); the feed gone after the read: `slot-unknown` (P); the lowest slot asked for comes from the first (P).

*3k-5b*
- **The waits**: every row of the table, alone, to the millisecond: not one step before, and at the first step after (P: at once after a failure; a wait lost at a mark; 15, 30, 60, 60; the fourth quick one). `day`: 23:59 and 00:00 Athens in summer and in winter (P: UTC). `worthless`: 60 s, 5 min, over by a mark of 1 lamport, not by one of 0 (P).
- **Shorter**: each pair of ranks; at 14,999 and 15,000 ms after the last order (P); a second /sell by its new number; an owner's order in a `day` wait goes at once (P).
- **One at a time**: a position with a running order never gets a second one, by the clock over 5 minutes, also when a more urgent rule comes (P); an unused token and an order in flight stop it without using a number (P).
- **None holds up another**: four positions, one whose reads never answer: the three others are priced and sold on time (P); a throw in one position's reads (P); a locked database: at most one 5 s wait per write, then all four are sold.
- **Order**: owner's first, then urgency, in one step (P). The reads: never over 20 in any 10 s with four positions failing (P227, P).
- **It sells whatever else stands**: KILL, each halt, pause, every breaker open, a latched entry, Telegram down (P).
- **The gap**: 5,000 and 5,001, 30,000 and 30,001, on each clock alone (P); two in 10 minutes, and at 600,000 ms; the wall clock back; an unreadable one; no automatic order for 10 s after a graced gap, the owner's goes (P); C151: both clocks 6 minutes ahead, a position open, `look()` then `observeDayTx`: no stop trips; the same without `look()` does trip (it shows that the test can fail).
- **The start**: a /panic open and the slot unknown for 8 s: no try, no `exit-blocked`; the slot at 3 s: sold then; an automatic one at 10 s, not at 9 (P).
- **Ends**: /panic over three, one never sold: the two sold, ten orders for the third, then `gave-up` and its alert before the row ends (P: the third stops the others; the request ends at the first give-up); a rule sells it later: nothing changes; `opening` is waited for (P); a /sell closed by a rule: `done`; the end's write busy: again after 15 s, not every second (P).
- **Dying**: every row of the table, by closing the database at that point and building all again: all sold, none twice, the ten not begun again (P).
- **The pool**: a finished curve: the next read at once, once (P: a tight loop); `missing`, then the curve again (P: never back); a wrong `curve-complete` once: sold on the curve later; finished while off; T1 refuses any other pool; an `exiting` one: every 5 minutes, one alert a day.
- **The probe**: 60 s, 5 minutes, one at a time; one that never answers (P); `honeypot`: no automatic try, no number used, the owner's goes (P); `sells` ends it; `unclear` changes nothing (P); `exiting` is closed all the same.
- **The origin's time**: P229 for each of the seven reasons (P: the mark's time for a /panic).
- **Alerts**: each row: key, time, text; the cause's order; `exits-see-again` once, not when the position is simply gone.
- **The end of the loop**: `stop()` in a mark read, in the sale's read, in a run: no new order, `running()` goes to 0, a late mark touches no closed database (P). Five failed steps: the alert and the latch once; four and a good one: none (P).
- **Property**: random positions, answers, owner's presses, clock steps and restarts against a small model: at most one exit in flight per position; two orders of one position are 15 s apart at least within a process; never over ten stamped orders without a landing; a position with a rule that holds and a readable pool is sold within 75 s of its last order.

#### Needs from, offers to

- **3k-6**: `held` (one simulation of exactly `tokens`; it rejects or answers, `honeypot` only with a green self-test) and `why` from the plane (`isBlocked`; cluster not good; slot null: in that order), BORDER.
- **3k-7**: calls `look()` directly before every `observeDayTx` and in `observe()`; calls `reconcilePaperTx` when `needsReconcile()` is true, at most once a minute; no job of its own for requests but `pruneRequests`. The shared `running` set stays the paper step's: the loop does not touch it.
- **3k-8**: `createMarkBook()` before the engine, the same object in both; `recoverAtBoot` before `start()`; at the stop `stop()`, then up to 20 s until `running()` is 0; `report()` for /status.

**New conditions**

| # | Condition | Due |
|---|---|---|
| C155 | the run loop looks before it observes, and reconciles on `needsReconcile()`; both with a test where the exit loop never ran a step after the gap | 3k-7 |
| C156 | met: the owner answered P223 (D26); a test pins it to 10 | - |
| C157 | an owner's order for a coin whose pool never comes back stays open for good: a way to end it, or a time after which the owner is asked | Phase 8, before live |
| C159 | a read is judged by the slot after it (above) | 3k-5a |
| C158 | `unvaluedMs` and `sales` go into Phase 4's report by rule and by reason (C141) | Phase 4 |

#### Sentences to correct, word for word

**RISK_POLICY s.9.** "(an authenticated /panic or /sell: not budget-limited, its fees still recorded)" becomes:
> (an authenticated /panic or /sell: not budget-limited, its fees still recorded, and at most 10 settled orders per position and request without a landing, limit 32)

"a passing sell simulation, and never a sell that expects nothing" becomes (what P175 means, said exactly; the rule stays):
> a sell simulation that passed, the newest that gave an answer: the one before the buy or a later one of the held position; an unclear one is no answer; and never a sell that expects nothing

A restart forgets a failed one until the next probe, 60 s later at the earliest: the reviewers judge this again in R7. s.3a's "only after a passing sell simulation" stays as it is and agrees with it.

"so a failed exit is always re-issued. /panic sells every position within the emergency cap, then pauses." becomes:
> so a failed exit is asked for again after a wait (PHASE3_DESIGN s.24.23), never at once. /panic pauses first, then sells every position that was open at the button, within the emergency cap.

"A position unsellable for 5 min is stuck, valued 0, and retries per section 3a; live, the owner gets manual steps." becomes:
> A position without a price for 5 min is valued 0 for the stops and tried again per section 3a; no status `stuck` is written before Phase 8 (C137), where the owner gets manual steps.

**RISK_POLICY s.3**, a new row: `| 32 | Owner's exit orders | 10 settled orders of one position without a landing per /panic or /sell, then that position goes back to the automatic rules | H | PHASE3_DESIGN P209; new, only stricter |`

**P182** becomes: "P182: an owner's order gives up for one position after 10 settled orders without a landing, counted by T1 from the orders it stamped (P208, P209, P222). The other positions of a /panic go on."
**s.24.7**, last item, first sentence: "An owner's order ends for a position after **10 settled orders without a landing** that T1 stamped with the request, counted by exit number from the stored orders, so neither a restart nor a clock starts the count again (P182, P222)."
**s.24.9**: the row "owner requests" goes (P224). **s.24.4**: `ExitLoopDeps` and `ExitLoop` as above. **s.24.8**: the row with `read-error` (P221); "when approved" in the diagram (P230).

**For the reviewers, riskiest first**: P222 (T1 writes into the inputs of an intent); P226; the shortening of waits by rank; the first quick waits against the P0 limit (P227); P233: a restart forgets the waits, so a process that dies again and again sends one owner's order per start, bounded by the ten; C157.

**Not verified**: nothing here was run. How long a curve stands finished before its pool exists, and whether that pool is always the canonical one, is taken from s.24.8 and C73, not checked again. The 20 reads in 10 s are chain/limits.ts's cap for getMultipleAccounts; that one pool read is one such call was not checked again.
That a plain read in WAL mode never waits holds for SQLite in general; one case (another program's checkpoint or recovery with an exclusive lock) can still give `busy`: the step then fails and the next one asks again. Sleep on Windows: U52.

**3k-5a as built (2026-12-24).** The parts named in P234, with these additions and corrections:

- `ownerTriesOf` asks for the settled exit orders above the last exit number that landed; anybody's landing ends the count, also an automatic one. Only exactly the request's number is a stamp.
- The order of T1's questions: is it an order of the owner's (`owner-order-over`, `owner-order-missing`), is it used up (`owner-order-spent`), then the pool (`wrong-pool`).
- The stamp goes on inputs that are a record only: an owner's exit with no inputs at all is refused by storage as before. Storage takes 32 inputs and the stamp is one of them: the loop sends six.
- An automatic exit that names `ownerRequest`, with any value, is `bad-request`.
- A refused owner's exit is stamped as well, but has no order and never counts.
- C159: the fee config's slot is judged by the second reading too. A read that failed says so (`pool-read-failed`), also when the feed is gone by then.
- /status: the line stands directly under KILL. A /panic always has its bracket; a /sell gets `(0 left, 1 gave up)` only when its position gave up. "Gave up" goes by the ten alone, not by an order still in flight.
  At its longest real content /status has 874 of 1,000 characters; a new kind of halt or of log stub needs a fresh look at it.
- The number ten stands in config/caps.ts since D26, RISK_POLICY row 32 with it. The sentences of RISK_POLICY s.9 come with 3k-5b.
- Readings R588 to R607 (heads of the test files).

Tests, by the test author from this section alone: 66 new ones in ten files and a property over random histories; two joined by the main session (inputs that are no record; the words of a /sell that gave up). Changed old ones: an export list, a fixture's new field, the import tables; no assertion was weakened.
Planted bugs: 87 on the author's trial version, 27 of 28 (the one left changes no answer: a buy has no exit number) on the real code. C144 and C159 are met; P208's end of a request and everything else is 3k-5b's.

**3k-5b as built (2026-12-24).** `app/exit-loop.ts` with its rules, and the ten alert texts in telegram/format.ts. Where the plan left something open:

- The world of a step is read in this order, plainly: positions, config, the owner's orders. Memory is kept for `open` and `exiting` positions alone: an `opening` one would else come out of its buy with a minute without a price behind it, and be sold at once.
- A wait begins when the try ended. A call of a higher rank, or another request, goes at once when no order of the position reached T1 yet. The quick failures in a row are those of sales; anything else a try ends with starts them again, and only a landing starts the lost ones again.
- The first `curve-complete` in a mark ends a quick wait only. For an `exiting` position the first one goes to the new pool at the next step, later ones after 5 minutes.
- `worthless-exit` together with a spent budget: the day's wait.
- An answer of `fee-budget`'s kind when the time is unknown: the wait takes the first day it learns, and ends with the next one.
- A position whose own part throws (its pool's record, a reader that breaks its word) is left alone for 15 s, its marks too. So one such position fails one step in fifteen, never five in a row, and does not turn off entries by itself; the t1-exit fault is told each time.
- The end of an owner's order that cannot be written is an `owner` fault and tried again after 15 s; it fails no step.
- `exits-blind-pool` before any answer says `why:none-yet`. When all are priced again the 30 minutes are forgotten: the next blindness is a new one, told at once.
- `exit-loop-failed` carries the code of the last fault: a throw while the world is read is told nowhere else.
- `report().waiting` counts the waits that were set, by kind; a refusal stands in `notSold` as `plan:<its first problem>`; a sale approved and not landed is `lost`, also when it ended without a fill.
- `needsReconcile()` counts 130 s from the first step that saw the order without a run.
- `sellSimPassed` for an `exiting` position is what the probe said last; risk does not ask it there.
- `stop()` while a sale reads its pool: that one sale goes on to its end.
- Readings R608 to R634 (heads of the test files).

Not shown by a test of the loop: `bad-request`, `nothing-to-sell`, `error:bad-request`, `error:owner-order-missing` and `halted` (a real step cannot reach them from here; their waits are read off the same table). KILL, the halts, the pause and the breakers are tested, and no line of the loop asks for any of them.

Tests, by the test author from this section alone: 111 new ones (six files for the loop, a property over 60 random histories, the ten texts, five architecture rules). On the real code two of them failed at first: a reader that throws at once was asked again after 5 s, not 15 (a bug, fixed), and the code in `exit-loop-failed` (the test now asks for it).
The main session joined six more, for planted bugs that nothing had noticed: a give-up while another exit order is in flight, a /panic beside a /sell, a live position, the mark of a sold one, the log line of a refusal, a position's throw as the fifth failed step.
One older list changed: NAMED_IMPORTS_ONLY has app/exit-loop.ts with `alertSafely` alone. Planted bugs: 95 on the author's trial version, 93 caught (the two left change no answer); 69 of 72 (the other three change no answer today) on the real code.
