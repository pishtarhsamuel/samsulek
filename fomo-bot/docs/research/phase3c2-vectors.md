# Phase 3c-2 research: PDA, ProgramData, coin and on-curve vectors (C67)

Researcher: `researcher` (Claude, read-only). Checked 2026-12-08 from the cloud sandbox. The facts are in
`docs/VERIFIED_FACTS.md` section 14. Task: PHASE3_DESIGN s.6 row C67 and s.16.2 (`pda.ts`): test vectors for
`isOnCurve`, `findPda`, `curvePda`, `poolAuthorityPda`, `canonicalPoolPda`, `feeConfigPda` and `programDataPda` that come
from outside the code. Nothing was signed, no key or wallet was made, FOMO's app and API were never contacted.

Status: DONE 2026-12-08, except RFC 8032 s.7.1 (blocked, see s.4).

D13 and P7: every address in this note is a public program, a protocol PDA, a public token mint named in official
docs or our own test plan, or a hash output with no owner. The curves' `creator` and the pools' `coin_creator` were
read inside the scripts and never printed or saved outside the scratchpad; the pools' vault addresses are recorded
only as "present"; no trade amount, reserve or supply is recorded.

## Method

1. Derived every vector offline (session scratchpad `research-3c2/scripts/`: `lib.mjs`, `derive.mjs`,
   `vectors.mjs`, `enumerate.mjs`; Node 26.13.0, the pinned version). `findProgramAddress` = sha256(seeds || [bump] ||
   program id || "ProgramDerivedAddress") for bump 255 downwards, first result off the curve; it records every
   on-curve candidate it skips. Seeds as in the official SDKs (pump-swap-sdk 2.2.0 `src/sdk/pda.ts`, pump-sdk 4.3.1
   `src/pda.ts`, read in phase3c-venues.md): `["global"]`, `["mint-authority"]`, `["bonding-curve", mint]`,
   `["pool-authority", mint]` under pump.fun; `["global_config"]` and `["pool", u16 LE 0, pool-authority, mint, quote]`
   under PumpSwap; `["fee_config", program id]` under pump fees; `[program id]` under the upgradeable loader.
2. **On-curve, three ways** (every candidate passes through all three, the script stops on any disagreement):
   - (a) RFC 8032 s.5.1.3 decoding, strict: y = the low 255 bits, refused if y >= p; u = y^2 - 1, v = d y^2 + 1;
     x = u v^3 (u v^7)^((p-5)/8); if v x^2 = -u multiply by sqrt(-1); if v x^2 is neither u nor -u, not a point;
     x = 0 with the sign bit set refused; then the curve equation -x^2 + y^2 = 1 + d x^2 y^2 is re-checked on the
     decoded point (it throws if it ever fails).
   - (b) Euler's criterion: on the curve iff u/v = 0 or (u/v)^((p-1)/2) = 1 (a different exponentiation from (a)).
   - (c) The runtime's rule (curve25519-dalek, see s.3): y taken mod p, the sign bit ignored, then (b).
   All bigint, p = 2^255 - 19, d = -121665/121666 mod p. The three agree on every PDA candidate in this note.
   Cross-checks from outside our code: (i) OpenSSL (node:crypto) recomputes each published Ed25519 public key from its
   published seed, and the reference test file's signatures verify; (ii) for the FeeConfig, the pump docs, the SDK
   (web3.js `findProgramAddressSync`, strict noble decoding) and the account's own stored bump byte all land on bump
   253, which is only possible if 255 and 254 are on the curve; (iii) the pump docs' FAQ gives two bonding-curve bumps
   computed with Rust's `find_program_address` (the runtime's rule): 255 and 251, both reproduced, the second with
   four on-curve candidates skipped. No independent ed25519 library was installed or downloaded to test single
   points (none is installed; Go and Rust toolchains exist but would need module downloads).
3. Live, read-only, the same endpoint as phase3c-venues.md, gentler pacing (2 s between calls of one method, 30 s
   timeout, 4 MB byte cap, `redirect: 'error'`, `NODE_USE_ENV_PROXY=1`), commitment `finalized`:

| # | Time (UTC) | Request | Answer |
|---|---|---|---|
| 1 | 23:16:58 | getMultipleAccounts (base64): Global, mint authority, GlobalConfig, both FeeConfigs | slot 479,173,972, apiVersion 4.5.0-rc.1, 14,567 B |
| 2 | 23:17:00 | getMultipleAccounts, dataSlice 0..45: the six programs, their six ProgramData, the curve FeeConfig (to see `space` under a slice) | 2,932 B |
| 3 | 23:17:02 | getMultipleAccounts (base64): 4 coins x (mint, curve, pool-authority, canonical pool) + Fartcoin's Metaplex metadata | 5,337 B |
| 4 | 23:17:04 | getMultipleAccounts: the 6 vaults named by the 3 live pools (shape only; addresses not printed) | 2,394 B |
| 5-6 | 23:21:50, 23:21:53 | getBlockTime on the two new deploy slots (477,469,907 and 477,469,970) | 45 B each |

   Totals: **6 calls** (getMultipleAccounts 4, getBlockTime 2), all HTTP 200, all from node `pit186`, about 25 KB.
   No getProgramAccounts, no write method, nothing signed. `space` under a dataSlice is the full account length
   (the FeeConfig answered space 4,097 with 45 bytes of data), so the ProgramData lengths below are full lengths.
4. Sources read as data only (Python with `-I`, never executed): agave `v4.4.2` Cargo.lock from
   raw.githubusercontent.com (sha256 `b1a9d09e8c34be62f0ed88b6b54872138bdcbb2b3820d5100198caf0f0822951`); from
   static.crates.io `solana-address` 2.7.0 (sha256 `01332a01...14de`, equal to the lock) and `curve25519-dalek` 4.1.3
   (`97fb8b7c...b2be`, equal to the lock), the versions the runtime's syscalls resolve to (solana-syscalls 4.4.2 ->
   solana-pubkey 4.3.0 -> solana-address 2.7.0 -> curve25519-dalek 4.1.3); `solana-syscalls` 4.4.2 (an agave
   workspace crate, so no lock checksum; sha256 `f8c17d60...800e`); from registry.npmjs.org `@solana/web3.js` 1.99.0
   (the newest 1.x, which the pump SDKs' `^1.98.2` resolves to; tarball sha512 equal to the registry's `integrity`;
   maintainer `solana-devs`, repository solana-foundation/solana-web3.js) and `@noble/curves` 1.9.7 (newest 1.x,
   web3.js's `^1.9.7`; sha512 equal; maintainer `paulmillr`). Go 1.24.7's standard library as installed in the sandbox
   (`/usr/local/go/src/crypto`). Nothing installed.

## 1. Protocol PDAs (all equal VERIFIED_FACTS s.3 and phase 0)

| PDA | Seeds, program | Bump | Live |
|---|---|---|---|
| pump Global `4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf` | `["global"]`, pump.fun | 255 | owner pump.fun, 1,104 B, `a7e8e8b1c86c727f`, initialized 1 |
| mint authority `TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM` | `["mint-authority"]`, pump.fun | 255 | System-owned, 0 B (lamports only, no data); it is the `update_authority` (bytes 1..33) of Fartcoin's Metaplex metadata `9XQ1xyaxP4ALeRbzj9Rm9KByCuwcLjf5yJ4nbyKLxG5u` (`["metadata", Metaplex, mint]`, bump 253, owner Metaplex, 607 B, key byte 4, mint field = Fartcoin) |
| PumpSwap GlobalConfig `ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw` | `["global_config"]`, PumpSwap | 255 | owner PumpSwap, 949 B, `95089ccaa0fcb0d9` |
| curve FeeConfig `8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt` | `["fee_config", pump.fun id]`, pump fees | **253** | owner pump fees, 4,097 B, `8f3492bbdb7b4c9b`, stored bump (byte 8) 253 |
| PumpSwap FeeConfig `5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx` | `["fee_config", PumpSwap id]`, pump fees | **255** | owner pump fees, 4,097 B, `8f3492bbdb7b4c9b`, stored bump 255 |

On-curve candidates skipped (each on the curve by (a), (b) and (c), each with y < p, so the strict and the runtime
rule agree on them):

| Seeds | Bump | Candidate (base58) | Candidate (hex) |
|---|---|---|---|
| curve FeeConfig | 255 | `FckDvjQeeV8SwwhzeqfCt87Lh1WLNPwJek5JoxW89VQ` | `03be8c6fa0500234aeeadfa32fa5e3cddcd9ea3fcbe097a804b714ae4fbfd6d7` |
| curve FeeConfig | 254 | `2P9ZojvQ5MjjWu4u3ZTY9GB3GUhuiZPGEWnJa4qPtTnP` | `1488265ff1fdb9282e8575377a76690265dfa782794fd830bdf2494cea277f88` |
| pump.fun ProgramData | 255 | `AZPtebygeeZjYrfSj7ByruVMHopPjRmfiQrFMpLUe6UJ` | `8e05a68cc2e7012096af58cf738df78e8b88030f8421b0dfe9319ff62a502efb` |
| pump.fun ProgramData | 254 | `3eMuBXAqtBqqUMbQa2nCahGtwkCD2aVpi7foWDVjpSKY` | `27497ec0e586ab35cbaba09fba358a16329eff378476494fa56d73a820cf11af` |
| pump.fun ProgramData | 253 | `5MRDxweMf6Dg48q3esEzkfPqGEFHq8tt91Qw5vHJQorL` | `40a9c0e661081b2302064c2973486463c2d2e2df64613010856102eb64474a8d` |
| pump.fun ProgramData | 252 | `E9xUzD4UJHqRDZFZkTAGfCWsRkjqxYUVZhJwqiKeziSM` | `c3734f90dbee0e7239ee152d5958054f8607b09c10e828300d2e2aa1f764443a` |
| FAQ coin `3cLSx...` curve | 255 | `G4HxHr8euRBt8St5pgm9BZQjpzQCfRN9e1iJzEu2qHVD` | `dfb73728805171ff557b577bb2f312dd74dc8c91145bc3d0268c37c2dd96dc74` |
| FAQ coin `3cLSx...` curve | 254 | `92bs2N7qmLL3tX1ZcpF2iuKGQmC7kmuYXQThhnKi8w6M` | `77467ecef57c31f22dede6c5eda71edc688c437f9d2b5745d02a0ebee46e5ff6` |
| FAQ coin `3cLSx...` curve | 253 | `4gwujB9F5THPPXr8CVXRRW3NV1M1RznscKwwfNN17PPc` | `36cecc594dd08610c36ca565b9e0704d07e54e3cb7444ea886ccce444b730d87` |
| FAQ coin `3cLSx...` curve | 252 | `7xSYgy7BZZetTytKAJRs7Vdtxwntd4JPtzDXMtwhPiNN` | `6759f390707eab98a874a323b8c75e7981c840ee178270ff5cca89d197acbc0b` |

These are sha256 outputs with no known owner, not anyone's wallet.

## 2. ProgramData

Each program account is 36 B, owner the upgradeable loader `BPFLoaderUpgradeab1e11111111111111111111111`, tag u32 2,
and its bytes 4..36 name its ProgramData: all six equal the derived PDA (a second, independent live statement of the
address). ProgramData: owner the loader, tag u32 3 (`03000000`; bincode, no Anchor discriminator), last deploy slot
u64 at 4..12, Option authority at 12..45.

| Program | ProgramData PDA | Bump | Length | Last deploy slot | vs s.11 |
|---|---|---|---|---|---|
| pump.fun | `B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu` | 251 | 10,485,760 | **477,469,970 = 2026-12-04T18:11:59Z** | **redeployed** (s.11: 474,715,515); authority unchanged |
| PumpSwap | `6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc` | 254 | 10,485,760 | **477,469,907 = 2026-12-04T18:11:46Z** | **redeployed** (s.11: 471,854,493); authority unchanged |
| pump fees | `75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw` | 254 | 948,989 | 471,854,409 | unchanged |
| Raydium CPMM | `DMawCQzbgNTmbzaESc7o6pvL1KAeetY8zA7jNpzntHhU` | 253 | 793,869 | 463,522,946 | unchanged |
| Token-2022 | `DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY` | 255 | 1,382,061 | 460,497,271 | unchanged |
| SPL Token | `3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2` | 254 | 108,645 | 419,472,000 | unchanged; no authority |

What the 2026-12-04 deploys changed is not known (closed source; the pump docs were unchanged at `e244b35` on
2026-12-08 12:11Z, phase3c-venues.md). The layouts used today still matched: Global 1,104 B, GlobalConfig 949 B,
FeeConfig 4,097 B, curves and pools with the s.13 discriminators.

## 3. Coin vectors

**Fartcoin fits for the curve, not for the pool.** Its canonical PumpSwap pool PDA holds no account, so it cannot give
a live pool vector. The pool vector uses the coin of the pump docs' own PumpSwap example (PUMP_SWAP_README at
`e244b35`), whose pool address, `pool_bump` and `creator` are published by pump.fun: so the expected values come from
outside our code twice over. The two coins of the docs' FAQ add published curve bumps (255 and 251).

| Coin (public mint) | Curve `["bonding-curve", mint]` | Pool authority `["pool-authority", mint]` | Canonical pool `["pool", 0, authority, mint, WSOL]` |
|---|---|---|---|
| Fartcoin `9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump` (phase0-token-safety row 21, TEST_PLAN) | `TBHe5tJnuT4CQbHorJ1uVdfUoaYGPKgfCpiv2jgesVN`, bump 255: pump.fun, 150 B, `17b7f83760d8ac60`, complete 1 | `FUh7qWqBJCK5wAq2DaiT47eHyomMVr4mT2sQc9GKrf44`, bump 254, no account | `EVtHHoEb2V35V1fpzUZcaASgFn6N4yGWoaZ1twNDVmjW`, bump 255, **no account** |
| docs example `7LSsEoJGhLeZzGvDofTdNg7M3JttxQqGWNLo6vWMpump` | `3MUkKMbuornHohtAtzrToSzqkj1gEEhQqYVz8sZnmQg1`, bump 254: pump.fun, 150 B, `17b7f83760d8ac60`, complete 1 | `9XDYTfQKwW8sHPqnFdUreMmtmffmkHVPGTNV2e3LKxNW`, bump 255, no account (= the docs' `creator`) | `GseMAnNDvntR5uFePZ51yZBXzNSn7GdFPkfHwfr6d77J`, bump 254 (= the docs' address and `pool_bump`): PumpSwap, 300 B, `f19a6d0411b16dbc` |
| FAQ `Coyj3LtKn1BNSgWc9HsGK5SKoGfEoDaymig4wrN6pump` | `7K1Y3AiXT5Pf16mhRV9FJU4WQcCFWJ8cdjAyqaATRKQN`, bump **255** (FAQ: 255): pump.fun, 166 B, complete 1 | `3aKXV722bnBbNBvSWNJLPxvtrDGriyjWUQYQwC31c7Tr`, bump 255, no account | `H739cDUEhbW2ckYhjetYSwxTVT5vd6GrTW5GdfaTQJgB`, bump 255: PumpSwap, 300 B |
| FAQ `3cLSxG6eXcCD9NSMawkhUcrvVCUC8KHKHMCxx6bhpump` | `42ebNfM7U59Lex5NSktxiygJmPHZvgyJorQA2CbwFBrV`, bump **251** (FAQ: 251): pump.fun, 150 B, complete 1 | `aWqwjCpNXJrrqYu7xRJa5wCtFMHg1VLjNsYs6nN6N8s`, bump 254, no account | `5VxbnY6PU6aNSFs14UxGE9U35wQd6BUuzjyEETiUJbES`, bump 255: PumpSwap, 300 B |

All four mints: SPL Token, 82 B, no mint or freeze authority, 6 decimals. All four curves: discriminator
`17b7f83760d8ac60`, `complete` 1, real reserves 0, `quote_mint` zero (SOL). The three live pools: stored `pool_bump`
(byte 8) = the derived bump; `index` (9..11) 0; `creator` (11..43) = the pool-authority PDA; `base_mint` = the mint;
`quote_mint` = WSOL; bytes 287..300 zero; `coin_creator` set (not recorded); both vaults present (SPL Token accounts,
165 B, mint as expected, token owner = the pool, state 1; addresses not recorded). The pool-authority PDAs are signers
only: no account at any of the four.

## 4. RFC 8032 and other on-curve and off-curve vectors

**RFC 8032 s.7.1 (TEST 1, 2, 3, 1024): not fetched.** `www.rfc-editor.org`, `datatracker.ietf.org` and `www.ietf.org`
were refused by the sandbox's egress proxy (HTTP 403 on CONNECT), and the WebFetch tool could not resolve
rfc-editor.org. Not retried, nothing filled from memory. To confirm: read https://www.rfc-editor.org/rfc/rfc8032.txt
s.7.1 from a machine that can reach it.

Used instead (each public key recomputed from its published seed by OpenSSL through node:crypto, and on the curve by
(a), (b) and (c)):

| Source | Public key (hex) | Extra check |
|---|---|---|
| RFC 8032 **s.7.3** (Ed25519ph), quoted "From RFC 8032, Section 7.3" in Go 1.24.7 `crypto/ed25519/ed25519_test.go` | `ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf` | seed -> key equal |
| RFC 8032 **s.7.2** (Ed25519ctx), same file, "Section 7.2" | `dfc9425e4f968f7f0c29f0259cf5f9aed6851c2bb4ad8bfb860cfee0ab248292` | seed -> key equal |
| Go `crypto/ed25519/testdata/sign.input.gz` line 1 of 128 | `d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a` | seed -> key equal; signature verifies |
| same, line 2 | `3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c` | same |
| same, line 3 | `fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025` | same |
| same, line 128 | `71bfa98f5bea790ff183d924e6655cea08d0aafb617f46d23a17a657f0a9b8b2` | same |

Whether sign.input lines 1-3 are RFC 8032's TEST 1-3 was not checked (the RFC was not readable).

Off-curve, published:
- `efffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`: Go 1.24.7
  `crypto/internal/fips140/edwards25519/edwards25519_test.go` TestInvalidEncodings, "An invalid point, that also
  happens to have y > p" (y = p + 2). Off under **both** rules: strict (y >= p) and runtime (y = 2 is not a valid
  y-coordinate; Go's comments: "p+2 is not a valid y-coordinate"). So is `0200...00` (y = 2, canonical; computed).
- Solana's own create vectors (solana-address 2.7.0 `lib.rs` tests, repeated in solana-syscalls 4.4.2), program
  `BPFLoaderUpgradeab1e11111111111111111111111`: `["", [1]]` -> `BwqrghZA2htAcqq8dzP1WDAhTXYTYWj7CHxF5j7TDBAe`;
  `[U+2609 as UTF-8 e2 98 89, [0]]` -> `13yWmRpaTR4r5nAktwLqMpRNr28tnVUZw26rTvPSSB19`; `["Talking", "Squirrels"]` ->
  `2fnQrngrQT4SeLcdToJAD96phoEjNL2man2kfRLCASVk`; `[bytes of SeedPubey1111111111111111111111111111111111, [1]]` ->
  `976ymqVnfE32QFe6NfGDctSvVa36LWnvYxhU6G2232YL`. All four reproduced; each has y < p and u/v a non-square.

**The runtime's on-curve rule is laxer than RFC 8032.** solana-address 2.7.0 `bytes_are_curve_point` =
`CompressedEdwardsY::from_slice(bytes)` then `decompress().is_some()` (curve25519-dalek 4.1.3). dalek's `from_bytes`
masks the top bit and "does not check that the input used the canonical representative ... it will happily decode
2^255 - 18 to 1"; `decompress` step 2 only negates x by the sign bit, so x = 0 with the sign bit set passes. web3.js
1.99.0 `isOnCurve` = noble 1.9.7 `ExtendedPoint.fromHex(bytes)` with `zip215 = false`, which "follows RFC8032":
y < p required, and x = 0 with the sign bit set refused ("bad point: x=0 and x_0=1"). Enumerated (`enumerate.mjs`):
the two rules disagree on **exactly 26 encodings**, the same set as Go's TestNonCanonicalPoints: y = p + k for
k in {0, 1, 3, 4, 5, 6, 9, 10, 14, 15, 16, 18} with either sign bit (24), and y = 1 and y = p - 1 with the sign bit
set (2). On all 26 the runtime says "on the curve" and the strict rule says not. 20,000 random encodings: 0
disagreements, 49.7% on the curve. A sha256 output hits one of the 26 with probability 26/2^256, so no real PDA
differs between the rules; but PHASE3_DESIGN s.16.2 writes the strict rule ("y >= p is not on the curve") and lists
"y >= p accepted" as a planted bug, which is the runtime's own behaviour. The architect should name the rule pda.ts
follows; the vectors above cover both.

## 5. Other differences from PHASE3_DESIGN s.16.2

- **Bump range.** The on-chain syscall `sol_try_find_program_address` (solana-syscalls 4.4.2: `for _ in 0..u8::MAX`,
  starting at 255 with `saturating_sub(1)`), solana-address 2.7.0 `try_find_program_address` (the same loop) and
  web3.js 1.99.0 `findProgramAddressSync` (`while (nonce != 0)`) all try **255 down to 1**: bump 0 is never tried.
  s.16.2 says "255 down to 0". The two differ only when all 255 candidates are on the curve (about 2^-255).
- **Seed count.** `create_program_address` allows at most 16 seeds **including the bump** and 32 bytes each
  (`MaxSeedLengthExceeded`); so a find takes at most **15** caller seeds (solana-address: `assert!(N < MAX_SEEDS)`,
  and its docs: panics if "the number of provided seeds is greater than, or equal to, MAX_SEEDS"; the syscall accepts
  16 but then every candidate fails and it returns "not found"). web3.js checks only the 32-byte length. s.16.2 says
  "at most 16 seeds".
- **Fartcoin's pool path** (PHASE3_DESIGN s.7 fixture table): there is no canonical PumpSwap pool for Fartcoin.

## 6. Open points

- RFC 8032 s.7.1 TEST 1, 2, 3, 1024 public keys (blocked hosts).
- What the 2026-12-04 pump.fun and PumpSwap deploys changed.
- Whether the pump programs store the canonical bump by design (closed source; the stored byte equals the canonical
  bump on the two FeeConfigs and the three pools read).
- Whether every mainnet validator client applies dalek's lax rule (only agave's source was read; consensus would
  require the others to agree).
