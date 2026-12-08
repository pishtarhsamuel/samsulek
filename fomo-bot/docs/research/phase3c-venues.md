# Phase 3c research: venue layouts, fees and rounding (U20, U21, U26)

Researcher: `researcher` (Claude, read-only). Checked 2026-12-08 from the cloud sandbox. The facts are in
`docs/VERIFIED_FACTS.md` section 13. This note builds on `phase3-data-safety.md` (section 11's research) and does not
repeat it. Nothing was signed, no key or wallet was made, FOMO's app and API were never contacted. Point P7 and D13:
no wallet address, transaction signature or coin mint is in this note; exact trade amounts stay in the session
scratchpad; only counts, sizes, rates and largest differences are recorded here.

Status: IN PROGRESS (written as the work goes; a section marked "pending" is not done yet).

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

(continued below as the work goes)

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

## 3. U20 live checks on curves (pending)

## 4. U21: PumpSwap Pool (pending)

## 5. U26: rounding replay (pending)

## 6. Still UNVERIFIED (pending)
