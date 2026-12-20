# Phase 3f research: the sell probe's instructions, error codes and first live probes

Researcher: `researcher` (Claude, read-only). Checked 2026-12-15 (sources, first 18 live calls) and 2026-12-16 06:10-06:13Z
(18 more live calls after a pause) from the cloud sandbox. The facts are in `docs/VERIFIED_FACTS.md` section 18; this
note gives the method, the call log, the full account tables and what PHASE3_DESIGN s.5.7 must change. Task (step 3f,
PHASE3_DESIGN s.5.7, s.12 U23 and U29): (1) U23, the exact accounts and data of pump `sell_v3`, pump `sell_v2` and
PumpSwap `sell`; (2) which venue pays wSOL and the exact SPL instructions for the wSOL helper; (3) the error codes the
probe judges; (4) a first live look at U29: unsigned simulations of a `sell_v3` and a PumpSwap `sell` by real holders;
(5) anything in s.5.7 that the sources contradict.

Nothing was signed or sent: every transaction was built by hand in a scratch script with one 64-zero-byte signature and
a zero blockhash, and only passed to `simulateTransaction` with `sigVerify: false, replaceRecentBlockhash: true`
(chain/rpc.ts's exact config). No key or wallet was made or read, FOMO's app and API were never contacted, no package
was installed, nothing under `src/` or `tests/` was changed.

Status: DONE for tasks 1, 2, 3 and 5. Task 4 is done for `sell_v3` (a success and two failures), PumpSwap `sell` (a
success and two failures) and, beyond the ask, `sell_v2` on a cashback coin (a success after a live 6094). The rest of
U29 (a frozen account, a paused mint, a hook failure, an account the sell creates) is still open (s.7).

D13 and P7: every address in this note is a public program id or a protocol PDA. The coins, curves, pools, holders,
their token accounts, accumulators, the venues' fee and buyback recipient wallets (protocol wallets, but not PDAs),
every signature and every exact holder balance stayed in the session scratchpad (`research3f/`) and are not in git.
Amounts quoted below are those of the simulated sells, which no one executed.

## 1. Sources

| Key | Source | Pinned at | How read |
|---|---|---|---|
| [pump] | https://github.com/pump-fun/pump-public-docs: idl/pump.json, idl/pump_amm.json, docs/instructions/{TRADE_V3,SELL,PUMP_SWAP_TRADE_V2}.md, docs/{PUMP_CASHBACK_README,PUMP_SWAP_README,FEE_RECIPIENTS,FEE_RECIPIENT_ROTATION,BREAKING_FEE_RECIPIENT}.md | `e244b35ba70864c029411e81ed1bbd4dee4d2926` (committed 2026-11-28T03:20+04:00); `git ls-remote` on 2026-12-15 20:09Z: still `HEAD` and `refs/heads/main` | shallow clone into its own new scratch folder, read as data (IDLs parsed by a scratch script) |
| [sdk] | npm `@pump-fun/pump-sdk` **4.3.1** (2026-10-22) and `@pump-fun/pump-swap-sdk` **2.2.0** (2026-10-19), still the registry's `latest` on 2026-12-15; maintainers `oussama-baton`, `security-baton`; repos github.com/pump-fun/pump-sdk and pump-swap-sdk | tarballs from registry.npmjs.org, sha512 equal to the registry's `integrity` | unpacked into their own scratch folders, read as source (src/sdk.ts, src/bondingCurve.ts, src/fees.ts; src/sdk/offlinePumpAmm.ts, src/sdk/fees.ts, src/sdk/pda.ts); not installed, nothing run |
| [ata] | https://github.com/solana-program/associated-token-account: interface/src/{instruction,address}.rs, program/src/processor.rs | head `efac70a21530802adc55b61259469d8c309b5d09` (2026-12-15) | blobless shallow clone, files read with `git show` |
| [token] | https://github.com/solana-program/token: interface/src/{instruction,error}.rs, pinocchio/interface/src/error.rs, pinocchio/program/src/processor/close_account.rs | head `a33cf713bb4372a7fdfd530deb43d72db6c5b939` (2026-12-15) | as [ata] |
| [t22] | https://github.com/solana-program/token-2022: interface/src/error.rs | head `2b687f193bfa3c985bdcbf68de410eaae3089a9b` (2026-12-15), compared with tags program@v11.1.0, program@v12.0.0 and commits `bc43ebc` (s.11), `7fd1ce6` (s.15) | as [ata]; the file is byte-identical at all five (sha256 `15daf972b1332208...`) |
| [anchor] | https://github.com/solana-foundation/anchor: lang/error/src/lib.rs | head `bcc23b3d53cddae86db1a5aebe1d4ff758199cfc` (2026-12-10) | as [ata] |
| [repo] | `src/core/encode.ts` (base58), `src/venues/pda.ts` (findPda, canonicalPoolPda), `src/chain/rpc.ts` (the simulate config and local check, read) | this branch | the pure functions imported unchanged by Node's type stripping from scratch scripts |
| [vf] | VERIFIED_FACTS s.11 (error shape, attribution, token and venue error codes), s.13 (layouts, discriminators, rounding), s.14 (protocol PDAs), s.17 (rent, accumulators, `e244b35` at head) | this branch | cited, not redone |
| [live] | `api.mainnet-beta.solana.com` JSON-RPC | 2026-12-15 20:17:20-20:20:50Z and 2026-12-16 06:10:41-06:12:32Z | 36 read-only requests (s.3), Node 26.13.0 fetch through the sandbox proxy |

github.com (clone, ls-remote, fetch) and registry.npmjs.org answered; no host was blocked. The pump programs are closed
source: the IDLs, docs and SDKs are pump's public statement, and the live simulations test them against the deployed
programs (pump.fun and PumpSwap last deployed 2026-12-04, s.17; not re-read here).

## 2. Method

- IDLs parsed by a scratch script that prints each instruction's accounts (writable, signer, fixed address or PDA seeds
  and program) and args; the 32-byte seed constants decoded to base58: `8c97258f...` = the ATA program, `0c35ffa9...` =
  pump fees, `0156e0f6...` = pump.fun, `0c14defc...` = PumpSwap. Protocol PDAs derived with the repo's findPda and
  compared with s.14 (Global, GlobalConfig, both FeeConfigs: equal) plus the two event authorities (new here).
- Error enums of the Rust sources counted by a scratch parser that strips comments, strings and `#[...]` attributes by
  bracket matching (a first, line-based version miscounted Token-2022's multi-line `#[error(...)]` attributes and
  put MintPaused at 69; the corrected count agrees with s.11).
- Live: every request at least 1.6 s after the previous one, a 30 s timeout, a backoff of 10 s doubling on HTTP 429
  (never needed), commitment `confirmed` (as chain/rpc.ts), base64 only. One line per request (method, time, status,
  context slot, size; no parameter) went to the scratchpad's `calls.jsonl`.
- Coins and holders: recent successful pump.fun or PumpSwap transactions (getSignaturesForAddress, getTransaction)
  named a coin whose curve PDA (or canonical WSOL pool PDA, s.14) owned one of the transaction's token balances. The
  holders came from s.5.6's Token-2022 query (b) (mint at 0 plus `[2]` at 165, slice 0..72): the curve or pool, the
  creator and the top 10 excluded, shuffled, three candidates read in one getMultipleAccounts with the needed protocol
  accounts; a candidate qualified if System-owned, `space` 0, its token account the ATA, mint and owner matching, state
  1 and the amount covering the sale. The first curve attempt (from a just-traded holder) is kept as a failure case.
- Size of the simulated sale (`plannedTokens`): about 0.01 SOL of tokens at the pre-read reserves (not s.5.7's
  per-trade-cap size), capped at the holder's balance; minimum out 1.
- Transactions: v0, no lookup tables, accounts ordered writable signer, readonly signer, writable, readonly; header
  `[1, 0, readonly unsigned]`; one zero signature. The simulate config was chain/rpc.ts's `calls.simulate` exactly
  (`encoding base64, commitment confirmed, sigVerify false, replaceRecentBlockhash true, innerInstructions false,
  minContextSlot` = the pre-read's slot, never `accounts`). Sizes 692, 940 and 989 B (limit 1,232).
- Judging the results: the seller's token-account entries in pre/postTokenBalances, `proceeds = payer post - payer pre
  + fee` (s.5.7 step 5), and the venue's own event decoded from its `Program data:` line with the IDL layout (pump
  TradeEvent `bddb7fd34ee661ee`, PumpSwap SellEvent `3e2f370aa503dc2a`) to recompute s.13's rounding on the reserves
  the simulation actually saw.

## 3. Live calls

| # | UTC | Method | Purpose | Context slot | Answer |
|---|---|---|---|---|---|
| 1 | 12-15 20:17:20 | getSignaturesForAddress | pump.fun, limit 25 | | 25 entries, 5 successful |
| 2-6 | 20:17:22-28 | getTransaction | find a curve coin and holders (v1 x2, legacy, v0 x2) | | 3 holder candidates of 2 coins |
| 7 | 20:17:52 | getMultipleAccounts | pre-read 1: Global, curve FeeConfig, curve, mint, wallet, token account, accumulator, wSOL ATA, curve ATA | 481,937,082 | all qualify |
| 8 | 20:18:21 | simulateTransaction | `sell_v3`, 17 accounts | 481,937,212 (+130) | **Custom 6023** (holder had sold) |
| 9 | 20:18:54 | getProgramAccounts | Token-2022 holders of that coin (query b) | 481,937,360 | 322 accounts, 104,138 B |
| 10 | 20:18:55 | getMultipleAccounts | pre-read 2: curve, Global, FeeConfig, 3 x (wallet, token account, accumulator) | 481,937,366 | 3 of 3 qualify |
| 11 | 20:18:57 | simulateTransaction | `sell_v3`, 17 accounts | 481,937,377 (+11) | **success** |
| 12 | 20:19:54 | getSignaturesForAddress | PumpSwap, limit 25 | | 14 successful |
| 13-14 | 20:19:56-57 | getTransaction | find canonical WSOL pool coins | | 2 coins |
| 15 | 20:20:45 | getProgramAccounts | Token-2022 holders of the pool coin (query b) | 481,937,867 | 1,829,322 B |
| 16 | 20:20:46 | getMultipleAccounts | pool, GlobalConfig, PumpSwap FeeConfig, mint, pool_v2 PDA, 3 x (wallet, token account) | 481,937,874 | pool 301 B; holder chosen |
| 17 | 20:20:48 | getMultipleAccounts | pre-read: wallet, token account, wSOL ATA, pool, vaults, recipient ATAs | 481,937,882 | |
| 18 | 20:20:49 | simulateTransaction | [create_idempotent, PumpSwap `sell` 24 accounts, close_account] | 481,937,889 (+7) | **success** |
| 19 | 12-16 06:10:41 | getMultipleAccounts | pre-read (same holder, 10 h later) | 482,100,770 | balance 0 |
| 20 | 06:10:43 | simulateTransaction | PumpSwap `sell`, 21 accounts only, amount 0 | 482,100,776 (+6) | Custom 6001 |
| 21 | 06:10:57 | getProgramAccounts | the pool coin's holders again (query b) | 482,100,843 | 15,467 accounts, 4,995,100 B |
| 22-23 | 06:10:59-11:01 | getMultipleAccounts | new holder; pre-read | 482,100,848; 482,100,856 | |
| 24 | 06:11:02 | simulateTransaction | PumpSwap `sell`, 21 accounts only | 482,100,864 (+8) | **Custom 6062** |
| 25 | 06:11:16 | getProgramAccounts | pump.fun: dataSize 206, byte 82 = 1 (cashback), byte 48 = 0 (active), slice 0 B | 482,100,927 | 6,828 curves |
| 26-29 | 06:11:53-58 | getSignaturesForAddress, getTransaction, getProgramAccounts, getMultipleAccounts | one random cashback curve's mint and holders | 482,101,108-114 | 7 token accounts, all empty: dead coin |
| 30 | 06:12:15 | getProgramAccounts | as #25, slice 32..40 (real SOL) to rank | 482,101,195 | 6,828; 217 with at least 1 SOL, 16 with 10 |
| 31-34 | 06:12:16-21 | getSignaturesForAddress, getTransaction, getProgramAccounts, getMultipleAccounts | a top-50 cashback curve's mint, holders, pre-read | 482,101,213-220 | 3 of 3 qualify |
| 35 | 06:12:30 | simulateTransaction | `sell_v3` on the cashback coin | 482,101,258 (+38) | **Custom 6094** |
| 36 | 06:12:31 | simulateTransaction | `sell_v2`, 26 accounts, same holder | 482,101,266 (+46) | **success** |

Totals: **36 requests**, all HTTP 200, no JSON-RPC error, no 429: getSignaturesForAddress 4, getTransaction 9,
getMultipleAccounts 9, getProgramAccounts 7, simulateTransaction 7. getSignaturesForAddress and getTransaction (13
requests) were used only to find coins and holders; they are read-only but outside the four methods the task listed.
apiVersion: 4.5.0-rc.1 on getMultipleAccounts and simulateTransaction; the Token-2022 holder queries answered as
`4.5.0-rc.1+cloudbreak0.3.0-dev...` (12-15) and `4.5.0+cloudbreak0.3.0-dev...` (12-16), the pump.fun scans (#25, #30)
as `4.3.0-beta.2` (s.10's separate getProgramAccounts pool): the public endpoint routes getProgramAccounts to more than
one backend.

## 4. Findings

### 4.1 U23: pump `sell_v3` (`1c92de7726c469d5`, 17 accounts) [pump] idl/pump.json, TRADE_V3.md; [sdk] tradeV3Accounts; [live] #11

| # | Account | w | s | Derivation |
|---|---|---|---|---|
| 0 | global | | | PDA `["global"]` under pump.fun = `4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf` |
| 1 | base_mint | | | the coin |
| 2 | quote_mint | | | WSOL for a SOL curve (the curve stores the zero key) |
| 3 | base_token_program | | | the mint's owner (Token-2022 for create_v2 coins) |
| 4 | quote_token_program | | | SPL Token for WSOL |
| 5 | bonding_curve | w | | PDA `["bonding-curve", base_mint]` under pump.fun |
| 6 | associated_base_bonding_curve | w | | ATA (curve, base_token_program, base_mint) |
| 7 | associated_quote_bonding_curve | w | | ATA (curve, quote_token_program, quote_mint); SOL curve: "not used and does not need to exist" (live: absent) |
| 8 | user | w | s | the seller = fee payer |
| 9 | associated_base_user | w | | the seller's token account, "Must exist"; no seeds in the IDL (live: the ATA) |
| 10 | associated_quote_user | w | | ATA (user, SPL Token, WSOL); SOL curve: not used, need not exist (live: absent) |
| 11 | user_volume_accumulator | w | | PDA `["user_volume_accumulator", user]` under pump.fun; "Created if missing, paid by `user`", 137 B (682,375 lamports at s.17's rent) |
| 12 | fee_config | | | PDA `["fee_config", pump.fun id]` under pump fees = `8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt` |
| 13 | buyback_fee_recipient | w | | SOL curve: one of `Global.buyback_fee_recipients[8]` (bytes 741..997) itself; token-paired: that wallet's quote ATA. Checked on every trade, never created |
| 14 | system_program | | | `11111111111111111111111111111111` |
| 15 | event_authority | | | PDA `["__event_authority"]` under pump.fun = `Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1` |
| 16 | program | | | `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P` |

Data (24 B): discriminator, `amount` u64 LE (> 0), `min_sol_output` u64 LE ("least quote ... after the protocol and
creator fee"). No fee recipient, creator vault, sharing config or fee program; mayhem coins take the same accounts;
cashback coins fail with 6094 (live, #35). The curve gets "a small rent top-up if the account still has an older,
shorter layout", paid by the user; every active curve read in s.17 was 206 B, so no top-up is expected on a curve the
vet passes. The SDK's `sellV3Instructions` adds nothing for a SOL curve (a quote-ATA create only on a token quote).

### 4.2 U23: pump `sell_v2` (`5df6823ce7e940b2`, 26 accounts) [pump] idl/pump.json, SELL.md, FEE_RECIPIENTS.md; [sdk] getSellV2InstructionInternal; [live] #36

| # | Account | w | Derivation |
|---|---|---|---|
| 0-4 | global, base_mint, quote_mint, base_token_program, quote_token_program | | as `sell_v3` 0-4 |
| 5 | associated_token_program | | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` |
| 6 | fee_recipient | w | non-mayhem: `Global.fee_recipient` (41..73) or `fee_recipients[7]` (162..386), the 8 rotated ones (s.11); mayhem: `reserved_fee_recipient` (483..515) or `reserved_fee_recipients[7]` (516..740) |
| 7 | associated_quote_fee_recipient | w | ATA (6, quote_token_program, quote_mint); docs "ATA rent if missing" |
| 8 | buyback_fee_recipient | w | `Global.buyback_fee_recipients[8]` |
| 9 | associated_quote_buyback_fee_recipient | w | ATA (8, quote_token_program, quote_mint) |
| 10 | bonding_curve | w | as `sell_v3` 5 |
| 11-12 | associated_base_bonding_curve, associated_quote_bonding_curve | w | as `sell_v3` 6-7 |
| 13 | user | w, s | |
| 14-15 | associated_base_user, associated_quote_user | w | as `sell_v3` 9-10 ("seed constrained but native SOL is used for the transfer") |
| 16 | creator_vault | w | PDA `["creator-vault", BondingCurve.creator]` under pump.fun; "Rent-exempt top-up if needed" |
| 17 | associated_creator_vault | w | ATA (16, quote_token_program, quote_mint); "ATA rent if missing" |
| 18 | sharing_config | | PDA `["sharing-config", base_mint]` under pump fees; may be uninitialized (IDL docs) |
| 19 | user_volume_accumulator | w | as `sell_v3` 11, "Initialized if needed, paid by `user`" |
| 20 | associated_user_volume_accumulator | w | ATA (19, quote_token_program, quote_mint); "ATA rent if missing" |
| 21 | fee_config | | as `sell_v3` 12 (seeds under the fee_program account) |
| 22 | fee_program | | `pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ` |
| 23-25 | system_program, event_authority, program | | as `sell_v3` 14-16 |

Data: discriminator, `amount` u64 LE, `min_sol_output` u64 LE. No remaining accounts (SDK). Live on a cashback SOL
curve (#36, 989 B, 26 keys, header `[1, 0, 12]`): success, 73,391 CU, the seller's decrease exactly `plannedTokens`,
proceeds (payer change + fee) 9,872,315 = the quote on the pre-read reserves exactly (the curve did not move in 46
slots). Where the lamports went: seller +9,867,315 (native); fee recipient +47,488 and buyback wallet +47,487 (native:
the 95 bps protocol fee 94,975 split, buyback 5,000 bps of it); the creator part, 30 bps = 29,992, went to the
seller's own user volume accumulator as cashback (TradeEvent `creator_fee` 0, `cashback_fee_basis_points` 30); creator
vault unchanged; the quote ATAs of 7, 9, 12, 15, 17 and 20 and the sharing config all absent before and after:
**nothing was created**. The accumulator held 1,844,400 lamports (an old rent amount, s.17).

### 4.3 U23: PumpSwap `sell` (`33e685a4017f83ad`, 21 IDL accounts plus remaining) [pump] idl/pump_amm.json, PUMP_SWAP_TRADE_V2.md, PUMP_CASHBACK_README.md, BREAKING_FEE_RECIPIENT.md; [sdk] offlinePumpAmm.ts `sellInstructionsNoPool`, `swapAccounts`; [live] #18, #24

| # | Account | w | s | Derivation |
|---|---|---|---|---|
| 0 | pool | w | | the canonical pool (s.14) |
| 1 | user | w | s | |
| 2 | global_config | | | PDA `["global_config"]` under PumpSwap = `ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw` |
| 3 | base_mint | | | `Pool.base_mint` (43..75) |
| 4 | quote_mint | | | `Pool.quote_mint` (75..107), WSOL |
| 5 | user_base_token_account | w | | the seller's token account (no seeds in the IDL; live: the ATA) |
| 6 | user_quote_token_account | w | | the seller's WSOL ATA: the payout lands here (wSOL) |
| 7 | pool_base_token_account | w | | `Pool.pool_base_token_account` (139..171) |
| 8 | pool_quote_token_account | w | | `Pool.pool_quote_token_account` (171..203) |
| 9 | protocol_fee_recipient | | | one of `GlobalConfig.protocol_fee_recipients[8]` (57..313); mayhem pools: `reserved_fee_recipient` (385..417) or `reserved_fee_recipients[7]` (418..642) (SDK `getFeeRecipient`) |
| 10 | protocol_fee_recipient_token_account | w | | ATA (9, quote_token_program, quote_mint) |
| 11 | base_token_program | | | |
| 12 | quote_token_program | | | SPL Token |
| 13 | system_program | | | |
| 14 | associated_token_program | | | the ATA program |
| 15 | event_authority | | | PDA `["__event_authority"]` under PumpSwap = `GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR` |
| 16 | program | | | `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA` |
| 17 | coin_creator_vault_ata | w | | ATA (18, quote_token_program, quote_mint) |
| 18 | coin_creator_vault_authority | | | PDA `["creator_vault", Pool.coin_creator (211..243)]` under PumpSwap |
| 19 | fee_config | | | PDA `["fee_config", PumpSwap id]` under pump fees = `5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx` |
| 20 | fee_program | | | pump fees |
| r0, r1 | cashback only (`Pool.is_cashback_coin`, byte 244, = 1): the user volume accumulator's quote ATA, then the accumulator | w, w | | accumulator = PDA `["user_volume_accumulator", user]` under **PumpSwap** (not pump.fun's) |
| next | pool_v2, when `Pool.coin_creator` is not the zero key | | | PDA `["pool-v2", base_mint]` under PumpSwap (live: no account at it, accepted) |
| last two | buyback recipient wallet, then its quote ATA | -, w | | one of `GlobalConfig.buyback_fee_recipients[8]` (643..899); ATA (wallet, SPL Token, WSOL) |

Data: discriminator, `base_amount_in` u64 LE, `min_quote_amount_out` u64 LE. So a non-cashback canonical pool with a
coin creator takes **24 accounts** (23 with a zero coin creator; 26 on a cashback pool), as the pump notice of the
April upgrade also counted ("Sell instructions should have 24 accounts for non cashback coins ... 26 for cashback
coins"). The SDK wraps the sell in its user-side setup: for a pool shorter than 300 B (`POOL_ACCOUNT_NEW_SIZE`) it first
adds `extend_account` (`ea66c2cb96483ee5`: account (w), user (w, s), System, event_authority, program; no args); it
creates the user's WSOL ATA with `create_idempotent` when it is missing and closes it after the sell
(`createCloseAccountInstruction(ata, user, user)`, SPL Token).

Live (#18; 940 B, 24 distinct keys): [create_idempotent, sell, close_account] succeeded: 88,416 CU in all (ATA 13,413,
sell 74,885, close 118), fee 5,000, 7 slots after the pre-read; the pool 301 B, not cashback, not mayhem, positive
`virtual_quote_reserves`; the seller's decrease exactly `plannedTokens`; the WSOL ATA 0 lamports before and after and in
neither token list; proceeds (payer change + fee) 10,138,833 = the SellEvent's `user_quote_amount_out`. Fees: lp 20 bps
20,473, protocol 5 bps 5,119 (2,560 to the protocol recipient's ATA, 2,559 to the buyback ATA: buyback 5,000 bps of the
protocol fee), coin creator 70 bps 71,653. The protocol recipient's, buyback's and creator vault's WSOL ATAs all
existed: the sell created nothing but our own WSOL ATA (rent paid and refunded in the same transaction).

The 21 IDL accounts alone (#24, 841 B): `{"InstructionError":[1,{"Custom":6062}]}`, `AnchorError thrown in
programs/pump-amm/src/instructions/swap/sell.rs:520. Error Code: InvalidPoolV2. Error Number: 6062. Error Message:
pool_v2 remaining account is missing or invalid.`, 64,807 CU: the token and wSOL transfers had already run inside the
instruction and were rolled back. With amount 0 (#20, a holder whose balance had gone to 0, my script capped the sale
at it) the program stopped earlier: 6001 `ZeroBaseAmount` at sell.rs:110 with `Left: 0` / `Right: 0`.

### 4.4 Payout currency and the wSOL helper (task 2)

- **pump.fun curves pay native SOL** on `sell_v2` and `sell_v3`: PUMP_CASHBACK_README ("Pump AMM uses WSOL whereas the
  Pump program uses native lamports for swaps"), SELL.md (account 16: "native SOL is used for the transfer"),
  TRADE_V3.md (the user's WSOL ATA "is not used and does not need to exist"); live #11 and #36: the seller's lamports
  rose by the net, the WSOL ATA absent before and after. No wSOL helper on the curve.
- **PumpSwap pays WSOL** into `user_quote_token_account` (v2 docs: "For SOL pools this is a wrapped SOL account. Must
  exist."; v1 SDK: create it when missing, close it after to unwrap). Live #18 as above.
- **ATA `CreateIdempotent`** [ata]: program `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`, data **one byte `0x01`**
  (Borsh enum index: Create 0, or empty data; CreateIdempotent 1; RecoverNested 2; CreateWithArgs 3, which the Rust
  program refuses: "Only supported by p-ATA"); accounts **[funding account (w, s; "must be a system account"), the ATA
  (w), wallet (r), mint (r), System program (r), token program (r)]**; ATA = find_program_address([wallet, token
  program, mint], ATA program). If the account exists, is owned by the token program and unpacks: owner must be the
  wallet (else ATA error InvalidOwner), mint must match (else InvalidAccountData), then Ok with no change; otherwise it
  must be System-owned (else IllegalOwner) and is created and initialized (165 B for SPL Token; rent from the funder).
  Live logs: `Program log: CreateIdempotent`, Token returns 165 (`pQAAAAAAAAA=`) to the size query, System create,
  `Initialize the associated token account`, two Token instructions.
- **SPL Token `CloseAccount`** [token]: data **one byte `0x09`**; accounts **[account to close (w), destination (w),
  owner (r, s)]** (multisig: owner not signer plus M signers). All lamports go to the destination; a non-native account
  must hold 0 tokens (else `NonNativeHasBalance`, 11); **a native (WSOL) account closes with its balance** (that is the
  unwrap); source equal to destination: InvalidAccountData; the authority is the close authority if set, else the
  owner (p-token close_account.rs). Live: 118 CU.
- Consequence for proceeds: when the WSOL ATA did not exist, payer change + fee = proceeds exactly (rent paid and
  refunded inside the transaction). If the holder **already has** a WSOL ATA, `create_idempotent` does nothing and the
  close sweeps its old lamports (rent and any wSOL) into the payer, so s.5.7's formula would overstate proceeds. The
  ATA is in the transaction's key list, so `preBalances` gives its lamports at simulation time: proceeds = payer change
  + fee + (WSOL ATA post - pre) is right in both cases. Not seen live (s.7).

### 4.5 Error codes (task 3) [pump] IDLs; [token]; [t22]; [anchor]; [live]

| Code | Program | Name (message) | s.5.7 says | Verdict |
|---|---|---|---|---|
| 6005 | pump.fun | BondingCurveComplete | curve-complete | name right |
| 6094 | pump.fun | CashbackCoinNotSupported ("v3 trades do not support cashback coins; use the v2 instructions") | one `sell_v2` simulation | right; **seen live** (#35, trade_v3.rs:153, 31,844 CU), and the `sell_v2` then passed |
| 6021 | PumpSwap | DisabledSell | venue-disabled | name right |
| 6079 | PumpSwap | CashbackCoinNotSupported ("**v2** trades do not support cashback coins; use the **v1** instructions") | inconclusive on `sell` | **wrong instruction**: the v1 `sell` the probe uses serves cashback pools (with two remaining accounts); 6079 comes only from v2 trades |
| 1 | SPL Token, Token-2022 | InsufficientFunds | next holder | right, but the curve checks first: pump.fun **6023 NotEnoughTokensToSell** (`Left: <balance>` / `Right: <amount>`) **seen live** (#8) before any token CPI; add it |
| 3, 4, 18 | SPL Token, Token-2022 | MintMismatch, OwnerMismatch, MintDecimalsMismatch | our probe wrong | names right |
| 17 | SPL Token, Token-2022 | AccountFrozen | honeypot | right |
| 37 | Token-2022 only | NonTransferable | honeypot | right (SPL Token has only 0-19) |
| 67 | Token-2022 only | MintPaused | honeypot | right (Token-2022: 69 variants 0-68; 68 PendingBalanceNonZero) |
| 100-5999 | Anchor framework | 100 InstructionMissing .. 5000 Deprecated; programs from `ERROR_CODE_OFFSET` 6000 | our probe wrong | the range used is a superset of 100-5000: fine |

Other codes a sell can raise, for the judging table: pump.fun 6003 TooLittleSolReceived (with minimum out 1, only a
zero payout), 6022 SellZeroAmount, 6023 NotEnoughTokensToSell, 6057 BuybackFeeRecipientNotAuthorized, 6062
BuybackFeeRecipientMissing, 6072 MissingCashbackAccounts, 6073 InvalidCashbackAccumulator, 6074 InvalidBondingCurveV2
(legacy `sell` only). PumpSwap 6001 ZeroBaseAmount (live), 6004 ExceededSlippage (zero payout), 6013
InvalidProtocolFeeRecipient, 6053 BuybackFeeRecipientNotAuthorized, 6058 BuybackFeeRecipientMissing, 6059
MissingCashbackAccounts, 6060 InvalidCashbackAccumulator, 6061 InvalidCashbackAccumulatorAta, **6062 InvalidPoolV2**
(live), **6063 InsufficientRealQuoteReserves** ("BOOST: sell output exceeds the real quote vault ... payout is capped at
real_vault": a liquidity outcome on boosted pools, not a honeypot), 6080 MayhemPoolNotSupported (v2 only). Token-2022 42
CpiGuardTransferBlocked: a holder-side setting, so "next holder". Counts unchanged since s.11: pump.fun 114 errors
(6000-6113), PumpSwap 88 (6000-6087).

Failure logs of both venues have the Anchor form `Program log: AnchorError thrown in <source file>:<line>. Error Code:
<Name>. Error Number: <n>. Error Message: <message>.`, sometimes followed by `Program log: Left: <n>` and `Program log:
Right: <n>` (a `require_gte`-style check), then the `consumed` line and `Program <id> failed: custom program error:
0x<hex>`: the first `failed` line names the venue, as s.11 says. In the PumpSwap transaction the top-level index is 0
(ATA create), 1 (sell) or 2 (close). The pump fees program runs inside `sell_v2` and PumpSwap `sell`
(`GetFeesWithQuoteMint`, with a `Program return:` line), so the attribution's venue set should include it.

### 4.6 The simulation result shape (U29, with s.11's U15)

`value` had the same **14 keys** on every answer (success and error): accounts, err, fee, innerInstructions,
loadedAccountsDataSize, loadedAddresses, logs, postBalances, postTokenBalances, preBalances, preTokenBalances,
replacementBlockhash, returnData, unitsConsumed. With chain/rpc.ts's config: `accounts` null (never asked),
**`innerInstructions` null** (not `[]`: s.11's `[]` was with `innerInstructions: true`), `returnData` null even though
inner programs returned data (later frames reset it, s.11 U27), `loadedAddresses` `{readonly: [], writable: []}`, `fee`
5,000 on errors too (the payer is charged in simulation as well: payer change -5,000 on #8 and #35), pre/postBalances
one per key, token entries `{accountIndex, mint, owner, programId, uiTokenAmount}`; the seller's entry exactly once in
each list on every run (also on failures, unchanged). `context` `{slot, apiVersion}`. Logs 7 to 49 lines, at most
3,801 B (far from the 10,000 B truncation). `loadedAccountsDataSize` 11,984,331 B for a curve sell and 13,039,312 B for
the PumpSwap transaction (the 10 MiB programs count): a loaded-accounts limit, if the bot ever sets one, must allow
this. Units: `sell_v3` 51,884 (success), 33,191 (6023), 31,844 (6094); `sell_v2` 73,391; PumpSwap transaction 88,416,
64,807 (6062), 42,136 (6001); all under the default 200,000 per instruction.

### 4.7 The quote basis: the pre-read moves before the simulation

s.5.7 step 5 quotes from the pre-read and calls proceeds above the quote by more than `safety.maxProbeLossBps`
(default 100, s.17.5) `inconclusive`. Live:

| Run | Slots after the pre-read | Pre-read quote | Proceeds | lossBps by s.5.7 | Cause |
|---|---|---|---|---|---|
| `sell_v3`, active curve (#11) | 11 | 9,873,918 | 10,779,016 | **-915** | the curve's virtual SOL rose 4.10 SOL in those 11 slots |
| PumpSwap, active pool (#18) | 7 | 9,904,814 | 10,138,833 | **-235** | base reserve -0.46e12, effective quote +6.3e9 |
| `sell_v2`, quiet cashback curve (#36) | 46 | 9,872,315 | 9,872,315 | 0 | no trade in between |

So both successes on actively traded coins, the coins the bot wants, would have been `inconclusive`. In all three, the
venue's own event gives the reserves the simulation saw, and s.13's rounding on them reproduces the event's amounts
exactly: curve `gross = floor(t x vq / (vt + t))` with vq = event `virtual_sol_reserves + sol_amount` and vt = event
`virtual_token_reserves - token_amount`, protocol and creator fee each rounded up (10,915,460 gross, 103,697 + 32,747,
net 10,779,016); PumpSwap `q = floor(Q x b / (B + b))` with B = event `pool_base_token_reserves`, Q = event
`pool_quote_token_reserves + virtual_quote_reserves`, three fees each rounded up (10,236,078; net 10,138,833); and
proceeds = payer change + fee = the event's net on all three. Two ways out, for the architect: quote from the event's
pre-trade reserves (with the self-consistency checks above, the event taken only from the venue's own depth-1 frame),
or keep the pre-read quote and treat movement as expected (a wider upper bound, or "pass if the decrease is exact and
the loss is not above the bound"). The first keeps a loss check that does not depend on timing.

The events decode with the IDL layouts: both TradeEvents (37 fields) end exactly at their 399 bytes (empty
`shareholders`), the SellEvent through `base_supply`. On the `sell_v3` event `fee_recipient` is the zero key and
`creator_fee_unclaimed` non-zero, as TRADE_V3.md says, but **`ix_name` is `"sell"`, not `"sell_v3"`** (TRADE_V3.md:
"`ix_name` set to ... `sell_v3`"); the `sell_v2` event also says `"sell"`. For 3g (U22): `ix_name` does not tell v2 from
v3 sells live; the zero `fee_recipient` does.

### 4.8 Side observations

- Holder churn: the first holder taken from a just-confirmed trade had sold within 130 slots (#8); the PumpSwap holder
  of #18 held nothing 10 hours later (#19). Holders from the holder list, outside the top 10, held through the
  simulation in 4 of 4 tries.
- The popular pool coin's Token-2022 holder query (b) answered 1,829,322 B on 2026-12-15 and **4,995,100 B (15,467
  accounts)** on 2026-12-16, so it crossed s.5.6's 2 MiB `too-large` cap within a day: such a coin is
  `holders-too-many` before the probe runs (one coin; a matter for 3d/3e's holder rule, not 3f).
- 6,828 active cashback curves exist (206 B, `complete` 0), 217 with at least 1 SOL of real reserves, 16 with 10;
  cashback coins can no longer be created (PUMP_CASHBACK_README), so the `sell_v2` fallback serves an old, shrinking set.

## 5. What PHASE3_DESIGN s.5.7 must change

1. **PumpSwap `sell` is not 21 accounts.** It is the 21 IDL accounts plus remaining accounts in this order: [the
   PumpSwap user volume accumulator's WSOL ATA (w), the accumulator (w)] on a cashback pool; `pool_v2` (r) when the
   pool's coin creator is set; the buyback wallet (r) and its WSOL ATA (w), both from the live GlobalConfig. 24 on a
   normal canonical pool. The 21-account form fails 6062 on every such pool (live), which s.5.7 would count as
   `inconclusive` and, five times in 30 minutes, as VENUE_CHANGED.
2. **6079 is a PumpSwap v2 error.** The v1 `sell` serves cashback pools when given the two accounts above; drop "6079
   inconclusive" for `sell` (keep it only if a v2 path is ever added), and add the cashback accounts by
   `Pool.is_cashback_coin`.
3. **`sell_v3` still takes a recipient from Global**: the writable `buyback_fee_recipient`, one of
   `Global.buyback_fee_recipients` (741..997), checked on every trade (6057 if wrong). "No fee recipient, so the
   rotation cannot break it" holds for the protocol fee recipient only; read the buyback wallet from the live Global
   too, never a constant. `sell_v2` also needs it (account 8), plus the fee recipient from the normal list (mayhem: the
   reserved list).
4. **The quote basis** (s.4.7): a pre-read quote plus "above the quote by more than the bound is inconclusive" makes
   most probes on active coins inconclusive (-915 and -235 bps live against a bound of 100). Quote from the venue
   event's pre-trade reserves, or redefine the upper side.
5. **Proceeds**: add the WSOL ATA's lamport change (an existing WSOL ATA is swept by the close), and handle an
   accumulator the sell creates (`sell_v3`/`sell_v2` create pump.fun's accumulator when missing, 682,375 lamports at
   today's rent: payer change + fee then understates proceeds and reads as a loss; add it back when the accumulator's
   pre-balance is 0). On a cashback coin the 30 bps creator share goes to the accumulator, which the quote already
   deducts (live: exact).
6. **Judging additions**: pump.fun 6023 NotEnoughTokensToSell = next holder (as token 1; seen live); PumpSwap 6001 and
   pump.fun 6022 (zero amount) = our probe wrong; PumpSwap 6062, pump.fun/PumpSwap buyback and cashback-account codes
   (6057/6053, 6062 pump.fun, 6058, 6059-6061, 6072-6074) = our probe wrong (self-test); PumpSwap 6063 = a liquidity
   outcome (inconclusive, not honeypot); pump.fun 6003 / PumpSwap 6004 with minimum out 1 = zero payout (`loss-high`
   at least, never a pass); Token-2022 42 = next holder. The program attribution set should include pump fees (it runs
   inside `sell_v2` and PumpSwap `sell`).
7. **The pre-read and the wallet floor**: s.5.7's "0-byte rent (650,240, s.10)" is stale: 329,600 at today's rent
   (s.17), and it must come from the node. Add the WSOL ATA's rent (165 B, 754,475 today) on PumpSwap and the
   accumulator's (137 B, 682,375) when missing on a curve. The pre-read list should also hold Global (curve) or
   GlobalConfig (pool) for the recipients, the pool's vaults, the holder's WSOL ATA and its accumulator.
8. **Pools shorter than 300 B**: the official SDK prepends `extend_account` before a v1 `sell` (paid by the user); add
   it (and its rent to the wallet floor) or treat such pools as `inconclusive`. Whether the sell fails without it is
   UNVERIFIED.
9. Confirmed and unchanged: `sell_v3` 17 accounts in the IDL order (live); the `sell_v2` fallback on 6094 (live);
   unsigned v0 with one zero signature, payer = seller, zero blockhash, minimum out 1, chain/rpc.ts's config (live,
   692-989 B); the wSOL helper only on PumpSwap; exactly one seller entry in each token list and the decrease equal to
   `plannedTokens` (3 of 3 successes); proceeds = payer change + fee when nothing pre-existing is swept (3 of 3); the
   25-slot window is reachable (7 and 11 slots when the pre-read and the simulation run back to back); `wsolHelper`
   "true on both venues" (s.18.8, P52) stays the stricter planning choice, but for the probe itself the curve needs
   no WSOL account.

## 6. Account lists the probe needs at a glance

- Curve `sell_v3`: 17; `sell_v2`: 26; no remaining accounts on either; SOL curves pay native SOL; nothing created when
  the accumulator exists.
- PumpSwap `sell`: 21 + 3 (pool_v2, buyback wallet, buyback WSOL ATA), + 2 in front on cashback pools, - 1 with a zero
  coin creator; the transaction is [ATA `CreateIdempotent` (data `01`), `sell`, SPL Token `CloseAccount` (data `09`)];
  940 B for 24 accounts, 1,006 B for 26 (computed).

## 7. UNVERIFIED

- A sell that creates pump.fun's user volume accumulator (docs: created if missing, paid by the user; every holder
  tried already had one). To confirm: a holder whose accumulator PDA has no account.
- A PumpSwap `sell` on a pool shorter than 300 B without `extend_account`; on a cashback pool (remaining accounts from the
  SDK only); and what a cashback pool gives without the two cashback accounts (the IDL has 6059 MissingCashbackAccounts,
  the cashback README says the creator fee then goes to the creator). To confirm: one simulation each on such pools.
- A holder whose token account is not the ATA (no seeds in the IDLs for the user's base account); a holder with an
  existing WSOL ATA; a seller short of the WSOL ATA's rent (the error would come from System inside instruction 0).
- PumpSwap's error when the seller's balance is below the amount (pump.fun's is 6023; PumpSwap may leave it to the
  token program's 1).
- U29's remainder: a frozen account (17), a paused mint (67) and a transfer-hook failure live; 6005, 6021 and 6063
  live (6021 needs the protocol switch). Fixtures stay synthetic from s.11's shapes.
- Mayhem curves and pools (the vet rejects them; the reserved recipient lists come from docs and SDK only).
- Whether `ix_name` `"sell"` on a `sell_v3` is a docs error or a change in the 2026-12-04 deploy.
- Which ATA program build is deployed (Rust or p-ATA); data `01` works either way (live).

## 8. Blocks and refusals met

No host was blocked. The repository's guard hook refused one inline `node -e` analysis command (a `>` inside a quoted
string plus a bracket expression it read as a glob near the word "state"): a false positive for a scratchpad-only
read; the same analysis was then run from a script file written with the Write tool, as the root CLAUDE.md advises
for content that trips the hook. One earlier search was refused for a glob pattern (`!**/idl/**`) and re-run on a named
file.

## 9. U38: the two sell events the probe decodes (research 2026-12-16)

Task: PHASE3_DESIGN s.19.16 U38 (C101), for s.19.1's `venues/events.ts` and s.19.7's quote basis. Facts:
VERIFIED_FACTS s.18, "U38 addendum". Same rules as above: read-only, nothing signed or sent, no key, nothing under
`src/` or `tests/` changed, no package installed. Coins, pools, holders and raw answers stay in the scratchpad
(`research3f/`, files `sim-u38-*`, `state-u38-*`, `scripts/u38_decode.mjs`, `scripts/u38_live.mjs`).

### 9.1 Method

- **Offline first.** A scratch script walks the IDL JSON (`types.TradeEvent` of idl/pump.json and `types.SellEvent`
  of idl/pump_amm.json at `e244b35`) field by field. Borsh: pubkey 32, u64/i64 8, bool 1, i128 16, string and vec by a
  u32 count. For every field it records the offset after the 8-byte discriminator.
- For each saved answer, the script runs the repo's own `parseLossless`, `decodeSimulation` and `parseLogs`
  (src/core/json.ts, src/chain/decode.ts, src/ingest/logs.ts, imported unchanged). It takes the frame with depth 1 and
  topIndex = the sell's index, decodes that frame's payload with the walker, and checks the result. The bindings:
  mint or pool, user = key 0, is_buy, the amount = `plannedTokens`. Then payout against proceeds (payer change + fee,
  plus the WSOL ATA's change on PumpSwap), the reserves against the answer's balances, and s.13's rounding on them.
  The script prints numbers and true/false only.
- **Live, only for two open points.** These were whether the event's `virtual_quote_reserves` is the pool's own value
  (#18's pre-read file had been overwritten by a later run), and a direct post-state proof for the curve. I re-used
  the holders of #22 and #36 and read the recipients from the live Global and GlobalConfig. The config was
  chain/rpc.ts's plus `accounts` (the curve; or the pool and both vaults), which returns their post-simulation state.
  For the repo decoder `accounts` was blanked, because it rightly refuses answers that have them.

### 9.2 Live calls (continuing s.3)

| # | UTC 12-16 | Method | Purpose | Context slot | Answer |
|---|---|---|---|---|---|
| 37 | 07:06:42 | getMultipleAccounts | Global, GlobalConfig, 3 candidates (curve or pool, token account, accumulator or WSOL ATA, vaults, wallet) | 482,116,243 | `sell_v2` and pool holders qualify; #11's `sell_v3` candidate does not (the reason line was not kept) |
| 38 | 07:06:44 | simulateTransaction | PumpSwap [create, `sell` 24, close] + `accounts` | 482,116,250 (+7) | success, 88,418 CU (answer later overwritten by #41) |
| 39 | 07:06:45 | simulateTransaction | `sell_v2` 26 + `accounts` (curve) | 482,116,258 (+15) | **success**, 73,391 CU |
| 40 | 07:06:51 | getMultipleAccounts | accidental repeat of #37 (my error: a flag the script does not have) | 482,116,287 | |
| 41 | 07:06:53 | simulateTransaction | repeat of #38 | 482,116,294 (+7) | **success**, 88,419 CU |

All HTTP 200, no JSON-RPC error, no 429, apiVersion 4.5.0. By method: getMultipleAccounts 2, simulateTransaction 3.
The accidental repeat died (closed pipe) before its `sell_v2`. **Totals after U38: 41 requests.**

### 9.3 What each offset was checked against

TradeEvent (offset after the discriminator; n = `ix_name`'s byte length, 4 live). Decoded to the exact end, 399 B, on
#11, #36, #39:

| Field | Offset | Type | Checked against |
|---|---|---|---|
| mint | 0 | pubkey | the coin (#11, #36, #39) |
| sol_amount | 32 | u64 | the floor formula on the pre-trade reserves (exact, 3 of 3); the curve's lamport drop on `sell_v2` |
| token_amount | 40 | u64 | `plannedTokens`; the seller's token decrease; the curve vault's rise (3 of 3) |
| is_buy | 48 | bool | 0 on every sell |
| user | 49 | pubkey | the payer, key 0 (3 of 3) |
| virtual_sol_reserves | 89 | u64 | #39's post-state curve byte 16 (equal); pre-read = value + sol_amount (#36, #39) |
| virtual_token_reserves | 97 | u64 | #39's post-state byte 8 (equal); pre-read = value - token_amount (#36, #39) |
| real_sol_reserves, real_token_reserves | 105, 113 | u64 | #39's post-state bytes 32, 24 (equal); the vault's post balance - real tokens = 206.9e12, as on #39's post-state (#11 too) |
| fee | 161 | u64 | s.13's rounded-up 95 bps of the gross; fee recipient + buyback wallet lamports (#36) |
| creator_fee | 209 | u64 | s.13's rounded-up 30 bps (#11); 0 on the cashback curve |
| ix_name | 250 | string | u32 length 4 then `"sell"` (3 of 3) |
| cashback | 263 + n (267) | u64 | the seller's accumulator lamport rise (+29,992, #36); rounded-up 30 bps |

SellEvent (no string or vec). Decoded through `creator_fee_unclaimed` (433); live payloads 449 B, the last 8 zero, on
#18 and #41:

| Field | Offset | Type | Checked against |
|---|---|---|---|
| base_amount_in | 8 | u64 | `plannedTokens`; the seller's decrease; the base vault's rise (2 of 2) |
| pool_base_token_reserves | 40 | u64 | the base vault's **pre** token balance in the same simulation (2 of 2; not post); #41's pre-read |
| pool_quote_token_reserves | 48 | u64 | the quote vault's **pre** token balance (2 of 2; not post); #41's pre-read |
| quote_amount_out | 56 | u64 | floor(Q x b / (B + b)), Q = quote + virtual (exact, 2 of 2) |
| user_quote_amount_out | 104 | u64 | proceeds = payer change + fee + WSOL ATA change (2 of 2); quote vault drop - protocol - creator fee |
| pool | 112 | pubkey | the pool (2 of 2) |
| user | 144 | pubkey | the payer (2 of 2) |
| virtual_quote_reserves | 384 | i128 | #41: the pool's post-state bytes 245..261 and the pre-read 7 slots earlier (both equal) |

### 9.4 Findings for s.19 (the facts decide; the design changes)

1. **The curve payout has a fourth term.** There is no payout field. `sol_amount - fee - creator_fee - cashback` =
   proceeds on all three curve sells. Without `- cashback` the result is 29,992 too high on the cashback curve (#36,
   #39), and s.19.7 step 6 would reject every `sell_v2` probe as `probe-mismatch {why: 'event-net'}`. pump-sdk 4.3.1's
   own `curveSellProceeds` makes the same omission. `cashback` sits after `ix_name`, so the decoder must read
   that string by its u32 length (s.19.1's `maxStringBytes` 64 covers the 4 seen). `buyback_fee` and `block0_fee` are
   parts of `fee`, and `holder_rewards` repeats `creator_fee`: none of them is subtracted again.
2. **The SellEvent has its own `virtual_quote_reserves`** (384, signed i128). It equals the pool's value before and
   after the simulated v1 sell, and it reproduces quote_amount_out exactly. The pre-read's value can be stale: three
   reads of one pool gave three values over 11 hours. So Q should be `poolQuoteBefore` + the event's value, a signed
   addition that is inconclusive when the sum is at most 0. `SwapSellEvent` needs the field.
3. **Confirmed as s.19.7 assumes**: curve reserves post-trade (direct on #39); pool reserves pre-trade and equal to the
   vaults' pre balances (#18, #41); exactly one one-part payload, in the depth-1 venue frame (`data` 1, `oddData` 0),
   on 5 of 5 successes, and none on 4 of 4 failures; the payload starts with the 8-byte discriminator, with no Anchor
   event-CPI prefix; the payout = proceeds on all five (with point 1).
4. Side notes: the SellEvent's 8 trailing bytes (the SDKs' `quote_transfer_fee`) are past the last field read, so the
   prefix rule ignores them, but 3g's "newer bytes" count will see them on every SellEvent. #39 repeats #36's numbers
   exactly (the curve had no trade in between). The only live `sell_v3` event is still #11.

## 10. C102: the live gate with our own code (research 2026-12-20)

Task: PHASE3_DESIGN s.19.16's C102 row (U29 narrowed, C34): run the **built** `createProbe(...).run(context)` of
src/safety/probe.ts (with safety/probe-tx.ts, venues/events.ts, ingest/logs.ts and the production read client) live,
read-only, on a non-cashback curve (`sell_v3`), a cashback curve (`sell_v2`), a normal canonical PumpSwap pool (24
accounts) and, if a qualifying holder is found cheaply, a cashback pool (26). Facts: VERIFIED_FACTS s.18, "C102
addendum". Same rules as above: nothing signed or sent, no key or wallet, no package installed, FOMO never contacted,
nothing under `src/` or `tests/` changed (the code run was HEAD `33961ae`, step 3f-3; the working tree's uncommitted
3f-4 edits to app/data-plane.ts and two app tests belong to another session and were not imported). Coins, curves,
pools, holders, creators, recipients and signatures stayed in process memory: the scratchpad (`c102/`) holds only an
address-free call log and result lines.

### 10.1 Method

- **The harness** (scratchpad `c102/run.ts`, Node 26.13.0 type stripping, run from fomo-bot/ with
  `--import ./tests/setup/no-secrets.ts` and `NODE_USE_ENV_PROXY=1`) imports the src files unchanged: chain/client.ts
  `createReadClient`, chain/budget.ts `createBudgetGovernor` (the real governor: P1's room was never exceeded, no
  `denied`), chain/providers.ts `PUBLIC_MAINNET`, safety/probe.ts `createProbe`, execution/paper-model.ts
  `exactQuote` (the pricer `{ exactQuote }`, as app/data-plane.ts's PAPER_PRICER), ingest/pools.ts, safety/mint.ts,
  safety/holders.ts, safety/policy.ts `holderChecks`, venues/*, ingest/logs.ts, venues/events.ts, core/rng.ts
  `unitInterval` (crypto random), core/clock.ts `systemMono`, config/tunables.ts `DEFAULT_TUNABLES`.
- **The transport** is a small fetch transport of mine implementing chain/http.ts's `HttpTransport`: one POST per
  request, each at least 1.6 s after the previous one ended, a 30 s timeout (the brief's; METHOD_TABLE's own 5 s and
  15 s were not used), HTTP 429 waited out 10 s doubling (at most 3 retries), the JSON content type checked, the body
  capped at the method's `maxResponseBytes` (so a holder answer over 2 MiB is `too-large` as in production). The request
  bodies were written by the production call builders: every simulation went out with chain/rpc.ts `calls.simulate`'s
  config exactly (`encoding base64, commitment confirmed, sigVerify false, replaceRecentBlockhash true,
  innerInstructions false, minContextSlot` = the client's mark; never `accounts`), re-checked by `encodeRequest`.
- **The slot feed** (the stream's stand-in): the highest slot the client reported, run on at 450 ms a slot (slower than
  the chain). Every probe read and every simulation came back `judged`; no `stale`, `ahead`, `went-back` or
  `node-behind`. The client was verified with getGenesisHash and the feed primed with one getSlot (P0) per process.
- **The probe's deps**: `client` = the read client's `accounts` and `simulate` only, wrapped to keep each answer in
  memory for the harness's own check; `rent` from the node, getMinimumBalanceForRentExemption(0) and (165) at P0
  'rent': **329,600 and 754,475 lamports, equal to chain/decode.ts's rentFormula** (s.17's values); `pricer`
  `{ exactQuote }`; `random` core/rng.ts's crypto `unitInterval`; `mono` systemMono; `notes` counted calls only.
- **The context, as the vet builds it**: VetRequest {mint, venue, pool, 'P1', 'safety'}; on PumpSwap the vet's first
  read (`poolKeys` then `learnPoolKeys`); the vet's batch (`poolKeys` + the mint + the Metaplex PDA, one
  getMultipleAccounts) through `poolReadOf`; `parseMint` (tokenProgram, supply); the creator from decodeCurve /
  decodeSwapPool (a null creator skipped, C31); the vet's liquidity rule (quoteReserve at least 5 SOL, the default);
  `holderQueries` sent in order through `client.programAccounts` and `holdersOf` with the request's pool excluded;
  `maxLossBps` 100 (DEFAULT_TUNABLES). The other vet checks (deploy, extensions, authorities, metadata, age, cost
  rule, holder shares) were not applied; `holderChecks` was recorded only (one probed coin would have failed
  'creator').
- **Coins** (discovery only; read methods outside the client's narrow rules, through the same paced transport):
  case A from recent pump.fun trades (getSignaturesForAddress limit 40, getTransaction: a curve PDA owning a token
  balance with at least 5.1 SOL) and from a pump.fun scan (206 B, active, not cashback, real-SOL byte 36 = 2, i.e.
  8.59 to 12.88 SOL; slice 32..115 so token-quoted and mayhem curves are dropped unread; the mint from the curve's own
  token account by getTokenAccountsByOwner, checked `curvePda(mint)` = the curve); case B [p3f]'s cashback scan (206 B,
  byte 82 = 1, 48 = 0, 81 = 0); case C recent PumpSwap trades (the canonical WSOL pool PDA owning a balance, quote
  vault at least 5.1 SOL, smallest first); case D a PumpSwap scan (301 B, byte 244 = 1, byte 243 = 0, slice 43..203),
  100 canonical pools sampled and their quote vaults read (8-byte slice).
- **A pre-screen** per coin (one getMultipleAccounts, zero-byte slice) over a random sample of the candidates that pass
  the probe's cheap filter and examination (curve: wallet and pump.fun accumulator; pool: wallet, WSOL ATA, PumpSwap
  accumulator and its WSOL ATA): counts for U41 only. The probe got the vet's unchanged holder list and drew its own
  candidates with its own random draws. Up to 2 probe runs per coin (the second only after a run with no judged
  simulation); a second run was never needed.
- **The harness's independent check** of every simulation answer (in memory; booleans and numbers written): parseLogs'
  frames, both event decoders, the raw event fields at U38's offsets (fee bps and amounts), s.13's rounding recomputed
  with its own bigint arithmetic, the seller's token entries and decrease, the accumulator and WSOL-helper balances,
  the pool vaults' pre token balances, and `exactQuote` on the event's reserves.
- **D13 / C87**: the call log has one line per request (number, method, time, status, context slot, bytes, ms, a
  JSON-RPC error code; no parameter), the result lines counts, sizes, slots, lamports, bps and outcomes; each line
  passed core/redact.ts `assertNoAddress(x, [], ...)` before it was written, and the console went through a base58
  mask. Since no address may persist, every process rediscovered its coins (so case B's last run met an earlier coin
  again, recognised only by its equal numbers).

### 10.2 Live calls (continuing s.9.2)

| # | UTC 12-20 | Method | Purpose | Answer |
|---|---|---|---|---|
| 42-45 | 12:59:48-13:00:02 | getGenesisHash, getSlot, getMinimumBalanceForRentExemption x2 | client check, feed, rent(0) and rent(165) (10.5 s apart: the method's room is 1 per 10 s) | mainnet-beta; 329,600 and 754,475 = the formula |
| 46-47 | 13:00:11-12 | getGenesisHash, getSlot | case A process | slot 483,810,343 |
| 48 | 13:00:14 | getSignaturesForAddress | pump.fun, limit 40 | 40, 25 successful |
| 49-59 | 13:00:16-41 | getTransaction x11 | find curve coins | 6 x JSON-RPC -32015 (v1 transactions; **my error**: the harness asked maxSupportedTransactionVersion 0, the repo's client always asks 1); #50 HTTP 429, retried as #51 after 10 s; 1 coin at 5.1 SOL or more, 3 below |
| 60-62 | 13:00:42-46 | getMultipleAccounts, getProgramAccounts x2 | A-1: the vet's batch; holder queries (a) and (b) | slot 483,810,483; 3,050 B and 140,938 B, 445 accounts |
| 63 | 13:00:47 | getMultipleAccounts | A-1 pre-screen | counts |
| 64-66 | 13:00:49-52 | getMultipleAccounts x2, simulateTransaction | **A-1 probe**: two pre-reads (the first candidate unfit), `sell_v3` | slots 483,810,512 / 519; sim 483,810,527 (+8): **pass** |
| 67-69 | 13:01:32-36 | getGenesisHash, getSlot, getProgramAccounts | case A scan (8 B slice) | 873 curves, 210,626 B |
| 70-73 | 13:01:38-43 | getTokenAccountsByOwner x4 | the scanned curves' mints | |
| 74-78 | 13:01:45-51 | getMultipleAccounts, getProgramAccounts, getMultipleAccounts x2, simulateTransaction | **A-2** (SPL Token coin): batch, holders (one query, 26 accounts), pre-screen, pre-read, `sell_v3` | sim +7 slots: **pass** |
| 79-80 | 13:01:53-54 | getMultipleAccounts x2 | two more scanned curves' batches | both `quote-not-sol` (token-quoted curves) |
| 81-83 | 13:02:12-16 | getGenesisHash, getSlot, getProgramAccounts | case A scan, slice 32..115 | 873: 505 token-quoted, 5 mayhem; 297,925 B |
| 84-88 | 13:02:18-25 | getTokenAccountsByOwner x3, getMultipleAccounts, getProgramAccounts | A-3: mint, batch, holders (31 accounts) | **probe no-holder {why: 'none'}** (no call) |
| 89-94 | 13:02:26-35 | getMultipleAccounts, getProgramAccounts x2, getMultipleAccounts x2, simulateTransaction | **A-4**: batch, holders (289 accounts), pre-screen, pre-read, `sell_v3` | sim +7: **pass** |
| 95-97 | 13:02:41-44 | getGenesisHash, getSlot, getProgramAccounts | case B: the cashback scan | 7,612 curves (213 token-quoted), 2,591,700 B |
| 98-102 | 13:02:47-03:02 | getTokenAccountsByOwner x5 | mints | #101 HTTP 429, retried as #102 |
| 103-105 | 13:03:04-07 | getMultipleAccounts, getProgramAccounts x2 | B-1: batch, holders (18 accounts) | **no-holder 'none'** |
| 106-111 | 13:03:09-17 | getMultipleAccounts, getProgramAccounts x2, getMultipleAccounts x2, simulateTransaction | **B-2**: batch, holders (45 accounts), pre-screen, pre-read, `sell_v2` | sim +7: **pass** |
| 112-117 | 13:03:18-27 | getMultipleAccounts, getProgramAccounts x2 (twice) | B-3 and B-4: batch, holders | **no-holder 'none'** both |
| 118-120 | 13:03:42-46 | getGenesisHash, getSlot, getSignaturesForAddress | case C: PumpSwap, limit 40 | 40, 29 successful |
| 121-131 | 13:03:48-04:12 | getTransaction x11 | find canonical pool coins | #128 HTTP 429, retried as #129; 3 coins at 5.1 SOL or more |
| 132-135 | 13:04:14-19 | getMultipleAccounts x2, getProgramAccounts x2 | first coin: the vet's two reads, holders | `holders-sum-mismatch` (the vet would reject it; not probed) |
| 136-142 | 13:04:21-32 | getMultipleAccounts x2, getProgramAccounts x2, getMultipleAccounts x2, simulateTransaction | **C-1**: reads, holders (1,451,103 B, 4,493 accounts), pre-screen, pre-read, [create, `sell` 24, close] | sim +8: **pass** |
| 143-149 | 13:04:34-44 | as #136-142 | **C-2**: holders 783,602 B, 2,426 accounts | sim +8: **pass** |
| 150-153 | 15:31:14-34 | getGenesisHash, getSlot, getProgramAccounts, getMultipleAccounts | case D: the cashback-pool scan; the vault read | 17,288 pools, 7,675,014 B; #153 **transport** failure after 3 ms (**my harness**: 16 s of PDA derivation over all 17,288 pools blocked the event loop and the idle proxy connection was lost) |
| 154-157 | 15:31:55-32:01 | getGenesisHash, getSlot, getProgramAccounts, getMultipleAccounts | case D again (PDAs derived only for a random sample) | 100 canonical pools sampled: 63 with at least 5.1 SOL, none with 50 |
| 158-169 | 15:32:03-21 | 3 x (getMultipleAccounts x2, getProgramAccounts x2) | D-1 to D-3: the vet's reads, holders (520, 154, 171 accounts) | **no-holder 'none'** all three |
| 170-172 | 15:32:38-41 | getGenesisHash, getSlot, getProgramAccounts | case B again, curves with 10 SOL or more | 7,621 curves; 9 with 10 SOL or more |
| 173-177 | 15:32:44-51 | getTokenAccountsByOwner x2, getMultipleAccounts, getProgramAccounts x2 | B-5: mint, batch, holders (1,751 accounts) | **no-holder 'none'** |
| 178-183 | 15:32:52-33:00 | getMultipleAccounts, getProgramAccounts x2, getMultipleAccounts x2, simulateTransaction | B-2 again (every number equal to #106-111: the same coin, no trade in 2.5 h; which holder was drawn is not recorded) | sim +7: **pass** |

Totals: **142 requests** (#42-#183): getGenesisHash 9, getSlot 9, getMinimumBalanceForRentExemption 2,
getSignaturesForAddress 2, getTransaction 22, getMultipleAccounts 41, getProgramAccounts 36, simulateTransaction 7,
getTokenAccountsByOwner 14. Status 200 on 138, HTTP 429 on 3 (two getTransaction, one getTokenAccountsByOwner: discovery
methods only, each answered after the 10 s wait), one transport failure (#153, the harness); JSON-RPC errors 6 (the
-32015s above). 25,147,440 B downloaded. **The probe's own calls: 8 pre-reads and 7 simulations, all answered, all
judged, every simulation `err` null.** apiVersion: getMultipleAccounts and simulateTransaction **4.5.1** (4.5.0 on
12-16), getProgramAccounts and getTokenAccountsByOwner `4.5.0+cloudbreak0.3.0-dev.gitb16e70f.grpc18.0.2`; the
client's `chain-api-version` event fired once per process. **Totals after C102: 183 requests.**

### 10.3 Findings per case

Every probed coin: Token-2022 unless said, not mayhem, creator set, at least 5 SOL of quoteReserve, one fee candidate
set near (`fees.near` 1). "Candidates" = holders passing the probe's cheap filter (amount at least plannedTokens, rank
above 10, not the creator) and its examination (on-curve owner, its ATA): equal on every coin.

| Run | Coin (counts only) | Candidates | Outcome | Instruction, keys, bytes | CU | Pre-reads | Slots | lossBps | moveBps | quote = proceeds (lamports) |
|---|---|---|---|---|---|---|---|---|---|---|
| A-1 | curve 206 B, 17 SOL; 445 accounts, 89 owners | 35 | **pass** | `sell_v3`, 17, 692 B | 44,372 | 2 (one unfit) | 8 | **0** | 0 | 56,998,735 |
| A-2 | SPL Token curve, 10 SOL; 26 / 12 | 1 | **pass** | `sell_v3`, **16**, **660 B** | 45,623 | 1 | 7 | **0** | 0 | 58,345,987 |
| A-3 | SPL Token curve, 8 SOL; 31 / 13 | 0 | no-holder {why: 'none'} | (none built) | | 0 | | | | |
| A-4 | curve, 12 SOL; 289 / 55 | 19 | **pass** | `sell_v3`, 17, 692 B | 48,868 | 1 | 7 | **0** | 0 | 58,353,900 |
| B-1 | cashback curve, 5 SOL; 18 / 8 | 0 | no-holder 'none' | | | 0 | | | | |
| B-2 | cashback curve, 19 SOL; 45 / 34 | 24 | **pass** | `sell_v2`, 26, 989 B | 79,392 | 1 | 7 | **0** | 0 | 58,378,657 |
| B-3 | cashback curve, 6 SOL; 45 / 36 | 0 | no-holder 'none' (the vet's 'creator' would reject it first) | | | 0 | | | | |
| B-4 | cashback curve, 8 SOL; 44 / 10 | 0 | no-holder 'none' | | | 0 | | | | |
| B-5 | cashback curve, 12 SOL; 1,751 / 1,671 | 0 | no-holder 'none' | | | 0 | | | | |
| B-2 again | the same coin, 2.5 h later | 24 | **pass** | `sell_v2`, 26, 989 B | 80,892 | 1 | 7 | **0** | 0 | 58,378,657 |
| C-1 | pool 301 B, 3,858 SOL; 4,493 / 4,459 | 4,445 | **pass** | PumpSwap `sell` (24), 24 keys, 940 B | 92,665 | 1 | 8 | **0** | 0 | 59,640,377 |
| C-2 | pool 301 B, 5,274 SOL; 2,426 / 2,399 | 103 | **pass** | PumpSwap `sell` (24), 24 keys, 940 B | 95,664 | 1 | 8 | **0** | 0 | 59,640,938 |
| D-1 to D-3 | cashback pools 301 B, 18 / 5 / 17 SOL; 520 / 154 / 171 accounts, 53 / 32 / 20 owners | 0 each | no-holder 'none' x3 | | | 0 | | | | |

So **7 simulated probes on 6 distinct coins, all `pass` with lossBps 0** (bound min(100, 500) = 100), one simulation
each (`attempts` 1), `tried` 1 except A-1 (2), slot gaps 7 and 8 (window 25), CheckResult numbers {instruction,
attempts, tried, lossBps, slots, quote, proceeds, moveBps} and ProbeSummary {method 'holder-sim', instruction, outcome,
attempts, lossBps, simSlot} as s.19.9 says, both through the probe's own assertNoAddress. proceeds = payer change +
5,000 on all seven. `builderSuspect` and `sellDisabled` never called; `selfTest` 'green' after each pass. 8 of the 14
distinct coins ended `no-holder {why: 'none', examined: 0, tried: 0}` with no read. Every coin with at least one
candidate passed. The cashback pool (26 accounts) was **not reached**: none of the 3 sampled pools had a candidate, so
no qualifying holder was cheap to find, and U40 stays open.

**The s.19.7 and s.19.8 bindings, checked independently on each of the 7 answers, all held**:
- step 1: exactly one depth-1 frame at the sell's top-level index (0 on a curve, 1 on PumpSwap), its program the venue;
- step 2: one payload in it, `oddData` 0, and no payload in any other frame (ATA create, close, Token, pump fees);
- step 3: decoded by the expected decoder: every TradeEvent 399 B with `ix_name` length 4 (so `"sell"`, also on all
  three new `sell_v3` events), every SellEvent 449 B;
- step 4: mint or pool, user = the payer (key 0), `is_buy` 0, amount = plannedTokens;
- step 5: curve floor(t x vq / (vt + t)) = `sol_amount` exactly with vq = event virtual SOL + sol_amount and vt = event
  virtual tokens - token_amount; pool floor(Q x b / (B + b)) = `quote_amount_out` exactly with Q = event quote + the
  event's own virtual quote (positive on both), and the event's B and quote equal the vaults' **pre** token balances in
  the same answer;
- step 6: the payout = proceeds (curve `sol_amount - fee - creator_fee - cashback`; pool `user_quote_amount_out`);
- S1 to S5: the slot gap 7-8; the shape; exactly one seller entry in each token list, owner and mint right, decrease =
  plannedTokens exactly; the pump.fun accumulator's pre balance above 0 on every curve sell, the WSOL helper 0 before
  and after with no post token entry on every pool sell; proceeds above 0;
- fees: each = ceil(gross x the event's bps / 10,000): curves protocol 95 and creator 30 (non-cashback) or protocol 95,
  creator 0 and cashback 30 (`sell_v2`); pools lp 20, protocol 5, creator 5 (both large pools; [p3f] #18's smaller pool
  had creator 70);
- the quote: `exactQuote('sell', plannedTokens, R)` on the event's reserves, recomputed by the harness, equals the
  probe's quote and equals proceeds: **the vet's one fee candidate was the program's real tier every time**;
- `sell_v2`: the seller's accumulator rose by exactly the event's `cashback` (177,353 lamports, both runs).

Holder fitness (the pre-screen, counts only; U41 partly): of 79 curve candidates on 4 coins, 75 had a wallet the probe
accepts (System-owned, `space` 0, at least rent(0) + 5,000) and **63 (80%) had pump.fun's accumulator** (P65 makes the
other 16 unfit). Of 50 non-cashback pool candidates on 2 coins, **50 had no WSOL ATA** and 50 met the 1,089,075 floor:
P65's `wsol-exists` cost nothing there.

### 10.4 What differs from s.19 or the code (for the main session; no code was changed)

1. **The summary's instruction on a cashback curve before any pre-read (code, minor, reporting only).** s.19.2 step 7
   names "the venue's planned kind when none was built". The probe learns the cashback flag only from the pre-read's
   curve. ProbeContext and PoolRead do not carry it, so `RunState.kind` starts as 'sell-v3' on every curve. All 4
   cashback-curve `no-holder` runs (B-1, B-3, B-4, B-5) report `instruction: 'sell-v3'`; their planned kind is
   `sell_v2`. Effect: 3h's counts by instruction would put them under `sell_v3`; no verdict changes. Ways out: `null`
   when nothing was pre-read, or the vet's own curve decode (extraOf already reads the curve) passes the flag in the
   context.
2. **moveBps on a pool cannot show a trade (as built, 3f-3 reading R14; never judged).** s.19.7 defines Qpre on the
   pre-read's reserves. The pool pre-read has no vaults, so R14 takes the event's base and quote before plus the
   pre-read Pool's virtual quote. On a pool, moveBps therefore measures only virtual-quote drift, never a trade between
   the pre-read and the simulation (0 on both pools, popular as they are). On curves it is real (0 on all five: no
   trade in 7-8 slots). C103's "how far state moves" will read near 0 on pools by construction. Ways out: two more keys
   (the vaults) in the PumpSwap pre-read, or document moveBps as curve-only.
3. **`no-holder {why: 'none'}` is the common outcome on small and cashback coins (design behaviour, fail closed).**
   8 of 14 coins: 1 of 4 non-cashback curves, 4 of 5 cashback curves, 3 of 3 cashback pools. No holder outside the top
   10 and the creator held plannedTokens (the tokens of HARD positionLamports, 0.06 SOL, at the vet's reserves). The
   coins with 8 to 55 owners failed most; one cashback curve with 1,671 owners had none either. This is s.5.7's rule and
   it rejects (5 min). It is a cost for C103's counts and the Phase 4 notes, not a defect.
4. **A pass carries no unfit counts (by design, s.19.9).** A-1's first candidate was unfit (`tried` 2), but its reason
   is not in the result: only `no-holder` lists unfit reasons. The harness's pre-screen suggests it lacked the
   accumulator or the wallet floor. If 3h wants P65's cost per reason on passes too, the pass numbers would need the
   counts (within s.18.16's 16 entries).
5. **No difference found** in the builder's three forms as run (17, 16 and 26 keys on the curve, 24 on the pool, sizes
   as computed), the judgement order, the event decoders, the quote basis (P62) or the proceeds formula. The 16-key,
   660 B `sell_v3` on an SPL Token coin (base and quote token program both SPL Token, deduplicated) is new live. It is
   accepted and not a difference.

### 10.5 Side observations

- **Cashback curves are not a shrinking set as counted**: 7,612 active, non-mayhem cashback curves of 206 B (213 of
  them token-quoted) on 12-20 (7,621 at 15:32Z), against 6,828 on 12-16 counted *without* the mayhem filter: at least
  +784 in four days. s.4.8's "an old, shrinking set" is not borne out. The cause is UNVERIFIED: new cashback curves, or
  older, shorter curves topped up to 206 B on a trade. 223 with at least 1 SOL, 43 with 5.1 SOL, 9 with 10 SOL (12-16:
  217 at 1 SOL, 16 at 10 SOL).
- **Cashback pools exist in numbers**: 17,288 PumpSwap pools of 301 B with `is_cashback_coin` 1 and mayhem 0. Of 100
  sampled, all were canonical WSOL pools; 63 held at least 5.1 SOL in the quote vault and none held 50.
- 505 of the 873 curves the byte-36 scan matched were token-quoted (quote mint set). Two of them reached the vet's
  read as `quote-not-sol` before the slice was widened.
- One canonical pool coin of three failed holdersOf's exact sum (`holders-sum-mismatch`): the vet rejects it before the
  probe. Not examined: the two holder queries were 8 slots apart, or a burn came after the batch.
- The public node's per-method limits bit only the discovery methods (getTransaction, getTokenAccountsByOwner) at a
  1.6 s pace; the probe's methods never met a 429.
- Units: `sell_v3` 44,372-48,868 CU (12-15: 51,884), `sell_v2` 79,392-80,892 (73,391), the PumpSwap transaction
  92,665-95,664 (88,416). Simulation answers 3,214-8,400 B, logs 11-49 lines, all far under METHOD_TABLE's 256 KiB and
  MAX_LOG_LINES.

### 10.6 Still UNVERIFIED after C102

- U40: a PumpSwap `sell` on a cashback pool (26 accounts, the SDK's order); no candidate in the 3 pools sampled.
- Every failure row of s.19.6 live through our code (no simulation failed here); 6094 is no longer reachable by
  design (the flag picks `sell_v2`), and the earlier hand-made failures (#8, #20, #24, #35) are the only live ones.
- A pass on a coin whose state moved between the pre-read and the simulation (curves: moveBps 0 on all five; pools:
  moveBps cannot show it, 10.4 item 2). lossBps on the event basis does not depend on it ([p3f] s.4.7), but this gate
  did not see it.
- Each unfit reason live through the probe (only the pre-screen's counts), a pre-existing WSOL ATA (0 of 50 pool
  candidates had one), a created accumulator, a negative virtual quote, mayhem coins.
- Why the active cashback-curve count grew (10.5).
