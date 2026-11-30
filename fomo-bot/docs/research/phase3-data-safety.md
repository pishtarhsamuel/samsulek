# Phase 3 research: data and safety (ingest, fomo, venues, safety)

Researcher: `researcher` (Claude, read-only). Checked 2026-11-30; live calls 09:01-09:11Z from the cloud sandbox
(shared egress IP; every HTTP answer said `x-rpc-node: pit186`). The facts are in `docs/VERIFIED_FACTS.md` section 11.
This note gives the sources, the method, the redacted live answers, what changed since sections 1, 3, 5 and 10, and what
the Phase 3 design (ARCHITECTURE s.2 ingest/, fomo/, safety/, venues/; s.13; CHAIN_DESIGN s.30.4 and s.33) must not
assume. Nothing was signed, no key or wallet was made, FOMO's app and API were never contacted, and no user's wallet
address or transaction signature is in this note or in any file written.

## Sources (exact versions)

- Transaction format: crates `solana-message` 5.0.0 (`src/versions/v1/{mod,message,config}.rs`, `src/versions/mod.rs`) and
  `solana-transaction` 5.0.0 (`src/versioned/mod.rs`) from static.crates.io, sha256 `904166464d72cad4...2ae12ebe` and
  `29242fe2ba04e84a...f0f47799`, equal to agave `v4.4.0` Cargo.lock (the tag s.10 used); also `solana-short-vec` 3.3.0
  (`c75782529cc45211...8fd36ef08c57c36`, equal), `solana-instruction-error` 3.0.0 (`1d45854131ca87ba...be961c85338`, as
  s.10), `spl-token-group-interface` 0.7.2 (`841cbd6f2322d027...564026e22`, equal; TokenGroup and TokenGroupMember).
  SIMD-0385 "Transaction V1 Format" (status Activated) and SIMD-0266 "p-token" (status Activated) from
  github.com/solana-foundation/solana-improvement-documents at `7a56bc9241056930caa2312bf0c8790a6799bccf` (2026-11-27).
- agave `v4.4.0` files via raw.githubusercontent.com: account-decoder/src/{parse_token,parse_token_extension}.rs,
  program-runtime/src/{stable_log,cpi,invoke_context}.rs.
- pump.fun: github.com/pump-fun/pump-public-docs at **`e244b35ba70864c029411e81ed1bbd4dee4d2926`** (2026-11-28), diffed
  against `639b87f` (the commit s.3 used): idl/pump.json, pump_amm.json, pump_fees.json, README.md,
  docs/{BLOCK0_TAX,FEE_RECIPIENT_ROTATION,PUMP_PROGRAM_README,PUMP_SWAP_README,HOLDER_REWARDS_README}.md,
  docs/instructions/{SELL,TRADE_V3}.md.
- Raydium CPMM: github.com/raydium-io/raydium-cp-swap at `3d69122790e97cd6aff24e8ba95940793773f58c` (2026-11-01; no
  commit since) programs/cp-swap/src/{lib.rs, instructions/swap_base_input.rs, states/{pool,config,events}.rs,
  curve/fees.rs, utils/token.rs}; Raydium's published IDL github.com/raydium-io/raydium-idl at `e7e0c96` (2026-05-18)
  raydium_cpmm/raydium_cp_swap.json.
- Token-2022: github.com/solana-program/token-2022 at `bc43ebc66a505e2185701214311064e5a8e189a3` (2026-11-28), diffed
  against `f052d0a` (s.5): interface/src/{extension/mod.rs, extension/*/mod.rs, error.rs}; the crate agave links,
  `spl-token-2022-interface` 3.1.1 (`821d96d034ea31c4...b55771086c5030d86`, equal to agave v4.4.0's lock).
- SPL Token: github.com/solana-program/token at `38de8d10be18f0d58d764aba768258c697a9984b` (2026-11-25):
  interface/src/{state,error}.rs, pinocchio/interface/src/error.rs; crate `spl-token-interface` 3.0.0 (agave's lock).
- Anchor: github.com/solana-foundation/anchor at `0856c92120da353094266f6567a18c7c433e3ae1` (2026-11-25):
  lang/error/src/lib.rs, lang/src/event.rs.
- Solana docs source: github.com/solana-foundation/solana-com at `69ba2cf91c5db558641ba6e3702bf5a5d38f8e85`
  (2026-11-30), apps/docs/content/docs/en/tokens/extensions/*.mdx (solana.com itself answered 429).
- Local: Node 24.22.3 (the pinned 26.13.0 is not installed in this session), scripts in the session scratchpad
  `phase3-research/scripts/` (lib.mjs, borsh.mjs, selftest.mjs, live1.mjs to live7.mjs, idl_summary.py,
  token_errors.py, doc_lines.py), outputs in `phase3-research/out/` (never in git). Downloads in their own folders,
  read as data only (Python with `-I`).

## Method

1. Read the v1 serializer and deserializer in the two crates whose hashes equal agave v4.4.0's lock; read SIMD-0385.
2. Diffed the pump docs repo against `639b87f`, summarised each IDL with a script (instruction and event
   discriminators, account lists, struct fields, fixed sizes); checked that IDL discriminators follow the Anchor rule
   (`sha256("global:<ix>")`, `"event:<Name>"`, `"account:<Name>"`, first 8 bytes) by computing a few.
3. Diffed token-2022 against `f052d0a`; listed every ExtensionType, its level, its size (struct fields) and the
   account-length rules; compared the TokenError enums of Token-2022 (head and crate 3.1.1), SPL Token and p-token.
4. Live, read-only, spaced 2-4 s, 30-45 s timeouts, a 4 MB decoded-byte cap, `redirect: 'error'`: 22 HTTP requests
   and one WebSocket session (table below). PDAs were derived locally (sha256 plus an ed25519 decompression test
   written for the scratch script); the self-test reproduced 5 PDAs recorded in s.3 and phase 0 (pump Global, mint
   authority, PumpSwap global_config, both FeeConfigs) and Token-2022's ProgramData address.
5. The two simulations (#15, #16) are unsigned legacy transactions with one 64-byte zero signature, `sigVerify: false`,
   `replaceRecentBlockhash: true`, `innerInstructions: true`. Their fee payer is Raydium CPMM config #0's `fund_owner`,
   a Raydium protocol wallet read from that public config (System-owned, funded): no user's wallet, nothing signed.
   The pump fee recipients were the first choice but are program-owned, so they cannot pay fees.
6. Redaction: the scripts print only counts, sizes, shapes, booleans and public program, mint or protocol accounts.
   The one user transaction read (U18) was picked from the stream inside the script; its signature was held in memory,
   compared and dropped, and never printed or saved. Token-account addresses from holder queries were never printed.

## Live calls (all HTTP 200)

| # | Request | Answer (redacted) | Bytes | ms |
|---|---|---|---|---|
| 1 | getMultipleAccounts, 6 programs (base64) | each 36 B, owner the upgradeable loader, ProgramData = the derived PDA | 1,342 | 532 |
| 2 | getMultipleAccounts, their ProgramData (slice 0..45) | last deploy slot and upgrade authority (table in s.3 below) | 1,458 | 2,909 |
| 3 | getMultipleAccounts, pump Global, 2 FeeConfigs, PumpSwap GlobalConfig, CPMM AmmConfig 0..19, 8 fee recipients | decoded with the IDLs (s.3 below) | 25,376 | 2,804 |
| 4-9 | getBlockTime x 6 (the deploy slots) | times in s.3 below | 45 each | 216-679 |
| 10 | getProgramAccounts T22, memcmp mint@0 + memcmp `[2]`@165, **no dataSize**, slice 0/0 | 2 accounts, both 170 B | 558 | 446 |
| 11 | getProgramAccounts T22, dataSize 170 + memcmp mint@0 | 2 accounts | 558 | 73 |
| 12 | getProgramAccounts SPL Token, dataSize 165 + mint@0 + owner@32 (a curve PDA) | 1 account | 330 | 73 |
| 13 | getMultipleAccounts, CPMM AmmConfig 0..59 | 26 exist (0..25) | 12,668 | 56 |
| 14 | getMultipleAccounts, two Raydium protocol wallets (slice 0/0) | System-owned, funded | - | - |
| 15 | simulateTransaction, System transfer of 0 lamports payer to payer | success shape (U15) | 609 | 67 |
| 16 | simulateTransaction, Token-2022 TransferChecked of 1 unit from a curve's token account, wrong authority | InstructionError shape | 1,540 | 50 |
| WS | logsSubscribe `{mentions: [marker]}`, confirmed, 40 s, then logsUnsubscribe | 67 notifications | 514,330 total | ack 41 |
| 17 | getTransaction (one notified transaction, base64, version 1) | v1 layout check (U18) | 21,133 | 309 |
| 18-19 | getSignaturesForAddress (marker, signer), limit 300 | rates only | ~68,000 each | 266, 1,011 |
| 20 | getMultipleAccounts, p-token feature gate and source account | activated_at 419,472,000 | 273 | 1,339 |
| 21 | getMultipleAccounts, 2 bonding curves of public mints | sizes 166 and 150 | 840 | 445 |
| 22 | getMultipleAccounts, PYUSD, BERN, a pump create_v2 mint, USDC | TLV types and lengths | 2,911 | 420 |

getProgramAccounts answers (10-12) came from the envoy-fronted pool, `apiVersion` 4.3.0-beta.2, header method limit 10
(as s.10); simulate answers from 4.4.2 (limit 150).

## 1. U18: the version 1 transaction layout

Wire format (solana-transaction 5.0.0 `SchemaRead for VersionedTransaction`, solana-message 5.0.0 `v1::Message`,
SIMD-0385), byte offsets from the start of the transaction:

```text
0        VersionByte 0x81 (129 = MESSAGE_VERSION_PREFIX 0x80 | 1)
1..4     LegacyHeader: num_required_signatures, num_readonly_signed, num_readonly_unsigned (u8 each)
4..8     TransactionConfigMask u32 LE: bits 0-1 priority fee (both or neither; u64), bit 2 CU limit (u32),
         bit 3 loaded-accounts-data-size limit (u32), bit 4 heap size (u32); any other bit = invalid
8..40    lifetime specifier (recent blockhash)
40       NumInstructions u8 (max 64)      41  NumAddresses u8 (max 64)
42..     Addresses [32] x NumAddresses (no lookup tables in v1; fee payer first, signers first)
..       ConfigValues in bit order: priority fee u64, CU limit u32, loaded-data limit u32, heap u32
..       InstructionHeaders [(program index u8, account count u8, data length u16 LE)] x NumInstructions
..       InstructionPayloads, per instruction: account indexes [u8], then data
..end    Signatures [64] x num_required_signatures, no length prefix, nothing after them
```

- The signatures are at the **end**: `Signatures[i]` signs every byte before the Signatures field (the message
  including the 0x81 byte) with `Addresses[i]`. SIMD: "The transaction must not contain trailing data after the
  signatures field. There are no padding fields." The transaction's id (what getSignaturesForAddress and
  logsNotification report) is `Signatures[0]`, the fee payer's.
- The reader peeks the first byte: top bit clear means legacy/v0 (the byte is the compact-u16 signature count, then the
  message), exactly 0x81 means v1, anything else is "invalid transaction discriminator".
- Limits: size 4,096 B; signatures 12; addresses 64; instructions 64; accounts per instruction 255; data per
  instruction u16; heap a multiple of 1,024 in 32-256 KiB. Sanitize also refuses duplicate addresses, a program index
  of 0 (the fee payer) or past the addresses, any account index past the addresses, `num_readonly_signed >=
  num_required_signatures`, and fewer addresses than `num_required_signatures + num_readonly_unsigned`.
- So a decoder that is handed a signature S can check the transaction carries it: for v1, n = byte 1, the message is
  bytes `0..len-64n`, and `bytes[len-64n .. len-64n+64]` must equal S (and the parse must end exactly at `len-64n`).
  For legacy/v0 the first signature is bytes `1..65`.

Live check (one notified FOMO trade, getTransaction base64 with version 1): `version: 1`, first byte 0x81, 1,599
bytes, header `[2,0,17]`, mask 15 (priority fee, CU limit, loaded-data limit; no heap), 37 addresses, 3 instructions
(DF1ow4..., SPL Token, System at the top level), message 1,471 bytes, then exactly 128 bytes = 2 signatures;
**Signatures[0] equals the signature asked for**; both ed25519 signatures verify over bytes 0..1,471 (and not without
the 0x81 byte); the marker is address 31, in the read-only unsigned group; `meta.preBalances` has 37 entries and
`loadedAddresses` is empty; `meta.fee` = 5,000 x 2 + priority fee; the notification's logs equal `meta.logMessages`.

## 2. logsSubscribe on the FOMO marker (ARCHITECTURE s.13's first Phase 3 check)

`{"jsonrpc":"2.0","id":1,"method":"logsSubscribe","params":[{"mentions":["jitodontfront1111111111111111111TradeonFomo"]},{"commitment":"confirmed"}]}`
on `wss://api.mainnet-beta.solana.com/` (Node 24 WebSocket through the sandbox proxy, `NODE_USE_ENV_PROXY=1`):

- Accepted: ack `{"jsonrpc","result":<number>,"id"}` after 41 ms; no extensions negotiated. An address with no
  account works as a `mentions` filter. logsUnsubscribe answered `true`; close 1000, clean.
- 40 s window (09:05:03-09:05:43Z, a Monday): **67 notifications, 1.68/s**; 2 failed (`err` not null); 0 other
  messages; 46 distinct slots over a span of 146; no duplicate signature. Message bytes min/median/p90/max
  3,816 / 7,560 / 9,841 / 11,332 (12.6 KiB/s); log lines 50 / 95 / 156 (min / median / max).
- Notification shape, exactly: `{jsonrpc, method: "logsNotification", params: {result: {context: {slot}, value:
  {signature, err, logs}}, subscription}}`, `subscription` equal to the ack's id (as s.9).
- Cross-check by HTTP right after: the marker's newest 300 signatures spanned 168 s (1.79/s, 4 failed); the FOMO
  signer's 300 spanned 132 s (2.27/s); 211 of the 300 marker entries were also in the signer's list (different
  windows: indicative). Phase 0 measured 3.69-4.41/s for the marker at 09-13Z on 2026-11-03/04, so FOMO activity at
  this hour is about half of then (one window each: MEDIUM).

## 3. Venues: pump.fun, PumpSwap, Raydium CPMM

Programs (live #1, #2, #4-9; s.3 and phase 0 for comparison):

| Program | Id | Last deploy (slot, time) | Upgrade authority | Since s.3 |
|---|---|---|---|---|
| pump.fun curve | `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P` | 474,715,515, **2026-11-27T22:20:22Z** | `7gZufwwAo17y5kg8FMyJy2phgpvv9RSdzWtdXiWHjFr8` | redeployed (s.3: 2026-10-19): block 0 tax |
| PumpSwap | `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA` | 471,854,493, 2026-11-20T19:28:12Z | same | redeployed |
| pump fees | `pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ` | 471,854,409, 2026-11-20T19:27:54Z | same | redeployed |
| Raydium CPMM | `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C` | 463,522,946, 2026-10-31T02:37:24Z | `FytDrVzDybM1TwFQPGb8qaxZR7dBCzNeqT3vtQsceZQK` | not recorded before |
| Token-2022 | `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` | 460,497,271, 2026-10-23T15:39:54Z | `AeLmXCbPaQHGWRLr2saFsEVfmMNuKnxRAbWCT9P5twgz` | unchanged |
| SPL Token | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | 419,472,000, 2026-05-13T12:39:34Z | **none (immutable)** | s.9/s.10 left it UNVERIFIED |

SPL Token is **p-token**: the SIMD-0266 feature account `ptokFjwyJtrwCa9Kgo9xoDS59V4QccBGEaRFnRPnSdP` (owner
`Feature111...`) holds `activated_at` 419,472,000 = the first slot of epoch 971 = the program's last deploy slot, and
the p-token source account `ptok6rngomXrDbWf5v5Mkmu5CEbB51hzSCPDoj9DrvF` no longer exists (consumed by the migration).
SIMD-0266 calls it a drop-in replacement with the same instructions and account layouts; its TokenError list (0-19) is
identical to SPL Token's.

### pump.fun changes since `639b87f` (two commits)

- `bc35796` (2026-11-21) **protocol fee recipient rotation**: 8 new recipients for the curve and PumpSwap, the old ones
  stopped working after 2026-11-25 (docs/FEE_RECIPIENT_ROTATION.md lists them). Live: `Global.fee_recipient` plus
  `Global.fee_recipients[7]` and PumpSwap `GlobalConfig.protocol_fee_recipients[8]` are exactly those 8; each is owned
  by the pump fees program (10 bytes of data), not by the System Program. Mayhem (reserved) and buyback recipients
  unchanged.
- `e244b35` (2026-11-28) **block 0 tax**: an extra protocol fee on curve trades in a coin's creation slot by anyone but
  `BondingCurve.tax_exempt_creator`, rate `Global.block0_tax_bps` (bytes 1,096..1,104). "The tax is currently 0 and
  stays 0 until further notice"; live **0**. It applies when `slot <= created_at_slot && user != tax_exempt_creator`,
  is added to the protocol rate (creator fee unchanged), and is reported in `TradeEvent.block0_fee` (inside `fee`).
  No interface change for trade instructions. Sizes: `Global` 1,096 -> **1,104** B (live 1,104), `BondingCurve` 166 ->
  **206** B; older curves stay shorter until a trade grows them (the trader pays about 0.00028 SOL of rent). Live: two
  curves of public mints are 166 B (created 2026-11-04) and 150 B (a legacy graduated coin), same discriminator.
- IDL fields appended (prefix unchanged): `TradeEvent` + `quote_transfer_fee`, `block0_fee` (35 -> 37 fields);
  `BondingCurve` + `created_at_slot`, `tax_exempt_creator`; `Global` + `min_configurable_creator_fee_bps`,
  `block0_tax_bps`; `PostCompleteBuyEvent` + `block0_fee`. New instruction `set_block0_tax_bps`; new errors 6110-6113.
  The docs' rule for every pump account: "accounts written before a field existed are shorter; read the missing
  trailing fields as 0 / false / Pubkey::default()".
- `pump_amm.json` and `pump_fees.json` are unchanged since `639b87f` (last change 2026-10-13).

### pump.fun and PumpSwap: what the decoders and venues need (IDL at `e244b35`)

Anchor discriminators (first 8 bytes of sha256; checked by hand for buy, sell, TradeEvent, BondingCurve). Event sizes
below exclude the 8-byte discriminator; account sizes include it:

| Program | Instruction / event / account | Discriminator (hex) | Accounts / size |
|---|---|---|---|
| pump | buy / sell (legacy, SOL) | `66063d1201daebea` / `33e685a4017f83ad` | 16 / 14 |
| pump | buy_exact_sol_in | `38fc74089edfcd5f` | 16 |
| pump | buy_v2 / sell_v2 / buy_exact_quote_in_v2 | `b817ee6167c5d33d` / `5df6823ce7e940b2` / `c2ab1c46684d5b2f` | 27 / 26 / 27 |
| pump | buy_v3 / sell_v3 / buy_exact_quote_in_v3 | `07051dc4f5176550` / `1c92de7726c469d5` / `e1f7501ed5b38488` | 17 each |
| pump | create / create_v2 | `181ec828051c0777` / `d6904cec5f8b31b4` | 14 / 16 |
| pump | TradeEvent (log and self-CPI) | `bddb7fd34ee661ee` | 37 fields, variable (string `ix_name`, `Vec<Shareholder>`) |
| pump | CreateEvent / CompleteEvent / PostCompleteBuyEvent | `1b72a94ddeeb6376` / `5f72619cd42e9808` / `6fb06d8b316cd5fb` | - / 136 / 232 B |
| pump | BondingCurve / Global (accounts) | `17b7f83760d8ac60` / `a7e8e8b1c86c727f` | 206 / 1,104 B (older curves shorter) |
| PumpSwap | buy / sell / buy_exact_quote_in | `66063d1201daebea` / `33e685a4017f83ad` / `c62e1552b4d9e870` | 23 / 21 / 23 |
| PumpSwap | buy_v2 / sell_v2 / multi_hop_swap | `b817ee6167c5d33d` / `5df6823ce7e940b2` / `2b644913e9f66f94` | 17 / 17 / 16 |
| PumpSwap | BuyEvent / SellEvent / CreatePoolEvent | `67f4521f2cf57777` / `3e2f370aa503dc2a` / `b1310cd2a076a774` | 40 fields (variable) / 433 B / 336 B |
| PumpSwap | Pool / GlobalConfig (accounts) | `f19a6d0411b16dbc` / `95089ccaa0fcb0d9` | 287 B by IDL (older pools shorter) / 949 B (live) |
| pump fees | FeeConfig | `8f3492bbdb7b4c9b` | allocated 4,097 B; content 177 B (curve), 2,097 B (PumpSwap) |
| Anchor | self-CPI event prefix (`EVENT_IX_TAG`, `sha256("anchor:event")`) | `e445a52e51cb9a1d` | then the event discriminator and Borsh data |

The same instruction names on pump and PumpSwap have the same discriminators (`buy`, `sell`, `buy_v2`, `sell_v2`): a
decoder must key on (program id, discriminator).

Trade instruction choice for the sell probe: docs/instructions/TRADE_V3.md: `buy_v3`, `buy_exact_quote_in_v3`,
`sell_v3` "do the same trades as ... v2, with 17 accounts instead of 27 or 26. Prices, slippage checks and fee
amounts are the same"; they pass no fee recipient (protocol and creator fees stay on the curve until swept), so the
11-25 rotation cannot break them; they work for SOL, USDC and pump-coin pairs and mayhem coins, but **fail on cashback
coins** (`CashbackCoinNotSupported` 6094; v2 still works). v2 and legacy keep working.

Fees, live 2026-11-30 (slot 475,704,039):

- Curve FeeConfig: flat, the single tier (threshold 0), its single stable tier and exotic all **lp 0 / protocol 95 /
  creator 30 bps = 1.25%**: unchanged from s.3. `Global.fee_basis_points` 95 and `creator_fee_basis_points` 5 are the
  legacy fields; the FeeConfig governs.
- New per-coin creator fee for custom pairs (quote other than SOL or USDC): `BondingCurve.creator_fee_bps` in
  `max(1, Global.min_configurable_creator_fee_bps = 30) ..= max_configurable_creator_fee_bps = 100`; 0 means the
  schedule. PumpSwap carries it to `Pool.creator_fee_bps`; `GlobalConfig.max_configurable_creator_fee_bps` = **300**.
  So a custom-pair coin can cost 0.95% + up to 1.00% on the curve, and up to 3% creator fee in its pool.
- PumpSwap FeeConfig `fee_tiers`: the same 25 market-cap tiers as s.3 (1.25% = 2/93/30 below 420 SOL, ... 0.30% =
  20/5/5 from 98,240 SOL); flat 25/5/0 (0.30%) and exotic 20/5/5 (0.30%) as s.3. **New in our records:
  `stable_fee_tiers`**, 25 tiers with the same rates on thresholds 0, 59,000,000,000, 300,000,000,000, ...
  20,000,000,000,000; by the IDL names (`get_fees_with_quote_mint`) these most likely apply to pools quoted in a
  stablecoin, thresholds in quote base units (59,000 USDC at 6 decimals): MEDIUM, the selection rule is not
  documented. `get_fees(is_pump_pool, market_cap_lamports, trade_size_lamports)` exists as an instruction (it could be
  simulated to read the exact fees; not tried).
- `Global`: initial virtual SOL 30 SOL, virtual tokens 1,073,000,000,000,000, real tokens 793,100,000,000,000, supply
  1,000,000,000,000,000 (as phase 0); `initial_virtual_quote_reserves` 4,292,000,000; migration fee 15,000,001
  lamports; buyback 5,000 bps of the protocol fee; `max_curve_depth` **5** (phase 0: 2).
- PumpSwap quotes use effective quote reserves = quote vault balance + `Pool.virtual_quote_reserves` (i128; "0 on all
  pools today", PUMP_SWAP_README).

### Raydium CPMM (source `3d69122`, IDL `e7e0c96`, live)

- Swap instructions: `swap_base_input(amount_in, minimum_amount_out)` `8fbe5adac41e33de`, `swap_base_output(max_amount_in,
  amount_out)` `37d96256a34ab4ad`, 13 accounts each: payer (signer), authority (PDA `["vault_and_lp_mint_auth_seed"]`
  per AUTH_SEED in source), amm_config, pool_state (w), input/output token accounts (w), input/output vaults (w),
  input/output token programs, input/output mints, observation_state (w).
- `SwapEvent` `40c6cde8260871e2` via `emit!` (a "Program data:" log line, not self-CPI), 162 B after the discriminator: pool_id,
  input/output_vault_before, input/output_amount, input/output_transfer_fee, base_input, input/output_mint, trade_fee,
  creator_fee, creator_fee_on_input. **No user field.** Its discriminator is `sha256("event:SwapEvent")`, the same 8
  bytes phase 0 recorded for DFlow's self-CPI event (fomo row 27): any program's event named SwapEvent has it.
- PoolState (`f7ede3f5d7c3de46`, zero-copy packed, 637 B): price reserves are each vault balance **minus** the pool's
  protocol, fund and creator fee counters (`vault_amount_without_fee`); `status` bit 2 disables swaps; `open_time`;
  the creator fee applies only when `enable_creator_fee`; `creator_fee_on` 0 both / 1 token0 / 2 token1.
- Fee math (curve/fees.rs): denominator 1,000,000; trade fee and creator fee rounded **up**, protocol and fund (shares of
  the trade fee) rounded down. Token-2022 transfer fees are taken from the input before the curve and from the output
  after it (`get_transfer_fee`); output below `minimum_amount_out` after the transfer fee is ExceededSlippage (6005).
- Token-2022 mints are accepted at pool creation only with extensions in {TransferFeeConfig, MetadataPointer,
  TokenMetadata, InterestBearingConfig, ScaledUiAmount}, unless an admin "support mint associated" PDA exists for the
  mint (utils/token.rs `is_supported_mint`). Freeze authority is not checked.
- AmmConfig (`daf42168cbcb2b6f`, 236 B): live **26 configs, indexes 0-25** (PDA `["amm_config", u16 big-endian]`). All:
  protocol 120,000 (12% of the trade fee), fund 40,000 (4%), creator-fee share 50,000 (5% of the creator fee to the
  protocol: the `creator_fee_share_rate` field, which Raydium's published IDL still calls padding), pool creation fee
  0.15 SOL, creation enabled. Trade / creator rates (x 1e-6): 0: 2,500 / 500; 1: 10,000 / 500; 2: 20,000 / 500; 3:
  40,000 / 500; 4: 5,000 / 500; 5: 3,000 / 500; 6: 15,000 / 500; 7: 25,000 / 500; 8: 2,500 / 5,500; 9: 2,500 / 7,500;
  10: 5,000 / 4,000; 11: 2,500 / 10,000; 12: 3,000 / 12,000; 13: 300 / 9,700; 14: 7,500 / 5,000; 15: 5,000 / 7,500; 16:
  50 / 14,950; 17: 4,000 / 8,500; 18: 7,000 / 8,000; 19: 3,500 / 6,500; 20: 2,500 / 12,500; 21: 2,000 / 19,000; 22:
  2,000 / 11,100; 23: 2,000 / 21,053; 24: 2,500 / 17,500; 25: 2,000 / 20,500. s.3's values for 0-5, 11, 13 and 15 still
  hold; the creator rate counts only on pools with `enable_creator_fee`.

## 4. Token safety (safety/)

### Layouts (SPL Token = p-token, and Token-2022's base)

- Mint, 82 B: `mint_authority` COption (u32 tag 0/1 + 32) 0..36; `supply` u64 36..44; `decimals` 44; `is_initialized`
  45; `freeze_authority` COption 46..82. A COption tag other than `[0,0,0,0]` or `[1,0,0,0]` is invalid data.
- Account, 165 B: `mint` 0..32; `owner` 32..64; `amount` u64 64..72; `delegate` COption 72..108; `state` 108
  (0 uninitialized, 1 initialized, 2 frozen); `is_native` COption<u64> 109..121; `delegated_amount` 121..129;
  `close_authority` COption 129..165. Multisig 355 B.
- Token-2022 with extensions: base state, zero padding up to 165 (a mint's bytes 82..165 must be zero), the
  AccountType byte at **165** (1 mint, 2 account), then TLV entries from 166: u16 LE type, u16 LE length, value. An
  account that would be exactly 355 B gets 2 more bytes (357), so a Token-2022 mint or account is never 355 B. A plain
  Token-2022 account with no extension is exactly 165 B with no type byte.
- Live TLV parse: PYUSD 866 B = `3:32 12:32 1:108 4:65 16:129 14:64 18:64 19:174`; BERN 278 B = `1:108`; a pump
  create_v2 mint 391 B = `18:64 19:153` (authorities in both zero); USDC 82 B (SPL); padding zero and type byte 1 in
  each Token-2022 mint.

### The 29 extension types (token-2022 `bc43ebc`, identical to `f052d0a` and to crate 3.1.1 that agave v4.4.0 links)

Size = value bytes (TLV adds 4). Level M = mint, A = account. "Required on accounts" = what InitializeAccount adds
for that mint extension.

| # | Type | Lvl | Size | What it lets someone do to a holder | Verdict basis (s.5 table) |
|---|---|---|---|---|---|
| 0 | Uninitialized | - | 0 | padding | ignore |
| 1 | TransferFeeConfig | M | 108 | withhold up to 100% of every transfer (`transfer_fee_basis_points` <= 10,000); a new fee starts 2 epochs later; required on accounts: 2 | TAX |
| 2 | TransferFeeAmount | A | 8 | withheld fees block closing the account | follows 1 |
| 3 | MintCloseAuthority | M | 32 | close the mint at zero supply | authority |
| 4 | ConfidentialTransferMint | M | 65 | hidden balances | blinds holder checks |
| 5 | ConfidentialTransferAccount | A | 295 | hidden balance | follows 4 |
| 6 | DefaultAccountState | M | 1 | new accounts start **frozen** (value 2); the freeze authority can flip it | FREEZE |
| 7 | ImmutableOwner | A | 0 | none (on every ATA) | ok |
| 8 | MemoTransfer | A | 1 | owner's own setting | ok |
| 9 | NonTransferable | M | 0 | **no transfer ever**; required on accounts: 13 and 7 | UNSELLABLE |
| 10 | InterestBearingConfig | M | 52 | UI-only interest, rate authority | distorts prices |
| 11 | CpiGuard | A | 1 | owner's own setting | ok |
| 12 | PermanentDelegate | M | 32 | **transfer or burn from any holder** ("token account owners cannot revoke", Solana docs) | CONFISCATE |
| 13 | NonTransferableAccount | A | 0 | marker of 9 | follows 9 |
| 14 | TransferHook | M | 64 | a program runs on every transfer and can **fail it**; authority can re-point `program_id`; required on accounts: 15 | HOOK, RE-POINT |
| 15 | TransferHookAccount | A | 1 | marker of 14 | follows 14 |
| 16 | ConfidentialTransferFeeConfig | M | 129 | encrypted withheld fees | with 4 |
| 17 | ConfidentialTransferFeeAmount | A | 64 | encrypted withheld fees | with 4 |
| 18 | MetadataPointer | M | 64 | authority can **re-point** the metadata | RE-POINT |
| 19 | TokenMetadata | M | variable | update authority can rename | impersonation |
| 20 | GroupPointer | M | 64 | re-point | RE-POINT |
| 21 | TokenGroup | M | 80 | cosmetic | authority |
| 22 | GroupMemberPointer | M | 64 | re-point | RE-POINT |
| 23 | TokenGroupMember | M | 72 | cosmetic | ok |
| 24 | ConfidentialMintBurn | M | 196 | hidden supply | blinds supply checks |
| 25 | ScaledUiAmount | M | 56 | UI multiplier changed at once (raw amounts unchanged) | distorts prices |
| 26 | Pausable | M | 33 | **stop all transfers, mints and burns**; required on accounts: 27 | PAUSE |
| 27 | PausableAccount | A | 0 | marker of 26 | follows 26 |
| 28 | PermissionedBurn | M | 32 | burns need the authority's co-signature | authority |

Sizes: struct fields at `bc43ebc` and in spl-token-group-interface 0.7.2 (an address or nullable address 32, u64 8,
u16 2, bool 1, i64 timestamp 8, i16 rate 2, f64 8, ElGamal pubkey 32, ElGamal ciphertext 64, AE ciphertext 36); live
for 1, 3, 4, 12, 14, 16, 18; the official JS client's constants for 4 (65) and 5 (295), which also fix the ciphertext
sizes used for 17 and 24. The mint's base `freeze_authority` (freeze any holder
account) and `mint_authority` (inflate) are outside the TLV. Unknown types: agave v4.4.0's jsonParsed decoder still
drops the whole extension list when `get_extension_types()` fails (`unwrap_or_default()`, parse_token.rs lines 34 and
71), as s.5 says; it knows all 29 types (crate 3.1.1).

### Holder queries (CHAIN_DESIGN s.30.4c)

- SPL Token (p-token): every token account is exactly 165 B: one query, `dataSize 165` + memcmp mint at 0.
- Token-2022: an ATA is 165 + 1 + 4 (ImmutableOwner) = **170**; with the account extensions a mint forces: +12
  (TransferFeeAmount) = 182, +4 (PausableAccount) = 174, +5 (TransferHookAccount) = 175, NonTransferable 174, and sums
  (fee + pause 186, fee + hook 187, hook + pause 179, all three 191); owners may add MemoTransfer or CpiGuard (+5 each)
  later; confidential accounts +299 / +68; a plain 165 B account is possible. A size list is therefore open-ended.
- Live, the node accepts a query **without dataSize**: memcmp mint at 0 plus memcmp `[2]` at 165 (AccountType::Account)
  returned every extended account of the mint (2, both 170 B) in 446 ms; `dataSize 170` + mint returned the same 2.
  Mints (type byte 1) cannot match, and an account shorter than 166 B never matches a memcmp at 165. So two queries
  cover every Token-2022 holder account: (a) `dataSize 165` + mint at 0, (b) mint at 0 + `[2]` at 165.
- Legacy SPL Token: a mint-and-owner memcmp query (dataSize 165, mint at 0, owner at 32) answered in 73 ms with the one
  expected account, so the public node does not scan the whole program for it. A full holder list of a large legacy
  token was not tried (its size is the risk; the byte cap decides).

### How the sell probe should read the simulation (live #15, #16; agave source)

- Success (U15 settled live, apiVersion 4.4.2): all 14 keys present, `{accounts: null, err: null, fee: 5000,
  innerInstructions: [] (asked for), loadedAccountsDataSize: 149, loadedAddresses: {readonly: [], writable: []},
  logs: ["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success"],
  postBalances: [2 numbers], postTokenBalances: [], preBalances: [2 numbers], preTokenBalances: [],
  replacementBlockhash: {blockhash, lastValidBlockHeight}, returnData: null, unitsConsumed: 150}`. The post balances
  already have the 5,000-lamport fee taken.
- Instruction error (Token-2022 TransferChecked with the wrong authority): `err: {"InstructionError":[0,{"Custom":4}]}`,
  `fee: 5000` (not null: it executed), `unitsConsumed: 2712`, token balances present for the one token account (keys
  accountIndex, mint, owner, programId, uiTokenAmount), logs exactly: `Program TokenzQd... invoke [1]`, `Program log:
  Instruction: TransferChecked`, `Program log: Error: owner does not match`, `Program TokenzQd... consumed 2712 of
  200000 compute units`, `Program TokenzQd... failed: custom program error: 0x4`.
- Reading rules (source): the index is the **top-level** instruction of our transaction; a failing CPI ends its caller
  with the same InstructionError (program-runtime cpi.rs: the callee's `process_instruction(...)?`), and each level
  logs `Program <id> failed: <error>` (stable_log.rs; `Custom(n)` displays as `custom program error: 0x<hex>`), so the
  **first** "failed" line names the program the error came from. A `Custom` code means nothing without that program:
  4 is OwnerMismatch for a token program, 6004 is ExceededSlippage on PumpSwap. Logs past 10,000 bytes end in `Log
  truncated` (s.10): then no attribution is possible.
- Codes that mean "cannot sell" when the failing program is SPL Token or Token-2022: 17 AccountFrozen ("Error: Account
  is frozen"), 37 NonTransferable, 67 MintPaused (Token-2022 only); a failure in a program that Token-2022 invoked
  during the transfer is the mint's transfer hook. Codes that mean our probe is wrong, not the token: token 4
  OwnerMismatch, 3 MintMismatch, 18 MintDecimalsMismatch, Anchor framework codes 100-5000 in the venue (constraint and
  account errors; user errors start at 6000). 1 InsufficientFunds: the holder lacks the amount (next holder). Venue
  codes from the IDLs: pump 6005 BondingCurveComplete (migrated: use the pool), 6003 TooLittleSolReceived and PumpSwap
  6004 ExceededSlippage, CPMM 6005 ExceededSlippage (impossible with a minimum out of 0 in a simulation), PumpSwap 6021
  DisabledSell (protocol-wide), pump 6094 / PumpSwap 6079 CashbackCoinNotSupported (use v2). Token error codes:
  Token-2022 0-68 (same at head and in crate 3.1.1), SPL Token and p-token 0-19.

## 5. Fixtures from real mainnet data without anyone's address (D13, the fixture scan)

Proposed method ("record, sanitize, verify, then save"; the recording never enters git):

1. Record in the scratchpad only: one real transaction (getTransaction base64 + meta) or account (base64) per case.
2. Sanitize with one deterministic map per fixture. Keep only keys on a reviewed public list (programs, mints of
   public tokens, sysvars, protocol accounts derived from public seeds such as pump Global or a FeeConfig). Replace
   every other 32-byte key by `synth(fixture, i)` = sha256("fomo-bot fixture v1" | fixture name | i), re-hashed until
   it is on the ed25519 curve where the key signs, and **re-derive** every PDA from its synthetic seeds (bonding curve
   from the synthetic mint, ATAs from synthetic owner and mint, PumpSwap pool), so PDA checks still hold. Apply the
   same map in every place a key can hide: the address list, instruction data (scan every 32-byte window), event
   payloads in `Program data:` lines and self-CPI data (decode, replace, re-encode), log lines, token-balance owners
   and mints, return data. Replace signatures, blockhash, slot, block time and transaction index by synthetic values
   (review AD security 2: a slot plus an index identifies a transaction). Shift user lamport balances to a synthetic
   base, keeping deltas.
3. Verify before saving: decode with the bot's own decoders before and after and require the same decoded result
   apart from keys; require that no original non-public key appears in any rendering (raw 32-byte window at any
   offset, base58, base64, hex); require that every 32-byte key in the output is public or `synth(...)` or a PDA of
   synthetic seeds.
4. Save as `.ts` that builds bytes at run time from parts (keys through a helper, program ids through allowlisted
   constants). Suggest a scan rule for hex runs of 64 or more characters: the current scan cannot see hex.
5. Provenance line in the fixture: venue, instruction, "from a mainnet transaction, checked <date>", never the
   signature or slot.

Residual risk for the security-auditor: exact amounts and reserves are kept where venue math is replayed; with a
full-history index someone could search for them. Use them only in math fixtures and scale them elsewhere.

A second source of real data with no actor at all: simulations against program-owned accounts (curve token accounts,
pool vaults) with a deliberately wrong authority, as live #16 did, give real error shapes from real mainnet state.

Example cases (mechanism and public write-up; no person's address; mints only where already public in phase 0):

1. Freeze-authority honeypot, BONKKILLER (April 2024): an SPL mint that keeps `freeze_authority`; holders are frozen
   and sells fail with token error 17. Cointelegraph, "Solana memecoin hits $328 trillion market cap, but it's a
   honeypot" (https://cointelegraph.com/news/solana-memecoin-hits-328-trillion-market-cap-but-its-honeypot); DEXTools
   tutorial (https://www.dextools.io/tutorials/freeze-authority-and-update-authority-scams). Fixture: mint with the
   freeze tag set, a holder account with byte 108 = 2, a simulated sell ending `failed: custom program error: 0x11`.
2. Permanent-delegate burn, "RED" (September 2024): a Token-2022 mint with PermanentDelegate burned buyers' tokens
   about 7 s after purchase. Cointelegraph (https://cointelegraph.com/news/new-solana-scam-burn-tokens-from-inside-sol-wallets);
   Solana docs permanent-delegate page (source `69ba2cf`). Fixture: TLV `12:32` non-zero: a static reject; the sell
   probe passes it (the burn comes later), so the test must show the static check, not the probe, rejects it.
3. Default-frozen accounts: DefaultAccountState = Frozen ("Token accounts that start frozen cannot be used until the
   mint's freeze authority" thaws them, Solana docs default-state page; DEXTools tutorial above). Fixture: TLV `6:1`
   value 2 with a freeze authority.
4. Liquidity pull with clean authorities, LIBRA (February 2025, mint `Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU`,
   phase 0 row 38): mint and freeze authority null, insiders withdrew about USD 87-107M from its Meteora pools. TRM Labs
   write-up (https://www.trmlabs.com/resources/blog/the-libra-affair-tracking-the-memecoin-that-launched-a-scandal-in-argentina;
   blocked from this sandbox today, DNS refused). Fixture: a mint passing every static check with a concentrated holder
   set: the verdict must not be "safe" on static checks alone.
5. Tax and pause mechanics (no named incident found by search): TransferFeeConfig with a live authority or 10,000 bps
   (BERN, `1:108`, is a real benign example), Pausable with an authority, TransferHook with a program id. Solana docs
   transfer-fees, pausable and transfer-hook pages; token-2022 source. Fixtures: the TLV entries, and a simulated
   sell ending `0x43` (67, MintPaused) from Token-2022.

Context only (a protocol incident, not a token mechanic): pump.fun's 2024-05-16 loss of about 12,300 SOL through a
former employee's use of the migration withdraw authority (The Block, https://www.theblock.co/post/295029; the
post-mortem itself is on X, not read).

## Surprises

1. The pump.fun program was upgraded on 2026-11-27 (block 0 tax, account growth) and the protocol fee recipients
   rotated on 2026-11-25: anything built on 639b87f with fixed account sizes or recipient lists is out of date.
2. Pump accounts of different ages have different sizes (150, 166 and 206 B bonding curves at once); the official rule is
   prefix decoding with zero defaults.
3. `40c6cde8260871e2` is the generic `SwapEvent` discriminator (Raydium CPMM and DFlow both), and pump and PumpSwap share
   their `buy`/`sell` discriminators.
4. SPL Token has been p-token since epoch 971 (2026-05-13), immutable.
5. The FOMO marker stream ran at about half of phase 0's rate for the same hour.
6. The pump fee recipients are pump-fees-program accounts, not System wallets; Raydium's CPMM has 26 configs and a 5%
   creator-fee share.
7. getProgramAccounts accepts a filter set without dataSize, which makes a complete Token-2022 holder list two queries.

## What the Phase 3 design must not assume

1. Not that a v1 transaction starts with its signatures: they are the last 64 x n bytes; check `Signatures[0]` against
   the signature asked for, and that the parse ends exactly there.
2. Not a discriminator alone: key every instruction and event by (program id, discriminator).
3. Not fixed sizes for pump accounts: decode the known prefix, default missing trailing fields, and treat an account
   longer than the newest known layout as an unknown layout (fail closed and alert: pump upgrades without notice, D4 #8).
4. Not fixed fee recipients: read them from Global / GlobalConfig each run, or build the probe's sell with `sell_v3`
   (no recipient) and fall back to `sell_v2` on cashback coins.
5. Not 1.25% for every pump coin: custom-pair coins carry their own creator fee (curve up to 1.00%, pool up to 3.00%),
   USDC-quoted pools most likely use the stable tiers, and the block 0 tax is a live setting (0 today).
6. Not a size list for Token-2022 holders: use the two-query form, and keep the supply-sum check.
7. Not a Custom code without its program: attribute through the first `failed` log line; truncated logs or a missing
   line are inconclusive.
8. Not phase 0's FOMO rates as health baselines: learn them per hour from the bot's own counts.
9. Not that CPMM's SwapEvent names the trader (it does not), nor that CPMM reserves are the raw vault balances.

## Still UNVERIFIED

- Which pools use `stable_fee_tiers` and in which unit their thresholds are (pump programs are closed source; only the
  IDL and live values were read).
- A transfer-hook failure, a frozen-account sell and a paused-mint sell as live simulations (only the OwnerMismatch
  shape was seen live); a full sell probe on pump.fun (needs the Phase 3 builder).
- A full holder list for a large legacy SPL token on the public RPC (size).
- PumpSwap Pool sizes live (287 B is the IDL's), and whether PumpSwap checks base-mint extensions at pool creation.
- The FOMO rate over a day (one 40 s window and one 300-entry page); the marker/signer ratio (indicative 0.70).
- The original BONKKILLER and RED mints (phase 0 row 40), and the TRM Labs page (host blocked here).
- The jsonParsed decoder's behaviour on the 4.3.0-beta.2 pool (only v4.4.0 source read).

## Refusals and blocks met

- Network: api.github.com 403 (not needed: git clones worked); crates.io API 403 (static.crates.io worked);
  solana.com 429 (its docs source repo was read instead); www.trmlabs.com DNS refused (ENOTFOUND); docs.rs no answer.
  raw.githubusercontent.com, github.com (git), static.crates.io and api.mainnet-beta.solana.com (HTTP and WebSocket)
  answered.
- Guard hook (not network): blocked a shell line whose path contained `states/`, two lines whose patterns it read as a
  wildcard that could match `.env`, an inline Python heredoc, and `env`-style commands; each was redone with the Read
  or Grep tool or a script file.
