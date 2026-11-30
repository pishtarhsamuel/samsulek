# Status

Updated: 2026-11-30

## For the owner (plain English)

- Phase 2 (foundations) is about 96% done; the whole build about 40%. Left in Phase 2: the reviewers' round
  (review AE) for parts 7h-3 and 7h-4, their fixes and the merge. Then Phase 2 is done, and the work stops for
  your OK before Phase 3.
- Nothing can trade and no key exists anywhere. Unproven: whether any strategy makes money; nothing has run
  on paper yet.
- At the pace so far (Nov 4 to Nov 30), building takes roughly 6 more weeks (5 to 9), and proving an edge on
  paper at least 1 to 3 weeks more: at least 50 closed paper trades over at least 7 days per strategy before
  any live decision.
- For you to do: make the GitHub repository private (D2); send the Helius email when you like; turn on GitHub
  2FA before Phase 7. Before Phase 7, a choice (no answer needed now): a PC that sleeps wakes into a clock
  halt (CHAIN_DESIGN s.26); decide then how paper on the PC should handle it.
- No question is open (D19, the 30 minutes, was answered "yes" on 2026-11-30).
- The step-by-step story of Phase 2 so far is in docs/HISTORY.md.

## Handoff for the next session (read this first)

Talking to the owner: the owner writes in Greek, answer in Greek. D17: no progress messages; a short summary
only when asked; ask only when a decision is needed (one question, with a recommendation) and always before
anything that touches money. Give the overall progress percentage with every report. Never ask a question
that DECISIONS.md already answers: check it first. The owner restarts sessions at 50-60% context to save
tokens, so keep the start of a session cheap.

Start of session (keep it to this):
- Read this file, the root CLAUDE.md, fomo-bot/CLAUDE.md and fomo-bot/docs/DECISIONS.md (D1 to D19). Do not
  read docs/HISTORY.md, and read only the sections of the design docs that the next step names.
- Environment "samsulek" (owner's personal; docs and data hosts, package managers and MCP servers allowed).
  Since 2026-11-30 its setup script also installs Node 26.13.0 at /opt/node26/bin (checked against the
  release's SHASUMS256) and runs `npm ci --ignore-scripts` in fomo-bot/; first used by the next fresh session,
  so check `/opt/node26/bin/node --version` says v26.13.0. If not: fetch the official linux-x64 build of
  26.13.0 from nodejs.org/dist, check it against SHASUMS256, unpack it, then `npm ci --ignore-scripts`.
  Use it with `export PATH=/opt/node26/bin:$PATH`.
- Full checks: from fomo-bot/, `npm run -s typecheck`, `npm run -s check:lockfile`,
  `npm run -s test:coverage`; from the repository root, `uv run --offline pytest -p no:cacheprovider -q`,
  `uv run --offline ruff check src tests`, `uv run --offline mypy`.
- Planted bugs: `python3 ops/mutate.py <set.py>` from fomo-bot/ (committed 2026-11-30; the set files go in the
  scratchpad; the header says the format).
- The guard hook blocks shell commands that contain words like halt, kill, stop, state, `.env`, a bare `*`
  or a wildcard that could match .env, `${...}`, recursive grep, and some inline scripts: put scripts and
  file text in files with the Write or Edit tool and run the file; use the Grep tool on narrow paths (never
  on fomo-bot/ as a whole). Never read .env or key files.

Where things stand:
- `claude/fomo-bot-status-continuation-756g3d` (the session's branch on 2026-11-30) passes every check
  (fomo-bot: typecheck, lockfile, 1,689 of 1,689 tests, the coverage gate; root: pytest, ruff, mypy). It
  started at a8762ae, the head of `claude/exciting-hamilton-2d7lto-6d2-unreviewed`, so it is that line plus
  step 7h-4: treat it as the unreviewed line from now on. A session can push only to its own branch.
- Reviewed and merged into the working line: 7f (7b4f28f, review AA), 7g (07ceebe, review AB), D18 with the
  review AC fix (c7fd28f, first parent 4362e0a), 7h-1 and 7h-2 with the review AD fix (c8eb845, first parent
  c7fd28f).
- NOT YET REVIEWED, after c8eb845: d07bf42 (the review AD re-check's LOW: the simulate backstop sends what it
  checked), step 7h-3 (a8762ae, the read client's four 7h methods, CHAIN_DESIGN s.34) and step 7h-4 (331adcf,
  the logs subscriptions in chain/ws.ts, CHAIN_DESIGN s.35), plus docs-only commits.
- `claude/exciting-hamilton-2d7lto` (the working line) is at 4362e0a; no session may push to it. It needs the
  owner's fast-forward to c8eb845, or to the next reviewed merge. In their copy (C:\Users\Samuel\samsulek,
  PowerShell): `git fetch origin`, then `git push origin <commit>:refs/heads/claude/exciting-hamilton-2d7lto`.
- Merge into the working line only after both reviews (`--no-ff`, first parent the last reviewed merge).

Next, in order:
1. Review AE (started 2026-11-30 in the background: fresh risk-guardian and security-auditor, given the diff
   c8eb845..331adcf and the open conditions of CHAIN_DESIGN s.25 and s.33). If their verdicts are not in
   REVIEWS.md, the session ended first: start fresh ones the same way. Record the verdicts in REVIEWS.md
   (entry AE), fix what is due (tests first, planted bugs), get both to confirm, then merge `--no-ff` onto
   c8eb845.
2. Then Phase 2 is done (CHAIN_DESIGN s.30.1). Per the Definition of Done, stop with a short Greek summary
   (with the percentages) and wait for the owner's OK before Phase 3.
3. Open conditions for Phase 3, 7 and 8 are in CHAIN_DESIGN s.26, s.27, s.29 and s.33, each with its step
   (among them: U18, the v1 transaction layout, before Phase 3 reads other people's transactions; the decode
   audit skips v1 instead of counting it; the sell probe's rules; the address scan for persisted probe
   outcomes; the first and the confirming skewed clock readings from different providers).

How we work (D14):
- Tests first; full checks; a planted-bug run per sub-step (a survivor gets a test, or a written reason why it
  cannot change any result; a guard that only repeats another is removed); then the docs (a CHAIN_DESIGN "as
  built" section, TEST_PLAN s.3, this file; the plain-English story goes in HISTORY.md, not here).
- Review every two sub-steps with fresh risk-guardian and security-auditor agents, in the background, given
  only the diff and the open conditions; re-checks can go to the same agents. Verdicts in REVIEWS.md, fixes and
  conditions in CHAIN_DESIGN. Subagents can stop on the account's usage limit: resume them with SendMessage
  once it resets, never start a duplicate.
- Commit messages via `git commit -F <file>`, ending with the session's attribution lines.
