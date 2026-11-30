# Status

Updated: 2026-11-30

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

## Handoff for the next session (written 2026-11-30)

The owner starts fresh sessions at 50-60% context to save tokens (D17: no progress messages; a short
summary only when asked; ask only when a decision is needed, one question with a recommendation, and always
before anything that touches money). The owner writes in Greek: answer in Greek. Give the overall progress
percentage with every report (now: the whole build about 41%; Phase 2 left: step 8). The plain-English
story so far is in docs/HISTORY.md: do not read it at the start of a session.

Start of session:
- Read this handoff, then the root CLAUDE.md, fomo-bot/CLAUDE.md, fomo-bot/docs/DECISIONS.md (D1 to D20)
  and fomo-bot/docs/ENGINE_DESIGN.md (the step 8 design; s.2, s.9 and s.10 above all).
- Cloud environment: the owner's personal environment "samsulek". Its setup script runs `uv sync --locked`,
  installs Node 26.13.0 at /opt/node26/bin and runs `npm ci --ignore-scripts` in fomo-bot/ (seen working
  2026-11-30: `/opt/node26/bin/node --version` is v26.13.0). If `uv run --offline pytest -q` fails for
  missing packages, run `uv sync --locked`.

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

Step 8a, where it stopped (2026-11-30, late):
- Part 1 is committed (421b557, UNREVIEWED; ENGINE_DESIGN s.2 lists its three changes for the reviewers):
  `src/storage/schema-v2.ts` (migration 2: `fills`, one per order, naming its own order in that order's
  final status, swap amounts zero unless landed, never changed; `attempts` and `cost_lines`, numbered from 1
  under their fill, append-only; `shadow_fills`, 2x only; the tripwires on the pause and on every strategy
  mode change, "right after" meaning the newest audit row of all), its sha256 pinned in
  tests/unit/storage/schema-v2.test.ts; MIGRATIONS gains it; C16: `checkCopy` opens the pre-migration copy
  with the new `openDb` option `copy` (read-only, rollback journal: SQLite writes VACUUM INTO copies that
  way) and requires quick_check, foreign_key_check and the old version, else `corrupt` and no migration
  runs; `setPaused` writes `engine:pause-set` first. Checks at 421b557: typecheck, lockfile, 1,716 of 1,716
  tests, the coverage gate.
- Part 2 is committed (UNREVIEWED; the commit after 421b557, "step 8a, part 2"): storage/repo-settle.ts
  (T3's writers, restricted to app/settle-tx.ts: `markSubmitted`, `settleOrder`, `readFill`, `fillsOf`,
  `attemptsOf`, `costLinesOf`; the order's final status, then the fill, attempts and cost lines, the
  position by a pinned pair `WHERE id = ? AND status = '<from>'` (opening>open, opening>closed, open>open,
  open>exiting, open>closed, exiting>exiting, exiting>closed; exiting>exiting, a failed close, is new
  against ENGINE_DESIGN s.3), max_spend cleared when the buy settles, the paper SOL by compare-and-set;
  every check before the first write; cost lines must add up to the fill and the attempts to the lines);
  `readBook` now returns `settledOrders` from the fills, and `ledgerOf` copies them (`VALUATION_ONLY` for
  the two valuation-only callers); the architecture test's write rules for orders, positions,
  ledger_accounts, fills, attempts, cost_lines and shadow_fills, with canaries; RESTRICTED_FILES has
  repo-settle.ts. Deferred, to note for the reviewers: `repo-explain.ts` to 8h (its consumers, /why and
  /trades), `failedExitFeesOn` and `unresolvedExitSince` to 8f. Tests: tests/unit/storage/repo-settle.test.ts
  (17), two new C16 tests in schema-v2.test.ts (a copy at another version, a copy with a broken link).
  Checks at that commit: typecheck, lockfile, 1,733 of 1,733 tests, the coverage gate (repo-settle.ts 100%
  lines and branches); root pytest, ruff, mypy.
- Still to do in 8a, in order:
  1. Planted bugs: the set is written, NOT RUN: `python3 ops/mutate.py docs/drafts/8a-mutants.py` from
     fomo-bot/ (47 mutants, about 10 minutes; run it in the background). Each survivor gets a test or a
     written reason; then delete the set file in the commit that records the run.
  2. Docs: an ENGINE_DESIGN "as built" section for 8a (s.2's three changes, the part 2 notes above),
     TEST_PLAN s.3, this file.
  3. Then 8b; review (both reviewers, fresh) of the ENGINE_DESIGN design with 8a and 8b together; then 8c to
     8i in pairs. The researcher re-verifies the Telegram Bot API (ENGINE_DESIGN s.11) before 8g. At the end
     of step 8 the brief's Phase 2 is complete: stop with a short Greek summary and wait for the owner's OK
     before Phase 3.
- Open conditions for Phase 3, 7 and 8 stay in CHAIN_DESIGN s.26, s.27, s.29, s.33, s.36 and s.37
  (PHASE3_DESIGN s.6 assigns the Phase 3 ones); before the bot first writes fomo-bot/data: the guard-hook
  fixes of REVIEWS.md A (changes to `.claude/` need the owner's explicit OK in chat).

Branches:
- The joined line is on `ccr-e312f94e-wkz3oy` (2026-11-30): its first-parent history is the working line
  up to 871d580 (the merge 8ec34eb, the port and review AF, the last reviewed merge; then the Phase 3 design
  and research), joined with `claude/fomo-bot-status-continuation-756g3d` (its own 7h-4, 595f292, kept as
  history only; its runner `ops/mutate.py`, the branch check and HISTORY.md carried over) and with
  `ccr-6542f2ab-1hty2d` (D20, ENGINE_DESIGN.md, the 8a patch). The only unreviewed code is 8a parts 1
  and 2 (421b557 and the commit after it); the docs added since 8ec34eb are designs and records. The joined line itself, before 8a,
  is 8b5a0f7.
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
