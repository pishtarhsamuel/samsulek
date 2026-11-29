# Phase 2 research: the 7h methods (U7)

Researcher: `researcher` (Claude, read-only). Checked 2026-11-29; live calls 09:13:50-09:14:41Z from the cloud
sandbox (shared egress IP; every answer said `x-rpc-node: pit186`). The facts are in `docs/VERIFIED_FACTS.md`
section 10. This note gives the sources, the method, the redacted live answers, the surprises and what they mean
for the 7h decoders (CHAIN_DESIGN s.5, s.12 U7, s.13, s.14 row 7h).

## Sources (exact versions)

- Docs: github.com/solana-foundation/solana-com at `e52cba1c403b4edbc27144c413a8ad2e9ab1f70e` (as in s.9),
  `apps/docs/content/docs/en/rpc/http/` pages getsignaturesforaddress, gettransaction, simulatetransaction,
  getprogramaccounts, getminimumbalanceforrentexemption, plus `rpc/index.mdx` and `rpc/json-structures.mdx`.
  Head checked too: `847bb878ebbb90d3ffff238e50bf12f948388099` (2026-11-28). The `rpc/` tree changed (tree
  `ba89828` became `9a17688`) in one commit, `935d2ffb48f6615cb5ef6dff457aa3639e7321b5` (2026-11-24, "developer
  docs redesign"). Also read at head: `defi/finality.mdx`.
- agave: github.com/anza-xyz/agave tag `v4.4.0` (`9ef63128134af559561f6a91a641ec01e665c70d`). Files:
  rpc/src/rpc.rs (get_signatures_for_address, get_transaction, simulate_transaction, get_program_accounts,
  get_minimum_balance_for_rent_exemption, decode_and_deserialize, verify_filters, encode_account, bank),
  rpc-client-types/src/{config,response,filter,request}.rs, rpc-client-api/src/custom_error.rs,
  transaction-status-client-types/src/{lib,option_serializer}.rs, transaction-status/src/lib.rs (encode,
  validate_version), account-decoder-client-types/src/{lib,token}.rs, runtime/src/bank.rs (simulation,
  rent), svm/src/transaction_processor.rs, storage-bigtable/src/lib.rs. Diffed against the versions the
  nodes reported: `v4.4.2` (`1def29ed73e3b6ab84dae0a0df02658b412ae67a`) and `v4.3.0-beta.2`
  (`386cf57c45e135d8a3a8b7d16877eb896f695c64`).
- Crates from static.crates.io, each sha256 equal to agave v4.4.0's Cargo.lock: solana-transaction-error 4.0.0,
  solana-instruction-error 3.0.0 (and 2.5.0), solana-commitment-config 3.1.1, solana-transaction 5.0.0,
  solana-rent 4.4.0, solana-system-interface 3.3.0.
- Local: the pinned Node 26.13.0 (linux-x64); scratch scripts in the session scratchpad `research-7h/scripts/`
  (sol.mjs, selftest.mjs, live.mjs, inspect.mjs, shape.mjs), raw answers in `research-7h/out/` (never in git).

## Method

1. Read the five pages at `e52cba1`, then listed every content line that is new at head (a script that skips
   pure MDX reformatting).
2. Read the agave v4.4.0 handlers and the serde types end to end (which keys always appear, which are
   `skip_serializing_if`, which are nullable, defaults, limits, error constructors), and the crates for the
   error enums, CommitmentConfig, TransactionVersion and the rent formula.
3. One live read-only request per method, 8 s apart, 20-30 s timeouts, a 1 MB decoded-byte cap on a streaming
   reader, `redirect: 'error'`. Subjects: the pump.fun program `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`
   (getSignaturesForAddress), one transaction from that list (getTransaction, twice: version 0, then 1),
   the upgradeable loader (getProgramAccounts), the System Program as the fee payer (simulateTransaction).
   No keypair was generated and nothing was signed: the simulated transaction carries a 64-byte zero
   signature. One extra call, getAgGenesisCert, checked the Alpenglow wording found in the head docs.
4. The getProgramAccounts query was proven small before sending: the loader's 36-byte Program accounts
   whose bytes 4..36 equal one ProgramData address. The SPL Token program's ProgramData address was derived
   locally (PDA of the program id under the loader; an ed25519 on-curve test written for the scratch script;
   bump 254). At most one Program account can point at a given ProgramData PDA, and the answer confirmed it.
5. Answers were parsed with the source-text reviver (s.9) to list every integer above 2^53 - 1 and every
   non-integer number, then redacted: addresses that are not well-known programs or mints became `<addrN>`,
   signatures `<sigN>`, blockhashes `<hash>`, long base64 `<N chars>`. After review AD (security 2,
   2026-11-29), the live slot, block time, transaction indexes and custom error codes of other people's
   transactions are placeholders too (`<slot>`, `<time>`, `<iN>`, `<n>`, `<code>`): a slot with an index
   identifies a real user's transaction as surely as its signature.

## Live calls (all HTTP 200, gzip)

| # | Request | Answer | Bytes | ms | apiVersion | method-limit header |
|---|---|---|---|---|---|---|
| 1 | batch of 3 getMinimumBalanceForRentExemption (0, 165, 82; `{commitment: confirmed}`) | array of 3 results | 127 | 1,203 | - | 150 |
| 2 | getProgramAccounts (loader; dataSize 36 + memcmp; base64; withContext; dataSlice 4/32) | 1 account | 373 | 367 | 4.3.0-beta.2 | 10 |
| 3 | getSignaturesForAddress (pump.fun program; limit 10; confirmed; minContextSlot; withContext) | bare array of 10 | 2,418 | 198 | - | 10 |
| 4 | getTransaction (base64, confirmed, maxSupportedTransactionVersion 0) | -32015 | 239 | 140 | - | 10 |
| 5 | getTransaction (same, version 1, minContextSlot) | v1 transaction | 12,427 | 241 | - | 10 |
| 6 | simulateTransaction (zero-signature legacy tx, System Program fee payer) | value.err InvalidAccountForFee | 497 | 207 | 4.4.2 | 150 |
| 7 | getAgGenesisCert | a certificate (not null) | 1,229 | 143 | - | 150 |

Redacted shapes, exactly as returned apart from the placeholders and shortened arrays.

getMinimumBalanceForRentExemption (batch):

```json
[{"jsonrpc":"2.0","result":650240,"id":1},{"jsonrpc":"2.0","result":1488440,"id":2},{"jsonrpc":"2.0","result":1066800,"id":3}]
```

getProgramAccounts (`server: envoy`; keys in struct order, unlike every other answer):

```json
{"jsonrpc":"2.0","result":{"context":{"slot":475303522,"apiVersion":"4.3.0-beta.2"},"value":[{"pubkey":"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA","account":{"lamports":240230698,"data":["<base64 of the 32 ProgramData bytes>","base64"],"owner":"BPFLoaderUpgradeab1e11111111111111111111111","executable":true,"rentEpoch":18446744073709551615,"space":36}}]},"id":1}
```

getSignaturesForAddress (first 3 of 10; `withContext` ignored):

```json
{"jsonrpc":"2.0","result":[
 {"blockTime":<time>,"confirmationStatus":"finalized","err":null,"memo":null,"signature":"<sig1>","slot":<slot>,"transactionIndex":<i1>},
 {"blockTime":<time>,"confirmationStatus":"finalized","err":null,"memo":null,"signature":"<sig2>","slot":<slot>,"transactionIndex":<i2>},
 {"blockTime":<time>,"confirmationStatus":"finalized","err":{"InstructionError":[<n>,{"Custom":<code>}]},"memo":null,"signature":"<sig3>","slot":<slot>,"transactionIndex":<i3>}
],"id":1}
```

getTransaction with `maxSupportedTransactionVersion: 0` on that v1 transaction:

```json
{"jsonrpc":"2.0","error":{"code":-32015,"message":"Transaction version (1) is not supported by the requesting client. Please try the request again with the following configuration parameter: \"maxSupportedTransactionVersion\": 1"},"id":1}
```

getTransaction with `maxSupportedTransactionVersion: 1` (62 balances and 12 + 12 token balances shortened):

```json
{"jsonrpc":"2.0","result":{
 "blockTime":<time>,
 "meta":{"computeUnitsConsumed":23195,"costUnits":42272,"err":null,"fee":5037,"innerInstructions":[],
  "loadedAddresses":{"readonly":[],"writable":[]},
  "logMessages":["Program <addr1> invoke [1]","<91 chars>","Program <addr1> success"],
  "postBalances":[60815777332,1346200,"... 62 in all"],
  "postTokenBalances":[{"accountIndex":6,"mint":"<addr2>","owner":"<addr3>","programId":"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "uiTokenAmount":{"amount":"71534","decimals":8,"uiAmount":0.00071534,"uiAmountString":"0.00071534"}},"... 12 in all"],
  "preBalances":["... 62"],"preTokenBalances":["... 12"],"rewards":[],"status":{"Ok":null}},
 "slot":<slot>,"transaction":["<3692 chars>","base64"],"transactionIndex":<i1>,"version":1},"id":1}
```

The transaction bytes: 2,767, first byte 0x81 (base64 prefix `gQ`). No `returnData` key (omitted, not null).

simulateTransaction (request: 134 bytes, one zero signature, header `[1,0,0]`, one key = the System Program,
zero blockhash, no instructions; `{encoding: base64, commitment: confirmed, sigVerify: false,
replaceRecentBlockhash: true, innerInstructions: true, minContextSlot}`):

```json
{"jsonrpc":"2.0","result":{"context":{"apiVersion":"4.4.2","slot":475303678},"value":{"accounts":null,"err":"InvalidAccountForFee","fee":null,"innerInstructions":null,"loadedAccountsDataSize":0,"loadedAddresses":{"readonly":[],"writable":[]},"logs":[],"postBalances":[1],"postTokenBalances":[],"preBalances":[1],"preTokenBalances":[],"replacementBlockhash":{"blockhash":"<hash>","lastValidBlockHeight":453316175},"returnData":null,"unitsConsumed":0}},"id":1}
```

getAgGenesisCert: `{"block": {"blockId": [32 numbers], "slot": 459652999}, "signature": {"bitmap": [87 numbers],
"signature": [192 numbers]}}`.

Integers above 2^53 - 1 in these answers: only `rentEpoch` 18446744073709551615. Non-integer numbers: only
`uiTokenAmount.uiAmount` (24 values, for example `0.00071534` and `1000000000.0`).

## Settled per method (details and error texts in VERIFIED_FACTS s.10)

- getSignaturesForAddress: `[address, {commitment, minContextSlot, limit 1-1000 (default 1000), before,
  until}]`; no `withContext` (ignored, bare array); entries exactly `{signature, slot, err, memo, blockTime,
  confirmationStatus, transactionIndex}`; `confirmationStatus` only `confirmed` or `finalized`.
- getTransaction: version 0 refuses v1 (-32015, live); omitted refuses v0 and v1 (source); version 1 reads
  all; the result is null, or 6 keys; meta has 11 keys always, 3 only when known.
- simulateTransaction: `value` has 14 keys, always present; a failed simulation is a success response with
  `value.err`; size limits 1,232 bytes (legacy/v0) and 4,096 bytes (v1), base64 only for v1 above 1,232.
- getProgramAccounts with `withContext`: `{context: {slot, apiVersion}, value: [{pubkey, account}]}`, at most
  4 filters, memcmp at most 128 bytes, default encoding binary (fails on accounts over 128 bytes).
- getMinimumBalanceForRentExemption: `[len, {commitment}]` (yes, it takes commitment; nothing else); bare u64;
  0, 165, 82 bytes cost 650,240, 1,488,440 and 1,066,800 lamports (5,080 per byte, with the 128-byte overhead).

## Surprises

1. Alpenglow has been live on mainnet since 2026-10-21 (epoch 1064, docs head; live genesis certificate at
   slot 459,652,999). The head docs say `confirmed` returns the same block as `finalized` (about 150 ms after
   a block) and is "planned for removal in a later release". At `confirmed`, all 10 newest signatures already
   came back `finalized`. The `e52cba1` commitment text (TowerBFT) is out of date.
2. The endpoint mixes agave versions: 4.4.2 answered simulate, 4.3.0-beta.2 answered getProgramAccounts from a
   separate envoy-fronted pool with a different key order. s.9's "nodes run 4.4.0" holds only for some
   answers. 4.4-only parameters (getTransaction's `minContextSlot`, the base58 check) may be ignored.
3. simulateTransaction has 6 keys more than the U7 list (fee, pre/postBalances, pre/postTokenBalances,
   loadedAddresses), all always present.
4. A failing simulation still reports balances: `preBalances: [1]` (the System Program's 1 lamport) with
   `fee: null`, `logs: []` and `unitsConsumed: 0`.
5. getMinimumBalanceForRentExemption's config is a bare CommitmentConfig: `{}` alone is an error (missing
   `commitment`), and an over-10-MiB length is -32600, not -32602. getProgramAccounts' default encoding also
   errors with -32600 on any account over 128 bytes.
6. getSignaturesForAddress defaults to 1,000 entries when `limit` is omitted (about 240 KB at the observed size).
7. getTransaction returns `null`, not an error, when long-term storage fails: null is "unknown", not "absent".
8. The v1 transaction on the wire starts with the message (0x81), not the signature count, and was 2,767 bytes.
9. JSON-RPC batches are answered (an array in one HTTP response). The bot does not need them.

## Implications for decoders and step 7h

1. Commitment (affects CHAIN_DESIGN s.5 beyond 7h): keep it one constant in chain/. `confirmed` still works,
   but it is now the same as `finalized` and is scheduled for removal; moving every read and the stream to
   `finalized` costs no freshness under Alpenglow and avoids a future -32602 on every call. The design's
   assumptions that `finalized` lags (chainTime, finalizedBlockHeight, expiry margins) should be re-read by
   the architect. This needs a decision; it does not block 7h.
2. apiVersion: with several versions behind one endpoint, an "alert when apiVersion changes" event would
   flap. Record apiVersion per method and alert on a version never seen before or on decode failures.
3. Decoders: by key name, never by key order. For each method:
   - getSignaturesForAddress: an array of at most `limit` entries, each with exactly the 7 keys (accept a
     missing `transactionIndex` only as "pre-4.0"; if present, a u32); signature = base-58 of exactly 64
     bytes; slot u64 bigint; blockTime i64 or null; confirmationStatus one of two strings; err null or a
     TransactionError; memo string or null. Always send `limit` (at most 100). There is no context: the
     newest entry's slot is not a read slot, so `minContextSlot` (honoured) is the only no-going-back guard.
   - getTransaction: always `maxSupportedTransactionVersion: 1` (the design is right; the 0 in the task
     refuses most FOMO trades) and base64. Top level: slot, transaction `[base64, "base64"]`, meta (null meant
     refuse), blockTime, version (required, because we always send a version), transactionIndex (optional
     u32). meta: the 11 always-present keys strictly; `returnData`, `computeUnitsConsumed`, `costUnits`
     optional (absent, never null); innerInstructions in the compiled form; balances as bigint; token
     amounts from `uiTokenAmount.amount` (digits to bigint, at most u64) and `decimals`, never `uiAmount`. A
     null result is "unknown, try later", never "did not land" (risk: a double buy if treated as absent).
     Do not rely on `minContextSlot` here (4.3.x nodes ignore it).
   - TransactionError: a tagged union of the 40 known variants plus an "unknown" case (the enum is
     `non_exhaustive`); any non-null err, known or not, means the transaction failed. Note the
     snake_case `account_index` inside two variants.
   - simulateTransaction: context exact; value with all 14 keys required (each nullable as listed); a
     non-null `value.err` is a failed simulation, not a transport error; `fee: null` or `unitsConsumed: 0`
     with `logs: []` means it never executed. Always base64; refuse locally above 1,232 bytes for legacy/v0
     and 4,096 for v1. The local zero-signature refusal (R10) fits: the node accepted the zero signature
     with `sigVerify: false`.
   - getProgramAccounts: context exact, value an array of exactly `{pubkey, account}` with the s.9 account
     object; `space` is the full length with a slice. **CHAIN_DESIGN s.5 says "filters (dataSize + 1..4
     memcmp)": that allows 5 filters, but the node's maximum is 4 in total (-32602), so it must be dataSize
     plus 1 to 3 memcmp.** Always base64.
   - getMinimumBalanceForRentExemption: send `[len, {commitment}]` with len at most 10,485,760 (refuse
     locally above); a bare u64; the formula `(128 + len) x 5,080` matched live for 0, 165 and 82.
4. Add -32600 to the error table as "our bug, never retry" (rent over 10 MiB; getProgramAccounts without base64).
5. Byte caps (CHAIN_DESIGN s.5) against what was seen: getSignaturesForAddress 256 KiB vs 2.4 KB for 10
   entries (memo has no fixed bound, so 100 memo-heavy entries could pass the cap and fail closed);
   getTransaction 256 KiB vs 12.4 KB for a 2.8 KB v1 transaction (no proven upper bound); simulateTransaction
   256 KiB vs 0.5 KB (simulation logs are not truncated and requested accounts are unbounded: never request
   accounts, let the cap fail closed); getProgramAccounts 2 MiB vs 373 bytes (367 ms for a narrow query); rent
   1 KiB vs 127 bytes for three. None of the caps blocks a method on the free endpoint.
6. Method limits are unchanged from s.9 (header 10 per 10 s for getSignaturesForAddress, getTransaction and
   getProgramAccounts; 150 for simulateTransaction); the design's caps (3, 3, 4 and 4) stay under them.
   Do not use batches: how they count is unknown.
7. Simulation needs a real fee payer (outside 7h's decoders, but it decides what paper mode can simulate):
   with `sigVerify: false` the node still validates the fee payer, so a System-owned account with enough
   lamports must be named (the System Program as payer gives InvalidAccountForFee). A simulated sell (the
   honeypot check) also needs an account that holds the token. Paper mode is keyless and must not use a
   stranger's wallet, so which address can act as payer is an open design question.

## Still UNVERIFIED

- A successful simulateTransaction live (needs a funded fee payer); its success shape comes from source and docs.
- getTransaction without a version on a v0 transaction, `returnData`, and non-empty `innerInstructions` in a
  getTransaction answer (source only).
- Upper bounds of the getTransaction and simulateTransaction answers; the memo format.
- Whether `confirmed` equals `finalized` at every moment (one sample of 10) and when `confirmed` is removed.
- What the envoy-fronted getProgramAccounts pool is, how many versions the endpoint mixes, and how batches count.
- Whether the published docs site moved to `/developers/docs/` (only the repository was read).
- The SPL Token program's upgrade authority (its ProgramData address is the standard PDA; not decoded).

## Refusals and blocks met

- None from the network: github.com (git clone), static.crates.io and api.mainnet-beta.solana.com all answered.
  The gh API was not used. The docs site itself was not fetched.
- Guard hook (not network): "Blocked: command may modify bot state" for a shell loop that redirected output
  to a variable path (redone as a script file), and "Blocked: recursive grep ..." once (redone with Grep).
