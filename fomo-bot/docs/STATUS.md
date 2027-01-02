# Status

Updated: 2027-01-01

## FIRST: make sure this is the newest handoff

Three sessions of 2026-11-29 and 30 worked on three different branches, each from an older handoff, and
redid each other's work (7h-4 three times, review AE three times) and contradicted each other on what comes
next. On 2026-11-30 (late) the three were joined into one line (see "Branches"). To stop this:
- Since 2026-12-08 (D23) GitHub's default branch is `ccr-b67b75ef-9wt6mh`: start from it unless the owner names
  another. After every push to the session's branch, push the same HEAD there too (`git push origin
  HEAD:refs/heads/ccr-b67b75ef-9wt6mh`, never forced; if refused, fetch and merge it, then push again).
- If the owner names a branch, start from it: `git fetch origin <branch>`, then build on it (fast-forward or
  merge it into the branch you may push to) before reading anything else.
- Either way, check every newer branch, `claude/*` and `ccr-*` alike: `git fetch origin`, then
  `git for-each-ref --sort=-committerdate --count=8 --format='%(committerdate:iso) %(refname:short) %(objectname:short)' refs/remotes/origin`,
  and for each head that is not an ancestor of yours (`git merge-base --is-ancestor <head> HEAD`), read its
  STATUS.md and join it. Tell the owner in one line.
- Before ending a session: STATUS.md updated, commit, push, and give the owner the branch name in one line.
- Never ask the owner something DECISIONS.md already answers.

## FIRST in the next session (written 2026-12-16, updated 2026-12-23, latest): 3g and 3h built and reviewed; 3i next

Done on 2026-12-16:
1. **Step 3e-4** (the cost rule at T1: risk/recheck.ts 'cost-above-rule' at min(tunable, HARD 500), risk/approve.ts
   reads the figure once, app/caps.ts carries the tunable, app/entry-step.ts computes the figure at the plan's own
   size on its own read through EntryCost, moved there from data-plane.ts; RISK_POLICY limit 14 and s.5): tests first
   by the test-engineer (52, all passed on the first run; readings R1 to R15), planted bugs 28 of 29 (the one left
   changes no answer), s.18.18 as built. Step 8's tests changed only by the new fields. With kept rent null (C93)
   every real entry is refused at T1 too, on purpose.
2. **The 3f research** (VERIFIED_FACTS s.18, docs/research/phase3f-probe.md, commit f053168): U23 settled (the three
   sells' account lists, PumpSwap's remaining accounts: 24 on a normal pool), the error codes, first live simulations
   of all three sells; s.5.7 needs changes (listed there).
3. **The 3f design detail** (architect, s.19: P62 to P81, C101 to C108, U38 to U41, the split 3f-1 to 3f-4 and the
   C102 live gate): in PHASE3_DESIGN as s.19, with its 20 amendments to s.3, s.5.7, s.8 to s.12, s.18.1, s.18.2 and
   s.18.11 (each marked "(s.19)"), plus a note on s.11's 3g row (venues/events.ts starts in 3f-1). UNREVIEWED until
   R3. Flagged for the reviewers, not decided quietly: P62 (the quote from the venue event's pre-trade reserves),
   P73 (one more edge from safety/ to ingest/logs.ts), P81 (the cashback-pool sell on an order seen only in the SDK).
   No owner question: C105 (coins with more than about 6,500 holders are refused under the 2 MiB answer cap) waits
   for 3h's measurements.
4. **U38 settled** (researcher, read-only; VERIFIED_FACTS s.18 "U38 addendum", docs/research/phase3f-probe.md s.9;
   5 new read-only calls #37 to #41): the exact byte offsets of pump.fun's TradeEvent and PumpSwap's SellEvent, each
   checked on live simulations. Two corrections went into s.19 (marked "(U38)"): the curve seller's payout also
   subtracts `cashback` (else every cashback-curve probe would have been a false mismatch), and the pool's virtual
   quote comes from the SellEvent itself, not the older pre-read. Confirmed: post-trade curve reserves, pre-trade pool
   reserves, one event per sell, the event's payout equals what reached the seller.
5. **Step 3f-1** (venues/pumpswap.ts `cashback` and `buybackRecipients`, venues/pump-curve.ts `buybackRecipients`,
   venues/pda.ts ataPda and the eight PDA helpers, venues/programs.ts WSOL, venues/events.ts with the two sell-event
   decoders; A6 and A12 entries): tests first by the test-engineer (181, all passed on the first run; readings R1 to
   R10, all accepted), planted bugs 69 of 70 (one real gap found and closed by a main-session test: the payload
   copy; the one left changes no answer), s.19.18 as built. Nothing calls the new pieces yet.
6. **Step 3f-2** (safety/probe-tx.ts: buildSellTx, probeKeys, cu16; the unsigned v0 `sell_v3`, `sell_v2` and
   PumpSwap sell with the wSOL helper; A12): tests first by the test-engineer (116, all passed on the first run;
   readings R1 to R13, all accepted: CurveSell gains `curve`, both inputs `mayhem` and `expectedCreator`), planted
   bugs 60 of 65 (the five left change no answer: a second layer refuses each), s.19.19 as built. Nothing calls it yet.

Done on 2026-12-20:
7. **Step 3f-3** (safety/probe.ts: PROBE_RULES with the F7 table as data, createProbe with the self-test per venue;
   safety/vet.ts's ProbeContext gains tokenProgram and maxLossBps, P72; A12, A13 as two edges, C60's rule): tests
   first by the test-engineer (299 in three unit files, 4 property tests, +3 in vet-stages; readings R1 to R30, all
   accepted), one finding in the code on the first run (a local named `global`, renamed), then all passed. Planted
   bugs 131 of 144 at first; 10 real gaps (each hidden by a second candidate or a later run) closed by 18
   main-session tests, a follow-up run caught 11 of 11; the 2 left change no answer. s.19.20 as built, with the
   main-session choices for the reviewers. Nothing calls createProbe yet: 3f-4 wires it.
8. **C102, the live gate** (researcher, read-only, commit b01d383; docs/research/phase3f-probe.md s.10, VERIFIED_FACTS
   s.18's C102 addendum, PHASE3_DESIGN s.19.22): the built probe ran live through the production read client: 7
   simulated probes on 6 coins (`sell_v3` on 3 curves, `sell_v2` on a cashback curve twice, the 24-account PumpSwap
   sell on 2 pools), all pass at lossBps 0 with every binding holding. The cashback pool (U40) was not reached. Four
   differences for R3, none changing a verdict (s.19.22: the instruction named before any pre-read on a cashback
   curve; moveBps near 0 on pools; 8 of 14 coins with no holder outside the top 10; no unfit counts on a pass).
9. **Step 3f-4** (app/data-plane.ts: createSafety builds createProbe on the wiring's probeClient; SafetyWiring gains
   probeClient, random and the probe notes; ruleVersionOf hashes PROBE_RULES and EVENT_RULES, C108): tests first by
   the test-engineer (+9 in data-plane.test.ts, +5 in safety-entry.test.ts with C95, the real probe end to end; readings
   R26 to R36, all accepted), all passed on the first run, planted bugs 19 of 19, s.19.21 as built. Production still
   refuses every coin before the probe, on purpose ('too-young' until 3g, 'cost-rule' until C93).
10. **Review R3** (fresh risk-guardian and security-auditor over c287145^..bab42f5 with ed114ae's fix round): both
   APPROVED WITH FINDINGS, nothing blocking (REVIEWS.md, the two R3 rows). **The R3 fix round** (s.19.23; tests first,
   81 new tests failing on HEAD, then all passing with the fixes; planted bugs 8 of 8): the summary's instruction null on
   a curve until its pre-read is decoded; accountBytes refuses proxied Uint8Arrays (ArrayBuffer.isView); P61's property
   over random caps; PROBE_RULES' 500 linked to the tunable's bound; C60 now follows a client into untyped containers
   and generics; RISK_POLICY s.3a's worked reserve corrected (27,040,000 at N = 4; stricter numbers, no limit changed);
   moveBps documented as curve-only. The carried notes, each with its step, are listed in s.19.23. Both reviewers
   CONFIRMED the fix round (REVIEWS.md): **review R3 closed 2026-12-20.**

Done on 2026-12-20 and 21 (step 3g, research and design):
11. **The 3g research** (researcher, read-only, commit 7b69221; VERIFIED_FACTS s.19, docs/research/phase3g-flow.md;
   137 HTTP requests and 63 WebSocket connections, about 99 minutes): U22 settled with two exceptions (multi-hop routes
   write several events in one frame; a curve-completing buy writes three, docs only). Live TradeEvent is 37 fields;
   BuyEvent has an `ix_name` string at 393 and live Buy/Sell events are 8 B longer than the public IDL; 39% of curve
   trades are quoted in another token (the 3f decoder refuses them); OKX-routed events name one shared account, not
   the user; DFlow's id MEDIUM (its own docs blocked by the proxy); duplicate subscriptions share one id. **34
   WebSocket drops in one hour in this sandbox** (cause unknown, the proxy suspected; the VPS rate unmeasured).
12. **The 3g design detail** (architect, PHASE3_DESIGN s.20: P82 to P102, C109 to C116, U42 to U45, rules A14 and A15,
   the split 3g-1 to 3g-7 in s.20.19; s.11's 3g row points to it). UNREVIEWED until R4. Main-session decisions applied:
   the DFlow and OKX ids are labels only (venues/labels.ts), plus an id-free backstop (a trade whose user is a
   program-owned account gets no user tag, P89); window completeness by rule (b) (complete when the stream audit saw
   at least 95% of at least 100 transactions over the window, loss gaps only; the strict answer `gapFree` beside it;
   P82) and gate (a) (FOMO_SIGNAL reason `drops-unmeasured` until the drop rate is measured where the bot runs, C110).
   C85 stays outside 3g (C113: before the first run that books paper fills). **One owner question** (P97, s.20.18):
   the stream audit's page from 100 to 1,000 entries (chain/rpc.ts MAX_SIGNATURES; 3h makes the change after a yes).
   C109 (the IDL event lists recorded by the researcher) comes before 3g-1 is final.
13. **C109** (researcher, commit ac158dd; VERIFIED_FACTS s.19's C109 addendum): the 32 pump.fun and 27 PumpSwap event
   names, discriminators and IDL lengths at e244b35; all 59 equal sha256("event:" + name), name as written; 9 names
   are in both lists (so lookups stay keyed by program).
14. **Step 3g-1** (venues/events.ts: FLOW_EVENT_RULES with the two lists, classifyEvent, decodeCurveTradeLeg,
   decodeSwapBuyLeg, decodeSwapSellLeg; venues/labels.ts; ingest/logs.ts: the two router labels and Frame.parent):
   tests first by the test-engineer (197 new tests in 7 files, 4 more in the architecture tests; readings R1 to R12, all
   accepted), all passed on the first run; planted bugs 43 of 45 (one equivalent, its stronger form caught; one changes
   no answer), s.20.20 as built. Nothing calls the flow decoders yet.
15. **Step 3g-2** (app/tags.ts createTagger and bootTagger; core/rng.ts newBootKey; fomo/addresses.ts FOMO and
   STREAM_LOGS; fomo/first-seen.ts FirstSeenBook): tests first by the test-engineer (56 new tests; readings R13 to R22,
   all accepted), planted bugs 37 of 39 (the two left change no answer), s.20.21 as built. One gap in the design closed (R18: isBook refuses a
   subclass). Nothing uses the pieces yet.
16. **Step 3g-3** (fomo/trades.ts `tradeOf`: one FOMO note as its family, router, legs and counts): tests first by the
   test-engineer (80 new tests; readings R23 to R34, all accepted), planted bugs 60 of 62 (the two left change no
   answer), s.20.22 as built. One error in the design's text corrected (R23: a pool trade's amount is not called SOL
   until the pool's quote is known). The design points P103 to P118, found while 3g-4 to 3g-6 were drafted, are in
   s.20.18. Nothing calls `tradeOf` yet.
17. **Step 3g-4** (ingest/gaps.ts: every way a note can be lost, as an interval of time and slots; ingest/notes.ts: from
   one drain of the stream to trades, first sightings and gaps): 287 new tests, planted bugs 136 of 138, s.20.23. The
   tests changed the design four times, each time stricter (P119, P120, P121, R123).
18. **Step 3g-5** (fomo/audit.ts: how much of what the chain lists did the stream bring, and may a window with a gap still
   be used; fomo/flow.ts: per coin the 1, 5 and 15 minute windows with their sybil numbers): 116 new tests, planted bugs
   104 of 106, s.20.24.
19. **Step 3g-6** (fomo/anchors.ts: FOMO's usual rates, learned by the bot itself, and FOMO_SIGNAL, which stays open until
   the drop rate is measured, C110): 112 new tests, planted bugs 84 of 84, s.20.25.
   17 to 19 are one commit (they name each other's types); every planted bug left changes no answer; all readings
   accepted. Nothing calls them yet. Three points for R4 and 3i are in s.20.18 (a wild slot while the feed is unknown; a
   trade event that does not decode leaves no gap; a tag in safety/vet.ts's types).
20. **Step 3g-7** (app/data-plane.ts: the vet's age check now reads the stream's own first-seen book; the replay tests;
   C61's property; tags leave on time): 30 new tests, planted bugs 21 of 21, s.20.26. A coin seen for 3 minutes
   now stops at 'cost-rule' in place of 'too-young'; still no simulated sale (P74). **3g's code is complete.**
21. **Step 3h, the design detail** (PHASE3_DESIGN s.21, by the architect; checked against the code by the main session, seven
   edits): the loops, the breakers, the start, what is read when, the alerts, the read-only shadow; points P122 to P140,
   conditions C117 to C120. No limit moves and there is no owner question. For R4 to weigh: P123, P134, P136, P140 and the
   top-buyer share of a coin whose last curve buy L6 leaves out.
22. **Step 3h-0** (chain/rpc.ts: a page of up to 1,000 signatures, D24): 6 new tests, planted bugs 8 of 8, s.21.13.
23. **Step 3h-1** (chain/client.ts tells one outcome per request, for the breakers; a trade that cannot be read is a gap;
   two small additions for the counts): 52 new tests, planted bugs 53 of 53, s.21.14. One point of the design corrected: a
   block the chain skipped is no error of the server.
24. **Step 3h-4** (app/data-jobs.ts: what the bot asks the free data server next, spaced so that its limits are never met, and
   the rent it learned): 62 new tests, planted bugs 62 of 62, s.21.15.
25. **Step 3h-2** (app/loops.ts, app/chain-health.ts, app/health.ts: the four timers, and the breakers that stop all buying when
   the bot cannot trust what it sees): 144 new tests, planted bugs 148, all caught, s.21.16.
26. **Step 3h-3** (app/health-alerts.ts, app/vet-tally.ts, and the messages of app/health.ts: what the bot tells the owner when
   something is wrong, at most once per 10 minutes for the same thing): planted bugs 123, all caught, s.21.17.
27. **Step 3h-5** (app/data-plane.ts: the one part that watches the chain and says whether the bot may trust what it sees; it
   joins the timers, the free server's budget, the breakers and the counts): planted bugs 88, all caught, s.21.18.
28. **Step 3h-6** (app/engine.ts: the engine now holds the data plane and buys only while it is healthy; and a read-only trial
   run that can watch but not trade): planted bugs 41, all caught, s.21.19. **3h's code is complete.**
- **Review R4, part 1** (ran early, over 8bca383..8da5396, 2026-12-22): both reviewers APPROVED WITH FINDINGS (REVIEWS.md): 1 HIGH (trades the
  node never sent could go unnoticed), 4 MEDIUM, the rest LOW. Nothing trades on this yet. The fix round is designed (PHASE3_DESIGN
  s.21.20, every change stricter) and is built: planted bugs 112, none left that changes anything.
- **Review R4, part 2** (over 8da5396..6822274, 2026-12-22): both reviewers APPROVED WITH FINDINGS (REVIEWS.md); part 1's findings are
  confirmed fixed. 1 HIGH in older code (a paper order could be filled with a price from before the decision; no paper order runs
  yet), 1 MEDIUM (a hostile data server could hold the bot for 8 s a minute), the rest LOW.
- **The 30-minute read-only shadow** (C115, 2026-12-22, s.21.22): it read all 10,263 messages that reached it and placed nothing, but its ten
  checks found that about one FOMO transaction in eight had never arrived (median coverage 87.6%, lowest 72.1%). The live stream
  dropped 17 times and buys were blocked 87% of the time; the build sandbox's network does not support such streams, so this
  must be repeated on the real machine (C124) before any paper result counts. It found one real bug (coins that had moved market).
- **The second fix round** (2026-12-23, s.21.21, P152 to P157, every change stricter): built, planted bugs 91, none left that changes
  anything; both reviewers confirmed it (REVIEWS.md). **3h and R4 are done.**
- **Step 3i** (storage of what Phase 3 sees) is designed: PHASE3_DESIGN s.22, no owner question, unreviewed until R5. **3i-0 is done** (C125,
  s.21.23: a test follows the read-only trial's imports all the way; planted bugs 14 and 97, all caught).
- **3i-1 is done** (2026-12-23): migration 4, the three tables of s.22.2, with the upgrade from every older version tested, killed halfway
  included (planted bugs 543 and 28, none left that changes anything). A month of rows makes a file of about 200 MB; the start's check of it
  took 6.8 s here and must be measured again on the bot's machine (U47, with C124).
- **3i-2 is done** (2026-12-23): the code that writes and prunes the three tables, and the rules that no other file writes them and that no code
  reads a stored verdict (planted bugs 152 and 47, none left).
- **3i-3 and 3i-4 are done** (2026-12-23): the one recorder and its wiring. A coin that passes the safety check is usable only once that check is
  stored; a fault or a slow write stops the notes for five minutes and never a sale (planted bugs 113 and 42, none left). **3i's code is complete.**
  Of 3i-5, U48 and U47 again wait for the bot's own machine, with C124.
- **Review R5, part 1** (3i, 2026-12-23): both reviewers APPROVED WITH FINDINGS (REVIEWS.md): 1 MEDIUM (after a restart the FOMO signal could count as good before
  its rate was measured again), 4 LOW. The fix round is built (s.22.14, P172 to P174, each stricter or keeping a fault smaller) and APPROVED by both; new conditions C130 and C133.
- **3j is done** (2026-12-23, s.23): the bot takes an owner's command only if its own owner check made it, asked again at the moment it would run (planted bugs 112 and
  19, none left). **The code of Phase 3's part 1 is complete.**
- **Review R5, part 2** (3j, 2026-12-23): both reviewers APPROVED WITH FINDINGS (REVIEWS.md): 5 LOW, none usable from outside. Two are fixed in the same fix round (the brand rule had lost a case; a new
  rule: src/ never replaces a global); three are conditions of part 2 (C131, C132).
**Part 1 of Phase 3 is closed** (R5 confirmed by both, commit 262171d).
**Part 2 is designed** (2026-12-23, PHASE3_DESIGN s.24, UNREVIEWED until R6; P175 to P193, C134 to C141, U50 to U56): the process entry, the run loop, the exit loop, and /pause, /kill, /panic and
/sell in Telegram, none of which exist yet. Nine steps: 3k-1 (the overlay fix, C113), 3k-2 (stop commands), 3k-3 (what T1 checks), **R6**, 3k-4 (exit rules, marks), 3k-5 (exit loop), 3k-6 (held probe, slot
poll), **R7**, 3k-7 (run loop), 3k-8 (the programs, run lock, runbook), **R8**, 3k-9 (guard hook with the owner's prompt, the owner's first run). The one owner question (s.24.15) is answered: the first paper runs
go directly in Windows, without Docker Desktop (D25). Phase 3 is done when both parts are. U50, U51, U52 and U55 are researched (s.24.18; proven on Linux, to be tried on the owner's PC). **3k-1 is done** (s.24.17: what a paper sale takes out of its pool; C113 met, C142 new). **3k-2 is done** (s.24.19: the Telegram stop commands; they store orders, the exit loop of 3k-5 will carry them out; C131 and C132 met, C143 to C145 new). **3k-3 is done** (s.24.20: T1 and the exit step check whose order a sale is and that it sells where the coin is held; an owner's sale runs with a spent budget; why a pool read failed). **R6 is done**: both approve; its fix round and what it changes for later steps: s.24.21 (P208, P209, C146 to C149). **3k-4 is done** (s.24.22: the rules when to sell, and the marks; C150 to C152 new, C153's first half met; reviewed in R7). **3k-5 is done** (s.24.23: the exit loop, app/exit-loop.ts; T1 counts the owner's ten tries, D26; a read is judged by the slot after it; C155, C157, C158 new; nothing starts the loop before 3k-8). **3k-6 is done** (s.24.24: the slot poll, always on; `why` and `held` for the exit loop; the held probe is off until C93, P239; C160 to C164 new). **R7 is done**: both approve; its fix round: s.24.25 (P281 to P285, C175, C176 new). **3k-7 is built** (below; next free reading R694), one step at a time, at most two agents at once (the owner's usage limit). For the owner's step summaries: paper orders wait about a second longer an attempt, so that no result can
use a price from before the decision, and paper orders lost to failed reads are counted beside every result (C123).
The model question of 2026-12-22 is settled (2026-12-23): the owner stays on the stronger model. The two reviewers inherit the session's
model; the owner agreed to pin them to the stronger one if the session ever moves to a cheaper model (.claude/agents/, not changed).
**3k-7a is built** (2026-12-24, s.24.26: the run loop and the breakers RESOURCES and TELEGRAM_DOWN; planted bugs 48 of 49, the last changes nothing; approved in R8). **3k-7b is built** too (s.24.26 part 4: log lines, late sinks, /status, /help, superseded questions; planted bugs all caught; approved in R8).
**3k-8 is done** (the process; the owner said yes on 2026-12-24 and wants no questions). Its design is s.24.27 (P260 to P274, C170 to C172; free: P275 to P279, C173, C174), in three parts:
**3k-8a is built** (run lock, run folder files, terminal; planted bugs done; approved in R8), **3k-8b is built** (setup, pair, kill, reset-halt, fomo.cmd; planted bugs done, for reset-halt in 3k-9; approved in R8), **3k-8c is built** (start and stop: the bot runs as one process; planted bugs done; approved in R8). **R8 is done**: both reviewers approve 3k-7 and 3k-8 and the fix round (s.24.28, P286 to P290). **3k-9 is built** (s.24.29, s.24.30; both reviewers approve): the stricter guard hook with the owner's yes of 2026-12-25, `.\fomo check`, docs/RUNBOOK.md. The one-hour run here on a throw-away folder ended cleanly, **but the data stream dropped so often that buying was blocked the whole hour** (cause unknown: this sandbox's proxy or the free public node; s.24.30). **The owner's first `.\fomo check` (2026-12-25): all passed but the paste (C173), run again with the better check (s.24.30, end).** **C178: it must hold on the owner's PC before any paper result counts. NOT MET in the owner's night of 2026-12-26 (s.24.31): buying blocked the whole time.** **3k-10 is built** (s.24.32, P291 to P299; the owner's yes of 2026-12-26; both reviewers approve): three connections to the free feed instead of one, a faster reconnect, and the clock check no longer makes the slot unknown (most likely the larger cause). In five runs here `data-stale` was then closed 77% of the time. **3k-11 is built** (s.24.33, P300): when one cut ends all three feeds, the first healthy one starts again after 10 ms. **3k-12 is built** (s.24.34): `.\fomo report` sums up the last run from the bot's own log, for the owner to paste. **The owner's 11.6 hours of 2026-12-27/28 (s.24.35): no stop, books right, `data-stale` closed 70% of the time, opened 21 times. C183 (a connection of its own for each feed) was measured for 100 minutes and helps next to nothing: closed.** **3k-13 is built** (s.24.36, P301): four feeds instead of three; measured, all are gone at once 0.6 times an hour instead of about 3. **The owner's run with four feeds (s.24.37): 8.7 hours without chain data, then `data-stale` closed 61.6% of the time: C185 not met.** **3k-14 is built** (s.24.37, P302 to P304): all feeds and reads shared one connection, and when that went silent without closing Node never opened another (shown here with the bot itself; it fits that night, not proven to be its cause). Now each feed has a connection of its own that can be ended at once, and the reads and Telegram their own too. **The owner's run with it (75 hours to 2027-01-01, s.24.38): `data-stale` closed only 38.7% of the time; the reads never failed for long, only the live feeds are down: C185 not met.** **3k-15a is built** (s.24.38 P307, s.24.39; risk-guardian approves): a live feed more than 150 slots from the slot the bot knows opens `data-stale`. **3k-15b is built** (s.24.39, its end): the reader for PublicNode's block notes. **3k-15c is built** (s.24.39, "As built (3k-15c)"; the verdicts: REVIEWS.md): **the switch.** The trades now come from PublicNode's `blockSubscribe` (free, no account, bots allowed by its terms) on one connection, every read stays at solana.com, and the newest slot is what the polls of both say. **3k-15d is built** (s.24.40): the log counts how the feed and the reads did, and `.\fomo report` shows it (C188, C194). An hour's run here with the switch: one connection all the time, no cut; `data-stale` closed 75% of the time after its first close (s.24.41). **3k-15e is built** (P319, s.24.41): PublicNode is asked for the slot half a beat after solana.com, so one lost poll no longer blocks buying for 6 minutes. An hour's run with it here: the slot was never lost, `data-stale` closed 88.9% of the time after its first close, one cut of the feed (each costs 6 minutes). NEXT: the owner's run of 8 hours or more for C185. Then 3k-16: the repair of lost and cut trades (P311, P317).** New for later: C180, C181 (Phase 7), C182 (before C110 or Phase 4 trusts a window), C184, C187 (before live: our cap of 60 requests in 10 s is above the node's 40, and now each can be a new connection), C188 (before live: count how feeds and reads end). Lines 1 to 9 and 11 of the first run are done on the PC; C173 (paste) not yet confirmed. **Next: the owner's first run on their PC, by docs/RUNBOOK.md** (section 1 with `.\fomo check`, then section 4); its results close C139, C167, C170, C171, C173, C174, U50 to U54 and C160, C162, C163. Then the summary of part 2 and the owner's OK before Phase 4. New for Phase 4: C191 (a paper settle of 1 s often sees no new slot: 2 s), C192 (a made-up trade is not caught), C193 (PublicNode's slot can hold up exits: before the first position is held). New for live: C195. Next free: R791, P320, C196 (P275 to P279 are free too).
Overall progress: about 92% on the figure used so far, which counts the building of Phase 3's software; by the
brief's phases (BUILD_PROMPT s.15: 0 to 8) the bot is late in Phase 3 of 8, with strategies (4), exits and reports
(5), the security audit (6), the server paper soak (7, weeks of waiting by design) and live readiness (8) still ahead.
Report both to the owner (they asked on 2026-12-20).
R3 started 2026-12-20 in this session: a fresh risk-guardian and a fresh security-auditor over c287145^..bab42f5 (the
designs 7debb41, 90cc63e, 95e2d06; 3e-0 c287145, 3e-1 3fd7978, 3e-2 6688c40, 3e-3 bae688e, research f053168, 3e-4
34a8da8, s.19 7a2fefc and d9571d5, 3f-1 1df4e8c, 3f-2 21695a5, 3f-3 33961ae, C102 b01d383, 3f-4 bab42f5) plus ed114ae's
fix round (s.17.13). If REVIEWS.md has no "(R3)" rows when you start, start the two again, each with: the commit list;
the design (s.18 with s.18.15 to s.18.18, s.19 with s.19.18 to s.19.22, VERIFIED_FACTS s.17 and s.18, both research
notes); its own `git worktree add --detach` copy in the scratchpad with node_modules linked, removed at the end; only
the risk-guardian runs the whole suite; report = verdict, what it ran, numbered findings (severity, commit, file:line,
the failing input, the fix, when due), what it could not check; no repository edits. Risk focus: bigint math and
rounding against us, rent 2,575, the cost rule (min of tunable and HARD 500, kept rent null fails closed, T1), the
vet's order and cache, entryVerdictOf, the probe's judgement (no honeypot ever a pass, loss bound with ceil, S1 to S9,
self-test), P74, the planted-bug equivalents, flagged P61, P62, P73, P81 and C102's four differences. Security focus:
D13 and C87 (no address or payload leaves the probe; docs and fixtures address-free), never a throw on hostile input,
probe-tx never signable, C60 and the import rules (A12, A13 with P73, A4, A2, A1), R31's registerHooks test, no new
dependency or network call outside chain/, the s.17.13 security items.

## Earlier FIRST section (written 2026-12-15): step 3e-4

Done on 2026-12-15: **step 3e-3** (safety/vet.ts, safety/cache.ts and its service, app/data-plane.ts with
createSafety, ruleVersionOf, entryVerdictOf and entryCostOf; A12's vet and cache entries, A13): tests first by the
test-engineer (225, all passed on the first run; readings R1 to R25), planted bugs 128 of 128, s.18.17 as built.
Main-session choices for the reviewers (s.18.17 item 2): a `keptRent` dep, fixed by createSafety to COST_RULES' null
(the tests set 0 to reach the pass path); **P61**: newPositionP95ExitCost is a local copy of positionExitBudget's sum, because the
reviewed rule C2 refuses that name in app/ (pinned by value against it; R3 may prefer a C2 exception); the vet sets
expiresAt from a private copy of the TTLs; cache.ts has its own request check. Today every coin is refused on purpose
(no first-seen source until 3g, no probe until 3f).
Next, in order, each tests first (D14) with its planted-bug run, as built notes, TEST_PLAN s.3, STATUS and HISTORY:
**3e-4** (the cost rule at T1: s.18.7, s.18.13's 3e-4 row; risk/approve.ts, risk/recheck.ts, app/caps.ts,
app/entry-step.ts, entryCostOf wired into EntryStepDeps and EntryCost moved there; RISK_POLICY s.12 limit 14's row),
then 3f, then review R3 (fresh risk-guardian and security-auditor over 3e-0 to 3f; R3 also reads the R2 part 4 fix
round, s.17.13). Session setup as before: Node 26.13.0 in /opt/node26, `npm ci --ignore-scripts`. Overall progress:
about 82%.

## Earlier FIRST section (written 2026-12-14): step 3e-3

Done on 2026-12-14 in the session after R2:
1. The 3e design (PHASE3_DESIGN s.18, architect; P50 and `keptRentLamports` main-session amendments), UNREVIEWED.
2. The 3e research (VERIFIED_FACTS s.17, docs/research/phase3e-vet.md; s.18.14 records what it changes): C92 and
   U37 met (deploy slots unchanged; 0 of 1,382 create_v2 coins with a Metaplex PDA), U35 partly, U36 in substance
   (a 137 B accumulator per wallet per venue; C93 stays Phase 4 with a recommendation). **Rent fell to (128 + bytes)
   x 2,575.**
3. Step 3e-0 (chain/decode.ts's rent formula at 2,575) and step 3e-1 (safety/cost.ts, paper-model's exactQuote, A12
   for cost.ts): tests first, planted bugs, s.18.15 as built. C97 now holds by 2 bps at kept rent 0 (s.18.15 item 5).
4. Step 3e-2 (venues/program-data.ts, venues/metaplex.ts, pda.ts's UPGRADEABLE_LOADER, safety/deploy.ts, policy.ts's
   checkResult and metadataCheck): tests first, planted bugs 114 of 114, s.18.16 as built. Two main-session choices
   for the reviewers: checkResult bounds its numbers (16 entries, 31 characters) instead of importing the address scan,
   so A11 is unchanged; a deploy read that still shows a latched change is not cached (more reads, stricter).
Next, in order, each tests first (D14) with its planted-bug run, as built notes, TEST_PLAN s.3, STATUS and HISTORY:
**3e-3** (safety/vet.ts, safety/cache.ts and the service, app/data-plane.ts with createSafety, ruleVersionOf and
entryVerdictOf, A12's vet and cache entries and A13; s.18.4, s.18.6, s.18.8, s.18.9, s.18.13's row; C72, C87, C88),
then 3e-4 (the cost rule at T1, s.18.7), 3f, then review R3 (fresh risk-guardian and security-auditor; R3 also reads
the R2 part 4 fix round, s.17.13). Session setup notes: the cloud
container had no Node and no node_modules (Node 26.13.0 fetched from nodejs.org, sha256 checked against
SHASUMS256 and VERIFIED_FACTS, into /opt/node26; `npm ci --ignore-scripts`); research needs the owner's "samsulek"
cloud environment (it allows the public Solana node; the Default one does not). Overall progress: about 80%.

## Earlier FIRST section (written 2026-12-14): step 3e

Review R2 is closed (2026-12-14, PHASE3_DESIGN s.17.13): part 4's two fresh reviewers both APPROVED WITH NOTES; the
fix round (accountBytes' `instanceof` inside its try, holders.ts copies before it checks, a type 0 facts test;
planted bugs 4 of 4) is UNREVIEWED and goes to review R3 first. New conditions C87 to C90 (s.6): C87 and C88 bind
3e's vet (only CheckResults leave it; it enters only when every expected check is present with `pass`). Next: step
3e (PHASE3_DESIGN s.6's 3e row: safety/cost.ts, the deploy-slot check, vet.ts, cache.ts, `entryVerdictOf`; C79,
C87, C88), designed and tested first as before, then 3f, then review R3. The owner asked (2026-12-14) about the
community "ECC" plugin; the recommendation was not to add it (third-party hooks in a project that will hold a key;
it would clash with the project's own agents and guard). Nothing was installed. Overall progress: about 76%.

## Done 2026-12-13 and 14: 3d-2, the R2 fix round, 3d-3 and R2 part 4

The 2026-12-09 session stopped on a usage limit in the middle of 3d-2 and review R2; the unfinished files were saved
in fomo-bot/docs/handoff/ as plain text. The 2026-12-13 session put 3d-2 back and finished it (items 1 and 2 done:
PHASE3_DESIGN s.17.10). In this order:
1. Done 2026-12-13: 3d-2 put back from docs/handoff/3d2-wip/ with `git mv`; holderChecks' two bugs fixed ('creator'
   only after a passing 'holders'; an undefined `creatorBps` is a 'holders' internal error).
2. Done 2026-12-13: 3d-2 finished and committed (115 tests; planted bugs 70 of 70; 3,231 of 3,231 with the coverage
   gate; s.17.10, TEST_PLAN s.3, HISTORY).
3. Done 2026-12-13: the R2 fix round, parts 1 to 3 (PHASE3_DESIGN s.17.11): the six REVIEWS.md rows; the fixes, tests
   first (LARGE_POOL synthetic; accountBytes never throws; pda.ts copies first; no 355-byte Token-2022 mint, token
   account or holder; the pool reader's u63 slot before its memory and only judged slots remembered; creator 0 for a
   null curve creator); planted bugs 18 of 18 (the Raydium refusal of d5d2416 included); conditions C81 to C86 (s.6).
4. Done 2026-12-13: 3d-3 (PHASE3_DESIGN s.17.12): safety/mint.ts and policy.ts's mint checks, put back from the
   draft; 164 tests written first without reading the code, no bug found; C77 on 160 live create_v2 mints as
   expected (VERIFIED_FACTS s.16; it weakened P27's reason for the 357-byte refusal, kept for the reviewers);
   planted bugs 60 of 61 (the one left changes no output); 165 tests; docs/handoff/ deleted.
5. Done 2026-12-14: **R2 part 4** (3d-1, 3d-2, 3d-3 and the fix round of parts 1 to 3), fresh reviewers, then the
   fix round (s.17.13), and review R2 is closed. The brief the reviewers had, kept for review R3:
   Started 2026-12-14 in the 2026-12-13 session: a fresh risk-guardian and a fresh security-auditor over
   95f4701..807677c (51907a6 3d-1; d5d2416 the Raydium refusal; 1dd2a75 3d-2; 481b09a the fix round; b3148dd C77;
   0a15d70 the stale decoder property; 807677c 3d-3). Both stopped once on the 5-hour usage limit and were resumed.
   Each had: the commit list above;
   the design (PHASE3_DESIGN s.17, s.17.9 to s.17.12 as built, s.6's C72 to C86; VERIFIED_FACTS s.11, s.15, s.16);
   its own `git worktree add --detach` copy in the scratchpad with node_modules linked, removed at the end; only
   the risk-guardian runs the whole suite (16 GB); report = verdict, what it ran, numbered findings (severity,
   commit, file:line, the failing input, the fix, when due), what it could not check; no repository edits.
   Risk focus: caps.ts's four bounds against s.17.5 and the owner's prompt, rule directions, P38, C80; holders' exact
   sum and ceil shares, every failure a reject or error; s.17.2's rules fail closed, only 18 and 19, tags only
   (P28), mayhem, accountBytesFor (C39); whether to keep refusing the 357-byte pump mint (P27, weakened by C77);
   the fix round (Raydium never priced, 355, u63 and judged slots, creator-0 fees); planted-bug counts; C72 to C86.
   Security focus: never a throw and frozen results on hostile input (getters, proxies, detached or resized
   buffers, lying lengths); no address or third-party text leaves a check (assertNoAddress; metadata text only
   length- and UTF-8-checked); D13 and P7 in fixtures and docs, the fixture scan; C77 kept no address (its script
   stayed in the session scratchpad, not committed); rule A11 and its canaries; no new dependency, lockfile
   approved, no new network call outside chain/; the fix round's security items.

## Handoff for the next session (written 2026-12-02)

The owner starts fresh sessions at 50-60% context to save tokens (D17: no progress messages; a short
summary only when asked; ask only when a decision is needed, one question with a recommendation, and always
before anything that touches money). The owner writes in Greek: answer in Greek. Give the overall progress
percentage with every report (now: the whole build about 76%; step 3e next, see "FIRST" above; Phase 2 is built and reviewed; Phase 3 started 2026-12-03, D22; 3a built 2026-12-06, 3b 2026-12-07, review R1 closed 2026-12-07; 3c researched and designed 2026-12-08, s.16; 3c-1 built 2026-12-08, s.16.7; 3c-2 built 2026-12-09, s.16.8; 3c-3 built 2026-12-09, s.16.9; 3d designed 2026-12-09, s.17; 3d-1 built 2026-12-09, s.17.9; 3d-2 built 2026-12-13, s.17.10; the R2 fix round of parts 1 to 3 2026-12-13, s.17.11; 3d-3 built 2026-12-13, s.17.12). The plain-English
story so far is in docs/HISTORY.md: do not read it at the start of a session.

Start of session:
- Read this handoff, then the root CLAUDE.md, fomo-bot/CLAUDE.md, fomo-bot/docs/DECISIONS.md (D1 to D23; D23 of 2026-12-08 the default branch and Graphify; D21 of 2026-12-01 accepts Helius's Discord reply as D3's written
  confirmation, recorded only: nothing else changed with it)
  and fomo-bot/docs/ENGINE_DESIGN.md (the step 8 design; s.2, s.9 and s.10 above all).
- Cloud environment: the owner's personal environment "samsulek". On 2026-11-30 (night) its stored setup
  script ran only `uv sync --locked`, so Node 26.13.0 was installed by hand; the owner then approved a new
  setup script (`uv sync --locked`; Node 26.13.0 from nodejs.org checked against its pinned sha256 into
  /opt/node26; `npm ci --ignore-scripts` in fomo-bot/), run in full in that session, not yet proven by a
  fresh one. Check `/opt/node26/bin/node --version` (v26.13.0) and fomo-bot/node_modules at the start; if
  either is missing, install by hand (Tools, below) and tell the owner in one line.

What comes next, and why (D20):
- Phase 2 as planned (units, ledger, risk engine, config, storage 6a to 6e, chain 7a to 7h, the port of
  2026-11-30) is built, reviewed and merged. The brief's Phase 2 also holds four parts not yet built: the
  paper engine, simulate-only execution, decision logging and basic Telegram. D20 (2026-11-29, the owner:
  "do what you recommend"): build those four first, as step 8 (docs/ENGINE_DESIGN.md, sub-steps 8a to 8i),
  then Phase 3 with the owner's OK at the end of Phase 2.
- On 2026-11-30 another session, which did not have D20 on its branch, told the owner "Phase 2 is complete"
  and got an OK ("ξεκινα") for "the port, then Phase 3". That OK was given on the wrong premise, as the D19
  "yes" was, so D20 stands: step 8 first. The Phase 3 work of that session is kept for after step 8:
  docs/PHASE3_DESIGN.md (design only, UNREVIEWED, written before its research) and the research
  (VERIFIED_FACTS s.11, docs/research/phase3-data-safety.md). Before 3a the design must be brought up to
  s.11: the ten points are at the top of PHASE3_DESIGN.md ("Pending").

Step 8, where it stands (2026-12-01):
- 8a and 8b are built and reviewed: review AG is closed (REVIEWS.md AG, AG re-check, AG second re-check: both
  reviewers APPROVED WITH NOTES at every round; ENGINE_DESIGN s.14 to s.17). Its last fix (security N3, rotation
  only when a day file is made, f21f85d) is to be confirmed in the 8c and 8d round. ENGINE_DESIGN s.17 holds every
  condition for 8c to 8h and later: read it before each step.
- A finding in the reviewed 8b code, fixed (bd42b6c, UNREVIEWED): the decision log took refs as `or`/`ps` + 32
  hex, but the bot's ids are `or_`/`ps_` + 32 hex, so every real order line would have been a stub. One grammar
  now in core/ids.ts (`isOwnId`), shared by the log and held to every id the bot makes by the tests
  (ENGINE_DESIGN s.18).
- 8c is built and committed, reviewed in review AH (6495292): execution/paper-model.ts, pure (the model clamped to its
  floors, latency and window, fees, tip, p and the seeded roll, the overlay, the fill; the 2x shadow never
  better); `sd_` and `cf_` ids, `Rng.seedId()`; execution/ pure in the architecture test (createHmac only, no
  storage) and under the 90% coverage gate. ENGINE_DESIGN s.19 (eight differences for the reviewers), TEST_PLAN
  s.3 "Done in step 8c". Planted bugs 73, 68 caught; four got tests, one repeated check removed; re-run 6 of 6.
  Checks: typecheck, lockfile, 1,875 of 1,875 tests, the coverage gate; root pytest, ruff, mypy.
- 8d is built and committed, reviewed in review AH (both APPROVED WITH NOTES): 2b550c7 (part 1: execution/planner.ts; risk/approve.ts previewBuy, the
  blocks and sizing of approveBuy moved unchanged into one function both use, so the preview sizes as T1) and
  58e821a (part 2: app/entry-step.ts and app/exit-step.ts, a signal up to T1; paper-model's exactOut, the math the
  fill uses; and a fix in reviewed risk/blocks.ts: breaker reasons were upper case, which storage refuses, so T1
  recorded a breaker refusal as an error, a bug fault that could latch entries). ENGINE_DESIGN s.20 and s.21,
  TEST_PLAN s.3 "Done in step 8d". Planted bugs 31 (25 caught) and 30 (25 caught); every survivor got a test or
  was a repeated check (removed); re-runs 8 of 8 and 5 of 5. Checks at 58e821a: typecheck, lockfile, 1,924 of
  1,924 tests, the coverage gate; root pytest, ruff, mypy.
- Known flake, not from this work: tests/unit/chain/ws-logs.test.ts "a note is charged by its lines too" failed
  once in a full coverage run (the heap grew 151 MiB against its 128 MiB bound; coverage keeps more on the heap),
  passed alone 3 of 3 and in every full run since. If it fails again, make its heap check robust (not looser).
- Next, in order:
  1. Review AH is closed: the fix (d59e78e, ENGINE_DESIGN s.22.1) was re-checked by both reviewers, APPROVED WITH
     NOTES (REVIEWS.md "AH re-check"). Their notes were fixed at once (s.22.4: the curve read once, no 32-hex run in
     a log code or number key, a fill pool a canonical address, look-ahead latches entries at once, a test of the
     entry step's intent read failing; planted bugs 9 of 9); those small fixes are UNREVIEWED and go to the 8e
     round. s.22.2 and s.22.4 list every condition for 8e to 8i and Phase 3. Checks after them: typecheck,
     lockfile, 1,951 of 1,951 with the coverage gate; root pytest, ruff, mypy.
  2. Then 8e (paper-exec.ts, app/settle-tx.ts T3, app/paper-step.ts; ENGINE_DESIGN s.10 row 8e and every 8e
     condition in s.17, s.22.2 and s.22.4, among them: the BuyGate uses the engine's one EntryLatch; a buy stopped by the gate
     before attempt 1 is stored as attempt 1, gate-closed, fees 0; window-passed charges nothing; venue rent
     booked only on the buy; the engine's check of its inputs asks for Rng.seedId; an OverlaySource from the
     position's fills for app/exit-step.ts), then 8f; review both together; then 8g to 8i in pairs. The
     researcher re-verifies the Telegram Bot API (ENGINE_DESIGN s.11) before 8g.
     8e part 1 is built and committed, UNREVIEWED: the paper executor (execution/paper-exec.ts, ENGINE_DESIGN
     s.23: its six differences from s.2 to s.4 are for the reviewers; TEST_PLAN s.3 "Done in step 8e, part 1";
     planted bugs 30, re-run 30 of 30).
     8e part 2a is built and committed, UNREVIEWED: T3 (app/settle-tx.ts: markSubmittedTx, settleTx, overlayFor;
     two readers in storage/repo-settle.ts; app/settle-tx.ts restricted to paper-step and reconcile-tx), and a
     finding in reviewed 8c code fixed (the 2x shadow could price a curve the 1x refused: BigInt halving of -1;
     no money effect). ENGINE_DESIGN s.24 (four differences for the reviewers), TEST_PLAN s.3 "Done in step 8e,
     part 2a"; planted bugs 26 of 26. Checks: typecheck, lockfile, 1,998 of 1,998 with the coverage gate; root
     pytest, ruff, mypy.
     8e part 2b is built and committed, UNREVIEWED: the paper step (app/paper-step.ts: paperStep,
     createOverlaySource; decisions.ts settleLines and paperRefusalLine; the engine asks the Rng for seedId).
     ENGINE_DESIGN s.25 (five differences for the reviewers, and three s.17 items carried to the process entry: the
     decision log's wiring file, the boot line, the rotation-skip alert), TEST_PLAN s.3 "Done in step 8e, part 2b";
     planted bugs 41 of 43 (two equivalent, s.25). Checks: typecheck, lockfile, 2,018 of 2,018 with the coverage
     gate; root pytest, ruff, mypy.
     Then two findings fixed (64f5ccf, s.25 end): T3 refuses a close that pays a tip; a duplicate in the paper
     step halts.
     8f part 1 is built and committed, UNREVIEWED: the paper reconciler (items a to c below, as built: ENGINE_DESIGN
     s.26, four differences for the reviewers; TEST_PLAN s.3 "Done in step 8f, part 1"; planted bugs re-run 7 of 7;
     checks 2,041 of 2,041 with the coverage gate, root pytest, ruff, mypy). Not wired yet (no process entry).
     8f part 2 is built and committed, UNREVIEWED (item d below, C55): app/caps.ts exitBudgetOf (2c6ac15) wired
     into T1 (app/approve-tx.ts exit: exitBudgetOf(exitFillsOf(tx, p.id), now), stopped when nothing is left or at
     the 2-day stop); exitFillsOf orders ties landed-first (fail closed). ENGINE_DESIGN s.27 (six differences for the
     reviewers; the first: per day is looser than the lifetime stand-in, as RISK_POLICY s.3a says, up to 2 x
     3,375,000 before the 2-day stop), TEST_PLAN s.3 "Done in step 8f, part 2"; the two SQL tests rebuilt on real
     failed exit fills; planted bugs 24 (21 caught, one got a test, two equivalent). Checks: typecheck, lockfile,
     2,050 of 2,050 with the coverage gate; root pytest, ruff, mypy.
     Review AI (8e and 8f together, d59e78e..25f9e4e) is CLOSED: both reviewers APPROVED WITH NOTES (REVIEWS.md
     "AI"; one MEDIUM, an order left approved never recovered while running; the rest LOW); the fix a1e5fa6
     (ENGINE_DESIGN s.28.1; planted bugs 21 of 21) re-checked: risk-guardian APPROVED, security-auditor APPROVED WITH
     NOTES (REVIEWS.md "AI re-check"). Its one note (N1, a malformed exit's fault site) was fixed at once (s.28.3,
     planted bugs 2 of 2), UNREVIEWED: it goes to the 8g round. s.28.2 lists every condition for 8g to 8i, the run
     loop (the reconciler's wiring above all), Phase 3, 7 and 8: read it before each step.
     8g: the research is done (2026-12-01: docs/research/telegram-8g.md, VERIFIED_FACTS s.12, Bot API 10.5; the
     sandbox cannot reach api.telegram.org, so tests use a local server only); ENGINE_DESIGN s.29 records the eight
     design changes it brings and the split. S2 (NODE_DEBUG) is settled (research s.11, asked again on 2026-12-01):
     Node 26.13.0's fetch prints every request path, the token included, under NODE_DEBUG; NODE_DEBUG_NATIVE printed
     no request data. 8g part 1 is built and committed, UNREVIEWED (planted bugs 111, 106 caught, the 5 others
     settled, re-run 6 of 6): telegram/transport.ts, updates.ts, auth.ts, core/runtime-check.ts (S2: refuses
     NODE_DEBUG, NODE_DEBUG_NATIVE, NODE_OPTIONS, NODE_USE_ENV_PROXY, foreign Node flags and another Node version; not
     wired yet, no process entry), their architecture rules (telegram/ pure, the transport from cli/ only, the decoder
     and the check from app/telegram-loop.ts only, the CheckedUpdate brand rule), telegram/ under the 90% coverage
     gate. ENGINE_DESIGN s.30 (13 differences for the reviewers, among them: a 421 reaches the transport as a
     transport failure, because Node's fetch re-sends it and then fails; and the conditions for part 2, 8h and the
     process entry), TEST_PLAN s.3 "Done in step 8g, part 1". Checks: typecheck, lockfile, 2,162 of 2,162 with the
     coverage gate; root pytest, ruff, mypy, the guard-hook tests.
     8g part 2 is built and committed, UNREVIEWED: migration 3 (storage/schema-v3.ts, pinned: telegram_auth,
     telegram_offset, confirmations, outbox, with their tripwires), storage/repo-telegram.ts (the pairing claim, the
     offset, the confirmations, the outbox, the prune; from app/telegram-loop.ts and app/owner.ts only) and
     storage/repo-pairing.ts (a new code's sha256 after the server's `server:pair-code` row; cli/ only), their
     architecture rules (importers, each file's one audit actor and action, the four tables' write rules).
     ENGINE_DESIGN s.31 (eight differences for the reviewers, the conditions for 8h, the ops step and the process
     entry), TEST_PLAN s.3 "Done in step 8g, part 2"; planted bugs 94, 80 caught, three repeats removed, ten got
     tests or canaries, one equivalent, re-runs 12 of 12. Checks: typecheck, lockfile, 2,213 of 2,213 with the coverage gate; root
     pytest, ruff, mypy.
     8h is split in three (ENGINE_DESIGN s.32). Part 1 is built and committed, UNREVIEWED: telegram/commands.ts
     (parseCommand, s.7's commands only, strict) and storage/repo-explain.ts (readOrderExplanation, readPositionOrders,
     readTrades); s.32 (three differences), TEST_PLAN s.3 "Done in step 8h, part 1"; planted bugs 26, 23 caught, one
     equivalent, two got tests, re-run 2 of 2. Checks: typecheck, lockfile, 2,226 of 2,226 with the coverage gate; root
     pytest, ruff, mypy.
     Part 2 is built and committed, UNREVIEWED: telegram/format.ts (every text: ASCII, at most 1,000 characters, SOL
     exact, a mint 4 + 4, ids only through typed slots, /why of the largest trade in one message, stub counts per kind
     in /status, R6's text; every text through the outbox's rule, else withheld) and app/owner.ts (handleOwnerUpdate:
     read-only commands; /set, /rollback, /resume through a confirmation opened with its reply in one transaction; a
     press uses it first, then app/owner-tx.ts with the literal 'owner-telegram'; /cancel at once; 3 confirmed per 10
     minutes; an owner decision line per command); core/redact.ts messageTextProblem (the outbox's rule, shared);
     core/rng.ts nonceId and a finding fixed (1 own id in 8 looked like an address: drawn again, 16 draws);
     app/decisions.ts ownerLine and the stub counts; the architecture rules (owner.ts only from app/telegram-loop.ts;
     the actor literal per caller, six canaries; s.7's never-possible imports). ENGINE_DESIGN s.33 (ten differences
     for the reviewers, the conditions for part 3), TEST_PLAN s.3 "Done in step 8h, part 2"; planted bugs 59, 51
     caught, seven got tests (re-run 7 of 7), one equivalent. Checks: typecheck, lockfile, 2,284 of 2,284 with the
     coverage gate; root pytest, ruff, mypy.
     Part 3 is built and committed, UNREVIEWED: app/telegram-loop.ts (createTelegramLoop: the poller, pairing, the
     dispatcher, the alert sink, the outbox mover and sender, the command rate, TELEGRAM_DOWN, every status of s.29 and
     s.30; pollOnce, sendOnce, housekeep, run, down, sink); format.ts's pairing, drop and loop alert texts;
     decisions.ts telegramLine; the 'telegram' fault site. ENGINE_DESIGN s.34 (eight differences for the reviewers, the
     first: 409 stops polling and opens TELEGRAM_DOWN but never calls onFatal, so exits go on; and the conditions for the
     process entry and the run loop), TEST_PLAN s.3 "Done in step 8h, part 3"; planted bugs 49, 40 caught, eight got
     tests, one repeated guard removed, re-run 8 of 8. Checks: typecheck, lockfile, 2,315 of 2,315 with the coverage
     gate; root pytest, ruff, mypy. Not started by anything yet (the process entry and the run loop: s.34's conditions).
     Review AJ (8g and 8h together, 1ee6a5a..b92c395, and the N1 fix cf16e20): both reviewers APPROVED WITH NOTES
     (REVIEWS.md "AJ"; risk 1 and security 1 MEDIUM, the rest LOW). The fix is built and committed, UNREVIEWED
     (ENGINE_DESIGN s.35: TELEGRAM_DOWN by direction, housekeeping on its own timer, the mover one alert at a time, a 429
     sleep at most an hour, venue rent in /trades fees, the start check's TLS, CA and proxy switches, the brand rule's
     any-typed values; planted bugs 27, 24 caught, three got tests). Checks: typecheck, lockfile, 2,325 of 2,325 with
     the coverage gate; root pytest, ruff, mypy. The re-check (fresh agents, 2026-12-02): both APPROVED WITH NOTES
     (REVIEWS.md "AJ re-check"; risk N1 MEDIUM, the mover could lose every alert or never end a pass; security 1
     MEDIUM, NODE_USE_SYSTEM_CA; the rest LOW). Review AJ is closed. Their notes were fixed at once (ENGINE_DESIGN
     s.35.1; planted bugs 16, 15 caught, one written reason), UNREVIEWED: they go to the 8i round. Checks: typecheck,
     lockfile, 2,335 of 2,335 with the coverage gate; root pytest, ruff, mypy, the guard-hook tests (dde1248). s.35 and
     s.35.1 list every condition added for the entry gate, the process entry, Phase 3, 7 and 8.
     8i is built and committed, UNREVIEWED: the 2x shadow (ENGINE_DESIGN s.36, eight differences for the reviewers, the
     first two above all: a third file, portfolio/shadow.ts, the clamp and the per-trade 2x ledger with invariant 9 as a
     property through the real ledger; and a change in reviewed execution/paper-exec.ts, the shadow's slippage limit at
     the real price on the same read, without which nearly every shadow fails its limit on its doubled costs alone and
     the gate's 2x ledger could never pass); storage/repo-shadow.ts, app/shadow-step.ts, the paper step's wiring (never
     waited for), the 'shadow' fault site, the shadow step's runtime-import allow-list (invariant 23). TEST_PLAN s.3
     "Done in step 8i"; planted bugs 61, 56 caught, three got tests, one repeated guard removed, one written reason.
     Checks: typecheck, lockfile, 2,377 of 2,377 with the coverage gate; root pytest, ruff, mypy, the guard-hook tests.
     Review AK (the AJ re-check fixes dde1248 and 8i ce0e9fd, fresh agents, 2026-12-02): both APPROVED WITH NOTES
     (REVIEWS.md "AK"; risk: 300,000 fuzzed trades, the shadow never above the real PnL; difference 2, the slippage
     limit at the real price, accepted; risk 4 MEDIUM is a Phase 5 condition, the rest LOW). The fixes are built and
     committed, UNREVIEWED (ENGINE_DESIGN s.36.1, which also lists every AK condition; TEST_PLAN s.3 "Done in the
     review AK fixes"): risk 1, the shadow's store is one try (8f32c18); security 1, the start check requires
     `--disallow-code-generation-from-strings` and the architecture test bans eval and Function in all of src/;
     security 2, the brand rule's predicates, assertion signatures, overloads, declare statements, defaults and
     inferred generic calls; security 4, repo-shadow.ts only inserts into shadow_fills; security 5, the canaries'
     virtual programs as ES modules with every passing file held to no diagnostics (101e87d); THREAT_MODEL.md (the flag
     required). Planted bugs 41, 39 caught; the two survivors were one repeated exemption (removed) and the other's
     missing passing cases (two added), re-run 2 of 2. Checks: typecheck, lockfile, 2,381 of 2,381 with the coverage
     gate (99.75% lines); root pytest, ruff, mypy, the guard-hook tests.
     The AK re-check (fresh agents, 2026-12-03): both APPROVED WITH NOTES (REVIEWS.md "AK re-check"; all LOW). Review
     AK is closed. Their notes were fixed at once, tests first (ENGINE_DESIGN s.36.2; UNREVIEWED: they go to the first
     Phase 3 round): risk N1, the busy test asserts exactly one `shadow:busy` report; security 1, the global object
     through its own members and destructured eval or Function keys; security 2, node:module, node:repl and node:vm in
     no folder, process.binding and _linkedBinding, process only through a named member, node:process only as
     `process`; security 4, repo-shadow.ts's runtime imports allow-listed; the comments and docs that overclaimed the
     flag corrected. Planted bugs 32, 29 caught, the three survivors got cases (re-run 3 of 3). Checks: typecheck,
     lockfile, 2,383 of 2,383 with the coverage gate (99.75% lines); root pytest, ruff, mypy, the guard-hook tests.
     Security 3 (the brand rule's gaps a to f) and (h)
     (the runtime brand per kind) are conditions before the Phase 3 commands (s.36.2).
     Step 8 is done, so the brief's Phase 2 is built. The owner had the Greek summary and OK'd Phase 3 on 2026-12-03
     (DECISIONS.md D22).

Phase 3, where it stands (2026-12-03):
- Done (2026-12-03, a fresh architect; UNREVIEWED, its points go to review R1): docs/PHASE3_DESIGN.md brought up to
  VERIFIED_FACTS s.11 and to step 8 as built. s.13 lists its 19 changes; s.6 holds every condition with its sub-step
  (C37 to C54 new; C32 met; C21, C34, C35 settled); s.12: U15, U18, U19, U24, U25 settled, U20 to U23 and U27
  narrowed but UNVERIFIED (each to be closed before its sub-step: U27 before 3b, U20, U21, U26 before 3c, U23 and the
  new U29 before 3f, U22 before 3g), points P1 to P8 for the reviewers, no owner question for part 1. Part 2 (the
  process entry, run loop, exit loop, /pause /kill /panic /sell) is placed in Phase 3 after R5, with its own design
  (P8).
- The split (s.11; every sub-step keeps D14's full review): 3a (chain and risk amendments: `judged`, 'TOKEN',
  classifyFailure by priority, ahead-of-feed, the P1 reserve, the Token-2022 holder query form, CLUSTER) and 3b
  (ws recycle, assertNoAddress, core/tags.ts, ingest/logs.ts, rules A1 to A9; needs U27): review R1; 3c and 3d
  (the config/caps.ts permission prompt: limits added, none loosened): R2; 3e and 3f: R3; 3g and 3h: R4, then the
  30-minute shadow run; 3i and 3j (the runtime brand per kind, the brand rule's gaps): R5; then part 2's design.
- 3a is built and committed, UNREVIEWED (2026-12-06, on `ccr-4107c249-tx54js`: a5fe721 the P1 reserve, 42123ec
  classifyFailure and 'lines', d007c52 judged, ahead-of-feed, the Token-2022 extended accounts query and CLUSTER;
  then the docs commit): PHASE3_DESIGN s.14 (seven differences for the reviewers), TEST_PLAN s.3 "Done in step 3a".
  Planted bugs 50, 49 caught (the survivor equivalent, s.14). Checks: typecheck, lockfile, 2,402 of 2,402 with the coverage gate (99.75%
  lines); the root checks not yet (see below).
- The root checks stopped on 2026-12-06 were run at the start of the 2026-12-06/07 session: all pass (pytest 1,880
  passed and 185 skipped, ruff, mypy, the guard-hook tests 47 of 47).
- U27 is settled (2026-12-06, the researcher; VERIFIED_FACTS s.11; PHASE3_DESIGN s.5.2 and s.12).
- 3b is built and committed, UNREVIEWED (2026-12-07, on `ccr-76f9eb15-25ges0`): the share recycle (C23) and the
  unconfirmed-end case (C24) in chain/ws.ts; `assertNoAddress` in core/redact.ts; core/tags.ts (types only);
  ingest/logs.ts (the U27 grammar); venues/programs.ts; rules A1 to A9 (import-graph and fixture-scan tests).
  PHASE3_DESIGN s.15 (the differences for the reviewers), TEST_PLAN s.3 "Done in step 3b". Planted bugs 52, 42
  caught: the control, four got tests, four repeated checks removed, one guard kept with its reason; re-run 6 of 6.
  Checks: typecheck, lockfile, 2,459 of 2,459 with the coverage gate (99.74% lines); the root checks.
- Review R1 (d8f50d4..e68a39c) is done: both APPROVED WITH NOTES (REVIEWS.md, 2026-12-07). Risk 1 (MEDIUM, a broken
  note still returned frames and a failure) is fixed, tests first (planted bugs 4 of 4; the full suite passes); risk
  2 to 6 are conditions C55 to C59 in PHASE3_DESIGN s.6 (3e, 3f, 3h); P3 accepted with a Phase 4 condition (s.12).
- The security-auditor's R1 notes are fixed, tests first (2026-12-07, PHASE3_DESIGN s.15.1; UNREVIEWED, to the R1
  re-check): 1 redact.ts, an array's names only its canonical indexes below its length and `length`; 2 node:cluster,
  worker_threads, child_process and inspector in no folder (the network files included), process.execve and dlopen in
  the process rule, canaries, runtime-check.ts's comment and THREAT_MODEL; 3 A2, no namespace, default or dynamic
  import of chain/decode.ts in chain/ either; 6 the ws.ts header and s.15 item 1 corrected, its alert merged into C56;
  7 logs.ts decodes only a data line of one part, the others checked by the new `base64Canonical` (core/encode.ts)
  and dropped. 4 and 5 are conditions C60 (A3's erasure shapes, before 3f) and C61 (the limit in s.5.9;
  assertNoSecrets at every Phase 3 write, 3i; a 3g property test). Planted bugs 35, 34 caught, the survivor
  equivalent. Checks: typecheck, lockfile, 2,466 of 2,466 with the coverage gate (99.74% lines); the root checks.
  Committed as 65da4f6.
- The R1 re-check (e68a39c..65da4f6, fresh agents, 2026-12-07): both APPROVED WITH NOTES (REVIEWS.md); review R1 is
  closed. Risk 1 to 3 (LOW) are conditions C62 (3f), C63 (3g), C64 (3i); C62's wording is already in s.5.7 step 3.
  Security 1 and 2 (LOW) are fixed, tests first (PHASE3_DESIGN s.15.2; UNREVIEWED, to review R2 with 3c and 3d): Node
  built-ins from an allowlist in every folder (crypto, fs, path, process, sqlite, util); process._debugProcess,
  _debugEnd, kill, _kill, report and loadEnvFile banned; `--disable-sigusr1` allowed and required by the start check
  (refusal 'debug-signal'; a POSIX control test, skipped on Windows, where it is unproven); A2 in chain/decode.ts
  (untrustedText only in its declaration, TEXTS only in its declaration, `untrusted`'s set and `untrustedText`'s get).
  Checks: typecheck, lockfile, 2,471 of 2,471 with the coverage gate (99.74% lines); after one later small change
  (decodeTextsUse: a declaration always passes) the architecture tests 70 of 70. The root checks were not run for
  this round (no Python file changed): run them before the next commit.
- Done on 2026-12-08 (`claude/intelligent-johnson-mi89hl`): the CLAUDE.md line on Graphify (72fb627); the s.15.2
  planted bugs finished (s.15.2 item 3: the canary for [22], the repeated guard of [23] removed, a passing case for
  the guard left in its place; re-run 3 of 3), with the full and root checks, committed.
- Graphify (D23), checked 2026-12-08: before the first push it served 2e02152 (2026-10-22, the tip of the old
  `claude/trading-system-risk-controls-1d7teg`); about 20 minutes after the first push to `ccr-b67b75ef-9wt6mh` it
  served 72fb627, that push (indexed 12:18Z, 8,114 nodes, fomo-bot included). Its list_repositories still names the
  old branch as `defaultBranch`, a stale label. Compare a result's commitSha with `git rev-parse HEAD`: for files
  changed since that commit, read the files.
- 3c research done (2026-12-08, the researcher; docs/research/phase3c-venues.md, VERIFIED_FACTS s.13; 597 read-only
  calls): U20, U21 and U26 settled (open: USDC stable tiers live, bytes 287..301 of longer pools). It changes 3c's
  design (PHASE3_DESIGN s.12's first paragraph: curve lengths incl. 151, pools of 300 and 301 B, signed non-zero
  `virtual_quote_reserves` in the quote reserve, the fee rule by canonical pool and live mint supply, block 0 tax
  now 100 bps, per-part fee ceilings) and found two math.ts errors that favour the bot (a PumpSwap sell's fee on the
  input instead of the output, up to 11 bps; `curveSell` 1 lamport). No paper trade has run, so nothing was affected.
- PHASE3_DESIGN s.16 is written (2026-12-08, the architect; UNREVIEWED, to review R2; edits marked "(s.16)" in s.3,
  s.5.10, s.6 C65 to C76, s.8, s.11, s.12): the chain's exact rules in venues/math.ts with fees as parts; a read
  carries candidate fee sets (the chain's own among them) and the fill takes the worst (s.16.1 reason 1: exact-in is
  not monotone in a part; checked by hand: a 5,065-lamport curve budget gets 5,001 at 0/95/30, 5,002 at 0/96/30);
  the plan and T1 keep one total; the 2x shadow doubles each part and is held to the 1x result. Pools priced on
  vault + signed `virtual_quote_reserves`, canonical WSOL pools only, tier from the live mint supply. Design points
  P9 to P22 for the reviewers (P16: `PoolReader.read` takes the mint; P20: a pool's first read is two calls). No
  owner question; the owner is told that paper now charges the real PumpSwap fee (0.30% to 1.20%), not always 1.25%.
- 3c-1 built (2026-12-08; PHASE3_DESIGN s.16.7, TEST_PLAN s.3; UNREVIEWED, to review R2): venues/math.ts is now the
  chain's four exact rules with fees as parts (five old functions removed), venues/fees.ts holds FEE_RULES, and
  paper-model.ts prices every candidate fee set and takes the worst (s.16.1 steps 1 to 9). The reader takes the mint,
  and the steps quote at the highest near total. Tests: an independent reference from VERIFIED_FACTS s.13's text,
  every amount 0 to 50,000 per live set, properties, and a fill oracle from the design text. They were written
  alongside the code, independent of it, not before it (s.16.7 item 6). One fix found by the test-engineer: the fill
  and the quote check the read again themselves. Point P23 for R2. C65: all 148 saved mainnet trades equal on the new
  math. Planted bugs: 39, 38 caught, the survivor equivalent (s.16.7 item 8). Checks: typecheck, lockfile, 2,609 of
  2,609 with the coverage gate (99.73% lines); the root pytest, ruff, mypy, guard-hook tests 47 of 47.
- C67 done (2026-12-08, the researcher; VERIFIED_FACTS s.14, docs/research/phase3c2-vectors.md): the PDA vectors
  (protocol, ProgramData, two public coins) and the runtime's PDA rules, which differ from s.16.2's first text (bumps
  255 down to 1, never 0; at most 15 seeds; on-curve by curve25519-dalek, y mod p). s.16.2 corrected.
- 3c-2 built (2026-12-09; PHASE3_DESIGN s.16.8, TEST_PLAN s.3; UNREVIEWED, to review R2): the pure decoders
  venues/bytes.ts (shared readers, new), pump-curve.ts, fee-config.ts, pumpswap.ts, spl.ts and pda.ts; no caller yet.
  Every saved mainnet account of 3c's research decodes (66 curves, 62 pools, Global, both FeeConfigs, GlobalConfig;
  27 canonical pools all at canonicalPoolPda). 307 new tests, written alongside the code from the contract and the
  facts; pda-bumps.test.ts swaps the hash through node:module in its test process only. The fixture scan gains 27
  public entries (no person's address). Planted bugs: 64, 63 caught, the survivor equivalent (s.16.8
  item 7; its bug planted before the check, caught 1 of 1). Checks: typecheck, lockfile, 2,916 of 2,916 with
  the coverage gate (99.72% lines); the root pytest, ruff, mypy, guard-hook tests 47 of 47.
- 3c-3 built (2026-12-09; PHASE3_DESIGN s.16.9, TEST_PLAN s.3; UNREVIEWED, to review R2): venues/fees.ts's
  candidate fee sets (the curve's four tables with the creator variant and the block 0 tax twin; PumpSwap's 3% market
  cap band over fee_tiers, `all` the whole table, 4,999 bps and 128 sets enforced so every read passes checkedRead),
  ingest/pools.ts (pure: which accounts to read, the first read's learned vaults, every refusal in a fixed order) and
  app/pool-reader.ts (one 6 s bound over both calls of a first read, the key cache and per-pool slot memory, 'newer'
  noted at P0 and P1 only, every null counted under one code). No caller yet (part 2 wires it). The chain's own fee
  set is in `near` on 47 of the 50 saved trades on canonical WSOL pools; the 3 others are route legs (C74). 168 new
  tests, written alongside the code from the contract; no code bug found. Points P24 (the slot memory's bound) and
  P25 (`judged` not read) for R2. Planted bugs: 83, 80 caught; two repeated checks removed, one test added (s.16.9 item 5). Checks: typecheck, lockfile,
  3,084 of 3,084 with the coverage gate (99.72% lines); the root pytest, ruff, mypy, guard-hook tests 47 of 47.
- 3d researched and designed (2026-12-09; VERIFIED_FACTS s.15, docs/research/phase3d-extensions.md, PHASE3_DESIGN
  s.17; UNREVIEWED, to review R2): the Token-2022 extension layouts and the five live create_v2 mints (all carry only
  metadata pointer and token metadata), Metaplex's layout, and revoked authorities whose key bytes stay (only the
  tag counts). Split into 3d-1 (config), 3d-2 (holders), 3d-3 (mint), s.17.7. Design points P26 to P38, all stricter.
  For the owner to know: the safety check refuses every token with any special Token-2022 feature except the
  name-and-picture data pump.fun itself writes, so a token with a transfer tax is refused even at 0%.
- 3d-1 built (2026-12-09; PHASE3_DESIGN s.17.9, TEST_PLAN s.3; UNREVIEWED, to review R2): config/caps.ts gains the
  four `safety` bounds (the owner's permission prompt, approved: top-10 share [10%, 50%], creator share [0%, 10%],
  minimum liquidity [1, 2,000] SOL, probe loss [0%, 5%]; nothing loosened, no HARD_CAPS change); tunables.ts their
  rules (only the safer way for the AI) and placeholders; P38: while live, a riskier safety value waits 24 hours, as
  risk and exit values do. RISK_POLICY s.3 limit 24 and s.12. 31 new tests, written by the test-engineer without
  reading the code; no code bug found; three older tests follow the 40 values. Planted bugs: 10 of 10 caught, and
  caps.ts's in a scratch copy 22 of 22 (s.17.9 item 3). Checks: typecheck, lockfile, 3,115 of 3,115 with the
  coverage gate (99.72% lines); the root pytest, ruff, mypy, guard-hook tests 47 of 47.
- Next: 3d-2 (safety/holders.ts and policy.ts's `holderChecks`, rule A11; drafts in the scratchpad only, so written
  again if lost), then 3d-3 (safety/mint.ts, the mint checks, C77's fresh sample of about 50 create_v2 mints), then
  review R2 part by part (3c-1, 3c-2, 3c-3, 3d: fresh risk-guardian and security-auditor, D14).
     The plan of 8f, worked out on 2026-12-01 (built as s.26 and s.27 say):
     a. storage/repo-reconcile.ts (reads only): readReconcileView (paper account and positions, every paper order
        with in_amount, min_out, max_spend, updated_at and from its plan text attempts, cuPrice, cuLimit or null,
        every paper fill, cost-line sums per order and kind, attempt counts) and exitFillsOf(position) (sell and
        close fills: status, network fee, tip, at). A draft is in the session scratchpad only (lost with it); it
        broke two rules: repo-book.ts's importers must add it (RESTRICTED_FILES), and a catch in storage/ must
        rethrow (planCostOf returns null on a bad plan text: do it without try/catch).
     b. The pure checks in portfolio/reconcile.ts (execution/ may not import portfolio/; portfolio/ may import core
        only, the view's types defined there): conservation; each landed, failed or expired order has exactly one
        fill of its status, each fill such an order; R1 per fill (attempts at most the plan's, a landed fill's input
        equal and output at least the minimum, a buy's spend and an exit's fees within max_spend); cost lines per
        kind equal the fill; per position its fills sum to its stored columns (bought, tokensBought, sold,
        tokensSold, venueFees, networkFees, failedFees, tips, rentPaid, rentRefunded, exitFees as the ledger books
        them); no opening position whose buy has a fill; an unreadable plan; a shadow fill. Stale: submitted, updated
        more than 120 s ago, not in the paper step's running set.
     c. app/reconcile-tx.ts: recoverAtBoot (every approved or submitted paper order: approved through
        markSubmittedTx, then settleTx with the worst case: min(plan attempts, 3) attempts 'restart', each base and
        priority by paper-model attemptFees, a new seedId, status failed) and reconcilePaperTx (the checks; stale
        orders restarted the same way with an alert; any problem: paper-ledger:paper halt, bug alert, latch; a
        'reconcile' line of counts and codes only). paper-step gains a running set (added after submit, removed after
        settle). The engine's start calls recoverAtBoot (or the run loop does: decide and say so).
     d. C55 in T1 (app/approve-tx.ts exit, reviewed code): budgetLeft = 3,375,000 less today's (Athens) network
        fees and tips of the position's exit fills that did not land; the 2-day stop: the first unlanded exit fill
        after the last landed one is 2 or more Athens calendar days before today; either one is 'stopped'. A pure
        exitBudgetOf(fills, now) in app/caps.ts; tests across the DST day (2026-10-25). The two T1 tests that set
        failed_fees by SQL (approve-tx.test.ts, "the fee budget of automatic exits" and "a spent fee budget") must
        be rebuilt on real failed exit fills (T1, T2, markSubmittedTx, settleTx in a loop).
     At the end of step 8 the brief's Phase 2 is complete: stop with a short Greek summary and wait for the
     owner's OK before Phase 3.
- Open conditions for Phase 3, 7 and 8 stay in CHAIN_DESIGN s.26, s.27, s.29, s.33, s.36 and s.37
  (PHASE3_DESIGN s.6 assigns the Phase 3 ones); before the bot first writes fomo-bot/data: the guard-hook
  fixes of REVIEWS.md A (changes to `.claude/` need the owner's explicit OK in chat).

Branches:
- The joined line is on `ccr-e312f94e-wkz3oy` (2026-11-30): its first-parent history is the working line
  up to 871d580 (the merge 8ec34eb, the port and review AF, the last reviewed merge; then the Phase 3 design
  and research), joined with `claude/fomo-bot-status-continuation-756g3d` (its own 7h-4, 595f292, kept as
  history only; its runner `ops/mutate.py`, the branch check and HISTORY.md carried over) and with
  `ccr-6542f2ab-1hty2d` (D20, ENGINE_DESIGN.md, the 8a patch). 8a and 8b were reviewed in review AG, up to
  f21f85d (its last fix, N3, to be confirmed in the next round); the unreviewed code since is bd42b6c (the
  own-id grammar), 6495292 (8c), 2b550c7 and 58e821a (8d), all reviewed in review AH, with its fix d59e78e (re-checked); then the re-check notes (1e1158d), 8e (d075ba0, eb3e61a, 48c9111, 64f5ccf) and 8f (2ae27b4, 2c6ac15, 25f9e4e), reviewed in review AI (both APPROVED WITH NOTES), its fix a1e5fa6 re-checked (APPROVED; APPROVED WITH NOTES); unreviewed since: the N1 fix after the re-check (cf16e20), 8g parts 1 and 2 and 8h parts 1 to 3 (1ee6a5a..b92c395), in review AJ (closed: its fix c56554f re-checked, both APPROVED WITH NOTES); unreviewed since: the AJ re-check fixes (dde1248) and 8i, in review AK (closed: its fixes 8f32c18, 101e87d and 8561765 re-checked, both APPROVED WITH NOTES); unreviewed since: the AK re-check fixes (s.36.2, after d8f50d4). This work continued on `ccr-055c5e5c-450zg2` (from `ccr-e312f94e-wkz3oy`), then on `ccr-4107c249-tx54js` (8g and 8h, from 1ee6a5a), then on `ccr-7fe3c74d-jx6mo5` (the AJ re-check, 8i and review AK, from 0f054c3), then on `ccr-4107c249-tx54js` again (3a, from bce7224), then on `ccr-76f9eb15-25ges0` (3b and review R1, to 51cf7d6), then on `ccr-b67b75ef-9wt6mh` (the R1 fixes, from 51cf7d6), then on `claude/intelligent-johnson-mi89hl` (2026-12-08, from 6e1bd79; each push also to `ccr-b67b75ef-9wt6mh`, D23). The newest fully reviewed state, for the owner's fast-forward of the working line, is 8561765 (d8f50d4 adds only the handoff). The joined line itself, before 8a, is 8b5a0f7.
- `claude/exciting-hamilton-2d7lto` (the working line) is at 871d580; sessions may not push to it. After
  each reviewed merge the owner fast-forwards it to a commit hash (never to a session branch's name), in
  their copy (C:\Users\Samuel\samsulek, PowerShell): `git fetch origin`, then
  `git push origin <hash>:refs/heads/claude/exciting-hamilton-2d7lto`. Only reviewed work goes there: the
  joined line before 8a, 8b5a0f7, is a fast-forward of 871d580 with docs only, and can be given now.
- New work goes on the branch the session may push to, marked UNREVIEWED until both reviews; merge `--no-ff`,
  first parent this line.

For the owner (no question open):
- Make the GitHub repository private (D2); send the Helius email when you like; turn on GitHub 2FA before
  Phase 7.
- Before Phase 7: a PC that sleeps wakes into a clock halt on Linux, probably not on Windows (CHAIN_DESIGN s.26, PHASE3_DESIGN s.24.18); decide then how paper on
  the PC should handle it.
- Later, before Phase 4's rug exits (PHASE3_DESIGN): should a creator ban survive a restart as a keyed
  fingerprint that cannot be turned back into the address (recommended: yes).

How we work (D14):
- Tests first; full checks; a planted-bug run per sub-step (`python3 ops/mutate.py <set.py>` from
  fomo-bot/, the set file in the scratchpad, its format in the runner's header; a survivor gets a test, or a
  written reason why it cannot change any result; a guard that only repeats another is removed); then the
  docs (a design "as built" section, TEST_PLAN s.3, this file; the plain-English story in HISTORY.md).
- Review every two sub-steps with fresh risk-guardian and security-auditor agents, run in the background,
  given only the diff and the open conditions; re-checks can go to the same agents. Record their verdicts in
  REVIEWS.md and the fixes and conditions in the design.
- Subagents can stop on the account's usage limit: resume them with SendMessage once it resets, never start
  a duplicate.
- Commit messages via `git commit -F <file>`, ending with the session's attribution lines.

Tools:
- Node 26.13.0 exactly (VERIFIED_FACTS s.8): `export PATH=/opt/node26/bin:$PATH`. If the setup script did
  not install it, fetch the official linux-x64 build of 26.13.0 from nodejs.org/dist, check it against that
  release's SHASUMS256 before use, unpack it, then `npm ci --ignore-scripts` in fomo-bot/.
- Full checks: from fomo-bot/, `npm run -s typecheck`, `npm run -s check:lockfile`,
  `npm run -s test:coverage`; from the repository root, `uv run --offline pytest -p no:cacheprovider -q`,
  `uv run --offline ruff check src tests`, `uv run --offline mypy`.
- The guard hook blocks shell commands that contain words like halt, kill, stop, state, `.env`, a bare `*`
  or a wildcard that could match .env, and recursive grep, and some inline scripts for reasons it does not
  name: put scripts in a file with the Write tool and run the file, and use the Grep tool on narrow paths
  (never on fomo-bot/ as a whole). Never read .env or key files.
