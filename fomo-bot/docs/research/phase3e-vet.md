# Phase 3e research: deploy slots, C79 and Metaplex on SPL pump coins

Researcher: `researcher` (Claude, read-only). Checked 2026-12-14 from the cloud sandbox. The facts are in
`docs/VERIFIED_FACTS.md` section 17; this note gives the method, the call log, the scratch decoder's rules and every
count. Task: the read-only checks step 3e (the safety vet, PHASE3_DESIGN s.5.5 and s.17.3) needs before it is built:
(1) the deploy slots check 0 compares against, (2) C79's count of Metaplex PDAs on recent create_v2 mints, (3) the
Metaplex metadata of SPL Token pump coins that trade now, decoded with VERIFIED_FACTS s.15's layout, (4) the raw bytes
kept in the scratchpad for a later re-run through 3e's own code. Added later the same day (PHASE3_DESIGN s.18.12):
(5) C92, the deploy slots read again; (6) U35, pump's initial real token reserves and how curve progress is defined;
(7) U36, whether a pump.fun or PumpSwap buy creates an account the venue keeps (the user volume accumulator), its size,
rent and whether it can be closed. Nothing was signed, no key or wallet was made or read, FOMO's app and API were never
contacted, no package was installed, nothing under `src/` or `tests/` was changed.

Status: DONE for tasks 1, 2, 4, 5 and 7. Task 3 is partial: **19** SPL coins trading now, not the ~30 asked. SPL coins
are about 6% of the coins trading on canonical pools and none of those trading on curves, and the block reads that
found them drew HTTP 429s; see s.2. Task 6 is answered for the reserves and left UNVERIFIED for the definition: pump
publishes no progress metric (s.5.8).

D13 and P7: every address in this note is a public program, a protocol PDA, a hash output with no owner, or derived
from a public pump coin already named in VERIFIED_FACTS s.14 (Fartcoin, the pump docs' example coin, the two pump FAQ
coins). The 1,382 Token-2022 mints, the 19 SPL coins, their PDAs, pools and curves, every signature, creator, wallet,
user volume accumulator and amount stayed in the session scratchpad (`r3e/`, with a README) and are not in git.

## 1. Sources

| Key | Source | Pinned at | How read |
|---|---|---|---|
| [live] | `api.mainnet-beta.solana.com` JSON-RPC | 2026-12-14 09:49:10-10:22:53Z and 14:47:17-14:47:32Z | 718 read-only requests (s.3), Node 26.13.0 fetch through the sandbox proxy |
| [repo] | this repository's pure decoders: `src/venues/pda.ts` (findPda), `src/core/encode.ts` (base58), `src/safety/mint.ts` (parseMint), `src/safety/policy.ts` (mintChecks, inMintMetadataCheck, mayhemCheck) | `ed114ae` | imported unchanged by Node's type stripping from scratch scripts |
| [vf] | VERIFIED_FACTS s.3, s.10, s.11, s.13, s.14, s.15, s.16 | this branch | the known slots, layouts, discriminators, seeds, rent |
| [pump] | https://github.com/pump-fun/pump-public-docs: docs/PUMP_PROGRAM_README.md, docs/instructions/BUY.md, TRADE_V3.md, PUMP_SWAP_TRADE_V2.md, docs/PUMP_CASHBACK_README.md, idl/pump.json, idl/pump_amm.json | `e244b35` (committed 2026-11-27T23:20Z; still the head by `git ls-remote` on 2026-12-14) | shallow clone into its own scratch folder, read as data |
| [sdk] | npm `@pump-fun/pump-sdk` 4.3.1 (published 2026-10-22, repo github.com/pump-fun/pump-sdk) and `@pump-fun/pump-swap-sdk` 2.2.0 (2026-10-19, repo github.com/pump-fun/pump-swap-sdk), both the registry's `latest` on 2026-12-14 | tarballs from registry.npmjs.org, sha512 equal to the registry's `integrity` | unpacked into their own scratch folders and read as source; not installed, nothing run |

Tasks 1-4 needed no web documentation. For tasks 6 and 7, github.com (clone, ls-remote) and registry.npmjs.org
(metadata, two tarballs) answered; no host was blocked. Both pump sources predate the 2026-12-04 redeploys (s.5.1), so
each fact taken from them was checked against live data where one could be (s.5.8, s.5.9).

## 2. Method

Every request: commitment `finalized`, encoding `base64` (never `jsonParsed`), started at least 1.6 s after the
previous one, a 30 s timeout, on HTTP 429 a wait of 10 s doubling (at most 6 tries; every request was answered in the
end). One line per HTTP request went to the scratchpad's `calls.jsonl`.

1. **Task 1.** The ProgramData of pump.fun, PumpSwap, pump fees and Token-2022 (plus SPL Token and Metaplex as extras)
   derived with findPda (`[program id]` under `BPFLoaderUpgradeab1e11111111111111111111111`) and compared with s.14's
   addresses; read with dataSlice offset 0 length 45 in one getMultipleAccounts with the six program accounts; tag u32
   at 0, deploy slot u64 LE at 4..12, Option authority at 12 (tag byte) and 13..45. getBlockTime for each deploy slot.
   Global, GlobalConfig and both FeeConfigs (derived from s.14's seeds) read in full: length, owner, first 8 bytes.
2. **Task 2 (C79), s.16's method.** getSignaturesForAddress on the pump mint-authority PDA (`["mint-authority"]` under
   pump.fun, derived at run time); getTransaction (base64, version 1) for each successful signature, newest first; the
   transaction parsed by a scratch parser (legacy and v0 by the standard wire format with the node's loaded addresses
   appended; v1 by s.11's U18 row); every pump.fun instruction (top level, and inner ones from `meta.innerInstructions`,
   base58 data) with create_v2 `d6904cec5f8b31b4` or create `181ec828051c0777`; the mint = the one instruction account
   whose curve PDA `["bonding-curve", mint]` is also in the instruction. Three windows: A the newest, B after 7 pages
   of 1,000 signatures, C after 24 more pages below B. For each mint, its Metaplex PDA `["metadata", Metaplex id, mint]`
   under `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` (s.15), and both the mints and the PDAs read by getMultipleAccounts.
   The PDAs of all three windows read again at the end.
3. **Task 3.** First as suggested: getSignaturesForAddress on PumpSwap (limit 1,000), getTransaction on every 6th
   successful one (149); a coin counts when its canonical pool PDA `["pool", 0u16, ["pool-authority", mint] under
   pump.fun, mint, WSOL]` under PumpSwap (s.14) is an account of a PumpSwap instruction of a successful transaction; the
   candidates are the token-balance mints, the token program taken from the balance's `programId` and confirmed from the
   mint account's owner. That gave 32 canonical coins, **2 SPL**: 30 SPL coins would have needed about 2,000 such calls.
   So **getBlock** instead (transactionDetails `full`, rewards false, maxSupportedTransactionVersion 1, base64): every
   transaction of a slot in one answer, the same tests, plus a curve test (the curve PDA an account of a pump.fun
   instruction) for legacy curves with an SPL mint. One block every 600 slots (the first two 400 apart) down from 50
   slots below the finalized slot, in three runs, stopped after 202 blocks with 18 SPL pool coins: every SPL coin was
   seen in one block only, the yield fell to about 0.06 a block, and 38 requests had answered HTTP 429. Then one
   getMultipleAccounts with the mints, the Metaplex PDAs and the canonical pools of the 19 SPL coins and of four public
   SPL pump coins (s.14) as vectors; and, as extra C79 evidence, the mints, Metaplex PDAs and curves of the 1,247
   Token-2022 pump coins the blocks showed trading.
4. **Task 4.** One JSON file per task in the scratchpad (`task1-programdata.json`, `task2-c79.json`,
   `task3-spl-metaplex.json`) with each account's `{owner, space, base64}` (null = no account), plus a README.
5. **Task 5 (C92).** At 14:47Z the four ProgramData read again exactly as task 1, and Global, GlobalConfig and both
   FeeConfigs again for length, owner and discriminator, in the same request as the Rent sysvar
   (`SysvarRent111111111111111111111111111111111`, 17 B: u64 lamports_per_byte_year, f64 exemption_threshold, u8
   burn_percent).
6. **Task 6 (U35).** The pump docs' Global and BondingCurve text, the IDL errors and the SDK's `newBondingCurve`; the
   words "progress" searched (case-insensitive) in the whole docs clone and both SDK packages. Then, offline, task 1's
   Global (offsets 73, 81, 89, 97 for initial virtual tokens, initial virtual SOL, initial real tokens, supply; s.13)
   and the 1,247 curves already read (virtual tokens at 8, real tokens at 24, supply at 40, complete at 48, mayhem at
   81, quote_mint 83..115; s.13), each curve's virtual minus real tokens computed (pump moves both by the same amount
   on every trade, PUMP_PROGRAM_README).
7. **Task 7 (U36).** The account tables of every buy in BUY.md, TRADE_V3.md and PUMP_SWAP_TRADE_V2.md; the IDLs'
   init and close instructions and the UserVolumeAccumulator type; the cashback README. Then an offline pass over the
   929 successful transactions already saved (178 from task 2, 149 PumpSwap ones, and the 602 block transactions kept
   because they touched an SPL coin): every pump.fun and PumpSwap instruction (top level and inner) named by its
   8-byte discriminator from pump's IDLs; for each buy that names `user_volume_accumulator`, that account's address
   checked against `["user_volume_accumulator", user]` under the buy's program (findPda) and its lamports before and
   after the transaction (`meta.preBalances`, `postBalances`); the same for every other account a buy names. Then
   live: getMinimumBalanceForRentExemption for 0, 90, 106, 137, 165 and 170 B, and 100 pump.fun and 100 PumpSwap
   accumulators that existed after a saved transaction (owner, length, discriminator, lamports).

Deviations from the brief, each deliberate:
- getTransaction with `maxSupportedTransactionVersion` **1**, not 0: a probe (call #118-#168) asked one v1 create with 0
  and got JSON-RPC error -32015 (the message about the transaction version) and no result; 123 of the 178 creating
  transactions were v1. The repo's chain/rpc.ts always sends 1.
- getBlock in task 3 (above): 276 requests, 465 MB. Research only; the bot does not use getBlock.
- A scratch bug in window A: the parser called base58Upto with a bound of 20,000 (its limit is 4,096), so all 88 answers
  failed to parse. The answers had been saved; after the fix they were parsed offline (`t2-finish.mjs`), nothing was
  fetched twice. Window A's mints and PDAs were therefore read 315-522 s after creation, later than planned.
- Extras beyond the brief, labelled as such: SPL Token's and Metaplex's ProgramData in task 1; the four public SPL
  vectors and the 1,247 Token-2022 coins in task 3.

Scratch checks before any request: findPda reproduced 15 vectors of s.14 and s.15 (six ProgramData PDAs with their
bumps, Global, mint-authority, GlobalConfig, both FeeConfigs, Fartcoin's and the example coin's Metaplex PDAs,
Fartcoin's curve, the example coin's canonical pool). On the 178 creating transactions the parser's first signature
equalled the one asked for 178 times and its version equalled the node's 178 times; no transaction of the 202 blocks
failed to parse.

## 3. Live calls

All HTTP 200 unless said; apiVersion 4.5.0-rc.1 on all 54 answers with a context (getMultipleAccounts); 478,614,459
bytes in total (478,531,399 for #1-#708).

| # | Time (UTC) | Method | What | Answers | Bytes |
|---|---|---|---|---|---|
| 1 | 09:49:10 | getMultipleAccounts | 6 ProgramData (slice 0..45) and their 6 program accounts | slot 481,365,056 | 2,709 |
| 2 | 09:49:12 | getMultipleAccounts | Global, GlobalConfig, 2 FeeConfigs, full | slot 481,365,063 | 14,417 |
| 3-8 | 09:49:14-09:49:22 | getBlockTime | the 6 deploy slots | 6 | 270 |
| 9-10 | 09:50:03-09:50:14 | getSignaturesForAddress | mint-authority PDA, limit 90 (window A) | 1 x 429, then 90 signatures (2 failed) | 20,315 |
| 11-107 | 09:50:15-09:54:55 | getTransaction | window A, 88 transactions | 88, 9 x 429 | 1,549,923 |
| 108-109 | 09:55:26-09:55:28 | getMultipleAccounts | window A: 60 mints; 60 Metaplex PDAs | slots 481,366,807 / 812 | 42,014 |
| 110-117 | 09:56:04-09:56:15 | getSignaturesForAddress | 7 pages of 1,000, then limit 80 (window B) | 8 | 1,591,862 |
| 118-168 | 09:56:17-09:57:37 | getTransaction | window B, 50 transactions, and the version-0 probe | 51 (the probe: -32015) | 945,309 |
| 169-170 | 09:57:38-09:57:40 | getMultipleAccounts | window B: 50 mints; 50 PDAs | 2 | 34,964 |
| 171-195 | 09:57:51-09:58:29 | getSignaturesForAddress | 24 pages of 1,000 below window B, then limit 70 (window C) | 25 | 5,440,543 |
| 196-235 | 09:58:31-09:59:33 | getTransaction | window C, 40 transactions | 40 | 714,473 |
| 236-237 | 09:59:35-09:59:37 | getMultipleAccounts | window C: 40 mints; 40 PDAs | 2 | 28,546 |
| 238 | 10:00:12 | getSignaturesForAddress | PumpSwap program, limit 1,000 (5 s of history, 111 failed) | 1 | 227,595 |
| 239-389 | 10:00:14-10:04:41 | getTransaction | 149 PumpSwap transactions | 149, 2 x 429 | 1,930,889 |
| 390 | 10:06:00 | getSlot | finalized | 1 | 46 |
| 391-666 | 10:06:02-10:19:58 | getBlock | one block every 600 slots (the first two 400 apart) | 202 blocks; no block: -32007 x21, -32009 x15; 38 x 429 | 464,526,526 |
| 667 | 10:20:55 | getMultipleAccounts | 19 SPL coins and 4 vectors: mints, PDAs, canonical pools (69 keys) | slot 481,373,885 | 41,321 |
| 668-706 | 10:20:56-10:21:57 | getMultipleAccounts | 1,247 Token-2022 coins: mints, PDAs, curves (13 requests each) | 39 | 1,418,721 |
| 707-708 | 10:22:51-10:22:53 | getMultipleAccounts | windows A-C: the 150 PDAs again | slot 481,374,424 | 956 |
| 709 | 14:47:17 | getMultipleAccounts | C92: the four ProgramData (slice 0..45) | slot 481,447,988 | 1,014 |
| 710 | 14:47:19 | getMultipleAccounts | C92: Global, GlobalConfig, 2 FeeConfigs, full; the Rent sysvar | slot 481,447,993 | 14,602 |
| 711-716 | 14:47:20-14:47:28 | getMinimumBalanceForRentExemption | 0, 90, 106, 137, 165, 170 B | 6 | 258 |
| 717 | 14:47:30 | getMultipleAccounts | 100 pump.fun user volume accumulators | slot 481,448,044 | 33,743 |
| 718 | 14:47:32 | getMultipleAccounts | 100 PumpSwap user volume accumulators | slot 481,448,052 | 33,443 |

By method: getMultipleAccounts 54, getMinimumBalanceForRentExemption 6, getBlockTime 6, getSlot 1,
getSignaturesForAddress 36 (1 x 429), getTransaction 339 (11 x 429), getBlock 276 (38 x 429). getBlock answers: 0.48 to 9.6 MB per block (median 2.1 MB), 0.02 to 1.15 s per
whole answer (median 0.2 s); the first 429 came after 8 blocks (16 MB), then spread through the run.

## 4. The scratch Metaplex decoder (from VERIFIED_FACTS s.15 only)

Input: the account's bytes and the mint's 32 bytes. Every read is bounds-checked; the first failure names the step.
1. At least 65 bytes. Byte 0 = the key (must be 4). Bytes 1..33 the update authority (compared only with the pump
   mint-authority PDA, a public protocol PDA, never kept). Bytes 33..65 the mint (must equal the mint).
2. name, symbol, uri in that order from 65: each a u32 LE length then that many bytes; the length must fit in the
   bytes left; 3e's caps 32, 10, 200 (s.17.3: a length above the cap is undecodable). Counted besides: valid UTF-8,
   whether the last byte is NUL. Text never kept.
3. seller_fee_basis_points u16 LE.
4. creators: a tag byte, 0 (None) or 1 (Some), any other undecodable; on 1 a u32 LE count, at most 5, then 34 bytes per
   creator (address 32, verified 1, share 1); the addresses skipped.
5. primary_sale_happened: one byte, must be 0 or 1.
6. is_mutable: one byte at offset 65 + 12 + name + symbol + uri + 2 + (1, or 5 + 34 x count) + 1 (s.15's formula; the
   decoder's walk lands there by construction), must be inside the account and 0 or 1.
7. Read but not judged: the edition_nonce tag (the next byte), the bytes after is_mutable, the last byte (the fee flag).

The 3e verdict (s.17.3's SPL bullet): no account, `metadata-unreadable` (absent); owner other than Metaplex,
`metadata-unreadable`; any step above failing, a key other than 4, a string over its cap, a byte other than 0 or 1,
`metadata-unreadable`; the mint field another mint, `metadata-unreadable`; is_mutable 1, `metadata-mutable`; 0, a pass.

## 5. Findings

### 5.1 Task 1: deploy slots (check 0)

| Program | ProgramData (bump) | Space | Last deploy slot | Time (getBlockTime) | Authority | Since s.14 |
|---|---|---|---|---|---|---|
| pump.fun | `B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu` (251) | 10,485,760 | 477,469,970 | 2026-12-04T18:11:59Z | tag 1, `7gZufwwAo17y5kg8FMyJy2phgpvv9RSdzWtdXiWHjFr8` | unchanged |
| PumpSwap | `6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc` (254) | 10,485,760 | 477,469,907 | 2026-12-04T18:11:46Z | tag 1, the same | unchanged |
| pump fees | `75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw` (254) | 948,989 | 471,854,409 | 2026-11-20T19:27:54Z | tag 1, the same | unchanged |
| Token-2022 | `DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY` (255) | 1,382,061 | 460,497,271 | 2026-10-23T15:39:54Z | tag 1, `AeLmXCbPaQHGWRLr2saFsEVfmMNuKnxRAbWCT9P5twgz` | unchanged |
| SPL Token (extra) | `3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2` (254) | 108,645 | 419,472,000 | 2026-05-13T12:39:34Z | tag 0, zero body | unchanged |
| Metaplex (extra) | `PwDiXFxQsGra4sFFTT8r1QWRMd4vfumiWC1jfWNfdYT` (253) | 794,036 | 380,725,176 | 2025-11-17T18:04:39Z | **tag 0, non-zero body** | unchanged (s.15) |

Each ProgramData: owner the loader, tag u32 3, address equal to s.14's (s.15's for Metaplex). Each program account: 36
B, executable, owner the loader, tag u32 2, bytes 4..36 equal to its derived ProgramData. Global 1,104 B
`a7e8e8b1c86c727f` (owner pump.fun; `block0_tax_bps` 100); GlobalConfig 949 B `95089ccaa0fcb0d9` (owner PumpSwap);
curve FeeConfig 4,097 B `8f3492bbdb7b4c9b`, bump byte 253; PumpSwap FeeConfig 4,097 B, same discriminator, bump byte
255 (both owner pump fees). Everything as s.13 and s.14.

### 5.2 Task 2: C79 windows (s.16's method)

| Window | Signatures back | Created (UTC) | Mints | First read after creation | PDAs present | Read again after | Present |
|---|---|---|---|---|---|---|---|
| A | 0 | 2026-12-14 09:46:46-09:50:13 | 60 | 315-522 s (median 406) | 0 | 1,959-2,166 s | 0 |
| B | about 7,000 | 2026-12-14 04:31:24-04:33:30 | 50 | 19,450-19,576 s (5.4 h) | 0 | 20,962-21,090 s | 0 |
| C | about 31,000 | 2026-12-13 18:57:26-18:58:16 | 40 | 54,081-54,131 s (15.0 h) | 0 | 55,478-55,528 s | 0 |

- **0 of 150** Metaplex PDAs exist, at both reads. PDA bumps 248 (1), 250 (4), 251 (7), 252 (13), 253 (19), 254
  (43), 255 (63).
- Every mint: owner Token-2022; 332-418 B (A), 368-425 (B), 373-516 (C); parseMint ok, mintChecks `token-program`,
  `extensions`, `authorities` pass, inMintMetadataCheck pass, TLV `18:64 19:n` on all 150.
- Creating transactions fetched: 178 (v1 123, v0 40, legacy 15). 176 held a create_v2: top level 168 (16 accounts
  148, 19 accounts 4, 20 accounts 14, 24 accounts 2), inner (CPI) 8 (19 accounts 7, 20 accounts 1). 2 were PumpSwap
  trades that listed the mint-authority PDA (no create). No legacy `create`. 5 failed signatures were not fetched. The
  2 creates with 24 accounts had two accounts whose curve PDA was also in the instruction (two candidates) and were
  left out; window A used 60 of its 84 single-candidate creates (the target), B and C all of theirs.
- The 31 full pages of 1,000 signatures covered 18 to 71 minutes each (longest 2026-12-14 07:07-08:18Z; 18 to 24
  minutes each in the evening of 2026-12-13, 19:20-23:53Z); 14 to 70 failed per page.

### 5.3 C79 extra: Token-2022 pump coins seen trading

From the block sample (s.5.4): 1,247 distinct Token-2022 coins, 953 seen by their curve, 251 by their canonical pool, 43
both. Read 10:20:56-10:21:57Z.
- **0 of 1,247 Metaplex PDAs exist.** With windows A-C (15 coins in both): **0 of 1,382**.
- Mints: owner Token-2022 on all; parseMint, mintChecks, inMintMetadataCheck pass on all, TLV `18:64 19:n` on all;
  mayhemCheck (the curve's byte 81) rejects 525 (42%), passes 722.
- Curves: present on all 1,247; owner pump.fun and the curve discriminator on all. 206 B x1,191, 166 B x40, 151 B x14,
  **115 B x2**; every one under 206 B is complete with real reserves 0 (graduated), mayhem byte 0, quote_mint zero.
- Ages at the read, from `created_at_slot` (166..174) with the slot's time interpolated between measured block times
  (task 1's getBlockTime answers and the 202 blocks): 1,174 coins from 0.012 to 16.34 days (10th percentile 0.05,
  median 0.22, 90th 2.11; 195 over 1 day, 25 over 7 days). 73 more predate the 2026-11-27 upgrade (17 with
  `created_at_slot` 0 on a 206 B curve, 56 with a shorter curve), so they are over about 16.5 days old.

### 5.4 The block sample

202 blocks read (276 requests; 36 slots had no block), block times 2026-12-14 02:53:19-10:05:49Z. 71,669
transactions, 17,857 failed; of the successful ones 9,168 had a PumpSwap instruction and 1,901 a pump.fun one; 0 parse
errors. Distinct coins: by canonical WSOL pool **312 = 294 Token-2022 + 18 SPL Token (5.8%)**; by bonding curve **996,
all Token-2022**. No legacy pump curve with an SPL mint was seen trading. Each SPL coin was seen in exactly one block (a
Token-2022 pool coin in 3 at the median, up to 258). The earlier PumpSwap sample (149 transactions of the newest 1,000
signatures, 5 s; versions v0 97, legacy 30, v1 22): 57 transactions on a canonical pool, 32 distinct coins, 2 SPL (one
of which the blocks also found).

### 5.5 Task 3: Metaplex on the 19 SPL coins

| Item | Count |
|---|---|
| Canonical pool | 19 of 19: owner PumpSwap, discriminator `f19a6d0411b16dbc`, base_mint = the mint, quote_mint = WSOL, `creator` = the pool-authority PDA; 300 B x4, 301 B x15; mayhem byte 0 and cashback byte 0 on all |
| Mint | owner SPL Token 19; 82 B 19; mint tag 0: 19; freeze tag 0: 19; decimals 6: 19; is_initialized 1: 19; supply below 1e15: 19; 3d's mintChecks: pass 19 |
| Metaplex PDA | present 19; owner Metaplex 19; bumps 250 (1), 253 (6), 254 (7), 255 (5) |
| Length | 607 B x17, 679 B x2 |
| Key byte | 4 on 19 |
| Mint field = the mint | 19 |
| Update authority = the pump mint-authority PDA | 19 (none zero) |
| name / symbol / uri u32 | 32 / 10 / 200 on all 19; over 32: 0, over 10: 0, over 200: 0 |
| Strings | valid UTF-8 on all 57; last byte NUL on all but one symbol (10 non-NUL bytes) |
| seller_fee_basis_points | 0 on 19 |
| creators | tag 1 on 17 (count 1 on all 17; verified 0, share 100), tag 0 on 2; no other tag |
| primary_sale_happened | 0 on 19 |
| **is_mutable** | **0 on 19; 1 on 0; no other value** |
| is_mutable offset | 361 (17, one creator), 323 (2, none); inside the account on all |
| After is_mutable | edition-nonce tag 1 on 19; bytes after is_mutable 245 (607 B) or 355 (679 B); on all 19 (and the 4 vectors) exactly the next 4 bytes are non-zero and every later byte is zero; last byte 0 on all |
| **s.17.3's SPL verdict** | **pass 19, `metadata-mutable` 0, `metadata-unreadable` 0** |

Nothing in these 19 strains s.15's layout. The one point for 3e's decoder: two accounts are 679 B, not 607; the
extra 72 bytes are zero and lie past everything it reads, so it must check the is_mutable offset against the length
(as s.17.3 says) rather than expect 607.

### 5.6 The public SPL vectors (s.14's coins)

| Coin | Metaplex PDA (bump) | Length | creators | is_mutable | Verdict | Canonical pool |
|---|---|---|---|---|---|---|
| Fartcoin | `9XQ1xyaxP4ALeRbzj9Rm9KByCuwcLjf5yJ4nbyKLxG5u` (253) | 607 | None | 0 at 323 | pass | none (as s.14) |
| pump docs' example coin | `DmwqzAppxfZoXLB3CXRxMxMWTkG2DSWeMfup9JBg7Kzx` (254) | 607 | 1 | 0 at 361 | pass | 300 B |
| pump FAQ coin, curve bump 255 | `5W1MPfnYVQmmdHRXVpjGKHtA7tn1ops2N1d4t6TYcEb2` (255) | 607 | 1 | 0 at 361 | pass | 300 B |
| pump FAQ coin, curve bump 251 | `J9MhYF8k5jmtKKweZtSte45GcYc6ZqPywxreUpWFLEjC` (255) | 607 | 1 | 0 at 361 | pass | 300 B |

Each: owner Metaplex, key 4, mint field equal, update authority the pump mint-authority PDA, strings 32/10/200. Mints:
SPL Token, 82 B, tags 0/0, decimals 6. The three pools pass the same checks as s.5.5. The first two agree with s.15.

### 5.7 Task 5: C92, the deploy slots at 14:47Z

| Program | Last deploy slot | Authority | Same as 09:49Z and s.14 |
|---|---|---|---|
| pump.fun | 477,469,970 | tag 1, `7gZufwwAo17y5kg8FMyJy2phgpvv9RSdzWtdXiWHjFr8` | yes |
| PumpSwap | 477,469,907 | tag 1, the same | yes |
| pump fees | 471,854,409 | tag 1, the same | yes |
| Token-2022 | 460,497,271 | tag 1, `AeLmXCbPaQHGWRLr2saFsEVfmMNuKnxRAbWCT9P5twgz` | yes |

Tag u32 3 and the loader as owner on all four; spaces as s.5.1. Global 1,104 B `a7e8e8b1c86c727f` (owner pump.fun),
GlobalConfig 949 B `95089ccaa0fcb0d9` (owner PumpSwap), both FeeConfigs 4,097 B `8f3492bbdb7b4c9b` (owner pump fees).
So PHASE3_DESIGN s.18.3's DEPLOY_SLOTS table matches the chain at 2026-12-14T14:47Z (slot 481,447,988).

### 5.8 Task 6: U35, initial reserves and progress

Global (task 1's read, #2), against the docs' Global example:

| Field | Live | pump docs example |
|---|---|---|
| initial_virtual_token_reserves | 1,073,000,000,000,000 | 1073000000000000 |
| initial_real_token_reserves | **793,100,000,000,000** | 793100000000000 |
| token_total_supply | **1,000,000,000,000,000** | 1000000000000000 |
| initial_virtual_sol_reserves | 30,000,000,000 | (not compared) |

What the sources say, quoted:
- PUMP_PROGRAM_README, Global: "The `initial_virtual_token_reserves`, `initial_virtual_sol_reserves`,
  `initial_real_token_reserves` and `token_total_supply` fields are used as the initial parameters for the bonding
  curve of each newly created coin."
- BondingCurve: the reserves and supply "are initialized on coin creation to the corresponding values from `Global`
  account"; `complete` is "set to `true` at the end of a `buy` instruction, when `real_token_reserves == 0`".
- migrate: "A completed bonding curve is a bonding curve with `complete == true` and `real_token_reserves == 0`".
- IDL error 6011 `InitialRealTokenReservesShouldBeLessThanTokenTotalSupply`.
- SDK 4.3.1 `newBondingCurve`: `realTokenReserves: global.initialRealTokenReserves`, `tokenTotalSupply:
  global.tokenTotalSupply`; the migration deposit is "`tokenTotalSupply - initialRealTokenReserves`".
- "progress": 0 matches in the docs clone and in both SDK packages (docs, IDLs, src, dist). pump publishes no progress
  metric in these sources.

The 1,247 curves (#668-#706), offline:

| Group | Curves | Supply field | Virtual minus real tokens | Real tokens |
|---|---|---|---|---|
| complete (all kinds) | 327 (non-mayhem 284, mayhem 43) | 1e15 | 0 (virtual 0 and real 0 on all 327) | 0 |
| active, non-mayhem, SOL quote | 362 | 1e15 | 279,900,000,000,000 | at most 7.931e14 |
| active, non-mayhem, other quote | 76 | 1e15 | 279,900,000,000,000 | at most 7.931e14 |
| active, mayhem, SOL quote | 473 | 1e15 | 279,900,000,000,000 | see below |
| active, mayhem, other quote | 9 | 1e15 | 279,900,000,000,000 | see below |

- 279,900,000,000,000 = 1.073e15 - 7.931e14: every active curve started at Global's values.
- Non-mayhem active (438): real tokens at most 7.931e14 on all; **exactly 7.931e14 on 57** (no net sale yet).
- Mayhem active (482): real tokens above 7.931e14 on **232**, above the supply field 1e15 on **81** (smallest of those
  1,003,434,931,644,555; largest 1,793,099,999,971,902, which is 7.931e14 + 1e15 - 28,098); exactly 7.931e14 on 1.
  A mayhem mint holds 2e15 with half in a vault that trades (VERIFIED_FACTS s.11); its sales into the curve would push
  R past I. That cause is an inference: the mayhem program was not read.

What it means for s.18.6's bound, with p = (I - R) / I (our reading of the completion rule, not a published
definition) and I = 7.931e14, S = 1e15:
- Non-mayhem: (S - R) / S = 0.2069 + 0.7931 p. A new curve reads **2,069 bps**; a limit of L bps fires at p = (L -
  2,069) / 7,931; the HARD 9,500 fires at p of about **93.7%**. The bound is never below p (the design's proof holds:
  I <= S).
- Mayhem: with R above I, (S - R) / S is below p (the proof's premise fails), and on the 81 with R above S the
  `curve-progress` {why: 'unreadable'} row fires. Every mayhem coin still rejects; because 'venue' runs before
  'mayhem' in s.18's stage list, these 81 (17% of active mayhem curves) would be counted under `curve-progress`
  rather than `mayhem`.

### 5.9 Task 7: U36, the user volume accumulator

Docs (account tables; quoted):

| Instruction | Account | Docs say |
|---|---|---|
| pump.fun buy_v2 (BUY.md, #21) | `user_volume_accumulator` | "Pump PDA: seeds `[b"user_volume_accumulator", user]`. Initialized if needed, paid by `user`." / "Rent for 137-byte account if missing: 0.0018444 SOL" |
| pump.fun buy_v2 (#22) | `associated_user_volume_accumulator` | "ATA rent if missing" |
| pump.fun buy_v2 (#11) | `bonding_curve` | "Rent top-up to make the account data length 115 bytes if it is smaller" |
| pump.fun buy_v2 (#17) | `creator_vault` | "Pump PDA: seeds `[b"creator-vault", bonding_curve.creator]`." / "Rent-exempt top-up if needed" |
| pump.fun buy_v2 (#8, #18) | fee recipient's and creator vault's quote ATAs | "ATA rent if missing" |
| pump.fun buy_v3 (TRADE_V3.md) | `user_volume_accumulator` | "Created if missing, paid by `user`." / 137-byte, 0.0018444 SOL |
| PumpSwap buy v2 (PUMP_SWAP_TRADE_V2.md) | `user_volume_accumulator` | "PumpSwap PDA ... Created if missing, paid by `user`." / "Rent if missing" |
| PumpSwap buy v2 | `pool` | "Small rent top-up if the account still has an older, shorter layout. Paid by `user`" |
| pump SDK IDL doc, buy_exact_sol_in | payer | "Separately make sure the instruction's payer has enough SOL to cover rent for: - creator_vault: rent.minimum_balance(0) - user_volume_accumulator: rent.minimum_balance(UserVolumeAccumulator::LEN)" |

PUMP_CASHBACK_README: one accumulator per program with the same seed; pump.fun's also holds cashback lamports above
its rent. IDLs (both programs): `init_user_volume_accumulator` [payer (writable, signer), user, user_volume_accumulator
(writable), system_program, event_authority, program]; `close_user_volume_accumulator` [user (writable, signer),
user_volume_accumulator (writable), event_authority, program]; type UserVolumeAccumulator, discriminator
`56ff700e66359afa`, fields 106 B with it (pump.fun) and 90 B (PumpSwap). No IDL error names a close condition.

Offline, over the saved transactions:

| | pump.fun | PumpSwap |
|---|---|---|
| Buys naming the accumulator | 371 | 228 |
| Address = the derived PDA | 371 | 228 |
| **Created by the buy and kept** (none before, one after) | **25**, each holding exactly **682,375** | 0 |
| Already there | 334 | 203 |
| None before or after (closed in the same transaction) | 12 | 25 |

pump.fun creations by kind: buy_v2 7, buy_v3 7, buy_exact_quote_in_v2 4, buy 3, buy_exact_sol_in 2,
buy_exact_quote_in_v3 2. PumpSwap buys by kind: buy_exact_quote_in_v2 88, buy_exact_quote_in 77, buy 44, buy_v2 19;
the legacy `buy` always found the accumulator.

The 38 transactions in which one appeared and was closed again (37 buys of the last row and 1 sell), all as inner
instructions under another program (a router):

| Sequence | Count |
|---|---|
| PumpSwap: init, buy_v2, close | 13 |
| PumpSwap: buy_exact_quote_in_v2, close | 11 |
| PumpSwap: buy_exact_quote_in, claim_cashback, close | 1 |
| pump.fun: init, buy_v3, close | 10 |
| pump.fun: buy_exact_quote_in_v3, close | 2 |
| pump.fun: init, sell_v3, close | 1 |

In the 14 with no init, the buy made the account (only its own program can create a PDA it owns, and close needs it to
exist; in the claim_cashback case the claim could also have).

Live at 14:47Z (#717-#718), 100 accumulators of each program that existed after a saved transaction:

| | pump.fun | PumpSwap |
|---|---|---|
| Still there | 98 | 97 |
| Owner | pump.fun 98 | PumpSwap 97 |
| Length | **137 B** on 98 | **137 B** on 97 |
| Discriminator `56ff700e66359afa` | 98 | 97 |
| Lamports = 682,375 (rent today) | 82 | 43 |
| = 1,346,200 (265 x 5,080) | 15 | 42 |
| = 1,844,400 (265 x 6,960; the docs' 0.0018444 SOL) | 1 | 9 |
| other, above rent | 0 | 3 |
| below rent | 0 | 0 |

Other accounts the buys made (offline; counts by the role the IDL names): the accumulator's quote ATA was absent after
**187 of 188** WSOL buys (buy_v2 and buy_exact_quote_in_v2; one already existed), created on 1 non-SOL buy (165 B,
754,475) and present on 7 (USDC 2, other 5); the creator vault appeared in 16 transactions (329,600 after on 1, more on
15, the creator fee by inference); the buyer's own token account (Token-2022 170 B at 767,350; SPL 165 B at 754,475;
a few at the older 1,488,440 and 1,574,800) is the buyer's to close, not the venue's.

### 5.10 Rent today

| Read | Value |
|---|---|
| Rent sysvar (#710, 17 B) | lamports_per_byte_year **2,575**, exemption_threshold **1.0**, burn_percent 50 |
| getMinimumBalanceForRentExemption (#711-#716) | 0 B 329,600; 90 B 561,350; 106 B 602,550; **137 B 682,375**; 165 B 754,475; 170 B 767,350 |

All six equal (128 + bytes) x 2,575. VERIFIED_FACTS s.3 (2026-11-04) and s.10 (2026-11-29) measured 5,080 per byte
(165 B 1,488,440). So rent fell by a factor of 1.97 between 2026-11-29 09:13Z and 2026-12-14 14:47Z; when and why
were not read. The repo's `src/chain/decode.ts` still holds `RENT_LAMPORTS_PER_BYTE = 5_080n`; `chain/client.ts`
takes the node's answer and emits `chain-rent-formula` when the two differ, so that event now fires on every rent
read. Nothing was changed in `src/`.

## 6. What this means for 3e

- Check 0's known slots stay as s.14: pump.fun 477,469,970, PumpSwap 477,469,907, pump fees 471,854,409, Token-2022
  460,497,271. If check 0 also compares the authority, it must read "none" from the tag byte at 12 alone.
- C79 is met: 0 Metaplex PDAs on 1,382 Token-2022 pump mints (150 by s.16's method, read twice, up to 15.4 h after
  creation; 1,247 seen trading, up to 16 days old and 73 older). The `second-metadata` reject cost no coin here.
- The SPL Metaplex path: 19 of 19 trading SPL coins and the 4 public vectors pass with `is_mutable` 0; none would be
  rejected as `metadata-mutable`. These coins are a small share: 5.8% of canonical-pool coins, 0% of curve coins.
- The decoder must accept an account longer than 607 B (679 B seen) and judge only up to is_mutable.
- Outside 3e: a graduated curve can be 115 B (s.13 knew 150, 151, 166, 206); a curve decoder that refuses it is
  harmless while a graduated coin's venue is its pool. BUY.md's buy_v2 tops a shorter curve up to 115 B, which
  explains the size in part.
- C92 is met at 14:47Z: s.18.3's DEPLOY_SLOTS (pump.fun 477,469,970, PumpSwap 477,469,907, pump fees 471,854,409,
  Token-2022 460,497,271) equal the chain; no slot differs from s.14.
- U35 (C96): I = 7.931e14 and S = 1e15 on every non-mayhem curve read, so s.18.6's bound stays an upper bound for
  them; it is stricter by design (9,500 bps fires at p of about 93.7%). If the design wants the fraction sold, p =
  (I - R) / I would need I as a pinned constant (Global's live value) and a test at the new edges (C96); pump
  publishes no definition to match. Mayhem curves break the bound's premise (R above I on 232 of 482, above S on 81),
  but each still rejects; only the reject code can be `curve-progress` instead of `mayhem` (C78's counts).
- U36 (C93): kept rent is real and known. A pump.fun buy (all six kinds seen) makes the buyer's user volume
  accumulator if it is missing: **137 B, 682,375 lamports at today's rate, once per wallet**, kept by the program and
  closable only by the user's own signature (the lamports go to the user by the account list). PumpSwap keeps a
  second one with the same size and rent. So `COST_RULES.keptRentLamports` per venue could be 682,375 for the first
  buy of a wallet on that program and 0 after it, or 682,375 on every entry (stricter; simpler; overstates later
  entries). That is the main session's decision; read the rate from the node at run time, not from a constant, since
  it changed within two weeks. Other rent a buy can pay: a creator vault top-up up to 329,600 (0 B), the accumulator's
  quote ATA (not seen on WSOL buys, 187 of 188), the curve's top-up to 115 B and PumpSwap's pool top-up (older
  layouts), the fee recipient's and creator vault's quote ATAs (non-SOL quotes).
- Rent: (128 + bytes) x 2,575 now, not x 5,080. `src/chain/decode.ts`'s constant is stale (its event will fire on
  every read); any paper cost that used s.3's figures overstates rent 1.97x.

## 7. UNVERIFIED

- Whether a Metaplex PDA is ever seeded on a create_v2 mint later than seen here (0 of 1,382; ages to 16.3 days plus 73
  older). Designed around: 3e rejects any account there (`second-metadata`). To confirm over time: C78's shadow count.
- `is_mutable` on SPL pump coins beyond these 23 (all 0, all with pump's update authority). Designed around: 3e's
  decoder rejects 1 and anything undecodable.
- Why Metaplex's ProgramData keeps a non-zero body under tag 0 (the loader's SetAuthority source was not read).
- The 115-byte curve's layout history, and other curve lengths.
- The SPL share over a whole day (7 hours sampled, one day).
- The two 24-account create_v2 instructions with two curve candidates (maybe creates quoted in another pump coin; not
  checked).
- The public endpoint's data limit behind the getBlock 429s (not read from its documentation).
- U35: pump's own definition of curve progress (none in the docs at `e244b35` or the SDKs; p = (I - R) / I is our
  inference from the completion rule). A mayhem curve's initial real reserves and why R exceeds the supply field on 81
  of 482 (the mayhem program and its docs were not read; the vault's sales are a guess). Would confirm: pump's program
  source or a mayhem create read right after creation.
- U36: whether PumpSwap's legacy `buy` and its `buy_v2` create the accumulator by themselves (the docs say "Created if
  missing"; live, `buy` always found it and `buy_v2` always followed an init); close_user_volume_accumulator's
  conditions (unclaimed tokens, cashback) and where its lamports go (the account list allows only the user); whether
  the accumulator's quote ATA is ever made on a WSOL buy (absent after 187 of 188). Would confirm: the program source,
  or a simulated buy and close from a fresh address (simulateTransaction with sigVerify false; not done here).
- Rent: when and why the rate fell from 5,080 to 2,575 per byte (between 2026-11-29 09:13Z and 2026-12-14 14:47Z).
  Would confirm: the feature-gate activation list for that window.
- Both pump sources predate the 2026-12-04 redeploys: anything taken only from them (the account tables, the close
  instruction's accounts) could have changed since; the live counts above agree with them where they overlap.

## 8. Blocks and refusals met

No host was blocked. Chain data came only from `api.mainnet-beta.solana.com`; tasks 6 and 7 also read github.com
(pump-public-docs clone and ls-remote) and registry.npmjs.org (metadata and two tarballs). Calls #709-#718 were all
HTTP 200 with no JSON-RPC error. HTTP 429: 50 (getSignaturesForAddress 1,
getTransaction 11, getBlock 38), each retried after the backoff and answered. JSON-RPC errors: getBlock -32007 x21 and
-32009 x15 (no block at that slot; the loop moved one slot down; the messages were not kept), getTransaction -32015 x1
(the deliberate version-0 probe).
