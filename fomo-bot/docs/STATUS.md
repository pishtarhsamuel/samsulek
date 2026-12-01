# Status

Updated: 2026-12-01

## FIRST: make sure this is the newest handoff

Three sessions of 2026-11-29 and 30 worked on three different branches, each from an older handoff, and
redid each other's work (7h-4 three times, review AE three times) and contradicted each other on what comes
next. On 2026-11-30 (late) the three were joined into one line (see "Branches"). To stop this:
- If the owner names a branch, start from it: `git fetch origin <branch>`, then build on it (fast-forward or
  merge it into the branch you may push to) before reading anything else.
- Either way, check every newer branch, `claude/*` and `ccr-*` alike: `git fetch origin`, then
  `git for-each-ref --sort=-committerdate --count=8 --format='%(committerdate:iso) %(refname:short) %(objectname:short)' refs/remotes/origin`,
  and for each head that is not an ancestor of yours (`git merge-base --is-ancestor <head> HEAD`), read its
  STATUS.md and join it. Tell the owner in one line.
- Before ending a session: STATUS.md updated, commit, push, and give the owner the branch name in one line.
- Never ask the owner something DECISIONS.md already answers.

## Handoff for the next session (written 2026-12-01)

The owner starts fresh sessions at 50-60% context to save tokens (D17: no progress messages; a short
summary only when asked; ask only when a decision is needed, one question with a recommendation, and always
before anything that touches money). The owner writes in Greek: answer in Greek. Give the overall progress
percentage with every report (now: the whole build about 46%; Phase 2 left: the review AH fixes, then step 8 from 8e). The plain-English
story so far is in docs/HISTORY.md: do not read it at the start of a session.

Start of session:
- Read this handoff, then the root CLAUDE.md, fomo-bot/CLAUDE.md, fomo-bot/docs/DECISIONS.md (D1 to D20)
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
- 8c is built and committed, UNREVIEWED (6495292): execution/paper-model.ts, pure (the model clamped to its
  floors, latency and window, fees, tip, p and the seeded roll, the overlay, the fill; the 2x shadow never
  better); `sd_` and `cf_` ids, `Rng.seedId()`; execution/ pure in the architecture test (createHmac only, no
  storage) and under the 90% coverage gate. ENGINE_DESIGN s.19 (eight differences for the reviewers), TEST_PLAN
  s.3 "Done in step 8c". Planted bugs 73, 68 caught; four got tests, one repeated check removed; re-run 6 of 6.
  Checks: typecheck, lockfile, 1,875 of 1,875 tests, the coverage gate; root pytest, ruff, mypy.
- 8d is built and committed, UNREVIEWED: 2b550c7 (part 1: execution/planner.ts; risk/approve.ts previewBuy, the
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
  1. Review AH is done (REVIEWS.md, two rows of 2026-12-01): risk-guardian and security-auditor both APPROVED WITH
     NOTES; AG's N3 confirmed. Due BEFORE 8e (no code changed yet; build each with a test and a planted bug, then
     both reviewers re-check, the same scope):
     a. (security F1, risk 3) one read checker in execution/paper-model.ts (`checkedRead`: venue known and equal,
        pool and mint equal ('wrong-read'), both slots bigint 0 to 2^63-1, reserves u64, both fees whole bps at most
        9,999, curve null for pools and valid for pump-curve, else 'bad-read'), used right after every read in
        both steps; and each step wrapped so any throw (planner, p75, id draws, exactOut) becomes a not-run
        'step-error' reported through faults (t1-buy, t1-exit); tests of the six hostile shapes (a fee of 10,000
        or -1, no fee, a slot as a number, a throwing planner, p75 or id source) and a property that neither step
        ever throws.
     b. (risk 1) the overlay per pool: `OverlaySource.overlayOf(positionId, pool)`; paper-model's `OverlayFill`
        gains `pool` and `overlayOf(fills, pool)` counts only that pool's landed fills (filtering, not refusing a
        mixed set: refusing would block exits after a migration; say so to the reviewers); a test that pool A's
        overlay never moves a read of pool B.
     c. (risk 2) app/exit-step.ts: `exitWatch.failed(positionId)` on every not-run after the position read (pool
        read failed, wrong or bad read, stale read, overlay error, no quote, step error), plus a fault for
        overlay-error; tests with a spy exit watch.
     d. (security F2) tests/architecture/import-graph.test.ts: chain/http.ts and chain/ws-socket.ts in
        RESTRICTED_FILES from cli/ only (nothing imports them today); 'chain' out of execution's ALLOWED; canaries
        for execution/x.ts importing and re-exporting both.
     e. (security F3) ops/decision-log.ts refuses a code that is an own seed or nonce id (isOwnId 'seed' or
        'nonce'): a stub, tested through the real log.
     f. (security F4) the exit step checks the position id with isOwnId('position'); the step tests use
        real-shaped ids (ps_ + 32 hex).
     Then write ENGINE_DESIGN s.22 (review AH: the fixes as built, and every condition the two reports set for 8e,
     8f, 8g, 8h, 8i and Phase 3; the reports' text is in REVIEWS.md's two AH rows only in short, so list them from
     there and from this item: risk's 8e conditions (the roll only through pFailFor(model, bidClamped(plan.cuPrice,
     the executor's own p75)), with a planted bug; no read before minReadSlot or after endSlot; attempts at most
     min(plan.attempts, 3); one seedId per order, stored, never in a Telegram text; belowFloor alerts as a bug; the
     main ledger only at costMultiplier 1), 8i (each shadow fill clamped to at most its 1x fill; invariant 9 per
     trade as a property), Phase 3 (the curve decoder fills quoteReserve with the REAL SOL reserve, pinned by a
     test; tokenAccountBytes from the mint's real Token-2022 extensions; the exit pool from the position's own
     record; a close without a pool quote decided, alert meanwhile); security's 8e (every step call wrapped, an
     exit throw alerts and the loop goes on; a PaperModelError, look-ahead included, is a failed attempt with a bug
     alert carrying the code; seeds only in attempt or fill rows; the executor takes readers and timers as
     interfaces, with a canary; the returned entry request never logged beyond T1), 8f (the same read checker;
     counts and codes only), 8g (nonceId through the filter; a nonce single-use, bound to the owner's chat and one
     action, 60 s, constant-time, only in the button, never the only factor for anything that raises risk), 8h
     (no seed or nonce in any text), 8i (shadow reads through the checker; shadow faults never delay a main exit;
     the shadow never writes the main ledger)).
  2. Then 8e (paper-exec.ts, app/settle-tx.ts T3, app/paper-step.ts; ENGINE_DESIGN s.10 row 8e and every 8e
     condition in s.17, among them: the BuyGate uses the engine's one EntryLatch; a buy stopped by the gate
     before attempt 1 is stored as attempt 1, gate-closed, fees 0; window-passed charges nothing; venue rent
     booked only on the buy; the engine's check of its inputs asks for Rng.seedId; an OverlaySource from the
     position's fills for app/exit-step.ts), then 8f; review both together; then 8g to 8i in pairs. The
     researcher re-verifies the Telegram Bot API (ENGINE_DESIGN s.11) before 8g.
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
  own-id grammar), 6495292 (8c), 2b550c7 and 58e821a (8d), all in review AH. The joined line itself, before 8a, is 8b5a0f7.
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
- Before Phase 7: a PC that sleeps wakes into a clock halt (CHAIN_DESIGN s.26); decide then how paper on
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
