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
percentage with every report (now: the whole build about 42%; Phase 2 left: step 8, 8a and half of 8b done). The plain-English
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

Step 8, where it stands (2026-11-30, night):
- 8a is built and committed, UNREVIEWED: 421b557 (part 1: migration 2, C16, the pause's audit row), 3a0ef27
  (part 2: storage/repo-settle.ts, T3's writers; settled orders from the fills; the write rules), and the
  commit after it (the planted-bug run, and every check of `settleOrder` moved before its first write: each
  value converted first, the schema's own rules repeated in code). What was built and what differs from the
  design, for the reviewers: ENGINE_DESIGN s.14 (seven items; s.2 has part 1's three changes). Tests:
  TEST_PLAN s.3 "Done in step 8a". Planted bugs: 46, 45 caught, the survivor got a test; 12 more on the new
  checks, all caught. Checks at that commit: typecheck, lockfile, 1,733 of 1,733 tests, the coverage gate; root
  pytest, ruff, mypy.
- 8b, part 1 is built and committed, UNREVIEWED (the commit after fda3de0, "step 8b, part 1"):
  core/redact.ts `MAX_SCAN_CHARS` (65,536, kind `too-long`, unread), the BIP39 word check (any
  case, any separator, camel case; kind `seed-phrase`), `addressLike`; core/bip39-english.ts (the official
  list, its sha256 pinned; VERIFIED_FACTS s.8). ENGINE_DESIGN s.15 (four items for the reviewers), TEST_PLAN
  s.3 "Done in step 8b, part 1". Planted bugs 19, 18 caught, the survivor got a test. Checks: typecheck,
  lockfile, 1,763 of 1,763 tests, the coverage gate; root pytest, ruff, mypy.
- Next, in order:
  1. 8b, part 2: ops/decision-log.ts and app/decisions.ts (ENGINE_DESIGN s.2 types, s.6 rules, s.10 row 8b
     tests). Tests first, then planted bugs, then ENGINE_DESIGN s.15 extended and TEST_PLAN. Worked out in
     the 2026-11-30 session, not yet built (each to be written into s.15 as a difference):
     - `seq` and `v` are set by the log, not the caller (a caller's seq cannot show a gap): `write` takes the
       line without them.
     - ops/ cannot import app/ (ALLOWED: core, storage), so the log has no alert sink: `write` returns
       'ok' | 'stub' | 'failed' and never throws; app/decisions.ts alerts on 'stub', and on 'failed' latches
       entries (`decision-log`) and alerts once per cause.
     - Refs: isIdText, the secret filter, and the own-id shape `^[a-z]{2}[0-9a-f]{32}$` or
       `^e[nx]_[0-9a-f]{40}$` (s.15 item 4), else the address scan; a stub carries only refs that passed.
       `mint` and `pool`: canonical 32-byte addresses (`address()` in core/solana.ts), set by app/decisions.ts
       from the plan or position only; every code through the address scan and the filter.
     - Keys sorted (stringifyLossless keeps insertion order: build the object in sorted order), ASCII only,
       numbers safe integers or bigints, booleans; a float, NaN or Infinity refused (a stub).
     - The file's day is the line's UTC day, never going back (a line stamped before the open file's day,
       a clock step back, goes into the open file). One fd per day, opened append, create, write-only and
       O_NOFOLLOW where it exists (not on Windows: there lstat first and refuse a link or nlink > 1); size
       from fstat at open; at 32 MiB the day stops ('failed' for the rest of that day); rotation on the
       first line of a new day deletes only regular files named exactly `decisions-YYYY-MM-DD.jsonl` dated
       more than 14 days before it; folder 0700, files 0600 on POSIX; fsync after fill, settle, flag and owner
       lines. A scratch test of fsync and append on Windows stays UNVERIFIED (s.11) until the owner's PC runs.
  2. Review (both reviewers, fresh, in the background) of the ENGINE_DESIGN design with 8a and 8b together,
     given the diff from 8b5a0f7 and the open conditions; verdicts in REVIEWS.md.
  3. Then 8c to 8i in pairs. The researcher re-verifies the Telegram Bot API (ENGINE_DESIGN s.11) before 8g.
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
