# History

The step-by-step progress log of the build, in plain English, as it was written in STATUS.md up to
2026-11-30 (the newest entries are at the end), moved here on 2026-11-30 so that STATUS.md stays a short
handoff. Not read at the start of a session; the technical record is in CHAIN_DESIGN.md,
STORAGE_DESIGN.md, ENGINE_DESIGN.md, PHASE3_DESIGN.md, TEST_PLAN.md and REVIEWS.md.

**Phase 2 (foundations, tests first): as planned done (2026-11-29), reviewed and joined; the brief's Phase 2 also holds four parts, built in step 8 (D20).** Paper-only building
blocks; nothing can trade, and no key or account exists anywhere.

- Done: the toolchain the security reviewer approved (Node 26.13.0, TypeScript 6.0.3,
  fast-check; 5 dev packages, exact pins, no install scripts), with gates that keep it that
  way: lockfile allowlist, per-file coverage gate, architecture rules, a no-secrets test setup.
- Done (steps 1-3 of 6): money units and checked math; venue quote math (pools, the pump.fun
  curve, fee tiers); the portfolio ledger (every cost line, cost basis, rent, realized profit
  and loss, deposits and withdrawals) and equity with stale or missing prices. Property tests
  run 1,000 cases each; coverage 100% of lines.
- Reviews: steps 1-2 were committed before their risk and security sign-offs (a process
  gap); steps 1-3 were reviewed together on 2026-11-09, both APPROVED with conditions, and
  the findings due now are fixed (REVIEWS.md, entry D).
- Root project: 31 of its tests failed on some days because its demo prices follow the real
  date; they now use a fixed date (tests only). All 2,065 root tests pass.
- Step 4 (risk engine), six parts built: the fee reserve that keeps selling affordable and
  entry sizing (every cap, rounded down; a pool can refuse an entry but never stop the
  bot); the entry blocks (kill, halt, pause, daily stop, breakers, modes, cooldowns,
  counters; every reason listed, selling never blocked); the sell rules (a sell or an
  account close is always allowed, but only from our own token account to our own wallet,
  never more than is held); the plan re-check and approval tokens (risk re-derives every
  number from its own quote and the approved pool, only a plan that passes can get a token,
  a token works once in one mode); the equity and day state (daily stop, peak halt, sanity
  limits, the "+50% in an hour" hold, deposits and withdrawals, Athens midnight on 23- and
  25-hour days; two bad days in a row stay a halt until you resume); and the approval step
  that puts blocks, sizing, the fee reserve, the plan re-check and the token together on one
  snapshot (every open and in-flight position counted, the SOL a buy still holds kept back).
- Review of the work written by Sonnet 5.5 (REVIEWS.md K): the last two pieces (plan
  re-check and tokens, equity and day state) were written on Sonnet 5.5 and approved by
  Sonnet-run reviewers, so you asked whether Opus 5.5 would have done as well. Two Opus 5.5
  reviewers looked cold and found real gaps (about four meaningful ones in the money code,
  a few medium ones in the guardrail tests); all are fixed except two design points about
  who holds the token store and the slot clock, which must be done before any code that
  sends orders exists (REVIEWS.md K, findings 2 and 3). Plain answer: not as good as a
  top-tier first draft, good enough once an independent model reviews it, and nothing was
  at risk because nothing can trade yet. From now on new money code is reviewed by Opus.
  The Opus reviewers then re-checked the fixes and the new approval step: approved with
  notes; the one due in the config step is now done (next point).
- Step 5a, the hard-limits file (`config/caps.ts`, created with your OK): every hard limit
  lives in one protected file, and the risk engine caps every setting at it, so a setting
  that asks for more gets the hard limit (40 open positions acts as 4). Live trades get the
  stricter live limits: 5% of the account per trade, EUR 5 per position and EUR 10 in total,
  5 entries a day, -3% daily stop, -15% peak halt; no euro price that day means no live
  trades. 537 tests pass, run with frozen built-ins and no code from strings; each new limit
  check was broken on purpose and a test caught it. Both Opus reviewers approved with notes
  (REVIEWS.md L): the one fix due now, a gap in the architecture test, is done and
  confirmed; two notes are due before live (warn when a setting is capped, and a SOL
  backstop for the euro caps in case a price feed is wrong).
- Stricter than the design, for you to know: trade sizes use the lower of this morning's
  and the current account value, so a price spike never makes trades bigger; and a single
  buy can never exceed 0.06 SOL, fall under 0.01 SOL or cost more than 0.07 SOL in the worst
  case, whatever the sizing says (the 0.07 SOL ceiling is new, a margin above the 0.0617 SOL
  of limit 2; it loosens nothing); and sizing always assumes the highest allowed fees, never
  the fees an order plan claims it will pay.
- Step 5b, the settings you can change (/set) and the AI's suggestions: 36 settings, each with
  its allowed range, which direction is safer, and what the AI may do with it. While live
  trading is possible, a risk or exit setting made riskier waits 24 hours (you can cancel it);
  a strategy's own settings apply at once but put that strategy back on paper if it is live.
  The AI may change a setting by at most a quarter, once a week, at most 3 suggestions per
  review, and never the paper-trading model, which nothing can make less pessimistic. Every
  change is a saved version, and /rollback goes back one version (riskier values again wait
  24 hours in live). Nothing here can switch a strategy to live. Both Opus reviewers approved
  with notes (REVIEWS.md M); everything they found is fixed (exit settings now wait too, undo
  can no longer soften the paper model, stored records are checked strictly).
- Step 6, the database, is designed (docs/STORAGE_DESIGN.md, by the architect): one small file
  talks to the built-in database, every money decision is written in one locked transaction,
  and the database adds its own safety checks (one position per token, a token works once, no
  live mode except /golive, a waiting change really waits 24 hours). It is built in five parts.
  Part 6a is done: the approval tokens' single-use record and their slot clock are now fixed
  when the bot starts, so the part that sends orders can never bring its own (this closes the
  open item of the security review K). Both Opus reviewers approved (REVIEWS.md N); their
  fixes are in (the order sender gets a redeem-only key, impossible slot numbers are ignored,
  stricter import rules), and one item waits for part 6d: the slot feed must reject a
  wrong-but-possible slot number by comparing it with the clock and a second provider.
  602 tests pass.
- Part 6b, the database core, is built (tests first): one file opens the database and checks
  every command before the database sees it (one command at a time, no hidden settings
  changes, never a decimal number for money), and every write is one all-or-nothing step; if
  the disk fills up halfway, nothing of that step is saved. A second file is the only place
  where stored text turns into amounts, and a test proves the database's own checks and the
  code agree on what a valid amount is. Layout upgrades of the database only go forward,
  after a health check and a private copy. Building it turned up three traps in the built-in
  database, now blocked and tested: a second command in one text is silently skipped, a
  settings change acts even when only prepared, and "insert or replace" can delete a row
  that is meant to be permanent. Both Opus reviewers checked it (REVIEWS.md O). The risk
  reviewer first blocked it over one real gap: if the code inside a database step caught an
  error and carried on, the rest of the step was still saved (say, a new position without the
  count that limits positions). Now any error sinks the whole step. That and every other fix
  they asked for are done, and both then approved, with notes for the next parts (the tables
  in 6c, the start-up checks in 6d). 700 tests pass; 101 of 102 planted bugs are caught (the
  one left is the disk sync of a backup copy, which only a power cut could show).
- Part 6c-1, the database tables, is built (tests first): 17 tables for settings, flags and
  halts, strategy modes, the day state, the book, positions, the order path and an audit log.
  The database itself refuses what must never happen, under the code's own checks: a second
  position in one token, a fifth position, a second buy for a position, two sells at once, an
  approval used twice or after it expired, an order without its approval, a strategy going live
  except through /golive, more than 12 entries a day. KILL and a halt can be lifted only right
  after your own audited command; per your decision D4, the live halts only at the server.
  Nothing that looks like a key, a seed phrase, a bot token or a web address can be written. I
  found and closed a gap in the design: a halt could have been deleted when no audit record
  existed at all. Both Opus reviewers first blocked it (REVIEWS.md P). They found ways to lift a
  halt or KILL without you (rename or backdate a halt, rewrite the KILL time, or forge an audit
  record with a chosen number or the wrong sender). They also found a way to hide a settings
  change inside a database upgrade script. All of it is fixed and tested. Halts and KILL now
  keep their name and time; audit records must come in order and say who wrote them; an
  approval must match its own approved decision and position. The re-check found one more:
  had the server clock ever jumped ahead, the database would have refused a KILL afterwards.
  Now KILL and halts follow the audit records' numbers instead of the clock, and no clock
  jump can block a safety write. 798 tests pass. 159 of 161 planted bugs are caught; the two
  left are harmless by design, because another rule already does what they remove. After the
  fixes both Opus reviewers approved, with notes for the next parts (REVIEWS.md P; the list is
  in STORAGE_DESIGN.md s.12.1).
- Part 6c-2a is built (tests first). It adds the code that reads and writes the flags, halts,
  strategy modes, bans, the daily entry count and the audit log:
  - The database checks every statement before it runs, as a second line behind the code's
    own checks. A normal statement can only read and write the bot's rows; settings changes,
    other files and new tables are refused.
  - SQL is always fixed text, written only in the storage files (a test enforces it).
  - Every audit record is chained to the one before it, so a changed or removed record is found.
  - Only your own commands can lift a halt or clear KILL: the engine's code cannot even reach
    the files that write your records.
  Both Opus reviewers checked it (REVIEWS.md Q). The risk reviewer blocked it over two small
  gaps in what the engine's code was allowed to do: it could have shortened the 15-minute wait
  after you lift a halt, and moved a strategy's go-live count back in time. Both are fixed:
  only your commands record when a halt was lifted, and a count's start can only move later.
  Also fixed: a strategy goes live only from paper; leaving live, by you or automatically,
  restarts its go-live count; ended cooldowns are deleted only a day later, so a clock jump
  cannot erase a running one. The security reviewer approved with notes, and the ones due now
  are done: a test now checks which code file may write which part of the database, and that
  the database connection cannot be passed around in disguise. I also fixed two tests that
  failed now and then by chance. 852 tests pass. 141 of 142 planted bugs are caught; the one
  left repeats a refusal another check already makes. After the fixes both reviewers approved,
  with notes for later steps (REVIEWS.md Q; the list is in STORAGE_DESIGN.md s.13.1).
- Part 6c-2b-1 is built (tests first): storing the settings and each day's totals.
  - Settings: version 1 is written once at the server; your /set, /rollback, /cancel and AI
    approvals each record your audit entry first, in files the engine cannot reach. The engine
    can only apply a loosening you queued, exactly as queued, once its 24 hours are up; storage
    checks this itself, so a bug in the engine cannot change a setting you did not ask for.
  - Day totals: your /resume and the server reset restart the peak or the streak in the same
    step, as the risk rules require.
  - Your decision D6 is in: clearing KILL now also starts the 15-minute wait.
  Both Opus reviewers checked it (REVIEWS.md R). The risk reviewer blocked it: the engine's code
  could still have cleared today's daily stop or a held equity jump, or kept the "two bad days"
  halt from ever firing, because those live only in the day totals. Fixed: every write of the
  day totals is compared with the stored ones and refused if it is looser than the risk rules
  could make it in one step. A test runs thousands of random days of the risk rules through it
  and shows it never refuses a real step. Also fixed: a waiting setting change must be asked for
  now and wait a full day; a new settings version is dated sensibly; your /set and /rollback
  replace the waiting changes they should. Building this I found and fixed a small gap in the
  risk rules: a deposit right after a large withdrawal could have shrunk the day's loss limit.
  On the re-check both reviewers approved with notes. Two small gaps they found are fixed too: a
  day's totals can no longer start at zero (that would have switched the daily stop off for the
  day), and no date can be written past today (that would have frozen the bot for good). 899
  tests pass. 70 of 73 new planted bugs are caught; the three left repeat a check another line
  already makes. Both reviewers then approved the final version (REVIEWS.md R); their notes for
  later steps are in STORAGE_DESIGN.md s.14.1.
- Part 6c-2b-2 is built (tests first): storing the money and the money path.
  - Your setup at the server writes the paper bankroll once, and live at zero. Nothing can change
    either account afterwards yet: deposits and withdrawals arrive with live trading in Phase 8,
    with their own record so one transfer is never counted twice.
  - Positions, what a strategy asked for, what the risk engine decided, the one-time approval and
    the order are stored. Only the token store inside the risk engine's own check can use an
    approval and create an order, and storage checks the plan's fingerprint itself.
  - What the bot records about why it wanted a trade holds only numbers and short labels, never
    another person's wallet address, so no FOMO user's wallet can end up in the database (the
    orders hold the bot's own public addresses, which explain a trade).
  - 968 tests pass, and every line and branch of the five new storage files is tested. Both Opus
    reviewers checked it (REVIEWS.md S) and approved with notes; the fixes they asked for went in
    first: a strategy's reasons could have slipped free text (an error message or an address)
    into the database; a decision could have been read two ways; an approval for a different
    token than its position's would have been accepted; the paper bankroll had no upper limit
    (now at most 2 SOL, the hard sanity limit); and the rule on who may close a position is
    tighter. 105 of 109 planted bugs are caught; the four left repeat a check another line
    already makes. Their notes for the code that will record trade results are conditions in
    STORAGE_DESIGN.md s.15.18. Your decision D7 is in: the paper bankroll stays fixed.
- Step 6d connects the risk engine to the database, in three parts (the design is
  STORAGE_DESIGN.md s.16). Part 6d-1 is built (tests first): the one-time approvals.
  - The bot makes exactly one approval authority per run, with a fresh random key that is never
    stored; the key is also put on the secret filter's own list, so no text the bot saves or sends
    can contain it in any common encoding.
  - Using an approval and recording its order happen in one database step, from what the risk
    engine checked, never from the trading code's own objects. While new entries are stopped, or
    after KILL (the KILL file included), no buy approval can be used; a sell always can.
  - The bot's view of the chain's current slot (its clock for how old a quote is) accepts a new
    reading only when it is plausible, or when two sources agree; one wild reading is ignored.
  - Every failure is sorted into a fixed code: refuse this one trade, stop new entries until a
    restart, or stop the bot. Alerts carry codes only, never data.
  - 1,065 tests pass. Both Opus reviewers checked it (REVIEWS.md T). The security reviewer
    approved with notes and confirmed that the trading code cannot misuse an approval. The risk
    reviewer blocked it: the slot clock could be walked far ahead, or stalled by a clock that
    steps back, and a buy approval ignored a KILL or halt written by another process. All of it is
    fixed, and 34 of 34 planted bugs in the fixes are caught. Both reviewers then hit the weekly
    usage limit before confirming the fixes; with your OK (decision D8) this part was saved as
    "review pending". On Nov 23 both re-checked it: the security reviewer CONFIRMED, the risk
    reviewer APPROVED WITH NOTES. Their new notes are small conditions for the exit and health
    loops (keep the slot reading fresh during long outages, and alert in two quiet failure cases).
- Part 6d-2 is built (tests first) and REVIEWED: both reviewers approved it with notes on Nov 23,
  and it joined the main work with their two fixes (below). It holds the steps that turn a
  strategy's buy or a sell into an approval:
  - A buy is one locked database step: it reads your limits, halts, KILL, pause, the day's count,
    the positions and the money, asks the risk engine, and writes the result. If anything fails half
    way, nothing of it is saved, and the approval only goes out after the save.
  - A sell reads no stop at all, so KILL or a halt can never keep a position from being sold. An
    unknown chain slot or a bad request writes nothing, and every refused sell alerts you; five in a
    row for one position raise an "exit blocked" alert.
  - Tested hard: every database statement made to fail in turn in five ways; up to six processes
    racing for the last free slot (exactly one wins, 50 rounds); a KILL from another process; a crash
    in the middle; 200 random runs checking that no limit is ever broken; a new rule that no code
    inside a database step can swallow an error. 1,165 tests pass. 130 deliberate bugs were planted
    one at a time, and the tests caught every one in the end; the first runs found four weak tests
    and one rule that should be stricter, all fixed. Building it also turned up a trap: a sell for a
    position that is not open would have stopped all new buys; now it just alerts.
  - The review found two things to fix, both done and confirmed: a sell that can never pass (its
    fee budget is spent) no longer uses up the position's sell numbers, so it can always still be sold
    later; and the check that no code inside a database step can swallow an error now also catches
    three sneakier ways of handing that step on. Their other notes are conditions for later parts.
- Part 6d-3 is built (tests first) and REVIEWED: both reviewers approved it with notes on Nov 23,
  and it joined the main work. Their notes are small fixes for the start command, which comes
  later (refuse a second start in one process, check the folders above the data folder, refuse
  untested systems, and a few more). It holds the start-up checks and the engine's start:
  - Before it does anything, the bot checks its data folder: on this computer (not a network share or
    OneDrive), private to the bot's own user, with no shortcut or second name for the database. Then the
    database's health and layout, every record it needs, its safety log, that KILL and every halt point
    at their own log entries, and that both books add up (paper has its one deposit; live holds nothing,
    not even a position). Any failure: it refuses to start and alerts you with a short code.
  - After each start, KILL and halt, the bot writes a small bookmark of its safety log. If the log is
    ever shorter than the bookmark, or the database is an older copy, it refuses to start.
  - A buy that was approved but never sent before a crash is cancelled at the next start; one that was
    sent stays counted until its result is known.
  - The engine makes exactly one approval key per run, and the part that sends orders gets only "use
    an approval", never "make one". Nothing can start the bot yet: the start command comes with the
    server setup.
  - 1,223 tests pass. 123 deliberate bugs were planted; the tests catch 114, and the other 9 change
    nothing because another check already does their job (each reason is written down). The first run
    found four weak tests and one missing check (a live position with an empty live account would have
    passed the start); all fixed.
  - At start-up the bot cancels a stale buy without knowing the chain's clock; both reviewers
    accepted that: the old run's approvals died with it, and a test shows the database refuses
    such an approval even if the old run were somehow still alive.
  - The Windows-only checks (shortcuts called junctions, OneDrive, network paths) are tested with a
    stand-in for Windows; a real run on your PC comes with the setup guide. If a guess is wrong, the bot
    refuses to start rather than running somewhere unsafe.
- Your answers of Nov 23 are recorded: D11 (build 6e now, on the same separate branch), D12 (refuse to
  start on a shorter safety log) and D13 (never another person's wallet address in the trade records).
- Step 6e (saving the daily money check and your setting changes) is designed by the architect, in four
  parts (STORAGE_DESIGN.md s.17), and its first part, 6e-1, is built (tests first) and NOT YET REVIEWED,
  on the same separate branch (D11):
  - Every few seconds the bot will write down, in one all-or-nothing step, what its paper money is
    worth, the day's starting value, the highest value so far, and any stop that this triggers: -30% in
    a day, -50% from the high, two stop days in a row, an impossible value (zero, above 2 SOL, over three
    times the bankroll) or a clock that ran backwards. A stop is saved in the same step as the value
    that caused it.
  - A value that cannot be real is never used as the reference for the "+50% in an hour" check.
  - If the check itself fails in any way (other than the database being busy for a moment), new buys
    halt and you get an alert; only the server can restart them. It never retries with edited numbers.
  - The time changes work: on the 23- and 25-hour days the daily stop lasts exactly until local midnight.
  - Nothing calls it yet: the bot's main loop comes later, and it needs a trustworthy clock first.
  - 43 deliberate bugs were planted: the tests catch 42, and the last one cannot matter in paper. The
    first run found two weak tests, both fixed.
- Part 6e-2 is built (tests first), NOT YET REVIEWED, on the same branch:
  - A buy is now refused when the last money check is more than 30 seconds old or could not value
    everything, so a stop can never be missed between two checks, and a broken check stops buying fast.
  - A held "+50% in an hour" jump is cleared only by a fresh check of the real balance within 5 minutes,
    from the server or (later) the verification routine; never by a strategy, Telegram or the AI. It
    never vouches for more than was seen, and it works even while the bot is halted.
  - 18 deliberate bugs were planted, and every one is caught (after two weak tests were fixed).
- Part 6e-3 is built (tests first), NOT YET REVIEWED, on the same branch:
  - The bot's own settings step: once a setting change you made while live trading was possible has
    waited its 24 hours, the bot applies it exactly as you asked, one saved version per change, each one
    undoable with /rollback. A change that no longer fits (the value moved since, or is now out of the
    allowed range) is dropped, never applied, and you are told either way.
  - A live strategy whose settings change goes back to paper at once, and its go-live count starts
    again; you get an alert.
  - Nothing applies on a doubtful clock, or when the clock is behind a saved change (it waits, and you
    are warned). A damaged settings row stops new buys and alerts you; it is never repaired by guessing.
  - In paper nothing ever waits (no strategy is live), so this step does nothing until Phase 8.
  - 35 deliberate bugs were planted, and every one is caught (after one missing test was added).
- Part 6e-4 is built (tests first), NOT YET REVIEWED, on the same branch. Step 6e is now complete:
  - Your setting commands are saved as all-or-nothing steps: /set, /rollback (one step back each time)
    and /cancel (drop a change that is still waiting). A bad name or value changes nothing. In paper a
    change applies at once; once anything is live, a riskier risk or exit change waits 24 hours.
  - The paper model can only become more cautious, whatever the command.
  - /resume restarts buying after the -50% halt only right after a money check (at most one minute
    old) that valued everything, and never while a "+50% jump" is unconfirmed. After two stop days in a
    row it needs no such check.
  - These commands work even while buying is blocked, and only your Telegram (after the owner check)
    and the server will be able to call them. Nothing calls them yet (Telegram comes in Phase 3).
  - 42 deliberate bugs were planted, and every one is caught (after one missing test was added).
    Building it also found a blind spot in one of the automatic code checks (it could not see code
    handed into a database step as a function); the check is now stricter, and nothing else tripped it.
- Step 6e is REVIEWED (Nov 23): both reviewers approved all four parts with notes (REVIEWS.md W). One
  thing had to be fixed before it could join the main work; it is fixed, both reviewers CONFIRMED the
  fix on Nov 24, and 6e has joined the main work:
  - The rule "only the server clears a held +50% jump" was enforced on the command, but the database
    writer under it could have been called by other parts of the bot, with a time of its own choosing.
    Now that writer sits in its own file that only the confirmation may use, it stamps its own time,
    and it refuses more than 5 minutes after the hold. The everyday money check can no longer clear a
    hold, and only it can write the money-check record that buys rely on. Nothing did this before; now
    nothing can.
  - While fixing a second, smaller note, I found that the automatic check "no code may swallow an error
    inside a database step" could be fooled by calling a function indirectly. It now covers those ways.
  - 48 deliberate bugs were planted in the fixes; every one is caught (after one test was added).
  - Their other notes are conditions for later parts, each written down with the step it is due by
    (STORAGE_DESIGN.md s.17.16). For example: a money check right before every buy, Telegram can never
    act as the server, and before live, setting changes that wait 24 hours need a trusted clock. The
    re-check added one small one: before Telegram is wired in, the code that handles your commands
    must be unable to touch the "+50% jump" fields at all.
- For you to know: in paper, a setting change from Telegram applies at once (within its allowed range);
  the 24-hour wait applies only once something is live.
- Your answer of Nov 24 is recorded as D15: if the money check itself breaks, only you at the server can
  restart buying (as built).
- Your answer of Nov 24 is recorded as D14: the full double review and planted-bug tests stay for
  everything touching money, keys, the risk engine, your commands, the network or the server; the rest
  gets only the reviews the rules require.
- For you to know: in paper, the "free SOL" limit can never be the one that stops a buy, because the
  50% exposure limit always stops it first. That is fine, and the reason is written down for the
  reviewers.
- For you to know before live: at 5% per trade, live trading needs at least 0.4 SOL in the
  account with the 0.02 SOL minimum trade (0.2 SOL if you lower it to 0.01); below that the
  bot makes no trades. Paper and live entries share one daily count, so paper trades can use
  up the 5 live entries, never the reverse (separate counts would need your OK).
- Step 7 (the bot's connection to the Solana blockchain) has started. The researcher checked today's
  facts (the free public server's limits, the exact form of its answers); the architect designed it in
  eight small parts (docs/CHAIN_DESIGN.md). Part 7a is built (tests first), NOT YET REVIEWED, on the
  separate branch:
  - Numbers in the blockchain's answers are read exactly, never rounded; anything that only looks like
    a whole number is refused rather than guessed.
  - Solana addresses and signatures are checked strictly: a typo or a non-standard form is refused.
  - New automatic checks: only two named files may ever talk to the internet, the blockchain code can
    never even name a "send" method, and only the start command gets the real clock.
  - 49 deliberate bugs were planted: 47 caught, and the other 2 cannot change any result (each reason is
    written down). One weak test was found and fixed.
- The design and part 7a are REVIEWED (Nov 24): both reviewers approved with notes (REVIEWS.md X), and
  they join the main work. Their notes are written into the design (CHAIN_DESIGN.md s.17), each with the
  part it is due by. The main ones: one wild answer from a node must never be able to stop every read,
  selling included (fixed in the design before part 7e); the start command will refuse settings that
  switch off the internet connection's certificate checks or reroute it; and a huge message on the live
  block feed is a crash risk, guarded by the memory limit.
- Parts 7b to 7d were reviewed together (Nov 26, REVIEWS.md Y). The risk reviewer approved with notes.
  The security reviewer stopped the merge over one fault: when the bot stopped reading an answer that was
  too big, the connection stayed open and kept downloading until its time limit. That is fixed, with a
  test; the security reviewer confirmed the fix the same day, and the three parts joined the main work. The
  other notes are written into the design (CHAIN_DESIGN.md s.21), each with the part it is due by; the
  main one: data from the live block feed must never use up the room kept for selling (due in part 7f).
- Part 7b is built (tests first) on the separate branch: the request budget. Every
  request to the free Solana server asks it first, so the bot stays well under the server's limits; room
  is always kept for selling and price checks, and the least important work is cut back first when it
  gets busy. If the server says "slow down" it waits as told; if it blocks the bot, nothing is sent for
  15 minutes and buying stops. 46 deliberate bugs were planted: 43 caught, 3 cannot change anything
  (each reason written down); three weak tests were found and fixed.
- Part 7c is built (tests first) on the separate branch: the internet connection
  itself, the only place in the bot allowed to talk to the internet. It only uses secure connections,
  refuses to be redirected, never reads more than each answer may be (a small compressed answer that
  would unpack to gigabytes is stopped at the limit), refuses anything that is not proper text, gives
  up on an answer that hangs, and never lets the server's address (which may one day hold a key) into a
  message or a log. 30 deliberate bugs were planted: 29 caught, 1 cannot change anything.
- Part 7d is built (tests first) on the separate branch: writing the questions to the
  Solana server and reading its answers. Every answer is checked field by field; anything missing,
  extra, of the wrong kind or out of range is refused, never guessed or rounded (large amounts stay
  exact). Each kind of server error is sorted (our mistake, server behind, slow down, data not there).
  A new test makes sure no real person's wallet address can ever sit in the code or the tests. 106
  deliberate bugs were planted: 102 caught, 4 cannot change anything (each reason written down); two
  weak tests were found and fixed.
- Your answer of Nov 26 is recorded as D16: against the blockchain's clock the bot halts only beyond 60
  seconds of difference; against the computer's own timer, over 2 seconds stops new buys (clearing by
  itself) and over 10 seconds halts. Built in part 7g.
- Part 7e is built (tests first) and REVIEWED (Nov 26, REVIEWS.md Z): both reviewers approved with notes,
  and it joined the main work. Their fixes were small and are in: two network checks that overlap can no
  longer undo the "wrong network" lock, and new tests prove the bot's request priorities, the server's
  limits and the size of every answer reach the request budget. Their main note for part 7f: if a lying
  server fools the bot right at start-up, before the live block feed exists, the reader must be able to
  recover without a restart. The read client is the one piece the paper bot will use to read the chain
  (it has no way to send). Nothing is read until the server has
  proved it is the real Solana network; the wrong network stops it for good until a restart. An answer
  older than what the bot already saw, or far behind the latest block, is refused. One wild answer can
  no longer make every honest server look behind (the reviewers' main note before this part). Every kind
  of failure now has a named rule for what the bot does with it. The request budget's notes from the
  review are in too: after "slow down" it waits at least 10 seconds, and it warns you if a limit ever
  leaves it unable to read prices for selling. 66 deliberate bugs were planted: all 66 caught (one weak
  test was found and fixed on the way).
- Part 7f was reviewed (Nov 27, REVIEWS.md AA): the risk reviewer approved with notes; the security
  reviewer stopped the merge over one fault (the reconnect wait was a fraction of a millisecond, which the
  real timers refuse, so the first disconnect would have crashed the bot). It is fixed with tests, a fresh
  security reviewer confirmed the fix, and 7f joined the main work. The other notes are in CHAIN_DESIGN.md
  s.25 with the part each is due by. The live block feed is one
  connection to the Solana server that tells the bot each new block as it happens. If the feed goes
  quiet for 5 seconds the bot drops the connection and reconnects, waiting a little longer each time (at
  most a minute); anything odd it receives is dropped and counted. The reviewers' notes due here are in:
  a lying server at start-up can no longer stop the bot's reading until a restart, answers far ahead of
  the real chain are refused, and the live feed's data can never use up the room kept for selling.
  65 deliberate bugs were planted: 63 caught, 2 cannot change anything (each reason written down); the
  planting also found two weak tests and three redundant checks, all fixed.
- Part 7g, the clock check, is built (tests first), NOT YET REVIEWED, on the separate branch:
  - The bot reads the blockchain's own time every few minutes (the time recorded in a finished block) and
    compares it with the computer's clock, as you decided (D16): more than 60 seconds apart is a halt that
    only you lift at the server. It also compares the computer's clock with its own steady timer: if they
    drift more than 2 seconds apart, no new buys until they have agreed within 1 second for 5 minutes; more
    than 10 seconds is a halt. No reading yet, or none for 10 minutes: no new buys. Selling never waits for
    any of this.
  - Every part of the bot now gets its time from this guarded clock, and an automatic check makes sure no
    other code can make a clock or a guard of its own.
  - The reviewers' notes due here are in: if the live block feed is stuck on a node that lags behind, the
    bot notices (three answers far ahead within 30 seconds) and reconnects the feed; a missing block's time
    no longer counts as a server error. Also new: the bot can tell for certain when an order can no longer
    land (for the order step later).
  - 114 deliberate bugs were planted: all caught in the end (two weak tests were found and fixed).
  - Both reviewers approved it with notes (Nov 29, REVIEWS.md AB), and it joined the main work. Both found
    the same problem, fixed before the merge: a server that lags behind could have made the bot think its
    clock was a minute off and halt for no reason. Now the bot only checks the time against a block it knows
    is recent (at most about 30 seconds old), and never while it does not know the chain's current block.
    13 more deliberate bugs were planted in the fix; all caught (after one missing test was added). One idea
    of the security reviewer waits for you (the question below).
- For you to know (a choice for the Phase 7 setup, no answer needed now): if the computer running the bot
  goes to sleep, its clock jumps ahead of the steady timer by the length of the sleep when it wakes, and
  the bot halts until you lift it at the server. On the server (VPS) this does not happen. For paper on
  your PC we can decide then whether a long sleep should instead just restart the bot's checks.
- Your answer D18 is built (tests first), REVIEWED (Nov 29, REVIEWS.md AC) and in the main work: one reading of the
  blockchain's time more than 60 seconds off now only stops new buys, for 30 minutes; the halt that only
  you lift comes when a second, separate reading in those 30 minutes, at least a minute after the first
  and of a newer block, agrees. If the blockchain itself stands still (an outage), its readings all name
  the same block, so they stop new buys but never halt. Selling never waits. Both reviewers approved with
  notes. The risk reviewer found one real point: my first version let a good reading end the stop at once,
  which you had not decided, and a clock about 75 seconds off could have kept trading that way. Now the
  stop lasts its 30 minutes whatever comes; the 30 minutes are the question to you below. In the last full
  run, 41 deliberate bugs were planted: 40 caught, 1 cannot change anything (reason written down).
- For you to know (Phase 3): one server that stays behind for a long time can still halt the bot after
  two readings (about 10 minutes); it fails safe. A second data provider would fix it.
- Part 7h (reading transactions, for the strategies' signals) has started. The researcher checked the exact
  answers of the five methods it needs (from the documents, the server's source code and one live read
  each; nobody's wallet address was kept), and the architect designed it in four small parts. Part 7h-1 is
  built (tests first), NOT YET REVIEWED: reading a wallet's or program's recent transactions list, and
  reading a program's accounts with a narrow filter, each answer checked field by field (a server that
  ignores a filter is caught). 96 deliberate bugs were planted: 91 caught, 5 cannot change anything (each
  reason written down). Part 7h-2 is built (tests first), NOT YET REVIEWED: reading one transaction, and
  checking a trial sale without signing anything (only an unsigned transaction can be sent for a check: a
  single non-zero signature byte is refused before anything leaves the bot). 84 deliberate bugs were
  planted: 73 caught, 11 cannot change anything (each reason written down). Both reviewers approved 7h-1
  and 7h-2 with notes (Nov 29, REVIEWS.md AD), and their fixes are in: a transaction must be the one asked
  for; a list of token holders must be of the right token; token balances are read only when unambiguous;
  error names come only from the official list, so a server cannot slip an address or a message into one;
  and a hostile answer can no longer slow the bot down. Both reviewers confirmed the fixes, and 7h-1 and
  7h-2 joined the main work. For you to know (no decision needed): when the bot checks whether a token can
  be sold, the data server sees which holder's wallet it tried. Next: parts 7h-3 and 7h-4. One question is
  open (the 30 minutes, above).
- Part 7h-3 is built (tests first) and REVIEWED (review AE, below): the bot's connection to the chain can now ask for
  those four kinds of answers, under the same request budget and checks as every other read. A wrong request
  made by the bot's own code is caught and reported before anything is sent. Lines of text written by the
  chain's programs are kept in a form that can never be written into a message or a log by mistake. 28
  deliberate bugs were planted: all caught.
- Part 7h-4 is built (tests first) and REVIEWED (review AE, below): the live block feed can now also listen to the
  transactions that mention up to two chosen addresses (the FOMO signal's source in Phase 3). They are asked
  for only once the block feed itself works; if the server refuses one, only that one is off. Arrivals wait
  in a bounded queue (5,000, and at most about 128 MiB of memory since review AE) and never count as a
  sign that the block feed is alive. If the live feed's data ever uses up the room kept for selling, these
  extra subscriptions are switched off at once and come back only after 5 calm minutes. 82 deliberate bugs
  were planted: 81 caught, and the last one cannot change any result; one found a missing test, now added.
- Review AE (Nov 29, REVIEWS.md AE): both reviewers approved 7h-3 and 7h-4 with notes, and the fixes they
  asked for are in: the queue now counts what each arrival really costs in memory (a flood of tiny lines
  had cost about 20 times its size; now it fills the limit in 60 messages, about 85 MB); text written by
  other people's programs can no longer show up when the bot prints its data; each query is read once, so
  what is checked is what was sent; and every arrival is numbered, so a gap in the data can always be seen.
  44 deliberate bugs were planted in the fixes: all caught in the end (seven found weak spots, now tested).
  Both reviewers confirmed the fixes, and 7h-3 and 7h-4 joined the main work (95d6010). Their remaining
  notes are conditions for Phase 3 and the Phase 7 test run (CHAIN_DESIGN s.36).
- **Phase 2 as planned is done, but not all of the brief's Phase 2.** Built, reviewed and in the main work:
  money units and math, the ledger, the risk engine and its hard limits, your settings, the database and
  its safety checks, and the read-only connection to the blockchain with its clock check. Not built yet,
  though your brief lists them in Phase 2: the paper engine (the part that pretends to trade and records
  the result), execution in simulate-only mode, decision logging, and basic Telegram.
- Your answer of Nov 29 is recorded as D19: one bad clock reading stops new buys for 30 minutes, and a
  second within them halts (as built, no change).
- Before Phase 3: four guard-hook fixes (REVIEWS.md A). No lint script yet: eslint is
  deferred until it is reviewed.
- For you to do: make the GitHub repository private; send the Helius email when you like;
  before Phase 7, turn on GitHub 2FA.
- Progress, roughly, by building effort: Phases 0 and 1 done; Phase 2 as planned done (settings,
  accounting, the risk engine, the storage files, the approval transactions, the start-up checks, the
  daily money check, the bot's settings step, your setting commands, and the chain connection with the
  clock check and the transaction reads, all reviewed and in the main work), with four parts of the
  brief's Phase 2 still to build (the paper engine, simulate-only execution, decision logging, basic
  Telegram; the estimate already counted them as work left); the whole build about 41%. At the pace so far
  (Nov 4 to Nov 29), building takes roughly 6 more weeks (5 to 9), and proving an edge on paper at least
  1 to 3 weeks more: at least 50 closed paper trades over at least 7 days per strategy before any live
  decision.
- Unproven: whether any strategy makes money. Nothing has run on paper yet.
- Nov 29 evening, your decision D20: the four missing parts of Phase 2 come first, as step 8; its design
  is docs/ENGINE_DESIGN.md, and its first part (8a, the database tables for paper fills) was half written.
- Nov 30: a session on another branch found five small improvements in a second, parallel version of the
  live data feed and carried them into the main work (review AF, both reviewers approved, merged 8ec34eb).
  Told that Phase 2 was complete, you said "start", and it wrote the Phase 3 design and its research. A
  third session that day, on a third branch, redid the same feed work once more.
- Nov 30 late: the three branches were joined into one. The newest reviewed code (the main work, 8ec34eb)
  was kept whole; the duplicate feed work stays in history only. D20 stands, so step 8 comes next, and the
  Phase 3 design waits for after it (it also needs an update to its own research first).
- Nov 30 night: 8a finished. Its planted-bug run caught 45 of 46 bugs; the one that slipped through got a
  test. It also showed that a few bad values were refused only halfway through saving a trade's record;
  now every check runs before anything is saved. Next: 8b, the decision log.
- Nov 30 night: 8b, part 1: the safety filter that every log line and Telegram message will pass now also
  refuses very long texts unread, finds a recovery phrase written in capitals, numbered or with commas
  (using the official list of 2,048 words), and can spot text that looks like a wallet address.
- Nov 30 night: 8b finished. Every decision now has its own line in a daily log file (numbers and short
  codes only, never someone else's address); a line that breaks a rule is replaced by a short marker, and if
  the log cannot be written, new buys stop until a restart. Next: both reviewers check 8a and 8b.
- Dec 1: the reviewers approved 8a and 8b with notes, and their fixes went in. A small mistake in the log
  was found and fixed (it expected the bot's ids in a slightly wrong shape, so it would have written blank
  markers instead of real lines).
- Dec 1: 8c, the paper model: the exact rules for how a pretend trade is priced, how long it waits, what it
  costs and how often it fails (at least one time in five). It can never be made more generous than its
  minimums.
- Dec 1: 8d, the planner and the entry and exit steps: the bot reads the pool itself, sizes the trade with
  the same rules the risk engine uses, writes the order plan and asks the risk engine for permission. It
  also found a bug in older, reviewed code (a safety-stop reason in capital letters that the database would
  refuse) and fixed it.
- Dec 1: both reviewers checked 8c and 8d (review AH) and approved with notes. Their fixes are in: one
  checker now looks at every pool reading before it is used (a broken or tampered reading is refused instead
  of crashing anything); a sell's price only counts our own earlier trades in that same pool; a sell that
  cannot run is always reported, and five in a row raise an alarm; only the program's start-up file may open
  network connections; the log refuses the bot's private dice seeds. Next: both reviewers re-check these
  fixes, then 8e (the pretend sending and the booking of each trade).
- Dec 1: both reviewers re-checked those fixes and approved them with a few small notes, fixed the same day.
  8e, part 1: the pretend sender. It waits as long as a real send would, checks before every buy attempt that
  buying is still allowed, reads the pool again, prices the trade with the rules of 8c and charges every fee;
  if anything looks wrong it books nothing at all and the order is later failed at its worst-case cost. Next:
  the booking of each pretend trade (8e, part 2).
- Dec 1: the owner accepted a written "go ahead" from a Helius team member on Helius's Discord as the answer
  to the terms question (D21); nothing else changed with it. 8e, part 2a: the booking of each pretend trade
  (T3). One database step books the result, then reads the books back and checks them to the lamport; any
  difference undoes everything and stops new buys until the owner looks (selling goes on). A random test also
  found a tiny rounding slip in the 2x-cost check of 8c (no money effect); fixed. Next: the paper step that
  ties the pretend sender and the booking together (8e, part 2b).
- Dec 1: 8e, part 2b: the paper step. A pretend trade now runs end to end in the tests: the strategy's wish,
  the risk check and its permission slip, the slip used once, the pretend send (which checks before every buy
  attempt that buying is still allowed: no KILL, no halt, no pause, no daily stop, no alarm on that token),
  the booking checked to the lamport, and the log lines. A sell is priced with our own earlier buy in the pool,
  so a buy and its sell lose at least their costs, as in reality. Next: the self-check of the books (8f), then
  both reviewers look at 8e and 8f together.
- Dec 1: 8f, part 1: the self-check of the books. At start-up, any pretend order a crash cut off is booked as if
  every allowed attempt failed (the most pessimistic outcome); every 5 minutes the books are checked against
  themselves (money in and out, every fee line, every trade against what risk approved), and any difference
  stops new buys until the owner looks. Not yet switched on: nothing starts the bot yet. Next: the daily limit on
  failed-exit fees (8f, part 2).
- Dec 1: 8f, part 2: the daily limit on failed-sell fees, as the risk policy you approved says. Each position may
  burn at most 3,375,000 lamports (about 0.0034 SOL) on sells that fail in one Athens day; after 2 Athens days
  without a sale that works, the bot stops trying by itself and leaves it to you. Until now a stricter stand-in
  limit (the same amount over the position's whole life) held; the new rule allows at most twice that before the
  2-day stop. Tested on real pretend orders, across midnight and the clock-change day. Next: both reviewers look
  at 8e and 8f together (review AI).
- Dec 1: review AI: both reviewers approved 8e and 8f with notes. The main one: a pretend order whose "sent" mark
  failed could sit forever and block every later sale of its token; the self-check now fails such an order after 2
  minutes, charging every fee it could have cost. Also: a clock moved back past midnight no longer gives a fresh fee
  budget; a buy stops between attempts if you switch its strategy off, pause it, or ban the token; a malformed order
  can no longer crash the step. All fixed and tested. Both reviewers re-checked and approved the fixes; one tiny
  note (a broken sell order was filed under the wrong heading in the alarms) was fixed the same day. 8e and 8f are
  done and reviewed. Next: 8g, the basic Telegram connection (its official rules are checked again first).
- Dec 1: 8g, part 1: the first Telegram pieces, not yet connected to anything. Telegram's official rules were
  checked again (version 10.5). The bot's one door to Telegram can send only three kinds of request, never shows the
  bot's password-like token in any error, and quits reading anything too big. The reader of incoming messages takes
  only the fields it needs and ignores new ones Telegram adds; the owner check lets through only you, in your own
  private chat, and drops everyone else without a word or a trace of what they wrote. A finding: a debugging switch
  of Node.js (NODE_DEBUG) would print the token on every request, so the bot will refuse to start when it, or three
  similar switches, is set. Tested with a fake token in real processes. Next: part 2 (saving the pairing and the
  Telegram data), then 8h, and the reviewers look at 8g and 8h together.
- 2026-12-01 (night), step 8g part 2: the database now has a place for Telegram's records. Your Telegram id once you
  pair; the pairing code only as a fingerprint (the code itself is shown once on the server and stored nowhere), which
  dies after 10 minutes or 5 wrong tries; where the bot is in reading your messages; your pending confirmations (each
  for one action, 60 seconds, one tap); and the queue of messages to you (repeats of one alert folded into one line
  with a count, at most one per 10 minutes, the queue capped at 500). The database itself refuses the dangerous
  changes: only the server can issue a code, only a matching code can change who the owner is, and nothing can
  unpair. Every message text is checked again for secrets and addresses before it is stored. Next: 8h (the commands
  and the Telegram loop), then the reviewers look at 8g and 8h together.
- 2026-12-02, step 8h part 1: the bot can now read your commands (only the exact forms of the commands planned for
  now; anything else, /kill or /withdraw included, is simply unknown to it) and can gather everything that explains
  one trade for /why, or the last few for /trades, straight from its records. Next: the message texts and the
  handler that answers your commands (part 2), then the Telegram loop itself (part 3).
- 2026-12-02, step 8h part 2: the bot can now write every reply you will read (plain text, SOL shown exactly, a token
  only as its first and last four characters, never more than one message) and answer your commands: the read-only
  ones at once, and /set, /rollback and /resume only after you tap Confirm within 60 seconds (at most three confirmed
  changes in ten minutes). A reply that would hold anything secret-looking or an address is replaced by "text
  withheld". Found and fixed on the way: one in eight of the bot's own ids looked like an address to its own filter,
  so it now draws such an id again. Next: the Telegram loop itself (part 3), then the reviewers.
- 2026-12-02, step 8h part 3: the Telegram loop: it fetches your messages one batch at a time (remembering where it
  stopped before acting, so a crash can lose a command but never run one twice), pairs you with the code from the
  server, passes your commands to the handler, sends replies and alerts one at a time, slows down a flood, and if
  Telegram is unreachable for 30 minutes it stops new buys until Telegram has worked for 5 minutes. If another copy of
  the bot reads your messages (a leaked token), it stops reading and tells you. Nothing starts it yet: that comes
  with the bot's start command. Next: both reviewers look at steps 8g and 8h together.
- 2026-12-02, review AJ: both reviewers approved steps 8g and 8h with notes. The two that mattered most are fixed:
  "Telegram down" now watches each direction (if your messages stop arriving for 30 minutes new buys stop, even when
  the bot can still send), and the bot now refuses to start if the computer is set up to skip the security
  certificate checks or to go through a proxy, which could expose the Telegram token. Five smaller ones are fixed too.
  Next: both reviewers re-check the fixes.
- 2026-12-02, review AJ re-check: both reviewers approved the fixes, with notes. Fixed at once: the part that turns
  alerts into Telegram messages could, in a rare fault, lose every waiting alert or freeze the bot; now it drops at
  most one alert per try and always finishes. "Telegram down" is now worked out fresh every time it is asked. The bot
  also refuses to start if Node is told to trust the computer's own certificate list (an antivirus or a company proxy
  could then read the Telegram token). Next: step 8i, the "2x costs" shadow.
- 2026-12-02, step 8i: the "2x costs" shadow. Every paper trade now gets a twin that makes the same decision but pays
  every cost twice (fees, waiting, failure chance, the pool's depth). The twin never trades and never touches the books;
  it only leaves a record that is never better than the real trade. Fixed, pessimistic rules turn those records into a
  "2x profit" per trade (a twin that missed a losing trade still takes the loss, and gets nothing from a missed winner).
  Before any strategy can go live it must still make money at 2x costs. One choice was made along the way: the twin
  fails its price limit only when the market itself moved past it, not merely because its costs are doubled; otherwise
  the twin would almost never trade and the test could never pass for any strategy.
- 2026-12-02/03, review AK: both reviewers approved the step 8i "2x costs" shadow and the previous fixes, with notes.
  One reviewer ran 300,000 random trades and never saw the twin do better than the real trade. Fixed: saving the
  twin's record is tried once only (retrying could freeze the bot for up to half a minute while it should be
  selling); the bot now refuses to start unless Node is told to forbid turning text into code, and the code checks
  ban the commands that do it; the check that keeps the bot from trusting a Telegram message it did not verify itself
  now catches more ways of fooling it; the twin's storage file may only add twin records. Next: both reviewers
  re-check these fixes, then a short summary and your OK before Phase 3.
- 2026-12-03, review AK re-check: both reviewers approved the fixes, with small notes, and review AK is closed. Fixed at
  once: one test now also checks that a "database busy" report from the 2x twin really reaches the bot's fault
  counter; and the code checks now also block the remaining ways Node could turn text into code that the start-up
  setting does not stop (loading modules from text, the interactive console, an internal Node door), and keep the
  twin's storage file from calling any other storage code. Some deeper checks on fake Telegram messages are scheduled
  before the Phase 3 commands, as the reviewer asked. That completes step 8: Phase 2 is built.
- Dec 6: Phase 3, part 3a: small changes to how the bot talks to the blockchain, before the safety checks are
  built. Background reads (like the crowd-flow data) can no longer take the room a safety check needs right before
  a pretend buy; a failure of a background read no longer counts toward the error alarms; a token whose test sale
  writes far too many log lines is simply rejected, without blaming the data provider; every answer now says
  whether its age could be checked; the clock check ignores a reading that is ahead of the live feed; the holder
  check can now find every holder of a Token-2022 token; and a new alarm (CLUSTER) stops new buys if the bot
  cannot confirm it is on the real Solana network. Next: part 3b, then both reviewers look at 3a and 3b together.
- Dec 6-7: Phase 3, part 3b. First the researcher settled the last open question about the exact form of the log
  lines a Solana transaction writes. Then, tests first: one strict reader of those log lines (it tells which program
  ran inside which, and which one failed and with what error code, and refuses anything that does not fit); a check
  that stops any wallet address of another person from being saved, logged or sent, run before every Phase 3 record;
  the shape of the short throw-away labels that stand in for other people's addresses while the bot runs; and a fix
  in the live data connection: if it keeps receiving more data than its share for a full minute, even after dropping
  the extra log feeds, it now reconnects (at most once in 5 minutes). New code checks keep each piece in its place:
  only the safety check may run test sales, only the log reader may read log text, FOMO's addresses live in one file.
- Dec 7, review R1 (parts 3a and 3b): both reviewers approved, with notes. Fixed, tests first: a log the reader
  cannot follow now gives nothing at all (before, an error in it could have been taken for a scam token's); the check
  that keeps other people's addresses out of the bot's records can no longer be fooled by a list with a gap and a
  hidden extra name; the code checks now also ban the ways Node could run code in another process or thread, or load
  native code; the log reader no longer builds a quarter of a million empty pieces when a hostile node sends a line of
  spaces; and one comment claimed too much (a flooding data node is not stopped by the reconnect: the bot then simply
  refuses every buy, which is safe, and an alarm on repeated reconnects comes in a later part). Two more notes are
  scheduled for the parts that first need them. Next: both reviewers re-check these fixes, then part 3c.
- Dec 7, the R1 re-check: both reviewers approved the fixes, so review R1 is closed. Their small notes: three are
  scheduled for the parts that need them (how the safety check and the crowd-flow reader treat a log the reader could
  not follow, and what happens when a record holds something that looks like a secret). Fixed at once: the code checks
  now allow only six named parts of Node (files, paths, cryptography, the process, the database, utilities) and refuse
  everything else, so a part Node adds later cannot slip through; the bot will refuse to start unless Node is told to
  ignore the signal that lets another program on the same computer open a debugger inside it (checked on Linux; not
  yet on Windows); and the file that reads log lines may not hand that reader out under another name. Part 3c has
  started: the researcher is checking the exact layout of pump.fun's and PumpSwap's records and how each rounds.
- Dec 8, part 3c research and its first piece (3c-1). The researcher read pump.fun's and PumpSwap's records straight
  from the chain (about 600 read-only calls) and checked how the chain rounds each trade. That found two small errors
  in the bot's own price math, both in the bot's favour (a PumpSwap sale's fee taken from the wrong side, up to 0.11%,
  and one lamport on a pump.fun sale); no paper trade had run, so nothing was affected. 3c-1 replaced the math with
  the chain's exact rules, fee part by fee part, and paper now charges the real PumpSwap fee (0.30% to 1.20% by the
  coin's size) instead of always 1.25%. When the bot cannot be sure which fees apply, it prices every possible set
  and takes the worst. All 148 saved real trades come out equal to the lamport on the new math.
- Dec 8-9, part 3c-2: readers for the raw records. Each turns the bytes of one record into checked numbers, or says
  "unreadable" (the bot then does not trade) or "newer layout than I know" (the bot then waits for an update). One
  reader each for a pump.fun coin's curve and the global settings, the fee tables, a PumpSwap pool and its settings,
  and the standard token records; plus the address maths that tells where a coin's records must live, done exactly
  as the Solana network does it (two details of the first design were wrong against the network and are fixed). Read
  on every saved real record: all 66 curves and 62 pools read, and each of the 27 pools that a coin's own move from
  pump.fun created sits exactly where the maths says it should.
  Nothing calls these readers yet: the next piece (3c-3) wires them to the live data.
- Dec 9, part 3c-3: the bot's pool reader. It asks the chain for a coin's pump.fun curve, or its PumpSwap pool with
  the pool's two vaults, the coin's record and both fee tables, all at one moment, and turns them into the numbers
  paper trading prices on, or refuses. It refuses anything it cannot be sure of: a pool not made by pump.fun's own
  move, a pool for another coin, a pool not traded against SOL, a venue switched off, a record newer than it knows,
  numbers that do not add up, a fee above 49.99%. It gives up after 6 seconds whatever the network does, and never
  accepts an answer older than one it has already used. For the fee, it lists every set that could apply (pump.fun's
  launch-moment tax, a creator's own rate, the PumpSwap tier near the coin's size) and paper pays the worst. On the
  saved real trades, the chain's own fee was on that list every time it was a plain trade in that pool. Nothing uses
  the reader yet: the engine's run loop (part 2) will.
- Dec 9, part 3d's research and design: the safety check a coin must pass before any paper buy. The researcher read
  how Solana's newer token program stores a coin's special features, and five real pump.fun coins: each carries only
  the name-and-picture data pump.fun writes. So the check will refuse every coin with any other special feature, a
  transfer tax at 0% included. It also found that an old way of giving up a coin's powers left the key's bytes in
  place: the bot reads only the on/off marker, as the network does, so those coins are not wrongly refused.
- Dec 9, part 3d-1: four new safety limits in the bot's hard bounds, with the owner's OK at the permission prompt:
  the largest 10 holders' share (10% to 50%), the creator's share (0% to 10%), the least money a pool must hold
  (1 to 2,000 SOL) and the loss a test sale may show (0% to 5%). The AI may only make them stricter, and while real
  trading is on, making one looser waits 24 hours, as the risk limits do. No existing limit changed.
- Dec 13, part 3d-2: the holder check. Before a paper buy, the bot will list every wallet holding the coin, check
  that their balances add up exactly to the coin's supply, and refuse the coin when the 10 largest holders (the
  pool itself left out) or the coin's creator hold too much. Only numbers leave the check, never anyone's wallet.
  The tests, written without looking at the code, found two small mistakes in how the verdicts were reported
  (a creator verdict after a refusal, and a missing number read as zero); both are fixed.
- Dec 13, review R2's fixes (parts 1 to 3): the two reviewers had approved the price math, the account readers and
  the pool reader, with notes. Fixed now: a big test pool that might have been copied from a real one is replaced by
  made-up numbers; the account readers can no longer crash on strange input; a 355-byte account (the size of a
  shared-signature account, never a coin) is never read as a coin or a holder; one bad slot number from the
  network can no longer block reading a pool; and a coin with no recorded creator is priced with every fee it might
  really pay. The rest are written down as conditions for later steps.
- Dec 13, part 3d-3: the coin check. Before a paper buy, the bot reads the coin's own record byte by byte and
  refuses it when anyone can still print more coins or freeze wallets, when it carries any special feature other
  than pump.fun's name-and-picture data (a transfer tax at 0% included), when its name data can still be changed,
  or when it is a "mayhem" coin (pump.fun's double-supply kind). Only numbers leave the check, never a wallet or the
  coin's text. The tests, written without looking at the code, found no mistake. A fresh look at 160 real pump.fun
  coins from today: every normal one passes, every mayhem one (59% of them) is refused for that reason alone.
- Dec 14, review R2 closed: two fresh reviewers read all of part 3d and the earlier fixes. Both approved, with
  notes; nothing could lose money, leak an address or let an unsafe coin through. Fixed: two places that could
  still trip over deliberately strange input from our own code, and one missing test. Four notes became
  conditions for later steps (above all: the coming safety step must let a coin through only when every check
  said yes).
- Dec 14, the plan for part 3e and a fresh look at the chain: the architect designed the rest of the safety check
  (the program-version check, the cost check, the check list, the verdict store). A read-only look at live data
  found that pump.fun's and PumpSwap's programs are unchanged since Dec 4, that no new-style pump.fun coin has a
  second name record, and that Solana's account rent has fallen to about half (the bot always asks the network for
  it, so no amount was ever wrong). A first buy on each venue also leaves a small account (about 0.0007 SOL) that
  the venue keeps until we close it; the cost check will count it before any paper trade (Phase 4).
- Dec 14, parts 3e-0 and 3e-1: the cost check. Before a paper buy the bot will add up everything a round trip would
  cost (both venue fees, our own price impact, a 1% slippage margin each way, network fees at the highest allowed
  settings with failed attempts included, part of the account rent) and refuse a trade whose costs pass 5%; it also
  finds a pool's smallest trade that passes. It prices exactly as the paper trades do, so the two can never disagree.
  The tests, written without looking at the code, found two small mistakes (a very large cost limit refused, and a
  huge cost shown rounded); both are fixed. Honest result: with today's limits a coin still on pump.fun's curve just
  fails (5.02% at our largest trade of 0.06 SOL); coins on PumpSwap can pass. Also fixed: the bot's note of the
  expected rent, so it no longer raises a warning on every rent reading.
- Dec 14, part 3e-2: two more safety checks. First, a program-version check: every 10 minutes at most, the bot
  reads which version of pump.fun's, PumpSwap's, the fee program's and the token program's code is live. If one
  changes, the bot stops judging coins on the venues that use it until we have checked the new version and restarted.
  Second, the name-record check for older-style coins: their name and picture must be locked for good, or the coin is
  refused. The tests were written without looking at the code and found two small differences in how a damaged record
  is reported (both were refusals either way); the planted-mistake run caught all 114 after five extra tests.
- Dec 15, part 3e-3: the safety check itself. The pieces built so far now run together, in a fixed order, as one
  check per coin: program versions, the venue and its pool, the token's settings, its name record, its age, the
  pool's size, the cost rule, the holders, and last a test sale. It stops at the first refusal, says which check
  refused and why, and never lets a wallet address into its answer. Answers are remembered for a short time (one
  minute for a pass, five for a refusal, 30 seconds for an error), at most 20 coins wait in line, and a program
  change clears what was remembered. Honest state: the test sale is not built yet (3f) and the bot does not yet know
  when it first saw a coin (3g), so today every coin is refused, on purpose. All 225 tests, written without looking
  at the code, passed on the first run; the planted-mistake run caught 119 of 128 at first and all 128 after eight
  extra tests (the ninth mistake changed nothing: the line it touched was redundant and is gone).
- Dec 16, part 3e-4: the 5% cost rule now also guards the last step before a paper buy. The safety check only knew
  the pool's smallest trade that passes; the bot's final risk check now prices the exact size it is about to buy,
  on its own fresh pool reading, and refuses the buy if the round trip would cost more than the rule (or if it
  cannot be priced). It only adds a refusal, never touches selling. Today this refuses every buy on purpose,
  because one cost (the rent pump keeps per wallet) is still undecided. The tests, written without looking at the
  code, passed on the first run; the planted-mistake run caught 28 of 29 (the one left changes nothing: a check
  that another check already implies).
- Dec 16, the test-sale design (3f) and its first part (3f-1). The architect designed the "test sale": before the
  bot would buy a coin, it asks the network to pretend a real holder sells, without sending anything, to catch
  coins that cannot be sold. A read-only research pass then pinned down exactly where each number sits in the
  receipts pump.fun and PumpSwap write for a sale, and found two things the design had wrong (on some coins part of
  the seller's money goes to a rewards account, not the wallet; and one pool number must come from the receipt
  itself, not an older reading); both were fixed before any code. Part 3f-1 built the small pieces: two new fields
  read from the venues' settings, the addresses the sale needs, and the reader of the two receipts. Nothing uses
  them yet. The tests, written without looking at the code, passed on the first run; the planted-mistake run caught
  68 of 70 at first; one gap was real (a copy of the input that no test checked) and got a test; the one left
  changes nothing.
- Dec 16, part 3f-2: the builder of the test-sale transactions. It writes, byte by byte, the three kinds of sale
  (two on pump.fun curves, one on PumpSwap with the wrapping and unwrapping of SOL around it) exactly as the
  research recorded them, unsigned, for the network to simulate only; it can never sign or send anything. It
  refuses rather than guesses (a wrong account, a special "mayhem" coin, a creator that does not match). The tests,
  written without looking at the code, rebuild each transaction from the design's tables and match the sizes seen
  live; all passed on the first run; the planted-mistake run caught 60 of 65, and the five left change nothing
  because a second check refuses the same input.
- Dec 20, part 3f-3: the test sale itself. Before a paper buy the bot picks up to two ordinary holders of the coin
  at random (never the creator, never one of the ten biggest), checks their wallets can afford the sale, builds the
  sale with part 3f-2's builder and asks the network to simulate it, nothing more. It then reads the result: a sale
  the token blocks is a honeypot; a sale that pays less than the bot's own maths expected, by more than the
  allowed margin (5% at most), is refused; anything it cannot explain is refused too. If its own sale keeps failing for reasons that look like its
  own mistake, it raises a flag for the owner. The tests, written without looking at the code, found one small
  naming problem; the planted-mistake run then caught 131 of 144, which showed ten real gaps in the tests (most
  hidden because a second holder or a later run covered them). 18 new tests closed them, and a second run caught all
  11 it tried. Nothing uses the test sale yet; the next part plugs it in.
- Dec 20, the live check and part 3f-4. The researcher ran the finished test sale, unchanged, against the real
  network, only asking it to simulate: 7 test sales on 6 real coins, on both pump.fun curve kinds and on PumpSwap,
  all passed, each paying exactly what the bot's own maths expected. On 8 of 14 coins it found nobody outside the ten
  biggest holders with enough tokens to test with, so those coins would be refused; that is the safe side, and the
  paper soak will measure how often it happens. Four small differences go to the next review. Then part 3f-4 plugged
  the test sale into the safety check. It still never runs in practice: every coin is refused earlier on purpose, until
  the bot learns each coin's age (3g) and the cost of the rent it keeps. The tests, written first, passed on the first
  run, and the planted-mistake run caught 19 of 19. Next: an independent review of everything since the last one.
- Dec 20, review R3 and its fixes. Two fresh reviewers, one for money safety and one for security, read everything
  built since the last review (the cost check, the safety check, the test sale and its wiring). Both approved, with a
  few small findings and nothing that could lose money or leak anything. Fixed the same day, tests first: the test
  sale's report no longer guesses the kind of sale before it has read the coin; a forged byte array can no longer
  pass the account-bytes check; the architecture test now also catches the transaction-simulating client hidden inside
  a container; and two worked numbers in the risk policy were corrected (the fee reserve is about 0.027 SOL with four
  positions, not 0.015; the real rule was already the stricter one). The other notes are written down for the steps
  where they belong.
- Dec 20, research for step 3g (reading FOMO's live trades). The researcher listened to FOMO's public on-chain
  activity for about an hour and a half, read-only: about 4 FOMO transactions a second, about 60% of them trades on
  pump.fun or PumpSwap that the bot can read in full. It found what the design had wrong: one trade record kind has
  an extra text field, 4 in 10 pump.fun trades are paid in a token other than SOL, a route through several pools
  writes several records at once, and one router (about a quarter of trades) hides who the trader is. The biggest
  surprise: in our test machine the live connection dropped 34 times in the hour, losing about 10 seconds each time.
  Whether that also happens on the server is not known yet.
- Dec 21, the design for step 3g. The architect turned the findings into a detailed plan in seven parts, each to be
  tested first. Trades whose trader cannot be told apart count as trades without a trader. A minute window counts as
  complete only when a separate check of FOMO's recent transactions shows at least 95% of them arrived. And crowd
  flow stays switched off until the connection's drop rate has been measured on the server. One question for the
  owner: let that check read 1,000 recent transactions instead of 100 (free, no money involved).
- Dec 21, part 3g-1: reading FOMO's trade records. The bot can now turn each pump.fun and PumpSwap trade record in a
  FOMO transaction into numbers: which coin, buy or sell, how much, paid in SOL or another token, and whether it was
  one stop of a route through several pools. It also knows the full list of the two programs' other record kinds, so
  a record it has never seen stands out, and it can name the two big routers FOMO uses. The tests, written without
  looking at the code, passed on the first run; the planted-mistake run caught 43 of 45, and the two left change
  nothing (one was caught once made stronger). Nothing uses these readers yet.
- Dec 21, part 3g-2: three small building blocks. A tool that turns another trader's address into a short code that
  means nothing after a restart, so no one else's address is ever kept; the list of FOMO's own three addresses; and a
  book of when the bot first saw each coin, which the coin-age check will use. The tests found one way to fool the
  book that the plan had missed (a modified copy of it could claim an earlier time), now closed. Nothing uses these yet.
- Dec 21, part 3g-3: one FOMO transaction as a trade. The bot can now read a whole FOMO transaction and say which coin
  was bought or sold, for how much, through which router, and whether it is a trade to count or one to leave out (a
  failed one, one stop of a longer route, a trade with no fee). The tests caught a mistake in the plan: a trade paid in
  another token could have been counted as SOL. It is now held apart until the bot knows what it was paid in. The
  planted-mistake run caught 60 of 62, and the two left change nothing. Nothing uses this reader yet.
- Dec 22, parts 3g-4 to 3g-6: reading the live stream and counting the crowd. The bot can now turn each batch of FOMO
  transactions into trades, remember when it first saw each coin, and write down every moment in which something may have
  been missed (a dropped connection, a message cut short, a number that skips). From the trades it counts, per coin and
  over 1, 5 and 15 minutes, how many people bought and sold and how much one buyer or one repeated amount dominates (the
  usual signs of a fake crowd). A count is used only when nothing was missed, or when a check against the chain shows that
  almost nothing was. It also learns FOMO's usual pace and warns when it looks wrong. That warning is on by design until
  we have measured, on the machine the bot will run on, how much of the stream gets lost. The tests found six mistakes in
  the first version of the code and four weak spots in the plan; all are fixed. Nothing uses these parts yet.
- Dec 22, part 3g-7: joining the pieces. The safety check's rule "we must have watched a coin for 3 minutes before
  touching it" now uses what the live stream really showed. Recorded streams, replayed at normal and ten times the speed,
  with messages repeated or out of order, give the same counts. And a test proves that nothing we hand on for writing
  down holds anyone's address. Next comes the part that switches the live reading on.
- Dec 22, step 3h, the plan: giving the bot its pulse. The plan says what the bot checks every second (is the data fresh,
  is the clock right, does the free data server answer, was a trading program changed), when that stops new buys, and how
  long it waits after each problem (at least 5 minutes, and about 10 minutes after every start). Selling is never blocked
  by these checks. One finding to watch: on our test machine the connection drops about 34 times an hour, and at that rate
  the bot would be waiting nearly all the time. How often it drops on the real server is measured before anything else.
- Dec 22, part 3h-0: the check for lost trades may now look back 1,000 FOMO transactions at a time, as the owner agreed.
- Dec 22, part 3h-1: every question the bot asks the data server now leaves a short note (answered or not, and why), which
  the coming health checks will count. And a trade we saw but could not read now counts as missed, not as "nothing there".
- Dec 22, part 3h-4: a timetable for the bot's questions to the free data server (is this the right chain, what time is it,
  what does an account cost, which FOMO trades did we miss). Two simulated days with random trouble never broke a limit.
- Dec 22, part 3h-2: the bot's safety switches. If its data is late, its clock is off, the data server blocks it or a program
  it trades on changes, it stops buying at once, and starts again only after five calm minutes. Selling never waits for them.
- Dec 22, part 3h-3: the bot's messages. It tells you when a safety switch stops buying and when buying may start again, and
  warns about other trouble, but never repeats the same warning within ten minutes. It also counts why coins were turned down.
- Dec 22, part 3h-5: the bot's eyes, put together. One part now does all the watching: it listens to the chain, asks the free
  data server its questions on time, checks what it missed, and says whether buying is safe. In tests it ran for two make-believe
  hours without breaking a limit. Nothing starts it yet.
- Dec 22, the reviewers' fixes: the bot now notices trades the data server never sent, stops at the first strange event of a
  trading program, learns what is normal only from good hours, ignores look-alike pools, and cannot be drowned by a flood of
  messages (a flood used to be able to block it for 21 seconds; now for about a fifth of a second).
- Dec 22, part 3h-6: the eyes joined to the engine. The bot's engine may now approve a buy only while its watching part has been
  healthy for ten minutes; selling never waits for that. There is also a trial run that only watches and counts: it has no
  wallet, no storage and no way to place an order.
- Dec 23, the second review and the 30-minute trial: a pretend order can no longer use a price from before it was decided (it waits
  about a second longer), a hostile data server can no longer hold the bot up for eight seconds a minute, and coins that have left
  the launch market are recognised. The trial read all 10,263 messages that reached it, but the build computer's live
  connection kept dropping and about one FOMO transaction in eight never arrived, so it must be repeated on the real machine
  before any pretend result counts.
- Dec 23, step 3i, the plan and its first part: the bot will write down what each safety check said and how the ten busiest coins
  were traded, as notes for later tuning, never as permission to buy. No person's address is kept. First, a stricter test now
  makes sure that the parts behind the watch-only trial can never reach the bot's storage.
- Dec 23, part 3i-1: the three new tables in the bot's database, and a safe upgrade of an existing one: a copy is made first, and a
  power cut in the middle leaves the old file whole. A full month of these notes takes about 200 MB of disk.
- Dec 23, part 3i-2: the code that writes these notes and throws old ones away. It refuses any note that holds a person's address or
  anything like a password, and a test makes sure that no other part of the bot can read an old safety check as permission to buy.
- Dec 23, parts 3i-3 and 3i-4: the bot now writes these notes while it watches. A coin that passes the safety check can be bought only
  after that check has been written down. If writing is slow or fails, the notes stop for five minutes; selling never waits for them.
- Dec 23, part 3j: a second lock on your Telegram commands. The bot already checked that a message comes from you; now the part that
  runs a command also checks that the message really went through that test. Anything else runs nothing, stops buying and warns you.
- Dec 23, the reviewers on step 3i, and the fixes: after a restart the bot now waits until it has seen normal FOMO activity again before
  that activity may count as a reason to buy, and one coin with made-up numbers can no longer cost it a whole minute of notes.
- Dec 23, the plan for the last part of Phase 3: the program you start, the part that sells, and the Telegram stop commands. Its first
  step (3k-1) made paper sales slightly more pessimistic: selling in parts looked a little better than it would really be.
- Dec 23, part 3k-2: the Telegram stop commands. /pause stops new buys at once. /kill and /panic also stop them at once and then ask you to
  confirm: /kill can only be lifted at your PC, /panic sells everything. /sell sells one coin. The part that carries out the sales comes later.
- Dec 23, part 3k-3: before every sale the bot now checks, at the last moment, that a sale "by your order" really has your order behind it, and
  that it sells in the pool where the coin is held. Your own order also sells when the day's budget for failed sales is used up.
- Dec 23, part 3k-4: the rules that decide when the bot sells: your own order, a pool that suddenly loses its SOL, a loss of 35%, no price for a
  minute, or 30 minutes without a 10% gain. If a number is missing or broken, the bot sells too early, never too late. Nothing uses them yet.
- Dec 24, part 3k-5a: your own sell order now stops for a coin after ten failed sales, so it cannot burn fees for ever, and /status shows which of
  your orders still run. Also fixed: with a slow data server the bot could have thrown away a fresh price as "too old" and not sold.
- Dec 24, part 3k-5b: the part that sells. It watches every open coin once a second, starts a sale when a rule or your order says so, waits and
  tries again when one fails, and tells you when it cannot sell. The bot still does not start it: that comes with 3k-8.
- Dec 24, part 3k-6: the bot now asks for the chain's position every two seconds or so, so it can still sell when the live feed is gone. And it
  can test by a pretend sale whether a coin you hold can still be sold; that test stays off until one cost figure is settled.
- Dec 24, review R7: both safety reviewers approved the parts that sell. Fixed after it: if a data server lied about the chain's time, the bot could have
  refused every sale until a restart without saying so; now it tells you to restart it.
- Dec 24, part 3k-7a: the main loop that looks after the bot once a second: your emergency stop first, then the money, the books, the disk and the clock.
  If the PC slept, the bot runs late, Telegram is silent or the disk is full, it stops new buys and tells you; selling goes on. Nothing starts it yet.
- Dec 24, part 3k-7b: what you can see of the main loop. /status now says what stops new buys, whether the bot sees the chain, which coins cannot be sold now and how often it was restarted.
  If you mistype a stop, it answers "Nothing was stopped."; a question that a newer one replaced is not sent any more; every start and every safety stop goes into the log.
- Dec 24, part 3k-8a: the base of the programs you will type. Only one bot can run on one folder, even after a crash; your Telegram token stays hidden when you paste it;
  and your emergency-stop file is only removed when it is the one you were shown. No program uses this yet.
- Dec 24, part 3k-8b: four of the five commands you will type at the PC: .\fomo setup (once), pair, kill and reset-halt. kill asks nothing and works even when other things are
  broken; reset-halt makes you type a fresh code and never removes an emergency stop that was set while you were typing. The fifth, start, comes next.
- Dec 24, part 3k-8c: the fifth command, .\fomo start. The bot now runs as one program: it checks everything first, watches the chain, and stops cleanly with Ctrl+C (it waits
  up to 20 seconds for a sale that is on its way). It still buys nothing: that is Phase 4. Next is the safety review of all of this.
- Dec 24, review R8: both safety reviewers approve the main loop and the five commands. They found five things, all fixed: a token pasted together with other text could show up on
  the screen; a quick second stop was not told on the phone; one misleading error text; two small ones. Before your first run: the guard's new rules (your OK), then the checks on your PC.
- Dec 25: the guard on Claude is stricter (your OK): it can no longer read or change the bot's data folder, set your Telegram token, or start the real bot. New for you: `.\fomo check` tests your PC,
  and docs/RUNBOOK.md says step by step how to set up, start, stop and what to do when something halts. Next: you, at your PC.
- Dec 25, the bot ran here for one hour: it started, kept its books right and stopped cleanly. But the live data feed kept dropping, so it could not have bought anything. Whether that is only this test machine or the free feed itself, your PC will show.
- Dec 26: your first run on your PC. Pairing, pause, KILL and the restart all worked, and the bot ran 7 hours without a stop. But the free data feed breaks every minute or so, and one connection is not enough. Measured here: two connections together had no gap at all. That is the next step.
- Dec 27: the fix for the data feed. The bot now keeps three free connections open (two were not enough) and reconnects faster. The tests also found a second, bigger fault in the bot itself: every clock check made it
  lose track of the chain for a moment, and that alone blocked buying. Both are fixed; the safety rule is as strict as before. In a 25-minute run here buying was free of this block for all of the last 18 minutes. Next: one hour on your PC.
- Dec 27, later: more runs here showed that the good result above was partly luck: the block on old data came back now and then (it was off 77% of the time). The cause: all three feeds share one internet connection, and when that is cut they all drop together.
  The bot now reconnects almost at once when that happens. That should save about a third of these blocks, not all. Your one-hour test decides if more is needed. Helius' free plan is no good backup: its terms forbid personal use.
- Dec 27, evening: a new command, `.\fomo report`. It sums up the bot's last run in a few lines: what blocked buying, how long, and why. You paste that instead of long log lines.
- Dec 28: your PC ran the bot for almost 12 hours without a stop, and its books were always right. The block on old data was off 70% of the time (in the first night: never). It came back 21 times, each time because all three feeds were gone at the same moment. Next: test if a separate connection for each feed helps.
- Dec 28, later: separate connections were tested for 100 minutes and hardly help, so they were not built. The same test showed something better: with four feeds instead of three, all of them were gone at once only once in 100 minutes, where three were gone about three times an hour. The bot now keeps four. It uses more internet: about 10 GB a day instead of 8. In an hour's run here it never lost all feeds long enough to block buying.
  The free server did refuse 16 requests in that hour: strangers who share this test machine's address use up most of what it allows, and the bot's normal requests tipped it over (one was refused with the bot switched off too). The fourth feed is not the cause. The bot's own limit is set higher than the server's: to be fixed before live. Next: a long run on your PC.
- Dec 29: your PC ran the bot for almost 14 hours. Its books were always right, but it got no chain data for the first 8.7 hours, and after that the block on old data was off only 62% of the time. Not good enough.
  A real fault was found: the bot sent everything over one internet connection, and if that one goes silent without closing, it was never replaced. Tested with the real bot: the old version stayed blind, the new one is back in about 6 seconds.
  It fits your night but is not proven to be its cause. Next: the same long run on your PC. If it still falls short, a second data provider.
- Jan 1: your PC ran the bot for 75 hours. Its books were right all 901 times, but the block on old data was off only 39% of the time. So the fix of Dec 29 repaired a real fault, but not this one.
  The bot's normal questions to Solana's free server were answered all along; only its live feed fails. Tested side by side: that feed was up 25% of the time and was cut 38 times in 20 minutes, while another free server, PublicNode, was not cut once. Its rules allow bots and it needs no account.
  PublicNode has two weaknesses: its news is sometimes late (from almost nothing up to about 26 seconds), and it leaves out 2 to 3 trades in 100. So the bot will take the trades from there, ask for the missing ones separately, keep asking Solana's server for prices, and get a new rule that blocks buying when the news is too old. Next: building that.
  Also corrected: an earlier note said Helius' free plan is out because of its terms. You have their written yes (Dec 1); it is out because the trades alone would use more than its free amount.
