# Phase 3d research: mint extension layouts, TLV rules, Metaplex metadata (U30-U34)

Researcher: `researcher` (Claude, read-only). Checked 2026-12-09 from the cloud sandbox. The facts are in
`docs/VERIFIED_FACTS.md` section 15; this note gives the sources, the method, the live calls and the edge cases.
Task: the byte layouts that step 3d needs for `safety/mint.ts` (the raw mint and TLV parse), `safety/policy.ts` (one
verdict per extension type) and `safety/holders.ts`, i.e. PHASE3_DESIGN s.17's open items U30 to U34. Nothing was
signed, no key or wallet was made or read, FOMO's app and API were never contacted, no package was installed.

Status: DONE 2026-12-09 for U30, U31, U33 and U34. U32 is partial: 5 live create_v2 mints (4 mayhem, 1 not), not
the 50 the design suggests (the task's request budget was 20).

D13 and P7: every address in this note is a public program, a protocol PDA, a hash output with no owner, or a public
mint named in our own allowlist or design (Fartcoin, the pump docs' example coin) or by its common name only (PYUSD,
BERN, USDC, LIBRA). The five fresh pump.fun mints, their creators, the creation signatures and every amount stayed in
the session scratchpad and are not in git: they are not public well-known mints, so the fixture-scan allowlist
(PHASE3_DESIGN s.10 A6) would not take them. Metaplex's hardcoded seed authority key is named, not printed.

## 1. Sources

| Key | Source | Pinned at | How read |
|---|---|---|---|
| [t22] | github.com/solana-program/token-2022 | `bc43ebc66a505e2185701214311064e5a8e189a3` (s.11's commit); head `7fd1ce6cfe53269b00715e6a7f384f8e230ec1d2` (2026-12-07); tags program@v11.0.0 `9bc0275`, program@v11.1.0 `8867f75`, program@v12.0.0 `1bc00fa`, interface@v4.0.0 `42022bea` | anonymous blobless git clone, read as data; `git diff` between the tags |
| [crates] | static.crates.io | `spl-token-2022-interface` 3.1.1 (`821d96d0...5030d86`) and 4.0.0 (`75b1e32b...e415ef`); `solana-nullable` 1.3.0 (`889194d8...64e2`); `solana-zero-copy` 1.1.1 (`8ea15126...844d`); `solana-address` 2.9.0 (`451294fd...0edd`); `spl-token-metadata-interface` 1.0.1 (`3d3d96f1...4fef`); `spl-token-group-interface` 0.7.2 (`841cbd6f...6e22`); `solana-borsh` 3.0.2 (`c04abbae...1cf7`); `borsh` 1.8.1 (`553c5d84...e20a`); `spl-pod` 0.7.3 (`2f9c6e14...56f5`); `borsh` 0.9.3 (`15bf3650...9bfa`); `mpl-utils` 0.3.6 (`3b753ede...621b`) | each `.crate` downloaded into its own directory, sha256 compared with the relevant Cargo.lock (all equal), extracted, read; nothing built or run |
| [agave] | raw.githubusercontent.com anza-xyz/agave | tags v4.5.0-rc.1 (`a114a93`) and v4.5.0 (`889c59a`): Cargo.lock (sha256 `52f1ba05...c47b` and `79584b6b...5999`), account-decoder/src/parse_token.rs (identical at both, `aa42f7e0...6deb`) | plain fetch, read |
| [mpl] | github.com/metaplex-foundation/mpl-token-metadata | `7ce760f9e010cb9819ffd7dd86986a44691bd1f8` (2026-11-10) | anonymous blobless git clone, read as data; `git log` and `git blame` on the layout and create files |
| [live] | `api.mainnet-beta.solana.com` JSON-RPC | 2026-12-09 05:08:28-05:13:27Z | 11 read-only requests (s.3) |

Files read in [t22]: interface/src/{extension/mod.rs, extension/account_len.rs, extension/*/mod.rs, pod.rs, state.rs},
program/src/{processor.rs, extension/*/processor.rs, extension/reallocate.rs}, clients/js-legacy/src/extensions/ (the
official JS client: a second source for every layout). In [mpl]: programs/token-metadata/program/src/{lib.rs, pda.rs,
state/{metadata,data,creator,mod}.rs, utils/{metadata,mod}.rs, assertions/{metadata,misc}.rs,
processor/metadata/create.rs}, programs/token-metadata/Cargo.lock, clients/js/src/generated/accounts/metadata.ts.

## 2. Method

1. Source first. Every rule is quoted from the function that enforces it (names in s.4). The TLV reader and writer
   functions were diffed across program@v11.0.0, v11.1.0, v12.0.0, bc43ebc and head 7fd1ce6, because the deployed
   Token-2022 build (ProgramData slot 460,497,271, 2026-10-23) lies between v11.1.0 and v12.0.0 and its exact commit
   is unknown. They are equal from v11.1.0 on (only `AccountInfo` became pinocchio `AccountView` in
   `alloc_and_serialize*`); v11.0.0 to v11.1.0 split `get_tlv_data_info` into `try_for_each_tlv_extension_type` with
   the same results. So the rules hold for every candidate build.
2. Crates to tie the git trees to what agave and the program link: crate 4.0.0's src/ is byte-identical to bc43ebc's
   interface/src/; 3.1.1 differs only in those two helpers and doc comments in the confidential extensions.
3. Live, read-only, from scratchpad scripts (`rpc.mjs`: a counted, paced fetch, 30 s timeout, 4 MB byte cap,
   `redirect: 'error'`, every raw answer saved; Node 26.13.0, commitment `finalized`). To find create_v2 mints:
   getSignaturesForAddress on the pump.fun mint-authority PDA (`TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM`, every
   pump create names it as the first mint authority), then getTransaction on the newest candidates until 5 creates were seen, one of them
   not mayhem (`find-create-v2.mjs`, `find-more.mjs`, `find-nonmayhem.mjs`). Then one getMultipleAccounts in base64
   for the 5 mints, 6 public mints and 3 Metaplex PDAs, and one in jsonParsed for the 7 Token-2022 mints as a cross-check
   (`read-mints.mjs`: an independent raw decoder of the base, the TLV walk, every value layout and the Metaplex Borsh
   path, compared field by field with jsonParsed). Then the Token-2022 and Metaplex ProgramData slices and one
   getBlockTime (`deploys.mjs`, `btime.mjs`).
4. PDAs derived offline (`lib.mjs`: sha256(seeds || bump || program id || "ProgramDerivedAddress"), bump 255 down,
   first result off the curve, Euler's criterion). `selftest.mjs` first reproduced three s.14 vectors (Fartcoin's
   Metaplex PDA bump 253, the pump mint-authority PDA, Token-2022's ProgramData).

## 3. Live calls

All HTTP 200 unless said; apiVersion 4.5.0-rc.1 on every answer; 159,739 bytes in total; 11 of the 20 allowed.

| # | Time (UTC) | Method | What | Bytes |
|---|---|---|---|---|
| 1 | 05:08:28 | getSignaturesForAddress | pump mint-authority PDA, limit 20 | 4,568 |
| 2 | 05:08:31 | getTransaction | a create candidate (a create_v2, v1 transaction) | 28,812 |
| 3 | 05:08:34 | getTransaction | a create candidate: **HTTP 429**, no answer; the script stopped, pacing raised to 12 s | 107 |
| 4 | 05:09:03 | getTransaction | a create candidate (create_v2, v0) | 31,391 |
| 5 | 05:09:17 | getTransaction | a create candidate (create_v2, v1) | 31,690 |
| 6 | 05:09:32 | getTransaction | a create candidate (create_v2, v1) | 31,776 |
| 7 | 05:10:00 | getTransaction | the non-mayhem create_v2 (v0) | 13,812 |
| 8 | 05:11:11 | getMultipleAccounts | 14 accounts, base64 (context slot 479,273,541) | 9,523 |
| 9 | 05:11:14 | getMultipleAccounts | the 7 Token-2022 mints, jsonParsed | 6,613 |
| 10 | 05:13:15 | getMultipleAccounts | Token-2022 and Metaplex program and ProgramData, sliced (slot 479,274,124) | 1,401 |
| 11 | 05:13:27 | getBlockTime | Metaplex ProgramData's slot 380,725,176 | 46 |

The raw answers (with the five mints, which C77's parseMint run can reuse, counts only) are in the session
scratchpad at `r3d/out/r08-getMultipleAccounts.json` and next to it; a reboot can clear them, and they must never be
committed (D13).

## 4. Findings (the detail behind s.15)

**U30, the TLV rules** (interface extension/mod.rs unless said):
- `check_min_len_and_not_multisig`: a mint shorter than 82 bytes or exactly 355 (`Multisig::LEN`) is refused.
- `type_and_tlv_indices`: after the 82-byte base, at least 84 more bytes (so 83 to 165 bytes is never a mint), bytes
  82 to 164 all zero, byte 165 a valid `AccountType` equal to 1 (`check_account_type`); TLV from 166.
- `try_for_each_tlv_extension_type` (behind `get_extension_types`, `get_tlv_data_info`, `try_get_account_len` and
  `try_calculate_account_len_from_mint_data`): fewer than 2 bytes left: stop, Ok; type 0: stop, Ok, every byte after
  it ignored; an unknown type number: InvalidAccountData; a cut header or a value past the end: InvalidAccountData; a
  length is never compared with the type's size; a duplicate or an account-level type is just listed.
- `get_extension_indices`: compares raw u16 values, skips unknown types by their length, returns the first match,
  stops at type 0. `get_extension::<V>` then needs the exact size (bytemuck, else InvalidArgument).
- Writes: `_process_initialize_mint` (program processor.rs lines 132-137) needs the account length to equal
  `try_calculate_account_len` exactly (82 with no extension, so 166 to 169 bytes is never a mint); `alloc` refuses
  a second entry of a type (overwrite at the same length only), a type of the other level, and a fixed type at
  another length; `alloc_and_serialize*` resizes the account to 166 + the used bytes, growing and shrinking, except
  that 355 becomes 357 (`adjust_len_for_multisig`). **The only bytes a program-written mint can hold after its last
  entry are those 2 zero bytes at length 357.** Only type 19 is variable (`sized()`). `Reallocate` serves token
  accounts only.
- An unknown type makes InitializeAccount fail (`try_calculate_account_len_from_mint_data`, program processor.rs line
  230): nobody could open the buyer's token account, while lookups of other types still work.

**U31, the value layouts**: MetadataPointer (18, 64 bytes) = authority 0..32, metadata_address 32..64, both
`MaybeNull<Address>` (solana-nullable 1.3.0; the same 32 bytes as the earlier `OptionalNonZeroPubkey`): all zero is
null and nothing else (the program cannot store Some(zero)). TokenMetadata (19) = update_authority (MaybeNull) 0..32,
mint 32..64 (always the mint itself: Initialize refuses any other), then name, symbol and uri as u32 LE length + UTF-8
bytes, then a u32 LE count of (key, value) string pairs; value length = 80 + name + symbol + uri + sum(8 + key +
value). The TLV length equals the Borsh length exactly on every write (`alloc_and_serialize_variable_len_extension`,
`realloc`); the program's own reader (`try_from_slice_unchecked`) would tolerate trailing bytes it never writes. The
other ALLOW-IF layouts (1, 3, 6, 12, 14, 20-23, 26, 28) and the REJECT-only sizes (4 = 65, 9 = 0, 10 = 52, 16 = 129,
24 = 196, 25 = 56) are in s.15; the JS client has the same fields, order and spans.

**U32, create_v2 live**: all five are Token-2022, 391 to 425 bytes, TLV exactly `18:64 19:n` and nothing after it,
pointer authority null and target the mint, update authority null, metadata mint the mint, 0 additional pairs, the
Borsh parse ending exactly at n, mint and freeze authority None. The creating transaction runs
InitializeMetadataPointer (no authority), InitializeMint2 (the mint-authority PDA, no freeze authority), TokenMetadata
Initialize (update authority the PDA), UpdateAuthority to null, MintTo (twice on mayhem coins), SetAuthority(MintTokens
to null). Programs invoked: pump.fun, the mayhem program, pump fees, Token-2022, ATA, System, ComputeBudget.

**U33, Metaplex**: layout and parse path in s.15 (is_mutable at 65 + 12 + name + symbol + uri + 2 + (1, or 5 + 34 x
creators) + 1; 323 or 361 on the three live accounts). create_v2 mints get no Metaplex account from pump (none of the
5 transactions references the program). One can appear later: `process_create_metadata_accounts_logic` lets
Metaplex's hardcoded `SEED_AUTHORITY` (utils/metadata.rs, since 2022-11-29) create the PDA for any SPL Token or
Token-2022 mint that has none, even with the mint authority null, with an update authority and is_mutable of its
choosing. So for a create_v2 coin the in-mint metadata is the one that counts; a Metaplex PDA on it is not pump's.

**U34, COption bodies**: not zeroed. `pack_coption_key` writes only the tag for None, so authorities revoked by
older code keep the old key's bytes: live on BERN, Fartcoin, the pump docs' example coin and LIBRA (LIBRA's freeze
body too). The five new pump mints have zero bodies. Only the tag decides; s.17.2 rule 5 already reads it that way.

## 5. Edge cases for the 3d tests (each from s.4)

1. A 357-byte mint whose last entry ends at 355, then 2 zero bytes: the program accepts it; s.17.2 rule 9a refuses
   it (`header`). Unreachable for pump (238 + n = 355 needs name + symbol + uri = 37 bytes; live uris are 67-89 B).
2. A 355-byte account shaped as a mint: the program refuses it; s.17.2 has no such rule (cheap to add; a real
   Multisig cannot pass rules 4 and 7 anyway).
3. A tag 0 with a non-zero body (the BERN or Fartcoin shape): `none`, never `set`.
4. A tag 2 or an is_initialized of 2: the Pack path refuses both, the program's Pod path would not; the design
   refuses (stricter, and the program only writes 0 and 1).
5. Type 0 followed by non-zero bytes: the program ignores the tail; the design refuses (`type-zero`).
6. An unknown type 29 with a valid length: the program refuses it in `get_extension_types` and at InitializeAccount;
   jsonParsed shows a clean mint (the trap, still in agave v4.5.0); the design gives `extension-unknown`.
7. An account-level type (2, 5, 7, 8, 11, 13, 15, 17, 27) in a mint, a duplicate 18, `18:63` or `18:65`, a fixed
   type at a wrong length: never written by the program; refused by the design.
8. TokenMetadata with one trailing byte inside its TLV length: the program's reader would accept, never writes it;
   the design refuses (`metadata-layout`). Invalid UTF-8: the program never writes it; the design does not check it
   (harmless, no verdict reads the text).
9. TokenMetadata whose mint is another key: impossible on chain (Initialize refuses); the design refuses.
10. The 166-169-byte and 83-165-byte mints: never written; the design refuses (`empty`, `header`, `base`).
11. Metaplex: strings NUL-padded to 32/10/200, creators 0 to 5 (34 bytes each), Borsh bool and Option tags only 0
    or 1, key 4; the last byte is a fee flag outside the Borsh stream.

## 6. Against phase 0, s.11 and PHASE3_DESIGN s.17

- s.11 said bc43ebc = crate 3.1.1: it is 4.0.0 (published 2026-10-28), with the same layouts and TLV rules; agave
  v4.5.0-rc.1 and v4.5.0 (what the nodes now report) link 4.0.0. Recorded in the Superseded table.
- Phase 0's "null means the 32 bytes are zero in raw TLV" holds for TLV keys; for the base COption it does not (U34).
- Phase 0 row 0 "ALLOW, ignore" for type 0 matches the program (it stops there); s.17.2's `type-zero` is stricter.
- Phase 0 row 26 "paused false": the Bool is true for any non-zero byte, so false means exactly 0; Pausable can only
  be initialized with an authority. Moot for 3d (C72 rejects 26).
- s.17.2 rule 9f's EXTENSION_SIZES agree with s.15 for every mint type; the account-level sizes (2, 5, 7, 8, 11, 13,
  15, 17, 27) are s.11's and were not re-read here (5 = 295 confirmed in the JS client).
- s.17.2 rules 9g and 9h name `OptionalNonZeroPubkey`; since token-2022 commit `f546c561` (2026-04-23) the type is
  `MaybeNull<Address>`, the same bytes.
- s.17.3's metadata check (pointer to self, metadata mint self, both authorities null) passes on all five live mints.

## 7. UNVERIFIED

- Which commit the deployed Token-2022 (2026-10-23) was built from. The rules are equal in every candidate. Check:
  compare the on-chain program hash with a verified build.
- Live mints with types 6, 20-23, 26 or 28 (source and JS client only). Check: a mint found by other means; no RPC
  filter finds mints by extension.
- A live 357-byte mint (the 355 rule is from source only).
- Whether p-token zeroes a COption body when it revokes today (old revocations kept the bytes, live).
- Which commit Metaplex's 2025-11-17 deploy came from (layout files unchanged since 2024-10-23; three live accounts
  agree).
- That pump.fun create_v2 always nulls both metadata authorities (5 of 5 today; closed-source program). Check: the
  50 newest creates (U32 as designed), mayhem and not.
- Whether any create_v2 mint carries a Metaplex PDA seeded later. Check: read the PDA of a sample of create_v2 mints.
- That System's allocate refuses an existing Metaplex PDA (not re-read this session; MEDIUM).

## 8. Blocks and refusals met

- No official source was blocked: github.com (git), raw.githubusercontent.com, static.crates.io and the public RPC
  all answered.
- The RPC answered one HTTP 429 (#3); pacing was raised to 12 s and nothing else was refused.
- The repository's guard hook blocked (correctly) shell reads of paths containing a blocked folder name, a recursive
  grep, `ls -R`, one heredoc and one inline script that matched its patterns; the Read, Grep, Glob and Write tools
  were used instead. Nothing was worked around.
