# Test plan (Phase 1 design)

How the bot is tested before anything is trusted. Invariant numbers refer to
RISK_POLICY.md section 15. Failure modes refer to ARCHITECTURE.md section 12.

## 1. In plain English

- The parts that touch money (amount math, accounting, risk limits, sizing) get their tests
  written first, and random-input tests try thousands of odd cases against every rule.
- Data decoding is tested against recorded mainnet data with every wallet, signature,
  blockhash and slot replaced by fakes, or against bytes we build ourselves.
- "Chaos" tests break things on purpose (dropped streams, rate limits, crashes mid-trade,
  a damaged database) and check that the bot stops new trades and keeps exits working.
- Tests can show the code does what we designed. They cannot show a strategy makes money:
  only the paper soak can, and only roughly.

## 2. Principles

- Tests first for `core/` amount math, `venues/` quote math, `portfolio/` accounting,
  `risk/` and sizing; each starts as a failing test (Phase 2).
- No network in unit, property, integration or chaos tests: providers, Telegram and
  Anthropic are in-process fakes (node:http for HTTP-level fakes). Opt-in `@network` tests
  are read-only, paced under the budget table, never in CI.
- No secrets: `tests/setup/no-secrets.ts`, loaded with `node --import`, makes the secrets loader throw (root `no_side_effects`
  pattern), so no test and no command Claude runs can load the owner's secret files.
- Deterministic: an injected clock (wall and monotonic), seeded random numbers (seed logged
  on failure), fixed fixtures. No `Date.now()` or `Math.random()` outside `core/clock` and
  `core/rng` (lint rule).
- Same code paths as production: tests construct the app through `app/` with fakes, never
  a test-only shortcut around the risk engine.
- Every bug fixed gets a regression test first. A limit is never changed to make a test pass.

## 3. Phase 2 order (tests first)

1. `core/units` and checked math: bigint brands (signed PnL separate), mulDiv, ceilDiv,
   rounding direction (caps down, costs up), bps conversion, u64 bounds, TEXT round trip.
2. `venues/` math: constant product (out, exact-inverse in, impact), pump curve on virtual
   reserves with the real-token cap and `complete`, venue-favoured rounding (port the root
   `costs/memecoin.py` cases), fee tiers by market cap from a decoded fee config.
3. `portfolio/` ledger: cost lines, cost basis, realized PnL (negative too), rent paid and
   refunded, equity with unknown and stale marks, unknown mints, deposits and withdrawals.
4. `risk/` engine and sizing: every limit in RISK_POLICY.md section 3 at, just below and
   just above its value; the fee-reserve arithmetic of section 3a to the lamport; flags;
   breakers; approval transaction T1 and tokens; reduce-only rules.
5. `config/`: HARD_CAPS and TUNABLE_BOUNDS enforcement, direction rules, versions, rollback,
   modes only in the flags table. Done in step 5a: the tables' values, bounds and freezing;
   every risk check given a config far above the hard values (and live caps, and a live entry
   without today's EUR caps) decides exactly as under the hard values, in unit tests and in the
   sizing, entry-block and approval properties, with planted bugs for each clamp. Done in step
   5b: the tunables (each rule pinned to s.12, strict checks, the stored form), /set, AI review
   and approval, /rollback, versions and the 24 h live loosening, at every boundary; properties
   over random command sequences for invariants 11, 15 and 24; planted bugs for each rule.
6. `storage/`: migrations, WAL, TEXT amounts, partial unique indexes, crash during write,
   quick_check failure. Done in step 6b (the core, no schema yet): the settings read back at
   open, foreign, missing, empty, damaged and read-only files; a transaction all or nothing
   (a throw, an async callback, nesting, a kept tx, a statement error the callback swallows,
   a ROLLBACK that fails, SQLite rolling back by itself after a full disk, a COMMIT that
   fails with the transaction kept or lost, busy between two handles and two processes, a
   process that dies mid-write); one checked statement per call, on every call (parameters,
   placeholders, first word, a refused PRAGMA or pragma_ function has no effect, REAL cells,
   duplicate columns, the 500-statement cap); scripts without transaction control or comments; the
   fragments pin the storage class outside STRICT tables; errors carry codes and never a
   bound value; owner-only copies; the migration runner (fresh only with the setup flag,
   no-op, edited, newer, foreign, broken, failing, two runners at once, damaged or orphaned
   data, the health check after migrating, the pinned version table); a property that each
   SQL CHECK accepts exactly what its codec reads (invariant 7); 101 of 102 planted bugs
   caught (the one left is the disk sync of a copy, which only a power cut could show).
   Done in step 6c-1 (the schema): every table STRICT, amounts TEXT with their checks; the
   starting rows; the hard-limit copies equal config/caps.ts; every index, trigger and CHECK
   at its boundary (one position per token, at most 4, one buy ever, one exit in flight, a
   token used once inside its life, an order only with its consumed matching token, the entry
   count, live only by /golive, KILL and halts lifted only while the owner's own command is the
   newest audit row and came after the KILL or halt, decision D4 for the peak and streak
   halts); the migration text (literal RAISE messages, BEGIN and END paired, no NOT IN after a
   sub-expression) with canaries; the secret filter with fake canaries of every kind and
   hostile long text; the JSON codec (the reader takes only the writer's form; the walk runs no
   getter or proxy trap and stops early on a huge value). After review P, every reviewer probe
   is a test:
   - halts are never renamed, backdated, upserted or replaced, and KILL keeps its time, source
     and audit link;
   - audit ids and hashes come in order, and each action names its actor;
   - KILL and halts name the newest audit id: an older owner row cannot stand in, and a clock a
     year ahead, a year behind or at the largest timestamp blocks neither a KILL, a halt nor the
     owner's command (P-R1);
   - a token matches its approved decision, intent, position, mode and kind, and is used only
     while its position can take the order; a buy order spends at most its max spend;
   - pending changes, snapshots, bans, ledger modes and the move back to opening are each tried
     at their boundary;
   - the script check is tried with brackets, backticks, a single-quoted pragma_ function, and a
     settings change it then catches.
   Planted bugs: 159 of 161 caught. The two left are equivalent by design: the audit CHECK
   already does what they remove.
   Done in step 6c-2a:
   - The authorizer: a decision table over every action code and scope, and denials on the real
     connection when the wrapper and its text checks are skipped. The wrapper's own work still
     runs and the scope always comes back. A denial through the wrapper is `denied`.
   - The second-line script checks, tested on a stand-in without the authorizer.
   - The audit chain: ids, links and hashes recomputed in the test, and tampering with a detail,
     an action, an actor, a time, a hash, a link or a row found by the chain check, naming the
     row, never a value.
   - The flags: required rows, bad stored values, KILL and halts with their own audit rows and
     no second write, the pause and the low-equity stop, modes (demote, the gate), bans
     (lengthened, never shortened; only ended ones pruned) and the entry count up to 12.
   - The owner's and the server's writers: their actions and actors only, each command's own
     audit row, and a refused command that leaves nothing even when its caller catches it.
   - The architecture rules: constant SQL with the type checker, no conflict clauses, no `any`,
     no check-off directives, and the restricted writers. Each has canaries, and each canary is
     caught for its own reason.
   - Planted bugs: 98 of 99 caught. The one left repeats a refusal another check already makes.
   Added after review Q:
   - No write in the engine's file moves a safety time back: a test pins that file's exports; an
     earlier gate restart keeps the later start; demote writes its own audit row and starts the
     gate again; pruning keeps ended cooldowns and pauses a day (a clock a few hours ahead erases
     nothing); live only from paper, with nothing written when refused, and leaving live starts
     the gate again, even with a clock that stepped back.
   - Every ALTER TABLE form is refused through the wrapper, and leaves the table as it was.
   - The architecture rules: cli/ only from cli/; app/owner.ts reached by nothing yet; restricted
     files only through static imports, and their functions only called; which file writes which
     table and column, read from each call's SQL text (upserts, quoted names, prefixes, CTEs,
     aliases and a column set twice included); a database handle keeps its type (Reflect, Object.*, assertions,
     look-alike interfaces, structural parameters, unconstrained generics, spreads and
     destructuring are flagged). Every canary names the rule it expects, and the helpers are
     shown to refuse a case caught for another reason.
   - The flaky property test (rollbacks over random sequences) has a floor of 200: ten measured
     runs gave 303 to 388, and the old floor of 300 failed now and then.
   - A second flaky check, found in the full run (once in 31 runs): the plan re-check property's
     `inFlightSell` fault put a fixed 10,000,000 tokens in flight, which caused a refusal only
     when a sale nearly emptied the holding, so in a rare run it never did and the "every fault
     causes a refusal" check failed. The fault now puts exactly one token more in flight than
     the sale leaves room for (any for an account close), so it always refuses where it applies:
     0 failures in 40 runs, and a sale or a close that ignores the sells in flight is caught
     (`mut/run20.py`).
   - Planted bugs: 141 of 142 caught (the same equivalent one is left), every one added for a
     review Q fix among the caught.
   - After the re-check: each writer of the audit chain writes only as its own actors (one
     program per case, so one actor too many in any writer's set is caught); no `arguments` and
     no call of a value of type `any`. Planted bugs for these two rules: 9 of 9 caught.
   Done in step 6c-2b-1 (the config and the day state):
   - Version 1 only from the setup at the server, once; the history read back exactly as written
     (round trip through `nextVersion`, `withValue` and `decodeTunables`); a gap, an unknown author,
     text `jsonParam` never writes and a changed list that is no list of names refused on read.
   - The owner's config commands: each refusal alone, with nothing written even when a careless
     caller catches it (the author, the id, the undo, a version that changes nothing, drops a
     tunable or lists more or less than it changed, a waiting row from another value or source, for
     less than a day, twice, a cancel of nothing). Review R: a waiting row asked for before or
     after the command; a version dated before the active one or after the command, and dated as
     the active one while the clock is behind it; a set that leaves the waiting row of a tunable it
     sets, a tunable applied and queued at once, a rollback that leaves a waiting row.
   - The engine's due step: only the queued change, once due (a moment early refused), each wrong
     field alone; dated before the active version or after now refused, and as the active version
     when the clock is behind it; a stale row refused and dropped instead; the engine's own audit
     rows.
   - The day state: a full state round trip, walked one step at a time; the engine cannot lift the
     two-day halt; a row changed behind the bot's back refused; the resume and the reset restart
     the peak and the streak exactly as risk/daystate.ts does, and are refused while a jump is held
     or the equity is zero (the refusal names the mode).
   - Review R, the day-state guard, each refusal alone with nothing written: the day or stop day
     moved back or cleared; a streak below the stop days' count (the same stop day, the next one, a
     gap, after the owner's resume) or two days without the halt; a hold cleared without its
     confirmation, before the hold, over 5 minutes after it (risk/daystate.ts's own window, pinned)
     or above it; an acknowledgement moved, raised or cleared at any other time; the peak lowered,
     cleared, below the last equity, or in a withdrawal's shape; a new day's baseline below the
     higher of the last equity and the observation, or without a peak; the same day's baseline
     lower, or set again below that after a reset. A property test (200 random runs of 20 to 80
     steps) puts the risk module's own steps through the write: none refused, each read back.
   - risk/daystate.ts: a deposit leaves a reset baseline reset (review R).
   - Snapshots: one per millisecond, the nearest known one (older on a tie), kept a day.
   - Clearing KILL starts the recovery wait (decision D6).
   - The write rules for the four new tables, with canaries (review R: a waiting change deleted one
     at a time by its path; an INSERT into day_state; a snapshot DELETE from another file); the
     engine files' exports pinned.
   - Planted bugs: 66 of 68 caught; the two left repeat a check another one already makes.
     Review R: 61 of 62 caught; the one left is equivalent (a waiting row's day counted from its
     own time, which must already equal the command's). The re-check's notes: 9 of 11 caught; the
     two left only narrow a type.
   - Re-check of review R: a new day at zero equity; a day moved past the write's own day (one
     day early, far ahead), a new stop day that is not the state's own day, or while the clock is
     behind it; a day the clock is behind may stay.

   Done in step 6c-2b-2 (the book and the money path, STORAGE_DESIGN s.15):
   - The plan text: buy, sell and close round-trip to risk's own text and hash; the largest plans
     (about 1,030 characters) pass the secret filter; any other text of the same plan is refused
     (spaces, unsorted keys or tip keys, an amount as a number, a missing, extra or renamed key);
     a withdraw, a bad mode, amount or slot, an id of 64 characters or with a credential word. A
     property test (1,000 random valid plans) ties the record to canonicalPlan and planHash.
   - The book: the setup once (the server's row first, paper's one deposit, live at zero, the day
     state untouched); accounts and positions changed behind the bot's back refused by column; a
     stuck row refused on every read, never mapped; the opening at its boundaries (the held-back
     spend 0, 1, 0.07 SOL and one more; ids of 63 and 64; a mode without its account; an existing
     id; a second position on a mint; a fifth active one); the exit number (stale, the last one,
     opening and closed positions); abandoning exactly as ledger.ts, with a failed fee in the
     basis, before it opened, holding rent, and against each status of the buy.
   - Intents and decisions: each field and each optional column; inputs that nest, list, hold a
     fraction, an address, a getter, a symbol or another kind of record, or 33 names; the largest
     intent; an entry onto an existing position; an exit's mode and mint from its position and its
     number used up; each outcome against each intent kind, a null slot, an old config version,
     reasons empty, repeated or no codes.
   - Approvals: risk's own tokens; each token field against the text, the hash (also for a text
     that differs only where storage binds nothing), a buy's held-back spend, a refused or missing
     decision, a position in another mode or that cannot take the order; the MAC in no cell.
   - T2 through risk's own verifier: the order from the text; once only; each snapshot field, the
     slot edges and one past them, a clock behind the issue, an abandoned position, a buy above
     its token's spend (a tampered row), a snapshot whose plan object disagrees (the text wins).
   - Each write of the setup, a buy's T1, an exit intent and T2 failing in turn: nothing left.
   - A property test of random T1 and T2 sequences on SQLite: invariant 1 and the book's
     conservation after every step.
   - The write rules for the six tables and the restricted files (only the bound token store uses
     a token; only app/ writes the money path), with canaries.
   - Planted bugs: 78 of 81 caught; the three left repeat a check another line already makes.
   - Review S, each refusal alone with nothing written: reason lists that are not plain lists
     (their own map or toJSON, a proxy, a subclass, another prototype, a getter or hidden element,
     an extra or symbol property, a hole, a list-like object) for entry intents, exit intents and
     refused decisions; a decision whose outcome answers one way and then another is read once and
     stored as checked; a buy, sell or close plan for another mint than its position's, at the
     approval and at T2 (an approval row written by hand), also through risk's verifier; the paper
     bankroll at 1 lamport and at the 2.0 SOL sanity limit, one lamport more refused, the limit
     pinned to config/caps.ts; the token store's one importer, upserts and DELETEs on the money
     tables, a position closed from any status but opening (or with an OR, or with a comparison
     that continues the pinned start: `= 0`, `IS 0`, `IN (0)`, `<> 1`, `IS NOT 1`), and a
     position's amounts moved by any update but the abandon (canaries); a known slot of 0 for any
     decision (a stored 0 means unknown); an exit intent with an inputs time and an exit token for
     an exiting position (both had been reached only by some random runs). Planted bugs: run25's
     81 again on the fixed code plus 28 for the fixes, 105 of 109 caught; the four left repeat a
     check another line makes (or, for the order's values after the consume, cannot throw there).

   Done in step 6d-1 (the K gate in app/, STORAGE_DESIGN s.16.13):
   - The encoders: hex, base64 and base64url equal to Node's Buffer on the RFC 4648 vectors and on
     1,000 random byte strings; base58 on vectors from an independent implementation (leading
     zeros, 32 zero bytes, 32 bytes of 0xff) and on 1,000 random strings against a second,
     carry-based algorithm; bytes only, never changed.
   - The own-secret list: a registered key found in hex, base64 with and without padding,
     base64url and base58, in any case, inside JSON; a text secret as itself and in each encoding
     of its bytes; 'own-secret' last among the kinds; a refusal never repeats the text; 15 or
     1,025 bytes or characters refused; the same secret 40 times adds nothing; the forms past 32
     refused whole, earlier ones kept.
   - Randomness: a 32-byte key, a plain array of its own, new each call; an all-zero or short draw
     drawn once more, then refused, each draw wiped; ids of each kind in shape, 1,000 all different,
     never holding the key's forms; an id spelling a registered secret refused; the 8th refused draw
     fails closed.
   - The fault rules: every storage code, every app code, risk's hard-limit backstop, look-alike and
     hostile errors, each to its code, scope and alerts; the latch sticky and sorted; the sink per
     scope; the busy storm at the third refusal within ten minutes, once; a throwing alert sink or
     callback contained.
   - The slot feed: the cold start by two channels (whichever reports the higher first) and by one
     channel twice 500 ms apart; a wild first or second reading never adopted; the bound at its edge
     (from the same channel, so no agreement hides it); a held reading adopted only by another
     fresh channel within 150 slots; malformed readings and the alert once a minute; stale at
     2,001 ms; a clock behind; a smaller maxAgeMs; 1,000 random reports never throw; a throwing clock
     or alert sink contained; every option outside its range refused.
   - T2 and the authority, with risk's real verifier on SQLite: the order row from the snapshot and
     the text; a replay; extra arguments ignored; the executor's plan object changed after redeem; a
     token the database does not hold; a second exit in flight; buy tokens refused while latched,
     after KILL, with the KILL file (exits still redeem); expiry against the feed; a stale feed; one
     wild slot does not stop an exit; the stream stale and HTTP alive; a second authority's token
     fails its MAC; the key registered and wiped; tokens expire 25 slots after the quote.
   - The architecture rules: core/rng.ts pure, randomBytes its only import from node:crypto; core/rng.ts
     importable only by app/ and cli/, the authority and the boot only by app/engine.ts, the engine
     only by cli/; the key maker handed on (typed canary).
   - Planted bugs: 106 planted, 104 caught (two weak tests the first run showed were fixed); the
     two left repeat a check another rule makes.
   - Review T (STORAGE_DESIGN s.16.14): the slot feed's advance budget (150 at once, refilled at 10
     a second, never more); W1 (a walk in 151-slot and 150-slot steps) and W2 (an hour at 10 slots
     a second against a chain at 4.7: never more than about 150 ahead, slot-behind raised); the lead
     cap; agreement only from a channel above the accepted slot, spending the whole budget; the floor
     (F1, one slot every 1,900 ms, and a source that turns slow after a healthy minute; a chain at
     2.5 a second stays known); a clock one hour back (known again within 1 s, with two channels or
     one) and one day ahead; 15 s of unknown back to a cold start; a cold-start base that expires
     after 5 s and a pair a fresh channel disputes; slot-behind at once past 150 and after 10 s past
     25 (not before, and not at 25); a clock without whole milliseconds. T2 refuses a buy token when
     the database holds KILL (written by another connection, then remembered in the latch), a halt
     of either mode, the pause or the low-equity stop, with nothing written; exit tokens still
     redeem. A redeem 15,001 ms after the token's issue is refused, 15,000 ms passes, and the
     arithmetic is pinned to the hard 25 slots. Exit-path faults alert once a minute per site and
     code; late redeems and a clock behind the issue warn rather than alert as bugs. The recheck
     property's coverage check no longer depends on its random draws. A slot-feed property (500
     random runs of one channel): over any stretch the slot stays known it rises at most the budget
     plus the rate, never goes down, and is always a reported reading. Planted bugs: 34, all caught
     (two weak tests the first run showed were fixed); the property alone also catches both
     budget bugs.

   Done in step 6d-2 (the approval transactions, STORAGE_DESIGN s.16.15; UNREVIEWED, owner decision
   D9, on its own branch until both reviewers approve):
   - The caps: every field of the buy, plan and day caps from its tunable or its hard value; every
     tunable at both bounds stays inside the hard values; the chain rent changes the reserve and
     nothing else, and no tunable can change it (review L); the failed-fee budget 3,375,000, below
     the reserve's 3,380,000; paper's bankroll from the stored deposit, refused for a withdrawal, a
     zero deposit, a deposit over 2 SOL, the live account and the live mode.
   - The snapshot: each entry flag from its row (KILL stored or seen, every halt row of either mode,
     each mode's streak halt, the recovery wait after a cleared KILL, the pause, the low-equity stop,
     the paper day's daily stop and held jump, the modes, the five kinds of ban, the day's count, the
     active config's limits); openings at their held-back spend, open positions at a fresh mark; a
     missing, stale or wrong-holding mark makes equity unknown (30 s exactly is fresh); a live
     position, a live mode, a stuck row, a missing account or config refused.
   - T1 buy: exactly the intent, the opening, the count, the decision and the approval, the stored
     p95 the market's, the token after COMMIT and redeemable; the identity over a market's wallet;
     a duplicate and a latched entry write nothing (the database untouched when latched); the KILL
     file stores KILL first; KILL from another connection marks the latch; each refusal stage
     recorded; a live request, an unknown rent, a p95 of 4,999 (5,000 passes), an unknown slot (slot
     0) and a throw after the slot read (the slot kept) recorded with no inputs; a malformed request
     unrecorded; a secret-looking input recorded without it; a count that moved latches as a bug;
     a COMMIT of unknown outcome returns no token and calls onFatal once; risk's words for
     impossible position lists are bugs, pinned against risk's own throws.
   - T1 exit: the number used up when approved and when refused, mint and mode from the position; a
     plan for a stale number refused wrong-intent; an unused unexpired exit token blocks, an expired
     one does not, a used one counts as its order; no flag (KILL, a halt, the pause, the latch, the
     KILL file) stops an exit; an owner exit, a malformed request, an unknown slot (an hour of
     retries) and a missing position run nothing; the fee budget at its edge (3,375,000 over the
     position's life), automatic exits stopped, the fee-budget alert; a failed sell simulation
     refused; a secret-looking planner input retried without it, with a bug alert; a live position
     refused and recorded; exit number 10,000 warns; a throwing alert sink latches as a bug; an
     approved exit ends the run of refusals.
   - Abandon: only after the buy token's expiry slot (at the expiry slot still refused), at
     max(now, opened_at), never with a buy order of any status, never without a known slot.
   - The small writes: the refusal record (one code, no inputs, slot 0 only when unknown, a
     duplicate, its own failure latches); KILL and halts set and already; a failed write latches and
     alerts; a full disk while the halt is written asks for it once.
   - The exit watch: refusals warn once a minute per position and codes; fee-budget refusals say so;
     five in a row raise exit-blocked once in ten minutes; an approval ends the run; a throwing sink
     latches as a bug. The bug storm: five bug-class intent faults in ten minutes latch entries once.
   - Fault injection: every statement of a successful T1 buy, T1 exit, T2, abandon, refusal record
     and KILL write failed in turn with full, io, constraint, bad-param and busy.
   - Races: on two connections, for the position cap, the entry count and the exposure cap; 50
     seeded rounds of two to six processes (exactly one approved, none busy: V3); KILL from another
     process; a process killed inside T1; a second connection's read does not wait (V8).
   - Invariants 1, 2 and 17 on SQLite after every step of 200 random runs, with counts that prove
     the runs approved, redeemed and sold.
   - The architecture rules: no catch inside a transaction (12 canaries and a no-false-positive
     file; the real src/ with at least 8 callbacks and 8 followed bodies); positionExitBudget only
     inside risk/.
   - An exit of an opening or closed position runs nothing and latches nothing; an exiting position
     gets its account close; errors after the position was read count toward exit-blocked; the bug
     window keeps faults the clock puts in the future; the no-catch rule follows an aliased import, a
     namespace member and an object's method (V7).
   - Planted bugs: 130 in two runs, every one caught in the end; the first runs caught 126 and showed
     four weak tests (fixed) and one rule to make stricter (the bug window, changed).

   Done after review U (both APPROVED WITH NOTES, 2026-11-23; STORAGE_DESIGN s.16.15):
   - A spent fee budget: the exit is not-run (`auto-exits-stopped`) with nothing written, the
     fee-budget alert kept; an hour of asks every 2 s leaves the database and the exit number
     unchanged, the fee-budget alert once a minute, exit-blocked once in ten minutes.
   - The no-catch rule's rule 4: six new canaries (a closure over the transaction in a variable, an
     object holding it, a bound function kept and inline, a nested object, an array), two allowed
     cases (a named function to the lib, an object of functions without a handle).
   - Two buy tokens for one position are refused by `buyTokenExpiry`.
   - Planted bugs for these fixes: 10, all caught.

   Done in step 6d-3 (the boot and the engine start, STORAGE_DESIGN s.16.16; built unreviewed under owner
   decision D10, reviewed 2026-11-23 (REVIEWS.md V), both approved with notes):
   - The run files: the KILL file reads present for any error but "no such file"; the anchor is
     written 0600 through a temp file and a rename (a leftover 0666 temp made 0600), read back strictly
     (extra keys, an id of 0 or a fraction, an upper-case hash, a time out of range, bad JSON, an
     unreadable file: each throws), and null with no file; the probe's link count, links, file-system
     type and missing paths.
   - The audit reader: one row as stored, frozen, null past the newest, bad ids refused; `newestAt` is
     the newest row's time. KILL and halts move the anchor, from a check of the whole chain; a failed
     anchor write only warns.
   - The boot, every refusal on its own (18 codes; each alerts with its code and leaves no handle on
     the file): built-ins that can be changed (a child without the flag); no run lock; the path (a
     relative folder; a file name that is a path, a dot name, a trailing dot, a Windows device name;
     one folder for two names; a missing folder; a link on the way, a linked database or run folder; a
     hard link on the database or its -wal; a database or run folder of another user; a chmod that
     fails; no uid; NFS, FUSE or no type, also mounted on the run folder or the database); open (a
     missing or foreign file); health (a foreign key); migrations (a changed migration); required rows
     (no accounts; the flags row, a strategy mode or a day-state row gone); config; the audit chain (an
     edited row, an empty log); the anchor (past the newest row, another hash, a malformed file); the
     KILL and halt links (another row, another source or reason); the book (a stuck row);
     conservation (paper and live); the paper account (a withdrawal, no deposit, above 2 SOL; exactly
     2 SOL passes); the live account (money, or a live position with no money); the abandon and the
     KILL file write at a clock past 2200. Also: a bot file that was never migrated (migrations); an
     engine audit row with the KILL's or a halt's detail but another action (the links); the boot's
     own chmod calls, a stray -wal included.
   - The healthy start: the report, the first-start warning, the anchor written and named in the boot
     alert, folders 0700 and files 0600, a second start with no warning; KILL stored or the KILL file
     (stored as the sentinel's, the anchor on its row); halts listed; stale openings both ways (no
     order: abandoned at max(now, opened_at); an order: counted, with a warning); a buy token an old
     process still holds is refused once its position is closed; a clock behind the newest row only
     warns, even at the largest time; a failing anchor write warns; a throwing alert sink latches.
   - Windows through a fake probe: under the profile passes (a name starting with two dots too); UNC
     in three forms, a profile redirected to a network share (both slashes), another drive, a profile
     next door, OneDrive by root or by name in any case, no profile, a hard link, a junction, and two
     names for one folder where case does not count: each refused.
   - The engine: one paper authority (one key, wiped), exactly the deps, frozen, one feed shared, the
     anchor file in the run folder, ids from the Rng; a buy approved and redeemed end to end; the boot's
     latch (KILL stored); the KILL file in the run folder stops buys; a busy storm and a disk-full
     fault store the disk-db halt and move the anchor; onFatal once; the K gate against its redeemer
     (extra arguments, an expired token, another engine's token); a refused boot comes through with no
     key drawn; 14 bad inputs refused before the boot touches anything; a throw after the boot closes
     the database and alerts, and a throwing sink does not hide it; `assertPaperAuthority`'s refusals.
   - C18: the chmod failure for real (a uid 65534 child, a root-owned 0666 file; root on POSIX only).
   - Planted bugs: 123 in two runs; 114 caught, 9 equivalent (another check does the same job, each
     reason written down). The first run showed four weak tests and one missing check (a live
     position), all fixed, and one freeze that did nothing (removed).

   Done in step 6e-1 (the equity observation, STORAGE_DESIGN s.17.12; UNREVIEWED, owner decision D11, on
   the same branch):
   - The snapshot readers: the nearest known row at or before now with its own time (the older on a
     tie, a row after now never used, now before the target, unknown rows skipped), the newest row at or
     before now with unknown equity; both against a brute-force oracle on 1,000 random row sets.
   - The low-equity stop: off at 0.2 SOL of sizing equity at 10% per trade, on one lamport below; the
     day's baseline as the sizing equity; 5% needs 0.4 SOL; agreement with sizeEntry's
     equity-below-minimum on 1,000 random equities, baselines and shares.
   - The observation: the first one sets the day, its baseline and the peak, at one clock reading (a
     clock that would answer differently is read once); each halting trip as its halt row with its own
     audit row first, level-triggered; two halts in one tick interleave with their rows (C28); the daily
     stop and the jump hold in the day state; anomalies stored as unknown snapshots; a clock back across
     midnight halts, stores no snapshot and prunes nothing; a same-day baseline of 0 set again (C39);
     the base missing, ok at exactly the tolerance, far one millisecond past it, and never a row after
     now (C42); unknown equity (the stops idle at under 5 minutes, on the stops equity after); the
     low-equity stop on, kept by the day's baseline, off on a new day, one alert per turn-on (C33).
   - The failures (C40): an untrusted clock writes nothing and warns at most every 10 minutes; a live
     position, a day-state write storage refuses (a planted state) and a marks reader that throws each
     set the day-state-error halt with its row and the anchor, and the next tick observes the stored
     state again; busy writes nothing and halts nothing; a failed anchor write only warns.
   - Athens midnight on 2026-03-29 (23 hours) and 2026-10-25 (25 hours): the daily stop lasts until
     local midnight, never an hour early or late.
   - The watch: each alert, its severity and codes, the rate limit and its edges, a hold's first tick,
     unknown equity over 5 minutes, the base alerts only after the first hour, a throwing sink.
   - Fault injection: every statement of the richest observation (two halts, the stop, a snapshot, the
     prune) failed in turn with full, io, constraint, bad-param and busy: only the failure's halts and
     their audit rows stay, and the latch is as s.17.5.6 says.
   - The day-sequence property: 200 random runs of up to 40 steps (across both time-change nights) and
     two fixed sequences, against the pure functions on a model, after every step.
   - Planted bugs: 43; 42 caught, 1 equivalent (paper's caps are inside the hard values). The first run
     showed two weak tests (a missing live account; the watch's first-hour edge), both fixed.

   Done in step 6e-2 (the jump confirmation and T1's freshness, STORAGE_DESIGN s.17.13; UNREVIEWED, D11):
   - T1's freshness: refused `day-state-stale` with no paper snapshot (a live one never counts), one
     30,001 ms old, one with unknown equity, one only after now, or a valued older one behind an unvalued
     newest one; accepted at 30,000 ms. Every 6d-2 T1 test passes with a fresh snapshot in its world.
   - The confirmation: at the hold and 5 minutes after it, the lower of the verified and the held level;
     refused 5 minutes and 1 ms after, before the hold, with no hold and above the sanity limits, writing
     nothing and setting no halt; it works while KILL, a halt and the pause are set (C41); the clock read
     once; the next observation moves the baseline and the peak again; an untrusted clock writes
     nothing; a value that is not lamports halts with day-state-error; busy does not, and three busy
     confirmations make a busy storm.
   - The race: inside an observation that trips the daily stop or the peak halt, a buy on a second
     connection is busy and unrecorded; after the commit it is refused by that stop.
   - The import rule: only cli/ imports app/jump-tx.ts (three canaries, one allowed import).
   - Planted bugs: 18, every one caught after two weak tests were fixed.

   Done in step 6e-3 (the engine's config step, STORAGE_DESIGN s.17.14; UNREVIEWED, D11):
   - `readConfigState`: the setup read back (version 1 active, nothing waiting, nothing live, all frozen);
     the newest version active; a lamport amount kept as a bigint (up to the u64 maximum) and any other
     made a number up to 2^53 - 1, one past it refused in `from` or `to`; a paper or off strategy never
     counted as live; ConfigError for a waiting row that names no tunable, values that do not decode and a
     `changed` list with a name that is no tunable (each on a database file changed behind the bot's back).
   - `commandTime`: the latest of now, the active version's time and every waiting row's request time.
   - `applyDueTx`: nothing waiting and a row 1 ms before its time write nothing; one row applied at its
     time exactly as queued (the next version by the row's source, undoing to the active one, the row
     gone, the engine's row, the anchor, an info alert); two rows chained in the order they fall due,
     then the tunables' order, each undoing to the one before, every stored version decoding to the
     plan's values; a clock behind the active version dates the step as that version; a stale row and an
     out-of-bounds row dropped with the engine's row; an exit value demotes every live strategy (not a
     paper one) and restarts every gate, a risk value neither; the clock read once; an untrusted clock
     and a waiting row asked for after now write nothing (the second warns, neither latches); a version
     that does not decode and an amount past 2^53 - 1 are `error:config` with entries latched as a bug; a
     failed anchor write only warns; `LIVE_ARMED_IN_PAPER` is false.
   - Fault injection: every statement of the richest step (two versions, a dropped row, a demotion, every
     gate, a waiting row kept) failed in each of full, io, constraint, bad-param and busy: the database as
     before (plus only the disk-db halt for full and io), no anchor moved, the latch and the alerts as
     s.17.5.6 says.
   - `planCancel`: an unknown name, nothing to cancel, the row returned, malformed rows and context throw.
   - The import rule: app/config-tx.ts cannot import repo-owner.ts (a canary); app/ may import it.
   - Planted bugs: 35, every one caught after one missing test (a paper strategy) was added.

   Done in step 6e-4 (the owner's commands, STORAGE_DESIGN s.17.15; UNREVIEWED, D11):
   - `setTx`: in paper a value applies at once (safer or riskier; a lamport value kept whole; from
     Telegram or the server), as the next version by the owner, undoing to the active one, with the
     owner's row and the anchor; a strategy's own value restarts its count, an exit value and the paper
     model every count; nine refusals (unknown name, a mode, not a number in three forms, out of bounds
     either side, no change, a paper model less pessimistic) write nothing; while a strategy is live a
     riskier risk value waits a day and a safer one then applies and replaces it; a /set to the current
     value cancels its waiting row; a live strategy's own value demotes it, the engine's row after the
     owner's; a clock behind the active version or a waiting row runs the command at that time and warns,
     and dates a demotion and a gate restart as the command, not the clock;
     a stored version that does not decode is `error:config` at the owner site; an actor that is not the
     owner is a TypeError for all four commands.
   - `rollbackTx`: nothing to roll back at the setup; one step back (author rollback, the earlier undo
     target); two steps along the undo chain, then nothing left; a paper-model-only rollback refused;
     with a strategy live, a rollback whose fields all wait makes only waiting rows.
   - `cancelPendingTx`: the row deleted with the owner's cancel row; an unknown name and nothing waiting
     refused; a row the engine applied first is gone.
   - `resumeTx`: the peak refused, writing nothing and never as a bug, when not halted, with a held jump,
     no known equity, no money check, one 60,001 ms old, or a newest one that could not value everything;
     resumed at 60,000 ms exactly as `resumePeak` computes, with the clear time, the owner's row and the
     anchor; the streak resumed as `resumeStreak` computes without a money check, the live halt left; a
     halt that storage then cannot find is `error:bad-request`; a wrong kind is a TypeError;
     `RESUME_FRESH_MS` is 60,000.
   - The race: the due step and /cancel on one due row, both orders: the inner one is busy and writes
     nothing; afterwards it finds no row.
   - Fault injection: every statement of the richest /set, /rollback, /cancel and /resume failed in each
     of full, io, constraint, bad-param and busy: the database as before (plus only the disk-db halt for
     full and io), no anchor moved, the latch and the alerts as s.17.5.6 says.
   - The command-sequence property (200 runs of up to 30 steps, two fixed sequences first): random /set,
     /rollback, /cancel, due steps, clock moves both ways and strategies set live, against the planners
     on a model at the same command time: outcomes, history, waiting rows, modes and gates equal after
     every step; storage never refuses a planner's plan; the owner's row comes first. The day-sequence
     property now resumes through `resumeTx`.
   - The import rules: app/owner-tx.ts only from app/owner.ts and cli/ (six canaries, three allowed
     imports, two "handed on" canaries); nothing in src/ imports it at runtime yet (a scan of the real
     files, which sees app/owner-tx.ts's own import of app/config-tx.ts).
   - The no-catch rule's new clause (C32): a function parameter, a variable holding a returned function,
     a destructured method and a parameter called in a followed helper are each flagged inside a
     transaction; an interface method and a function written in place in a variable are not.
   - Planted bugs: 42 on the final code, every one caught; the first draft's run found one missing test
     (a demotion with the clock behind), added.

   Done in the review W fix (STORAGE_DESIGN s.17.16; on the unreviewed branch, re-checked by both
   reviewers before 6e joins the working branch):
   - The three day-state files: their exports pinned (the readers in repo-day.ts, the observation's
     writes in repo-observe.ts, the confirmation's write in repo-jump.ts).
   - The observation's writer never clears a held jump, not even in a confirmation's exact shape, and
     refuses the reviewer's reproduction (two hours after the hold, the acknowledgement dated at the
     hold); the acknowledgement changes at no other time (not moved, raised, cleared, or set with a new
     hold; a new hold keeps it).
   - The confirmation's writer: refused with nothing written (even when a careless caller catches the
     refusal and commits) with no held jump, a time before the hold, more than 5 minutes after it, the
     reviewer's case, or an equity above the held level; at the edges (the held level, exactly 5 minutes,
     a level of 0 at the hold itself) only the jump columns change, the acknowledgement and updated_at at
     the write's own time, the other mode untouched; a write that finds no row is refused (row-count);
     risk/daystate.ts's confirmation at the 5-minute edge is written exactly as it makes it.
   - The day-sequence property confirms through the confirmation's writer; every 6e-1 and 6e-2 test
     runs on the split files unchanged.
   - The import rules: repo-observe.ts only from app/day-tx.ts, repo-jump.ts only from app/jump-tx.ts
     (nine canaries, a re-export among them; three allowed imports); the write rules: only repo-observe.ts
     adds and prunes snapshots, the day state is written only by repo-observe.ts, repo-jump.ts,
     repo-owner.ts and repo-server.ts, and repo-jump.ts runs only its one clearing UPDATE (eight canaries,
     the readers' file writing nothing among them).
   - The no-catch rule's indirect calls (security W2 note 2): a handed-in function called through call,
     apply or Reflect.apply, through an element, the result of a call or a namespace import, or under a
     cast; a function with a try reached through call, Reflect.apply, bind, a lib method given it by name,
     or a lib method on a value holding the transaction; a function value handed to the lib; an interface
     method handed to a lib method on a value holding the transaction: each flagged (15 canaries). A
     function written in place and called at once, call and Reflect.apply of a function the rule follows,
     the lib's own apply, and a named function handed to the lib are not (seven fine cases), and the real
     src/ is clean.
   - Planted bugs: 33 in the split (scratchpad `mut/run38.py`), 32 caught on the first run; the one left
     (no row-count check) cannot happen with a real database, whose CHECK ties jump_pending to the held
     pair, so a test with a write that finds no row was added: 33 of 33. 15 in the rule (`mut/run39.py`):
     15 of 15 on the first run.

   Done in step 7a (the building blocks of chain/, CHAIN_DESIGN.md s.16; UNREVIEWED, on the unreviewed
   branch, reviewed with the design):
   - `parseLossless`: 2^64 - 1, 9007199254740993 and a 30-digit number exact; `1e3`, `1E3`, `1.50`,
     `1.0`, `2e-1`, `-0` and `1e400` stay numbers; `-32016` is a bigint; inside arrays and objects, all
     frozen; strings, booleans and null untouched; a `__proto__` key stays an own property; nesting of 64
     passes and 65 (arrays or objects) or 200,000 is a SyntaxError, brackets inside strings (escaped
     quotes included) not counted; eleven kinds of invalid JSON are SyntaxErrors, a non-string a
     TypeError. Property (1,000 runs each): random integers around the u53, i64 and u64 edges in seven
     spellings, alone and in arrays: a bigint exactly when the source is plain digits, equal to it.
   - `stringifyLossless`: bigints as digits, an RPC request written exactly, escapes as JSON.stringify;
     round trip; NaN, the infinities, undefined, functions, symbols, an array hole, a Date, a Map, an
     object with a prototype and a typed array refused (an object without a prototype is plain); 64 deep
     passes, 65 refused.
   - `base58Exact`: the system program, the wSOL mint, the token program and the genesis hash decode to 32
     bytes and encode back; 500 random 32- and 64-byte values with leading zero bytes round-trip and never
     decode as the other length; a short number without its leading "1", an extra "1", 31 and 33 bytes,
     ten foreign characters first or anywhere in an address, an empty text and a text too long for its
     length (refused at once, under 50 ms for 200,000 characters) are null; a non-string or a bad length
     is a TypeError.
   - `base64Strict`: 500 random values up to 300 bytes agree with Buffer; an empty account; stray bits,
     bad padding, whitespace, base64url and foreign characters null; the byte bound exact and checked
     before decoding; a non-string or a bad bound a TypeError.
   - core/solana.ts: program ids, mints and the genesis hash are addresses; signatures of 64 bytes; other
     lengths, a padded short number, foreign characters and non-strings refused without the value in the
     message; slots and block heights from 0 to 2^63 - 1, numbers, negatives and 2^63 refused; the types
     keep slots, block heights, bigints and strings apart (compile-time).
   - core/clock.ts: whole UTC milliseconds; a monotonic clock that never goes back and does not count from
     the epoch; frozen; a timeout signal and a timer that fire on time and not before; a cancel that
     works (twice harmlessly); delays that are not whole milliseconds from 0 to 2^31 - 1 refused.
   - The architecture rules 1 to 5 (CHAIN_DESIGN s.10): 48 canaries (chain/ pure, each network file with
     only its globals, the network globals, `globalThis.` and `global[...]` members, a bare global object,
     fifteen network modules, dynamic imports and re-exports, chain/ importing config/, node:crypto even
     as a type, sending method names in any case, the real clocks outside cli/) and eleven fine cases; the
     real src/ is clean.
   - Planted bugs (scratchpad `mut/run40.py`): 50 in the first run, 46 caught. One weak test (a foreign
     character in the middle of a base58 text, where the decoded number keeps its length) was fixed; one
     unreachable line was removed (a RangeError conversion that the depth check makes impossible); two are
     equivalent (base64's character and length checks, which its final re-encoding also enforces). Final:
     49, 47 caught, 2 equivalent, each with its reason in the script.

   Done in step 7b (the budget governor, CHAIN_DESIGN.md s.18; UNREVIEWED, on the unreviewed branch):
   - The table pinned to s.5: each method's cap, P0 reserve, timeout, byte cap and most urgent priority;
     the caps add to 49 and the reserves to 27; every cap at most half the method's header limit; the
     refused getTokenLargestAccounts; the fixed numbers of s.6; all frozen.
   - Windows: a method's cap over a sliding 10 s (the 7th getSlot refused with the time a slot frees,
     granted exactly then; non-P0 never gets getSlot); non-P0 leaves each method's P0 reserve free; the
     total with its reserve (tightened); data reserved at the byte cap and settled at the decoded bytes
     for 30 s, with the P0 reserve; the stream's bytes; when to try again (never for an answer bigger
     than the budget, soon when only requests in flight hold it); 6 in flight, 2 of them P0's.
   - The provider: a 429's Retry-After (30 s, missing, not whole, negative, over 600 s, 0); a 403's
     15-minute block, P0 included, then one P0 probe (a 5xx keeps it blocked, a 403 blocks again, a 200
     reopens; a 200 from before the block does not); header limits only lowering the cap to half, 0
     refusing the method for good; a remaining count of 0 or below closing it until its window empties.
   - Shedding: levels 1 to 3 and what each sheds, P1 and P0 never, at most 3, one step down per 5 minutes
     (also over a long quiet stretch); 80% for a minute raising it once a minute (connections held), and
     slot polling that keeps a P0-only method over 80% never doing so; every P0 denial alerting.
   - Refusals, tickets and inputs: unknown and refused methods and P0 on getProgramAccounts before any
     count; a second or forged settle alerting and changing nothing; impossible byte counts, statuses,
     stream bytes and priorities as TypeErrors; a clock stepping back held (grants made then dated at the
     held reading); a throwing sink ignored; `usage()` for all 14 buckets; tightening only downward.
   - Property (1,000 runs each since review Y, risk 9, 300 before; with and without learning, with and
     without tightening): random acquires of every method and priority, settles with random statuses and headers, clock steps: after every
     grant no window over its cap, the total, data and in-flight caps held; P0 never shed; a P0 refused
     for a full window had its whole reserve.
   - Planted bugs (scratchpad `mut/run42.py`): 46 in the first run, 38 caught, 2 equivalent; three weak
     tests fixed and a second guard that hid the first removed. Final: 46, 43 caught, 3 equivalent.

   Done in step 7c (the providers and the fetch transport, CHAIN_DESIGN.md s.19; UNREVIEWED), against a
   real in-process HTTP server on 127.0.0.1, never the network:
   - A POST of the JSON body with JSON content type and accept headers; a 200's text and its rate
     headers (a negative remaining count kept); the headers read from digits only (twelve malformed
     forms, a date-form Retry-After among them, are missing).
   - An error status (429, 403, 500) with its headers, its body dropped: unread when its content-length
     is over 4 KiB, else stopped at the first chunk past it; a 204 with no body.
   - Refusals: a redirect (its target never reached), a 200 that is not JSON (four types; the type is
     case-insensitive), a content-length over the cap (unread), a gzip bomb (20 MiB of spaces in 20 KiB,
     stopped past 64 KiB of decoded bytes), exactly the cap read and one byte more refused (with and
     without a content-length), invalid UTF-8 inside the text and at its very end, a request over 48 KiB
     in UTF-8 bytes (never sent; exactly 48 KiB goes).
   - Ends: a stalled body as a timeout or as shutdown, no answer at all as a timeout, a refused
     connection and the real fetch at a closed local port as transport failures, nothing sent once
     stopping; impossible arguments as TypeErrors.
   - The provider URL: the public endpoint pinned (https, no key, frozen) and the genesis hash a
     canonical 32-byte value; another scheme, a user, a fragment, an unlisted query value or a too-short
     secret refused without naming the URL; a key in the query registered as an own secret, and no
     outcome naming the URL or the key, a redirect's error included.
   - Planted bugs (scratchpad `mut/run43.py`): 30, 29 caught on the first run, 1 equivalent.

   Done in step 7d (the JSON-RPC layer and the strict decoders, CHAIN_DESIGN.md s.20; UNREVIEWED):
   - Requests: the exact request text for each Phase 2 method, bigints as digits; getTransaction's
     version 1 written over the caller's; a sending, refused, inherited or unknown method, a bad id and
     params that are not a list refused. The builders: commitment `confirmed` and encoding `base64` on
     the wire, `minContextSlot` always sent; 0 or 101 keys, a key twice, a key that is not an address,
     a slice or size outside 10 MiB refused; a full batch of 100 fits the request cap; all frozen.
   - Envelope: every transport outcome to its kind; 429 with Retry-After (10 s, missing, over 600 s),
     403, 400/405/413/415 and other statuses; bad JSON; 15 malformed envelopes; a wrong, missing, text,
     float or null id (null accepted only with -32700 and -32600); every code row of s.4's table to its
     kind, -32016 with and without a valid slot; a body 429; codes at and past the 32-bit edges; no
     failure carrying the node's message; everything frozen.
   - Decoders: the genesis hash, slots and block heights at 0 and 2^63 - 1 and past them, respelled
     integers refused; rent at 0 and u64 max, the formula at 0, 165, 170 bytes and 10 MiB; accounts in
     request order with null for a missing one, data a fresh copy, u64 lamports above 2^53 exact; the
     count against the keys; 18 malformed tops and contexts and 30 malformed accounts (each key missing,
     an extra one, floats, 1e3, strings, negatives, past u64, owner not 32 bytes, data not exactly
     `[base64, "base64"]` or not canonical, its length off by one); with a slice, the length
     `min(length, max(0, space - offset))` at the start, the tail, the end and past it, off by one either
     way, and the size bounds on their own; fees: 150 in reverse order sorted, 151 refused, a slot twice,
     12 malformed entries.
   - Property tests (1,000 cases each): random valid batches and fee lists decode to exactly their
     values; a random structural mutation (a key removed, added or renamed, another JSON type, an
     integer respelled as 1e0, 1.0, 1.00, 1E+0 or a string) is always refused. core/json.ts: a run of
     more than 20 digits stays a JS number (a million digits under a second); stringify refuses -0.
   - The fixture scan: no 32- or 64-byte base58 literal in src/ or tests/ outside its allowlist of
     eight; a canary built from bytes (found once however often it appears; 33 bytes and joined runs not
     found).
   - Planted bugs (scratchpad `mut/run44.py`): 106, 102 caught, 4 equivalent.

   Done in the review Y fix (CHAIN_DESIGN.md s.21): past the byte cap the connection is released at once,
   for a 200 and for an error body, against a server that never stops sending and timers that never fire;
   a body whose cancel itself fails is let go on both release paths with no throw; prefixed content types
   refused; a timeout above 2^31 - 1 ms and a byte cap above 16 MiB are TypeErrors
   at once, and every method's limits fit inside them. Planted bugs (scratchpad `mut/run45.py`): 6, 6
   caught.

   Done in step 7e (the governor conditions and the read client, CHAIN_DESIGN.md s.22; UNREVIEWED):
   - Governor (review Y, risk 2 to 9): a 429 closes its method for at least 10 s, Retry-After 0, 3 and 10
     included (and the envelope dates it the same way); a learned limit of 0 or 1 refuses the method and,
     for a method P0 uses, fires `chain-p0-blind` (getProgramAccounts does not); half the limit rounds
     down (13 gives 6); a method learned down to its P0 reserve counts for the 80% rule again; nothing
     granted before a finite clock reading (`clock`); the shed timer refreshed at level 3, the 80% hold
     reset below 80%, a full window's exact retry time, -32016's slot never clamped; the property tests
     at 1,000 runs.
   - The genesis lock: every call `unverified` and nothing sent (not even the budget asked) until the hash
     is mainnet-beta; a failed check leaves it unverified; another hash latches `wrong-cluster` (one
     event, no more requests, a right answer later changes nothing); a hash of the wrong shape is `shape`;
     due again after exactly one hour; a failed re-check keeps reads open; a wrong re-check latches.
   - The wire: the exact request text of each method (commitment `confirmed`, encoding `base64`,
     minContextSlot always), each method's timeout and byte cap, a fresh id each time; bad call options
     refused before anything is sent.
   - The mark (review X, risk 1): one wild context slot raises it only to the feed's slot, so the next
     honest read succeeds; it does not move while the feed has no slot, and rises with the feed.
     `went-back` for a context and for getSlot below the slot sent (equal is fine); `stale` past 150
     slots behind the feed (exactly 150 is fresh; no feed slot, no judgement); neither is reported.
     Reports go to 'http' only, for slot() and context slots, never for the other reads.
   - The budget: a request over the (tightened) size cap is our bug before the budget is asked, with its
     event; a denial comes back as `denied` with its reason and time and nothing sent; a body 429 closes
     the method like a status 429; a throwing or rejecting transport is settled (the connection comes
     back); latency on the monotonic clock.
   - Answers: accounts in key order with null for a missing one; fees sorted and an empty list empty;
     rent from the chain even off the formula (with its event); shape, count and id refusals with
     `chain-shape`; our bug with `chain-our-bug`; node-behind, timeouts and the rest with no event;
     apiVersion events once per change, the version only in plain form; a throwing sink ignored;
     everything frozen; `FAILURE_RULES` pinned for all 16 kinds; the type has no send, sign or rpc member
     (`@ts-expect-error`, `Extract` checks) and exactly its eight members.
   - JSON: a duplicate key, the last one wins (written down). The fixture scan: base64 runs of 64 or more
     characters refused outside their allowlist, hex left alone, a hyphen ending a run; both allowlists
     checked by one function the canaries call.
   - Planted bugs: scratchpad `mut/run46.py` (7e-1) 15, 15 caught; `mut/run47.py` (7e-2) 51, 50 caught on
     the first run, the 64-character canary added, final 51, 51 caught.

   Done in the review Z fixes (CHAIN_DESIGN.md s.23): two cluster checks in flight, the wrong hash first:
   the lock holds; the caller's priority reaches the governor (P2 cannot take P0's reserve, P4 shed); the
   rate headers do (a learned limit, remaining 0); every answer's bytes do (good, too-large, timeout); a
   sliced read end to end. Planted bugs (scratchpad `mut/run48.py`): 7, 7 caught after one check added.

   Done in step 7f (the live block feed and the review conditions, CHAIN_DESIGN.md s.24; UNREVIEWED):
   - The client (review Z risk 3, 4): the mark sent never above the feed, following it down, 0 while the
     feed has none (for slot, block height and accounts); with the real slot feed, a wild cold-start anchor
     and recovery without a restart; answers more than 150 above a known feed refused 'ahead' (exactly
     150 fine), never reported, the mark unmoved.
   - The governor (review Y risk 1, 6): after a 60 MB stream charge P0 still reads nine 1 MiB answers and
     only its own bytes refuse the tenth; non-P0 and the stream share one part; `chargeStream` says when
     the shared part is over its share; a P0 retry time follows its own bytes; the property test with
     random stream charges, settles up to one chunk past the cap, and P0's reserve as an invariant.
   - The stream (fake socket, hand timers): slotSubscribe first on open; the ack makes it live; open and
     ack timeouts; refusals, errors, closes, refused sends, throwing sends, terminates and factories; the
     watchdog at 5 s (a notification in time keeps it); a socket whose close never fires left behind, its
     late events ignored; a new generation subscribing again and the old id unknown; oversize dropped,
     binary ending the socket; every message charged in UTF-8 bytes (oversize at three a character,
     binary by length) and over-share counted; 13 malformed messages; backoff 2, 4, 8, 16, 32, 60, 60 s at
     jitter just under 1, 1 s at jitter 0, reset after 60 s live, a bad jitter read as the longest wait;
     flapping once per crossing, again after aging out; stop() final with no timer left; our bug at the
     4,000-byte edge stopping the stream; a throwing sink ignored; the rules pinned.
   - The WebSocket door, against an RFC 6455 server inside the test process: a message sent intact; text
     as strings, binary as ArrayBuffers; after terminate() no handler runs, a close frame without the TCP
     close included; a refused connection reaching the error or closed handler; the default opener at a
     closed local wss port; the real stream client end to end (subscribed, live, a slot reported,
     stopped); the URL checks (wss only, no user, password or fragment, unlisted query values refused
     without naming the URL, a key registered, no other URL opened).
   - The jitter: `unitFromBytes` exact at 0, 1/2^48, 0.5 and just under 1; wrong inputs refused;
     `unitInterval` in [0, 1) and spread over 1,000 draws.
   - Property (1,000 runs): random opens, acks, notifications, junk, errors and closes on the current and
     older sockets, and clock steps: slots only from the current, subscribed socket; slotSubscribe first
     and alone before the ack; nothing sent on an ended socket; live on one socket at most.
   - Planted bugs: scratchpad `mut/run49.py` (7f-1) 17, 16 caught, 1 equivalent; `mut/run50.py` (7f-2) 48,
     47 caught, 1 equivalent.

   Done in step 7g (the clock, provable expiry and review AA's 7g conditions, CHAIN_DESIGN.md s.26;
   UNREVIEWED):
   - `toChainTime`: a block time from 2020-01-01 to 2200-01-01 in whole seconds, both ends in, a second
     outside either implausible; null is no reading; a wall time that is no whole number, a negative one,
     a monotonic time that is not finite, or a block time that is not a bigint is implausible; a wall time
     far from the block time is still a reading (the guard judges it). `provablyExpired`: equal is not
     expired, one above is; anything that is not a block height a TypeError.
   - The builders and the decoder: `finalized` only in the finalized slot and height reads, with no
     minContextSlot; getBlockTime takes a slot only; `decodeBlockTime` i64 or null, nothing else.
   - The client: chainTime asks the finalized slot, then that slot's block time, the times read on
     receipt; the finalized slot judged (stale, ahead) but never reported and never moving the mark;
     null-time, implausible and seven not-readable codes as no reading with `chain-time-none` and no
     failure (review Z risk 7); a timeout, a transport failure, a denial, a shape refusal and the closed
     genesis lock as `failed` with the failure and no event; a wall clock that throws or gives no whole
     number as implausible; finalizedBlockHeight's request, its value and no report; `finalized` on the
     wire only in those two reads.
   - Review AA risk 1: an 'ahead' answer reported to the feed, the mark unmoved; three within 30 s recycle
     the stream once, at most once a minute (two are not enough; four over 45 s never; any read counts);
     a throwing recycler never stops a read; with the real slot feed, a stream 500 slots behind anchors the
     feed, honest reads are refused 'ahead', one recycle onto an honest node, and the reads and the feed
     recover.
   - Review AA risk 3 (the stream): junk, answers, oversize messages and unmapped or non-2.0
     notifications never feed the watchdog; the backoff starts again after exactly 60 s live, not after
     59 s; a wrong `jsonrpc` value or type on a notification is dropped. `recycle()`: while live,
     connecting or subscribing it ends the socket and backs off with `chain-ws-recycle`; idle, backing off
     or stopped it does nothing. The stream property test recycles at random moments.
   - The time guard (hand wall and monotonic clocks): no reading, then trusted; stale after exactly
     10 minutes plus 1 ms; chain skew at 60 s trusted, at 60.001 s a halt, both ways, latched (a later good
     reading does not lift it, a later wall step does not rename it); wall against monotonic at 2 s
     trusted, 2.001 s entries off, 10 s entries off, 10.001 s a halt, both ways; the drift measured before
     the first reading; the latch clearing after exactly 5 minutes under 1 s, a drift of exactly 1 s
     starting the 5 minutes again; a skew outranking what follows; a step seen only through the guarded
     clock counted; the drift up to a new reading judged before it re-anchors; a clock or timer that
     throws, or gives no usable number, a halt; no reading, unusable, non-time or older readings ignored;
     trusted() true only for trusted; the rules, the actions and the halts pinned; a raw clock is not a
     guarded clock (a type test).
   - The day observation: an entries-off verdict writes nothing; each skew sets its clock halt with its
     own audit row and the anchor, alerts `day-halt-set` and `day-clock-untrusted` with the verdict, writes
     no day state and no snapshot, sets the halt once only, and the halt stays once the clock is trusted
     again; DayDeps takes only the guarded clock (a type test). The engine makes the one guard: its deps
     read the raw clock through it, a chain-skew reading noted through `time.note` is seen by
     `time.guard`, and clocks without numbers are refused before the boot.
   - Rule 6 (the architecture test): only app/engine.ts imports app/time-guard.ts at runtime; outside it
     nothing in src/ asserts to a guarded clock or a time guard (through an alias, an intersection or a
     union member), makes an object literal that is one (by its own type or by its contextual type, under
     an assertion too), or a class whose instances are one (declared or as an expression): 13 canaries and
     a file of allowed uses, and non-vacuity counts on src/.
   - Planted bugs: scratchpad `mut/run51.py` (7g-1) 56, 56 caught; `mut/run52.py` (7g-2) 58, 56 caught on
     the first run (trusted() was only tested at two verdicts; no canary needed a union member; both
     tests added, `mut/run52b.py`: 2, 2 caught).
   - The review AB fix (CHAIN_DESIGN.md s.27): chainTime with no feed slot is 'unjudged' and asks nothing
     (budget unchanged), also when the feed loses its slot between the two reads; a finalized slot 76 below
     the feed is 'lagging' with no block time asked, 75 below is a reading; each with `chain-time-none`. The
     guard: a `now` 11 s old is not trusted and latches nothing (a fresh verdict is trusted at once); 2 s
     apart is trusted, 2.001 s ahead is not; a non-number `now` is not trusted; a raw clock that throws
     inside the verdict is a halt; a step seen only by the verdict's own reading of the raw clock is a halt.
     Planted bugs: `mut/run53.py` 13, 12 caught on the first run (that last test was missing; added,
     `mut/run53b.py` 1, 1 caught).

   Done for D18 (a chain skew halts only when a second reading confirms it, CHAIN_DESIGN.md s.28;
   UNREVIEWED):
   - The guard: one reading 60.001 s off either way is 'chain-suspect' (entries off, trusted() false,
     nothing latched); 60 s is trusted. A second skewed reading 59.999 s after the first is not the halt,
     exactly 60 s after it is (the reading too soon did not move the suspicion); both ways and opposite
     ways confirm; the 60 s are monotonic (61 s of wall time over 59 s of monotonic time does not confirm,
     58 s over 60 s does). The same slot for an hour of readings (a stalled chain) and an older slot never
     confirm, the next slot does, and a good reading ends the suspicion by itself. A good reading between
     two skewed ones clears it (a new suspicion, confirmed 60 s after that one). No reading of any of the
     six kinds clears or confirms. A good reading older than the suspicion, noted after it, is ignored. A
     skewed reading does not re-anchor the drift (3 s since the last good reading is a drift), and the drift
     up to it is judged (a step seen only in its wall time is a halt). A halt, a drift and an untrusted
     `now` outrank a suspicion; a suspicion outranks no reading and a stale one. A slot that is a number,
     negative, 2^63, missing, a string or null makes no reading (it neither starts, clears nor confirms);
     2^63 - 1 is a slot. The rules and the actions pinned with 'chain-suspect' and `chainConfirmGapMs`.
   - The day observation: 'chain-suspect' writes nothing, as the other entries-off verdicts. The engine:
     its one guard turns one skewed reading into 'chain-suspect' and a second a minute later, of a later
     slot, into 'chain-skew'.
   - Planted bugs: `mut/run54.py` 34, 32 caught; the 2 left cannot change any result (CHAIN_DESIGN.md
     s.28 gives each reason).
   - The review AC fix (CHAIN_DESIGN.md s.29): good readings every 5 minutes do not end a suspicion, and a
     second skewed reading exactly 30 minutes after the first is the halt; a suspicion is on at exactly 30
     minutes and over 1 ms later ('no-reading' when no good reading ever came, 'stale-reading' when the
     last one is 30 minutes old, 'trusted' after a fresh one); a skewed reading 30 minutes and 1 ms after
     the first starts a new suspicion, confirmed 60 s later; the 30 minutes are monotonic (30 min 1 s of
     wall time over 29 min 59 s of monotonic time still halts); a stalled chain's suspicion ends only after
     its 30 minutes and a fresh good reading. A reading too soon of a much later slot (hand-picked slots)
     leaves the suspicion's slot as it was; a late skewed reading older than the newest good one starts
     nothing; a late good reading older than the newest skewed one is not kept; two readings at the same
     monotonic moment both count. Planted bugs: `mut/run54b.py` 1, 1 caught; `mut/run55.py` 41, 38 caught
     on the first run (two tests added: `mut/run55b.py` 2, 2 caught); the 1 left cannot change any result.

   Done in step 7h-1 (the signatures and program-accounts reads, TxError, base58Upto; CHAIN_DESIGN.md s.31;
   UNREVIEWED):
   - `base58Upto`: 1,000 random byte strings of 0 to 96 bytes (leading zeros included) round-trip at their
     length and above it, and are refused one byte under it; the empty text is no bytes, "1" one zero byte,
     a bound of 0 takes only the empty text; foreign characters anywhere refused; a text over two characters
     per byte refused before decoding (200,000 characters in under 50 ms); a non-string, or a bound that is
     negative, a fraction, NaN, infinite or over 4,096, a TypeError.
   - The builders: getSignaturesForAddress writes the address, `confirmed`, the limit and the
     minContextSlot, `before` and `until` only when given, never `withContext`; a limit of 0, 101, a
     fraction, NaN, a bigint, a string or none, a bad address or signature, an extra key and a bad slot
     refused. getProgramAccounts writes every key in order (dataSize first, each memcmp in base64 with its
     encoding, the slice, withContext, minContextSlot), at most 4 filters; 0 or 4 memcmps refused by type
     (`@ts-expect-error`) and at runtime; no memcmp of 32 bytes or more refused; a memcmp of 0 or 129 bytes,
     one ending past `dataSize`, a negative or fractional offset, bytes as an array or a string, an extra
     key refused; one ending exactly at `dataSize` and one of 128 bytes pass; a slice past `dataSize`
     refused, an empty one at the end and the whole account pass; a bad program, a bad or too small
     `dataSize`, an extra or a missing key, a bad slot refused; `checkProgramQuery`'s copy frozen and its
     bytes copied; a value that changes between reads (an accessor) is sent as checked; rent at exactly
     10 MiB sent, one byte more refused.
   - The decoders: TxError's three forms (a unit name, an InstructionError with a name, a custom code up to
     2^32 - 1 or an old one-key form, any other one-key object by its key); refused: names that are not
     plain identifiers (lowercase, empty, 65 characters, a space, a newline), two keys or none, an index of
     256, -1 or a float, a pair of 1 or 3, a custom code of 2^32, -1 or a float, an inner object with two
     keys, none or a bad name, and anything that is not a string or an object. getSignaturesForAddress: the
     recorded shape decoded with the memo only as "has one" (its text never returned); more entries than
     the limit 'count'; each of the 7 fields missing, extra, mistyped, a float or out of range refused (a
     32-byte signature, slot 2^63, `1e3`, a bad err, a memo of 8,193 characters, block time -1 or 2^53, a
     null or `processed` status, index -1 or 2^32); the edges pass (memo 8,192, block time 0 and 2^53 - 1,
     index 0 and 2^32 - 1, slot 0 and 2^63 - 1); a rising slot or a signature seen twice refused, equal slots
     pass. getProgramAccounts: the recorded shape with its context; another owner, another size, a short,
     long or whole-account slice refused; the memcmp bytes checked where the slice sees them (fully and
     partly); a pubkey twice, a bad pubkey, an extra key, a null or missing account, a bare list, a context
     without apiVersion, a value that is not a list refused; a bad query a TypeError. Rent: 0, 82 and 165
     bytes cost 650,240, 1,066,800 and 1,488,440 lamports (U7, live).
   - Planted bugs: `mut/run56.py` 37 (33 caught on the first run; `mut/run56b.py` 2, 2 caught),
     `mut/run57.py` 50 (46 caught on the first run; `mut/run57b.py` 1, 1 caught), `mut/run58.py` 9, 9
     caught; the 5 left cannot change any result (CHAIN_DESIGN.md s.31 gives each reason).

   Done in step 7h-2 (getTransaction, simulateTransaction and the local transaction check; CHAIN_DESIGN.md
   s.32; UNREVIEWED):
   - The builders: getTransaction writes the signature and `{commitment, encoding: base64,
     maxSupportedTransactionVersion: 1}` exactly (the builder itself, not only the encoder), never
     minContextSlot; anything that is not a signature refused. simulate writes the base64 bytes and exactly
     `{encoding, commitment, sigVerify: false, replaceRecentBlockhash: true, innerInstructions: false,
     minContextSlot}`, never `accounts`, for a legacy and a v0 transaction; refused before anything is sent:
     a non-zero byte at the first, middle and last signature positions; a signature count unequal to the
     legacy or the v0 header; no signature; a signature with no message; a count byte of 0x80 or 0x81; a
     message prefix other than legacy or 0x80; 1,233 bytes (exactly 1,232 passes); nothing; an array, a
     string, a Uint16Array; a bad slot. 1,000 random single-bit flips in the signatures or the count, all
     refused. The bytes sent are a copy.
   - getTransaction's decoder: null is `{found: false}` (an answer); the recorded shape decoded (slot, bytes,
     version, index, block time, fee, balances, logs, units, inner, loaded); the version against the bytes
     (0x81 only version 1, legacy and v0 by the message prefix, two signatures, a prefix above 0x80 neither,
     a count byte of 0 or above 0x80 none, no message none; a version of 2, "1", null or missing refused);
     bad outer fields refused (slot, the transaction not `[base64, "base64"]`, empty, 4,097 bytes, meta null
     or missing, block time -1 or 1.5, index -1 or 2^32, an extra key), 4,096 bytes pass, the index and the
     block time may be absent and null. meta: each of the 11 keys required; the optional three absent or set,
     never null; an unknown key ignored; return data decoded, over 1,024 bytes refused; err and status agree
     (six disagreements refused, a failed transaction decoded); balances unequal, empty, negative, over u64,
     257 refused; fee u64 up to 2^64 - 1. Token balances: exact digits up to 2^64 - 1; `01`, 21 digits, 2^64,
     `1e3`, `-1`, empty, a bare number, decimals 256 or a string, uiAmount a string, uiAmountString missing or
     a number, an extra key refused; uiAmount never returned; an item that is not an object, an index of
     256, a bad mint, a null owner, a bad program id refused; owner and program id may be absent; both lists
     may be null. Inner instructions in the compiled form, exactly (data through base58Upto, empty data, null
     stack height); nine malformed ones refused; logs null or strings; rewards a list or null; loaded
     addresses exact.
   - simulateTransaction's decoder: the live error shape gives err, not executed, its balances and its
     context; executed with a fee and units or logs, not with neither, not without a fee; each of the 14 keys
     required, others ignored; accounts and innerInstructions must be null; fifteen bad values refused; both
     balance lists null is no balances; no context, a context without apiVersion, a bare value, a null value
     refused.
   - Planted bugs: `mut/run59.py` 28 (21 caught on the first run; `mut/run59b.py` 1, 1 caught),
     `mut/run60.py` 56 (48 caught on the first run, 1 not applied; `mut/run60b.py` 3, 3 caught); the 11 left
     cannot change any result (CHAIN_DESIGN.md s.32 gives each reason).
   - The review AD fix (CHAIN_DESIGN.md s.33; UNREVIEWED until the re-check): token balances, one account
     twice in a list, an index past the keys, one list null and the other not, refused (in a transaction and
     in a simulation with balances; without balances any index under 256 passes); getTransaction for the
     signature asked with (another first signature refused, at its first and last byte, for legacy and v0;
     the first of two signatures is the one; a v1 transaction refused; a legacy one of 1,233 bytes refused,
     1,232 passes; a non-signature asked a TypeError); a 32-byte memcmp must lie wholly inside the slice (the
     mint outside a 32..72 slice, a slice ending or starting inside the mint, a narrow one outside next to a
     short one inside, an empty slice: refused; exactly the mint, another 32-byte memcmp inside: pass); a page
     repeating `before` or `until` refused, a null query a TypeError; error names only from the 40 + 55
     variants (the lists pinned and frozen; a synthetic address and a CamelCase message as a unit name, a key,
     an instruction error and an old-form key all read `unknown`; a transaction error name is not an
     instruction error name); base58Upto's bound (the longest text of 1, 32, 64 and 4,096 bytes passes, one
     character more refused; 64 zero bytes pass, 65 refused; the longest 4,096-byte text decodes in under
     100 ms; twenty 8,192-character texts refused in under 50 ms); inner data at most 22,400 characters per
     transaction (exactly the total passes, one character more refused, in one set or across sets; the most
     allowed decodes in under 1 s); encodeRequest's simulateTransaction backstop (a signed transaction, each
     config value changed, `accounts` added, a bad slot, a missing slot, one or three params, non-canonical
     base64 twice, raw bytes: refused; the builder's own call passes). Planted bugs: `mut/run61.py` 32 (28),
     `mut/run62.py` 18 (15), `mut/run63.py` 5 (2) on the first run; `mut/run61b.py` 2, `mut/run62b.py` 2,
     `mut/run63b.py` 1, all caught after tests were added; the 5 left cannot change any result (CHAIN_DESIGN.md
     s.33 gives each reason). The re-check's fix: a `sigVerify` accessor that turns true after its first read,
     and a params array whose first item turns into a signed transaction after its first read, are both sent as
     checked (`mut/run64.py` 5, 4 caught, the 1 left equivalent).

   Done in step 7h-3 (the read client's 7h methods; CHAIN_DESIGN.md s.34; UNREVIEWED):
   - recentSignatures: the builder's request with the mark as minContextSlot (0, then the feed after a read
     raised it), the entries decoded, never reported; more entries than the limit 'count', its own `before`
     `shape`. transaction: the builder's request (version 1, base64, no minContextSlot), the lookup for the
     signature asked, never reported; null is `{found: false}`; another transaction coming back `shape`; a
     slot exactly 150 above the feed passes, 151 is 'ahead' with `chain-stale`, unreported; no feed slot,
     nothing judged. simulate: the builder's request with the mark, the result, reported on 'http', the mark
     raised; programAccounts: withContext sent, the accounts, reported; both 'went-back' below the slot sent
     and 'stale' 151 behind the feed, neither reported; programAccounts at P0 refused by type
     (`@ts-expect-error`) and by the governor, nothing sent.
   - A builder's refusal (a signed transaction, a query that is not narrow, a limit of 0, a non-signature):
     `{kind: 'our-bug', code: 0}`, one `chain-our-bug` event each, nothing sent, the budget untouched; a
     builder's RangeError reaches the caller. Before the genesis check all four are `unverified` and send
     nothing.
   - apiVersion: the first kept; four alternations of two versions give one event; ten new ones give 8 in
     all. No address reaches an event: a simulation whose token owner and logs carry the payer's address, a
     stale one and a malformed one with an address in its apiVersion; the result keeps the address inside,
     its logs print as `{}`. The member list has the four new reads, none named send, sign, rpc or request.
     Log lines are untrusted text: frozen objects, read with untrustedText, not assignable to a string
     (`@ts-expect-error`), printed as `{}`.
   - Planted bugs: `mut/run65.py` 24 (23 caught on the first run; `mut/run65b.py` 1, 1 caught),
     `mut/run66.py` 4, 4 caught.

   Done in step 7h-4 (the logs subscriptions on the live feed; CHAIN_DESIGN.md s.35; UNREVIEWED;
   tests/unit/chain/ws-logs.test.ts and the stream property test):
   - Sending: nothing but slotSubscribe before its ack; after it one logsSubscribe per address, in order, ids
     2 and 3, the exact text (`mentions` one address, `confirmed`); none without addresses or with an empty
     list. The option: 3 addresses, a duplicate, a non-address, a number, a non-list refused (TypeError); a
     copy kept, each address read once (an accessor that changes after its first read).
   - Refusals: an error answer, `true`, -1, a string, a float, an extra key, the slot id or the other logs id
     as the answer turn only that one off (`chain-ws-sub-refused`, counted); the slot stream and the other
     stay live; no ack timer (the slot watchdog alone, at exactly 5 s). A logs request at the tightened cap
     refused, one byte under it sent; at a cap that lets slotSubscribe through, both logs requests refused,
     no `chain-our-bug`, the stream live (review AA, risk 4). A logs request the socket refuses ends the socket.
   - Generations: a new one sends slotSubscribe, then after its ack the logs again with ids 2 and 3; the old
     ids, the old shed ids and the old requests are unknown there (counted); `live` is 0 when not live; an
     answer of an older socket, to an id never used, to the slot id while live, with a string id or none, or
     a second answer to one request is malformed.
   - Notifications: queued with the address index, generation, slot, signature, err and logs (frozen; log
     lines untrusted text, printed as `{}`, not assignable to a string); 26 malformed forms dropped and counted
     (each key missing, extra, mistyped; the context with apiVersion; slots `.0`, a string, -1, 2^63; a
     32-byte or non-base58 signature; a bad err; logs null, a string, a number); the decoder's err forms; an
     unmapped id, the slot id, and a slotNotification on a logs id are unknown subscriptions. Logs never feed
     the watchdog or the slot feed (a stall 5 s after the last slotNotification while logs keep coming). Every
     logs message is charged.
   - The queue: 5,000 notes, the 5,001st dropped and counted; drainLogs oldest first, at most its max, room
     again after; the second bound as first built, 64 MiB of message text (replaced in review AE, below);
     drainLogs refuses 0, -1, 1.5, NaN, Infinity, a string, null.
   - Shedding (review AA, risk 5): over the share, one `chain-ws-logs-shed` and both ids unsubscribed (ids 4
     and 5); their late notifications and the unsubscribe answers silent; no second shed. Back after exactly 5
     minutes under the share (an over-share in between starts the wait again) with `chain-ws-logs-back` and
     new requests; an ack naming a shed id refused; an ack while shedding unsubscribed at once; a new
     generation while shed subscribes slots only, the logs back when the shed ends, live or with the next
     go-live; never shed, never back (301 s under the share ask for nothing); no shed without addresses; an
     unsubscribe the socket refuses ends the socket and the message is not read on; binary data over the
     share sheds, then ends the socket. No event carries an address, a signature or a log line.
   - Property: 1,000 random runs with two logs subscriptions (acks, refusals, notes, over-share on and off,
     5-minute steps): a logsSubscribe only on the current, live socket and never while shed; a queued note
     only from the current, live socket, on an id it mapped and has not shed since, of this generation; logs
     never reach the slot feed; an unsubscribe only names an id the socket's acks gave.
   - Planted bugs: `mut/run67.py` 71 (70 caught on the first run; a test added, never shed never back;
     `mut/run67b.py` 1, 1 caught), `mut/run68.py` 10 (9 caught; the 1 left cannot change any result).

   Done in the review AE fix (CHAIN_DESIGN.md s.36; to be re-checked by both reviewers):
   - The queue's heap bound: 2 bytes a character, 96 a line, 512 a note, at most 128 MiB (the rules pinned);
     1,019 messages of 65,536 characters fit, one more dropped, one costing exactly the room left queued, then
     even a small one dropped, room again after a drain; a flood of messages of over 21,000 empty lines fills
     it in fewer than 70 notes, 20 more dropped, and the heap grows under 400 MiB.
   - Untrusted text shows nothing through `util.inspect`, a spread or `Object.assign`.
   - The logs option: a list of one whose own iterator yields four subscribes one; a length that grows after
     its first read gives one; a length of undefined, '1' or null is a TypeError.
   - The queries read once: a `limit` read 5 then 0 resolves, decoded with 5 and sent as 5; a `before` read as
     one signature then another is refused for repeating the one sent; scratch mint bytes changed during the
     wait leave the check on the mint asked for; a `dataSize` read once, sent as 165;
     `checkSignaturesQuery` gives a frozen copy, each field read once, and the builder sends exactly it.
   - Gaps: `seq` counts every notification of a mapped id (a malformed one and two the full queue dropped
     leave their numbers out), not an unmapped or a late one; `round` 1, 2 after a shed's return, 3 after a
     new generation; `rounds`, `sheds`, `late` and `malformed` (logs only, apart from `dropped.malformed`)
     counted; a shed id's notification counted late, never decoded. Property: `seq` rises and `round` never
     goes back. A 7f count changed: a logs envelope on the slot id is an unknown subscription.
   - Planted bugs: `mut/run69.py` 28 (25), `mut/run70.py` 8 (7), `mut/run71.py` 5 (2), `mut/run72.py` 3 (3)
     on the first run; `mut/run69b.py` 4, `mut/run70b.py` 1, `mut/run71b.py` 3, all caught after the tests
     and the simplification. Both reviewers CONFIRMED the fix (review AE re-check).

   Done in the port of 2026-11-30 (CHAIN_DESIGN.md s.37; UNREVIEWED until review AF):
   - Log lines: 2,048 pass and 2,049 are refused in a transaction's meta, a simulation and a logs note; a
     21,000-line note is refused before any line is wrapped; the queue's line charge is tested at the cap.
   - A log line: util.inspect with hidden fields shown (of the line and of the note), Reflect.ownKeys and the
     earlier checks show nothing; `{}`, a frozen `{}`, null, a string and a structured clone are refused by
     untrustedText.
   - Shared ids: after the return each address takes its own confirmed-ended id again (its notes queued
     again), never the other's (even before its own asks), never one whose unsubscribe was answered `false`;
     an id ended through a late ack is taken again by its own address; an unwanted late ack giving its own
     address's confirmed-ended id is ended again, one whose end is unconfirmed is not ended twice.
   - Timers: after an hour live, stopping cancels at most 2 timers.
   - Planted bugs: `mut/run72.py` (ws.ts) 13, 9 caught; `mut/run72b.py` 4, 3 caught after three tests were
     added; `mut/run73.py` (decode.ts) 10, 10 caught. The 1 left cannot change any result (s.37).
   - The review AF fix: the storage codec's jsonParam (of a line, and of an object holding one) and
     stringifyLossless refuse a decoded line; JSON prints `[{}]` and String() `[object Object]`; inspect with
     hidden fields shows nothing; its prototype is frozen. Planted bugs: `mut/run74.py` 5, 4 caught;
     `mut/run74b.py` 1, 1 caught after a test was added.

   Done in step 8a (migration 2, C16, T3's writers; ENGINE_DESIGN.md s.14; UNREVIEWED until the 8a and 8b review):
   - Migration 2: follows migration 1 and adds only its four tables; its SQL pinned by sha256, tables and triggers
     only (no ALTER, DROP, PRAGMA, VACUUM, ATTACH or comment; every RAISE a quoted message); its copied lists tied
     to their sources. A version 1 file with data upgrades after its copy checks out; C16 refuses (`corrupt`, no
     migration run, still at version 1) a copy that is not a database, a sound copy at another version, and a copy
     with a broken foreign key; the same file upgrades once its copy is sound. Opening a copy: read-only and
     rollback journal only, never the bot's WAL file.
   - Fills: one per order, naming its own order (position, kind) in that order's final status; refused for an
     order not yet final, another position, kind or status, an unknown order; never changed or deleted; a fill
     slot exactly when landed, swap amounts zero unless landed, the real fill at 1x. Attempts (1 to 3) and cost
     lines (1 to 16, listed kinds) in order from 1, only under a fill, never changed or deleted. Shadow fills: 2x
     only, one per order, never changed or deleted.
   - The tripwires: the pause set only right after `engine:pause-set` or the owner's `owner:pause`, lifted only
     right after `owner:unpause` (a stale row never stands in for a later change); a mode changes only right after
     the matching row for that strategy (`owner:off`, `owner:paper`, `owner:golive`, or `engine:demote` from live).
     `setPaused` writes its row first; a pause already set writes nothing. The migration 1 tests build a database
     at migration 1 only.
   - repo-settle.ts (16 tests): exactly its six exports; `markSubmitted` once, paper only; a landed buy (order,
     fill, attempts, cost lines, the position open with its spend cleared, the SOL moved); a failed or expired buy
     abandoned in the same settlement; sells (a part keeps it open, the rest makes it exiting, the close returns the
     rent; a failed exit only adds its fee); a full sell with the close; one settlement per order; refused: an order
     not submitted, of another kind or position, or live; a move its kind does not make (back to opening, from
     closed, to stuck); a failed sell making exiting or closed; a stale SOL, a time before the opening, a closing
     time not the settlement's, another mint, strategy or opening time; cost lines that do not add up (each kind)
     and attempts that do not match them or the fill, four attempts refused for their count alone; the schema's
     rules in code (a fill slot exactly when landed, each swap column moved unlanded, a negative latency, 17 cost
     lines, an unknown cost kind or outcome, a roll or p out of range or fractional) and the edges that settle (16
     lines, a roll of 9,999, a p of 10,000, a latency of 0). Every refusal (28 of them, a value refused only at its
     conversion among them) caught inside the caller's own transaction leaves nothing written; a second settlement
     in the same transaction is refused. A venue's rent is a network cost line. `readBook` rebuilds the settled
     orders of its own mode only.
   - The architecture test: the write rules of s.14 for orders, positions, the paper SOL, fills, attempts, cost
     lines and shadow fills, each with canaries.
   - Planted bugs: docs/drafts/8a-mutants.py 46, 45 caught; the survivor led to the four-attempt test (re-run, 1
     caught); the before-the-first-write checks, 12, 12 caught.

   Done in step 8b, part 1 (the secret filter's input cap and BIP39 check, the address scan; ENGINE_DESIGN.md s.15;
   UNREVIEWED):
   - The BIP39 list: 2,048 words, frozen, distinct, `abandon` to `zoo`; rebuilt as the official file, its sha256
     pinned.
   - The cap: 65,536 characters scanned (a seed phrase at the cap still found), 65,537 refused as `too-long` alone
     even when they hold a secret, URL or credential word; the refusal names the caller's label, never the text;
     counted in code units (65,536 two-byte characters pass, 32,769 four-byte ones do not).
   - The word check: 19 forms of twelve list words found (capitals, title case, commas, numbered with and without
     spaces, digits, newlines, tabs and CRLF, dashes, underscores, colons, camel case, capitals and title case run
     together, capitals with dots, a JSON array, inside text, 24 words, mixed), never named twice; eleven words, a
     run broken by a word not in the list, and a list word with a letter added pass; the bot's codes and a message
     template pass; linear on long hostile text.
   - `addressLike`: 31 characters no, 32, 44, 45 and 63 yes; a run inside text found; `0`, `O`, `I`, `l`, a space
     and other separators end a run; text only (null, numbers, objects, a String object refused); linear.
   - Planted bugs: 19, 18 caught; the survivor led to the named-once test (re-run, 1 caught).

   Done in step 8b, part 2 (the decision log and the decision lines; ENGINE_DESIGN.md s.16; UNREVIEWED):
   - The log's file: exactly its exports; LOG_RULES and the twelve kinds pinned and frozen; one line per call into
     the file of its UTC day (the exact text: keys sorted, bigints as digits, ASCII, LF), `seq` from 1; folder 0700,
     file 0600 (POSIX); a restart appends; the file name ASCII with no character Windows refuses; the longest line
     the filters allow is under 4,096 bytes; a line of exactly a (tighter) cap is written and one byte over becomes a
     `line-too-long` stub; a looser cap is refused when the log is made.
   - What a line may hold: 27 kinds of break each become a `line-refused` stub with the kind and the refs (a float,
     NaN, Infinity, an unsafe integer, bigints past +-(2^64 - 1), a string value, 33 numbers, bad or address-like
     number keys, 17 codes, a capital, a space, 65 characters, an empty code, an address-like code, a credential
     word, a URL, a seed phrase as codes, a mint or pool that is not a 32-byte address, an unknown strategy, a mode
     other than paper, an unknown top-level key, codes or numbers of the wrong type); refs: an address-like or
     non-id ref, an own-shaped id one hex too long, an unknown ref key (the stub keeps the refs that passed); own
     ids with no `0` pass; no valid time or kind, null, or a hostile proxy: 'failed', nothing written.
   - Days and files: a new UTC day opens a new file, a line stamped earlier goes into the open one; rotation deletes
     only regular files of the exact name 14 or more days back (not a .bak, a non-day, another case, a folder, a
     link or its target), again in a new process; at 32 MiB the day stops, even for small lines, and the next day
     writes; fsync after fill, settle, flag and owner lines only; a failing write, short write, fsync, open, folder
     or fstat gives 'failed' and the log stays stopped; a day file that is a link or has a second name, and a folder
     that is a link: 'failed', the target untouched.
   - The builders: exactly their exports; the order line exactly; an approved entry's three lines exactly (inputs
     kept and counted); mint and pool only from the plan (a request with another mint names neither; a refusal names
     its plan's mint, no pool; never the creator); a refused entry's codes; the duplicate, latched and error lines;
     16 codes and `more-codes`, `bad-code`; 28 inputs, the reserved and bad keys and out-of-range bigints left out
     and counted; exits approved, refused, not run and error, at most 32 numbers; every built line written whole by
     the real log. The writer: a stub alerts once, a failure latches `decision-log` and alerts once; a log that
     throws is a failure, a sink that throws latches a bug; every line written in order after a failure.
   - Planted bugs: 49, 42 caught; five survivors got tests and two showed a repeated check (now one link check
     before the open and one second-name check after it); re-run, 7 of 7 caught.

   Done in the review AG fix (ENGINE_DESIGN.md s.17; to be re-checked by both reviewers):
   - Settlement against the approved order: an input one lamport over or under, an output one under the minimum, a
     spend one over the cap refused and at the cap settled, more attempts than the plan's, a plan whose attempts
     cannot be read (refused at markSubmitted, nothing written); the fixtures now store the plan's attempts and a
     close's minimum output of 0.
   - The decision log: a 2199 line and one two days ahead refused in a running log, nothing deleted, the next lines
     written; a process starting with a 2199 line deletes nothing it should not and a correct line goes into its own
     day; one deletion a new day, a folder or link under a day name passed over; ten refs of the wrong shape
     refused; a hard link's other name keeps its mode; a file swapped between the lstat and the open refused; a FIFO
     swapped in fails at once.
   - The filter: letter and two-letter labels between list words found; a three-letter non-word breaks a run; text
     over the cap is address-like. C16: an unsound copy is renamed `.unsound.sqlite`. A refusal names no mint. The
     log at runtime only from app/decisions.ts (a canary for app/engine.ts).
   - Planted bugs: 21, 19 caught; a plan of 0 or 4 attempts got a test (re-run, 3 of 3 caught); the other survivor
     was a guard that could change nothing, removed.

   Done in the own-id grammar fix (ENGINE_DESIGN.md s.18; UNREVIEWED):
   - core/ids.ts's grammar per kind: each sample passes; 21 wrong shapes refused (no underscore, one hex too many or
     too few, upper case, not hex, another kind's id, en_ with 32 hex); an unknown kind is never an own id.
   - Every id core/rng.ts draws (1,000 a kind) and both intent ids of app/approve-tx.ts pass it; 64 ids from
     `idFromBytes` written through the real log keep their refs; `or` + 32 hex (the old wrong shape) is a stub.
   - Planted bugs: 15, 13 caught; one got a test, one was a repeated check (removed); re-run, 15 of 15 caught.

   Done in step 8c (the paper model; ENGINE_DESIGN.md s.19; UNREVIEWED):
   - Units, worked out by hand: the rules pinned (the attempt cap is the reserve's, the base fee the protocol's); the
     model clamped up to its floors with the raised values named, thirteen malformed values refused, and every
     function clamping a hand-made model again; L(n) with and without the inputs' time, x2 in the shadow, look-ahead
     refused; the window's slots at 0, 1, 400, 401, 2,700, 60,000 and 80,000 ms; fees on the requested CU limit
     rounded up, x2 in the shadow, a tip only through `landedTip`; the clamp rule at p75 - 1, p75 and p75 + 1, p
     with and without the clamp, capped, x2; the roll against an HMAC computed apart and three fixed values, landing
     at the roll and refused one above it, other seed grammars refused; fills on a pool and on the curve, buy and
     sell, with the fee max and the side's fee, the overlay (both venues, an exact vector each), the shadow, the fee
     cap and every refusal (wrong read, not paper, not a swap, bad reserves, a complete or inconsistent curve).
   - Properties (1,000 cases each): a fill is exactly the venue math at the higher fee minus the competition, and
     never above the decision's own math; more competition never gives more; the shadow never better in out, fee,
     priority, base, tip, p, latency or landing; the floors and the names of the raised values; priority on the
     requested limit; p's rule; the clamp rule; the roll fixed by seed and attempt, landing exactly at roll >= p;
     a round trip through our overlay loses at least both venue fees, at 1x and 2x, on both venues; an empty side
     gives no fill; and 10,000 seeds spread the roll evenly (a fifth below 2,000, mean near 5,000).
   - The architecture: execution/ pure, storage unreachable at runtime, only createHmac from node:crypto (17
     canaries); the examples that used execution/ as an impure folder now use ingest/.
   - Planted bugs: 73, 68 caught; four got tests, one was a check that could change nothing (removed); re-run, 6 of
     6 caught.

   Done in step 8d, part 1 (the planner and the size preview; ENGINE_DESIGN.md s.20; UNREVIEWED):
   - The planner: exactly its exports; a buy plan field by field (the minimum output rounded up), passed by
     risk's real re-check on a context the test makes apart; quote facts and output only from the market; the
     slippage, CU limit and CU price within the caps and their hard values, the landing cap binding a small buy;
     attempts min(allowed, 3); a plan on another quote, a smaller size, a lower quote or a stale slot refused by
     risk; 18 malformed buy inputs refused. Exits: the size floor(sellable x fraction / 10,000); close-after only
     for a whole agreeing holding with nothing in flight; null when nothing to sell; the sellable above min(ledger,
     chain) refused; the account close for an exiting position, and a bug when it holds tokens; slippage and
     landing by urgency; nine malformed exit inputs refused; every plan through the secret filter.
   - Properties (1,000 cases each): random buys and exits pass risk's re-check, ask at most 3 attempts and pass
     the secret filter; an exit sells exactly its fraction and closes only a whole agreeing holding. previewBuy
     agrees with approveBuy on all of the existing random approval cases (stage, reasons, size, limit, binding
     cap, minimum, attempt fees).
   - Planted bugs: 31, 25 caught; five got tests or a fix, one was a repeated check (removed); re-run, 8 of 8.

   Done in step 8d, part 2 (the entry and exit steps; ENGINE_DESIGN.md s.21; UNREVIEWED):
   - The entry step on the real T1: an entry that passes (the market worked out apart: the read's slot, buy fee
     and fee config, venue math; the preview's size equal to T1's stored size; the reader asked at P1); a
     duplicate before any read; a refused preview recorded once by T1 at the pool minimum; a world that moved
     between the preview and T1 refused by T1; latched, no slot, three bad signals; twelve failed, wrong, stale,
     unquotable or rent-less reads, nothing recorded; a stale money check; the curve; a fee-free pool's exact
     output.
   - The exit step on the real T1: a full exit with close-after; the overlay in the quote; a fraction; a sell in
     flight (the rest planned, T1 refuses); nothing to sell, a position not open, a missing one, three bad signals,
     no exit number used; eight failed, wrong, stale, overlay and quote cases; KILL, a halt and latched entries do
     not stop it; the account close of an exiting position.
   - exactOut: the same math as the fill, the fill being it less the competition; refusals.
   - Blocks: every breaker's reason and every fixed reason is a stored code; T1 records a breaker refusal.
   - Planted bugs: 30, 25 caught; four got tests, one repeated check removed; re-run, 5 of 5.

   Done in the review AH fix (ENGINE_DESIGN.md s.22; UNREVIEWED until both reviewers re-check):
   - checkedRead: a good read comes back as a frozen copy (curve and complete curve too, the slot and reserve
     edges); every venue of risk/plan.ts known; another venue, pool or mint and an unknown venue (even when
     named as the target) are wrong-read; 19 hostile shapes are bad-read; not an object, a throwing getter, a
     Proxy are bad-read; a getter that changes its answer is read once (reserves and fees).
   - overlayOf per pool: only the asked pool's landed fills count; pool A's fills never move a quote or a fill of
     pool B; a fill without a pool, an empty or non-string pool are bad-overlay.
   - classify: PlannerError is error:planner, each PaperModelError code error:paper-<code>, both a bug of the
     intent; a forged code or a getter code is unexpected.
   - The decision log refuses 32 seeds and 32 nonces made by idFromBytes as codes, whole or inside one; four
     named cases as stubs; near-misses pass.
   - Both steps: hostile reads are bad-read (nine and five shapes); a throwing planner, fee source and id source
     are step-error with their bug alert at t1-buy or t1-exit; a fault sink (and exit watch) that throws still
     leaves the not-run; a null or throwing signal, verdict or pool is a not-run. The exit step: a spy exit watch
     hears failed on each not-run after the position read and nothing on the others; five overlay errors raise
     exit-blocked; an overlay fault is alerted (error:unexpected, error:paper-bad-overlay); the overlay is asked
     for the read's pool; six wrong id shapes are bad-request; real-shaped ids throughout.
   - Property (tests/property/app/steps.property.test.ts, 1,000 cases each, a fresh world a case): neither step
     ever throws for any read, fee source, rent cache, overlay source, id source, signal, verdict or pool; an exit
     not-run after the position read is told to the exit watch.
   - Architecture: chain/http.ts and chain/ws-socket.ts only from cli/; chain/ out of execution/; eight canaries
     and one for the folder rule (MAX_REQUEST_BYTES moved to chain/limits.ts so nothing imports the doors).
   - Planted bugs: 49, 48 caught (45 over the source with the unit tests, 4 over the architecture rules); the
     survivor was a repeated null check: removed.
   - After the re-check (s.22.4): a getter on a curve's `complete` read once through checkedRead; pump-curve reads
     with a bent curve in the steps property; bare and re-prefixed seed and nonce bodies refused in codes and a
     number key; non-canonical fill and asked pools are bad-overlay; error:paper-look-ahead latches; the entry
     step's intent read failing. Planted bugs 9, 9 caught.

   Done in step 8e, part 1 (the paper executor; ENGINE_DESIGN.md s.23; UNREVIEWED):
   - The executor: exactly its export; refused without its parts; a buy that fails then lands, every field of the
     fill and its attempts worked out by hand (waits, read floors, priorities, fees, rolls, p); golden replay;
     the clamp (p75 above the bid, unknown, throwing; equal is not clamped); every attempt failing; at most
     min(plan.attempts, 3). The gate: closed before attempt 1 (gate-closed, no fees, nothing read), closing or
     throwing before attempt 2, never asked by a sell. Reads: read-early, six read-failed shapes (null, a throw,
     another pool, a fee of 10,000, a slot as a number, empty reserves); the window before attempt 2 (past 1,137
     or unknown: window-passed, no fees, expired; 1,137 sent); past the end (1,151: read-failed with fees,
     expired, nothing priced; 1,150 lands); below-min-out and curve-complete with fees; the minimum and the roll
     at their exact edges; the tip only when landed. Exits: a closing sell refunds the rent locked, a plain sell
     nothing; a close-account reads no pool, lands at the feed slot, and with no feed slot is read-failed. Bugs:
     look-ahead, a bad seed, not paper, not an order kind, a bad plan, a bad model, a bad time, a malformed run,
     a thrown PaperModelError (its code), a forged code or other throw (unexpected): no fill, nothing read.
   - attemptDelayMs: k x n x extra, the floor clamped, L(n) = k D + the delay; refusals.
   - Planted bugs: 30; five survivors got tests; re-run 30 of 30.
   Done in step 8e, part 2a (T3; ENGINE_DESIGN.md s.24; UNREVIEWED), on orders made by the real T1 and T2:
   - repo-settle.ts readers: readSettleOrder (the plan's close flag and pool; nine malformed plan texts refused),
     poolFillsOf (each fill with its own order's pool, oldest first; a plan without a pool refused).
   - settleTx: a landed buy to the lamport (order, fill, attempts, cost lines, position, SOL, max spend cleared);
     duplicate (nothing written); a failed and an expired buy abandoned in the same transaction; gate-closed before
     attempt 1 (no fees, no cost line); a clock behind the opening books at the opening (C29); a full sell with the
     close (closed, rent refunded), without it (exiting, then the close-account closes it), and one that did not
     land (open, fees in the basis). Halts (paper-ledger:paper, bug alert, latch, nothing of the fill written): a
     ledger rule, under the minimum, an order still approved, a sell paying rent, a shadow fill, another position or
     kind, four attempts, nine malformed fills; the re-read: eight stored values bent one at a time (venue fees,
     opening time, strategy, max spend, account time, fill latency, fill seed, a cost line) and a deposit total
     (conservation, error:ledger). Busy: an error to retry, nothing written, then one settlement. Every statement
     times five fault classes: nothing of the settlement written; constraint and bad-param halt, the rest do not.
     markSubmittedTx; overlayFor (the pool asked for only; a non-canonical pool refused); the source reads the
     whole book (no VALUATION_ONLY). Architecture: app/settle-tx.ts only from app/paper-step.ts and
     app/reconcile-tx.ts, with canaries.
   - A finding in reviewed 8c code (the shadow property failed on 2 of 40 runs): a curve's real tokens were
     halved before their sign was checked; fixed, with a unit test of the counterexample; 48 of 48 runs pass.
   - Planted bugs: 26, 26 caught.
   Done in step 8e, part 2b (the paper step; ENGINE_DESIGN.md s.25; UNREVIEWED), end to end with the real entry and
   exit steps, T1, T2, the executor and T3:
   - A buy: T1's 3 lines before the redeem, landed, the fill equal to the paper model at the fill slot, the book to
     the lamport, T3's lines with mint and pool, no seed in any code, the info alert. An exit: its quote and fill
     include the buy's own overlay (and differ from the fill without it), the closing sell refunds the rent, the
     round trip loses its costs, realized equals the SOL lost.
   - Refused T1 (lines only); a used token (redeem-refused, alert, refusal line); the gate before attempt 1 for the
     KILL file, a halt, the latch, KILL seen, the stored KILL, the pause, the entry stop, the daily stop, the streak
     halt and five breakers in scope (gate-closed, no fees, closed at no cost), and four out of scope (lands); an
     exit lands under a halt, the latch and KILL; an exit that fails is told to the exit watch; look-ahead and a bad
     seed before the redeem (nothing used); a run bug (no fill, order left submitted, bug alert, line); T3 busy
     twice (settles after two 2 s waits) and six times (unsettled, storage-busy, settle-busy); a throwing writer (a
     buy: latch and redeem-refused; an exit: still lands); a throwing redeemer, seed source and a null order
     (not-run); an exit that throws (paper-exit alert, exit watch); every line through the real decision log (all
     'ok', no seed, no creator). decisions.ts: settleLines for halted, error, duplicate and settled, the optional
     numbers left out when null; paperRefusalLine. engine.ts: an Rng without seedId refused; ids.seedId.
   - Planted bugs: 43, 41 caught; the two survivors cannot change a result (s.25).
   Done in step 8f, part 1 (the paper reconciler; ENGINE_DESIGN.md s.26; UNREVIEWED):
   - portfolio/reconcile.ts on a hand-made book (a landed buy, a failed sell): consistent (nothing); each check
     alone: conservation (the SOL, a basis), the fills per settled order and the order per fill (a missing fill, a
     second fill, another status, an unsettled order with a fill, a fill with no order), R1 (eight ways, and the cap
     itself passes), cost lines (five ways; a venue's rent passes), each of the 11 summed columns and a venue fee
     moved, a landed sell with a tip (consistent), an opening with a fill, an unreadable plan, a shadow fill; stale at
     120,000 ms (no) and 120,001 (yes), held by a run (no), approved (no); a problem named once, frozen.
   - app/reconcile-tx.ts on the real chain: at the boot an approved and a submitted buy failed with 3 restart
     attempts of 65,000 each, both positions closed, the SOL down by both, an alert and one line; nothing to do;
     a consistent book (counts only, no refs); the 120-second rule at its edge and with a run holding the order;
     a stored venue fee bent (halt, bug alert, latch, the codes); six unreadable plan texts (halt, left approved);
     a restart that cannot be marked (restart-failed) or that T3 refuses (settle-refused), at the boot and
     periodically; a writer that throws (latch decision-log, nothing stops); a handle that throws (error, latch).
   - paper-step: the order held in the running set at every wait of its run, and released after.
   - Planted bugs: 31 then 7 (s.26): every survivor a test or a removed repetition; re-run 7 of 7.
   Done in step 8f, part 2 (C55, the exit fee budget per Athens day and the 2-day stop; ENGINE_DESIGN.md s.27;
   UNREVIEWED):
   - app/caps.ts exitBudgetOf, pure: no exit yet; today's unlanded fees and tips count, yesterday's and landed ones
     do not (Athens midnight to the millisecond); the budget to the lamport (0, never below); the 2-day stop at its
     edges, a landed exit ending the run, the first failure counting; Athens days across the DST day (2026-10-25).
   - T1 on real failed exit fills (T1, T2, markSubmittedTx, T3; own ids; attempts charged by paper-model
     attemptFees): exactly a plan's worst fees left (approved), one lamport short (exit-fee-budget), the whole budget
     spent (stopped, nothing written, no exit number); an hour of asks every 2 s on a spent budget (alerts once a
     minute, exit-blocked once in ten); whole again at 00:00 in Athens; expired counts, landed, the buy and other
     positions do not; the 2-day stop at 23:59:59.999 on D+1 (not yet) and 00:00 on D+2 (stopped, nothing written),
     a landed exit starting the count again; exitFillsOf (order, a landed fill first at the same millisecond, frozen,
     a failed account close, an unknown position). The two tests that set failed_fees by SQL are gone.
   - Planted bugs: 24, 21 caught; one survivor got a test, two equivalent (s.27).
   Done in the review AI fix (ENGINE_DESIGN.md s.28.1; UNREVIEWED until the re-check):
   - The stale rule: an approved order too (120,000 ms no, 120,001 yes, held by a run no; landed, failed and expired
     never); end to end, an exit left approved blocks the next exit until the reconciler fails it, then the position
     is sold again.
   - exitBudgetOf: a fill dated on a later Athens day counts as today's.
   - The buy gate: the strategy switched off, its pause and its off, a ban of the token (closed); another strategy's
     mode or pause, a pause that ended, a ban of another token (open).
   - paperStep: five malformed orders (null and undefined requests, getters on request, positionId and kind) are
     not-runs, never rejections.
   - The executor: every plan field read once through getters, the same fill as the plain plan; a plan that is not an
     object is bad-plan.
   - reconcileLine: codes and counts only, the codes filtered, the counts copied; four shapes through the real log.
   - Planted bugs: 21, 21 caught.
   - After the re-check (s.28.3, security N1): the five malformed orders also check the fault's site (paper-exit for
     the four exit shapes, not for a throwing kind); planted bugs 2, 2 caught.
   Done in step 8g, part 1 (the transport, the decoder, the owner check and S2; ENGINE_DESIGN.md s.30; UNREVIEWED):
   - telegram/transport.ts against a local 127.0.0.1 server, with a canary token: the three bodies to the byte (offset,
     limit, timeout 25, allowed_updates on every call; the chat id an exact integer up to 2^42 - 1; link previews off,
     no parse_mode; one row of buttons; the query id only) and the timeouts asked (35 s, 10 s); the token's shape
     (the three documented examples, the edges 13 digits, 30 characters, 80 in all; 20 refused shapes), the token and
     its part after the colon registered (in any case, hex, base64), a refused token never registered nor repeated;
     a non-JSON or non-UTF-8 200, a gzip bomb stopped past 5 MiB, exactly 5 MiB read and one byte more too large, the
     socket closed at once past a cap; nine error statuses as method and number only (no description), error bodies
     at most 4 KiB, a 421 a transport failure seen once or twice by the server (s.30 difference 3); 17 retry_after
     cases (body, header, neither, floats, strings, negatives, dates, out of range; only a 429, only JSON); a redirect
     refused unreached; a stalled answer as timeout or shutdown; a stopped bot sends nothing; fetch failures (thrown,
     rejected, a body failing mid-read, a release that throws) never throw; exactly one getUpdates in flight (busy,
     unsent; freed after every ending); 9 bad polls, 24 bad messages and 7 bad query ids are TypeErrors with nothing
     sent; the largest valid request under 8 KiB; no outcome or TypeError of any path names the token, its parts, the
     host or the path.
   - telegram/updates.ts: a private text message and a callback as exact bigints; an inaccessible message's chat; no
     chat id under callback_query_mode auto or inline; each foreign marker with five values (null, false included),
     look-alike keys ignored; unknown keys ignored anywhere; 8 other kinds and none refused, both kinds refused; 23 bad
     messages and 19 bad callbacks each refused; floats written 1.0 or 1e3 and -0 refused; the id edges +-(2^42 - 1);
     4,096 characters and 64 bytes read; the offset the highest + 1 in any order, after ids restart lower, with
     refused updates; 16 unreadable answers and 11 broken batches malformed with the right offset; 101 updates; no
     refusal or malformed batch carries a stranger's words or name.
   - telegram/auth.ts on decoded updates: the owner's text and press pass, frozen; 12 message conditions and 16 press
     conditions each alone with its code; six foreign markers; refused updates; the paired id's range; a property
     (300 runs) that only the exact id passes for sender and chat; no drop or pair refusal carries a stranger's words,
     name or id; the pair claim (sha256 of the lower case), 17 drops each with its code; pairCodeFrom (vectors, every
     one of the top 60 bits counts and the last 4 never, as a property), pairCodeHash, sameHash (32 bytes only).
   - core/runtime-check.ts: each of the four variables with 11 values and in any case of its name, look-alike names
     not; 14 foreign flags and 6 other versions; the refusal text (ASCII, names, no value); the canary in real child
     processes from a clean environment against a local server: the positive control (NODE_DEBUG=fetch prints the
     canary path, else the test fails), 18 refused runs with nothing sent and no token or value printed, the clean
     baseline poll; and the suite itself on v26.13.0.
   - Architecture: telegram/ pure (createHash and timingSafeEqual only), the transport naming fetch and AbortSignal only,
     fetch in the decoder or the check refused (17 canaries, 4 passing); the transport and the loop from cli/ only,
     the decoder and the check from app/telegram-loop.ts only (13 canaries, 4 passing); the brand rule over src/ and
     12 ways to mint it caught (assertions, literals, a merged class, a copy, a function cast), uses of it not.
   - Coverage: telegram/ gated at 90% (gates test updated); the four files 100% of lines.
   - Planted bugs: 111, 106 caught; two survivors got tests, one repeat removed, two re-run (6 of 6; s.30).
   Done in step 8g, part 2 (migration 3, repo-telegram.ts, repo-pairing.ts; ENGINE_DESIGN.md s.31; UNREVIEWED):
   - Migration 3 (raw SQL through the wrapper): follows migration 2, four tables and their two rows, STRICT, TEXT or
     INTEGER only, pinned, no ALTER, DROP or comment, every RAISE quoted; its copies tied to their sources (the id bound,
     the largest offset, the text cap, 10 minutes, 5 tries, 60 s); an upgrade of a version 2 file with data through its
     pre-migration copy. Each tripwire alone: a code only right after the server's pair-code row (no row, another
     action, another server action, the owner's row, an older or no audit id, tries set), never twice on one row,
     burned or not; parts together, issue and expiry kept; tries up one at a time, four at most; the owner only right
     after the owner's pair row from Telegram, with the code burned, within [issued, expiry) (the first and the last
     millisecond, both id edges), never unpaired (also with a live code and an `owner:pair` row), the pairing time
     never alone; the offset's range; a confirmation for the paired owner only, an own nonce (six bad shapes), one
     action with exactly its arguments (eleven bad ones), 60 s exactly, one open per chat, closed once, confirmed only
     within its window (both edges) and only while its chat is the paired owner; the outbox's kinds, severities,
     counts, button nonce, text (eight bad texts and a blob), queued first, final once sent or dropped, never deleted
     while queued.
   - The repositories (30 tests): a new code stored as its sha256 only, after the server's row, replacing a pending
     one, a re-pairing that leaves the owner, five refusals with nothing written, a code from 8 bytes paired in upper
     case; the claim: no code writes nothing, a match pairs and writes the owner's row from Telegram, five wrong tries
     from anyone burn the code, a hash wrong in its first or last byte, the window's edges and a clock behind, a
     re-pairing naming the previous owner, nine bad claims and a getter read once; the offset; confirmations: each
     action handed back exactly once, cancel, expiry at 60 s, a clock behind, an unknown nonce writing nothing, a
     re-pairing, a tap checked against another id or a stale one, superseding, the 3-in-10-minutes count, sixteen
     refusals to open; the outbox: send order, coalescing by code and severity with the 10-minute hold from the last
     send, the count's maximum, overflow at 500 step by step, a rejected send, texts refused (empty, 1,001 characters,
     tab, CR, non-ASCII, an address, hex runs bare, 33 long, inside a word, under sd_, cf_, tk_ or en_, 32 digits, a
     URL with a token, a seed phrase; whole order and position ids pass), bad codes, severities and button
     nonces; the prune's edges and a clock near 1970; bad-param for what a typed caller cannot pass; a tampered text,
     nonce or tunable's name a bad cell.
   - Architecture: repo-telegram.ts from app/telegram-loop.ts and app/owner.ts only, repo-pairing.ts from cli/ only
     (9 canaries, 4 passing); each file's one actor and one action as literal types (7 canaries, the right pair
     passing); the write rules of the four tables (30 canaries, 15 passing).
   - Coverage: repo-pairing.ts and schema-v3.ts 100%, repo-telegram.ts 100% of lines.
   - Planted bugs: 94, 80 caught; three repeats removed, five survivors got tests and five canaries, one equivalent
     (written down); re-runs 12 of 12 (s.31).
   Done in step 8h, part 1 (the command parser and the explain readers; ENGINE_DESIGN.md s.32; UNREVIEWED):
   - telegram/commands.ts: every command of s.7 with its arguments and the refusals of each (trades 8, why 8 ids, set
     11 values and 10 names, resume 5), sixteen later or other names unknown, 14 near misses of the exact form (case,
     @suffix, spaces, tab, NUL, no-break space), the length cap, and a property (2,000 runs) that no refusal carries
     the text; non-strings refused.
   - storage/repo-explain.ts: a landed buy explained field by field (intent codes and plain values, decision, fill
     without its seed, two attempts, six cost lines, the position), frozen; a failed buy; a waiting exit (no fill);
     unknown ids null, other id kinds refused; a tampered reason a bad cell; a position's two orders in order; the
     last n trades newest first with fees (rent apart) and out only when landed; counts outside 1 to 10 refused.
   - Planted bugs: 26, 23 caught; one equivalent (written down), two got tests; re-run 2 of 2 (s.32).
   Done in step 8h, part 2 (the message templates and the owner's handler; ENGINE_DESIGN.md s.33; UNREVIEWED):
   - telegram/format.ts: SOL shown exactly from lamports (nine cases to +-(2^64 - 1)), a mint as 4 + 4 (six refused
     shapes), ages at each boundary; an id only through its slot (seven wrong order ids and three wrong position ids
     refused, a seed, a nonce and an address-like body among them); every template's text passes the outbox's rule
     (ASCII, 1 to 1,000 characters, no secret, address or foreign 32-hex run); /status with every flag, the latch, Telegram
     down and the stub counts per kind (S13); /positions, /trades, /limits and /why cut with how many were left out;
     /why of the largest trade (u64 amounts, 3 attempts, six cost kinds, 16 reasons of 63 characters, 32 inputs) in one
     message, money lines first; a reason with a 32-hex run, an address, twelve BIP39 words or a bad code withheld or
     refused; a position's orders newest first, the ones not read counted; the confirmation and every outcome reply
     (s.17.15: applied, waits with /cancel, cancelled, kept, demoted, restarted, the clock behind; each /resume
     refusal in its own words); the decision-log-failed alert says new buys stop until a restart (R6); the withheld
     text.
   - core/redact.ts messageTextProblem: the shape, secret, address and hex-run cases, own ids passing; core/rng.ts:
     an id whose hex body has no 0 (a base58 run of 32) is drawn again, 6,000 drawn ids pass the address scan, 16
     refused draws throw rng-filter; nonceId.
   - app/decisions.ts: the writer's stub counts per kind (a frozen copy); ownerLine (codes, the tunable in lower case,
     every tunable distinct so, a value past u64 left out, the real log takes it).
   - app/owner.ts on a real database with a paired owner: each read-only command (nine) queues one reply and writes
     nothing else; /status, /strategies (a pause and an off by their own kind), /limits (risk, exits and paper only),
     /pnl (the book's sums); /why of a landed buy (never the seed or the whole mint), of a position (newest first; 64
     orders: every one shown or counted); a withheld text (a stored mint that is no address) with a bug alert and no
     latch; s.7's never-possible commands unknown and nothing changed; /set opens one confirmation bound to the owner
     and the action, its reply carrying the nonce for the buttons only; Confirm runs exactly the stored action as
     owner-telegram once (the second press unknown); Cancel; 60 s; a new command supersedes the open one; /rollback;
     /resume streak lifts its halt, the peak without a fresh money check refused; /cancel at once (refused, and done
     while a strategy is live); 3 confirmed per 10 minutes, the 4th slowed down before anything is opened, the
     window passing; a broken nonce source, a closed database, a withheld text that cannot be queued, a writer that
     throws: never a throw, a press always answered; an update checked against another id opens nothing.
   - The architecture test: app/owner.ts only from app/telegram-loop.ts (and never re-exported); the owner's
     transactions take the literal 'owner-telegram' in app/owner.ts and 'owner-server' in cli/, nobody else calls
     them (six canaries: a variable, a const of the literal's type, the server's actor, an assertion, Telegram's actor
     at the server, the engine); s.7's never-possible list as import canaries for app/owner.ts and app/telegram-loop.ts
     (the jump confirmation and its writer, the observation, the server's writers, the owner's transactions past the
     handler).
   - Planted bugs: 59, 51 caught, seven got tests (re-run 7 of 7), one equivalent (ENGINE_DESIGN s.33).
   Done in step 8h, part 3 (the Telegram loop; ENGINE_DESIGN.md s.34; UNREVIEWED), with a fake transport, a real
   database, a test clock and a test monotonic clock:
   - the poller: the next offset stored before a batch is handled and asked from next time (limit 20); stored even when
     handling fails, and a batch whose offset cannot be stored not handled; a malformed batch moves the offset past its
     highest readable id and polls next with limit 1, two in a row open TELEGRAM_DOWN; a body too large polls next with
     limit 1; 409 stops polling for good (fatal alert, line, down; sending goes on and twelve minutes of good sends never
     close it); 401 and 403 on a poll, 403 on a send stop both; 429 waits 7 s, 60 s without a value, 600 s quietly,
     601 s with an alert and down, the transport's largest wait in full; failures back off 1 s to 60 s with jitter,
     reset by a success; busy a bug alert;
   - pairing: before an owner only /pair CODE is tried, strangers get nothing; a match pairs and the owner is told; a
     new code while paired is announced once; a claim from another chat moves the bot and the old owner is told directly;
     with no code pending a stranger's /pair counts as not-owner; wrong codes count as pair:wrong, the fifth burns;
   - the dispatcher: the owner's /set and press reach the handler, the press answered by its query id; a stranger's and
     a forwarded message dropped and counted, reported only after the hour, once; 20 commands a minute, then one slow
     down a minute and nothing done, a press beyond still answered, a minute later handled again;
   - the outbox: the sink never throws (null, a getter that throws, a bad severity), writes nothing itself, holds 500
     (the oldest info goes, the overflow reported); codes with a 32-hex run, an address or a bad grammar stored as
     bad-alert-code; one message per 1.2 s to the paired owner, a confirmation's two buttons, a coalesced count, 400
     dropped and never retried, nothing sent before pairing, 429 and a failed send keep it queued; the prune hourly;
   - TELEGRAM_DOWN at 30 minutes, closed after 5 minutes of good polls (a failure restarts them); /status shows it;
   - faults: one update that fails is reported and the next run; a failed read before a poll or a send, a transport
     that throws, a writer that throws, a closed database: never a throw; shutdown outcomes; run() ends on the signal
     (already aborted, during a poll, during a wait);
   - canaries: no stranger's text, name or id in any outbox text, sent text, line, alert or audit detail.
   - Planted bugs: 49, 40 caught, eight got tests, one repeated guard removed, re-run 8 of 8 (ENGINE_DESIGN s.34).
   Done in the review AJ fix (ENGINE_DESIGN.md s.35; UNREVIEWED until both re-check): TELEGRAM_DOWN by direction (polls
   failing 60 minutes while sends go through: a warning at 10, DOWN at 30; a poll's 429 of an hour not closed by sends;
   a due message failing, or answered 429, for 30 minutes while polls are good; closing only after 5 minutes of good
   polls from the opening and with no due message failing); housekeeping on its own timer while the sender waits a
   429; the mover one alert at a time (busy keeps them all, a refused one dropped alone and counted); a 429 sleep at
   most an hour; /trades fees with venue rent equal the fill's; the start check's TLS, CA and proxy switches (unit
   cases, child processes refusing with nothing sent, positive TLS controls with a throwaway certificate); the brand
   rule's any-typed values (seven canaries). Planted bugs 27, 24 caught, three got tests (re-runs 4 of 4).
   Done in the AJ re-check fix (ENGINE_DESIGN.md s.35.1; UNREVIEWED until the 8i round): the mover's clock once a pass
   (a throwing or far clock keeps every alert), a pass bounded by the alerts it found, an alert dropped alone only for
   its own text or values and two in a row ending the pass, each with the fault sink wired to the loop's sink (and a
   sink pushing two alerts a report, which fails rather than hangs); down() fresh without housekeeping (both
   directions), true once run() ended or rejected or the monotonic clock fails, and /status reading the same;
   NODE_USE_SYSTEM_CA refused in any case and in the child processes; the brand rule's deep check (thirteen canaries,
   seven passing cases); the openssl helper's environment and cleanup. Planted bugs 16, 15 caught, one written reason.
   Done in step 8i (ENGINE_DESIGN.md s.36; UNREVIEWED), tests first:
   - tests/unit/portfolio/shadow.test.ts: clampShadow field by field (a better shadow held to the real fill, a worse one
     kept, a buy's rent, never landing where the real did not, the higher fee and latency when not landed, two kinds or
     two inputs refused, every malformed field, a getter read once); shadowTrade on hand-worked trades (the real PnL as
     the net SOL flow; landed throughout with fewer tokens, the same share sold, each output scaled; a failed shadow sell
     writing its share off; exits at no lower fee; a missed entry keeping none of a gain and all of a loss; a missing
     shadow at twice the fees; a buy that never landed; a close's refund no higher and a failed close losing the rent;
     open while tokens or rent remain; every impossible trade; a PnL beyond u64 an amount error);
   - tests/property/portfolio/shadow.property.test.ts (invariant 9 per trade, 1,000 cases each): random trades built
     through the real ledger, random shadow fills (any status, 0 to twice the real amounts, a tenth missing): closed in the
     2x ledger exactly when the books hold neither tokens nor rent, the real PnL the books' net SOL flow (their realized
     PnL once closed), the shadow PnL never above it; clampShadow never better in any field, and stable;
   - tests/unit/storage/repo-shadow.test.ts: a worse shadow stored at multiplier 2 with the books untouched and no
     position, plan or token column; an equal one stored; each better field refused (bad-param) for a buy and a sell;
     landing only where the real fill landed; an unknown, unsettled or other-kind order and another seed refused; one per
     order; migration 2's rules refused by the file's own checks; a getter read once; a tampered cell a bad cell;
   - tests/unit/execution/paper-exec.test.ts: the 2x model through the executor (twice the waits and read floors, every
     fee twice, p twice, the 2x output), and its slippage limit at the real price on the same read;
   - tests/unit/app/paper-step.test.ts, end to end: a buy's shadow on the same plan and seed at P3 and twice the costs,
     one clamped row after T3, the books untouched, the trade never waiting for it; shed reads failing the shadow only;
     the order's own gate stopping the shadow; an exit's shadow, and a shadow that never answers, a runner or a job that
     throws never stopping the sell; no row and no shadow fault when T3 did not book; busy retries then a report at the
     shadow site; a run that cannot start, a clamp refusal and a run without a fill reported at the shadow site;
   - tests/architecture/import-graph.test.ts: repo-shadow.ts and shadow-step.ts restricted; the shadow step's runtime
     imports allow-listed (thirteen canaries, an allowed set).
   - Planted bugs: 61, 56 caught, three got tests (re-run 3 of 3), one repeated guard removed, one written reason
     (ENGINE_DESIGN s.36).
   Done in the review AK fixes (ENGINE_DESIGN.md s.36.1; UNREVIEWED until both re-check), tests first:
   - tests/unit/app/paper-step.test.ts: the shadow's store is one try (a busy database: one transaction tried, no wait,
     no row, one busy report and no storm, nothing latched; a refusal that is not busy never retried);
   - tests/unit/core/runtime-check.test.ts: `--disallow-code-generation-from-strings` required ('code-generation': no
     flags, the other allowed flag alone, look-alikes as both refusals, its place after 'exec-argv' and before
     'node-version', its text); REQUIRED_EXEC_ARGV frozen and allowed; the child-process refusals for a missing flag, each
     refused for its own cause alone; a control: under the flag eval, Function, new Function and an import inside new
     Function throw EvalError, without it each runs;
   - tests/architecture/import-graph.test.ts: eval and Function banned in every folder (a canary of 17 bad shapes, 6
     passing ones); the brand rule's predicates, assertion signatures, overloads, declare statements and augmentations,
     type-parameter defaults and inferred generic calls (canaries b33 to b45, a passing case for each); repo-shadow.ts
     only inserts into shadow_fills (8 cases); the virtual programs as ES modules with every passing file held to no
     diagnostics (its own canary).
   - Planted bugs: 41, 39 caught; the two survivors were one repeated exemption (removed) and the other's missing
     cases (two added); re-run 2 of 2 (ENGINE_DESIGN s.36.1).
   Done in the AK re-check fixes (ENGINE_DESIGN.md s.36.2; UNREVIEWED until the first Phase 3 round), tests first:
   - tests/unit/app/paper-step.test.ts: the shadow runner's faults recorded, the busy test asserting exactly one
     `shadow:busy` report (the reviewer's mutant caught);
   - tests/architecture/import-graph.test.ts: the other doors to code from text (42 bad shapes, 12 passing: the global
     object through its own members, destructured eval and Function keys, node:module, node:repl and node:vm in every
     folder, process.binding and _linkedBinding, a bare or renamed process, node:process re-exported or imported
     dynamically); repo-shadow.ts's runtime imports allow-listed (11 bad shapes, its real imports passing); review K's
     clock canary takes process's members by name.
   - Planted bugs: 32, 29 caught; the three survivors got cases, re-run 3 of 3 (ENGINE_DESIGN s.36.2).
   Done in step 3a (PHASE3_DESIGN.md s.14; UNREVIEWED, to review R1 with 3b), tests first:
   - tests/unit/chain/limits.test.ts: the P1 reserves pinned (per method, 12 in all, each with P0's within the cap;
     the totals, data and in-flight values; the reserves fit their caps together).
   - tests/unit/chain/budget.test.ts: P2 to P4 leave the P1 room per method (getMultipleAccounts 6 + 6 + 8),
     simulateTransaction and getProgramAccounts never for P2 to P4, in all, data, in flight, the stream over its share
     one byte into the P1 bytes, a cap learned below both reserves, the tightening; existing tests moved to P1.
   - tests/property/chain/budget.property.test.ts: with P1 reserves tightened or not, the stream's share, P2 to P4
     never past 3 in flight nor into the P1 room per method and in all (without learning).
   - tests/unit/chain/client-3a.test.ts: classifyFailure for every failure kind x method x feature x priority, the
     cases one by one, TypeErrors.
   - tests/unit/chain/decode-7h2.test.ts: 2,049 lines is 'lines' for a transaction and a simulation (lines unread),
     'shape' when anything else is wrong too.
   - tests/unit/chain/client.test.ts: `judged` with and without a feed, with and without a context slot; chainTime
     'ahead-of-feed' at feed + 1 and at feed + 150, a reading at the feed's slot.
   - tests/unit/chain/rpc-3a.test.ts: the extended accounts query on the wire, frozen and copied; 19 other shapes
     refused, the sized form unchanged; the decoder takes 166, 170 and 302 bytes and refuses 165 bytes, another owner,
     another mint or a short slice.
   - tests/unit/risk/blocks.test.ts: CLUSTER blocks every entry.
   - Planted bugs: 50, 49 caught; the survivor equivalent (PHASE3_DESIGN s.14).
   Done in step 3b (PHASE3_DESIGN.md s.15; UNREVIEWED, to review R1 with 3a), tests first:
   - tests/unit/chain/ws-logs.test.ts: the share recycle (C23) with and without logs at 59 and 60 s, under the share
     never (ten minutes under, a run broken by one under-share message), at most once in 5 minutes across sockets, a
     recycle ending its run, a run ending with its socket; an address left off by an unconfirmed end (C24, review
     AF): `live` below the number asked, late notes, a recycle mapping both; the share recycle in that case.
     ws.test.ts: the rules pinned.
   - tests/unit/core/redact-address.test.ts: the scan on nested values, keys, the exact allowed mint or pool and the
     same inside text, a 32-byte value inside text, bigints, UntrustedText, non-plain values, getters, symbol keys,
     holes, hidden properties, an Array subclass, 16 and 17 deep, 8,191 and 8,192 values, a long sparse array, the label
     and the allow list.
   - tests/unit/core/tags.test.ts: s.3's construction (22 characters, isIdText, never address-like or a hex run;
     property), a string is no Tag (types), the module exports nothing.
   - tests/unit/ingest/logs.test.ts: the U27 grammar (nested invokes, ends off the stack top, depth canonical and at
     most 9, open frames, lines outside a frame, truncation and the lines after it, unknown lines and near misses,
     data parts, returns, consumed and consumption), the first failure with its Custom code and a hook inside
     Token-2022, two deep-equal lines parsed apart (C28), TypeErrors, a frozen answer with its own copies.
   - tests/architecture/import-graph.test.ts and fixture-scan.test.ts: rules A1 to A9 with their canaries (A3 and A7
     typed), A3 on the real src/; the 64-hex scan and FOMO's addresses in one file.
   - Planted bugs: 52, 42 caught; the control, four survivors got tests, four repeated checks removed, one guard kept
     with its reason (PHASE3_DESIGN s.15); re-run 6 of 6.
   Done in the review R1 fixes (PHASE3_DESIGN.md s.15.1; UNREVIEWED, to the R1 re-check), tests first:
   - tests/unit/ingest/logs.test.ts: a broken note yields no frame and no failure, whatever came before the break, its
     unknown lines still counted (risk 1); a data line of 256 KiB of spaces or of 50,000 empty and short parts is odd
     data, one bad part first, in the middle or last breaks the note (security 7).
   - tests/unit/core/encode-strict.test.ts: base64Canonical equal to base64Strict's verdict (property, 20,000 runs),
     its edges and its TypeError; encode.test.ts: the exports pinned.
   - tests/unit/core/redact-address.test.ts: an array with a hole beside an extra key of ten shapes (an address, a word,
     non-canonical and out-of-range indexes), alone and nested (security 1).
   - tests/architecture/import-graph.test.ts: canaries for node:cluster, worker_threads, child_process and inspector in
     every folder and the network files, process.execve and dlopen as members and named imports (security 2); A2's
     namespace, default and dynamic imports of chain/decode.ts inside chain/ (security 3).
   - Planted bugs: 35, 34 caught, the survivor equivalent (its reason in redact.ts and s.15.1).
   Done in the R1 re-check fixes (PHASE3_DESIGN.md s.15.2; UNREVIEWED, to review R2), tests first:
   - tests/architecture/import-graph.test.ts: Node built-ins from the allowlist in every folder (node:ffi, test,
     test/reporters, v8, wasi, os, events, zlib refused in each form; an inline `type` specifier loads the module;
     the allowed six and type-only imports pass); process._debugProcess, _debugEnd, kill, _kill, report and
     loadEnvFile as members and named imports; A2 in chain/decode.ts (the reader by another name, default, export
     rename, object, wrapper, text; TEXTS read, handed out, indexed or set elsewhere, and its get taken as a value
     inside untrustedText; the real shape and a member named TEXTS pass).
   - tests/unit/core/runtime-check.test.ts: --disable-sigusr1 allowed and required ('debug-signal', its order, look-alike
     flags, its text); the guarded entry refuses without it; the debug-signal control (POSIX: process._debugProcess
     opens a child's debugger without the flag, not under the bot's flags; skipped on Windows).
   - Planted bugs: 30, 28 caught; of the two survivors one got a canary and one was a repeated guard (removed); the
     guard left in its place got a passing case; re-run 3 of 3 (PHASE3_DESIGN s.15.2 item 3).
   Done in step 3c-1 (PHASE3_DESIGN.md s.16.7; UNREVIEWED, to review R2). The tests were written alongside the code,
   independent of it (s.16.7 item 6):
   - tests/reference/venue-chain.ts: the chain's four rules from VERIFIED_FACTS s.13's text; it imports nothing (a
     test with a canary in math-exact.test.ts).
   - tests/unit/venues/math-exact.test.ts (105): hand vectors (the 5,065-lamport budget at 0/95/30 and 0/96/30, the
     "- 1"s, the PumpSwap excess, the real-token cap, dust sells, input refusals); every amount 0 to 50,000 equal to
     the reference field by field on 3 curves x 2 sets and 2 pools x 5 sets, and for sells every gross 0 to 50,000.
     tests/property/venues/math-exact.property.test.ts (12, 1,000 runs): equal to the reference on reserves up to
     2^64 - 1, never better for the bot, the refusals.
   - tests/unit/venues/math.test.ts (9) and math.property.test.ts (9) pruned: the five removed functions' tests gone;
     kept and rewritten on the exact functions: curve state checks, the real-token cap, k never falls, round trips
     never profit, doubled parts never give a better sell; minOut and the fee tiers unchanged.
   - tests/unit/execution/paper-model.test.ts (41 to 59): the worst set in the middle of a list, a tie to the larger
     fee, the 1% rule at 1% and one lamport over (the overlay counted, a sell's gross after it), the plan excess
     haircut at, between, below and one over the highest total and over `all`, the payout cap on pool and curve at
     1x and halved, the shadow per part and held to 1x, a 1x no-fill staying one, a buy's fee with its unspent
     remainder within the budget, checkedRead's new refusals, a read failing checkedRead is 'bad-reserves' in the
     fill and the quote, quoteFeeBps the highest near total, exactOut.
   - tests/unit/execution/paper-fill-oracle.ts: s.16.1 steps 1 to 8 from the design text, priced only by the
     reference; tests/property/execution/paper-model.property.test.ts (13 to 17): every fill equals it (both venues,
     1x and 2x, any overlay, reserves up to 2^64 - 1), never better than the chain at any set used, the shadow held
     to 1x, exactOut equal to the 1x fill without haircut or competition, the 1% edge, a buy then a sell never
     returns more than it spent.
   - paper-exec, entry-step, exit-step, paper-step and steps.property: the new read shapes and reader signature; the
     reader gets the mint; a pool priced on Q with liquidity on quoteReserve; the payout cap as no-quote.
   - C65: the saved mainnet trades on the new math, equal on all 148 (s.16.7 item 7).
   - Planted bugs: 39, 38 caught. The survivor (the shadow's out not held to 1x) is equivalent under the current
     rules (PHASE3_DESIGN s.16.7 item 8: the reasoning, and 2.9 million random cases on the reference with none
     above the 1x).
   Done in step 3c-2 (PHASE3_DESIGN.md s.16.8; UNREVIEWED, to review R2). As in 3c-1, the tests were written alongside
   the code from the contract and the facts, without reading the code (s.16.8 item 6):
   - tests/unit/venues/layouts.ts: byte builders from VERIFIED_FACTS s.13's offsets (curve 150/166/206 B, Global
     1,104, FeeConfig 4,097, Pool 287 to 301, GlobalConfig 949, the SPL mint and token account), each held to the
     facts by its own test.
   - tests/unit/venues/pump-curve.test.ts (70): every field at its offset; the three lengths with every byte past
     the layout zero, past 206 B 'newer', a non-zero tail or a short account null; each bool strict; createdAtSlot
     0 to null and above 2^63 - 1 to a null account; wrong owner or discriminator null at every length; inputs that
     are not bytes; the result frozen. decodePumpGlobal: 1,104 B (shorter null, longer 'newer'), initialized 1 and
     its six other flags strict, block 0 tax at most 10,000, the eight recipients in order with zero keys dropped.
   - tests/unit/venues/fee-config.test.ts (41): the live one-tier and 25-tier shapes; lp, protocol and creator at
     their places in flat, each tier, stable and exotic; a Vec count over 64 or content past the end null; a
     threshold above 2^64 - 1 and a bps above 10,000 null; a non-zero byte after the content 'newer', a longer
     account 'newer', a shorter one null; owner, discriminator, frozen.
   - tests/unit/venues/pumpswap.test.ts (61): every Pool field at its offset; virtual_quote_reserves as a signed i128
     (negative, positive, both ends); creator and coin_creator zero to null, a zero mint or vault nulling the
     account; four strict bools; 287 to 301 B with a zero tail, data in the tail or past 301 B 'newer'; GlobalConfig
     at exactly 949 B, its bools, flags and eight recipients.
   - tests/unit/venues/spl.test.ts (44): SPL mint exactly 82 B, Token-2022 82 B or past 165 B with its account type
     1; the token account at 165 B or the Token-2022 form with type 2; the COption tags 0 or 1; uninitialized,
     supply 0, a zero mint or owner, a frozen or uninitialized account null; a mint is not a token account and the
     reverse; Token-2022 extension bytes after the base ignored.
   - tests/unit/venues/pda.test.ts (56) with tests/unit/venues/pda-ref.ts (its own sha256 and dalek rule, checked on
     every s.14 vector): published keys and the base point on the curve, every s.14 PDA off it; y mod p and the sign
     bit (of the 38 encodings p + k, k 0 to 18, either sign bit, exactly 24 on the curve; the x = 0 points with the
     sign bit set on it; the sign bit never matters); every s.14 PDA and bump, each higher bump on the curve (the
     curve FeeConfig skips 255 and 254 to 253); 15 seeds and 32 bytes allowed, 16 seeds or 33 bytes a TypeError;
     seeds joined with no length prefix; non-bytes and non-addresses a TypeError; each named PDA's seeds (the
     pool index 2 bytes, mint and quote not interchangeable).
   - tests/unit/venues/pda-bumps.test.ts (7): a fake createHash swapped in through node:module's registerHooks in
     this test process only (its first test proves pda.ts uses the fake): the bumps tried 255 down to 1 in order,
     each once; bump 0 never hashed (only bump 0 off the curve is an Error, as is no bump off it).
   - tests/property/venues/decoders.property.test.ts (20): every decoder on any bytes never throws and answers
     null, 'newer' or a deeply frozen value (also one byte changed, or cut short); random field values read back as
     the contract maps them; random refusals (strict bools, tails, past the newest layout 'newer', other owners and
     discriminators null).
     tests/property/venues/pda.property.test.ts (8): isOnCurve equal to the reference on random encodings and on
     sha256-shaped candidates, the sign bit ignored, every encoding from p up equal to y - p, any other length a
     TypeError; findPda equal to the reference on random seeds and programs, the seed limits; the named PDAs equal
     to the reference over their seeds.
   - tests/architecture/fixture-scan.test.ts: 27 allowlist entries for step 3c-2, each with its reason (programs,
     PDAs, two public mints, two hash outputs, five published test keys; no person's address).
   - The saved mainnet accounts of 3c's research, re-read in the scratchpad only (counts in s.16.8 item 5).
   - Planted bugs: 64, 63 caught. The survivor (a threshold masked to 64 bits after the check above 2^64 - 1) is
     equivalent; the same bug before the check was planted again and caught (s.16.8 item 7).
   Done in step 3c-3 (PHASE3_DESIGN.md s.16.9; UNREVIEWED, to review R2). As in 3c-1 and 3c-2, the tests were written
   alongside the code from the contract, without reading the code (s.16.9 item 4):
   - tests/unit/venues/fee-ref.ts: the fee rules restated from the contract, for the tests to compare against.
   - tests/unit/venues/fees.test.ts (44): the band's floor and ceiling at 0, 1, even and odd market caps and above a
     u64; curve candidates from all four tables (thresholds ignored), the creator variant beside the base set, the
     block 0 tax twin at and below the creation slot and not one slot after, nor for a null slot or a 0 tax, the tax
     as read (500 here), no duplicates, an lp part refused; PumpSwap `near` at threshold / 1.03 and / 0.97 and one unit
     outside, the last tier open-ended, `all` the whole table, mayhem near = all, the creator-override and null
     coin-creator variants in both lists, flat, stable and exotic unused, a bad table refused; 4,999 kept and 5,000
     refused (in a table, a variant or a twin), 128 sets kept and 129 refused; near inside all; frozen lists and sets.
   - tests/unit/ingest/pool-fixtures.ts: synthetic curve and PumpSwap worlds built with layouts.ts; every address
     made from bytes, except the allowlisted ones the contract names.
   - tests/unit/ingest/pools.test.ts (63): poolKeys for each venue (the curve PDA, canonical before any read, the
     first read the pool alone, learned keys of another pool or mint, unknown venues, non-addresses, hostile input);
     learnPoolKeys's refusals in order; poolReadOf on a curve (C38's real SOL, the fees, 150 and 166 B curves, mayhem
     and complete curves, empty sides) and on a pool (Q with a negative and a positive virtual reserve, quoteReserve
     the min, Q 1 and 2^64 - 1, all the vault waiting, the market cap on the live supply and Q, rounded down,
     Token-2022 base mints, 287 B pools); each check in its order, one test per step, each against the next; the
     context slot check; nothing throws on hostile accounts, lists or targets.
   - tests/unit/app/pool-reader.test.ts (53): the codes and frozen counts; bad input (a throwing getter included) and
     poolKeys refusals with no read; the priorities' features; one 6 s bound started before the first call and over
     both calls, a read that never resolves, no second call after the bound, a late answer changing nothing, the
     monotonic check at 6,000 and 6,001 ms; the first read, the key cache (reused, 256 pools, least recently used,
     dropped on a refusal, re-checked); read-failed, no-context and a short answer; minSlot and slot-back per pool,
     4,096 pools remembered; 'newer' noted at P0 and P1 only, a throwing note swallowed; a failed P3 read null and
     counted once (C48); success and nearMulti; a throwing client, timer or clock is 'error'; every null counted once.
   - tests/property/ingest/pools.property.test.ts (8, 1,000 runs each; each counts its outcomes and needs at least 10
     of each): every curve and pool read on random fields, bytes and account lists is a refusal or a frozen read
     that passes checkedRead (C46); a valid world with one byte changed or cut short; the fee rules on random tables
     (near inside all, totals at most 4,999, at most 128 sets).
   - The near replay on 3c's saved trades, in the scratchpad only (counts in s.16.9 item 3).
   - Planted bugs: 83, 80 caught; two survivors were checks that only repeated another (removed), the third got a
     test (a short answer's slot not remembered) and was caught when planted again (s.16.9 item 5).
   Done in step 3d-1 (PHASE3_DESIGN.md s.17.9; UNREVIEWED, to review R2). The tests were written by the test-engineer
   from s.17.5 and P38 without reading the code:
   - tests/unit/config/caps.test.ts (+6): 40 bounds; the four safety bounds pinned to s.17.5; RISK_POLICY s.12's
     list; the 47 HARD_CAPS limits and their values unchanged.
   - tests/unit/config/tunables.test.ts (+13): each safety rule's direction; the placeholders inside their bounds;
     the stored form's round trip with the lamports as digits; a set or stored row without `safety`, out of bounds or
     with an extra key, refused; `strategyOf` null for the group.
   - tests/unit/config/changes.test.ts (+12): P38 (a riskier safety value waits 24 hours while live, a safer one and
     any move when not live apply at once; no demotion, no restarted count); due rows, /cancel and a new /set; AI
     proposals only the safer way, at most a quarter; /rollback of safety fields.
   - storage/config-tree.test.ts and property/config/changes.property.test.ts follow the 40 values; the property's
     live-loosening rule now covers the risk, exit and safety groups.
   - Planted bugs: 10 against tunables.ts and changes.ts, 10 caught; caps.ts (owner-guarded) planted only in a
     scratch copy by the test-engineer, with 12 more: 22 of 22 caught (s.17.9 item 3).
   Done in step 3d-2 (PHASE3_DESIGN.md s.17.10; UNREVIEWED, to review R2). The tests were written by the test-engineer
   from s.17.1, s.17.3, s.17.4 and s.17.6 to s.17.8 without reading the code; they found two bugs in holderChecks
   (a creator result after a top10-high; an undefined creatorBps read as 0), both fixed:
   - tests/unit/safety/holders.test.ts (69): the queries exact and through checkProgramQuery; the
     answers-count contract; failures to codes; the 20,000 bound; each re-check; a pubkey twice; the exact sum;
     exclusion and the top 10 by owner; ceil against the reference; the creator; `owners`; slots; the holder list.
   - tests/unit/safety/policy.test.ts (34): s.3's types; every holders and creator row of s.17.3's table; the
     limit edges; the creator only after a passing holders check; bad limits and broken outcomes `internal`.
   - tests/property/safety/holders.property.test.ts (12): holdersOf against the independent bigint reference
     (tests/unit/safety/holder-ref.ts), order independence, never a throw; holderChecks never throws, equals the
     reference, frozen, numbers only, assertNoAddress; holderQueries on random mints.
   - Planted bugs: 70 against holders.ts and policy.ts (s.17.7's row, one for each fix and a negative count), 70
     caught.
   Done in the review R2 fix round, parts 1 to 3 (PHASE3_DESIGN.md s.17.11; UNREVIEWED, to review R2 part 4), tests
   first:
   - tests/unit/venues/bytes.test.ts (new, 27): accountBytes null on a detached view, an out-of-bounds view of a
     shrunk resizable buffer and a Proxy of a Uint8Array (each shown to throw on a direct copy), copies otherwise;
     the seven decoders null on each, never a throw.
   - tests/unit/venues/pda.test.ts (+2): a seed or a key whose `length` getter lies: the copy's bytes decide.
   - tests/unit/venues/spl.test.ts (+2): a 355-byte Token-2022 mint or token account is null; 354, 356, 357 decode.
   - tests/unit/safety/holders.test.ts (+1): a 355-byte account in query (b) is internal; 354 and 356 are ok.
   - tests/unit/app/pool-reader.test.ts (+4): a context slot of 2^63 and above is malformed and not remembered; only
     judged slots are remembered; every answer is compared; a `judged` that is not exactly true is unjudged.
   - tests/unit/venues/fees.test.ts (+2), fee-ref.ts and tests/property/ingest/pools.property.test.ts: a null curve
     creator adds creator-0 sets (with their block 0 tax twins); the curve worlds and the direct properties draw a
     null creator too.
   - tests/unit/venues/math-exact.test.ts: LARGE_POOL synthetic, every literal vector recomputed from the reference.
   - Planted bugs: 18 against the seven fixes and the Raydium refusal (s.17.11), 18 caught.
   Done in step 3d-3 (PHASE3_DESIGN.md s.17.12; UNREVIEWED, to review R2 part 4). The tests were written by the
   test-engineer from s.17.1 to s.17.3, s.17.6 and s.17.7 without reading the code; all 164 passed on their first
   run (no bug found), and their readings of the open points are now in the contract; one more test was added by
   the main session after the planted-bug run:
   - tests/unit/safety/mint.test.ts (91): every rule of s.17.2 at its edge and in order (owner, space, the base,
     padding at 82 and 164, 166 bytes, tails of 1 to 3 bytes and the 357-byte end, overrun by one, type 0, a
     duplicate, 32 and 33 entries, little-endian reads, each fixed size and size + 1, 18's and 19's layouts, UTF-8,
     tag 1 with a zero key, a body under tag 0); s.17.6's fixtures to code, `why`, `at` and `bytes`; EXTENSION_SIZES
     pinned; the types by tsc. Builders in tests/unit/safety/mint-fixtures.ts (synthetic keys and text).
   - tests/unit/safety/policy-mint.test.ts (60): EXTENSION_POLICY's 29 rows and 29, 255, 65,535; PUMP_SUPPLY; every
     numbers row of s.17.3's table; mintChecks' order and stop; the metadata steps in order; mayhem at 1e15, 1e15 + 1
     and the flag alone; accountBytesFor 165, 170, null; hostile input, an SPL facts object with entries included;
     the fixtures end to end (C72).
   - tests/property/safety/mint.property.test.ts (14): parseMint against an independent reference; never a throw on
     random bytes of 0 to 2,000, hostile owners, spaces, mints, getters and proxies; one changed byte never a pass
     with other facts nor a reject turned into a pass; a tag 0's body never read; the four checks against a
     reference, frozen, in their table row, assertNoAddress.
   - C77 (VERIFIED_FACTS s.16): 160 live create_v2 mints through this code, as expected.
   - Planted bugs: 61 against mint.ts and policy.ts (s.17.7's row), 60 caught; the one left (19's string length
     check removed) changes no output, as every later step refuses the same way (s.17.12 item 5).
   Done in the review R2 part 4 fix round (PHASE3_DESIGN.md s.17.13; UNREVIEWED, to review R3), tests first:
   - tests/unit/venues/bytes.test.ts (+1, and +7 decoder cases): a Proxy whose getPrototypeOf trap throws is null in
     accountBytes and in every decoder (`instanceof` itself throws on it).
   - tests/unit/safety/holders.test.ts (+1): a Uint8Array subclass whose slice() or length lies is `internal`.
   - tests/unit/safety/policy-mint.test.ts (+1): a facts object with a type 0 entry is `internal` in every check.
   - Planted bugs: 4 (each fix undone, the type 0 guard loosened), 4 caught.
   Done in step 3e-0 (PHASE3_DESIGN.md s.18.15 item 1; UNREVIEWED, to review R3), tests first: rent is now (128 +
   bytes) x 2,575 (VERIFIED_FACTS s.17).
   - tests/unit/chain/decode.test.ts, decode-7h.test.ts and client.test.ts: rentFormula at s.17's six live values (0
     to 170 B) and the formula-backed fake at 165 B; rents used as plain inputs elsewhere unchanged.
   - Planted bugs: 5 (the old rate, the rate off by one each way, the 128-byte overhead off by one or dropped), 5
     caught.
   Done in step 3e-1 (PHASE3_DESIGN.md s.18.15; UNREVIEWED, to review R3). The tests were written by the
   test-engineer from s.18 without reading safety/cost.ts; against the code all passed on the first run but one
   property (an integer cost rule above 2^53, which the text allows; the code was fixed); two were added by the main
   session after the planted-bug run:
   - tests/unit/safety/cost.test.ts (61): RISK_POLICY s.5 item by item with hand-worked numbers and fake pricers
     (network 87,500 + 162,500 at p 2,000 from HARD_CAPS, slippage on s for both legs, rent share at the old and the
     new rent, kept rent in full, every ceiling, the rule at rule and rule + 1, HARD 500 over a tunable); the input
     checks in order (R1 to R10 in its header); every no-quote case and the two pricer calls with their overlay;
     poolCost's bounds from quoteReserve and the HARD values, atMin, atMax, every why; smallestPassing by hand (only
     `true` passes); C93's null on both venues; C97 at today's rent (502 bps, and the rent that would make 500).
   - tests/unit/safety/cost-agreement.test.ts (8, C98): roundTrip through paper-model's exactQuote against exactOut
     and overlayOf on random curve and pool reads; the 1% switch and the payout cap after our own buy; the worst
     candidate on both legs.
   - tests/unit/execution/paper-model-quote.test.ts (10): exactQuote's out is exactOut's on every read, its fee the
     fill's rule, its throws exactOut's; paper-model.test.ts's export list gains `exactQuote`.
   - tests/property/safety/cost.property.test.ts (11): costAt and poolCost against cost-ref.ts (no src/ import) on
     random input, the pass path reached at least 30 times in 1,000 runs; smallestPassing against brute force (sound,
     exact on up-sets, at most 29 evaluations at the real range); never a throw, every result frozen, on hostile
     input; C97 at today's rent and above.
   - tests/architecture/import-graph.test.ts: rule A12 for safety/cost.ts with a canary of every import form.
   - Planted bugs: 96 against cost.ts and exactQuote, 95 caught after the two added tests; the one left (cost's
     "not an object" input guard removed) answers bad-input on every input the contract names. A12: 4 of 4.
   Done in step 3e-2 (PHASE3_DESIGN.md s.18.16; UNREVIEWED, to review R3). The tests were written by the
   test-engineer from s.18 without reading the new code; against it all passed on the first run but one (a creators
   count cut short, reported at the count's offset as the tests read it; the code was changed), and a later full run's
   Metaplex property found the creators judged out of order (an offset only; fixed, with a unit test); the main
   session added tests for its two settled readings, that case, and the three planted-bug survivors:
   - tests/unit/venues/program-data.test.ts (36): decodeProgramData byte by byte (owner, 45 bytes, `space`, the u32
     tag, the Option tag, the slot little-endian at 4..12, above 2^63 - 1), the authority by its tag only, the live
     shapes, UPGRADEABLE_LOADER and the four ProgramData PDAs, hostile input, each field read once, a view whose
     length lies.
   - tests/unit/venues/metaplex.test.ts (63) with metaplex-ref.ts (builder and reference, no src/ import): the 607 and
     679 B live shapes, every cap at max and max + 1, UTF-8, creators 0 to 6 read in order, the flags, isMutableAt on
     a grid, the mint compare, the offset of every refusal, four live PDA vectors, hostile input, no text or address
     in a parse.
   - tests/unit/safety/policy-metadata.test.ts (33): checkResult (names, results, the code rule, numbers as bounded
     plain data: at most 16 entries, keys and strings at most 31 characters, a test linking that to the address scan;
     a bad name is 'deploy' internal); metadataCheck's rows for Token-2022 (second metadata after an in-mint pass) and
     SPL (absent, unreadable, mutable, pass), malformed reads and a throwing extension value internal, end to end
     through the real parsers.
   - tests/unit/safety/deploy.test.ts (86): the one P1 `safety` read with its slice; the 10-minute cache and a clock
     going back; every program and why latched, noted and voided once on the right venues; s.18.2's failed reads,
     nothing latched or cached; a latch never cleared; a read still showing a latched change is not a good read
     (main session); hostile venues, clients, clocks, notes and voids; every result scanned for addresses.
   - Properties: program-data (2), metaplex (9), deploy (1, random sequences of checks against six invariants),
     policy-metadata (2, checkResult against an oracle built on assertNoAddress; metadataCheck's passing rows only).
   - tests/architecture/import-graph.test.ts: rule A12 for safety/deploy.ts, venues/program-data.ts and
     venues/metaplex.ts with canaries; fixture-scan.test.ts's allowlist gains METAPLEX_PROGRAM and six public keys.
   - Planted bugs: 114 (program-data 20, metaplex 32, policy 22, deploy 33, import rules 7), 109 caught on the first
     runs, the 5 survivors caught after a test each: 114 of 114.
   Done in step 3e-3 (PHASE3_DESIGN.md s.18.17; UNREVIEWED, to review R3). The tests were written by the
   test-engineer from s.18 without reading the new code (readings R1 to R25 in the file headers); against it all
   225 passed on the first run. The main session added 9 tests and tightened 3 for the planted-bug survivors and
   coverage:
   - tests/unit/safety/vet-reads.test.ts (44): the read order, one call at a time, on both venues and programs; the
     batch keys; each answer rule of s.18.2 in order; the PoolRefusal table, notes and voids only for 'newer'; the
     curve's completion and progress at its edges; the export list; a malformed request.
   - tests/unit/safety/vet-stages.test.ts (51): the stop rules; every stage-D row; age, liquidity, creator, cost rule,
     the holder reads (a throw at either query), the probe step (hostile answers, the summary copied and frozen),
     NOT_BUILT, passed() and `reason`, the TTLs, a throw in each stage, the final address scan, the verdict's fields.
   - tests/property/safety/vet.property.test.ts (4): C87 and C88 over about 30 faults; passed() against an oracle;
     never a throw on hostile deps.
   - tests/unit/safety/cache.test.ts (29): ttlOf; the cache (TTL edges, clock back, version, venue, busy, voids,
     2,048, expired entries dropped before a live one is evicted); the service (request, snapshot, hits, joins, the
     queue of 20, FIFO, voided vets, a hostile cache or snapshot).
   - tests/unit/app/data-plane.test.ts (25): ruleVersionOf, entryVerdictOf's seven conditions, entryCostOf,
     createSafety's wiring (behaviour, and a parse of the source where no behaviour shows it).
   - tests/unit/app/safety-entry.test.ts (3): C72 and C99 through the real entry step and T1.
   - tests/architecture/import-graph.test.ts: A12 for vet.ts and cache.ts, A13, canaries.
   - Planted bugs: 128 (vet 79, cache 25, data-plane 24), 119 caught on the first runs; 8 survivors caught after a
     test each; the ninth changed no answer (passed()'s redundant repeat test, now removed; its mutant replaced by
     one that is caught): 128 of 128, none by timeout.
   Done in step 3e-4 (PHASE3_DESIGN.md s.18.18; UNREVIEWED, to review R3): the cost rule at T1. The tests were written
   by the test-engineer from s.18.7 and s.18.13's row without the new code (readings R1 to R15); all passed on the
   first run:
   - tests/unit/risk/cost-rule.test.ts (30): 'cost-above-rule' at rule + 1, a pass at the rule and at 0, null, a
     fraction, a negative, non-numbers; HARD 500 over a caps value above it; a tunable of 200; a malformed rule never
     passing; the problem last; never on an exit; approveBuy reads the figure once, previewBuy never; refused at stage
     'plan' after blocks and sizing.
   - tests/property/risk/cost-rule.property.test.ts (4): the rule against an oracle on random figures and rules; exits
     never refused for it; approveBuy's refusal reasons.
   - tests/unit/app/entry-cost.test.ts (17) with entry-cost-fixtures.ts: exitPlanCapsOf's field; EntryCost's home; the
     entry step's one call at the plan's inAmount on its checked read with the account's rent; the figure passed
     through; no call on any not-run; a throwing cost source is step-error; a lowered tunable; the PumpSwap size above
     the `all` switch refused at T1 though poolMinTrade passed; the production wiring refusing every entry.
   - tests/property/app/entry-cost.property.test.ts (1): random figures through the entry step and T1 on a fresh
     database each run.
   - Step 8's tests changed only by the new fields (reviewed: no assertion loosened).
   - Planted bugs: 29 against the real code, 28 caught; the one left changes no answer (a typeof that
     Number.isSafeInteger already implies). The test-engineer's stand-in run: 34 of 34.
   Done in step 3f-1 (PHASE3_DESIGN.md s.19.18; UNREVIEWED, to review R3): the venue fields, PDA helpers, WSOL and the
   two sell-event decoders the sell probe needs. The tests were written by the test-engineer from s.19 after U38,
   without the new code (readings R1 to R10); all passed on the first run:
   - tests/unit/venues/sell-fields.test.ts (39) and its property file (4): SwapPool.cashback at byte 244 (0, 1, and a
     malformed byte nulls the pool; not 243 or 245); both buyback lists' ranges and order, zero keys dropped, an
     all-zero list empty, not the protocol or fee recipient list; pumpswap.ts's runtime imports.
   - tests/unit/venues/pda-sell.test.ts (39) and its property file (4): the protocol PDAs against their recorded
     values (Global, GlobalConfig, both event authorities, both fee configs); the per-user and per-mint helpers against
     the independent reference with the wrong seed text or program each refused; ataPda's seed order; a TypeError for
     a bad key or an unknown venue.
   - tests/unit/venues/wsol.test.ts (3): WSOL's value, beside PROGRAMS, the literal once in venues/.
   - tests/unit/venues/events.test.ts (85) with event-layouts.ts, and its property file (9): every field at its U38
     offset; is_buy 0, 1, 2; ix_name lengths 0, 4, 64, 65 and past the payload; cashback at 263 + n; netOut with and
     without cashback, negative refused; the signed virtual quote; the exact minimum length and one byte short;
     trailing bytes not judged; the discriminator by decoder; frozen answers; bytes that cannot be copied
     'malformed' (added by the main session after the planted-bug run); U38's live numbers on synthetic events.
   - A6 (both event authorities with their reasons) and A12 (venues/events.ts, with a canary).
   - The reviewed decoders' tests changed only by the new fields (reviewed: no assertion loosened).
   - Planted bugs: 70 against the real code, 68 caught at first; the decoder reading the caller's bytes in place
     survived until the main session's added test, then caught; the one left changes no answer (a length check the
     next one implies, kept for bytes.ts's contract). Final 69 of 70. The test-engineer's stand-in run: 56 of 56.
   Done in step 3f-2 (PHASE3_DESIGN.md s.19.19; UNREVIEWED, to review R3): safety/probe-tx.ts, the unsigned sells the
   probe simulates. The tests were written by the test-engineer from s.19.3 without the new code (readings R1 to R13);
   all passed on the first run:
   - tests/unit/safety/probe-tx.test.ts (109) with probe-tx-fixtures.ts (an encoder from s.19.3's tables, matching the
     live sizes and headers of VERIFIED_FACTS s.18): golden bytes of `sell_v3`, `sell_v2` and the 24- and 26-account
     PumpSwap sells under both token programs; every account in its row, every adjacent pair swapped against its own
     mutant, the cashback pair, pool_v2's place; every writable and signer flag; header counts; first-appearance
     order and OR'd flags; data bytes; the helper's create and close; the envelope (zero signature and blockhash, v0
     prefix, cu16 at 127 and 128, the lookup count); calls.simulate taking every built transaction; each refusal
     returned frozen, never thrown or built; each field read once; ProbeTx's indexes; `bytes` a fresh copy;
     probeKeys.
   - tests/property/safety/probe-tx.property.test.ts (7): random synthetic keys and amounts against the encoder;
     shared keys; hostile input never throws; probeKeys equal to the builder's own keys.
   - A12 (safety/probe-tx.ts, with a canary) and more A4 canaries.
   - Planted bugs: 65 against the real code, 60 caught; the five left change no answer (each refused by a second
     layer: the payer's flags set twice; a derivation's throw turned into 'input'; a non-object without `kind`). The
     test-engineer's stand-in run: 66 of 68, the two left equivalent there.

   Done in step 3f-3 (PHASE3_DESIGN.md s.19.20; UNREVIEWED, to review R3): safety/probe.ts, the sell probe, and the
   two ProbeContext fields of safety/vet.ts. The tests were written by the test-engineer from s.19 without the new
   code (readings R1 to R30); against the real code one architecture finding in the code (a local named `global`,
   renamed), then all passed:
   - tests/unit/safety/probe.test.ts (116) with probe-fixtures.ts: PROBE_RULES; the context (each field once, the
     bounds of maxLossBps); plannedTokens at HARD positionLamports with a zero overlay; the cheap filter (rank 10 and
     11, the amount at plannedTokens, the creator); the lazy shuffle and bad `u`; on-curve and ATA examinations and
     the bound of 64; the pre-read's keys, order and options per venue; each answer rule ending the probe; each venue
     stop and each unfit row; the floors at rent - 1 and rent, rent unknown; the instruction by the cashback flag;
     the build input; at most 3 pre-reads and 2 simulations.
   - tests/unit/safety/probe-sim.test.ts (142): J1 to J7 in order; F1 to F6; every F7 code with its neighbours by
     program; S1 at 25 and 26 slots and a negative gap; S2 to S5; the event's rules 1 to 6; the quote on the event's
     pre-trade reserves (U38: the event's own virtual quote, Q at most 0 refused); the loss at the bound and one past
     it on both sides, ceil on negatives; the summary.
   - tests/unit/safety/probe-selftest.test.ts (41): the fifth counted result in 30 minutes notes once, a pass clears,
     29:59 and 30:00, a clock going back, NaN never green, a throwing note; which results count (C57: never a hook).
   - tests/property/safety/probe.property.test.ts (4): C87 (no holder, recipient, creator or payload byte in any
     output, in base58, base64, hex or a number list) over specs, candidates, about 48 faults, `u` and maxLossBps;
     hostile deps never throw; the S9 loss law; the slot gap.
   - vet-stages.test.ts (+3, P72): tokenProgram from the vet's parse, maxLossBps from its snapshot, the context's six
     frozen fields.
   - A12 (safety/probe.ts, with a canary), A13 widened to two edges with the named parseLogs rule, C60's rule in the
     simulate check (32 flagged shapes, 12 allowed, chain/ exempt); two A3 canary entries now flagged (stricter).
   - Main-session tests (18, after the planted-bug run, each closing a gap it found): the event's decode, bind,
     reserves and no-payload failures count for the self-test (curve and pool); a pass clears its own probe's earlier
     counted attempt; results read before the last pass and at an infinite clock are not counted; a throwing note
     leaves the run's own check; the summary names the last built instruction; a payer balance that is not a bigint,
     a token entry that is not an object and a simulation value that is not an object fail closed; Jupiter is judged
     as 'other'; a wallet at exactly the floor is fit; the mayhem stop comes before the holder rows on both venues.
   - Planted bugs: 144 on the real code, 131 caught at first; 10 of the 13 left were real gaps, closed by the
     main-session tests above, and 1 a weak mutant, replaced by a stronger one (a follow-up run of those 11 caught all
     11); the 2 left change no answer (s.19.20 item 4).

   Done in step 3f-4 (PHASE3_DESIGN.md s.19.21; UNREVIEWED, to review R3): app/data-plane.ts wires the real probe
   (createSafety builds createProbe on the wiring's probeClient; SafetyWiring gains probeClient, random and the probe
   notes; ruleVersionOf hashes PROBE_RULES and EVENT_RULES). Tests by the test-engineer from s.19.13 without the new code
   (readings R26 to R36); on HEAD exactly the 10 tests that need the change failed, then all passed on the first run:
   - tests/unit/app/data-plane.test.ts (25 to 34): source pins for createProbe's deps (client the probeClient, pricer
     PAPER_PRICER, the rest the wiring's own), the two clients (the narrow one to the vet and the deploy watch only),
     SafetyWiring's member types, NOT_BUILT gone, the service's deps exactly VetDeps' members; 14 constants in the
     version; C108 by behaviour (a second in-memory copy of data-plane.ts over a changed PROBE_RULES number, judging
     code, judging class or EVENT_RULES value moves the version; a constant outside PROBE_RULES does not); P74 over 8
     worlds (every vet rejects 'too-young', the probeClient gets no call, `random` is never drawn); each wiring member
     read once.
   - tests/unit/app/safety-entry.test.ts (3 to 8): C95, C72 end to end with the real createProbe and the production
     pricer on a curve and a pool with each token program (a pass at lossBps 12 against the paper model's quote, a
     SafetyVerdict, the entry step at T1 with a plan); a TransferFeeConfig coin rejects at 'extensions' with no probe
     call and stage D's stop asserted.
   - Planted bugs: 19 on the real code, 19 caught; the test-engineer's stand-in runs 41 of 41 after one gap of its own
     was closed.
   C102 (s.19.22, the live gate, not a test): 7 simulated probes with the built code, all pass at lossBps 0.

   Done in review R3's fix round (PHASE3_DESIGN.md s.19.23): tests first by the test-engineer, then the fixes; on HEAD
   exactly the 81 tests aimed at the two code fixes failed, then all passed on the first run:
   - tests/unit/safety/probe.test.ts (118 to 307) and probe.property.test.ts (4 to 5): on a curve the summary's
     instruction is null until a pre-read's curve was decoded (16 early endings in each of 4 curve worlds, a bad
     random, 'swap-sell' on 3 PumpSwap worlds, the flag's kind after a decode, the built kind on a pass, the vet's
     cashback flag never used); PROBE_RULES.maxLossBpsHard equal to the tunable's upper bound.
   - tests/unit/venues/bytes.test.ts (35 to 56): accountBytes refuses six proxied or forged Uint8Array shapes (each
     first shown to fool `instanceof`), never throws, still copies real arrays, subclasses and Buffer views; nine
     decoders refuse proxied bytes.
   - tests/unit/app/data-plane.test.ts (34 to 35): newPositionP95ExitCost = positionExitBudget over random accepted
     caps (600 runs, R37).
   - tests/architecture/import-graph.test.ts (82 to 83): C60 flags a simulate-holding client put into an untyped
     container or passed through a generic (17 canaries), allowed controls for the real wiring.
   - Planted bugs: 8 of 8 on the real fixes; the stand-in runs 8 of 8 each (one gap of the test-engineer's own closed).

   Done in step 3g-1 (PHASE3_DESIGN.md s.20.20; reviewed in R4): the flow event decoders, the two IDL event
   lists (C109), venues/labels.ts and the log parser's labels and Frame.parent. Tests by the test-engineer from s.20
   without the new code (readings R1 to R12); on HEAD every new file failed for a missing module or export only, then
   all 400 tests of the 11 files passed on the first run:
   - tests/unit/venues/flow-events.test.ts (114) and tests/property/venues/flow-events.property.test.ts (18): every
     field at its offset, `ix_name` and shareholders at their bounds, the zero quote mint, each length edge, the 35-field
     TradeEvent 'short', non-SOL legs decoded, the live golden sizes with newer false, classifyEvent keyed by program,
     the 32 and 27 names with each discriminator = sha256("event:" + name), the 9 shared names, the refusal order,
     hostile and proxied views; the encoders in tests/unit/fomo/flow-fixtures.ts (synthetic keys only).
   - tests/unit/ingest/logs-labels.test.ts (12), tests/property/ingest/logs.property.test.ts (2): the two labels,
     `parent` over random invoke forests; tests/unit/safety/probe-labels.test.ts (30): a label-named failing program is
     'other' to the probe; tests/unit/venues/labels.test.ts (3); tests/architecture/events-pin.test.ts (18): 3f's
     decoders and EVENT_RULES byte-identical; A4, A6, A8 and A12 entries with canaries.
   - Planted bugs: 45 on the real code, 43 caught; one equivalent (its stronger form caught), one that changes no answer
     (s.20.20 item 4).

   Done in step 3g-2 (PHASE3_DESIGN.md s.20.21; reviewed in R4): the per-boot tagger and its key, FOMO's
   addresses, the first-seen book. Tests by the test-engineer from s.20 without the new code (readings R13 to R22):
   - tests/unit/core/rng-boot.test.ts (5): newBootKey's draw and filter with scripted random bytes, newApprovalKey beside
     it as the control.
   - tests/unit/app/tags.test.ts (17), tests/property/app/tags.property.test.ts (6): known answers from the formula, the
     domain and its 0x00, the key copied, refused and never reachable; bootTagger in fresh processes.
   - tests/unit/fomo/first-seen.test.ts (18), tests/property/fomo/first-seen.property.test.ts (3): the first stamp kept,
     clocks that go back or are no number, eviction by recency at 20,000, isBook (a subclass refused, R18).
   - tests/unit/fomo/addresses.test.ts (3); A4, A8 and A12 entries with canaries; app/tags.ts takes createHmac alone.
   - Planted bugs: 39 on the real code, 37 caught; the two left change no answer (s.20.21 item 4).

   Done in step 3g-3 (PHASE3_DESIGN.md s.20.22; reviewed in R4): the trade decoder. Tests by the test-engineer
   from s.20 without the new code (readings R23 to R34):
   - tests/unit/fomo/trades.test.ts (58): the family rule in order (broken first), the router at depth 1, one event one
     leg, the three multi-hop tests each alone, failed notes, the two no-user rules, completing buys, non-SOL and
     zero-fee legs, DECODE's flags one by one, what the tagger is given, the venue counts.
   - tests/property/fomo/trades.property.test.ts (7): random frame trees through the real decoder and parser, a cut at any
     line, hostile frames and payloads, a refusing tagger, no address out but the legs' mints and pools.
   - tests/unit/fomo/flow-fixtures.test.ts (12): the note builder against the real parser; import-graph.test.ts: the A12
     entry and NAMED_IMPORTS_ONLY (`isOnCurve` alone from venues/pda.ts), 3 canary tests.
   - Planted bugs: 62 on the real code, 60 caught; the two left change no answer (s.20.22 item 4).

   Done in step 3g-4 (PHASE3_DESIGN.md s.20.23; reviewed in R4): the gap ledger and the note reader. Tests by
   the test-engineer from s.20 without the new code (readings R40 to R53, R120 to R134):
   - tests/unit/ingest/gaps.test.ts (107): every counter's gap over (previous drain, this one], the lasting gaps, the 15 s
     before a close, jumps, rounds and generations, the slots at both ends (P103, P104, P120, P121), the ring's bounds,
     refused calls that change nothing (P107), the real stream client.
   - tests/property/ingest/gaps.property.test.ts (5): random drains and notes against a second implementation, no loss
     outside a gap, no gap that runs backwards, the ring against a brute-force search.
   - tests/unit/ingest/notes.test.ts (158): the slot judgement's edges, dedupe by signature, L1 to L11 one by one, pools
     read, unread and never read, thrown ticks and notes, the counts, tags leaving on time.
   - tests/property/ingest/notes.property.test.ts (7): random streams of real-shaped notes, lost, repeated, reordered and
     hostile ones: every leg is out once, waiting, or inside a gap; the same input gives the same answers.
   - tests/architecture/reader-rules.test.ts (10): A12 for both files; A14 (only ingest/notes.ts calls the first-seen
     book's `see`) on the type checker, with canaries.
   - Planted bugs: 138 on the real code, 136 caught; the two left change no answer (s.20.23 item 5).

   Done in step 3g-5 (s.20.24; reviewed in R4): the stream audit and the crowd-flow windows (readings R60 to
   R78):
   - tests/unit/fomo/audit.test.ts (41) and tests/property/fomo/audit.property.test.ts (6): each skip, the page's edges
     (P112), each step of s.20.9 alone and before every later one, NEVER_EXCUSED equal to HARD_GAPS.
   - tests/unit/fomo/flow.test.ts (59) and tests/property/fomo/flow.property.test.ts (7): the windows' ends, expiry by
     `expire` alone, every metric with its rounding and denominator, acceleration, joined gaps, late releases, the 2,000
     coins, the minute record; random legs and gaps against a slow second implementation.
   - import-graph.test.ts: A12 for audit.ts, flow.ts and anchors.ts, A15 (storage/ names no file whose types hold tags).
   - Planted bugs: 106 on the real code, 104 caught; the two left change no answer (s.20.24 item 4).

   Done in step 3g-6 (s.20.25; reviewed in R4): the anchors, the baselines and FOMO_SIGNAL (readings R90 to
   R107):
   - tests/unit/fomo/anchors.test.ts (107): rates and ratios by hand, hour readings, the same-hour and 24-hour medians,
     `load`'s refusals, each FOMO_SIGNAL reason at its edges, `since` and `degraded`.
   - tests/property/fomo/anchors.property.test.ts (5): random sequences against a second implementation; no input closes
     the signal while the drop rate is unmeasured.
   - Planted bugs: 84 on the real code, all caught.

   Done in step 3g-7 (s.20.26; reviewed in R4): the first-seen wiring, the replay, C61 (readings R150 to R159):
   - tests/unit/app/data-plane.test.ts (42): the vet answers from the stream's own book, live; anything but a real book is
     a TypeError before anything is built; every fixture coin seen 180,000 ms ago stops at 'cost-rule', at 179,999 ms at
     'age', and the probe's client gets no call (P74).
   - tests/property/ingest/replay.property.test.ts (9): recordings at 1x and 10x, every note twice, shuffled, lossy ones,
     each against a slow second implementation.
   - tests/property/ingest/no-address.property.test.ts (10): C61: nothing 3g hands on holds a third party's bytes in any
     form of s.5.9, a tag, or a text that is no code of 3g's.
   - tests/unit/ingest/reader-expiry.test.ts (4): user tags and signature tags leave on time with no new note (D13).
   - Planted bugs on the real code: 12 in the wiring, all caught; in the pipeline 9, 8 caught there and the ninth (a pool asked for again on every
   trade, which no replay can see) by notes.test.ts.

   Done in step 3h-0 (s.21.13; reviewed in R4): the page of 1,000 signatures (readings R160, R161):
   - tests/unit/chain/signatures-limit.test.ts (6): 1,000 on the wire, 1,001, 0 and 1.5 refused before any request, a full
     page decodes within the unchanged byte cap, one entry too many is refused.
   - Planted bugs: 8 on the real code, all caught.

   Done in step 3h-1 (s.21.14; reviewed in R4): the read outcomes, `note-undecoded`, `mayhem`, `selfTest` (readings
   R162 to R171):
   - tests/unit/chain/client-outcomes.test.ts (21): one outcome per request, closed gate, refusal and denial, with the failure
     its caller got and the bytes settled; a sink that throws changes nothing.
   - tests/property/chain/client-outcomes.property.test.ts (1): the same over random calls and answers.
   - tests/unit/ingest/note-undecoded.test.ts (25): a trade that cannot be read is one soft gap at its slot and 'uncounted';
     the controls (a completing buy, a failed, broken or truncated note) are not.
   - tests/unit/app/data-plane.test.ts (+4), tests/unit/safety/vet-reads.test.ts (+1).
   - Planted bugs: 53 on the real code, all caught (two after a main-session test for createSafety's voids).

   Done in step 3h-4 (s.21.15; reviewed in R4): what is read next (readings R180 to R196):
   - tests/unit/app/data-jobs.test.ts (53): every wait of the two plans at its edge, the ladder, the rent's age.
   - tests/property/app/data-jobs.property.test.ts (7): C8, 48 simulated hours of random results, blocks and denials through the
     real governor: the plans' own reads never meet a cap.
   - import-graph.test.ts: A4 and A12 for data-jobs.ts, AUDIT_RULES by name only.
   - Planted bugs: 62 on the real code, all caught (one after a main-session test for a rent of 0).

   Done in step 3h-2 (s.21.16; reviewed in R4): the loops and the breakers (readings R200 to R225):
   - tests/unit/app/loops.test.ts (19): no overlap, no catch-up, a throw, a stop, the beat.
   - tests/unit/app/chain-health.test.ts (21): the share at its edge, what is evidence and what is not, the counts.
   - tests/unit/app/health.test.ts (48): the one rule of every breaker, failing sources and clocks, the latch, the log, counts().
   - tests/unit/app/health-breakers.test.ts (44): what opens each breaker, one ms before and on time.
   - tests/property/app/health.property.test.ts (6): any events in any order, against the real entryBlocks and a reference.
   - Planted bugs: 148 on the real code, all caught (nine after main-session tests).

   Done in step 3h-3 (s.21.17; reviewed in R4): the messages and the vet counts (readings R230 to R246):
   - tests/unit/app/health-alerts.test.ts (11): the class of all 28 chain codes, one message of a key in 10 minutes, a sink that throws.
   - tests/unit/app/health-messages.test.ts: every message of health, one ms before and on time, and each failing sink.
   - tests/unit/app/vet-tally.test.ts: each verdict once, every key, 300 keys, the running time.
   - tests/property/app/health-alerts.property.test.ts (4): any calls in any order; no address in the counts.
   - Planted bugs: 123 on the real code.

   Done in step 3h-5 (s.21.18; reviewed in R4 part 2): the data plane (readings R270 to R282):
   - tests/unit/app/data-plane-loops.test.ts: the four loops, held notes, one book, a settings change, throws, stop(), C106.
   - tests/unit/app/data-plane-report.test.ts: report()'s every number, no address in it; two hours with only the allowed
     methods on the wire, one subscription, no refused priority read.
   - tests/property/app/data-plane.property.test.ts: any run of notes, slots and failures.
   - Planted bugs: 88 on the real code.

   Done in step 3h-6 (s.21.19; reviewed in R4 part 2), readings from R310:
   - the engine: one plane, its breakers joined with the option's, no buy before ten healthy minutes, sales never held, close().
   - the read-only shadow: what it asks, whom it vets and when, that it stops, that it holds nothing that could trade.
   - Planted bugs: 41 on the real code.

   Done in R4 part 1's fix round (s.21.20; reviewed in R4 part 2), readings from R350:
   - the tests of audit, anchors, trades, flow, notes, gaps, health, data-jobs and vet-tally follow P141 to P151, each limit one
     step before and on it; the reviewers' two cases (500 of 500 unseen without a gap; a silent first hour) are pinned.
   - tests/unit/app/data-plane-limits.test.ts: what the plane passes on (coverage, left-out legs, open reasons, a refused rent).
   - point 12: a failure kind the client does not have, at the vet, the deploy watch and the probe; the probe's hostile answers
     each alone, at every dep (its random test mixes them and seldom gets past the first one).
   - Planted bugs: 112 on the real code.

   Done in R4 part 2's fix round (s.21.21), readings R370 to R406:
   - the flow book's gaps (flow-gaps unit and property): 200 and 201 a code, which two merge, a coin's own hole, 501 of them, old ones leave, a
     plain reference beside it, the sample within 1 s; 25 pools a read; the shadow's 20,000 coins; A17's names, bodies and the plane's imports.
   - the paper wait (P156): tests/unit/execution/paper-wait-world.ts states the design's eight items without src/, and the executor is held to it on a
     hand clock, unit and property; the engine at 214 and 400 ms a slot, with nodes that trail, a silent stream and the real slot feed.
   - the emptied curve (P157) in the reader, the vet, the counts and the shadow.
   - Planted bugs: 91 on the real code.

   Done in step 3i-0 (C125, s.21.23), readings R410 to R414:
   - tests/architecture/shadow-rules.test.ts: every run-time import of the shadow's files followed to the end, over a src/ given as text (each
     refused folder, file, import form and path) and over the real one. tests/unit/core/storage-error.test.ts: the one error class.
   - Planted bugs: 97 in a trial copy, 14 on the real code.

   Done in step 3i-1 (s.22.2, s.22.13; to be reviewed in R5), readings R420 to R431:
   - tests/unit/storage/schema-v4.test.ts: each column at its edges by direct SQL, each CHECK between columns both ways, the copies against their
     sources, a tag in every text column, the pinned hash.
   - schema-v4-upgrade (unit and property): from versions 1, 2 and 3 with a row in every table; a fault or a kill at each write; a full disk.
   - Planted bugs: 543 in a trial version, 28 on the real code.

   Done in step 3i-2 (s.22.3, s.22.8, s.22.13; to be reviewed in R5), readings R440 to R450:
   - tests/unit/storage/repo-safety.test.ts, repo-flow.test.ts and their property files: every field at its edges, missing, throwing and read once; the
     order of the refusals; what is never stored (C22, C61); the deletes at the keep and at their bounds; hours read back or refused, never guessed.
   - repo-util.test.ts: the two scans (`assertRecord`). import-graph.test.ts: A9 by the whole statement, A18, A4's rows, each with its canaries.
   - Planted bugs: 152 in a trial version, 47 on the real code.

   Done in steps 3i-3 and 3i-4 (s.22.4 to s.22.7, s.22.13; to be reviewed in R5), readings R460 to R479:
   - tests/unit/app/records.test.ts and records-pause.test.ts: what each verdict, sample and hour becomes; the clock, the pause, the alert, each kind of
     fault. Property: whatever the database, the clocks, the guard, the sinks and the input do, nothing throws and `verdict` is true exactly when stored.
   - data-plane-records.test.ts, recorded.property.test.ts: a pass is usable only once it is stored; a broken recorder changes no breaker.
   - engine-records.test.ts: the close order, a vet that ends late, the shadow without a recorder and without a file.
   - Planted bugs: 113 in a trial version, 42 on the real code.

   Done in step 3j (s.23), readings R480 to R492:
   - tests/unit/telegram/auth.test.ts: the runtime brand by identity, each kind; copies, look-alikes, proxies and primitives refused without a read.
   - owner.test.ts and telegram-loop.test.ts: a forged update runs, writes and answers nothing, latches entries and alerts; a real one works as before.
   - import-graph.test.ts: the brand rule's gaps (a) to (f) and their root (A10), the handler's one import, the loop's question before the store.
   - Planted bugs: 112 in a trial version, 19 on the real code.

   Done in review R5's fix round (s.22.14), readings R493 to R504:
   - tests/unit/app/data-plane-rate.test.ts (new): a restart at 20% and at 50% of the marker's rate, a new bot's first baseline.
   - anchors (unit and property), records (unit and property), schema-v4, data-plane-limits, data-plane-report, no-address: `rate-unproven`, impossible sums, capped costs, no later object naming safety_verdicts.
   - import-graph.test.ts: raw values handed to a function of checked updates; no global object named, no global replaced.
   - Planted bugs: 58 and 9 by the tests' author, 22 on the real code, 90 on the two source rules.

   Done in step 3k-1 (s.24.17), readings R505 to R511:
   - paper-model (unit and property) and settle-tx: what a landed paper sale takes out of its pool; part sales never beat one sale.
   - Planted bugs: 25 in a trial version, 12 on the real code.

   Done in the fix round of review R8 (s.24.28), readings R730 to R733: a paste in several parts at the hidden question, Ctrl+C and the end of the input in its wait; no program is imported by another file; the words of a refused start;
   each start and stop told on the phone, nothing old told later, why a run died told by the next one; a KILL that could not be marked as new. Planted bugs: 25, all caught.

   Done in step 3k-14 (s.24.37), against servers on 127.0.0.1:
   - connections: a silent connection costs its own requests only; HTTP/1.1 alone is offered to a TLS server; `cut` ends a socket whose peer never answers, one on its way at 40 moments (ws and wss), and one not yet opened, and no other; Node's own dispatcher is neither replaced nor handed out; a Node without it is refused.
   - http, transport: every request over the bot's own connections; the one that timed out is ended. ws-socket: three rounds of seven silent peers under the cap of eight. The architecture test: the three exact statements, and what stands near them is refused. 24 planted bugs: 23 caught, one of them only after a check was added (nothing is sent right after `terminate()`); the one left changes no answer (a second look refuses the same).
   - runtime-check (where openssl is installed): an unsigned certificate and one for another name are refused, for reads and sockets; an open wss connection is ended.
   - Live only (scratch scripts, not in the repository): the real bot with its connections frozen, before and after.

   Done in step 3k-13 (s.24.36): the group's unit and property tests with four feeds too (the rules, one to four and never five, the queue shares, the model); data-plane-feeds: the start opens four. The other plane tests follow the rule's number.
   - Not tested: the node's limit of five sockets (seen live only: a refused feed comes back).

   Done in step 3k-12 (s.24.34): `.\fomo report`, 12 tests (the sums over written lines; the program over
   a throw-away folder, which it leaves unchanged); 14 planted bugs, all caught
   (three only after the tests were made stricter).
   Done in step 3k-11 (s.24.33), reading R789:
   - ws: the short pause only after the peer's own end, 10 s live and `alone` exactly true; our own endings keep their wait; stop() and recycle() in either wait.
   - ws-group: three cut in every order, the recorded lives, ends 9 and 11 ms apart, a feed on its way; a property against a small model. data-plane-feeds: a cut between two ticks and one across a tick.
   - Not tested: two ends exactly 10 ms apart (timer order decides), a real cut of the shared connection on purpose.

   Done in step 3k-10 (s.24.32), readings R734 to R744 and R780 to R788:
   - ws, ws-logs: the two waits, a stable life of 10 s, tighter queues. ws-socket: at most 8 sockets not yet closed, against a peer that never answers our close.
   - ws-group (unit and property): one to three feeds (four since 3k-13) over fake sockets: cover, takeover, breaks, numbers and labels, flapping; every note some feed could deliver is counted or lies in a gap, joined through the real ledger and reader.
   - data-plane-feeds: one feed at a time goes for ten minutes and `data-stale` stays closed; none live opens it at the first look.
   - client, data-plane-slot: a clock try refreshes the slot; feeds 14 slots behind the answers for eleven minutes: the slot known at every look. The fake node's finalized slot is now the confirmed one, as on mainnet.
   - Planted bugs: s.24.32, as built. Not tested: the real node cutting all three at once (seen live only), Windows.

   Done in step 3k-9 (s.24.29, s.24.30): 46 new tests of the guard hook (rules G1 to G9, about 430 commands, both ways), planted mistakes caught; every tool call of the build so far replayed through the old and the new hook;
   `.\fomo check` (tests/tools/pc-check.ts) run here on a pseudo-terminal; first planted bugs on the reset program; the bot one hour on a throw-away folder without a token (result in s.24.30). Not tested: a KILL file the system refuses to look at (r02), which root cannot produce here.

   Done in step 3k-8c (s.24.27), readings R718 to R729:
   - start-order: the order by spies on every part, each refusal, a throw in each of steps 6 to 12, a fatal fault inside the boot, a second start, one set of running orders.
   - start-token: the token by variable and typed is on no screen, in no file and in no child; a wrong one; none; what the console shows after a 401.
   - start-stop: the waits for a sale and an order, a second signal, one last message, the lock file gone, a /panic confirmed during the stop carried out after the next start, once.
   - start-process: four real processes with real signals and a kill -9; loading every file of src/ starts nothing.
   - format-start: the eight texts. Planted bugs: s.24.27 part 11.

   Done in step 3k-8b (s.24.27), readings R705 to R717:
   - setup: each refusal leaves the folder as it was; a copy of the folder at every point where a setup could be cut off is set up again with one deposit; Windows paths by a fake probe.
   - pair-kill: the code is shown only after its hash is stored and pairs through the real claim; kill works whatever else is wrong. The real programs, one process each, without a terminal.
   - reset-halt: every row of the order, a wrong code, the bot running, a file made meanwhile, a file that cannot be deleted, a halt that cannot be lifted.
   - texts: fomo.cmd by its text (CRLF, flags, names); no text tells the owner to type `fomo` without `.\`.
   - Planted bugs on the real code: 34, all caught; none on reset-halt.ts (s.24.27 part 10).

   Done in step 3k-8a (s.24.27), readings R694 to R704:
   - run-lock: real child processes. Held through garbage collection, freed by a hard end of the process, one taker at a time; a deleted or replaced file is noticed.
   - run-folder: the starts of the last 30 minutes (this one not counted, a broken file is unknown), the KILL file made, marked as new, and deleted only when it is the one that was seen; free space.
   - terminal: each refusal of `begin` and their order, the token gone from the environment after every refusal behind it, a waiting upgrade refused, no question without a terminal.
   - terminal-question: a fake keyboard. The prompt only after raw mode, nothing of a hidden answer on the screen, backspace, and no answer after Ctrl+C or a key that is no text.
   - Planted bugs on the real code: 42; one needed a new test, two change nothing.

   Done in step 3k-7b (s.24.26), readings R683 to R693:
   - log-wiring: the health and boot lines (codes and counts, never an id), log files with a date in the future. late: the oldest 200 kept in order until the queue and the log exist.
   - status-facts: each part of /status unknown alone; "Nothing was stopped." for a mistyped stop; the /help sentence.
   - telegram-loop-question: a question closed while it waited is not sent, for /set, /panic and /sell. telegram-loop: the facts are asked at every /status.
   - Planted bugs on the real code: 48, all caught (one only after a test was added).

   Done in step 3k-7a (s.24.26), readings R672 to R682:
   - own-breakers: when RESOURCES and TELEGRAM_DOWN open, how long they stay, what is told; a dead run loop is seen without a step.
   - run-loop-stops, run-loop-watch, run-loop-jobs: the KILL file first, C151 and C155, orders held long, one reconcile a minute, a busy file, the free disk space, the daily clean-up; one job that throws stops no other; nothing is ever lifted.
   - reconcile-tx: no recovery while an order runs (C43). import-graph: what the two files may import, and who may import them.
   - Planted bugs on the real code: 48 of 49, the last without an effect.

   Done in review R7's fix round (s.24.25), readings from R665:
   - exit-loop, authority, engine, approval: the authority's slot far above the chain's is told every 30 minutes; a failed test sale is told again; fewer marks while a sale runs.
   - vet: a holder list that nobody could date is refused. import-graph: one seller in the code (P285).
   - Planted bugs on the real code: all 22, then all 8 for the marks beside sales that keep failing.

   Done in step 3k-6 (s.24.24), readings R635 to R664:
   - data-jobs (unit and property), data-plane-slot: the slot poll's place, its spacing from the start of the last getSlot, at most 6 in any 10 s, a clock and a rent never starved; the stream cut, lagging or stuck, the server stuck, both gone; what the exit loop hears as the cause.
   - chain-health: good polls do not hide other reads that fail.
   - held, probe-held (unit and property), held-wiring: exactly the tokens held, each answer, the self-test, too many holders, the time, no address in any answer; off in production, and the exit loop behaves as without it.
   - import-graph: who may import safety/held.ts and what it may import; one asker for getSlot.
   - Planted bugs on the real code: all 41 for the slot job, 37 of 39 (the two left change no answer) for the held probe.

   Done in step 3k-5b (s.24.23), readings R608 to R634:
   - exit-loop-waits, -flow, -gap, -owner, -pool, -alerts: every wait to the millisecond, one sale at a time, nobody holds up another, no flag stops a sale, the gap, the owner's orders over every point of a crash, the move to the new pool, the probe, each alert, the stop. On a file database with the real exit step, paper step, T1 to T3 and mark book.
   - exit-loop property: 60 random histories with restarts: one exit in flight, 15 s between two orders, never over ten for an owner's order, sold within 75 s when it can be.
   - format-exit: the ten texts. import-graph: who may import the loop, what it may import, and that it reaches nothing of Telegram.
   - Planted bugs: 95 in a trial version, 69 of 72 (the other three change no answer today) on the real code.

   Done in step 3k-5a (s.24.23), readings R588 to R607:
   - repo-orders, approve-tx, owner-tries property: an owner's order stops for a position after ten settled orders without a landing, by the exit number, over restarts and clock steps.
   - exit-step, entry-step: a pool read is judged by the chain's slot after it, not before it; the feed gone meanwhile.
   - owner, format: /status shows the owner's orders that still run. loops: a loop's name of its own.
   - Planted bugs: 87 in a trial version, 27 of 28 (the one left changes no answer: a buy has no exit number) on the real code.

   Done in step 3k-4 (s.24.22), readings R571 to R587:
   - universal (unit and property): each exit rule at its edge and one unit beside it, the order of the rules, unknown and malformed facts; a worse fact never gives a calmer answer.
   - marks (unit and property): each reason for no mark and their order, a mark's age by its slot, the kept high, gaps, two positions; the same quote as the exit step on the same read.
   - Planted bugs: 65 in a trial version, 64 of 64 on the real code.

   Done in step 3k-3 (s.24.20), readings R560 to R570:
   - approve-tx, exit-step: whose order a sale is and where it sells, checked in both places; the spent budget; an order that ended; why a read failed; what the exit watch hears.
   - exit-pool, repo-orders, repo-requests, pool-reader, entry-step, paper-step, decisions, faults: each rule alone.
   - exit-origin property: random orders, pools, budgets and endings against a small model.
   - Planted bugs: 76 in a trial version, 49 on the real code, all caught (one only after a new test: the newest by time).

   Done in step 3k-2 (s.24.19), readings R512 to R542:
   - schema-v5, schema-v5-upgrade, repo-requests, repo-owner-requests: migration 5 rule by rule in plain SQL; what a button does, in one transaction.
   - owner-stop, owner-stop-faults, owner-stop-lost, telegram-loop-stop, format-stop: each command and button; a fault at every statement of every transaction, with what is latched and said; the words exactly.
   - auth (one owner id, one use), and the property: no KILL, unpause or order without the owner's own row.
   - Planted bugs: 123 and 17 in a trial version (one left, which changes nothing), 79 on the real code, all caught.

## 4. Property-based tests (fast-check)

| Invariant | Generators | Property |
|---|---|---|
| 1 approval tokens | random intents, plans, token reuse, expiry slots, tampered plan fields, wrong mode | executor accepts exactly the matching, unexpired, unused token of the same mode and kind |
| 2 caps | portfolios (0-4 open or opening positions), equity 0..2^63, prices, pool reserves, config versions within bounds | every approved buy satisfies limits 1-8, 11 and 13-24; never more than 4 positions, never two on one mint |
| 3 reserve | balances near the reserve, fee estimates, rent, N = 1..4 | SOL after a buy >= the reserve computed with the new position; no underflow |
| 4 blocks and exits | random flag and breaker combinations | buys rejected when any block applies; valid reduce-only exits always approved |
| 5 no shorting | random sell sizes, concurrent exit attempts | sell <= sellable; in-flight sells <= holding; balances never negative |
| 6 conservation | random sequences of fills, failed attempts, fees, rent refunds | starting SOL + fills - cost lines = current SOL, exactly; a planted mismatch trips PAPER_LEDGER |
| 7 amount hygiene | bigint 0..2^64-1, negative PnL, boundary values, malformed strings | no NaN, Infinity or negative sizes; signed PnL round trip; TEXT round trip exact; out-of-range input throws |
| 8 venue math | reserves 1..2^64-1 and 1..1,000, fee parts (live sets and random, any part 0, total below 10,000), inputs biased to 0..400,000 and over the whole u64 range; every amount 0..50,000 per live set (PHASE3_DESIGN s.16.1) | every exact function equal, field by field, to the reference of the chain's rules (tests/reference/venue-chain.ts, from VERIFIED_FACTS s.13, importing nothing from src/); output < reserve; rounding never in our favour; the fill at most the reference at every candidate used; the 2x shadow never better than 1x on any amount; minOut <= expectedOut. ("inverse exact" removed with cpAmountIn, s.16.1) |
| 9 2x costs | random trades | 2x estimate >= 1x; 2x shadow PnL <= 1x PnL |
| 10 rent | random exit sequences | refund only after 100% sell plus close |
| 11 config | random /set and AI changes, rollbacks | effective config always within bounds; every TUNABLE_BOUNDS max <= its H; rollback exact |
| 12 signer policy | random and adversarial messages: lookup tables, AdvanceNonceAccount, Transfer, TransferChecked, Approve, SetAuthority, foreign CloseAccount, wSOL transfer to a foreign or unclosed account, tips over 5,000 or to non-allowlisted accounts, value accounts not ours, re-serialized bytes, oversize requests, cap and rate exhaustion, KILL file missing, restart without arming | the signer refuses every one; it signs exactly the validated bytes; counters and caps hold across restarts |
| 13 idempotency | event streams with duplicates and shuffles; failing exits | same intents and orders as the clean stream; every failed or expired exit yields exitSeq + 1 |
| 14 day roll | instants across Athens DST changes, clock jumps | day boundary at local 00:00; backwards day halts |
| 15 Telegram, AI | random updates from other ids, group chats, wrong pairing codes; random AI outputs | no state change; 5 wrong codes burn the code; accepted proposals within bounds and direction; paper model untouched |
| 16 sizing | equity, liquidity, caps | result never above any single cap; more equity or liquidity never lowers a cap |
| 17 concurrency | interleavings of 2-6 approvals and fills on one SQLite file | the caps hold together; one in-flight order per mint |
| 18 rounding | random amounts | caps round down, costs and reserve round up |
| 19 reduce-only | random tokens and plans | a reduce-only token never executes a buy or another mint |
| 20 withdraw | balances, reserves, amount strings (exponents, signs, 10+ decimals, spaces) | amount <= free SOL - reserve; parse rejects malformed input; paper refuses |
| 21 flags mid-buy | KILL, HALT, PAUSE, daily stop set at each attempt index | no further paper attempt and no live resend |
| 22 baseline and peak | withdraw, deposit, sanity breach, equity jump, dust | exact adjustments; breaches never move them; unknown mints never in equity |
| 23 counterfactual ledgers | shadow, twin, tournament paths | no OrderPlan or token can be built from them (type test and runtime test) |
| 24 modes | random sequences of /set, /approve, /rollback, AI proposals, restarts, migrations | no mode ever becomes live except through /golive |

Each property runs 1,000 cases in CI (10,000 in a nightly local run); shrunk
counterexamples become fixed regression tests.

## 5. Unit tests by module

| Module | Must cover |
|---|---|
| chain/ | budget buckets, P0 reserve, shed levels 1-3, header learning, Retry-After, 403 handling, every getTransaction/getBlock carries `maxSupportedTransactionVersion: 1`, getTokenLargestAccounts refused, timeouts, strict rejection by the hand-written decoders (no zod: CHAIN_DESIGN.md R8), context-slot staleness, block-height expiry; the paper ProviderClient type has no send method (type test); the full list per sub-step is CHAIN_DESIGN.md s.13 |
| fomo/ | invoke-stack parser (nested CPIs, truncated logs, failed tx), pump TradeEvent and PumpSwap Buy/Sell decoding by discriminator, unknown discriminator, completeness flags, pool-to-mint cache, user tags never leave memory, raw samples never persisted, decoder error logs without addresses or signatures, windows 1/5/15, sybil metrics, watermark and late events, anchors and ratios, coverage audit |
| safety/ | raw TLV parser for all 29 extension types, the REJECT/ALLOW/ALLOW-IF table, unknown type 29+, bad lengths, jsonParsed-without-extensions trap, authorities, metadata mutability, holder exclusions (curve, pool vaults, PDAs off-curve, mayhem vault), holder-sim picks (never creator, top-10 or launch-slot buyers; holder not logged), probe bytes with zeroed signatures, sell-probe result parsing, cost rule items, TTL |
| strategies/ | pure: same input, same output; no imports outside the allowed list; each entry rule and its reasons |
| exits/ | universal exits first; each policy; stale-price protective path; two-sample confirmation for take-profit and trailing |
| execution/ | planner minOut, fees and maxSpend; canonical planHash covers every field (changing any field changes it); T1-T3 transactions; paper latency, landing rolls, failed attempts, rent, own-impact overlay, 2x shadow, twins; order state machine; stuck retry only after a passing simulation and within the failed-fee budget |
| telegram/ | pairing (10+ base32 characters, expiry, constant-time compare, 5 wrong attempts in total, private chat only, `allowed_updates`), owner-only, rate limits, nonce expiry and reuse, callback answered, 409 handling, outbox throttling, live loosening queued 24 h with the `fomo-notice` ping, alert text without third-party strings, `parse_mode` unset, previews off, AI text ASCII and length-capped without URLs |
| ai-review/ | cost guard at the cap, refusal and error paths, schema failure, bounds, step and direction rules, no names, symbols or third-party data in the prompt |
| ops/ | run lock on Windows and Linux, heartbeat semantics, disk thresholds, backup rotation (7), weekly DB copy refused when a planted secret pattern is present |
| secrets, redactor | loader reads files once, refuses without `--load-secrets`, refuses `--heapsnapshot-signal`, `--report` and `--inspect`; canary secrets (bot token, `sk-ant-`, hc-ping URL, 64-byte key as base58 and JSON array) never appear in logs, DB text columns, Telegram text, errors, exports or prompts; Solscan links built after redaction |
| signer/ (Phase 8) | every rule of THREAT_MODEL s.5 accepted at its edge and refused just past it; ATA derivation against fixtures; arming and KILL latch; counters file missing or corrupt means no buys |
| import graph | parses every import; fails on a forbidden edge (strategies or ai-review into chain, execution, signer, storage, telegram; anything but storage importing `node:sqlite`; signer importing any npm package) |

## 6. Fixtures and replay tests

Recorded read-only from mainnet with `npm run fixtures:record` (paced under the budget table).
The recorder keeps raw data in memory and writes only scrubbed output: user wallets,
signatures, blockhashes and slots are replaced by fixed fakes inside the bytes (or the
fixture is synthetic), because the repository may be public (D1, D2). Public program,
fee-config and token-mint addresses stay.

| Fixture | Source (VERIFIED_FACTS, research) | Tests |
|---|---|---|
| FOMO v1 trades: pump-curve leg, PumpSwap leg, DFlow-only, Jupiter-only, failed trade, signer-only non-trade | fresh recordings, Phase 3 | decoder, completeness, `maxSupportedTransactionVersion: 1`; scrubbed as above |
| pump.fun create_v2 launch (phase0-token-safety row 15), mayhem mint `897tnAdpiAETR2E3nHropcXWdwpikQFMCSd6raXwpump` | phase0-token-safety rows 15-16 | launch event, Token-2022 mint with metadata extensions, mayhem rejection |
| Launch-slot pattern, mint `5w3sGrqfkJZhaTis1nZa4YbVY6VAP21qrmbjEkmApump` | phase0-token-safety row 34 | same-slot identical buys; buyer addresses scrubbed |
| Curve FeeConfig `8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt`, PumpSwap FeeConfig `5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx`, Global `4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf`, a canonical PumpSwap pool | VERIFIED_FACTS s.3 | fee tiers, layouts, PDA derivation |
| PYUSD `2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo` | row 23 | reject: permanent delegate, confidential transfers, hook authority |
| BERN `CKfatsPMUf8SkiURsDXs7eK6GWb4Jsd6UDbs7twMCWxo` | row 37 | reject: transfer fee with live authority |
| LIBRA `Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU` | row 38 | passes static checks, mutable metadata logged: "static pass is not safe" |
| TUCAT `6oEkKhW6yvs64oNPjaj4oQZZjBrKUt9X5BnBfNQHTfzp` | row 39 | reject: freeze authority |
| Fartcoin `9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump` | row 21 | legacy pump token, curve complete: graduated path |
| USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | row 22 | reject: mint and freeze authority |
| Synthetic mints and messages | built in tests | unknown extension type, bad TLV length, Token-2022 mint over 82 bytes without extensions; adversarial signer messages (invariant 12) |
| Failed and partial fills | recorded pump and PumpSwap failures (scrubbed); synthetic curve near completion | minOut failure pays fees; buy capped by real tokens; BondingCurveComplete |

Rules: third-party API recordings with redistribution limits (DexScreener, Jupiter) and
unchecked terms (GeckoTerminal) are withheld from git the way the root project's
`tests/withheld.py` does it: a `tests/withheld.ts` list, tests skip with a clear reason when
the file is absent. The official pump IDL files are not committed (licence UNVERIFIED);
tests compare our hand-written layouts with the IDL's hash and fields when the file is
present locally. A fixture lint fails if a committed fixture contains an address that is not
on the public allowlist above. Replay tests feed recorded streams through the real pipeline
at 1x and 10x speed with a fake clock and must produce identical decisions.

## 7. Integration tests

- Full pipeline with fakes: FOMO notifications to intent, safety, risk, plan, paper fill,
  exits, ledger, Telegram alert, in one process.
- Restart: kill the process at each order state (intent saved, T1 committed, token consumed,
  order submitted, fill written) and restart; expect no duplicate order, the opening row
  resolved, and the rules of ARCHITECTURE.md diagram (e).
- Races: two intents for the last cap room, and two for one mint, approved concurrently: one
  wins, the other is rejected with a logged reason.
- KILL, HALT, PAUSE and daily stop set between paper attempts 1 and 2: no attempt 2.
- Telegram against a local fake Bot API: pairing, every command, confirmations, 409, live
  loosening queued 24 h and cancellable.
- AI review against a fake Messages API: valid, refusal, error, invalid schema, over cap.
- Config: /set, AI approve, rollback, restart with each version; modes unchanged by all of them.
- Live loosening by /rollback: rolling back to a looser risk version (e.g. tradePct, poolShare,
  slippage) queues each looser field for 24 h with the notice; safer fields apply at once.
- Signer budgets (Phase 8 code, test written with the caps in Phase 2): the exit fee budget
  covers (max open positions + max entries per day) x 3,380,000 plus close fees for both
  HARD_CAPS and LIVE_CAPS; a disarmed signer rejects a buy whose request says "sell".

## 8. Chaos tests

| Scenario | Injected | Expected |
|---|---|---|
| WebSocket drop | close mid-stream, reconnect after 1-60 s | crowdflow entries off, gap recorded, warm-up, exits continue |
| Silent stall | socket open, no messages | DATA_STALE within 5 s, reconnect |
| Partial loss | fake drops 30% of marker messages | coverage audit under 80%: FOMO_SIGNAL |
| 429 storm | every method 429 with Retry-After | shed levels in order, P0 kept, entries off when P0 denied |
| 403 | provider blocked | all entries off, alert, marks degraded |
| Stale data | reserves frozen, lagging context slot | entries off; protective exit at 60 s; valued 0 at 5 min |
| Price manipulation | one-sample spike up and down | no take-profit on one sample; no entry on divergence |
| Equity jump | +60% in 1 h, once verified by marks, once unexplained | first clears by itself; second halts; baseline and peak unchanged until cleared |
| Duplicates and reorder | every event twice, shuffled within 20 slots | identical decisions to the clean run |
| Exit failures | every sell attempt fails for 10 min | exitSeq rises, attempts stop at the failed-fee budget, stuck, alert; reserve never breached |
| Dust and spam | unknown mint deposited; 0.0001 SOL dust; 0.001 SOL dust | first two ignored and out of equity; third trips UNEXPECTED_BALANCE |
| FOMO marker silence | marker rate to 0, signer normal | FOMO_SIGNAL in 10 min, recovery with hysteresis |
| Decode drift | unknown discriminators appear | DECODE breaker |
| Program upgrade | account size or discriminator change | venue off, self-test path |
| Restart mid-trade | crash at each order state | section 7 rules, no double order |
| SQLite damage | corrupt page, read-only file, disk full | halt entries, alert, no auto-restore |
| Clock jump | wall clock +/- 1 h, monotonic steady; drift 3 s and 12 s | timers unaffected; entries off; halt over 10 s |
| Memory pressure | many tokens tracked | cold-token shedding, bounded memory |
| Telegram outage | API unreachable 31 min | entries off, heartbeat `/fail` |

## 9. Paper-engine pessimism tests

- A fill is never better than the chain's exact rule (PHASE3_DESIGN s.16.1) at the chain's own
  fee set on reserves read after the latency: it takes the worst of the read's candidate sets,
  the plan-fee haircut and the competition allowance only lower it; a sell never takes out more
  than the venue can pay; at 2x (every fee part doubled) it is never better than at 1x, on any
  amount, tiny ones included.
- A failed reserve re-read at t + L is a failed attempt with fees, never a fill at the
  decision quote.
- Every failed attempt charges base and priority fees, priority on the requested CU limit;
  tips only on landed attempts; p_fail rises when the priority clamp binds.
- The model never runs below its HARD_CAPS floors; /set cannot lower them; any change
  restarts the gate count.
- Rent is charged on every buy and refunded only after a full sell plus close.
- Moonbag policies carry their locked rent in their score.
- The paper engine never reads data stamped after the decision (look-ahead guard test feeds
  future events and expects them ignored).
- Random twins use the same size, exit policy and cost model as the real entry.
- Golden-file test: a recorded hour replays to the same PnL to the lamport.

## 10. Coverage targets

At least 90% lines and branches on `core/`, `venues/` math, `portfolio/`, `risk/`,
`config/` caps and bounds, and the Phase 8 signer policy; at least 80% elsewhere. Coverage
is a floor, not proof: the property and chaos tests above are required regardless.

## 11. Commands and CI

Locally: inside Docker (`docker compose run --rm --build test`, which runs the test stage)
or, for development only, natively from `fomo-bot/` with `npm ci --ignore-scripts`,
`npm run typecheck` (`tsc --noEmit`), `npm test` (Node's built-in `node:test`, running the
`.ts` files directly), `npm run test:coverage` (Node's coverage, then
`tests/tools/check-coverage.ts` checks every file of the lcov report against s.10) and
`npm run check:lockfile`. The import rules are a node:test test using the TypeScript
compiler API; eslint is deferred until it has its own review. Root checks before every
commit (repository root): `uv run pytest`, `uv run ruff check src tests`, `uv run mypy`.

Secret scanning: a committed `.gitleaks.toml` extends the default rules with: JSON arrays of
64 integers, base58 strings of 87-88 characters, `hc-ping.com/` URLs, Telegram bot tokens
and `sk-ant-` keys (known public signatures in research notes go in `.gitleaksignore` by
fingerprint after review). The pre-commit hook (`gitleaks git --pre-commit --redact --staged
--verbose`) is installed with `git config core.hooksPath` to a committed hooks folder (after
checking the root project uses no other git hooks) and fails closed if the binary is missing.
gitleaks v8.30.1's SHA256 is verified against its release checksums before install.

CI (GitHub Actions; actions pinned by commit SHA; `permissions: contents: read`; no
`pull_request_target`; GitHub-hosted runners only; no secrets in CI):
1. Supply chain: `.npmrc` has `registry=https://registry.npmjs.org/`; every lockfile entry's
   name@version+integrity must be in the committed approved list `fomo-bot/ops/approved-packages.txt`
   (new transitive packages fail the build), integrity sha512 only, every `resolved` URL on
   registry.npmjs.org; `npm ci --ignore-scripts`; `npm audit signatures`;
   `npm audit --audit-level=moderate`. The image build's first stage runs the same checks.
2. Checks: typecheck, the node:test suite with the per-file coverage gate (and its canary
   tests), and a check that `.npmrc` holds no `_auth`, `_authToken` or `//host:` lines, on ubuntu-latest and
   windows-latest (paths, LF endings, ASCII output, run lock); the Docker build with its
   no-network test stage on ubuntu-latest.
3. Secrets: `gitleaks git --redact --verbose` with `.gitleaks.toml` over the full history
   (fetch depth 0).
4. Root project: `uv sync --locked`, `uv run pytest`, `uv run ruff check src tests`,
   `uv run mypy`.
5. Once the owner approves ARCHITECTURE.md s.14 decisions 13-14: a root hook test
   (`tests.test_guard_hook`) for every new block and deny rule, each blocked and each
   harmless look-alike allowed.
6. Compose file: a test parses it: no `docker.sock` mount anywhere, `/srv/fomo-signer`
   mounted only into the signer, no published ports, the signer has `network_mode: none` and
   logging `none`, and a `test` service with no secrets and no network (`ops/update.sh` and
   the compose file come from the deployed tag).

## 12. What tests cannot show

Whether any strategy has an edge, real landing rates and latency, whether the public
WebSocket survives weeks, and how often baits and sandwiches hit us. Those come only from
the paper soak (Phase 7) and the owner-approved minimum live test (Phase 8).
