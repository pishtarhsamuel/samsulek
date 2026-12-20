# Phase 3g research: venue events, FOMO's footprint, rates

Researcher: `researcher` (Claude, read-only). Checked 2026-12-20, 21:19-22:37Z (a Sunday evening), from the cloud sandbox.
The facts are in `docs/VERIFIED_FACTS.md` section 19. This note gives the sources, the method, the call log, the findings
and what PHASE3_DESIGN s.3 and s.5.1 to s.5.4 must change. Task (step 3g; PHASE3_DESIGN s.11's 3g row, s.12 U22):

1. **U22**: the Borsh layouts of every pump.fun and PumpSwap event a FOMO leg emits, from the official IDLs, each
   checked on live notes and balance changes. Also: does each trade leg emit exactly one `Program data:` line in its
   venue's frame?
2. **FOMO's footprint**: does the marker still work? Which routers and venues does FOMO use, and how often? What do a
   buy and a sell look like as legs? How common are non-SOL quotes, mayhem zero-fee trades (C74), and failed or
   truncated notes?
3. **Rates and completeness**: notes and bytes per second over 30-60 minutes, bursts, the truncated share, and
   duplicates across a reconnect.
4. **DFlow's program id**, from an official DFlow source if one can be reached.
5. Anything else in s.5.1-s.5.4 that is unverified or contradicted.

Status: DONE for 1, 2, 3 and 5. For 4, DFlow's docs could not be reached (s.7). The id rests on the program's own
on-chain IDL plus two third-party labels: MEDIUM.

Nothing was signed or sent. No key, wallet or `.env` file was touched. FOMO's API and app were never contacted, no
package was installed, and nothing under `src/` or `tests/` was changed. **D13**: the only addresses in this note are
program ids (each one appeared live as `Program <id> invoke`, and #115 read it as an executable account) and FOMO's
marker (VERIFIED_FACTS s.1). Coins, pools, users, the OKX router's shared account and every signature stayed in process
memory. The scratch scripts wrote counts only, and every line passed `assertNoAddress`. Scratch:
`/tmp/claude-0/s/697936740914/scratchpad/r3g/` (not in git).

## 1. Sources

| Key | Source | Pinned at | How read |
|---|---|---|---|
| [pump] | https://github.com/pump-fun/pump-public-docs: idl/pump.json, idl/pump_amm.json, idl/pump_fees.json, docs/instructions/{MULTI_HOP_SWAP,TRADE_V3}.md, docs/SYNTHETIC_MIGRATION.md, docs/BLOCK0_TAX.md | `e244b35ba70864c029411e81ed1bbd4dee4d2926`; `git ls-remote` 2026-12-20: still `HEAD` and `refs/heads/main`. IDLs also at `639b87f`, `2293f9a`, `8cda1fa` | blobless clone; IDLs parsed by a scratch walker. sha256: pump.json `a6c28543705f154d...`, pump_amm.json `b7d8c57a4d9c4dd0...` (the same at all four commits), pump_fees.json `6b9fa3eccc6e0627...` |
| [sdk] | npm `@pump-fun/pump-sdk` and `@pump-fun/pump-swap-sdk` | registry `latest` 4.3.1 and 2.2.0 on 2026-12-20, unchanged since VERIFIED_FACTS s.18 | registry metadata and tarballs read as data; their vendored IDLs as s.18; not installed |
| [ray] | https://github.com/raydium-io/raydium-cp-swap | head `3d69122` (2026-11-01), still the head | clone; SwapEvent in source |
| [agave] | https://github.com/anza-xyz/agave rpc/src/rpc_subscription_tracker.rs, rpc/src/rpc_pubsub.rs | tag v4.4.2 | raw.githubusercontent.com |
| [repo] | src/chain/decode.ts (`decodeLogsResult`), src/ingest/logs.ts (`parseLogs`), src/venues/events.ts (`decodeCurveTradeEvent`, `decodeSwapSellEvent`), src/venues/pda.ts, src/core/encode.ts, src/core/redact.ts | HEAD `8bca383` | imported unchanged by scratch scripts (Node 26 type stripping) |
| [web] | https://www.helius.dev/parsed-data/dflow/program-v4 ; https://docs.bitquery.io/docs/blockchain/Solana/dflow-api/ | 2026-12-20 | WebFetch (secondary labels, neither cites DFlow); two web searches found no DFlow page that lists the id |
| [live] | `api.mainnet-beta.solana.com` JSON-RPC and its websocket | 2026-12-20 21:19:19-22:37:15Z | 137 read-only HTTP requests and 63 WebSocket connections (s.3), Node v26.13.0 with `NODE_USE_ENV_PROXY=1`, through the sandbox's egress proxy |

## 2. Method

- **Recorder** (one WebSocket, `slotSubscribe` + `logsSubscribe {mentions:[marker]}` at `confirmed`). Each note went
  through the repo's `decodeLogsResult` and `parseLogs`, and both 3f decoders, unchanged. A scratch walker kept the
  frame tree: program, depth, parent, Anchor `Instruction:` names, data payloads, self-invokes. It decoded every pump and
  PumpSwap payload by its discriminator with a generic Borsh walker over the IDL JSON (strings and vecs by their u32
  lengths). For each payload it recorded the fields read and the bytes left over.
- Per note, only counts and shapes were written, with amounts rounded to 3 significant figures: router, venues, events,
  sizes, flags, slot judgement and failure codes.
- **Audits**: at minute 2, then every 5 minutes, and at the end. One `getSignaturesForAddress` (limit 1,000) each for
  the marker, the FOMO signer and the FOMO fee account. The marker page's signatures in the slot range [oldest, F - 10]
  were matched against the stream, in memory, per connection and across connections. Rates, ratios and failures were
  counted.
- **Samples**: a stratified `getTransaction` (jsonParsed, `maxSupportedTransactionVersion: 1`), at least 12 s after the
  note. Quotas: curve buy and sell, pool buy and sell, non-SOL curve, multi-hop, OKX-routed, no pump leg, failed,
  truncated (none existed), CPMM. Each answer was checked: logs equal to the note, signer and marker keys, the FOMO
  fee's balance change, the user's balance changes, each event's `user` against the signers, curve and pool vault
  relations, and the self-invoke payloads against the log payloads.
- **Second window** (25 minutes, WebSocket only): legs per minute, distinct mints and pools per 1, 5 and 15 minutes,
  new pools per 5 s batch (with 256- and 2,000-entry LRUs), multi-hop shapes, and the event user per router (distinct
  counts only).
- **Small tests afterwards**: the router programs' accounts, IDLs and ProgramData headers (3 requests); a 6-minute tally
  of `oddData` line shapes; a duplicate-subscription test; and a 3.5-minute lag test (`getSlot` every 10 s against the
  newest note slot).
- **D13 in practice**: addresses, signatures, the OKX router's shared account and the user-to-signer map lived only in
  memory. Distinct users were counted, never written.

## 3. Live calls

HTTP, all to `https://api.mainnet-beta.solana.com/`, paced at least 1.6 s apart, 30 s timeout, 10 s doubling backoff on
HTTP 429. Times are UTC on 2026-12-20.

| # | Time | Method | Purpose | Outcome |
|---|---|---|---|---|
| 1-12 | 21:19:32-21:21:06 | getTransaction x 12 | test window: samples | 12 x 200; answers 23-46 KB |
| 13-16 | 21:23:37-21:23:51 | getTransaction x 4 | second test window: samples | #13 HTTP 429 (after 2.5 minutes of silence), then 3 x 200 |
| 17-114 | 21:24:43-22:24:34 | getTransaction x 59, getSignaturesForAddress x 39 | main recording: 51 samples; 13 audits x (marker, signer, fee account), limit 1,000 | 90 x 200, 8 x 429 (all getTransaction, retried); no JSON-RPC error; audit pages about 224 KB each |
| 115 | 22:25:57 | getMultipleAccounts | the 4 router and helper program accounts | 200; all executable, upgradeable loader, ProgramData = the loader PDA |
| 116 | 22:25:59 | getMultipleAccounts | their Anchor IDL accounts | 200; 2 found (`DF1ow4...`, `proVF4...`), 2 absent |
| 117 | 22:26:01 | getMultipleAccounts (slice 0..45) | their ProgramData headers | 200; deploy slots; whether an upgrade authority exists (the authority itself not kept) |
| 118-137 | 22:33:56-22:37:07 | getSlot (`confirmed`) x 20 | stream lag against the tip | 20 x 200 |

Total: **137 requests**: getTransaction 75, getSignaturesForAddress 39, getMultipleAccounts 3, getSlot 20. 128 answered
200 and 9 got HTTP 429. Method-limit header: 10.

WebSocket, same node (the sandbox proxy negotiated WebSocket over HTTP/2):

| Session | Time | Subscriptions | Connections | Notes |
|---|---|---|---|---|
| W1 | before 21:19 | logs (marker) | 1 | 20 s probe that WebSocket works through the proxy |
| W2 | 21:19:19-21:21:20 | slot + logs | 2 (1 drop) | 585 |
| W3 | 21:23:25-21:24:10 | slot + logs | 1 | 172 |
| W4 | 21:24:31-22:24:35 | slot + logs; one duplicate logsSubscribe at 21:44:31 | 36 (34 unplanned closes, 1 planned reconnect at minute 40) | 15,036 |
| W5 | 21:30:43-21:55:43 | logs | 17 (16 drops) | 6,313 |
| W6 | 22:26:22-22:32:22 | logs | 4 (3 drops) | 1,328 |
| W7 | about 22:32:30-22:33:35 | logs x 2, logsUnsubscribe x 2 | 1 | duplicate-subscription test |
| W8 | about 22:33:48-22:37:15 | slot + logs | 1 (0 drops) | 930 |

Total: **63 connections**, about 99 minutes. W4's duplicate test was spoiled: that connection dropped 18 s later, so W7
repeated it.

Other requests: git (ls-remote and blobless clone) to github.com for [pump] and [ray]; registry.npmjs.org for [sdk];
raw.githubusercontent.com x 2 for [agave]; 2 web searches; 2 WebFetch for [web]. Blocked: s.7.

## 4. Findings

### 4.1 U22: the event layouts, checked live

- **TradeEvent** (pump.fun, `bddb7fd34ee661ee`), IDL `e244b35`: 37 fields. Fixed offsets up to `last_update_timestamp`
  242, as VERIFIED_FACTS s.18. Then `ix_name` at 250 (u32 length n), the variable tail, `shareholders` at 287+n
  (count k, 34 B each), `quote_mint` 291+n+34k, `quote_amount` 323+n+34k, and on to `block0_fee` 379+n+34k; the end is
  at 387+n+34k. The 35-field form at `639b87f` ends at `creator_fee_unclaimed`; pump-sdk 4.3.1's vendored IDL has 36
  fields (no `block0_fee`).
  - Live: 2,334 events, every one exactly the 37-field length with 0 extra bytes. Sizes are 395 + n: `buy` 398,
    `sell` 399, `buy_exact_quote_in` 413, `buy_exact_sol_in` 411, `multi_hop_swap` 409. `shareholders` was always
    empty. No 35-field payload appeared in 15,793 notes (main recording and test windows).
  - `ix_name` is `buy` for `buy_v3`, `sell` for `sell_v3` and `sell_v2`, and `buy_exact_quote_in` for
    `buy_exact_quote_in_v3`. These were matched through the instruction channel of 51 sampled transactions.
- **BuyEvent** (PumpSwap, `67f4521f2cf57777`): 40 IDL fields. **It has an `ix_name` string at 393**, which
  PHASE3_DESIGN s.5.2 does not mention. Everything flow needs is at a fixed offset before it: base_amount_out 8,
  pool_base/quote reserves 40/48, quote_amount_in 56, user_quote_amount_in 104, pool 112, user 144.
  `virtual_quote_reserves` is at 429+n and the IDL end is 478+n.
  - Live: all 4,135 BuyEvents are the IDL length + 8 B, which matches the SDKs' 41st field `quote_transfer_fee`.
    Sizes: `buy_v2` 500, `buy_exact_quote_in_v2` 515, `buy_exact_quote_in` 512, `multi_hop_swap` 508, `buy` 497.
- **SellEvent** (`3e2f370aa503dc2a`): 33 IDL fields, 441 B. All 2,803 live SellEvents are 449 B (as s.18), and none
  carries `ix_name`, not even on multi-hop hops.
- **Pre- or post-trade reserves**: curve reserves are post-trade (vault after minus `real_token_reserves` =
  2.069e14 on 19 of 19). PumpSwap reserves are pre-trade (the vaults' pre balances on 21 of 21).
- **Balance checks** (VERIFIED_FACTS s.19, "Layouts checked against balance changes"):
  - Curve: `token_amount` = the user's token change on 19 of 19, and the vault changes by the same amount.
  - Curve lamports on SOL curves are +-sol + fee + creator - buyback (9/9; v3 trades keep their fees on the curve).
  - Non-SOL curves: the quote vault moves by +-quote_amount + fee + creator - buyback (10/10).
  - PumpSwap: the base vault changes by the base amount on 20 of 21. The user's base change differs from the event on 4,
    and on 5 the user had no account. A pool leg can be only part of a routed trade.
- **Cashback fields**: `cashback_fee_basis_points` was 30 on 1 curve event and 16 pool events, 0 on all others. The
  TradeEvent and BuyEvent cashback offsets come after `ix_name` (263+n; 405+n).
- **Other events in FOMO legs**: the routers call `init_user_volume_accumulator` and `close_user_volume_accumulator` on
  pump.fun and PumpSwap as their own instructions around most trades. Each writes its own event in its own frame:
  9,926 such events an hour, more than the 9,272 trade events. Also `ClaimCashbackEvent` 15 and
  `ExtendAccountEvent` 1. **Every discriminator seen in a pump frame was in the IDLs' event lists** (pump 32,
  PumpSwap 27; names and discriminators in [pump]'s IDLs at `e244b35`). No create, complete or create-pool event was
  seen in 60 minutes.
- **Not a pump frame**:
  - `40c6cde8260871e2` came from Raydium CLMM (221 B), Raydium CPMM (170 B, which matches its source's 162 B + 8) and
    three unlabelled programs. DFlow's and OKX's own IDLs define a SwapEvent with that discriminator, but neither
    wrote one in 60 minutes.
  - `bddb7fd34ee661ee` also came from Raydium LaunchLab (147 B).
  - DFlow writes a 3-byte `647230` line in its own frame. In 0.36% of notes it writes a two-part line (4 + 56 B)
    instead; the counts add up to DFlow's 8,807 lines. This is the first multi-part data line seen live, and `parseLogs`
    counts it as `oddData` outside any pump frame.
- **One line per leg?** Yes for single-venue trades: one line in the venue frame, written before the venue's self-invoke
  (`emit_cpi!`). That self-invoke carries `e445a52e51cb9a1d` + the same bytes and writes no line (all 51 samples, 37 with
  events; 19,214 frames). No pump.fun or PumpSwap frame held a multi-part or empty line: their line counts equal the
  events.
  It is **not** true in two cases, so a frame is not a leg:
  - PumpSwap `multi_hop_swap` writes one event per pool hop in one frame: 2 or 3 (53 frames an hour held 111 events;
    every other non-self pump or PumpSwap frame held exactly one line, but one frame held none). Curve hops are separate
    pump frames (`multi_hop_curve_swap`) at depth 3 inside the PumpSwap frame.
  - Docs only: a v3 buy or a curve hop that completes a curve writes `TradeEvent`, `CompleteEvent` and
    `PostCompleteBuyEvent` in one frame, and "the buyer's total is the TradeEvent amounts plus the PostCompleteBuyEvent
    amounts".
- **Depth**: the leg is at depth 2 under the router (8,872 of 9,272 trade events, 96%), at depth 1 when FOMO calls the
  venue itself (PumpSwap 310 events, pump.fun 51), and at depth 3 for curve hops of a multi-hop route (39).

### 4.2 FOMO's footprint

- **The marker (U19, C35)**:
  - logsSubscribe accepted it on all 63 connections.
  - 51 of 51 sampled notes were FOMO trades as s.1 describes them: version 1, account 0 = the FOMO signer, the marker
    read-only among the keys, exactly 2 signers.
  - The FOMO fee account's USDC went up on every success and stayed unchanged on the 4 failures.
  - The user paid no SOL (48/51 unchanged): USDC went down on buys and up on sells.
- **Routers**: DFlow-labelled 58.6%, the OKX-labelled `proVF4...` router 24.8%, Jupiter v6 14.2%, direct calls 2.4%
  (PumpSwap 310 notes, pump.fun 51).
  - The phase 0 shares (2026-11-04) were 54% / 16% / 30%.
  - A top-level program `6JM5ERw7...` (immutable, no IDL) runs one instruction, `prepare_vault`, in 45.8% of notes and
    writes no data.
- **Venues** (share of notes): PumpSwap 45.7%, `BiSoN...` 41.8%, pump.fun curve 15.5%, Meteora DLMM 14.1%, Orca 13.8%,
  Raydium CPMM 13.6%, CLMM 13.5%, DAMM v2 4.1%, LaunchLab 2.2%, AMM v4 and DBC 0.5% each. 57 programs in all.
  - 60.9% of notes hold a pump-family trade event (61.4% of successful ones).
  - The user pays or receives USDC, and most notes also touch other DEXes besides the pump-family leg. That suggests
    USDC-to-WSOL hops before or after it, an inference from venue co-occurrence and balance changes; hop order was not
    traced.
- **A buy as legs** (DFlow, typical), at top level: [ATA create], DFlow `Swap`, [`prepare_vault`], SPL Token (the fee),
  System. Inside DFlow, besides the other venues' hops:
  - pump.fun or PumpSwap `init_user_volume_accumulator`;
  - the trade (`buy_v3` or `buy_exact_quote_in_v3` on a curve; `buy_v2` or `buy_exact_quote_in_v2` on a pool), each
    with its event at depth 2;
  - `close_user_volume_accumulator`.
  That order is from a sample's instruction channel.
  A sell is the same with `sell_v3` (curve) or `sell_v2` (pool) and a SellEvent. On OKX the top level reads
  `CreateAtaWithCloseAuthority` + `SwapTobV3` (or `SwapTob`); on Jupiter, `RouteV2` or `SharedAccountsRouteV2`.
- **The event `user`**: DFlow and Jupiter events name the FOMO user, the second signer (19/19 samples; 2,173 distinct
  users in 4,973 DFlow notes). **OKX-routed events name one shared account in every note** (2,374 notes, 1 distinct; 805
  in the second window, 1). In samples it is never a signer and is off the ed25519 curve. For a quarter of FOMO's
  trades, the user's identity is not in the logs at all.
- **Non-SOL quotes**: **39.1% of curve TradeEvents** (912 of 2,334) are quoted in another token: `sol_amount` 0, amounts
  in `quote_amount`.
  - In samples the quote mints were SPL Token (8 and 6 decimals) and Token-2022 (6 and 8 decimals).
  - Across all curve events, `creator_fee_basis_points` was 30 on 1,465 and 100 on 860. Custom pairs pay 30-100 (s.11);
    which events were the non-SOL ones was not cross-tabulated.
  - The repo's 3f decoder refuses 910 of the 912 as `malformed`.
  - On PumpSwap, the pools sampled outside multi-hop routes were all WSOL pairs.
- **Mayhem**: 38 curve events had `mayhem_mode` true, all with normal fees. No zero-fee mayhem trade appeared among
  FOMO's notes. The 2 zero-fee events were non-SOL, non-mayhem curve trades.
- **Multi-hop**: 89 notes an hour (0.59%), all successful, all OKX-routed (34 of 34 in the second window too). Shapes:
  two pool buys 26, pool sell + curve 20, two pool sells 19, pool buy + curve 16, two pool buys + curve 3, three pool
  buys 3, three pool sells 2.
  - Each hop has its own event. The SOL-side hop charges protocol 5 bps only, the target coin's hop LP 20 + creator, and
    the middle hops nothing. This matches MULTI_HOP_SWAP.md.
  - The middle coin's leg looks exactly like an ordinary SOL trade of that coin, which is the trap C74 names.
  - Sell routes carry no `ix_name`: **21 of the 89 notes (the pool-only sells) have no `multi_hop_swap` string at
    all**. They show only as 2 or 3 SellEvents in one PumpSwap frame.
  - The log order is not the hop order: with a curve hop, the SOL-side SellEvent is logged first.
- **Failed and truncated**:
  - 2.2% of notes failed; Jupiter's 6001 was the largest group. **120 failed notes an hour still carry trade events.**
  - 0 truncated. 3.0% of notes held more than 10,000 B of log text (up to 13,801 B), all complete: the public node's
    limit is set above agave's default. Another provider at the default would truncate about 3%.
  - 0 broken, 0 unknown lines.

### 4.3 Rates, bursts, completeness

- **Rate** (60 minutes from 21:24:31Z): 4.18 notes/s, 29.3 KB/s.
  - Bursts: up to 33 notes and 267 KB in one second, 104 notes in 10 s, 379 in one minute.
  - Note size: median 6,943 B, largest 14,664 B.
  - This is 2.5 times s.11's single 40 s window (1.68/s on a Monday morning) and still under s.1's 54 KB/s planning
    ceiling. Audits put the FOMO signer at 4.8-6.1 tx/s.
- **Flow load**:
  - 146 legs a minute.
  - 331 distinct curve mints + pools per 15 minutes (2,000 is the cap).
  - At most 9 new pools per 5 s batch (median 1): one batched read per 5 s.
- **Coverage**:
  - Within one connection: 96.7-100%, median 99.7%.
  - Across reconnects: 75.7-91.8%, because of the drops below.
- **Drops** (this sandbox):
  - 34 unplanned 1006 closes an hour, 18-271 s apart.
  - Just before each close the notes fell about 5 s behind; that backlog never arrived. Each drop cost about 10 s of
    notes: the median reconnect was 2.5 s, and the chain-time gap exceeded it by 7.6 s.
  - A steady connection runs at the tip (0-7 slots behind `getSlot`).
  - With a second connection open, the main connection dropped twice as often.
  - The longest gap-free spans were 13.7 minutes (the last stretch) and 4.5 minutes; **not one 15-minute window was
    gap-free in the hour**.
  - Cause unknown. s.11's 40 s session closed cleanly, and the VPS has no such proxy. It must be measured there.
- **Duplicates**: none across 36 generations, so there is no replay after a reconnect. A second, identical logsSubscribe
  on one connection returns the same id and delivers each note once, and one unsubscribe ends both (agave v4.4.2 source
  and live, W7).
- **Slot judgement**: notes were at most 8 slots behind the connection's own slot feed. They were up to 60 ahead right
  after reconnects, when the slot feed lagged. No note was more than 150 slots off, and none fell below the
  watermark - 10.
- **Ratios** (13 audits): marker/signer 84.9-90.1%, fee/marker 97.1-107.7%. That is +-3% and +-5% around the medians,
  well inside s.5.4's 20%. A 100-entry page spans only about 18-25 s at today's rate.

### 4.4 DFlow's program id

- DFlow's own sites could not be read: pond.dflow.net, docs.dflow.net and dflow.net all failed (s.7).
- `DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH`'s **on-chain Anchor IDL** (#116) names itself `swap_orchestrator`,
  "DFlow Aggregator program". It lists 15 swap and fee instructions and events `FeeEvent`, `FeeWithdrawalEvent` and
  `SwapEvent` (`40c6...`).
- The account sits at the standard Anchor IDL address, is owned by the program, and its JSON names the same id.
- Helius ("DFlow Program v4") and Bitquery label the same id, citing nothing.
- A community file found by search names a different `DF1ow3...` id for a "declarative swap" orchestrator. That id
  never appeared in 15,036 FOMO notes.
- **MEDIUM**: the chain's self-description plus two consistent labels. HIGH needs DFlow's docs.

### 4.5 Other points s.5.1-s.5.4 assume

- `STREAM_RULES` (`maxMessageChars` 65,536, `logsQueueMax` 5,000), `MAX_LOG_LINES` 2,048 and `LOG_RULES.maxDepth` 9 all
  have wide margins. The largest values seen were 14,664 chars, 33 notes/s, 203 lines and depth 4.
- `EVENT_RULES.maxStringBytes` 64: the longest `ix_name` is 21 (`buy_exact_quote_in_v2`).
- The 3f decoders are SOL-sell decoders: `decodeCurveTradeEvent` refuses non-SOL curve trades, and neither reads a
  BuyEvent. 3g needs its own flow decoders (s.5 below).

## 5. What PHASE3_DESIGN s.3 and s.5.1 to s.5.4 must change

These are recommendations. Nothing was applied; the architect and main session decide.

**s.3 (interfaces)**

1. `VenueEvent` `'pump-trade'`:
   - Add `quoteMint: Address | null` (null = the zero key, SOL), `quoteAmount: bigint`, and `hop: 'single' | 'multi'`
     (from `ix_name === 'multi_hop_swap'`).
   - The decoder must walk `ix_name` and the `shareholders` vec to reach `quote_mint` (291+n+34k) and `quote_amount`
     (323+n+34k).
   - Keep `lamports` only when `quoteMint` is null.
   - Do not reuse `decodeCurveTradeEvent`: its `netOut < 0` check refuses 39% of curve legs.
2. `'swap-buy'`: BuyEvent has `ix_name` at 393. Read the fixed prefix (fields up to 393) and walk the string only if a
   later field is needed. Add `hop` (from `ix_name`). A SellEvent has no `ix_name`, so its `hop` comes from the note
   (rule 9).
3. Add an event kind for `PostCompleteBuyEvent`, joined to the `TradeEvent` before it in the same frame; or mark that
   leg's size incomplete whenever a `CompleteEvent` shares its frame. The docs' buyer total is the sum of the two
   (not yet seen live).
4. `EVENT_RULES` gains the full IDL event lists at `e244b35` (pump 32, PumpSwap 27) as **known non-trade** events,
   which are counted and ignored. "Unknown" means a discriminator outside those lists (0 an hour today).
5. The known length of Buy and Sell events is the SDK layout (41 and 34 fields: +8 B, `quote_transfer_fee`). Otherwise
   `newer` is true on all 6,938 PumpSwap trade events an hour and the 5-in-10-minutes info alert fires constantly.
6. `KnownProgram` gains `'dflow'` (`DF1ow4...`, MEDIUM) and `'okx-router'` (`proVF4...`, MEDIUM, its on-chain IDL's
   name). `FomoTrade` gains `router: 'dflow' | 'okx-router' | 'jupiter-v6' | 'direct' | 'other'`, from the first
   top-level frame that is one of them or a pump venue. This is needed for rule 10, and it lets the DECODE and coverage
   baselines be read per router. Using these ids needs VERIFIED_FACTS' MEDIUM rows accepted for labels only (a
   decision: they never touch money).
7. `FomoLeg` gains `hop: 'single' | 'multi'` and `quote: 'sol' | 'other'`. For an OKX-routed trade, `userTag` is null and
   `completeness.user` is false.
8. `StreamAudit`: the marker page limit, see s.5.4 below.

**s.5.1 (notes and the gap ledger)**

- **Dedupe across `sub`s**: identical params on one connection share one id and never duplicate (agave v4.4.2 and live).
  Rules:
  - Never subscribe the same params twice on one connection.
  - A duplicate ack id is the same subscription: unsubscribing it ends both.
  - The sigTag dedupe still matters for a different subscription that mentions the same transaction (Phase 4's launch
    watcher) and costs little across generations (no replay was seen).
- **Where a `new-generation` gap lies**: the loss starts before the close. The notes in the last about 5 s before a 1006
  close never arrive. So the gap must cover at least [close - 15 s, first note of the new generation], not just the
  moment of the close. Otherwise the window just before a drop is wrongly complete.
- **Window completeness under frequent drops**: at 34 drops an hour no 15-minute window would ever be complete, and 5-
  minute windows only rarely. Options for the architect:
  - (a) make the drop rate on the VPS a gate: a Phase 7 soak measurement and a condition, before 3h wires FOMO_SIGNAL;
  - (b) call a window complete when the stream audit's cross-generation coverage over it is at least 95%, instead of
    "no gap at all";
  - (c) use only 1- and 5-minute windows for entries.
  Recommended: (a), with (b) designed as the fallback. The sandbox's proxy may be the whole cause.
- **Slot judgement** stays: F +- 150 never triggered. The slot feed can trail notes by up to 60 slots right after a
  reconnect, so judging against F alone would be wrong if that lag grows. Prefer the newer of F and the generation's
  highest note slot.

**s.5.2 (logs and trades)**

9. **A leg is one trade event, not one frame.** In a note where any event has `ix_name` `multi_hop_swap`, or a
   PumpSwap frame holds 2 or more trade events, or a pump frame sits inside a PumpSwap frame, every leg is
   `hop: 'multi'`. `ix_name` alone misses the 21 of 89 routes that are pool-only sells. Multi legs never count in
   windows or prices (C74): 0.59% of notes. The middle leg looks like an
   ordinary SOL trade of the middle coin. (Counting only the target leg needs each pool's base and quote mints from
   the pool cache and is not worth it at this share.)
10. **OKX-routed legs** (25% of notes) carry no user. `distinctBuyers`, `distinctSellers` and `topBuyerShareBps` count
    only legs with a user, and the window must say how many legs had none. Otherwise one shared account shows up as
    the "top buyer" of every OKX-traded coin.
11. **Failed notes**: 120 an hour carry trade events from before the failure. Keep "failed counts for health only", and
    add a fixture of a failed note with a TradeEvent and a BuyEvent.
12. **Non-SOL curve legs** (39%) are buys and sells with `lamports` null. The lamport metrics (buy and sell lamports,
    median buy, top-buyer share, identical-size share) cover SOL-quoted legs only, and the snapshot should carry that
    share. DECODE's "size decoded" must count a non-SOL `quoteAmount` as decoded.
13. **Partial legs**: a PumpSwap leg can be part of a split route: 4 of 21 differed from the user's change. A leg's size
    is the venue's part, so it is fine for aggregates. Document it and never call it "the user's trade size".
14. **Fixtures for 3g** (s.7): a DFlow curve buy and sell; a PumpSwap buy (`buy_v2`, 500 B) and sell (449 B); a non-SOL
    curve trade; an OKX trade with the shared user; a 2- and a 3-hop route, including a pool-sell + curve route (no
    `ix_name` on the SellEvent, the curve frame at depth 3); accumulator events in pump frames; a failed note with
    events; DFlow's two-part data line; a CPMM and a LaunchLab `bddb...` outside pump frames. All synthetic from these
    shapes, with no real address.

**s.5.3 (flow)**

- The 2,000-mint cap is ample (331 keys per 15 minutes).
- Keep a separate pool-to-mint cache of at least 1,024 entries for flow. The mapping never changes, and the pool
  reader's 256-entry `keyCache` serves a different purpose. One batched read per 5 s is enough (at most 9 new pools).
- The sybil metrics are lamport-based (rule 12): say so in the snapshot.

**s.5.4 (health)**

- **The stream audit's page**: at 4.2 notes/s, a limit-100 page spans only about 18-25 s, about a sixth of each 2-minute
  cycle, and usually misses the seconds lost at a drop. Recommended: the marker page at limit 1,000 (about 224 KB, 3-4
  minutes, 1.9 KB/s at a 2-minute cadence; the s.9 row changes), with the signer and fee pages left at 100 (ratio noise
  of a few percent against the 20% rule).
- **Coverage thresholds**:
  - Within a connection the median was 99.7% (minimum 96.7%), so 95% for "degraded" fits.
  - Across this sandbox's drops coverage was 76-92%: degraded most of the time, and under 80% in 2 of 13 audits (not
    consecutive).
  - On a VPS that drops like this, FOMO_SIGNAL would flap. Again a VPS measurement.
- **Baselines**: learned, as designed. The observed marker/signer (87%) and fee/marker (105%) ratios are stable to a
  few percent. The 2-hour warm-up is fine. The per-minute rate swings 145-379 within an hour, so "rate-low" at 30% of
  baseline for 10 minutes is safe.
- **DECODE**: the denominator is pump-family legs, after excluding the known non-trade events (rule 4) and failed notes.
  A non-SOL leg counts as decoded.
- **VENUE_CHANGED (b)**: count only discriminators outside the IDL lists, never `newer` and never the known non-trade
  events. As written it would fire within minutes on the accumulator events.
- **s.9's stream row**: 29.3 KB/s at 4.18 notes/s (one hour, Sunday evening), 44 KB/s minute peak, 267 KB in one
  second. The 54 KB/s ceiling stands.

## 6. Still UNVERIFIED

- **DFlow's program id from DFlow**. To confirm: allow pond.dflow.net or docs.dflow.net, or the owner reads DFlow's docs.
- **The OKX router's id from OKX's docs** (self-description only).
- **What `6JM5ERw7...` (`prepare_vault`) and `BiSoN...` are** (no IDL, no source found).
- **A completing v3 buy's three events live**, and a curve hop that completes a curve (docs only). To confirm: a longer
  recording until a CompleteEvent appears.
- **The drop rate and its cause on the VPS**. To confirm: a WebSocket soak there, or from the owner's PC without the
  sandbox proxy.
- **The public node's exact log limit** (only "above 13,801 B").
- **The FOMO rate over a full day and at peak**: one Sunday-evening hour; the baselines are learned anyway.
- **Whether the 4 differing pool legs are split routes**, and the one base-vault mismatch.
- **The 35-field TradeEvent**: not seen; presumed gone, kept only as a prefix-rule fixture.

## 7. Blocks met

- **DFlow's sites**: `curl` to docs.dflow.net, pond.dflow.net and dflow.net got the proxy's `connect_rejected` (HTTP
  403). WebFetch of docs.dflow.net returned ENOTFOUND. None was retried.
- **github.com web pages** returned 403; git over HTTPS worked.
- **The guard hook** blocked one command that contained `env` in a pipeline (meant to read the proxy settings). It was
  not retried; the proxy README was read with the Read tool instead.
- **W4's duplicate test** was spoiled by a drop; W7 repeated it cleanly.
- **The main recorder's sample quota** for truncated notes stayed empty, because there were none.
