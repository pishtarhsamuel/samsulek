# Phase 3c research: venue layouts, fees and rounding (U20, U21, U26)

Researcher: `researcher` (Claude, read-only). Checked 2026-12-08 from the cloud sandbox. The facts are in
`docs/VERIFIED_FACTS.md` section 13. This note builds on `phase3-data-safety.md` (section 11's research) and does not
repeat it. Nothing was signed, no key or wallet was made, FOMO's app and API were never contacted. Point P7 and D13:
no wallet address, transaction signature or coin mint is in this note; exact trade amounts stay in the session
scratchpad; only counts, sizes, rates and largest differences are recorded here.

Status: DONE 2026-12-08 (U20 settled, U21 settled except stable tiers live, U26 settled; open points in s.6). Counts
in this note were re-tallied from the saved scratch data before the facts went into VERIFIED_FACTS s.13.

## Sources (exact versions)

- **[pump]** github.com/pump-fun/pump-public-docs, `main` = **`e244b35ba70864c029411e81ed1bbd4dee4d2926`**
  (2026-11-28), the commit section 11 used. `git ls-remote` on 2026-12-08 12:11Z: `main` and `HEAD` still at
  `e244b35`, so **no newer commit**: nothing to diff. (Other refs exist: feature branches `docs/block0-tax`,
  `feat/cashback`, `feat/holder-rewards`, `fix/holder-docs` and pull-request heads; none is published docs, none
  was used.) Files: idl/pump.json, idl/pump_amm.json, idl/pump_fees.json; docs/PUMP_PROGRAM_README.md,
  PUMP_SWAP_README.md, FEE_PROGRAM_README.md, BLOCK0_TAX.md, SYNTHETIC_MIGRATION.md,
  VIRTUAL_QUOTE_RESERVES_FEE_ADJUSTMENT.md, NEGATIVE_VIRTUAL_QUOTE_RESERVES.md, docs/instructions/*.md.
- **[sdk]** the official TypeScript SDKs the pump docs link to, read as source from the npm registry tarballs (not
  installed, nothing run): `@pump-fun/pump-sdk` **4.3.1** (latest, published 2026-10-22, tarball sha512
  `C39JUoaf...ewVA==`, equal to the registry's `integrity`) and `@pump-fun/pump-swap-sdk` **2.2.0** (latest,
  2026-10-19, sha512 `YGHDcLex...7nmQ==`, equal). Both list maintainers `oussama-baton`, `security-baton` and
  repositories github.com/pump-fun/pump-sdk and pump-fun/pump-swap-sdk. Files: pump-sdk src/{bondingCurve,fees,pda}.ts;
  pump-swap-sdk src/sdk/{buy,sell,fees,util,pda}.ts. Their comments name the Rust functions they mirror
  (`pump-fees-math::calculate_fee_tier()`, `pump-fees FeeConfig::fees_for_quote_mint()`, `pump-amm Pool::market_cap()`,
  `pump-amm trade_v2 sell_amounts()`). The programs themselves are closed source: the SDKs are the best public
  statement of their math, and the live replays below test them.
- **[live]** read-only JSON-RPC to `https://api.mainnet-beta.solana.com` (table below). Scripts in the session
  scratchpad `research-3c/scripts/` (lib.mjs: RPC with a timeout, per-method spacing and a 12 MB byte cap; base58;
  PDA derivation with an ed25519 on-curve test; decode.mjs: the decoders built from the tables below), downloads in
  `research-3c/dl/` (read as data only; Python with `-I`). Node 26.13.0 (the pinned version), `NODE_USE_ENV_PROXY=1`
  for the sandbox proxy.
- Self-test: the PDA code reproduces five protocol addresses recorded in VERIFIED_FACTS s.3 (pump Global, mint
  authority, PumpSwap GlobalConfig, both FeeConfigs from `["fee_config", program id]` under the fees program).

## Live calls

| # | Time (UTC) | Request | Answer (redacted) |
|---|---|---|---|
| 1 | 12:16:40 | getMultipleAccounts: pump Global, curve FeeConfig, PumpSwap FeeConfig, PumpSwap GlobalConfig | slot 478,988,515, apiVersion **4.5.0-rc.1**; sizes 1,104 / 4,097 / 4,097 / 949; decoded below |
| 2 | 12:18:32-12:28:38 | getSignaturesForAddress on the pump.fun (2) and PumpSwap (1) programs; getTransaction on successful trades | 3 + 141 calls (129 answered, 12 HTTP 429); trade sample, s.5 |
| 3 | 12:29:09-12:29:10 | getMultipleAccounts: the pools of #2's trades; then their base mints (first 82 bytes only) | 2 calls; s.4 |
| 4 | 12:32:01-12:37:01 | more trades (as #2) | 1 + 67 calls (64 answered, 3 x 429) |
| 5 | 12:37:48-12:55:29 | more trades (as #2) | 2 + 193 calls (169 answered, 24 x 429) |
| 6 | 12:55:45-12:55:46 | getMultipleAccounts: all 62 trade pools and their base mints (as #3) | 2 calls; s.4 |
| 7 | 12:56:55-13:01:11 | more trades (as #2); then getMultipleAccounts on 66 curves (the traded coins' curves, and the curves of the canonical pools' base mints) | 1 + 35 calls (24 answered, 11 x 429) + 1; s.3 |
| 8 | 13:02:22-13:08:48 | same-slot check: getMultipleAccounts on 16 active curves plus the two curves the docs show (4 reads, the last one used), getSignaturesForAddress per curve (newest 25), getTransaction on the newest successful ones; then getMultipleAccounts on the docs' example pool | 5 + 56 + 73 calls (66 answered, 7 x 429); s.3, s.4 |
| 9 | 13:11:06-13:11:31 | block 0: getSignaturesForAddress on 5 young curves (newest 1,000), getTransaction on the trades in each creation slot and one in the next slot | 5 + 9 calls; s.3 |

Totals: **597 calls** (getMultipleAccounts 11, getSignaturesForAddress 68, getTransaction 518 of which 57 answered
HTTP 429 and were retried after the server's `retry-after`), 12:16:40Z to 13:11:31Z, about 7.1 MB received, every
answer from the node `pit186`. Spacing per method: at least 3 s between two getTransaction or two
getSignaturesForAddress calls (1.6 s at the start of #2, raised after the first 429s), 1 s between two
getMultipleAccounts calls. The 429s came even at 3 s (the sandbox shares its egress address). No getProgramAccounts,
no write method, nothing signed.

## 1. U20: pump.fun account layouts (IDL `idl/pump.json` at `e244b35`)

Offsets are from the start of the account and include the 8-byte Anchor discriminator. Borsh: integers little-endian,
`bool` one byte, `pubkey` 32 bytes, fixed arrays without a length prefix, `Vec` = u32 LE length then the items.

### BondingCurve (discriminator `17b7f83760d8ac60`)

| Field | Offset | Size | Borsh type | In a 150 B curve | 166 B | 206 B |
|---|---|---|---|---|---|---|
| discriminator | 0..8 | 8 | [u8; 8] | yes | yes | yes |
| virtual_token_reserves | 8..16 | 8 | u64 | yes | yes | yes |
| virtual_quote_reserves (the docs' `virtual_sol_reserves`) | 16..24 | 8 | u64 | yes | yes | yes |
| real_token_reserves | 24..32 | 8 | u64 | yes | yes | yes |
| real_quote_reserves (`real_sol_reserves`) | 32..40 | 8 | u64 | yes | yes | yes |
| token_total_supply | 40..48 | 8 | u64 | yes | yes | yes |
| complete | 48..49 | 1 | bool | yes | yes | yes |
| creator | 49..81 | 32 | pubkey | yes | yes | yes |
| is_mayhem_mode | 81..82 | 1 | bool | yes | yes | yes |
| is_cashback_coin | 82..83 | 1 | bool | yes | yes | yes |
| quote_mint | 83..115 | 32 | pubkey | yes | yes | yes |
| creator_fee_bps | 115..123 | 8 | u64 | yes | yes | yes |
| can_edit_creator_fee | 123..124 | 1 | bool | yes | yes | yes |
| is_holder_reward | 124..125 | 1 | bool | yes | yes | yes |
| creator_fee | 125..133 | 8 | u64 | yes | yes | yes |
| protocol_fees | 133..141 | 8 | u64 | yes | yes | yes |
| depth | 141..142 | 1 | u8 | yes | yes | yes |
| initial_virtual_quote_reserves | 142..150 | 8 | u64 | yes | yes | yes |
| post_complete_base_out | 150..158 | 8 | u64 | **absent: 0** | yes | yes |
| post_complete_quote_in | 158..166 | 8 | u64 | **absent: 0** | yes | yes |
| created_at_slot | 166..174 | 8 | u64 | absent: 0 | **absent: 0** | yes |
| tax_exempt_creator | 174..206 | 32 | pubkey | absent: zero key | **absent: zero key** | yes |

Total 206 bytes. So a 150-byte account holds every field up to `initial_virtual_quote_reserves`, and a 166-byte one
every field up to `post_complete_quote_in`; the IDL has no field boundary at any other of the three sizes. The docs'
rule (PUMP_PROGRAM_README, BLOCK0_TAX): fields past the end of a shorter account read as `0` / `false` /
`Pubkey::default()`. Whether the bytes inside a 150-byte account really are those fields for every legacy curve (an
account may have been grown by `extend_account` while some fields stayed zero) is what the live checks in s.3 test.

### Global (discriminator `a7e8e8b1c86c727f`)

| Field | Offset | Size | Borsh type |
|---|---|---|---|
| discriminator | 0..8 | 8 | [u8; 8] |
| initialized | 8..9 | 1 | bool |
| authority | 9..41 | 32 | pubkey |
| fee_recipient | 41..73 | 32 | pubkey |
| initial_virtual_token_reserves | 73..81 | 8 | u64 |
| initial_virtual_sol_reserves | 81..89 | 8 | u64 |
| initial_real_token_reserves | 89..97 | 8 | u64 |
| token_total_supply | 97..105 | 8 | u64 |
| fee_basis_points | 105..113 | 8 | u64 |
| withdraw_authority | 113..145 | 32 | pubkey |
| enable_migrate | 145..146 | 1 | bool |
| pool_migration_fee | 146..154 | 8 | u64 |
| creator_fee_basis_points | 154..162 | 8 | u64 |
| fee_recipients | 162..386 | 224 | [pubkey; 7] |
| set_creator_authority | 386..418 | 32 | pubkey |
| admin_set_creator_authority | 418..450 | 32 | pubkey |
| create_v2_enabled | 450..451 | 1 | bool |
| whitelist_pda | 451..483 | 32 | pubkey |
| reserved_fee_recipient | 483..515 | 32 | pubkey |
| mayhem_mode_enabled | 515..516 | 1 | bool |
| reserved_fee_recipients | 516..740 | 224 | [pubkey; 7] |
| is_cashback_enabled | 740..741 | 1 | bool |
| buyback_fee_recipients | 741..997 | 256 | [pubkey; 8] |
| buyback_basis_points | 997..1005 | 8 | u64 |
| initial_virtual_quote_reserves | 1005..1013 | 8 | u64 |
| whitelisted_quote_mints | 1013..1045 | 32 | [pubkey; 1] |
| creator_fee_configurable | 1045..1046 | 1 | bool |
| max_configurable_creator_fee_bps | 1046..1054 | 8 | u64 |
| holder_reward_claim_authority | 1054..1086 | 32 | pubkey |
| is_holder_reward_enabled | 1086..1087 | 1 | bool |
| max_curve_depth | 1087..1088 | 1 | u8 |
| min_configurable_creator_fee_bps | 1088..1096 | 8 | u64 |
| block0_tax_bps | 1096..1104 | 8 | u64 |

Total 1,104 bytes = the live size.

### Live Global (call #1, slot 478,988,515)

Discriminator equal; every value decodes sensibly and the fields section 11 recorded are unchanged
(`initialized` 1, `fee_basis_points` 95, `creator_fee_basis_points` 5, initial virtual tokens 1,073,000,000,000,000,
virtual SOL 30,000,000,000, real tokens 793,100,000,000,000, supply 1,000,000,000,000,000, `enable_migrate` 1,
`pool_migration_fee` 15,000,001, `create_v2_enabled` 1, `mayhem_mode_enabled` 1, `is_cashback_enabled` 1,
`buyback_basis_points` 5,000, `initial_virtual_quote_reserves` 4,292,000,000, `creator_fee_configurable` 1,
`max_configurable_creator_fee_bps` 100, `is_holder_reward_enabled` 1, `max_curve_depth` 5,
`min_configurable_creator_fee_bps` 30), **except one: `block0_tax_bps` = 100** (raw bytes 1,096..1,104 =
`6400000000000000`). On 2026-11-30 it was 0, and BLOCK0_TAX.md at `e244b35` still says "currently 0 and stays 0 until
further notice ... We will announce before it is turned on"; the docs repo has no newer commit. So **the block 0 tax
is live at 1.00%** (added to the protocol rate for a trade in the coin's creation slot by anyone but
`tax_exempt_creator`). The design already reads it live (PHASE3_DESIGN s.5.10) and the age rule keeps the bot out of a
coin's first slot; the change matters for any constant or fixture that assumed 0.

## 2. Fee layouts (pump fees program, IDL `idl/pump_fees.json` and `idl/pump_amm.json` at `e244b35`)

### FeeConfig (discriminator `8f3492bbdb7b4c9b`; the same type in both IDLs; one account per program)

| Field | Offset | Size | Borsh type |
|---|---|---|---|
| discriminator | 0..8 | 8 | [u8; 8] |
| bump | 8..9 | 1 | u8 |
| admin | 9..41 | 32 | pubkey |
| flat_fees | 41..65 | 24 | Fees |
| fee_tiers | 65.. | 4 + 40 n | Vec<FeeTier> |
| stable_fee_tiers | after fee_tiers | 4 + 40 m | Vec<FeeTier> |
| exotic_flat_fees | after stable_fee_tiers | 24 | Fees |

`Fees` = lp_fee_bps u64 (0..8), protocol_fee_bps u64 (8..16), creator_fee_bps u64 (16..24): 24 bytes.
`FeeTier` = market_cap_lamports_threshold **u128** (0..16), fees Fees (16..40): 40 bytes.

Live (call #1), both accounts 4,097 bytes allocated, owner the fees program, every byte after the content zero:

| Account | bump | flat (lp/protocol/creator) | fee_tiers | stable_fee_tiers | exotic | Offsets: fee_tiers / stable / exotic / end |
|---|---|---|---|---|---|---|
| curve FeeConfig | 253 | 0/95/30 | 1 tier: 0 -> 0/95/30 | 1 tier: 0 -> 0/95/30 | 0/95/30 | 65 / 109 / 153 / 177 |
| PumpSwap FeeConfig | 255 | 25/5/0 | 25 tiers (below) | 25 tiers (below) | 20/5/5 | 65 / 1,069 / 2,073 / 2,097 |

PumpSwap `fee_tiers` (threshold in lamports of market cap -> lp/protocol/creator bps): 0 -> 2/93/30 (1.25%);
420e9 -> 20/5/95; 1,470e9 -> 20/5/90; 2,460e9 -> 20/5/85; 3,440e9 -> 20/5/80; 4,420e9 -> 20/5/75; 9,820e9 -> 20/5/70;
14,740e9 -> 20/5/65; 19,650e9 -> 20/5/60; 24,560e9 -> 20/5/55; 29,470e9 -> 20/5/50; 34,380e9 -> 20/5/45;
39,300e9 -> 20/5/40; 44,210e9 -> 20/5/35; 49,120e9 -> 20/5/30; 54,030e9 -> 20/5/28; 58,940e9 -> 20/5/25;
63,860e9 -> 20/5/23; 68,770e9 -> 20/5/20; 73,681e9 -> 20/5/18; 78,590e9 -> 20/5/15; 83,500e9 -> 20/5/13;
88,400e9 -> 20/5/10; 93,330e9 -> 20/5/8; 98,240e9 -> 20/5/5 (0.30%). `stable_fee_tiers`: the same 25 rates on
thresholds 0, 59e9, 300e9, 500e9, 700e9, 900e9, 2e12, then 3e12 to 20e12 in steps of 1e12. All as section 11.

### PumpSwap GlobalConfig (discriminator `95089ccaa0fcb0d9`)

| Field | Offset | Size | Borsh type |
|---|---|---|---|
| discriminator | 0..8 | 8 | [u8; 8] |
| admin | 8..40 | 32 | pubkey |
| lp_fee_basis_points | 40..48 | 8 | u64 |
| protocol_fee_basis_points | 48..56 | 8 | u64 |
| disable_flags | 56..57 | 1 | u8 |
| protocol_fee_recipients | 57..313 | 256 | [pubkey; 8] |
| coin_creator_fee_basis_points | 313..321 | 8 | u64 |
| admin_set_coin_creator_authority | 321..353 | 32 | pubkey |
| whitelist_pda | 353..385 | 32 | pubkey |
| reserved_fee_recipient | 385..417 | 32 | pubkey |
| mayhem_mode_enabled | 417..418 | 1 | bool |
| reserved_fee_recipients | 418..642 | 224 | [pubkey; 7] |
| is_cashback_enabled | 642..643 | 1 | bool |
| buyback_fee_recipients | 643..899 | 256 | [pubkey; 8] |
| buyback_basis_points | 899..907 | 8 | u64 |
| boost_authority | 907..939 | 32 | pubkey |
| boost_enabled | 939..940 | 1 | bool |
| creator_fee_configurable | 940..941 | 1 | bool |
| max_configurable_creator_fee_bps | 941..949 | 8 | u64 |

Total 949 bytes = the live size. Live: lp 20, protocol 5, `disable_flags` 0, coin creator 5, `mayhem_mode_enabled` 1,
`is_cashback_enabled` 1, buyback 5,000, `boost_enabled` 1, `creator_fee_configurable` 1, max configurable creator fee
300. The GlobalConfig's own lp/protocol/creator rates are the pre-FeeConfig fallback; the SDK applies them only when
there is no FeeConfig ("unreachable" on chain: pump-fees is mandatory, pump-swap-sdk fees.ts).

## 3. U20 live checks on curves

Curves were found from recorded trades (the `bonding_curve` account of each trade instruction; the PDA
`["bonding-curve", mint]` of the TradeEvent's mint equals that account in 69 of 69 trades) and, for graduated coins,
as the same PDA of the base mint of each canonical PumpSwap pool seen (s.4). Two more are the example accounts the
official docs show (PUMP_PROGRAM_README's bonding curve and the curve of PUMP_SWAP_README's example pool mint).

Sizes seen (68 distinct curves: 66 read in #7 plus the 2 docs examples read in #8; owner pump.fun in every case,
discriminator equal in every case):

| Size | Count | Where | Decoded values |
|---|---|---|---|
| **150 B** | 2 | the two docs examples, graduated | `complete` 1, all four reserves 0, `token_total_supply` 1e15, `creator` set; every byte from 83 to 150 is zero, so `quote_mint` and the later fields read as zero / false (SOL coin, no custom fee) |
| **151 B** | 1 | a graduated coin from a canonical pool | as the 150 B ones (`complete` 1, reserves 0, creator set, `initial_virtual_quote_reserves` 0), plus **one extra byte (offset 150) = 0**. 151 is not a field boundary of the IDL: the first 150 bytes decode as the 150 B layout and byte 150 is the first byte of `post_complete_base_out` |
| **166 B** | 5 | graduated coins | `complete` 1, reserves 0, creator set, `quote_mint` zero (SOL), `initial_virtual_quote_reserves` 30e9, `created_at_slot` absent (0), `tax_exempt_creator` absent (zero key); 2 of 5 `is_holder_reward` 1; 1 of 5 has `post_complete_*` set |
| **206 B** | 60 | 39 traded in the sample (37 still active, 2 graduated since), 21 more graduated (found from canonical pools) | below |

206 B curves (60): `complete` 0 on all 37 active ones (real token reserves above 0) and 1 on the 23 graduated ones (all
reserves 0); `creator` set on all 60; `quote_mint` zero (SOL) on 54 and another mint on 6 (`depth` 1 or 2 on 5: coins
quoted in a pump coin); `token_total_supply` 1e15 on all; `is_mayhem_mode` 1 on 20; `creator_fee_bps` 0 on 54, 30 on
5, 100 on 1 (the custom-pair range 30..100); `can_edit_creator_fee` 0 on all; `is_holder_reward` 1 on 10;
`created_at_slot` set and at or below the read slot on 56 and **0 on 4** (curves created before the 2026-11-27 upgrade
and grown to 206 B by a later trade: their creation slot is unknown, so they never pay the tax, as BLOCK0_TAX.md says);
`tax_exempt_creator` equal to `creator` on 42, zero on the same 4, another key on 14 (holder-reward coins, whose
`creator` is the holder-rewards PDA, and coins whose creator was changed later); `real_token_reserves` <=
`virtual_token_reserves` on all. On every non-mayhem active SOL curve (16), `virtual_quote - real_quote` =
`initial_virtual_quote_reserves` = 30e9 and `virtual_token - real_token` = 279.9e12 (= 1.073e15 - 0.7931e15), as the
curve's construction requires. **Mayhem curves differ**: the mayhem agent trades without real SOL (the zero-fee legacy
`buy`/`sell` trades in s.5), so their virtual quote reserve drifts far from 30 SOL plus the real reserve (seen from
0.06 to 1,910 SOL); their reserves are still what prices a user's trade (s.5).

Same-slot check (live #8, 13:06Z): 16 active curves read in one `getMultipleAccounts` at slot S; for each, the newest
successful transaction touching it at or before S was fetched; where that was a fee sweep (`SweepProtocolFee`,
`SweepCreatorFee`, `CollectCreatorFeeV2`), the check stepped back to the trade before it (at most 3 transactions).
**15 of 15 compared: all four reserves (virtual token, virtual quote, real token, real quote) equal the TradeEvent's
post-trade values exactly**, and `complete` agrees; 9 of the 15 only after stepping back over sweeps, so sweeps do not
move the reserves. One curve's newest successful transactions were all sweeps (not compared). An earlier attempt
without the step back compared 5 of 5 equal.

Also equal on all 39 traded curves: `creator`, `is_mayhem_mode` and `quote_mint` against the TradeEvent's `creator`,
`mayhem_mode` and `quote_mint`.

What this means for 3c's decoder (for the main session to decide):
- The known lengths are **150, 151, 166 and 206**, not only 150, 166 and 206. A rule "one byte long is 'newer'" would
  call the 151 B curve newer than 150 B; it is a graduated legacy curve whose extra byte is 0. Other legacy lengths may
  exist (only 8 graduated legacy curves were seen); a graduated curve is never traded again, so it keeps its length.
- A partially present field (byte 150 of a 151 B account) has to be treated as absent (0), or the length refused.
- `created_at_slot` = 0 on a 206 B curve is normal for a coin created before 2026-11-27.

### Block 0 tax, seen live (live #9, 13:11Z)

For the 5 most recently created active curves read in s.3, every successful transaction in the curve's
`created_at_slot` was fetched (8 trades), plus one trade in the next slot. **4 of the 8 paid the tax**: in each,
`fee_basis_points` = **195** (95 + 100), `fee` = ceil(sol_amount x 195 / 10,000) (the tax is rounded together with the
protocol fee, one ceiling) and `block0_fee` = **floor**(sol_amount x 100 / 10,000), reported inside `fee`. The other 4
paid no tax and were all made by the curve's `tax_exempt_creator`. The next-slot trade paid none. So the tax is
charged as BLOCK0_TAX.md describes, at 100 bps, although that page still says 0.

## 4. U21: PumpSwap Pool (IDL `idl/pump_amm.json` at `e244b35`)

### Pool (discriminator `f19a6d0411b16dbc`)

| Field | Offset | Size | Borsh type |
|---|---|---|---|
| discriminator | 0..8 | 8 | [u8; 8] |
| pool_bump | 8..9 | 1 | u8 |
| index | 9..11 | 2 | u16 |
| creator | 11..43 | 32 | pubkey |
| base_mint | 43..75 | 32 | pubkey |
| quote_mint | 75..107 | 32 | pubkey |
| lp_mint | 107..139 | 32 | pubkey |
| pool_base_token_account | 139..171 | 32 | pubkey |
| pool_quote_token_account | 171..203 | 32 | pubkey |
| lp_supply | 203..211 | 8 | u64 |
| coin_creator | 211..243 | 32 | pubkey |
| is_mayhem_mode | 243..244 | 1 | bool |
| is_cashback_coin | 244..245 | 1 | bool |
| virtual_quote_reserves | 245..261 | 16 | **i128** (signed) |
| creator_fee_bps | 261..269 | 8 | u64 |
| can_edit_creator_fee | 269..270 | 1 | bool |
| is_holder_reward | 270..271 | 1 | bool |
| protocol_fees | 271..279 | 8 | u64 |
| creator_fees | 279..287 | 8 | u64 |

Total 287 bytes. The same Pool type is in the IDLs bundled with pump-swap-sdk 2.2.0 and pump-sdk 4.3.1 (287 bytes;
those IDL files differ from the docs repo's elsewhere, not in Pool). The docs (PUMP_SWAP_README,
VIRTUAL_QUOTE_RESERVES_FEE_ADJUSTMENT, NEGATIVE_VIRTUAL_QUOTE_RESERVES): pools written before a field existed are
shorter, read missing fields as 0 / false; `virtual_quote_reserves` is signed and "may be negative": v2 trades keep the
protocol and creator fee in the quote vault and subtract it from `virtual_quote_reserves`; a "boosted" pool carries a
positive amount; `effective_quote_reserves = vault amount + virtual_quote_reserves` "is never negative" and fits in a
u64; the sell side may only pay out of `vault - protocol_fees - creator_fees`.

### Live pools (live #3, #6 and #8; 63 distinct pools: 62 from recorded trades plus the docs' example pool)

| Size | Count | Notes |
|---|---|---|
| 287 B | 6 | the IDL size; all 6 non-canonical, `virtual_quote_reserves` 0, no fees waiting |
| **300 B** | 1 | the pool shown as the example in PUMP_SWAP_README (an old canonical WSOL pool, `virtual_quote_reserves` negative, fees waiting); bytes 287..300 all zero |
| **301 B** | 56 | bytes 287..301 all zero in every one |
| shorter than 287 | 0 | none seen |

- Owner PumpSwap and discriminator equal on all; `index` 0 on all 63.
- **57 of 63 pools are longer than the IDL**, by 13 or 14 bytes, all zero. No public IDL (docs `e244b35`, either SDK)
  has a field there; what the space is for is UNVERIFIED (padding from `extend_account`, or a field not yet published).
- Of the 62 trade pools: canonical (`creator` = PDA `["pool-authority", base_mint]` under pump) 27: 24 quoted in WSOL
  and 3 in another token (custom-pair coins, `creator_fee_bps` 30); non-canonical 35, all quoted in a token other than
  WSOL or USDC, all with `coin_creator` zero; none quoted in USDC.
- **`virtual_quote_reserves` non-zero on 34 of 62**: negative on 7 (all non-canonical, all with fees waiting), positive
  on 27 (all canonical, boosted; 20 of them with fees waiting as well), zero on 28 (all non-canonical).
  `protocol_fees` or `creator_fees` non-zero on 27.
- `creator_fee_bps` 30 on 3 (custom-pair coins), 0 on 59; `is_holder_reward` 1 on 5; `is_mayhem_mode` and
  `is_cashback_coin` 0 on all.
- Canonical pool derivation (optional item): for all 27 canonical pools, `["pool", u16 LE index (0), pool-authority
  PDA, base_mint, quote_mint]` under PumpSwap gives the pool's own address (pump-swap-sdk 2.2.0 pda.ts
  `canonicalPumpPoolPda(mint, quoteMint = WSOL)`, quote via `canonicalPoolQuoteMint`: a curve's zero-key quote means
  WSOL, any other quote mint is used as is): **27 of 27** (24 WSOL, 3 custom-pair quote mints).

### Which reserves price a trade: effective quote, pre-trade (live replays, s.5)

The events' `pool_base_token_reserves` / `pool_quote_token_reserves` are the **pre-trade** vault balances, and every
trade is priced on `pool_quote_token_reserves + virtual_quote_reserves` (the event's own signed field): sells 73 of 73,
exact-out buys 28 of 28, exact-in buys 31 of 31 exact. With the raw vault balance instead, 28 of 73 sells and 7 of 28
buys still match (those on pools whose value is 0). So 3c's reader must add the signed `virtual_quote_reserves`.
**PHASE3_DESIGN s.5.10's rule "`virtualQuoteReserves` must be 0, else `fee-unexpected`: refused" would refuse 34 of the
62 live pools** (fail closed, so not unsafe, but most pools would be unreadable).

### Fee selection (U21): rule, market-cap formula, live test

Rule (pump-swap-sdk 2.2.0 `computeFeesBps` / `feesForQuoteMint`, mirroring "pump-fees FeeConfig::fees_for_quote_mint()";
pump-sdk 4.3.1 the same for curves):
1. Non-canonical pool (`Pool.creator` is not the pool-authority PDA of `base_mint`): `flat_fees` (25/5/0 = 0.30%).
2. Canonical pool quoted in a SOL-like mint (zero key, WSOL, or the Token-2022 native mint): the market-cap tier of
   `fee_tiers`.
3. Canonical pool quoted in a listed stable mint (`STABLE_QUOTE_MINTS`, "hardcoded on-chain", today **USDC
   `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` only**): the market-cap tier of `stable_fee_tiers` (falling back to
   `fee_tiers` if the account had none).
4. Canonical pool quoted in anything else: `exotic_flat_fees` (20/5/5 = 0.30%), or `flat_fees` while exotic is all zero.
5. Then, while `GlobalConfig.creator_fee_configurable` is on (it is, live), a non-zero `Pool.creator_fee_bps` replaces
   the creator rate (lp and protocol unchanged).
6. The coin creator fee is 0 when `coin_creator` is the zero key (the SDK charges nothing then).

Market cap (pump-swap-sdk util.ts `poolMarketCap`, "pump-amm Pool::market_cap()"):
`floor(effective_quote_reserves x supply / base_reserve)` in the quote mint's base units, where supply is the base
mint's **live** `supply` (mayhem pools: the fixed 1,000,000,000,000,000). Tier (`calculate_fee_tier`): the first tier if
the market cap is below the first threshold, else the last tier whose threshold is at or below it. So the tier
thresholds are in **quote base units**: lamports for SOL-quoted pools, and for USDC (6 decimals) the stable thresholds
read 59e9 = 59,000 USDC, 3e11 = 300,000 USDC, ... 2e13 = 20,000,000 USDC.

Live test (all recorded PumpSwap trades except the 6 multi-hop legs): each event's `lp_fee_basis_points`,
`protocol_fee_basis_points` and `coin_creator_fee_basis_points` predicted from the live FeeConfig (call #1), the pool
account and the event's pre-trade reserves and `base_supply`: **132 of 132 match** (47 canonical WSOL trades across 9
different tiers, lp/protocol 20/5 with creator 95, 90, 85, 80, 75, 70, 65, 28 and 5 bps; 84 non-canonical trades at
25/5/0; 1 trade on a canonical pool quoted in another token at 20/5/30 = exotic 20/5/5 with the pool's
`creator_fee_bps` 30). The 6 multi-hop legs carried other rates (0/5/0 and 20/0/30) and were not tested. The test
discriminates: without
`virtual_quote_reserves` 44 of 47 canonical trades match, with a fixed supply of 1e15 45 of 47 (every one of the 47
events had `base_supply` below 1e15); with post-trade reserves 47 of 47 (the sample cannot tell pre from post; the SDK
says pre). The event's `base_supply` equals the base mint's live `supply` for 59 of 62 pools (the other 3 lower now:
burned since). 2 of the 47 market caps were within 1% of a threshold.

What this means for 3c: the exact tier needs the base mint's supply (one more account in the read) and the signed
`virtual_quote_reserves`; using 1e15 as supply can pick a lower fee (optimistic). The design's "highest rate" rule
(s.5.10, P6) stays safe. Stable tiers: no USDC-quoted pool was among the 62 (none found from trades); the rule is from
SDK source only.

## 5. U26: rounding replay

### Method

Recorded trades (live #2, #4, #5, #7): `getSignaturesForAddress` on the pump.fun and PumpSwap programs (newest 100 to
400), then `getTransaction` (`encoding: json`, `maxSupportedTransactionVersion: 1`) on successful ones; each Anchor
self-CPI event (`e445a52e51cb9a1d` + TradeEvent / BuyEvent / SellEvent) was paired with the trade instruction that
emitted it (the last instruction of that program one stack level up), which gives the variant and the instruction's
first two u64 arguments (budget or amount, and the slippage bound). Pre-trade reserves: pump TradeEvent reports
post-trade virtual reserves, so a buy's pre-trade reserves are (virtual quote - sol_amount, virtual token +
token_amount) and a sell's the reverse; PumpSwap events report pre-trade vault balances, plus the signed
`virtual_quote_reserves`. Fee rates and amounts from the event. Exact amounts stayed in the scratchpad (P7).

Excluded: pump trades quoted in another token (8; their TradeEvent leaves the `sol_*` fields 0 and carries the amounts
in `quote_amount`, `virtual_quote_reserves`, `real_quote_reserves`: worth knowing for 3g's decoder, U22); the
**mayhem agent's** trades (21 of the 76 TradeEvents, 9 buys and 12 sells: legacy `buy`/`sell` on mayhem coins with protocol and creator fee 0;
their amounts do not follow the constant-product formula from the event's reserves, error up to 36%; nobody else's
trades look like this); multi-hop legs (the route's arguments are not the leg's).

### Chain rules found (every one exact on every replayed trade)

pump.fun curve (SOL), p = protocol bps (plus the block 0 tax when charged), c = creator bps:
- **sell** (`sell`, `sell_v2`, `sell_v3`): s = floor(t x vq / (vt + t)); protocol fee = ceil(s x p / 10,000) and
  creator fee = ceil(s x c / 10,000), **each rounded up on its own**; the seller gets s minus both (fee after the curve,
  on the output). 24 of 24.
- **buy, exact quote in** (`buy_exact_sol_in`, `buy_exact_quote_in_v2`, `buy_exact_quote_in_v3`): net =
  floor((budget - 1) x 10,000 / (10,000 + p + c)); fees = ceil(net x p / 10,000) and ceil(net x c / 10,000); the curve
  takes s = budget - fees (the **whole budget is spent**; s = net or net + 1); tokens = floor((s - 1) x vt / (vq + s -
  1)), capped at the real tokens. Fee before the curve. 20 of 20 (fees: 20 of 20 also equal ceil(s x bps)).
- **buy, exact tokens out** (`buy_v3` seen; `buy` and `buy_v2` with fees not seen, the SDK gives the same rule):
  s = floor(t x vq / (vt - t)) **+ 1** (also when the division is exact); fees ceil per component on s; debit s + fees.
  3 of 3.
- **block 0 tax**: rate p + tax with one ceiling on the sum; `block0_fee` = floor(s x tax / 10,000) inside `fee` (s.3).

PumpSwap, Q = vault quote + `virtual_quote_reserves` (pre-trade), B = vault base, rates lp, pr, cr:
- **sell** (`sell`, `sell_v2`): q = floor(Q x b / (B + b)); lp, protocol and creator fee each ceil(q x rate / 10,000);
  the seller gets q minus the three (**fee on the output**). 73 of 73.
- **buy, exact base out** (`buy`, `buy_v2`): q = ceil(Q x o / (B - o)); the three fees each ceil(q x rate / 10,000),
  **added on top**: debit q + fees. 28 of 28.
- **buy, exact quote in** (`buy_exact_quote_in`, `buy_exact_quote_in_v2`): net0 = floor(budget x 10,000 / (10,000 + lp
  + pr + cr)); the three fees each ceil(net0 x rate / 10,000); if net0 + fees > budget, net = net0 - the excess; out =
  floor(B x (net - 1) / (Q + net - 1)); the debit net + fees is at most the budget. In this event `quote_amount_in` is
  the **budget** and `user_quote_amount_in` is **net** (in exact-out buys the latter is the debit). 31 of 31.

Every rounding is in the venue's favour: floors on what the user receives, ceilings on fees and on what the user pays,
and the extra "- 1" (exact-in) and "+ 1" (exact-out) on top.

### math.ts against the chain (venues/math.ts as of this session; paper-model.ts uses curveBuy, curveSell, cpAmountOut)

"Over" = math.ts more favourable to the bot than the chain (a bug: math.ts must round in the venue's favour).

| Venue, side | Instruction(s) | Trades | math.ts call | Equal | Over (bot-favourable) | Under (venue-favourable) | Largest difference |
|---|---|---|---|---|---|---|---|
| pump.fun, buy | exact-in: buy_exact_sol_in 2, buy_exact_quote_in_v2 7, _v3 11 | 20 | `curveBuy(state, budget, p + c)` vs tokens | 0 | **0** | 20 | -4,046,367,787 token units |
| pump.fun, buy | exact-out: buy_v3 3 | 3 | `cpAmountIn(tokens, vq, vt, p + c)` vs debit | 0 | **1 (by 1 lamport)** | 2 | +134,555 lamports (under); -1 (over) |
| pump.fun, sell | sell 6, sell_v2 5, sell_v3 13 | 24 | `curveSell(state, tokens, p + c)` vs net | 12 | **12 (each by exactly 1 lamport)** | 0 | +1 lamport |
| PumpSwap, buy | exact-in: buy_exact_quote_in 27, _v2 4 | 31 | `cpAmountOut(budget, Q, B, total)` vs out | 1 | **0** | 30 | -21,976,106 base units |
| PumpSwap, buy | exact-out: buy 26, buy_v2 2 | 28 | `cpAmountIn(out, Q, B, total)` vs debit | 0 | **0** | 28 | +2,539,163,658 quote units (non-SOL quote); +129,243 lamports on WSOL pools |
| PumpSwap, sell | sell 67, sell_v2 6 | 73 | `cpAmountOut(base in, B, Q, total)` (as paper-model.ts) vs net | 0 | **61** | 12 | +375,489 lamports on WSOL pools (+13,968,204,833 units of a non-SOL quote); **up to 1.43 bps of the output** (that sell was 1.27% of the base reserve) |

Why, and how far it goes (synthetic sweep with the chain rules above, live fee sets, fresh / mid / late curve and a
small and a large pool; scratch `crossover.mjs`):
1. **PumpSwap sell (paper-model.ts line 548): a real bug.** `cpAmountOut` takes the fee from the token input before the
   curve; PumpSwap takes it from the quote output after the curve. For the same rate, fee-on-input pays out more by a
   factor of about (1 + x f) for a sale of x of the base reserve at fee f: at 1.25%, +1.2 bps of the output at x = 1%,
   +11 bps at 10%, +42 bps at 50%; at 0.30%, +0.3, +2.7 and +10 bps; plus up to 3 base units on tiny sells from the
   three separate ceilings. The fee-on-output form with three ceilings equals the chain on 73 of 73.
2. **pump.fun sell: `curveSell` is 1 lamport bot-favourable on about half of all amounts** (12 of 24 live; 77-97% of
   amounts in the sweep), because it rounds one ceiling over the summed rate, while the program rounds protocol and
   creator fee up separately (ceil(a) + ceil(b) is ceil(a + b) or one more). Never more than 1 with two components.
3. **pump.fun exact-in buy: `curveBuy` is pessimistic for every budget above 12,160 lamports** (it takes ceil(B x f)
   off the budget, where the program divides by (1 + f), about f^2 x B more net); for budgets of 12,160 lamports or less
   it can give more tokens than the chain (6,423 of the budgets 2..200,000; the "- 1" and the two ceilings dominate).
   Same shape for **PumpSwap exact-in `cpAmountOut`**: pessimistic above 16,880 base units at 1.25%, 20,250 at 1.20%,
   333,000 at 0.30% (20/5/5) and 220,666 at 0.30% (25/5/0); bot-favourable below those.
4. **`cpAmountIn` (exact-out; not used by paper-model today)**: below the chain's debit by at most 1 lamport (curve,
   whose cost carries the "+ 1") or 2 base units (PumpSwap, three ceilings) on small amounts; pessimistic on large ones
   (it grosses up by 1 / (1 - f), the chain by 1 + f).
5. `marketCapLamports` (floor) and `selectFeeTier` (last threshold at or below) agree with the SDK's formula and tier
   rule on all 132 trades when given the effective quote and the live mint supply; `selectFeeTier` throws where the SDK
   would return the first tier for a table that does not start at 0 (fail closed; both live tables start at 0).

The bot's own sizes (well above 0.0003 SOL) sit far from the crossovers in 3, so only 1 and 2 bite in practice; but
as written math.ts is not "every rounding in the venue's favour" for any of the three paths paper-model.ts uses. The
exact rules above would make it exact instead of approximately pessimistic.

Raydium CPMM: not replayed (optional; unsupported in 3c).

## 6. Still UNVERIFIED, and what would settle it

- **The bytes past 287 in 300 and 301 B pools** (57 of 63 pools, all zero): what they are for. Settles with a newer
  published IDL or a pump announcement; until then 3c must decide whether a zero tail is accepted or refused.
- **Other legacy curve lengths** besides 150, 151 and 166 (only 8 graduated legacy curves seen). Settles with a larger
  sample of graduated curves (PumpSwap canonical pools' base mints, read in batches of 100).
- **Stable tiers live**: no USDC-quoted pool or curve was found among the recorded trades. The selection rule and units
  are from SDK source (pump-swap-sdk 2.2.0, pump-sdk 4.3.1; the programs are closed source): MEDIUM. Settles with one
  USDC-quoted canonical pool's trades (fee bps against `stable_fee_tiers`).
- **Pre- or post-trade reserves for the tier**: the 47 canonical trades match either; the SDK says pre-trade (MEDIUM).
  Settles with a trade whose pre- and post-trade market caps straddle a threshold.
- **Legacy `buy` and `buy_v2` exact-out on the curve with fees**: not in the sample (only the mayhem agent used legacy
  `buy`, fee 0); the SDK gives the same rule as `buy_v3`. Settles with a few such trades.
- **Mayhem agent pricing**: its zero-fee trades do not follow the constant-product formula from the event's reserves;
  how they are priced is unknown (docs say little). Not needed for the bot's own trades (user trades on mayhem coins
  follow the normal rules: those in the sample did).
- **Why `block0_tax_bps` changed** (0 on 2026-11-30, 100 now) and since when: no newer docs commit or announcement in
  the repo. Settles with pump's announcement channel (not read: X/Telegram) or the admin transaction (not searched).
- Raydium CPMM rounding (optional, unsupported in 3c), and PumpSwap `multi_hop_swap` legs (excluded; their events
  carried rates 0/5/0 and 20/0/30 that the fee rule above does not produce, so a route's legs are priced some other
  way: the bot must not read a multi-hop event as a normal trade).
