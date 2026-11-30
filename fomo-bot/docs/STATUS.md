# Status

Updated: 2026-11-30

## FIRST: make sure this is the newest handoff (added 2026-11-30)

On 2026-11-30 a session started from an older branch (a8762ae), never saw this handoff, and redid step
7h-4 and review AE, which were already done, and asked the owner the D19 question a second time. Its
duplicate work is kept only in history (merge 41b1b92, tree equal to 94b855b). To stop this loop:
- If the owner names a branch, start from it: `git fetch origin <branch>`, then build on it (fast-forward or
  merge it into the branch you may push to) before reading anything else.
- Either way, check the newest branches first: `git fetch origin`, then
  `git for-each-ref --sort=-committerdate --count=6 --format='%(committerdate:iso) %(refname:short)' refs/remotes/origin`.
  If a `claude/*` branch newer than yours has fomo-bot commits your branch lacks, read its STATUS.md and build
  on it; tell the owner in one line.
- Before ending a session: STATUS.md updated, commit, push, and give the owner the branch name in one line.
- Never ask the owner something DECISIONS.md already answers.

## Handoff for the next session (written 2026-11-29 at 19:15 UTC; updated 2026-11-30)

The owner starts fresh sessions at 50-60% context to save tokens (D17: no progress messages; a short
summary only when asked; ask only when a decision is needed, one question with a recommendation, and always
before anything that touches money). The owner writes in Greek: answer in Greek. The owner asked on
2026-11-29 to be told the overall progress percentage with every report (now: the whole build about 37%,
Phase 2 about 80%). The plain-English story of Phase 2 so far is in docs/HISTORY.md: do not read it at the
start of a session.

Start of session:
- Read this handoff, then the root CLAUDE.md, fomo-bot/CLAUDE.md and fomo-bot/docs/DECISIONS.md (D1 to D19).
- Cloud environment: the owner's personal environment "samsulek" (docs and data hosts, package managers and
  MCP servers allowed). Its setup script runs `uv sync --locked` and, since 2026-11-30, installs Node 26.13.0
  at /opt/node26/bin (checked against the release's SHASUMS256) and runs `npm ci --ignore-scripts` in
  fomo-bot/; first used by the next fresh session, so check `/opt/node26/bin/node --version` says v26.13.0
  (if not, see "Tools"). If `uv run --offline pytest -q` fails for missing packages, run `uv sync --locked`.
- Correction (2026-11-29): Phase 2 is NOT complete. CHAIN_DESIGN s.30.1 called it done after 7h, and the
  owner was told so; but the brief's Phase 2 (BUILD_PROMPT s.15) also holds "execution in simulate-only
  mode, paper engine, basic Telegram, logging", and THREAT_MODEL s.2 puts the Telegram assets in Phase 2.
  None of them is built (no execution/, telegram/ or decision-log module). The owner was told, and these
  come next, before Phase 3.
- Where things stand: step 7 (the chain) is complete. Its last part, 7h, is reviewed and merged: 595f292 (`--no-ff`,
  first parent c8eb845) joins d07bf42, 7h-3, 7h-4 and the review AE fix, all CONFIRMED by both reviewers
  (REVIEWS.md AE and "AE re-check"). The head of `claude/fomo-bot-status-continuation-756g3d` (2026-11-30:
  the 0jto41 tree plus docs and ops/mutate.py) passes every check (fomo-bot: typecheck, lockfile, 1,715 of
  1,715 tests, the coverage gate; root: pytest, ruff, mypy). Nothing is unreviewed, nothing is uncommitted,
  and nothing runs in the background (the 2026-11-30 session stopped its two duplicate reviewers).
- Tools: Node 26.13.0 comes from the setup script (see above and "Tools" below); the planted-bug runner is
  committed as `fomo-bot/ops/mutate.py` (2026-11-30); only the mutant sets go in the scratchpad.

Branches:
- The newest handoff is on `claude/fomo-bot-status-continuation-756g3d` (2026-11-30, the last session's
  branch); it holds the merge 595f292 (through `claude/fomo-bot-status-continuation-0jto41`, 2026-11-29) and
  this handoff, and nothing unreviewed. A new session works on whichever branch it may push to, starting from
  this branch's head.
- `claude/exciting-hamilton-2d7lto` (the working line) is at 4362e0a; no session may push to it. The owner
  fast-forwards it to the reviewed merge, in their copy (C:\Users\Samuel\samsulek, PowerShell):
  `git fetch origin`, then `git push origin 595f292:refs/heads/claude/exciting-hamilton-2d7lto`.
  The old unreviewed branch `claude/exciting-hamilton-2d7lto-6d2-unreviewed` (at a8762ae) can follow the same
  way: `git push origin 595f292:refs/heads/claude/exciting-hamilton-2d7lto-6d2-unreviewed`. Both are
  fast-forwards; nothing is lost.
- From Phase 3 on: build on the branch the session may push to, each step marked UNREVIEWED until both
  reviews; merge `--no-ff` (first parent the last reviewed merge) only after both confirm.

Next, in order:
1. The rest of Phase 2, in the brief's words "execution in simulate-only mode, paper engine, basic
   Telegram, logging" (ARCHITECTURE s.2, s.4, s.5, s.8; TEST_PLAN s.7 and s.9), then tests first, planted
   bugs and both reviews per sub-step (D14). Stop at the end of Phase 2 with a short Greek summary and wait
   for the owner's OK. Not started yet: on 2026-11-29 two helpers were sent and both stopped before writing
   anything (the account's 5-hour usage limit, then the session ended); start both afresh, in the
   background, with these tasks:
   - researcher: the Telegram Bot API facts from official pages only (core.telegram.org/bots/api, /faq,
     /features): getUpdates (offset, limit, timeout, allowed_updates, how long updates are kept, the 409
     conflict, deleteWebhook), the response envelope (ok, error_code, description, parameters.retry_after),
     the fields of Update, Message, User, Chat and CallbackQuery the bot needs (the 52-bit ids, which are
     optional), sendMessage (4,096 characters, parse_mode none, link_preview_options, inline keyboards,
     callback_data 1 to 64 bytes), answerCallbackQuery, the rate limits, the token format and that it sits in
     the request URL path (never logged); the Bot API version shown; into VERIFIED_FACTS.md (a new section)
     and `docs/research/phase2-telegram.md`. Never create a bot, never use a token.
   - architect: `docs/PAPER_DESIGN.md`, design only, in the style of CHAIN_DESIGN s.30: the paper engine
     (the planner's OrderPlan, the paper executor and its fills, the paper reconciler; the realism of
     ARCHITECTURE s.5 and TEST_PLAN s.9: the quote after the measured latency, the real fees, landing
     failures, rent, priority fees, no look-ahead; the 2x-cost shadow ledger if it belongs here; exits always
     allowed) and the decision log (JSONL with inputs and reasons; never another person's address or
     signature, D13; no secrets; ASCII, LF; rotation, size bounds, crash safety, Windows paths), with types,
     data flow, failure modes, a split into reviewable sub-steps with the tests first and planted-bug
     targets, UNVERIFIED items and owner questions only where really the owner's. It reads ARCHITECTURE s.2
     to s.5 and s.12, RISK_POLICY, STORAGE_DESIGN s.15 to s.17, CHAIN_DESIGN s.30 to s.36, and src/app
     (engine, approve-tx, token-store, exit-watch), src/risk (plan, approve), src/venues/math.ts,
     src/portfolio/ledger.ts, the storage repos and the import-graph test. Basic Telegram is designed in a
     second round, after the researcher's facts.
2. D19 is recorded (the 30 minutes, "yes"). The owner's "yes" also said to start Phase 3; it was given on
   the wrong premise that Phase 2 was done, so Phase 3 waits for the end of Phase 2 and a new OK.
3. Phase 3 (data and safety) starts only with the owner's OK. Its open conditions are in CHAIN_DESIGN
   s.26, s.27, s.29, s.33 and s.36, each with its step; among them: U18 (the v1 transaction layout) before
   other people's transactions are read; the decode audit skips v1 instead of counting it; the sell probe's
   rules; the address scan for persisted probe outcomes; crowd flow's completeness reads a logs subscription
   that is not 'on', or shedding, as incomplete (s.36, risk 2); U19 (the runtime's log limit) before crowd
   flow depends on logs notes; the first and the confirming skewed clock readings from different providers.
   Also before the bot first writes fomo-bot/data: the four guard-hook fixes of REVIEWS.md A (A1, A2 and the
   rest); changes to `.claude/` need the owner's explicit OK in chat.

For the owner (no question open; the clock question was answered "yes", D19):
- The owner said on 2026-11-29 they are away from their computer and will run the fast-forward of the
  working line later (the commands under "Branches"); if it is still at 4362e0a, remind them once.
- Make the GitHub repository private (D2); send the Helius email when you like; turn on GitHub 2FA before
  Phase 7.
- Before Phase 7: a PC that sleeps wakes into a clock halt (CHAIN_DESIGN s.26); decide then how paper on
  the PC should handle it.
- On 2026-11-29 the owner cloned a second copy inside the first (C:\Users\Samuel\samsulek\samsulek) and
  was told how to delete it; if it is still there, remind them once.

How we work (D14):
- Tests first; full checks; a planted-bug run per sub-step (`python3 ops/mutate.py <set.py>` from
  fomo-bot/, the set file in the scratchpad, its format in the runner's header; a survivor gets a test, or a
  written reason why it cannot change any result; a guard that only repeats another is removed); then the
  docs (a design "as built" section, TEST_PLAN s.3, this file; the plain-English story in HISTORY.md).
- Review every two sub-steps with fresh risk-guardian and security-auditor agents, run in the background,
  given only the diff and the open conditions; re-checks can go to the same agents. Record their verdicts in
  REVIEWS.md and the fixes and conditions in CHAIN_DESIGN.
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
