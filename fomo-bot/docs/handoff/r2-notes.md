# R2 notes (main session, 2026-12-09; the reviewers' verdicts, to become six REVIEWS.md rows)

Synthetic LARGE_POOL vectors (q 85_123_456_789n, base 206_987_654_321_012n; computed from
tests/reference/venue-chain.ts): sell base/10 = 20_698_765_432_101 at 2/93/30 gross 7_738_496_071, fee 96_731_203,
net 7_641_764_868, fee-from-input 7_650_458_573 (8,693,705 more); sell base/100 = 2_069_876_543_210: gross
842_806_502, fee 10_535_083, net 832_271_419, fee-from-input 832_374_438; tiny sells: 2_431 gross 0, 2_432 gross 1,
4_864 gross 2, 7_295 gross 3 (25/5/0 fee 2 net 1), 9_727 gross 4 fee 3 net 1; buys at 2/93/30: 2 out 0 fee 3 spent 2
(25/5/0 fee 2), 4 out 0, 5 out 2_431, 1_000 out 2_395_142 fee 14 (unadjusted 2_397_574), 10_126 out 24_313_736 fee
125 spent 10_125, 1 SOL out 2_374_051_944_509 fee 12_345_680, 10_000 out 24_012_216 fee 124; 1 SOL at 20/5/5 out
2_396_277_660_868 fee 2_991_028; 3,333 x 3: buy 1_000_000 out 1_215_854_910 fee 499_977, sell 1e12 gross 409_271_680
fee 409_230_753 net 40_927. layouts.ts TOKEN_ACCOUNT_DEFAULTS.amount: any non-round synthetic value.

## 3c-1 (c4bf007 vs ea79a7b)
- security-auditor (fresh): APPROVED WITH NOTES.
  1 LOW: tests/unit/venues/math-exact.test.ts:72 LARGE_POOL {q 84_990_359_623n, base 206_899_999_416_202n} may be a real
    pool snapshot (P7); also in tests/unit/venues/layouts.ts:811 (TOKEN_ACCOUNT_DEFAULTS.amount) and scratchpad
    vectors.py line 77 (QL, BL). Origin not provable from the scratchpad (research crossover.mjs not kept; the saved
    accounts are base64). Fix: replace with a synthetic pair (e.g. 85_000_123_457n / 206_900_000_654_321n), recompute
    the literal vectors (math-exact.test.ts 322-330 and any other literal) from the reference, comment "synthetic".
    Do it after the risk-guardian's 3c-1 report, in the R2 fix commit.
  2 INFO (P23): swapBuyExactQuoteIn budget 2 at 2/93/30 returns fee 3 > spent 2; pricedBuy clamps. Fix before a second
    caller of BuyResult (Phase 8 builder or C69): refuse or clamp in math.ts, a test. -> condition.
  3 INFO: app/entry-step.ts:216 exactOut('buy') not wrapped (older pattern); wrap if inAmount ever comes from elsewhere.
  Ran on a git-archive copy of c4bf007: typecheck, check:lockfile, 318/318 (architecture 77/77). Fuzz probe blocked by
  the guard hook (not worked around). Unproven: independent fuzz, paper-model property, app step tests, C65, LARGE_POOL origin.
- risk-guardian (fresh): APPROVED WITH NOTES. Ran on the c4bf007 archive copy: typecheck; 391/391 (venues, execution,
  steps property, entry/exit/paper-step, import-graph; math 135, paper-model + paper-exec 102); C65 re-run from
  scratchpad/chk/c65_export.mjs: 148 equal (24 curve sells, 20 curve exact-in buys, 73 PumpSwap sells, 31 exact-in buys),
  skips 31 exact-out, 21 mayhem, 8 non-SOL, 6 route legs; survivor [23] argument checked (2 x net2 >= net1 by the 4,999 cap).
  1 MEDIUM: paper-model.ts:572-591 marketAt, :629-660 worstAt price every non-curve venue as PumpSwap; checkedRead (:708)
    accepts 'raydium-cpmm'; paper-model.test.ts:603-606 asserts Raydium priced like PumpSwap. Raydium's rules UNVERIFIED
    (C70). Not reachable (3c-3's reader: venue-unsupported; RISK_POLICY row 24). Fix in the R2 fix round: checkedRead
    refuses 'raydium-cpmm' until C70; the test becomes a refusal test.
  2 LOW (pre-existing): overlayOf :494 quoteRemoved += output + fee keeps the sell's competition share in the pool
    (fillAt :803-823); a later partial sell sees slightly more SOL. Fix by the next ENGINE_DESIGN s.4 "Own impact"
    change, at the latest before the 3e/3g paper soak. -> condition.
  3 INFO: paper less pessimistic in two places (buy fee b/(1+f); P12 exact tier); not limits; the owner gets s.16.4's
    STATUS sentence (check it is in STATUS).
  4 INFO: a shadow sell refused by its halved payout cap while 1x fills (keeps tokens, pays attempt fees): note for Phase 5.
  Unproven: s.13 beyond 148 trades; exact-out (C69), cashback; Raydium (C70); near always holding the chain's set (3c-3);
  P19 curve payout cap; the 2.9M-case search (own search blocked by the guard hook, not worked around).

## 3c-2 (dc498fd vs c4bf007)
- security-auditor (fresh): APPROVED WITH NOTES. Copy of dc498fd: typecheck, check:lockfile, 519/519 (architecture,
  unit/venues, property/venues); probes scratchpad/probe/ (13 hostile cases, 15 address recomputations).
  1 LOW: venues/bytes.ts:12-14 accountBytes: new Uint8Array(data) throws on a detached/out-of-bounds view and on a
    Proxy of a Uint8Array (decodeCurve, decodeMintBase "never throw" broken; only our own code can pass these).
    Fix: try/catch -> null, tests for both. By: before 3c-3's reader calls the decoders (it does now: fix in the R2 round).
  2 LOW: venues/pda.ts:77-81 findPda checks the 32-byte seed limit on the caller's object before the copy; a subclass
    with an overridden length passes a 64-byte seed (wrong PDA, fails closed). Same pattern isOnCurve :39-42 (harmless).
    Fix: copy first, check copy.length; a test. By: 3c-3 or the next pda.ts change (do it in the R2 round).
  3 INFO: pda-bumps.test.ts:17-27 confined only by per-file processes; keep --test-isolation=none out of scripts.
  4 INFO: RFC 8032 s.7.1 still UNVERIFIED (hosts blocked); s.7.2/7.3 keys recomputed, match.
  22 of 27 allowlist entries in VERIFIED_FACTS/research; 10 PDAs recomputed match; 5 test keys match.
  Unproven: layouts' meaning (risk's job), RFC 7.1, 3c-3's D13 handling, the 63/64 planted bugs.
- risk-guardian (fresh): APPROVED WITH NOTES. Copy of dc498fd: typecheck; 519/519 (unit/venues, property/venues,
  architecture); probe scratchpad/r2c2probe/probe.ts (curve lengths, slots, tails, FeeConfig counts, i128, PDAs).
  Offsets checked byte by byte against s.13; survivor (fee-config.ts:48-53 masking after the null) credible.
  1 LOW: spl.ts:43 and :73 accept a 355-byte Token-2022 account (Multisig::LEN; the program refuses it as a Mint or an
    Account, check_min_len_and_not_multisig, read on GitHub main today). Probe: 355 B with byte 165 = 2 decoded as a
    token account (amount 5); byte 165 = 1 decoded as a mint. Fix: token-2022 null at 355 in both decoders, tests
    (355 refused, 356+ decoded). By: before 3c-3 wires a caller / before 3d. (3d-3's mint.ts rule 4a covers the mint;
    holders.ts's extended re-check should refuse space 355 too: decide with the fix.)
  2 INFO: pumpswap.ts:67 virtualQuoteReserves plain signed bigint; bounds are 3c-3's. R2 for 3c-3 needs tests: a negative
    value driving Q below 1, an i128 near +/-2^127, a boost raising Q but never quoteReserve.
  3 INFO: no cross-field checks in decoders (by design; 3c-3's checkedRead and the math).
  Unproven: RFC 7.1; other validator clients' on-curve rule; the 2026-12-04 redeploys; pool bytes 287..301; other legacy
  curve lengths; s.16.8 item 5 counts; the planted-bug run.

## 3c-3 (95f4701 vs dc498fd)
- security-auditor (fresh): APPROVED WITH NOTES. Copy r2c3s: typecheck, check:lockfile, 653/653 (architecture,
  unit/venues, unit/ingest, pool-reader), property/ingest 8/8 (~5 s). Hostile-client script blocked by the guard hook
  (not worked around).
  1 LOW: app/pool-reader.ts:197-206: remember(lastSlot) at :204 before poolReadOf's slot() u63 check (pools.ts:168):
    contextSlot 2^63 stored, read refused 'malformed', then every honest read of that pool 'slot-back' until 4,096
    other pools evict it (blocks P0 exit marks; fails closed). Real client can't (decode.ts:304 slot()). Fix: check the
    range before :197 ('malformed', lastSlot untouched); test: 2^63 then an honest read answers. By: before part 2 wires it.
  2 LOW (part 2, with P24/P25): a valid far-ahead slot from an unjudged read (feed has no slot yet: client.ts:390-408
    skips AHEAD) pins a pool. Fix in part 2: no pool reads before the feed has a slot, or no memory from unjudged answers.
  D13, A4, timers, test data fine.
- risk-guardian (fresh): APPROVED WITH NOTES. Copy r2c3: typecheck; npm test 3,084 / 3,083 pass / 1 skipped (uid
  storage test); coverage gate 99.72%, pool-reader 98.69% (135-137 the unreachable branch). One scratch probe (finding 1).
  The three 3c-2-required tests present (pools.test.ts 585-587, 381-390, 367, 374; property clamps i128).
  1 MEDIUM: pool-reader.ts:196-204 saves every answer's slot, ignoring `judged`; with no feed slot (startup, stale feed)
    client.ts:397-410 cannot refuse a wild slot. Repro: read 1 slot 9e9 judged false accepted; reads at 1,001 and 1,002
    (judged) null 'slot-back'. Locks the pool (no exit marks once wired). Fix: pass `judged` through Fetched; remember and
    compare only judged slots; test (wild unjudged, then honest judged reads succeed). By: before part 2 wires it.
    (Covers security's finding 2; with security's finding 1 the u63 check.)
  2 LOW: PoolRead drops `judged`, so part 2 cannot apply C2 ("an unjudged read is no mark"): return judged with the read,
    or refuse unjudged at P0 marks. Part-2 condition beside C2. (Entries safe: approval.ts:326/394 slot-unknown.)
  3 LOW: fees.ts curveFeeCandidates (~72-90): a null curve creator gets no creator-0 variant; curve rule 6 UNVERIFIED;
    only dust exact-in buys could gain ~1 unit; vet rejects (C31). Fix: add the creator-0 variant for a null creator
    (an extra candidate never makes worst-of cheaper). By: 3e or the close of R2 (do it in the R2 round).
  Unproven: near replay, planted run, cashback/holder-reward/mayhem fees, curve null-creator rule, T22 base mints rely on
  3d's vet, the vault-minus-fees cap (P19).

## Plan
- R2 fix round items from 3c-3: pool-reader: u63 slot check before remember; `judged` through Fetched, remember and
  compare only judged slots, `judged` on PoolRead (or refuse unjudged at P0) -> decide; fees.ts creator-0 variant for a
  null curve creator. Tests first, planted bugs.
- R2 fix round items from 3c-2: accountBytes try/catch (bytes.ts); pda.ts copy-then-check (findPda, isOnCurve);
  spl.ts 355 refused for token-2022 (both decoders); holders.ts extended space 355 refused (if the client lets it through).
- After 3d-2 is committed: R2 fix commit for 3c-1 (tests first): Raydium refused in checkedRead (+ planted bug);
  LARGE_POOL synthetic (math-exact.test.ts and layouts.ts default, vectors recomputed); conditions recorded
  (P23 clamp before a second BuyResult caller; overlay competition share before the soak; entry-step wrap note;
  shadow halved-cap note for Phase 5); REVIEWS rows (two, 3c-1).
